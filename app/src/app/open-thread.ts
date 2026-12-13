import { useEffect, useRef } from 'react';

// A cold launch waits for the shell. Only the last tap (thread or item) is relevant.
type Target = { thread: string } | { item: string };
let handler: ((target: Target) => void) | undefined;
let waiting: Target | undefined;

function request(target: Target) {
  if (handler) handler(target);
  else waiting = target;
}

export const requestOpenThread = (thread: string) => request({ thread });
export const requestOpenInbox = (item: string) => request({ item });

/** An external link carries only the opaque item ID. Never interpret it as a thread or action. */
export function inboxLink(url: string) {
  return /^weave:\/\/inbox\/([a-zA-Z0-9_-]{1,128})$/.exec(url)?.[1];
}

export function useOpenThreadRequests(open: (key: string) => void, inbox: (id: string) => void) {
  const latest = useRef({ open, inbox });
  latest.current = { open, inbox };
  useEffect(() => {
    const own = (target: Target) => 'thread' in target ? latest.current.open(target.thread) : latest.current.inbox(target.item);
    handler = own;
    if (waiting) {
      const target = waiting;
      waiting = undefined;
      own(target);
    }
    return () => {
      if (handler === own) handler = undefined;
    };
  }, []);
}
