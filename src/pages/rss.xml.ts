import rss from '@astrojs/rss';
import { getCollection } from 'astro:content';
import type { APIContext } from 'astro';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const RSS_MAX_ITEMS = 100;

export async function GET(context: APIContext) {
  const news = await getCollection('news');
  const sortedNews = [...news]
    .sort((a, b) => b.data.publishedAt.getTime() - a.data.publishedAt.getTime())
    .slice(0, RSS_MAX_ITEMS);

  return rss({
    title: 'نبض الذكاء - أخبار الذكاء الاصطناعي اليومية',
    description: 'أهم أخبار وابتكارات الذكاء الاصطناعي ملخصة باللغة العربية وموثقة يومياً من المصادر العالمية',
    site: context.site || 'https://ai-news-osama.vercel.app',
    items: sortedNews.map((item) => ({
      title: item.data.title,
      pubDate: item.data.publishedAt,
      description: item.data.summary,
      link: `/news/${item.slug}/`,
      customData: `<sourceUrl>${escapeXml(item.data.sourceUrl)}</sourceUrl><sourceName>${escapeXml(item.data.sourceName)}</sourceName><category>${escapeXml(item.data.category)}</category>`,
    })),
    customData: `<language>ar</language>`,
  });
}

