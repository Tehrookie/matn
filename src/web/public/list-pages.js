/** Read a complete public list; keep the resource, filter and limit on every page. */
export async function collectListPages(path, key, load) {
  const items = [];
  const seen = new Set();
  let cursor = null;
  do {
    const url = new URL(path, "http://platform.local");
    if (cursor !== null) url.searchParams.set("cursor", cursor);
    const page = await load(url.pathname + url.search);
    if (!Array.isArray(page[key]) || !(page.nextCursor === null || typeof page.nextCursor === "string")) {
      throw new Error("invalid_list_page");
    }
    items.push(...page[key]);
    cursor = page.nextCursor;
    if (cursor !== null) {
      if (!cursor || seen.has(cursor)) throw new Error("invalid_list_cursor");
      seen.add(cursor);
    }
  } while (cursor !== null);
  return items;
}

export async function fetchListPages(path, key) {
  return collectListPages(path, key, async url => {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("list_unavailable");
    return response.json();
  });
}
