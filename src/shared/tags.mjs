/**
 * Canonical tag normalization & deduplication helpers.
 * Shared across Astro pages, components, and static JSON endpoints so every
 * tag link and /tag/[tag] route resolves to one deterministic display casing.
 */

const INVALID_TAG_CHARS_RE = /[/\\:?*"<>|]/;

/**
 * Clean a raw tag string by trimming and collapsing repeated whitespace.
 * @param {unknown} tag
 * @returns {string}
 */
export function cleanTag(tag) {
  if (typeof tag !== 'string') return '';
  return tag.trim().replace(/\s+/g, ' ');
}

/**
 * Case-insensitive canonical lookup key for a tag.
 * @param {unknown} tag
 * @returns {string}
 */
export function normalizeTagKey(tag) {
  return cleanTag(tag).toLowerCase();
}

/**
 * Return true if the tag is non-empty and safe to use in a /tag/[tag] URL/path.
 * @param {unknown} tag
 * @returns {boolean}
 */
export function isValidTag(tag) {
  const cleaned = cleanTag(tag);
  return cleaned.length > 0 && !INVALID_TAG_CHARS_RE.test(cleaned);
}

/**
 * Score a tag variant's casing quality for deterministic tie-breaking.
 * Prefers intentional mixed/upper casing (e.g. "UI", "CRISPR", "Code") over all-lowercase.
 * @param {string} variant
 * @returns {number}
 */
function scoreCasing(variant) {
  let score = 0;
  if (/[A-Z]/.test(variant)) score += 100;
  const upperMatches = variant.match(/[A-Z]/g);
  if (upperMatches) score += upperMatches.length;
  return score;
}

/**
 * Build a Map<lowercasedKey, canonicalDisplayTag> from an iterable of raw tags.
 * Picks the most frequent valid casing per case-insensitive group, breaking ties
 * by casing quality and then lexicographically.
 * @param {Iterable<string>} rawTags
 * @returns {Map<string, string>}
 */
export function buildCanonicalTagMap(rawTags) {
  /** @type {Map<string, Map<string, number>>} */
  const groups = new Map();

  for (const raw of rawTags) {
    const cleaned = cleanTag(raw);
    if (!isValidTag(cleaned)) continue;

    const key = cleaned.toLowerCase();
    let variantCounts = groups.get(key);
    if (!variantCounts) {
      variantCounts = new Map();
      groups.set(key, variantCounts);
    }
    variantCounts.set(cleaned, (variantCounts.get(cleaned) || 0) + 1);
  }

  /** @type {Map<string, string>} */
  const canonicalMap = new Map();

  for (const [key, variantCounts] of groups.entries()) {
    let bestVariant = '';
    let bestCount = -1;
    let bestScore = -1;

    for (const [variant, count] of variantCounts.entries()) {
      const score = scoreCasing(variant);
      const isBetter =
        count > bestCount ||
        (count === bestCount &&
          (score > bestScore ||
            (score === bestScore && (bestVariant === '' || variant.localeCompare(bestVariant, 'en') < 0))));

      if (isBetter) {
        bestVariant = variant;
        bestCount = count;
        bestScore = score;
      }
    }

    if (bestVariant) {
      canonicalMap.set(key, bestVariant);
    }
  }

  return canonicalMap;
}

/**
 * Resolve a single tag to its canonical display string using an optional canonical map.
 * @param {unknown} tag
 * @param {Map<string, string>} [canonicalMap]
 * @returns {string}
 */
export function canonicalizeTag(tag, canonicalMap) {
  const cleaned = cleanTag(tag);
  if (!cleaned) return '';
  if (!canonicalMap) return cleaned;
  return canonicalMap.get(cleaned.toLowerCase()) || cleaned;
}

/**
 * Canonicalize and case-insensitively deduplicate a list of tags for display/linking.
 * @param {unknown} tags
 * @param {Map<string, string>} [canonicalMap]
 * @param {{ onlyValid?: boolean }} [options]
 * @returns {string[]}
 */
export function canonicalizeTags(tags, canonicalMap, options = {}) {
  if (!Array.isArray(tags)) return [];
  const { onlyValid = true } = options;
  const seen = new Set();
  /** @type {string[]} */
  const result = [];

  for (const raw of tags) {
    const canonical = canonicalizeTag(raw, canonicalMap);
    if (!canonical) continue;
    if (onlyValid && !isValidTag(canonical)) continue;

    const key = canonical.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(canonical);
  }

  return result;
}

/** @type {Promise<Map<string, string>> | null} */
let cachedCanonicalMapPromise = null;

/** @type {WeakMap<object, Promise<Map<string, string>>>} */
const requestCanonicalMapPromises = new WeakMap();

/**
 * Compute (and memoize during static SSG builds, or per request scope in dev)
 * the canonical tag map across both `news` and `tools` content collections.
 * @param {(collection: any) => Promise<any[]>} getCollectionFn
 * @param {object} [requestScope]
 * @returns {Promise<Map<string, string>>}
 */
export async function getCanonicalTagMap(getCollectionFn, requestScope) {
  const isDev = typeof import.meta !== 'undefined' && Boolean(import.meta.env?.DEV);

  const loadMap = async () => {
    const [allNews, allTools] = await Promise.all([
      getCollectionFn('news'),
      getCollectionFn('tools'),
    ]);

    /** @type {string[]} */
    const rawTags = [];
    for (const item of allNews) {
      if (Array.isArray(item.data?.tags)) rawTags.push(...item.data.tags);
    }
    for (const tool of allTools) {
      if (Array.isArray(tool.data?.tags)) rawTags.push(...tool.data.tags);
    }
    return buildCanonicalTagMap(rawTags);
  };

  if (isDev) {
    if (requestScope && typeof requestScope === 'object') {
      const existingPromise = requestCanonicalMapPromises.get(requestScope);
      if (existingPromise) return existingPromise;

      const scopedPromise = loadMap().catch((err) => {
        requestCanonicalMapPromises.delete(requestScope);
        throw err;
      });
      requestCanonicalMapPromises.set(requestScope, scopedPromise);
      return scopedPromise;
    }
    return loadMap();
  }

  if (!cachedCanonicalMapPromise) {
    cachedCanonicalMapPromise = loadMap().catch((err) => {
      cachedCanonicalMapPromise = null;
      throw err;
    });
  }
  return cachedCanonicalMapPromise;
}
