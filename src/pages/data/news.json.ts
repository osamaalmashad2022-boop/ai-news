import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { canonicalizeTags, getCanonicalTagMap } from '../../shared/tags.mjs';

interface NewsFeedItem {
  slug: string;
  title: string;
  summary: string;
  category: string;
  sourceName: string;
  publishedAt: string;
  importance: number;
  tags: string[];
  image?: string;
}

export const GET: APIRoute = async () => {
  const [allNews, canonicalTagMap] = await Promise.all([
    getCollection('news'),
    getCanonicalTagMap(getCollection),
  ]);

  const sortedNews = allNews.sort(
    (a, b) => b.data.publishedAt.getTime() - a.data.publishedAt.getTime()
  );

  const payload: NewsFeedItem[] = sortedNews.map((item) => {
    const record: NewsFeedItem = {
      slug: item.slug,
      title: item.data.title,
      summary: item.data.summary,
      category: item.data.category,
      sourceName: item.data.sourceName,
      publishedAt: item.data.publishedAt.toISOString(),
      importance: item.data.importance || 3,
      tags: canonicalizeTags(item.data.tags, canonicalTagMap).slice(0, 3),
    };

    if (item.data.image) {
      record.image = item.data.image;
    }

    return record;
  });

  return new Response(JSON.stringify(payload), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
};
