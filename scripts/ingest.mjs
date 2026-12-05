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
import { fileURLToPath } from 'node:url';
import { RSS_FEEDS, CATEGORIES } from './feeds.mjs';
import { SYSTEM_PROMPT } from './prompt.mjs';
import {
  VALID_PRICING,
  getCanonicalToolKey,
  extractProductHuntSlug,
  extractCanonicalToolUrl,
  normalizeTags,
} from '../src/shared/constants.mjs';

// ─── Configuration ───────────────────────────────────────────────
const isDryRun = process.argv.includes('--dry-run');
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1000;
const HISTORY_PATH = path.join(process.cwd(), 'scripts', 'history.json');
const LOGS_DIR = path.join(process.cwd(), 'logs');
const NEWS_DIR = path.join(process.cwd(), 'src', 'content', 'news');
const TOOLS_DIR = path.join(process.cwd(), 'src', 'content', 'tools');
const LOOKBACK_HOURS = 48;
const MAX_ARTICLES_PER_FEED = 15;
const BATCH_SIZE = 7;
const SOFT_DEADLINE_MS = 18 * 60 * 1000; // Stop launching new batches after 18 min
const GLOBAL_TIMEOUT_MS = 22 * 60 * 1000; // 22 minutes hard safety limit (before 26m GH step timeout)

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
  // Keep unique entries (most recent 2000) to avoid unbounded growth
  const uniqueUrls = Array.from(new Set(history.processedUrls || []));
  const uniqueTitles = Array.from(new Set(history.processedTitles || []));
  history.processedUrls = uniqueUrls.slice(-2000);
  history.processedTitles = uniqueTitles.slice(-2000);
  history.lastRunAt = new Date().toISOString();
  await fs.writeFile(HISTORY_PATH, JSON.stringify(history, null, 2), 'utf-8');
}

