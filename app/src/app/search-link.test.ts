import { describe, expect, it } from 'vitest';
import quicklinks from '../../docs/weave-quicklinks.json';
import { parseSearch } from '@/session/work-index';
import { searchLink, searchRequest } from './search-link';

describe('weave search links', () => {
  it('opens each Raycast Quicklink as an empty search or a recognized work filter', () => {
    expect(quicklinks.some(({ link }) => link === 'weave://search')).toBe(true);
    expect(new Set(quicklinks.map(({ link }) => link)).size).toBe(quicklinks.length);
    for (const { link, openWith } of quicklinks) {
      expect(openWith).toBe('Weave');
      const query = searchRequest(link)?.query;
      expect(query).toBeDefined();
      expect(searchLink(query!)).toBe(link);
      if (query) expect(parseSearch(query)).toEqual({ words: [], selected: [query] });
    }
  });

  it('uses only the query text, including punctuation, filter words and non-ASCII text', () => {
    const query = 'type:project is:pinned Café + notes & #42/%';
    const link = searchLink('  ' + query + '  ')!;
    expect(link).toBe('weave://search?q=type%3Aproject+is%3Apinned+Caf%C3%A9+%2B+notes+%26+%2342%2F%25');
    expect(searchRequest(link)).toEqual({ query });
    expect(searchRequest('weave://search/?q=type%3Abot%20is%3Awaiting')).toEqual({ query: 'type:bot is:waiting' });
    expect(searchLink(' ')).toBe('weave://search');
    expect(searchRequest('weave://search')).toEqual({ query: '' });
  });

  it('does not turn a command, unfamiliar destination or malformed text into a search', () => {
    for (const text of ['> Open Virtual Desktop', '  > Go Back', 'a'.repeat(513), 'abc\nxyz', '\u202eread']) {
      expect(searchLink(text)).toBeUndefined();
      expect(searchRequest('weave://search?q=' + encodeURIComponent(text))).toBeUndefined();
    }
    for (const value of [
      'https://search?q=work', 'weave://search/exec?q=work', 'weave://user@search?q=work',
      'weave://search:100?q=work', 'weave://thread/a/b', 'weave://pair-dispatcher?code=one',
      'weave://search?q=one&q=two', 'weave://search?command=thread.new', 'weave://search?q=one#two',
      'weave://search?q=%FF', 'weave://search?q=a%0Ab', 'weave://search?q=one&next=a', 'invalid',
    ]) expect(searchRequest(value), value).toBeUndefined();
  });
});
