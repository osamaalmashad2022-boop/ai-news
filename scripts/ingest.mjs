/**
 * ingest.mjs — نظام جلب وتحليل الأخبار والأدوات المحسّن
 * ✅ Validation صارم للتصنيفات ضد enum
 * ✅ Article-extractor للنص الكامل
 * ✅ Deduplication عبر history.json
 * ✅ Retry مع exponential backoff
 * ✅ Structured logging إلى ملفات JSON
 * ✅ Slug generation محسّن للعربية
 */

import Parser from 'rss-parser';
import { extract } from '@extractus/article-extractor';
import { GoogleGenAI } from '@google/genai';
import fs from 'node:fs/promises';
import path from 'node:path';
import { RSS_FEEDS, CATEGORIES } from './feeds.mjs';
import { SYSTEM_PROMPT } from './prompt.mjs';
import {
  getCanonicalToolKey,
  extractProductHuntSlug,
  extractCanonicalToolUrl,
} from '../src/shared/constants.mjs';

// ─── Configuration ───────────────────────────────────────────────
const isDryRun = process.argv.includes('--dry-run');
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1000;
const HISTORY_PATH = path.join(process.cwd(), 'scripts', 'history.json');
const LOGS_DIR = path.join(process.cwd(), 'logs');
const TOOLS_DIR = path.join(process.cwd(), 'src', 'content', 'tools');
const VALID_PRICING = ['free', 'freemium', 'paid'];
const LOOKBACK_HOURS = 48;
const MAX_ARTICLES_PER_FEED = 15;
const GLOBAL_TIMEOUT_MS = 25 * 60 * 1000; // 25 minutes hard limit

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const parser = new Parser({
  timeout: 15000,
});

// ─── Logger ──────────────────────────────────────────────────────
const logEntries = [];
const startTime = Date.now();

function log(level, message, meta = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...meta,
  };
  logEntries.push(entry);

  const icons = { info: 'ℹ️', success: '✅', warn: '⚠️', error: '❌', step: '📡' };
  console.log(`${icons[level] || '•'} ${message}`);
}

async function saveLog() {
  try {
    await fs.mkdir(LOGS_DIR, { recursive: true });
    const todayStr = new Date().toISOString().split('T')[0];
    const logFile = path.join(LOGS_DIR, `ingest-${todayStr}.json`);

    const report = {
      runAt: new Date().toISOString(),
      durationMs: Date.now() - startTime,
      dryRun: isDryRun,
      entries: logEntries,
    };

    await fs.writeFile(logFile, JSON.stringify(report, null, 2), 'utf-8');
    console.log(`📋 تم حفظ سجل التشغيل: ${logFile}`);
  } catch (err) {
    console.warn(`⚠️ تعذر حفظ السجل: ${err.message}`);
  }
}

