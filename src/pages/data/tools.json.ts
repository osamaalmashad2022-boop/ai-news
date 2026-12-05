import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { canonicalizeTags, getCanonicalTagMap } from '../../shared/tags.mjs';

interface ToolFeedItem {
  slug: string;
  name: string;
  description: string;
  category: string;
  url: string;
  pricing: 'free' | 'freemium' | 'paid';
  tags: string[];
  addedAt: string;
  logo?: string;
}

export const GET: APIRoute = async () => {
  const [allTools, canonicalTagMap] = await Promise.all([
    getCollection('tools'),
    getCanonicalTagMap(getCollection),
  ]);

  const sortedTools = allTools.sort(
    (a, b) => b.data.addedAt.getTime() - a.data.addedAt.getTime()
  );

  const payload: ToolFeedItem[] = sortedTools.map((tool) => {
    const record: ToolFeedItem = {
      slug: tool.slug,
      name: tool.data.name,
      description: tool.data.description,
      category: tool.data.category,
      url: tool.data.url,
      pricing: tool.data.pricing,
      tags: canonicalizeTags(tool.data.tags, canonicalTagMap),
      addedAt: tool.data.addedAt.toISOString(),
    };

    if (tool.data.logo) {
      record.logo = tool.data.logo;
    }

    return record;
  });

  return new Response(JSON.stringify(payload), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
};
