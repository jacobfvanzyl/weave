// A screen stream's Host end and a decoder, by hand, for the screen's tests: WebCodecs isn't in
// the test environment.
import { vi } from 'vitest';
import type { StreamSocket } from '@/terminal/web/stream';

/** The Host's end of a stream, by hand. */
export const screenSocket = () => {
  const sent: (string | Uint8Array)[] = [];
  let subprotocol = '';
  const socket: StreamSocket = {
    binaryType: '',
    readyState: 0,
    bufferedAmount: 0,
    send: (data) => { sent.push(data); },
    close: vi.fn(),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  const host = {
    sent,
    said: () => sent.map((data) => JSON.parse(String(data)) as unknown),
    subprotocol: () => subprotocol,
    open() {
      (socket as { readyState: number }).readyState = 1;
      socket.onopen?.({});
    },
    say: (message: unknown) => socket.onmessage?.({ data: JSON.stringify(message) }),
    frame(timestamp: number, keyframe: boolean, unit = [0, 0, 0, 1, 7]) {
      const bytes = new Uint8Array(10 + unit.length);
      bytes[0] = 2;
      bytes[1] = keyframe ? 1 : 0;
      new DataView(bytes.buffer).setBigUint64(2, BigInt(timestamp));
      bytes.set(unit, 10);
      socket.onmessage?.({ data: bytes.buffer });
    },
    close: (code: number, reason = '') => socket.onclose?.({ code, reason }),
  };
  const connect = (_url: string, asked: string) => {
    subprotocol = asked;
    return socket;
  };
  return { socket, host, connect };
};