// ─── History / Deduplication ─────────────────────────────────────
async function loadHistory() {
  try {
    const raw = await fs.readFile(HISTORY_PATH, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return { processedUrls: [], processedTitles: [], lastRunAt: null };
  }
}

async function saveHistory(history) {
  // Keep only last 2000 entries to avoid unbounded growth
  history.processedUrls = history.processedUrls.slice(-2000);
  history.processedTitles = history.processedTitles.slice(-2000);
  history.lastRunAt = new Date().toISOString();
  await fs.writeFile(HISTORY_PATH, JSON.stringify(history, null, 2), 'utf-8');
}

function normalizeTitle(title) {
  return title
    .toLowerCase()
    .replace(/[^\w\s\u0600-\u06FF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeToolName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/[^\w\u0600-\u06FF]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

async function loadExistingTools() {
  const existingNames = new Set();
  const existingSlugs = new Set();
  const existingCanonicalKeys = new Set();
  const existingPhSlugs = new Set();
  const existingToolUrls = new Set();
  const rawNames = [];

  try {
    const files = await fs.readdir(TOOLS_DIR);
    for (const file of files) {
      if (!file.endsWith('.md')) continue;
      existingSlugs.add(file.replace(/\.md$/, ''));

      const filePath = path.join(TOOLS_DIR, file);
      const content = await fs.readFile(filePath, 'utf-8');
      const nameMatch = content.match(/^name:\s*(.+)$/m);
      const urlMatch = content.match(/^url:\s*(.+)$/m);

      let name = '';
      let url = '';
      try {
        if (nameMatch) name = JSON.parse(nameMatch[1]);
      } catch {
        name = nameMatch?.[1]?.trim() || '';
      }
      try {
        if (urlMatch) url = JSON.parse(urlMatch[1]);
      } catch {
        url = urlMatch?.[1]?.trim() || '';
      }

      if (name) {
        rawNames.push(name);
        existingNames.add(normalizeToolName(name));
        const canonicalKey = getCanonicalToolKey(name);
        if (canonicalKey) existingCanonicalKeys.add(canonicalKey);
      }
      if (url) {
        const phSlug = extractProductHuntSlug(url);
        if (phSlug) existingPhSlugs.add(phSlug);
        const canonicalUrl = extractCanonicalToolUrl(url);
        if (canonicalUrl) existingToolUrls.add(canonicalUrl);
      }
    }
  } catch {
    // Directory might not exist initially
  }

  log('info', `🗄️ تم تحميل ${existingNames.size} أداة سابقة لمنع التكرار (${existingCanonicalKeys.size} هوية قياسية فريدة)`);
  return { existingNames, existingSlugs, existingCanonicalKeys, existingPhSlugs, existingToolUrls, rawNames };
}

function isDuplicate(history, url, title) {
  if (history.processedUrls.includes(url)) return true;
  const normalized = normalizeTitle(title);
  return history.processedTitles.some(
    (t) => normalizeTitle(t) === normalized
  );
}

// ─── Retry Helper ────────────────────────────────────────────────
async function withRetry(fn, label, retries = MAX_RETRIES) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === retries) {
        log('error', `فشل ${label} بعد ${retries} محاولات: ${err.message}`);
        throw err;
      }
      const delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
      log('warn', `محاولة ${attempt}/${retries} فشلت لـ ${label}، إعادة بعد ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

// ─── Slug Generation (Arabic-aware) ─────────────────────────────
function sanitizeSlug(text) {
  return text
    .toLowerCase()
    // Transliterate common Arabic chars to latin for URL-safety
    .replace(/[\u0600-\u06FF]+/g, (match) => {
      // Use a hash-like approach: take first+last char codes
      return `ar${match.charCodeAt(0).toString(36)}${match.charCodeAt(match.length - 1).toString(36)}`;
    })
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || `item-${Date.now()}`;
}

// ─── Category Validation ─────────────────────────────────────────
function validateCategory(category, fallback) {
  if (CATEGORIES.includes(category)) return category;

  // Try fuzzy match: find closest category
  const normalized = category?.trim();
  for (const valid of CATEGORIES) {
    if (valid.includes(normalized) || normalized?.includes(valid)) {
      return valid;
    }
  }

  log('warn', `تصنيف غير صالح: "${category}" → استخدام الافتراضي: "${fallback}"`);
  return fallback || 'أدوات وتطبيقات';
}

// ─── Full Text Extraction ────────────────────────────────────────
async function extractFullText(url) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    const article = await extract(url, {
      timeout: 4000,
      signal: controller.signal,
      headers: { 'User-Agent': 'AINewsArabic/2.0' },
    });
    clearTimeout(timeout);
    if (article?.content) {
      // Strip HTML tags, keep text
      const text = article.content
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      return text.slice(0, 5000); // Gemini-friendly limit
    }
  } catch {
    // Silently fall back to snippet
  }
  return null;
}

// ─── Fetch Recent Articles ───────────────────────────────────────
async function fetchRecentArticles(history) {
  log('step', 'جاري قراءة خلاصات RSS وسحب الأخبار والأدوات...');
  const now = new Date();
  const cutoff = new Date(now.getTime() - LOOKBACK_HOURS * 60 * 60 * 1000);
  const items = [];
  let feedsSucceeded = 0;
  let feedsFailed = 0;

  for (const feed of RSS_FEEDS) {
    try {
      const data = await withRetry(
        async () => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 15000);
          try {
            const res = await fetch(feed.url, {
              signal: controller.signal,
              headers: {
                'User-Agent': BROWSER_USER_AGENT,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/rss+xml,application/atom+xml,*/*;q=0.8',
              },
            });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const rawXml = await res.text();
            // Clean leading BOM or whitespace that causes XML parsing errors
            const cleanXml = rawXml.replace(/^[\uFEFF\s]+/, '');
            return await parser.parseString(cleanXml);
          } finally {
            clearTimeout(timeout);
          }
        },
        feed.name,
        2
      );

      let feedCount = 0;
      for (const entry of data.items || []) {
        const pubDate = entry.pubDate ? new Date(entry.pubDate) : new Date();
        if (pubDate < cutoff) continue;

        const link = entry.link || feed.url;
        const title = entry.title || '';

        // Skip duplicates
        if (isDuplicate(history, link, title)) {
          continue;
        }

        // Try full text extraction
        let fullText = await extractFullText(link);

        items.push({
          title,
          contentSnippet: fullText || entry.contentSnippet || entry.content || '',
          link,
          pubDate: pubDate.toISOString(),
          sourceName: feed.name,
          defaultCategory: feed.categoryDefault,
        });
        feedCount++;

        // Cap articles per feed to prevent runaway processing
        if (feedCount >= MAX_ARTICLES_PER_FEED) break;
      }

      log('info', `  ✓ ${feed.name}: ${feedCount} مقال جديد`);
      feedsSucceeded++;
    } catch (err) {
      const level = feed.optional ? 'info' : 'warn';
      log(level, `  ✗ متعذر قراءة ${feed.name}: ${err.message}`);
      feedsFailed++;
    }
  }

  log('success', `تم جمع ${items.length} مقال حديث (${feedsSucceeded} خلاصة ناجحة، ${feedsFailed} فاشلة)`);
  return items;
}

// ─── Gemini Summarization (Batched + Model Fallbacks + Backoff) ─────
// Ordered strictly from strongest/newest capability tier to fallbacks
const FALLBACK_MODELS = [
  // Tier 1: Flagship / Pro (الأقوى جودةً — يتخطاها تلقائياً لبقية الجلسة إذا لم تتوفر حصة)
  'gemini-4-neon',
  'gemini-pro-latest',
  // Tier 2: Top Full Flash models (أحدث وأقوى نماذج Flash)
  'gemini-3.8-flash',
  'gemini-flash-latest',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
];

const GEMINI_REQUEST_TIMEOUT_MS = 75000;

// Track models that are quota-exhausted or deprecated for the current session
const exhaustedModelsThisSession = new Set();

function sanitizeTag(tag) {
  if (typeof tag !== 'string') return '';
  return tag
    .replace(/[/\\:?*"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

async function callGeminiBatchWithFallback(ai, articlesBatch, responseSchema, existingToolNames = []) {
  const MAX_RETRIES_PER_MODEL = 4;

  const articlesPrompt = articlesBatch
    .map(
      (art, i) => `
--- مقال #${i + 1} ---
المصدر: ${art.sourceName}
العنوان الأصلي: ${art.title}
الرابط: ${art.link}
تاريخ النشر: ${art.pubDate}
النص/المقتطف:
${art.contentSnippet.slice(0, 1500)}
`
    )
    .join('\n');

  // Provide existing tools notice if available to guide Gemini against duplicates
  const existingNotice = existingToolNames.length > 0
    ? `\nتنبيه صارم لمنع التكرار: الأدوات والمنصات التالية مسجلة مسبقاً في الدليل، ويُمنع منعاً باتاً استخراج أي أداة منها أو إعادة ذكرها كأداة جديدة (حتى لو وردت بصيغة مختلفة مثل إضافة اسم الشركة أو كلمة AI أو إصدار فرعي):\n${existingToolNames.slice(-250).join(', ')}\nاستخرج فقط الأدوات والتطبيقات الجديدة كلياً غير المسجلة أعلاه.\n`
    : '';

  for (const model of FALLBACK_MODELS) {
    if (exhaustedModelsThisSession.has(model)) {
      continue;
    }

    for (let attempt = 1; attempt <= MAX_RETRIES_PER_MODEL; attempt++) {
      const controller = new AbortController();
      const requestTimeout = setTimeout(() => controller.abort(), GEMINI_REQUEST_TIMEOUT_MS);

      try {
        log('info', `  🤖 محاولة التلخيص عبر ${model} (محاولة ${attempt}/${MAX_RETRIES_PER_MODEL})...`);
        const response = await ai.models.generateContent({
          model,
          contents: `إليك المقالات التالية المجلوبة حديثاً، قم بتجميع الأخبار البارزة واستخراج أي أدوات جديدة كلياً وتصدير النتائج باللغة العربية:\n${existingNotice}\n${articlesPrompt}`,
          config: {
            systemInstruction: SYSTEM_PROMPT,
            responseMimeType: 'application/json',
            responseSchema,
            temperature: 0.2,
            httpOptions: { timeout: GEMINI_REQUEST_TIMEOUT_MS },
            abortSignal: controller.signal,
          },
        });

        const rawJson = response.text;
        const parsed = JSON.parse(rawJson);
        return {
          news: parsed.news || [],
          tools: parsed.tools || [],
        };
      } catch (err) {
        const errMsg = err.message || '';

        const isAuthError =
          err.status === 401 ||
          err.status === 403 ||
          errMsg.includes('API key not valid') ||
          errMsg.includes('UNAUTHENTICATED') ||
          errMsg.includes('PERMISSION_DENIED');

        if (isAuthError) {
          const authErr = new Error(`خطأ مصادقة في مفتاح Gemini API (${err.status || 401}): ${errMsg.slice(0, 160)}`);
          authErr.isFatalAuth = true;
          throw authErr;
        }

        const isModelNotFound =
          err.status === 404 ||
          errMsg.includes('NOT_FOUND') ||
          errMsg.includes('no longer available');

        if (isModelNotFound) {
          log('warn', `  ⚠️ النموذج ${model} غير متاح (404). استبعاده للجلسة والانتقال للبديل...`);
          exhaustedModelsThisSession.add(model);
          break;
        }

        const isDailyOrZeroQuota =
          err.status === 429 &&
          (errMsg.includes('PerDay') ||
           errMsg.includes('limit: 0') ||
           errMsg.includes('per day') ||
           /\bretry in\s+\d+h/i.test(errMsg));

        if (isDailyOrZeroQuota) {
          log('warn', `  ⚠️ النموذج ${model} استنفد الحصة اليومية أو غير متاح على الباقة (${errMsg.slice(0, 140)}...). الانتقال للنموذج البديل فوراً...`);
          exhaustedModelsThisSession.add(model);
          break; // Break retry loop immediately for daily/zero-quota model
        }

        const isRateLimit = err.status === 429;
        const isTransient =
          isRateLimit ||
          err.name === 'AbortError' ||
          err.status === 503 ||
          err.status === 504 ||
          err.status === 500 ||
          errMsg.includes('503') ||
          errMsg.includes('504') ||
          errMsg.includes('500') ||
          errMsg.includes('aborted') ||
          errMsg.includes('DEADLINE_EXCEEDED') ||
          errMsg.includes('demand') ||
          errMsg.includes('UNAVAILABLE') ||
          errMsg.includes('fetch failed');

        if (attempt < MAX_RETRIES_PER_MODEL && isTransient) {
          const retryMatch = errMsg.match(/retry in\s+([\d.]+)s/i);
          const suggestedMs = retryMatch ? Math.ceil(parseFloat(retryMatch[1]) * 1000) + 1000 : 0;
          const jitter = Math.random() * 1500;
          const delay = isRateLimit && suggestedMs > 0
            ? Math.min(suggestedMs, 65000)
            : Math.min(4000 * Math.pow(2, attempt - 1) + jitter, 20000);
          log('warn', `  ⚠️ النموذج ${model} مشغول أو واجه خطأ مؤقت (${err.status || err.name || errMsg.slice(0, 100)}). الصبر وإعادة المحاولة بعد ${Math.round(delay)}ms...`);
          await new Promise((r) => setTimeout(r, delay));
        } else {
          log('warn', `  ⚠️ تعذر استخدام النموذج ${model} بعد ${attempt} محاولات (${errMsg.slice(0, 100)}). الانتقال للنموذج البديل...`);
          break;
        }
      } finally {
        clearTimeout(requestTimeout);
      }
    }
  }

  throw new Error('فشلت جميع نماذج Gemini المتاحة للدفعة الحالية');
}

async function summarizeWithGemini(articles, existingTools = { rawNames: [], existingNames: new Set() }) {
  if (!process.env.GEMINI_API_KEY) {
    try {
      const envContent = await fs.readFile(path.join(process.cwd(), '.env'), 'utf-8');
      const match = envContent.match(/^GEMINI_API_KEY=(.+)$/m);
      if (match?.[1]) {
        process.env.GEMINI_API_KEY = match[1].trim().replace(/^['"]|['"]$/g, '');
      }
    } catch {}
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    log('warn', 'لم يتم العثور على GEMINI_API_KEY. وضع المحاكاة.');
    return {
      news: articles.slice(0, 3).map((art) => ({
        title: `ملخص: ${art.title}`,
        summary: art.contentSnippet.slice(0, 250) + '...',
        bodyMarkdown: `تم جلب هذا الخبر من **${art.sourceName}**.\n\n### التفاصيل:\n${art.contentSnippet.slice(0, 500)}`,
        category: art.defaultCategory,
        tags: ['AI', art.sourceName],
        sourceName: art.sourceName,
        sourceUrl: art.link,
        publishedAt: art.pubDate,
        importance: 4,
        toolsMentioned: [],
      })),
      tools: [],
    };
  }

  const ai = new GoogleGenAI({ apiKey });

  const newsItemSchema = {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'عنوان صحفي جذاب ومختصر باللغة العربية' },
      summary: { type: 'string', description: 'ملخص للخبر من 2 إلى 4 جمل باللغة العربية' },
      bodyMarkdown: { type: 'string', description: 'تفاصيل الخبر بتنسيق ماركداون مقسم بنقاط وعناوين جانبية فرعية' },
      category: { type: 'string', description: 'التصنيف الأساسي للخبر' },
      tags: { type: 'array', items: { type: 'string' }, description: 'وسوم الكلمات المفتاحية باللغة الإنجليزية والعربية' },
      sourceName: { type: 'string', description: 'اسم المصدر الأصلي' },
      sourceUrl: { type: 'string', description: 'رابط المقال الأصلي' },
      publishedAt: { type: 'string', description: 'تاريخ النشر بصيغة ISO' },
      importance: { type: 'integer', description: 'معدل الأهمية من 1 إلى 5' },
      toolsMentioned: { type: 'array', items: { type: 'string' }, description: 'أسماء أي أدوات جديدة مذكورة' },
    },
    required: ['title', 'summary', 'bodyMarkdown', 'category', 'tags', 'sourceName', 'sourceUrl', 'publishedAt', 'importance'],
  };

  const toolItemSchema = {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'اسم الأداة أو التطبيق' },
      description: { type: 'string', description: 'وصف باللغة العربية للأداة وتطبيقاتها' },
      category: { type: 'string', description: 'التصنيف الأساسي للأداة' },
      url: { type: 'string', description: 'الرابط الرسمي للأداة أو رابط المقال' },
      pricing: { type: 'string', description: 'نوع التسعير: free أو freemium أو paid' },
      tags: { type: 'array', items: { type: 'string' }, description: 'وسوم الكلمات المفتاحية' },
    },
    required: ['name', 'description', 'category', 'url', 'pricing', 'tags'],
  };

  const responseSchema = {
    type: 'object',
    properties: {
      news: { type: 'array', items: newsItemSchema },
      tools: { type: 'array', items: toolItemSchema },
    },
    required: ['news', 'tools'],
  };

  const BATCH_SIZE = 12;
  const batches = [];
  for (let i = 0; i < articles.length; i += BATCH_SIZE) {
    batches.push(articles.slice(i, i + BATCH_SIZE));
  }

  log('step', `جاري تحليل ${articles.length} مقال مقسمة على ${batches.length} دفعة عبر Gemini...`);

  const allNews = [];
  const allTools = [];
  let failedBatches = 0;

  for (let bIndex = 0; bIndex < batches.length; bIndex++) {
    const batch = batches[bIndex];
    log('info', `📦 معالجة الدفعة ${bIndex + 1}/${batches.length} (${batch.length} مقال)...`);

    try {
      const result = await callGeminiBatchWithFallback(ai, batch, responseSchema, existingTools.rawNames || []);
      allNews.push(...result.news);
      allTools.push(...result.tools);
      log('success', `  ✓ اكتملت الدفعة ${bIndex + 1}: ${result.news.length} خبر، ${result.tools.length} أداة.`);
    } catch (err) {
      failedBatches++;
      log('error', `  ❌ تعذر معالجة الدفعة ${bIndex + 1}: ${err.message}`);
      if (err.isFatalAuth) {
        throw err;
      }
    }

    if (bIndex < batches.length - 1) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  if (batches.length > 0 && failedBatches === batches.length) {
    throw new Error('فشلت جميع دفعات Gemini بالكامل — لن يتم تحديث سجل التاريخ لمنع فقدان الأخبار.');
  }

  // Cross-batch deduplication for tools extracted in the same run
  const seenBatchTools = new Set();
  const uniqueTools = [];
  for (const tool of allTools) {
    const norm = normalizeToolName(tool.name);
    const canonicalKey = getCanonicalToolKey(tool.name);
    const phSlug = extractProductHuntSlug(tool.url);
    const canonicalUrl = extractCanonicalToolUrl(tool.url);

    if (
      seenBatchTools.has(norm) ||
      (canonicalKey && seenBatchTools.has('key:' + canonicalKey)) ||
      (phSlug && seenBatchTools.has('ph:' + phSlug)) ||
      (canonicalUrl && seenBatchTools.has('url:' + canonicalUrl))
    ) {
      log('info', `  ⏭️ تم استبعاد أداة مكررة داخل نفس الجلسة: "${tool.name}" (${canonicalKey || norm})`);
      continue;
    }
    seenBatchTools.add(norm);
    if (canonicalKey) seenBatchTools.add('key:' + canonicalKey);
    if (phSlug) seenBatchTools.add('ph:' + phSlug);
    if (canonicalUrl) seenBatchTools.add('url:' + canonicalUrl);
    uniqueTools.push(tool);
  }

  return {
    news: allNews,
    tools: uniqueTools,
  };
}

