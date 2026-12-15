export type FileReference = { destination: string; path: string; name: string; location: string };

export function reference(destination: string, inline = false): FileReference | undefined {
  const position = /(?::([1-9]\d*)(?::([1-9]\d*))?|#L([1-9]\d*)(?:-L?([1-9]\d*))?)$/.exec(destination);
  let path = destination.slice(0, position?.index);
  try {
    path = decodeURIComponent(path.replace(/^file:\/\/(?:localhost)?(?=\/)/i, ''));
  } catch {
    return;
  }
  const local = path.replace(/^[a-z]:(?=[\\/])/i, '');
  if (/^[\\/]{2}|[:?#\p{Cc}\p{Cf}]/u.test(local)) return;
  const parts = path.split(/[\\/]/);
  const name = parts.at(-1);
  if (!name || !/(?:\.\p{Letter}[\p{Letter}\p{Number}_+-]*|^(?:README|LICENSE|Makefile|Dockerfile))$/u.test(name)) return;
  // Be stricter with code, where commands, versions and domains look like filenames.
  if (inline && (
    (parts.length === 1 && !position) || /[\s"'|<>*;&=]/.test(path)
    || /^(?:localhost|[^/]+\.(?:com|net|io|org|dev|app|co|uk))$/i.test(parts[0])
    || (parts.length > 1 && /^[\w-]+\.[\w.-]+$/.test(parts[0]))
  )) return;
  const [, line, column, start, end] = position ?? [];
  const location = line ? ':' + line + (column ? ':' + column : '') : start ? ':' + start + (end ? '–' + end : '') : '';
  return { destination, path, name, location };
}

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MarkdownNode[];
  data?: { hProperties?: Record<string, unknown> };
};

/** Preserve the original destination before link hardening rewrites a relative path against
 * the app URL. The attribute is a string on an inert control, never a navigation target. */
export function fileReferences() {
  return (tree: MarkdownNode) => {
    const definitions = new Map<string, string>();
    function index(node: MarkdownNode) {
      if (node.type === 'definition' && node.url && node.identifier && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, node.url);
      }
      node.children?.forEach(index);
    }
    function walk(node: MarkdownNode) {
      if (node.type === 'inlineCode' && node.value && reference(node.value, true)) {
        node.children = [{ ...node }];
        node.type = 'link';
        node.url = node.value;
        delete node.value;
      }
      if (node.type === 'link' || node.type === 'linkReference') {
        const url = node.url ?? definitions.get(node.identifier ?? '');
        if (url && reference(url)) {
          // No scheme, file URI or device-relative URL survives as a live href.
          if (node.type === 'link') node.url = '#file-reference';
          node.data = { ...node.data, hProperties: { ...node.data?.hProperties, dataFileDestination: url } };
        }
        return;
      }
      node.children?.forEach(walk);
    }
    index(tree);
    walk(tree);
  };
}

// Paths are just text from the producing Host. Never resolve them against the device's
// filesystem or cwd. Add the shortest distinguishing prefix only for repeated basenames.
export function labelsFor(paths: Set<string>) {
  const labels = new Map<string, string>();
  if (paths.size < 2) return labels;
  // Count suffixes in a tree. Avoid constructing all possible strings for long paths.
  type Branch = { count: number; children: Map<string, Branch> };
  const root = new Map<string, Branch>();
  const entries = [...paths].map((path) => {
    let children = root;
    const suffix = path.normalize().split(/[\\/]/).reverse().map((part) => {
      const branch = children.get(part) ?? { count: 0, children: new Map<string, Branch>() };
      children.set(part, branch);
      branch.count++;
      children = branch.children;
      return { part, branch };
    });
    return { path, suffix };
  });
  for (const { path, suffix } of entries) {
    if (suffix[0].branch.count < 2) continue;
    const parts = [];
    for (const { part, branch } of suffix) {
      parts.push(part);
      if (branch.count === 1) break;
    }
    labels.set(path, parts.reverse().join('/'));
  }
  return labels;
}
