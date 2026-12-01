export const RSS_FEEDS = [
  // كبرى الشركات والمختبرات
  { name: 'OpenAI', url: 'https://openai.com/news/rss.xml', categoryDefault: 'نماذج لغوية' },
  { name: 'Google DeepMind', url: 'https://deepmind.google/blog/rss.xml', categoryDefault: 'نماذج لغوية' },
  // Anthropic does not have an official RSS feed (returns 404); news from Anthropic are actively covered via TechCrunch, The Verge, The Decoder, etc.
  // { name: 'Anthropic', url: 'https://www.anthropic.com/rss.xml', categoryDefault: 'نماذج لغوية', optional: true },
  { name: 'Hugging Face', url: 'https://huggingface.co/blog/feed.xml', categoryDefault: 'البرمجة' },
  { name: 'Meta AI', url: 'https://engineering.fb.com/feed/', categoryDefault: 'الأبحاث' },

  // منصات الأخبار التقنية المتخصصة
  { name: 'TechCrunch AI', url: 'https://techcrunch.com/category/artificial-intelligence/feed/', categoryDefault: 'الأعمال والتمويل' },
  { name: 'VentureBeat AI', url: 'https://venturebeat.com/category/ai/feed/', categoryDefault: 'الأعمال والتمويل' },
  { name: 'The Verge AI', url: 'https://www.theverge.com/rss/index.xml', categoryDefault: 'أدوات وتطبيقات' },
  { name: 'MIT Tech Review', url: 'https://www.technologyreview.com/topic/artificial-intelligence/feed', categoryDefault: 'الأبحاث' },
  { name: 'The Decoder', url: 'https://the-decoder.com/feed/', categoryDefault: 'نماذج لغوية' },
  { name: 'MarkTechPost', url: 'https://www.marktechpost.com/feed/', categoryDefault: 'الأبحاث' },
  { name: 'Ars Technica AI', url: 'https://feeds.arstechnica.com/arstechnica/index', categoryDefault: 'أدوات وتطبيقات' },
  { name: 'Wired AI', url: 'https://www.wired.com/feed/category/business/latest/rss', categoryDefault: 'الأعمال والتمويل' },

  // اكتشاف الأدوات الجديدة
  { name: 'Product Hunt', url: 'https://www.producthunt.com/feed', categoryDefault: 'أدوات وتطبيقات' },
  { name: "Ben's Bites", url: 'https://bensbites.com/feed', categoryDefault: 'أدوات وتطبيقات' },
];

import { CATEGORIES } from '../src/shared/constants.mjs';

export { CATEGORIES };
