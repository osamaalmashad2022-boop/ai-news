/**
 * constants.mjs — مصدر موحد للثوابت المشتركة (التصنيفات، نماذج التسعير، إلخ)
 * يُستخدم في كل من Astro components و scripts و content schema
 */

export const CATEGORIES = [
  'نماذج لغوية',
  'توليد الصور والفيديو',
  'الصوت',
  'البرمجة',
  'الأبحاث',
  'الأعمال والتمويل',
  'السياسات والأخلاقيات',
  'أدوات وتطبيقات',
];

export const VALID_PRICING = ['free', 'freemium', 'paid'];

// ─── Deduplication Constants & Helpers ──────────────────────────────
export const KNOWN_TOOL_ALIASES = {
  cursoride: 'cursor',
  chatgptdesktopappforlinux: 'chatgptdesktopforlinux',
  modelhardwarestandard: 'modelhardwarestandardmhs',
  mhsmodelhardwarestandard: 'modelhardwarestandardmhs',
  ciscoantares: 'antares',
  sunoai: 'suno',
  seedance: 'seedance',
  wan30: 'wan30',
  basedashconnectorgallery: 'basedash',
  musewonderfull: 'musewonder',
  claudecoworkchromeextension: 'claudecowork',
  claudecoworkbrowser: 'claudecowork',
  pairpersonalairouter: 'pair',
  personalairouter: 'pair',
  nvidiapersonalairouter: 'pair',
  pair: 'pair',
  geminiagentforgooglecloud: 'googlecloudgeminiagent',
  googlecloudgeminiagent: 'googlecloudgeminiagent',
  anthropicwatermarkdetectionapi: 'anthropicwatermarkapi',
  anthropicwatermarkverificationapi: 'anthropicwatermarkapi',
  harnessbyautonomous: 'harnessautonomous',
  harness104: 'harnessautonomous',
  harness: 'harnessautonomous',
  harness2: 'googleharness2',
  gptlive1api: 'gptlive',
  gptlive1: 'gptlive',
  drexmaxv1: 'drexmax',
  perplexityteammates: 'perplexityteammates',
  teammatesbyperplexity: 'perplexityteammates',
  geminiomni12flash: 'geminiomni12flash',
  googleomni12flash: 'geminiomni12flash',
  museglimmer: 'museglimmer',
  glimmer: 'museglimmer',
};

export const COMPANY_PREFIXES = [
  'googlecloud', 'googledeepmind', 'deepmind', 'google',
  'openai', 'microsoft', 'anthropic', 'meta', 'apple', 'tencent',
  'cisco', 'amazon', 'mistralai', 'mistral', 'bytedance', 'baidu', 'alibaba',
  'nvidia', 'xai', 'minimax', 'cohere', 'stabilityai', 'stability',
  'midjourney', 'huggingface', 'salesforce', 'adobe', 'ibm', 'cerebras',
  'groq', 'sambanova', 'togetherai', 'together', 'blackforestlabs', 'naceai', 'nace',
  'جوجل', 'غوغل', 'ميتا', 'مايكروسوفت', 'أوبن_إيه_آي', 'أوبن_أي_آي', 'أنثروبيك', 'إنفيديا', 'آبل'
];

export const GENERIC_SUFFIXES = [
  'ai', 'app', 'tool', 'tools', 'platform', 'studio', 'ide', 'bot',
  'model', 'models', 'assistant', 'technologies', 'labs', 'research',
  'browser', 'extension', 'connector', 'plugin', 'plugins', 'api',
  'framework', 'suite', 'system', 'preview',
];

export const NEWS_DOMAINS = [
  'techcrunch.com', 'theverge.com', 'the-decoder.com', 'marktechpost.com',
  'arstechnica.com', 'wired.com', 'venturebeat.com', 'technologyreview.com',
  'bensbites.com', 'news.ycombinator.com', 'google.com/search',
];

export const PLATFORM_DOMAINS = [
  'github.com', 'huggingface.co', 'gitlab.com', 'bitbucket.org',
  'google.com', 'twitter.com', 'x.com', 'linkedin.com', 'youtube.com',
  'producthunt.com', 'reddit.com', 'medium.com', 'substack.com',
];