// ─── Save Content Files ──────────────────────────────────────────
async function saveNewsFiles(newsList, history) {
  const todayStr = new Date().toISOString().split('T')[0];
  const newsDir = path.join(process.cwd(), 'src', 'content', 'news', todayStr);
  await fs.mkdir(newsDir, { recursive: true });

  let saved = 0;
  let skipped = 0;

  for (const item of newsList) {
    // Validate category
    const category = validateCategory(item.category, item.defaultCategory || 'أدوات وتطبيقات');

    // Generate unique slug
    const slug = sanitizeSlug(item.sourceName + '-' + item.title.slice(0, 40));
    const filePath = path.join(newsDir, `${slug}.md`);

    // Check if file already exists
    try {
      await fs.access(filePath);
      log('info', `  ⏭️ ملف موجود، تخطي: ${slug}`);
      skipped++;
      continue;
    } catch {
      // Good — file doesn't exist
    }

    // Validate sourceUrl
    let sourceUrl = item.sourceUrl || '';
    try {
      new URL(sourceUrl);
    } catch {
      sourceUrl = `https://www.google.com/search?q=${encodeURIComponent(item.title)}`;
      log('warn', `  رابط مصدر غير صالح لـ "${item.title}"، استخدام بحث Google`);
    }

    // Clamp importance
    const importance = Math.min(5, Math.max(1, Number(item.importance) || 3));

    const frontmatter = `---
title: ${JSON.stringify(item.title)}
summary: ${JSON.stringify(item.summary)}
category: ${JSON.stringify(category)}
tags: ${JSON.stringify((item.tags || []).map(sanitizeTag).filter(Boolean))}
sourceName: ${JSON.stringify(item.sourceName)}
sourceUrl: ${JSON.stringify(sourceUrl)}
publishedAt: ${JSON.stringify(item.publishedAt || new Date().toISOString())}
importance: ${importance}
toolsMentioned: ${JSON.stringify(item.toolsMentioned || [])}
---

${item.bodyMarkdown}
`;

    await fs.writeFile(filePath, frontmatter, 'utf-8');
    log('info', `  📰 تم حفظ الخبر: ${slug}`);
    saved++;

    // Track in history
    if (item.sourceUrl) history.processedUrls.push(item.sourceUrl);
    history.processedTitles.push(item.title);
  }

  return { saved, skipped };
}