function normalizeTitle(title) {
  return (title || '')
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

export function normalizeNewsUrl(url) {
  if (!url || typeof url !== 'string') return '';
  try {
    const u = new URL(url);
    const trackingParams = ['ref', 'source', 'fbclid', 'gclid', 'mc_cid', 'mc_eid'];
    for (const key of [...u.searchParams.keys()]) {
      if (key.startsWith('utm_') || trackingParams.includes(key)) {
        u.searchParams.delete(key);
      }
    }
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const pathname = u.pathname.replace(/\/+$/, '');
    const search = u.searchParams.toString();
    return `${host}${pathname}${search ? `?${search}` : ''}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

const NEWS_STOPWORDS = new Set([
  'في', 'من', 'علي', 'الي', 'عن', 'ان', 'مع', 'حول', 'بشان', 'ضد', 'بعد', 'قبل', 'بين', 'خلال', 'عبر', 'وفق', 'تحت', 'فوق',
  'التي', 'الذي', 'هذا', 'هذه', 'ذلك', 'تلك', 'كما', 'قد', 'لم', 'لن', 'لا', 'ما', 'او', 'ثم', 'حيث', 'كل', 'بعض',
  'ذكاء', 'اصطناعي', 'شركه', 'شركات', 'جديد', 'جديده', 'تطلق', 'اطلاق', 'تعلن', 'اعلان', 'تكشف', 'كشف', 'تطرح', 'طرح',
  'تقرير', 'دراسه', 'تحديث', 'نموذج', 'نماذج', 'اداه', 'ادوات', 'منصه', 'تطبيق', 'نظام', 'انظمه', 'عالم', 'تقنيه', 'تكنولوجيا',
  'امام', 'بسبب', 'اكثر', 'اليوم', 'امس', 'جديدا', 'مفتوح', 'مفتوحه', 'مصدر', 'مليون', 'مليار', 'دولار',
  'ai', 'artificial', 'intelligence', 'new', 'model', 'models', 'tool', 'tools', 'app', 'apps', 'report', 'says',
  'over', 'amid', 'with', 'for', 'the', 'and', 'from', 'into', 'open', 'source', 'launches', 'launch', 'announces',
  'releases', 'released', 'update', 'about', 'after', 'that', 'this',
]);

const GENERIC_COMPANY_TOKENS = new Set([
  'openai', 'google', 'deepmind', 'microsoft', 'meta', 'anthropic', 'nvidia', 'apple', 'amazon',
  'alibaba', 'qwen', 'mistral', 'perplexity', 'huggingface', 'xai', 'deepseek', 'bytedance',
  'tencent', 'ibm', 'cisco', 'adobe', 'salesforce', 'cloudflare', 'github', 'cursor', 'claude',
  'chatgpt', 'gemini',
]);

const SLUG_IGNORE_TOKENS = new Set([
  'news', 'blog', 'story', 'policy', 'article', 'articles', 'gadgets', 'tech', 'artificial',
  'intelligence', 'feed', 'www', 'com', 'org', 'html', 'page', 'post', 'posts', 'products',
  'category', 'topics', 'topic', 'latest', 'index', 'search', 'video', 'podcast',
]);

function normalizeTextTokens(text) {
  if (!text) return [];
  const normalized = String(text)
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/پ/g, 'ب')
    .replace(/ڤ/g, 'ف')
    .replace(/گ/g, 'ك')
    .replace(/[^\w\s\u0600-\u06FF]/g, ' ');

  return normalized
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => (/^[\u0600-\u06FF]{4,}$/.test(t) && t.startsWith('ال') ? t.slice(2) : t))
    .filter((t) => t.length >= 2 && !NEWS_STOPWORDS.has(t));
}

function getSlugTokens(url) {
  try {
    const u = new URL(url);
    return u.pathname
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !/^\d{4}$/.test(t) && !SLUG_IGNORE_TOKENS.has(t) && !NEWS_STOPWORDS.has(t));
  } catch {
    return [];
  }
}

function buildNewsFingerprint(item) {
  const titleTokens = new Set(normalizeTextTokens(item.title));
  const origTitleTokens = new Set(normalizeTextTokens(item.originalTitle || ''));
  const entityTokens = new Set();
  const specificEntityTokens = new Set();
  const tagText = Array.isArray(item.tags) ? item.tags.join(' ') : '';
  const slugTokens = getSlugTokens(item.sourceUrl);

  for (const t of [...normalizeTextTokens(`${item.title} ${item.originalTitle || ''} ${tagText}`), ...slugTokens]) {
    if (/^[a-z0-9]{2,}$/.test(t)) {
      entityTokens.add(t);
      if (!GENERIC_COMPANY_TOKENS.has(t) && !/^\d+$/.test(t)) {
        specificEntityTokens.add(t);
      }
    }
  }

  const allTokens = new Set([...titleTokens, ...normalizeTextTokens(item.summary), ...entityTokens]);
  return {
    normalizedUrl: normalizeNewsUrl(item.sourceUrl),
    titleTokens,
    origTitleTokens,
    entityTokens,
    specificEntityTokens,
    allTokens,
  };
}

function countIntersection(a, b) {
  let count = 0;
  for (const val of a) {
    if (b.has(val)) count++;
  }
  return count;
}

export function isSimilarNewsItem(candidate, existing) {
  const fc = candidate._fp || buildNewsFingerprint(candidate);
  const fe = existing._fp || buildNewsFingerprint(existing);

  if (fc.normalizedUrl && fe.normalizedUrl && fc.normalizedUrl === fe.normalizedUrl) {
    return true;
  }

  if (fc.origTitleTokens.size >= 3 && fe.origTitleTokens.size >= 3) {
    const origInter = countIntersection(fc.origTitleTokens, fe.origTitleTokens);
    const origMin = Math.min(fc.origTitleTokens.size, fe.origTitleTokens.size);
    const origJac = origInter / (fc.origTitleTokens.size + fe.origTitleTokens.size - origInter || 1);
    if (origJac >= 0.55 || (origInter >= 3 && origInter / origMin >= 0.65)) {
      return true;
    }
  }

  const titleInter = countIntersection(fc.titleTokens, fe.titleTokens);
  const titleJac = titleInter / (fc.titleTokens.size + fe.titleTokens.size - titleInter || 1);
  const titleOv = titleInter / (Math.min(fc.titleTokens.size, fe.titleTokens.size) || 1);
  const allInter = countIntersection(fc.allTokens, fe.allTokens);
  const allJac = allInter / (fc.allTokens.size + fe.allTokens.size - allInter || 1);
  const allOv = allInter / (Math.min(fc.allTokens.size, fe.allTokens.size) || 1);
  const entInter = countIntersection(fc.entityTokens, fe.entityTokens);
  const specEntInter = countIntersection(fc.specificEntityTokens, fe.specificEntityTokens);

  return (
    titleJac >= 0.42 ||
    (titleOv >= 0.6 && fc.titleTokens.size >= 3 && fe.titleTokens.size >= 3) ||
    (allJac >= 0.32 && titleOv >= 0.35) ||
    (specEntInter >= 2 && entInter >= 2 && (allOv >= 0.28 || titleOv >= 0.25)) ||
    (titleInter >= 3 && titleOv >= 0.33 && allOv >= 0.28)
  );
}

export function dedupeBatchNews(newsItems, acceptedNews) {
  const uniqueNews = [];
  const duplicateNews = [];

  for (const item of newsItems) {
    const fp = buildNewsFingerprint(item);
    const enriched = { ...item, _fp: fp };
    const matchedPrior = acceptedNews.find((existing) => isSimilarNewsItem(enriched, existing));

    if (matchedPrior) {
      duplicateNews.push({ item, matchedTitle: matchedPrior.title });
      continue;
    }

    acceptedNews.push(enriched);
    uniqueNews.push(item);
  }

  return { uniqueNews, duplicateNews };
}

export function dedupeBatchTools(tools, seenBatchTools) {
  const uniqueTools = [];
  const skippedTools = [];

  for (const tool of tools) {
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
      skippedTools.push({ tool, reason: canonicalKey || norm });
      continue;
    }

    seenBatchTools.add(norm);
    if (canonicalKey) seenBatchTools.add('key:' + canonicalKey);
    if (phSlug) seenBatchTools.add('ph:' + phSlug);
    if (canonicalUrl) seenBatchTools.add('url:' + canonicalUrl);
    uniqueTools.push(tool);
  }

  return { uniqueTools, skippedTools };
}

async function loadRecentNews(daysBack = 2) {
  const recent = [];
  const now = Date.now();

  for (let d = 0; d < daysBack; d++) {
    const dateStr = new Date(now - d * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const dirPath = path.join(NEWS_DIR, dateStr);
    try {
      const files = await fs.readdir(dirPath);
      for (const file of files) {
        if (!file.endsWith('.md')) continue;
        const content = await fs.readFile(path.join(dirPath, file), 'utf-8');
        const parseField = (field) => {
          const m = content.match(new RegExp(`^${field}:\\s*(.+)$`, 'm'));
          if (!m) return null;
          try {
            return JSON.parse(m[1]);
          } catch {
            return m[1].trim();
          }
        };
        const title = parseField('title') || '';
        const summary = parseField('summary') || '';
        const sourceName = parseField('sourceName') || '';
        const sourceUrl = parseField('sourceUrl') || '';
        const tags = parseField('tags') || [];
        if (title) {
          const entry = { title, summary, sourceName, sourceUrl, tags };
          entry._fp = buildNewsFingerprint(entry);
          recent.push(entry);
        }
      }
    } catch {
      // Folder for date may not exist yet
    }
  }

  return recent;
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
  const normUrl = normalizeNewsUrl(url);
  if (
    history.processedUrls.includes(url) ||
    (normUrl && history.processedUrls.some((u) => normalizeNewsUrl(u) === normUrl))
  ) {
    return true;
  }
  const normalized = normalizeTitle(title);
  if (!normalized) return false;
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

// ─── Gemini Summarization (Batched + Model Fallbacks + Circuit Breaker) ─
// Ordered from reliable, fast working models to secondary fallbacks
const FALLBACK_MODELS = [
  // Tier 1: Proven fast & reliable full Flash models (with minimal thinking)
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3-flash-preview',
  // Tier 2: Backup full Flash models (protected by per-session circuit breaker)
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  'gemini-flash-latest',
  // Tier 3: Fast Flash-Lite backups if full Flash pools hit high demand or quota
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
];

const GEMINI_REQUEST_TIMEOUT_MS = 45000;
const MAX_RETRIES_PER_MODEL = 2;
const CIRCUIT_BREAKER_FAILURE_THRESHOLD = 2;
const CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;

export function isDailyOrZeroQuotaError(status, errMsg = '') {
  return (
    status === 429 &&
    (errMsg.includes('PerDay') ||
      errMsg.includes('limit: 0') ||
      errMsg.includes('per day') ||
      errMsg.includes('free_tier') ||
      /\bretry in\s+\d+h/i.test(errMsg))
  );
}

export function isThinkingArgError(status, errMsg = '') {
  return (
    status === 400 &&
    (errMsg.includes('INVALID_ARGUMENT') || /thinking/i.test(errMsg))
  );
}

export function createModelTracker(models = FALLBACK_MODELS, nowFn = Date.now) {
  const states = new Map(
    models.map((name, index) => [
      name,
      {
        name,
        index,
        disabled: false,
        cooldownUntil: 0,
        consecutiveTimeoutsOr5xx: 0,
        totalTimeoutsOr5xx: 0,
        trips: 0,
        successes: 0,
        supportsThinking: true,
      },
    ])
  );

  function getState(model) {
    return states.get(model);
  }

  function getCandidateModels() {
    const now = nowFn();
    const active = [...states.values()].filter((s) => !s.disabled);
    const ready = active
      .filter((s) => s.cooldownUntil <= now)
      .sort((a, b) => {
        const aDeprioritized = a.trips > 0 ? 1 : 0;
        const bDeprioritized = b.trips > 0 ? 1 : 0;
        if (aDeprioritized !== bDeprioritized) return aDeprioritized - bDeprioritized;
        return a.index - b.index;
      });

    // Only fall back to cooled-down models (with <2 trips) if zero ready models remain
    const cooledFallback = active
      .filter((s) => s.cooldownUntil > now && s.trips < 2)
      .sort((a, b) => a.cooldownUntil - b.cooldownUntil || a.index - b.index);

    return [...ready, ...cooledFallback].map((s) => s.name);
  }

  function recordSuccess(model) {
    const s = states.get(model);
    if (!s) return;
    s.successes += 1;
    s.consecutiveTimeoutsOr5xx = 0;
    s.cooldownUntil = 0;
  }

  function disableModel(model) {
    const s = states.get(model);
    if (!s) return;
    s.disabled = true;
  }

  function setRateLimitCooldown(model, cooldownMs) {
    const s = states.get(model);
    if (!s) return;
    s.cooldownUntil = nowFn() + cooldownMs;
  }

  function recordTimeoutOr5xx(model) {
    const s = states.get(model);
    if (!s) return { tripped: false, disabled: false };
    s.consecutiveTimeoutsOr5xx += 1;
    s.totalTimeoutsOr5xx += 1;

    if (s.consecutiveTimeoutsOr5xx >= CIRCUIT_BREAKER_FAILURE_THRESHOLD) {
      s.trips += 1;
      s.consecutiveTimeoutsOr5xx = 0;
      s.cooldownUntil = nowFn() + CIRCUIT_BREAKER_COOLDOWN_MS;
      if (s.trips >= 2 || (s.totalTimeoutsOr5xx >= 4 && s.successes === 0)) {
        s.disabled = true;
        return { tripped: true, disabled: true };
      }
      return { tripped: true, disabled: false };
    }

    return { tripped: false, disabled: false };
  }

  return {
    getState,
    getCandidateModels,
    recordSuccess,
    disableModel,
    setRateLimitCooldown,
    recordTimeoutOr5xx,
  };
}

function buildBatchPrompt(articlesBatch, existingToolNames = [], coveredNewsTopics = []) {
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

  const existingToolsNotice = existingToolNames.length > 0
    ? `\nتنبيه صارم لمنع تكرار الأدوات: الأدوات والمنصات التالية مسجلة مسبقاً في الدليل، ويُمنع منعاً باتاً استخراج أي أداة منها أو إعادة ذكرها كأداة جديدة (حتى لو وردت بصيغة مختلفة مثل إضافة اسم الشركة أو كلمة AI أو إصدار فرعي):\n${existingToolNames.slice(-250).join(', ')}\nاستخرج فقط الأدوات والتطبيقات الجديدة كلياً غير المسجلة أعلاه.\n`
    : '';

  const coveredNewsNotice = coveredNewsTopics.length > 0
    ? `\nتنبيه صارم لمنع تكرار الأخبار: تم بالفعل نشر أو تلخيص الأخبار والموضوعات التالية في هذا التشغيل أو اليوم، ويُمنع منعاً باتاً إنتاج خبر مكرر عن نفس الحدث أو الإعلان أو الجلسة أو الإصدار (مع الاستمرار في استخراج أي أداة جديدة كلياً وردت في المقال إن وُجدت):\n${coveredNewsTopics.slice(-60).map((t) => `- ${t}`).join('\n')}\nإذا كان أحد المقالات المرفقة يغطي نفس الحدث المذكور أعلاه من مصدر آخر، فتجاهله من قائمة news.\n`
    : '';

  return `إليك المقالات التالية المجلوبة حديثاً، قم بتجميع الأخبار البارزة واستخراج أي أدوات جديدة كلياً وتصدير النتائج باللغة العربية:\n${existingToolsNotice}${coveredNewsNotice}\n${articlesPrompt}`;
}

async function callGeminiBatchWithFallback({
  ai,
  articlesBatch,
  responseSchema,
  existingToolNames = [],
  coveredNewsTopics = [],
  modelTracker,
}) {
  const contents = buildBatchPrompt(articlesBatch, existingToolNames, coveredNewsTopics);
  const candidateModels = modelTracker.getCandidateModels();

  if (candidateModels.length === 0) {
    throw new Error('تم استبعاد جميع نماذج Gemini المتاحة في هذه الجلسة');
  }

  for (const model of candidateModels) {
    const state = modelTracker.getState(model);
    if (!state || state.disabled) continue;

    let attempt = 0;
    let thinkingRetryUsed = false;

    while (attempt < MAX_RETRIES_PER_MODEL) {
      attempt += 1;
      const controller = new AbortController();
      const requestTimeout = setTimeout(() => controller.abort(), GEMINI_REQUEST_TIMEOUT_MS);

      try {
        log('info', `  🤖 محاولة التلخيص عبر ${model} (محاولة ${attempt}/${MAX_RETRIES_PER_MODEL})...`);
        const config = {
          systemInstruction: SYSTEM_PROMPT,
          responseMimeType: 'application/json',
          responseSchema,
          temperature: 0.2,
          httpOptions: { timeout: GEMINI_REQUEST_TIMEOUT_MS },
          abortSignal: controller.signal,
        };
        if (state.supportsThinking) {
          config.thinkingConfig = { thinkingLevel: 'MINIMAL' };
        }

        const response = await ai.models.generateContent({
          model,
          contents,
          config,
        });

        const parsed = JSON.parse(response.text);
        modelTracker.recordSuccess(model);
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

        if (state.supportsThinking && !thinkingRetryUsed && isThinkingArgError(err.status, errMsg)) {
          log('warn', `  ⚠️ النموذج ${model} لا يدعم thinkingLevel؛ إعادة المحاولة بدونه...`);
          state.supportsThinking = false;
          thinkingRetryUsed = true;
          attempt -= 1;
          continue;
        }

        const isModelNotFound =
          err.status === 404 ||
          errMsg.includes('NOT_FOUND') ||
          errMsg.includes('no longer available');

        if (isModelNotFound) {
          log('warn', `  ⚠️ النموذج ${model} غير متاح (404). استبعاده للجلسة والانتقال للبديل...`);
          modelTracker.disableModel(model);
          break;
        }

        if (isDailyOrZeroQuotaError(err.status, errMsg)) {
          log('warn', `  ⚠️ النموذج ${model} استنفد الحصة اليومية أو غير متاح على الباقة (${errMsg.slice(0, 140)}...). استبعاده للجلسة...`);
          modelTracker.disableModel(model);
          break;
        }

        if (err.status === 429) {
          const retryMatch = errMsg.match(/retry in\s+([\d.]+)s/i);
          const suggestedMs = retryMatch ? Math.ceil(parseFloat(retryMatch[1]) * 1000) + 1000 : 0;
          if (suggestedMs > 0 && suggestedMs <= 15000 && attempt < MAX_RETRIES_PER_MODEL) {
            log('warn', `  ⚠️ حد الطلبات على ${model}، الانتظار ${suggestedMs}ms ثم إعادة المحاولة...`);
            await new Promise((r) => setTimeout(r, suggestedMs));
            continue;
          }
          const cooldownMs = Math.min(Math.max(suggestedMs || 60000, 30000), 120000);
          modelTracker.setRateLimitCooldown(model, cooldownMs);
          log('warn', `  ⚠️ تجاوز حد الطلبات على ${model}؛ تبريد مؤقت (${Math.round(cooldownMs / 1000)}s) والانتقال للبديل فوراً...`);
          break;
        }

        const isTimeoutOr5xx =
          err.name === 'AbortError' ||
          err.status === 503 ||
          err.status === 504 ||
          err.status === 500 ||
          errMsg.includes('503') ||
          errMsg.includes('504') ||
          errMsg.includes('500') ||
          errMsg.includes('aborted') ||
          errMsg.includes('DEADLINE_EXCEEDED') ||
          errMsg.includes('UNAVAILABLE') ||
          errMsg.includes('demand') ||
          errMsg.includes('fetch failed');

        if (isTimeoutOr5xx) {
          const { tripped, disabled } = modelTracker.recordTimeoutOr5xx(model);
          if (disabled) {
            log('warn', `  🛑 قاطع الدائرة: تعطيل ${model} لبقية الجلسة بعد تكرار المهلة/الأعطال.`);
            break;
          }
          if (tripped) {
            log('warn', `  🛑 قاطع الدائرة: تبريد وتأخير أولوية ${model} لمدة 5 دقائق بعد فشلين متتاليين.`);
            break;
          }
          if (attempt < MAX_RETRIES_PER_MODEL) {
            const delay = Math.min(2500 * attempt + Math.random() * 1000, 7000);
            log('warn', `  ⚠️ النموذج ${model} واجه مهلة أو خطأ مؤقت (${err.status || err.name || errMsg.slice(0, 80)}). إعادة المحاولة بعد ${Math.round(delay)}ms...`);
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          log('warn', `  ⚠️ تعذر استخدام ${model} بعد ${attempt} محاولات. الانتقال للبديل...`);
          break;
        }

        log('warn', `  ⚠️ خطأ غير متوقع مع ${model} (${err.status || err.name || errMsg.slice(0, 100)}). الانتقال للبديل...`);
        break;
      } finally {
        clearTimeout(requestTimeout);
      }
    }
  }

  throw new Error('فشلت جميع نماذج Gemini المتاحة للدفعة الحالية');
}

function buildGeminiSchemas() {
  const newsItemSchema = {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'عنوان صحفي جذاب ومختصر باللغة العربية' },
      summary: { type: 'string', description: 'ملخص للخبر من 2 إلى 4 جمل باللغة العربية' },
      bodyMarkdown: { type: 'string', description: 'تفاصيل الخبر بتنسيق ماركداون مقسم بنقاط وعناوين جانبية فرعية' },
      category: { type: 'string', description: 'التصنيف الأساسي للخبر' },
      tags: { type: 'array', items: { type: 'string' }, description: 'وسوم الكلمات المفتاحية باللغة الإنجليزية والعربية بصيغة موحدة' },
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
      tags: { type: 'array', items: { type: 'string' }, description: 'وسوم الكلمات المفتاحية بصيغة موحدة' },
    },
    required: ['name', 'description', 'category', 'url', 'pricing', 'tags'],
  };

  return {
    type: 'object',
    properties: {
      news: { type: 'array', items: newsItemSchema },
      tools: { type: 'array', items: toolItemSchema },
    },
    required: ['news', 'tools'],
  };
}

async function resolveGeminiApiKey() {
  if (!process.env.GEMINI_API_KEY) {
    try {
      const envContent = await fs.readFile(path.join(process.cwd(), '.env'), 'utf-8');
      const match = envContent.match(/^GEMINI_API_KEY=(.+)$/m);
      if (match?.[1]) {
        process.env.GEMINI_API_KEY = match[1].trim().replace(/^['"]|['"]$/g, '');
      }
    } catch {
      // No local .env file
    }
  }
  return process.env.GEMINI_API_KEY;
}

async function summarizeAndPersistBatches({ articles, history, existingTools, recentNews }) {
  const apiKey = await resolveGeminiApiKey();

  if (!apiKey) {
    log('warn', 'لم يتم العثور على GEMINI_API_KEY. وضع المحاكاة.');
    const simNews = articles.slice(0, 3).map((art) => ({
      title: `ملخص: ${art.title}`,
      summary: art.contentSnippet.slice(0, 250) + '...',
      bodyMarkdown: `تم جلب هذا الخبر من **${art.sourceName}**.\n\n### التفاصيل:\n${art.contentSnippet.slice(0, 500)}`,
      category: art.defaultCategory,
      tags: normalizeTags(['AI', art.sourceName]),
      sourceName: art.sourceName,
      sourceUrl: art.link,
      publishedAt: art.pubDate,
      importance: 4,
      toolsMentioned: [],
      defaultCategory: art.defaultCategory,
    }));

    if (isDryRun) {
      return {
        news: simNews,
        tools: [],
        newsSaved: 0,
        newsSkipped: 0,
        toolsSaved: 0,
        toolsSkipped: 0,
        succeededBatches: 1,
        totalBatches: 1,
        stoppedEarly: false,
      };
    }

    const nr = await saveNewsFiles(simNews, history);
    await saveHistory(history);
    return {
      news: simNews,
      tools: [],
      newsSaved: nr.saved,
      newsSkipped: nr.skipped,
      toolsSaved: 0,
      toolsSkipped: 0,
      succeededBatches: 1,
      totalBatches: 1,
      stoppedEarly: false,
    };
  }

  const ai = new GoogleGenAI({ apiKey });
  const responseSchema = buildGeminiSchemas();
  const modelTracker = createModelTracker(FALLBACK_MODELS);

  const batches = [];
  for (let i = 0; i < articles.length; i += BATCH_SIZE) {
    batches.push(articles.slice(i, i + BATCH_SIZE));
  }

  log('step', `جاري تحليل ${articles.length} مقال مقسمة على ${batches.length} دفعة (حجم الدفعة ${BATCH_SIZE}) عبر Gemini...`);

  const acceptedNews = [...recentNews];
  const coveredNewsTopics = recentNews.map((n) => `${n.title} [${n.sourceName}]`);
  const seenBatchTools = new Set();

  const dryRunNews = [];
  const dryRunTools = [];
  let succeededBatches = 0;
  let failedBatches = 0;
  let stoppedEarly = false;
  let newsSaved = 0;
  let newsSkipped = 0;
  let toolsSaved = 0;
  let toolsSkipped = 0;

  for (let bIndex = 0; bIndex < batches.length; bIndex++) {
    if (Date.now() - startTime >= SOFT_DEADLINE_MS) {
      log('warn', `⏱️ تم الوصول للحد الزمني المرن (${SOFT_DEADLINE_MS / 60000} دقيقة) — التوقف بأمان مع حفظ الدفعات المكتملة (${succeededBatches}/${batches.length}).`);
      stoppedEarly = true;
      break;
    }

    const batch = batches[bIndex];
    log('info', `📦 معالجة الدفعة ${bIndex + 1}/${batches.length} (${batch.length} مقال)...`);

    const batchArticleByUrl = new Map();
    for (const art of batch) {
      const normUrl = normalizeNewsUrl(art.link);
      if (normUrl) batchArticleByUrl.set(normUrl, art);
    }

    try {
      const result = await callGeminiBatchWithFallback({
        ai,
        articlesBatch: batch,
        responseSchema,
        existingToolNames: existingTools.rawNames || [],
        coveredNewsTopics,
        modelTracker,
      });

      succeededBatches++;

      // Normalize tags and enrich news items with source metadata for cross-batch deduplication
      const normalizedNews = (result.news || []).map((item) => {
        const matchedArt = batchArticleByUrl.get(normalizeNewsUrl(item.sourceUrl));
        return {
          ...item,
          tags: normalizeTags(item.tags || []),
          defaultCategory: matchedArt?.defaultCategory || item.defaultCategory,
          originalTitle: matchedArt?.title || '',
        };
      });

      const normalizedTools = (result.tools || []).map((tool) => ({
        ...tool,
        tags: normalizeTags(tool.tags || []),
      }));

      const { uniqueNews, duplicateNews } = dedupeBatchNews(normalizedNews, acceptedNews);
      for (const dup of duplicateNews) {
        log('info', `  ⏭️ استبعاد خبر مكرر عبر الدفعات: "${dup.item.title}" (يشابه: "${dup.matchedTitle}")`);
      }

      const { uniqueTools, skippedTools } = dedupeBatchTools(normalizedTools, seenBatchTools);
      for (const skipped of skippedTools) {
        log('info', `  ⏭️ تم استبعاد أداة مكررة داخل نفس الجلسة: "${skipped.tool.name}" (${skipped.reason})`);
      }

      for (const newsItem of uniqueNews) {
        const topicLabel = newsItem.originalTitle
          ? `${newsItem.title} (${newsItem.originalTitle})`
          : `${newsItem.title} [${newsItem.sourceName}]`;
        coveredNewsTopics.push(topicLabel);
      }

      if (isDryRun) {
        dryRunNews.push(...uniqueNews.map(({ originalTitle, defaultCategory, ...rest }) => rest));
        dryRunTools.push(...uniqueTools);
      } else {
        const nr = await saveNewsFiles(uniqueNews, history);
        const tr = await saveToolFiles(uniqueTools, history, existingTools);
        newsSaved += nr.saved;
        newsSkipped += nr.skipped + duplicateNews.length;
        toolsSaved += tr.saved;
        toolsSkipped += tr.skipped + skippedTools.length;

        // Track duplicate-suppressed URLs in history so next run won't re-fetch them
        for (const dup of duplicateNews) {
          if (dup.item.sourceUrl) history.processedUrls.push(dup.item.sourceUrl);
        }
        // Keep prompt aware of newly saved tools in subsequent batches
        for (const tool of uniqueTools) {
          if (tool.name) existingTools.rawNames.push(tool.name);
        }

        // Persist incrementally after every completed batch
        await saveHistory(history);
        hasSavedAnyBatch = true;
      }

      log('success', `  ✓ اكتملت الدفعة ${bIndex + 1}: ${uniqueNews.length} خبر فريد (${duplicateNews.length} مكرر مستبعد)، ${uniqueTools.length} أداة.`);
    } catch (err) {
      failedBatches++;
      log('error', `  ❌ تعذر معالجة الدفعة ${bIndex + 1}: ${err.message}`);
      if (err.isFatalAuth) {
        throw err;
      }
    }

    if (bIndex < batches.length - 1) {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  if (batches.length > 0 && succeededBatches === 0) {
    throw new Error('فشلت جميع دفعات Gemini بالكامل — لن يتم تحديث سجل التاريخ لمنع فقدان الأخبار.');
  }

  return {
    news: dryRunNews,
    tools: dryRunTools,
    newsSaved,
    newsSkipped,
    toolsSaved,
    toolsSkipped,
    succeededBatches,
    failedBatches,
    totalBatches: batches.length,
    stoppedEarly,
  };
}

// ─── Save Content Files ──────────────────────────────────────────
async function saveNewsFiles(newsList, history) {
  const todayStr = new Date().toISOString().split('T')[0];
  const newsDir = path.join(NEWS_DIR, todayStr);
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
    const cleanTags = normalizeTags(item.tags || []);

    const frontmatter = `---
title: ${JSON.stringify(item.title)}
summary: ${JSON.stringify(item.summary)}
category: ${JSON.stringify(category)}
tags: ${JSON.stringify(cleanTags)}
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

    const cleanTags = normalizeTags(tool.tags || []);

    const toolFrontmatter = `---
name: ${JSON.stringify(tool.name)}
description: ${JSON.stringify(tool.description)}
category: ${JSON.stringify(category)}
url: ${JSON.stringify(url)}
pricing: ${JSON.stringify(pricing)}
tags: ${JSON.stringify(cleanTags)}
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
let hasSavedAnyBatch = false;

async function main() {
  try {
    log('step', '🚀 بدء عملية الجلب والتحليل اليومية للأخبار والأدوات...');
    const cairoTime = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Africa/Cairo',
      dateStyle: 'full',
      timeStyle: 'medium',
    }).format(new Date());
    log('info', `⏰ توقيت القاهرة الحالي: ${cairoTime}`);

    // Load deduplication history, existing tools, & recent news
    const history = await loadHistory();
    const isScheduledRun = process.env.GITHUB_EVENT_NAME === 'schedule';
    const todayCairo = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());

    if (isScheduledRun && !isDryRun && history.lastScheduledCairoDate === todayCairo) {
      log('info', `⏭️ تم تنفيذ البحث المجدول اليوم بالفعل (${todayCairo} بتوقيت القاهرة). تخطي لمنع التكرار.`);
      await saveLog();
      return;
    }

    const existingTools = await loadExistingTools();
    const recentNews = await loadRecentNews(2);
    log('info', `📂 سجل التاريخ: ${history.processedUrls.length} رابط محفوظ | أخبار آخر 48 ساعة: ${recentNews.length}`);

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

    // Summarize & persist batch-by-batch (non-destructive on --dry-run)
    const summary = await summarizeAndPersistBatches({
      articles,
      history,
      existingTools,
      recentNews,
    });
    hasSavedAnyBatch = summary.newsSaved > 0 || summary.toolsSaved > 0 || summary.succeededBatches > 0;

    if (isDryRun) {
      log('info', '🧪 وضع التجربة (--dry-run) — لن يتم حفظ الملفات أو سجل التاريخ.');
      console.log('\n' + JSON.stringify({ news: summary.news, tools: summary.tools }, null, 2));
      await saveLog();
      return;
    }

    // Mark scheduled run completed when all batches processed cleanly (or partial save finished without error)
    if (isScheduledRun && !summary.stoppedEarly) {
      history.lastScheduledCairoDate = todayCairo;
      await saveHistory(history);
    }

    log(
      'success',
      `🎉 اكتمل (${summary.succeededBatches}/${summary.totalBatches} دفعة)! أخبار: ${summary.newsSaved} جديد / ${summary.newsSkipped} تخطي | أدوات: ${summary.toolsSaved} جديد / ${summary.toolsSkipped} تخطي`
    );

    await saveLog();
  } catch (err) {
    log('error', `خطأ أثناء تنفيذ عملية الجلب والتلخيص: ${err.message}`, { stack: err.stack });
    await saveLog();
    process.exit(1);
  }
}

// ─── Global Timeout Safety Net ────────────────────────────────────
const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const globalTimeout = setTimeout(async () => {
    log('warn', `⏱️ تم الوصول للحد الأقصى (${GLOBAL_TIMEOUT_MS / 60000} دقيقة). إنهاء العملية بأمان.`);
    await saveLog();
    process.exit(hasSavedAnyBatch && !isDryRun ? 0 : 1);
  }, GLOBAL_TIMEOUT_MS);
  globalTimeout.unref();

  main().finally(() => clearTimeout(globalTimeout));
}