export function getCanonicalToolKey(name) {
  if (!name || typeof name !== 'string') return '';
  let s = name.trim();

  // 1. Acronym extraction from parentheses (e.g. "NVIDIA Personal AI Router (PAIR)" -> "pair")
  const parenMatch = s.match(/\(([^)]+)\)/);
  let acronym = '';
  if (parenMatch) {
    const inside = parenMatch[1].trim();
    if (/^[A-Za-z0-9]{2,8}$/.test(inside)) {
      acronym = inside.toLowerCase();
    }
  }

  const rawNorm = s.replace(/\([^)]*\)/g, ' ').toLowerCase().replace(/[^\w\u0600-\u06FF]/g, '');
  if (KNOWN_TOOL_ALIASES[rawNorm]) {
    return KNOWN_TOOL_ALIASES[rawNorm];
  }

  // 2. Strip "by <Company>" or "from <Company>" ONLY when author matches a known company prefix
  // Prevents distinct makers' tools (e.g. "SideKick By Open") from collapsing into unrelated tools ("Sidekick™")
  const byMatch = s.match(/^(.+?)\s+(?:by|from)\s+(.+)$/i);
  if (byMatch && byMatch[1].trim().length >= 3) {
    const authorNorm = byMatch[2].toLowerCase().replace(/[^\w\u0600-\u06FF]/g, '');
    if (COMPANY_PREFIXES.some((prefix) => authorNorm.startsWith(prefix))) {
      s = byMatch[1].trim();
    }
  }

  // 3. Remove parenthetical content
  s = s.replace(/\([^)]*\)/g, ' ').toLowerCase();

  // 4. Clean non-alphanumeric (keep Arabic letters)
  s = s.replace(/[^\w\u0600-\u06FF]/g, ' ');

  let words = s.split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';

  const directNorm = words.join('');
  if (KNOWN_TOOL_ALIASES[directNorm]) {
    return KNOWN_TOOL_ALIASES[directNorm];
  }
  if (acronym && KNOWN_TOOL_ALIASES[acronym]) {
    return KNOWN_TOOL_ALIASES[acronym];
  }

  // Pop generic suffixes from end (NOT standalone numbers, so versions like GPT-5 vs GPT-5.6 are preserved)
  while (words.length > 1 && GENERIC_SUFFIXES.includes(words[words.length - 1])) {
    words.pop();
  }

  // 5. Check company prefixes (including 2-word prefixes like "google cloud")
  let hasCompanyPrefix = false;
  let companyToken = '';
  if (words.length > 2) {
    const twoWord = words[0] + words[1];
    if (COMPANY_PREFIXES.includes(twoWord)) {
      hasCompanyPrefix = true;
      companyToken = twoWord;
      words.splice(0, 2);
    }
  }
  if (!hasCompanyPrefix && words.length > 1 && COMPANY_PREFIXES.includes(words[0])) {
    hasCompanyPrefix = true;
    companyToken = words[0];
    words.shift();
  }

  // Pop generic suffixes again if exposed by company prefix removal
  while (words.length > 1 && GENERIC_SUFFIXES.includes(words[words.length - 1])) {
    words.pop();
  }

  // Strip v1 suffix specifically if attached to word (e.g. "drexmaxv1" -> "drexmax")
  if (words.length > 0 && /v1$/i.test(words[words.length - 1]) && words[words.length - 1].length > 4) {
    words[words.length - 1] = words[words.length - 1].replace(/v1$/i, '');
  }

  // Remove internal generic filler token if present (e.g. ["kling", "ai", "40"] -> ["kling", "40"])
  if (words.length > 2 && words[1] === 'ai') {
    words.splice(1, 1);
  }

  // 6. Safeguard: If remaining words are purely generic, do NOT strip company prefix
  // Prevents "Meta AI" colliding with "Mistral AI" or "Google Labs" colliding with "OpenAI Labs"
  const areAllRemainingGeneric = words.every((w) => GENERIC_SUFFIXES.includes(w) || w.length <= 1);

  let key = '';
  if (areAllRemainingGeneric && hasCompanyPrefix) {
    key = companyToken + words.join('');
  } else {
    key = words.join('');
  }

  if (KNOWN_TOOL_ALIASES[key]) {
    key = KNOWN_TOOL_ALIASES[key];
  }
  if (acronym && KNOWN_TOOL_ALIASES[acronym]) {
    key = KNOWN_TOOL_ALIASES[acronym];
  }

  return key;
}

export function extractProductHuntSlug(url) {
  if (!url || typeof url !== 'string') return null;
  const match = url.match(/producthunt\.com\/(?:products|posts)\/([a-zA-Z0-9_-]+)/i);
  return match ? match[1].toLowerCase() : null;
}

export function extractCanonicalToolUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (NEWS_DOMAINS.some((domain) => host.includes(domain))) return null;

    const cleanPath = u.pathname.replace(/\/+$/, '').toLowerCase();

    // If host is a generic platform without at least 2 path segments (e.g. github.com without /owner/repo),
    // it cannot serve as a distinct tool URL
    if (PLATFORM_DOMAINS.some((domain) => host.includes(domain))) {
      const segments = cleanPath.split('/').filter(Boolean);
      if (segments.length < 2) return null;
    }

    return `${host}${cleanPath}`;
  } catch {
    return null;
  }
}

export function getUrlTrustRank(url) {
  if (!url || typeof url !== 'string') return 0;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (NEWS_DOMAINS.some((domain) => host.includes(domain))) return 1; // news domain
    if (host.includes('producthunt.com')) return 2; // directory listing
    return 3; // official domain
  } catch {
    return 0;
  }
}

export function isOfficialToolUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (NEWS_DOMAINS.some((domain) => host.includes(domain))) return false;
    if (PLATFORM_DOMAINS.some((domain) => host.includes(domain))) {
      const segments = parsed.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
      if (segments.length < 1) return false;
    }
    return true;
  } catch {
    return false;
  }
}
