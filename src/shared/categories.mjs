export const CATEGORY_PAGE_SIZE = 24;

/**
 * Return sorted news entries matching a given category (newest first).
 * @param {any[]} allNews
 * @param {string} category
 */
export function getSortedCategoryNews(allNews, category) {
  return allNews
    .filter((item) => item.data?.category === category)
    .sort((a, b) => b.data.publishedAt.getTime() - a.data.publishedAt.getTime());
}

/**
 * Compute page slice and pagination metadata for a category archive page.
 * @param {any[]} sortedNews
 * @param {number} page
 * @param {number} [pageSize]
 */
export function sliceCategoryPage(sortedNews, page, pageSize = CATEGORY_PAGE_SIZE) {
  const totalCount = sortedNews.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  const start = (currentPage - 1) * pageSize;
  const items = sortedNews.slice(start, start + pageSize);

  return {
    items,
    totalCount,
    totalPages,
    currentPage,
    pageSize,
  };
}
