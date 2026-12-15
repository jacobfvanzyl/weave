// Evaluated in QuickJS. Neither these wrappers nor any return value is a WebView object.
((call) => {
  delete globalThis.weaveDOM;
  const request = (op, node, ...args) => JSON.parse(call(JSON.stringify([op, node, ...args])));
  const callbacks = [];
  const nodes = new Map();
  const kebab = key => String(key).replace(/[A-Z]/g, ch => '-' + ch.toLowerCase());
  function get(id) {
    if (id == null) return null;
    if (!nodes.has(id)) nodes.set(id, new Element(id));
    return nodes.get(id);
  }
  class Element {
    constructor(id) { this.idNumber = id; }
    get style() {
      const style = {
        getPropertyValue: key => request('style', this.idNumber, String(key)),
        setProperty: (name, value) => request('style', this.idNumber, String(name), String(value))
      };
      return new Proxy(style, {
        get: (_, key) => style[key] ?? style.getPropertyValue(kebab(key)),
        set: (_, key, value) => { style.setProperty(kebab(key), value); return true; }
      });
    }
    get dataset() {
      return new Proxy({}, {
        get: (_, key) => this.getAttribute('data-' + kebab(key)) ?? undefined,
        set: (_, key, value) => { this.setAttribute('data-' + kebab(key), value); return true; }
      });
    }
    get classList() {
      const values = new Set((this.getAttribute('class') || '').split(/\s+/).filter(Boolean));
      const write = () => this.setAttribute('class', [...values].join(' '));
      return {
        contains: value => values.has(value),
        add: (...names) => { names.forEach(name => values.add(name)); write(); },
        remove: (...names) => { names.forEach(name => values.delete(name)); write(); },
        toggle: (value, force = !values.has(value)) => {
          if (force) values.add(value); else values.delete(value);
          write();
          return !!force;
        }
      };
    }
    get id() { return this.getAttribute('id'); }
    set id(value) { this.setAttribute('id', value); }
    get className() { return this.getAttribute('class') || ''; }
    set className(value) { this.setAttribute('class', value); }
    get children() { return request('children', this.idNumber).map(get); }
    getBoundingClientRect() { return request('box', this.idNumber); }
    get clientWidth() { return this.getBoundingClientRect().width; }
    get clientHeight() { return this.getBoundingClientRect().height; }
    get innerHTML() { return request('html', this.idNumber); }
    set innerHTML(value) { request('html', this.idNumber, String(value)); }
    get innerText() { return this.textContent; }
    set innerText(value) { this.textContent = value; }
    get textContent() { return request('text', this.idNumber); }
    set textContent(value) { request('text', this.idNumber, String(value ?? '')); }
    get value() { return request('value', this.idNumber); }
    set value(value) { request('value', this.idNumber, String(value)); }
    get checked() { return request('checked', this.idNumber); }
    set checked(value) { request('checked', this.idNumber, String(!!value)); }
    appendChild(other) { request('append', this.idNumber, String(other.idNumber)); return other; }
    append(...items) { items.forEach(other => this.appendChild(other)); }
    replaceChildren(...items) { this.textContent = ''; this.append(...items); }
    remove() { request('remove', this.idNumber); }
    getAttribute(key) { return request('get', this.idNumber, String(key)); }
    setAttribute(key, value) { request('set', this.idNumber, String(key), String(value)); }
    querySelector(selector) { return get(request('query', this.idNumber, String(selector))); }
    querySelectorAll(selector) { return request('all', this.idNumber, String(selector)).map(get); }
    set onclick(fn) { this.addEventListener('click', fn); }
    set oninput(fn) { this.addEventListener('input', fn); }
    set onchange(fn) { this.addEventListener('change', fn); }
    addEventListener(name, callback) {
      const index = callbacks.push(callback) - 1;
      request('on', this.idNumber, String(name), String(index));
    }
  }
  globalThis.window = globalThis;
  globalThis.getComputedStyle = node => ({
    getPropertyValue: key => request('computed', node.idNumber, String(key))
  });
  const warn = (...parts) => request('warning', 0, parts.join(' ').slice(0, 240));
  globalThis.console = { warn, error: warn, log() {}, debug() {}, info() {} };
  globalThis.document = {
    body: get(0),
    documentElement: get(0),
    createElement(name) { return get(request('create', 0, String(name))); },
    createElementNS(ns, name) { return get(request('create', 0, String(name), String(ns))); },
    getElementById(id) { return get(request('id', 0, String(id))); },
    querySelector(selector) { return get(0).querySelector(selector); },
    querySelectorAll(selector) { return get(0).querySelectorAll(selector); }
  };
  return (message) => {
    const { index, id, type } = JSON.parse(message);
    const target = get(id);
    callbacks[index].call(target, { type, target, currentTarget: target });
  };
})(globalThis.weaveDOM);
