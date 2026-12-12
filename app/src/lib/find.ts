/** Find always takes literal text. Bound both the field and a wrapped terminal line's carry. */
export const FIND_LIMIT = 512;

export function findPattern(needle: string) {
  return new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
}
