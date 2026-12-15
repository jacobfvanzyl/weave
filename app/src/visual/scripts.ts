import { QuickJS } from 'quickjs-wasi';
import wasm from 'quickjs-wasi/quickjs.wasm';
import runtime from './dom.guest.js?raw';
import { attribute, element, populate } from './page';

/** Untrusted script runs only in its own bounded VM. The sole callback takes
 * and returns strings. Treat every argument as forged, including node IDs. */
export async function runScripts(scripts: string[], warn: (text: string) => void) {
  let deadline = Infinity;
  const vm = await QuickJS.create({
    wasm, memoryLimit: 16 * 1024 * 1024, maxStackSize: 256 * 1024,
    interruptHandler: () => performance.now() >= deadline,
  });
  const lifetime = new AbortController();
  function stop() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    vm.dispose();
  }
  addEventListener('pagehide', stop, { once: true, signal: lifetime.signal });
  const nodes: Element[] = [document.body];
  const names = new Map<Element, number>([[document.body, 0]]);
  function ref(node: Element | null, created = false) {
    if (!node || (!created && !document.body.contains(node))) return null;
    if (!names.has(node)) {
      if (nodes.length >= 12_000) throw new Error();
      names.set(node, nodes.push(node) - 1);
    }
    return names.get(node);
  }
  let calls = 0;
  let handlers = 0;
  let warnings = 0;
  let mutations = 0;
  function command(input: string) {
    if (input.length > 64_000 || ++calls > 6000 || performance.now() >= deadline) throw new Error();
    const args: unknown = JSON.parse(input);
    if (!Array.isArray(args) || args.length > 4 || !args.slice(2).every(a => typeof a === 'string')) throw new Error();
    const [op, id, a, b] = args;
    if (!Number.isInteger(id)) throw new Error();
    const node = nodes[id];
    if (!node) throw new Error();
    mutations += input.length;
    if (mutations > 4_000_000) throw new Error();
    switch (op) {
      case 'warning':
        if (++warnings <= 5 && a) warn(a.slice(0, 240));
        break;
      case 'id': return ref(document.getElementById(a));
      case 'query': return ref(node.querySelector(a));
      case 'all': return Array.from(node.querySelectorAll(a), match => ref(match));
      case 'create': return ref(element(a, b) ?? null, true);
      case 'children': return Array.from(node.children, child => ref(child));
      case 'remove': if (id !== 0) node.remove(); break;
      case 'append': {
        const index = Number(a);
        if (Number.isInteger(index) && index > 0 && nodes[index]) node.appendChild(nodes[index]);
        break;
      }
      case 'box': return node.getBoundingClientRect().toJSON();
      case 'computed': return getComputedStyle(node).getPropertyValue(a);
      case 'style': {
        if (!(node instanceof HTMLElement || node instanceof SVGElement)) return null;
        if (b !== undefined) node.style.setProperty(a, b);
        return node.style.getPropertyValue(a);
      }
      case 'html':
        if (a !== undefined) {
          populate(node, a, () => {});
          return null;
        }
        return node.innerHTML.slice(0, 64_000);
      case 'checked':
        if (!(node instanceof HTMLInputElement)) return null;
        if (a !== undefined) node.checked = a === 'true';
        return node.checked;
      case 'text':
        if (a !== undefined) node.textContent = a;
        return node.textContent;
      case 'value':
        if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement ||
            node instanceof HTMLTextAreaElement || node instanceof HTMLOutputElement) {
          if (a !== undefined) node.value = a;
          return node.value;
        }
        return null;
      case 'set': if (b !== undefined) attribute(node, a, b); break;
      case 'get': return node.getAttribute(a);
      case 'on': {
        if (++handlers > 512 || !['input', 'change', 'click', 'toggle'].includes(a)) throw new Error();
        node.addEventListener(a, event => {
          if (event.isTrusted) evaluate(() => {
            const message = vm.newString(JSON.stringify({ index: b, id, type: a }));
            vm.callFunction(dispatch, vm.undefined, message);
          });
        }, { signal: lifetime.signal });
        break;
      }
      default: throw new Error();
    }
    return null;
  }
  function evaluate(body: () => void) {
    if (lifetime.signal.aborted) return;
    calls = 0;
    mutations = 0;
    deadline = performance.now() + 120;
    try {
      vm.withScope(body);
    } catch {
      stop();
      warn('Some interactions are unavailable.');
    }
  }
  const send = vm.newFunction('dom', input => {
    try {
      if (input?.isString) return vm.newString(JSON.stringify(command(input.toString())));
    } catch { /* Never return an exception or its WebView stack into the VM. */ }
    return vm.newString('null');
  });
  vm.setProp(vm.global, 'weaveDOM', send);
  send.dispose();
  const dispatch = vm.evalCode(runtime, 'dom.js');
  evaluate(() => {
    for (const script of scripts) vm.evalCode(script, 'visual.js');
  });
}
