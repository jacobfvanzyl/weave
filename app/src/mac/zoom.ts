import { getCurrentWebview } from '@tauri-apps/api/webview';
import { useEffect, useRef } from 'react';
import { runShellCommand, useCommand } from '@/app/commands';
import { onMac } from './routes';

const preference = 'weave.appZoom';
// About 69% to 173%. Never pass an unchecked stored value to WebKit.
const inRange = (step: number) => Number.isInteger(step) && step >= -4 && step <= 6;

function savedStep() {
  try {
    const step = Number(localStorage.getItem(preference));
    return inRange(step) ? step : 0;
  } catch {
    return 0;
  }
}

async function apply(step: number, next: number) {
  if (step === next || !inRange(next)) return step;
  // T3 Code's View menu moves half an Electron level per step (WVE-296).
  const scale = 1.2 ** (next / 2);
  try {
    await getCurrentWebview().setZoom(scale);
  } catch {
    console.warn('Unable to change Weave’s zoom.');
    return step;
  }
  // The native window buttons stay put when WebKit scales the title row.
  document.documentElement.style.setProperty('--app-zoom', String(scale));
  try {
    if (next === 0) localStorage.removeItem(preference);
    else localStorage.setItem(preference, String(next));
  } catch { /* Zoom still works for this launch without storage. */ }
  return next;
}

// AppKit matches the menu's =, - and 0 on both keyboards, but neither form of +.
function plus(event: KeyboardEvent) {
  if (!event.metaKey || event.altKey || event.ctrlKey || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.key !== '+' && !(event.shiftKey && event.code === 'Equal')) return;
  event.preventDefault();
  event.stopPropagation();
  runShellCommand('view.zoomIn');
}

/** The Mac webview's scale, independent of a Block's layout and a terminal's font size. */
export function useAppZoom() {
  // Each press starts from the last scale WebKit accepted, even while a key repeats.
  const applied = useRef(Promise.resolve(0));
  const change = (next: (step: number) => number) => {
    applied.current = applied.current.then((step) => apply(step, next(step)));
  };
  useEffect(() => {
    if (!onMac()) return;
    change(savedStep);
    window.addEventListener('keydown', plus, true);
    return () => window.removeEventListener('keydown', plus, true);
  }, []);
  useCommand('view.zoomIn', () => change((step) => step + 1), onMac());
  useCommand('view.zoomOut', () => change((step) => step - 1), onMac());
  useCommand('view.actualSize', () => change(() => 0), onMac());
}
