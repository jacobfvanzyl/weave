/**
 * Agent HTML is inert input. Copy only supported nodes into the isolated frame.
 * No resource discovery, document navigation, event attributes or executable
 * markup. Generated updates have to pass the same checks as the initial page.
 */
const html = new Set((
  'a abbr article aside b bdi bdo blockquote br button canvas caption cite code col colgroup data dd del ' +
  'details dfn div dl dt em fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ' +
  'input ins kbd label legend li main mark meter nav ol optgroup option output p pre progress q s samp ' +
  'section select small span strong style sub summary sup table tbody td textarea tfoot th thead time tr u ul var wbr'
).split(' '));
export const svg = 'http://www.w3.org/2000/svg';
const vector = new Set((
  'svg g title desc text tspan path rect circle ellipse line polygon polyline defs linearGradient radialGradient ' +
  'stop clipPath mask pattern marker style symbol use'
).split(' '));
const attributes = new Set((
  'alt role title id dir lang class for style tabindex type value checked selected disabled readonly multiple ' +
  'open min max step size required placeholder maxlength rows cols rowspan colspan scope low high optimum ' +
  'width height viewBox preserveAspectRatio x y x1 x2 y1 y2 cx cy r rx ry dx dy d points pathLength ' +
  'fill fill-opacity fill-rule stroke stroke-width stroke-dasharray stroke-dashoffset stroke-linecap ' +
  'stroke-linejoin stroke-opacity opacity transform text-anchor dominant-baseline alignment-baseline ' +
  'textLength lengthAdjust font-size font-style font-family font-weight letter-spacing color ' +
  'marker-start marker-end marker-mid markerWidth markerHeight refX refY orient vector-effect ' +
  'clip-path mask clipPathUnits clip-rule patternUnits gradientUnits gradientTransform offset stop-color stop-opacity'
).split(' '));
const inputs = new Set(['range', 'button', 'number', 'text', 'checkbox', 'radio', 'color']);
const raster = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i;

export function element(tag: string, ns?: string | null) {
  if (ns === svg) return vector.has(tag) ? document.createElementNS(svg, tag) : undefined;
  return html.has(tag) ? document.createElement(tag) : undefined;
}

export function attribute(node: Element, key: string, value: string) {
  if (key === 'src' && node instanceof HTMLImageElement) {
    if (value.length <= 2_800_000 && raster.test(value)) node.src = value;
    return;
  }
  if (key === 'name' && node instanceof HTMLInputElement) {
    node.name = 'visual-' + value;
    return;
  }
  if (key === 'href' && node.localName === 'use' && /^#[\w.-]+$/.test(value)) {
    node.setAttribute(key, value);
    return;
  }
  if (!attributes.has(key) && !/^(?:aria|data)-[\w-]+$/.test(key)) return;
  if (key === 'type' && node instanceof HTMLInputElement && !inputs.has(value)) return;
  if (key === 'tabindex' && !['0', '-1'].includes(value)) return;
  if (node instanceof HTMLCanvasElement && ['width', 'height'].includes(key) && !/^(?:[0-9]{1,3}|[12]\d{3})$/.test(value)) return;
  node.setAttribute(key, value);
}

// Give links a keyboard target, never a navigable href. Only a trusted gesture
// may request the app's own confirmation. Generated JS cannot dispatch it.
function link(node: HTMLAnchorElement, href: string, request: (url: string) => void) {
  if (!/^https?:\/\//i.test(href) || href.length > 4096) return;
  try {
    const url = new URL(href);
    if (url.username || url.password) return;
    node.setAttribute('role', 'link');
    node.tabIndex = 0;
    node.addEventListener('click', event => { if (event.isTrusted) request(url.href); });
    node.addEventListener('keydown', event => {
      if (event.isTrusted && event.key === 'Enter' && !event.repeat) request(url.href);
    });
  } catch { /* The label is still readable. */ }
}

export function populate(target: Element, source: string, request: (url: string) => void) {
  const template = document.createElement('template');
  template.innerHTML = source;
  const scripts: string[] = [];
  let remaining = 12_000;
  function copy(input: Node, parent: Node, depth: number) {
    if (--remaining < 0 || depth > 80) throw new Error('Simplify the document structure.');
    if (input.nodeType === Node.TEXT_NODE) {
      parent.appendChild(document.createTextNode(input.textContent ?? ''));
      return;
    }
    if (!(input instanceof Element)) return;
    if (input.localName === 'script') {
      const type = input.getAttribute('type')?.trim().toLowerCase();
      if (!input.hasAttribute('src') && (!type || type === 'text/javascript' || type === 'application/javascript')) {
        scripts.push(input.textContent ?? '');
      }
      return;
    }
    const node = element(input.localName, input.namespaceURI);
    if (!node) return;
    for (const { name, value } of input.attributes) attribute(node, name, value);
    if (node instanceof HTMLAnchorElement) link(node, input.getAttribute('href') ?? '', request);
    parent.appendChild(node);
    for (const child of input.childNodes) copy(child, node, depth + 1);
  }
  const fragment = document.createDocumentFragment();
  for (const node of template.content.childNodes) copy(node, fragment, 0);
  target.replaceChildren(fragment);
  return scripts;
}