async function saveToolFiles(toolsList, history, existingTools = {
  existingNames: new Set(),
  existingSlugs: new Set(),
  existingCanonicalKeys: new Set(),
  existingPhSlugs: new Set(),
  existingToolUrls: new Set(),
}) {
  const toolsDir = TOOLS_DIR;
  await fs.mkdir(toolsDir, { recursive: true });

  let saved = 0;
  let skipped = 0;

  for (const tool of toolsList) {
    const norm = normalizeToolName(tool.name);
    const canonicalKey = getCanonicalToolKey(tool.name);
    const slug = sanitizeSlug(tool.name);
    const phSlug = extractProductHuntSlug(tool.url);
    const canonicalUrl = extractCanonicalToolUrl(tool.url);
    const filePath = path.join(toolsDir, `${slug}.md`);

    // Dynamic strict multi-layer deduplication: Check name, canonical key, slug, PH slug, canonical URL
    const isDup =
      existingTools.existingNames?.has(norm) ||
      (canonicalKey && existingTools.existingCanonicalKeys?.has(canonicalKey)) ||
      existingTools.existingSlugs?.has(slug) ||
      (phSlug && existingTools.existingPhSlugs?.has(phSlug)) ||
      (canonicalUrl && existingTools.existingToolUrls?.has(canonicalUrl));

    if (isDup) {
      log('info', `  ⏭️ الأداة موجودة مسبقاً في الدليل، تم تخطي: "${tool.name}" (${canonicalKey || slug})`);
      skipped++;
      continue;
    }

    // Check if tool file already exists on disk
    try {
      await fs.access(filePath);
      log('info', `  ⏭️ ملف الأداة موجود مسبقاً، تم تخطي: ${slug}`);
      existingTools.existingNames?.add(norm);
      if (canonicalKey) existingTools.existingCanonicalKeys?.add(canonicalKey);
      existingTools.existingSlugs?.add(slug);
      skipped++;
      continue;
    } catch {
      // Good — file doesn't exist
    }

    // Validate category
    const category = validateCategory(tool.category, 'أدوات وتطبيقات');

    // Validate pricing
    const pricing = VALID_PRICING.includes(tool.pricing?.toLowerCase())
      ? tool.pricing.toLowerCase()
      : 'freemium';

    // Validate URL
    let url = tool.url || '';
    try {
      new URL(url);
    } catch {
      url = `https://www.google.com/search?q=${encodeURIComponent(tool.name)}`;
      log('warn', `  رابط أداة غير صالح لـ "${tool.name}"، استخدام بحث Google`);
    }

    const toolFrontmatter = `---
name: ${JSON.stringify(tool.name)}
description: ${JSON.stringify(tool.description)}
category: ${JSON.stringify(category)}
url: ${JSON.stringify(url)}
pricing: ${JSON.stringify(pricing)}
tags: ${JSON.stringify((tool.tags || []).map(sanitizeTag).filter(Boolean))}
addedAt: ${JSON.stringify(new Date().toISOString())}
---

${tool.description}
`;

    await fs.writeFile(filePath, toolFrontmatter, 'utf-8');
    log('info', `  🛠️ تم حفظ أداة جديدة: ${slug}`);
    existingTools.existingNames?.add(norm);
    if (canonicalKey) existingTools.existingCanonicalKeys?.add(canonicalKey);
    existingTools.existingSlugs?.add(slug);
    if (phSlug) existingTools.existingPhSlugs?.add(phSlug);
    if (canonicalUrl) existingTools.existingToolUrls?.add(canonicalUrl);
    saved++;

    // Track in history
    if (tool.url) history.processedUrls.push(tool.url);
    history.processedTitles.push(tool.name);
  }

  return { saved, skipped };
}

