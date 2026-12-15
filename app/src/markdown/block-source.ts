import { createContext, useContext } from 'react';
import type { ExtraProps } from 'streamdown';

// Offsets on a Markdown node are local to the block that Streamdown parsed. Keeping the
// source in context leaves it out of the DOM, and lets controls copy a single table or fence.
export const BlockSource = createContext('');

export function useBlockSource(node: ExtraProps['node']) {
  const source = useContext(BlockSource);
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  return start == null || end == null ? undefined : source.slice(start, end);
}
