/** A reusable work search, such as a Raycast Quicklink. Never a command, a selected
 * result, a Dispatcher identity or a request to open anything the search finds. */
export type SearchRequest = { query: string };

const allowed = (query: string) => query.length <= 512 && !query.trimStart().startsWith('>')
  && !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069\ufffd]/u.test(query);

export function searchLink(value: string): string | undefined {
  if (!allowed(value)) return;
  const query = value.trim();
  return query ? `weave://search?${new URLSearchParams({ q: query })}` : 'weave://search';
}

export function searchRequest(link: string): SearchRequest | undefined {
  if (link.length > 8192 || /[\r\n\t]/.test(link)) return;
  try {
    const url = new URL(link);
    if (url.protocol !== 'weave:' || url.host !== 'search' || url.username || url.password
      || (url.pathname && url.pathname !== '/') || url.hash) return;
    const keys = [...url.searchParams.keys()];
    if (keys.length > 1 || (keys.length && keys[0] !== 'q')) return;
    const query = url.searchParams.get('q') ?? '';
    if (allowed(query)) return { query: query.trim() };
  } catch {
    // Unrecognized links are ignored.
  }
}