// ─── Main ────────────────────────────────────────────────────────
async function main() {
  try {
    log('step', '🚀 بدء عملية الجلب والتحليل اليومية للأخبار والأدوات...');
    const cairoTime = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Africa/Cairo',
      dateStyle: 'full',
      timeStyle: 'medium',
    }).format(new Date());
    log('info', `⏰ توقيت القاهرة الحالي: ${cairoTime}`);

    // Load deduplication history & existing tools
    const history = await loadHistory();
    const isScheduledRun = process.env.GITHUB_EVENT_NAME === 'schedule';
    const todayCairo = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());

    if (isScheduledRun && !isDryRun && history.lastScheduledCairoDate === todayCairo) {
      log('info', `⏭️ تم تنفيذ البحث المجدول اليوم بالفعل (${todayCairo} بتوقيت القاهرة). تخطي لمنع التكرار.`);
      await saveLog();
      return;
    }

    const existingTools = await loadExistingTools();
    log('info', `📂 سجل التاريخ: ${history.processedUrls.length} رابط محفوظ`);

    // Fetch articles
    const articles = await fetchRecentArticles(history);

    if (articles.length === 0) {
      log('info', 'لا توجد مقالات جديدة خلال الـ 48 ساعة الماضية.');
      if (isScheduledRun && !isDryRun) {
        history.lastScheduledCairoDate = todayCairo;
        await saveHistory(history);
      }
      await saveLog();
      return;
    }

    // Summarize with Gemini
    const { news: newsList, tools: toolsList } = await summarizeWithGemini(articles, existingTools);
    log('success', `تم توليد ${newsList.length} خبر ملخص و ${toolsList.length} أداة جديدة.`);

    if (isDryRun) {
      log('info', '🧪 وضع التجربة (--dry-run) — لن يتم حفظ الملفات.');
      console.log('\n' + JSON.stringify({ news: newsList, tools: toolsList }, null, 2));
      await saveLog();
      return;
    }

    // Save files
    const newsResult = await saveNewsFiles(newsList, history);
    const toolsResult = await saveToolFiles(toolsList, history, existingTools);

    // Save updated history
    if (isScheduledRun) {
      history.lastScheduledCairoDate = todayCairo;
    }
    await saveHistory(history);

    log('success', `🎉 اكتمل! أخبار: ${newsResult.saved} جديد / ${newsResult.skipped} تخطي | أدوات: ${toolsResult.saved} جديد / ${toolsResult.skipped} تخطي`);

    // Save structured log
    await saveLog();
  } catch (err) {
    log('error', `خطأ أثناء تنفيذ عملية الجلب والتلخيص: ${err.message}`, { stack: err.stack });
    await saveLog();
    process.exit(1);
  }
}

// ─── Global Timeout Safety Net ────────────────────────────────────
const globalTimeout = setTimeout(() => {
  console.error('❌ Global timeout reached (' + (GLOBAL_TIMEOUT_MS / 60000) + ' min). Forcing exit to prevent GitHub Actions timeout.');
  process.exit(1);
}, GLOBAL_TIMEOUT_MS);
globalTimeout.unref(); // Don't prevent process exit if main finishes

main().finally(() => clearTimeout(globalTimeout));
