/**
 * dedupe-tools.mjs — فحص وتنظيف الأدوات المكررة في دليل الأدوات
 * يقوم بحذف الملفات المكررة وضمان بقاء نسخة واحدة فريدة ونظيفة لكل أداة
 * Usage: node scripts/dedupe-tools.mjs [--dry-run]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getCanonicalToolKey,
  extractProductHuntSlug,
  extractCanonicalToolUrl,
  isOfficialToolUrl,
  getUrlTrustRank,
  normalizeTags,
} from '../src/shared/constants.mjs';

const isDryRun = process.argv.includes('--dry-run');
const toolsDir = path.join(process.cwd(), 'src', 'content', 'tools');

function normalizeName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/[^\w\u0600-\u06FF]/g, '')
    .replace(/\s+/g, '');
}

async function parseToolFile(file) {
  const filePath = path.join(toolsDir, file);
  const content = await fs.readFile(filePath, 'utf-8');

  const nameMatch = content.match(/^name:\s*(.+)$/m);
  const urlMatch = content.match(/^url:\s*(.+)$/m);
  const descMatch = content.match(/^description:\s*(.+)$/m);
  const addedAtMatch = content.match(/^addedAt:\s*(.+)$/m);
  const pricingMatch = content.match(/^pricing:\s*(.+)$/m);
  const categoryMatch = content.match(/^category:\s*(.+)$/m);
  const tagsMatch = content.match(/^tags:\s*(.+)$/m);

  let name = '';
  let url = '';
  let description = '';
  let addedAt = '';
  let pricing = 'freemium';
  let category = 'أدوات وتطبيقات';
  let tags = [];

  try { if (nameMatch) name = JSON.parse(nameMatch[1]); } catch { name = nameMatch?.[1] || ''; }
  try { if (urlMatch) url = JSON.parse(urlMatch[1]); } catch { url = urlMatch?.[1] || ''; }
  try { if (descMatch) description = JSON.parse(descMatch[1]); } catch { description = descMatch?.[1] || ''; }
  try { if (addedAtMatch) addedAt = JSON.parse(addedAtMatch[1]); } catch { addedAt = addedAtMatch?.[1] || ''; }
  try { if (pricingMatch) pricing = JSON.parse(pricingMatch[1]); } catch { pricing = pricingMatch?.[1] || ''; }
  try { if (categoryMatch) category = JSON.parse(categoryMatch[1]); } catch { category = categoryMatch?.[1] || ''; }
  try { if (tagsMatch) tags = JSON.parse(tagsMatch[1]); } catch { tags = []; }

  name = name.trim();
  url = url.trim();

  return {
    file,
    filePath,
    name,
    normName: normalizeName(name),
    canonicalKey: getCanonicalToolKey(name),
    phSlug: extractProductHuntSlug(url),
    canonicalUrl: extractCanonicalToolUrl(url),
    url,
    description: description.trim(),
    addedAt: addedAt || new Date().toISOString(),
    pricing,
    category,
    tags,
    content,
  };
}

function mergeToolGroup(best, group) {
  // Aggregate and normalize tags from all members of the group
  const rawTags = [...(best.tags || [])];
  for (const item of group) {
    for (const tag of item.tags || []) {
      if (tag && typeof tag === 'string' && tag.trim()) {
        rawTags.push(tag.trim());
      }
    }
  }
  const mergedTags = normalizeTags(rawTags);

  // Select richest description
  let richestDesc = best.description;
  for (const item of group) {
    if (item.description && item.description.length > richestDesc.length) {
      richestDesc = item.description;
    }
  }

  // Upgrade to official website URL if best had a news URL but another duplicate had official
  let bestUrl = best.url;
  if (!isOfficialToolUrl(bestUrl)) {
    for (const item of group) {
      if (isOfficialToolUrl(item.url)) {
        bestUrl = item.url;
        break;
      }
    }
  }

  return `---
name: ${JSON.stringify(best.name)}
description: ${JSON.stringify(richestDesc)}
category: ${JSON.stringify(best.category || 'أدوات وتطبيقات')}
url: ${JSON.stringify(bestUrl)}
pricing: ${JSON.stringify(best.pricing || 'freemium')}
tags: ${JSON.stringify(mergedTags)}
addedAt: ${JSON.stringify(best.addedAt)}
---

${richestDesc}
`;
}

const COMMON_4LETTER_WORDS = new Set([
  'live', 'labs', 'code', 'link', 'mode', 'view', 'open', 'data',
  'flow', 'chat', 'base', 'mind', 'work', 'real', 'drop', 'tool',
  'zone', 'ring', 'play', 'mesh', 'edge', 'rust', 'plus', 'next',
  'lite', 'fast', 'core', 'pack', 'lens', 'sync', 'desk', 'zero',
  'mini', 'peak', 'spot', 'loop', 'grid', 'poly', 'node', 'feed',
]);

function isRandomHashSuffix(filename) {
  const match = filename.match(/-([a-z0-9]{4})\.md$/i);
  if (!match) return false;
  const suffix = match[1].toLowerCase();
  if (COMMON_4LETTER_WORDS.has(suffix)) return false;
  return /\d/.test(suffix) || !/[aeiou]/.test(suffix);
}

function selectBestTool(group) {
  return [...group].sort((a, b) => {
    // 1. Penalize "by <Company>", "for <Company>", extension / connector / feature / hash variants
    const aVariant = /\s+(?:by|from)\s+|\bfor\s+(?:google|openai|microsoft|meta|apple)\b|\(chrome extension\)|\(extension\)|connector gallery|-browser|\bv1\b/i.test(a.name) || isRandomHashSuffix(a.file);
    const bVariant = /\s+(?:by|from)\s+|\bfor\s+(?:google|openai|microsoft|meta|apple)\b|\(chrome extension\)|\(extension\)|connector gallery|-browser|\bv1\b/i.test(b.name) || isRandomHashSuffix(b.file);
    if (!aVariant && bVariant) return -1;
    if (aVariant && !bVariant) return 1;

    // 2. Prefer true official website > ProductHunt directory > news articles
    const aRank = getUrlTrustRank(a.url);
    const bRank = getUrlTrustRank(b.url);
    if (aRank !== bRank) return bRank - aRank;

    // 3. Prefer shorter, cleaner canonical tool name
    if (a.name.length !== b.name.length) {
      return a.name.length - b.name.length;
    }

    // 4. Prefer older timestamp
    const aTime = new Date(a.addedAt).getTime() || 0;
    const bTime = new Date(b.addedAt).getTime() || 0;
    return aTime - bTime;
  })[0];
}

async function main() {
  console.log(`🔍 بدء عملية فحص وإزالة التكرارات من مجلد الأدوات...${isDryRun ? ' [وضع التجربة --dry-run]' : ''}`);
  const files = await fs.readdir(toolsDir);
  const tools = [];

  for (const file of files) {
    if (!file.endsWith('.md')) continue;
    tools.push(await parseToolFile(file));
  }

  console.log(`📁 إجمالي ملفات الأدوات الحالية: ${tools.length} ملف`);

  // Union-Find graph clustering for complete, transitive duplicate detection
  const parent = new Map();
  function find(i) {
    if (!parent.has(i)) parent.set(i, i);
    if (parent.get(i) !== i) parent.set(i, find(parent.get(i)));
    return parent.get(i);
  }
  function union(i, j) {
    const rootI = find(i);
    const rootJ = find(j);
    if (rootI !== rootJ) parent.set(rootI, rootJ);
  }

  for (let i = 0; i < tools.length; i++) {
    for (let j = i + 1; j < tools.length; j++) {
      const a = tools[i];
      const b = tools[j];

      // Condition 1: Same canonical key
      if (a.canonicalKey && a.canonicalKey === b.canonicalKey) {
        union(a.file, b.file);
        continue;
      }

      // Condition 2: Same normalized name
      if (a.normName && a.normName === b.normName) {
        union(a.file, b.file);
        continue;
      }

      // Condition 3: Shared official URL or ProductHunt product slug AND related name
      const samePH = a.phSlug && b.phSlug && a.phSlug === b.phSlug;
      const sameUrl = a.canonicalUrl && b.canonicalUrl && a.canonicalUrl === b.canonicalUrl;
      if (samePH || sameUrl) {
        const nameRel =
          a.normName.includes(b.normName) ||
          b.normName.includes(a.normName) ||
          (a.canonicalKey && b.canonicalKey && (a.canonicalKey.includes(b.canonicalKey) || b.canonicalKey.includes(a.canonicalKey)));
        if (nameRel) {
          union(a.file, b.file);
        }
      }
    }
  }

  const clusters = new Map();
  tools.forEach((t) => {
    const root = find(t.file);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(t);
  });

  let removedCount = 0;
  let duplicateGroupsCount = 0;

  for (const group of clusters.values()) {
    if (group.length > 1) {
      duplicateGroupsCount++;
      const best = selectBestTool(group);
      console.log(`\n🔹 معالجة تكرار [${best.name}] (${group.length} ملفات):`);
      console.log(`   ✅ الإبقاء على: ${best.file} (الرابط: ${best.url})`);

      // Merge metadata (tags, richest description, official URL)
      if (!isDryRun) {
        const mergedContent = mergeToolGroup(best, group);
        await fs.writeFile(best.filePath, mergedContent, 'utf-8');
      }

      for (const candidate of group) {
        if (candidate.file !== best.file) {
          if (!isDryRun) {
            await fs.unlink(candidate.filePath);
          }
          console.log(`   🗑️ حذف المكرر: ${candidate.file} (${candidate.name})`);
          removedCount++;
        }
      }

      // If the kept file has a random hash suffix, clean it up if target doesn't exist
      if (isRandomHashSuffix(best.file)) {
        const cleanFileName = best.file.replace(/-[a-z0-9]{4}\.md$/, '.md');
        if (cleanFileName !== best.file) {
          const cleanPath = path.join(toolsDir, cleanFileName);
          try {
            await fs.access(cleanPath);
          } catch {
            if (!isDryRun) {
              await fs.rename(best.filePath, cleanPath);
            }
            console.log(`   ✨ ترقية اسم الملف Canonical: ${best.file} → ${cleanFileName}`);
          }
        }
      }
    }
  }

  console.log(`\n========================================`);
  console.log(`✅ اكتمل التنظيف!`);
  console.log(`   - مجموعات التكرار المعالجة: ${duplicateGroupsCount}`);
  console.log(`   - الملفات المكررة المحذوفة: ${removedCount}`);
  console.log(`   - الأدوات الفريدة المتبقية: ${tools.length - removedCount}`);
  console.log(`========================================\n`);
}

main().catch((err) => {
  console.error('❌ خطأ أثناء إزالة التكرارات:', err);
  process.exit(1);
});
