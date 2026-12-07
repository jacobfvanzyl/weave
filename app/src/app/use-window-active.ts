import { useEffect, useState } from 'react';

const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

/**
 * Whether the app window is currently visible and focused. Used so hiding the Mac window or
 * switching to another app doesn't silently mark newly arriving Bot messages as read (WVE-265).
 */
export function useWindowActive(): boolean {
  const [active, setActive] = useState(isVisible);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const onVisibility = () => {
      setActive(isVisible());
    };
    const onFocus = () => setActive(isVisible());
    const onBlur = () => setActive(false);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);
  return active;
}
