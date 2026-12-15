/**
 * Fit normal flow and overflowing content. Measuring documentElement.scrollHeight
 * would pin a shorter page to the old viewport. Ignore feedback caused by vh or
 * percentage heights after two corrections at the same width. A new width or a
 * change to the document can start a new measurement.
 */
export function observePage(port: MessagePort) {
  const body = document.body;
  let sent = 0;
  let width = 0;
  let previousViewport = 0;
  let corrections = 0;
  let pending = false;
  const measure = () => {
    pending = false;
    const box = body.getBoundingClientRect();
    const height = Math.max(1, Math.ceil(box.top + Math.max(box.height, body.scrollHeight)));
    if (width !== innerWidth) corrections = 0;
    else if (sent && previousViewport !== innerHeight && height !== sent) {
      if (++corrections > 2) return;
    }
    previousViewport = innerHeight;
    if (height === sent && width === innerWidth) return;
    sent = height;
    width = innerWidth;
    port.postMessage({ kind: 'size', height, width, contentWidth: body.scrollWidth });
  };
  const queue = () => {
    if (!pending) requestAnimationFrame(measure);
    pending = true;
  };
  const changed = () => { corrections = 0; queue(); };
  new ResizeObserver(queue).observe(body);
  new MutationObserver(changed).observe(body, { subtree: true, attributes: true, characterData: true, childList: true });
  window.addEventListener('resize', queue);
  body.addEventListener('load', changed, true);
  document.fonts.addEventListener('loadingdone', changed);
  measure();
}
