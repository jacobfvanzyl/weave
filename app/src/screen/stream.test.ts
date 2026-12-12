import { describe, expect, it } from 'vitest';
import type { ScreenWindow } from '@/host/protocol';
import { type ScreenStreamEvents, openScreenStream } from './stream';
import { screenSocket } from './testing';

const WINDOW: ScreenWindow = { id: 42, title: 'Docs', app: 'Safari', pid: 7, width: 800, height: 600, scale: 2, onScreen: true };

const recorded = () => {
  const log: string[] = [];
  const events: ScreenStreamEvents = {
    opened: (window, codec) => log.push(`opened ${window.id} ${codec}`),
    format: ({ codec, width, height }) => log.push(`format ${codec} ${width}x${height}`),
    frame: ({ keyframe, timestamp, data }, bytes) => log.push(`frame ${timestamp}${keyframe ? ' key' : ''} ${data.length}/${bytes}`),
    window: ({ title, width, height }) => log.push(`window ${title} ${width}x${height}`),
    display: (display) => log.push(display.virtual ? `display ${display.width}x${display.height} @${display.scale}` : `kept: ${display.reason}`),
    closed: ({ code, end }) => log.push(`closed ${code}${end ? ` ${end.kind}${end.kind === 'failed' ? `: ${end.message}` : ''}` : ''}`),
  };
  return { log, events };
};

describe('a screen stream', () => {
  it('opens with its ticket, the Block’s size and the codecs it decodes, on the screen subprotocol', () => {
    const { host, connect } = screenSocket();
    const { events } = recorded();
    openScreenStream({ url: 'ws://127.0.0.1:1/key', ticket: 'tk', size: { width: 1200, height: 800 }, codecs: ['hevc', 'h264'] }, events, connect);
    expect(host.subprotocol()).toBe('weave-screen');
    host.open();
    expect(host.said()).toEqual([{ ticket: 'tk', size: { width: 1200, height: 800 }, codecs: ['hevc', 'h264'] }]);
  });

  it('takes the first text frame for Opened, though a later one shares its `window`, then formats, frames and windows', () => {
    const { host, connect } = screenSocket();
    const { log, events } = recorded();
    openScreenStream({ url: 'u', ticket: 't', size: { width: 1, height: 1 }, codecs: ['h264'] }, events, connect);
    host.open();
    // A frame before Opened isn't the stream's yet.
    host.frame(0, true);
    host.say({ window: WINDOW, codec: 'h264' });
    host.say({ format: { codec: 'avc1.640028', width: 1600, height: 1200, description: 'AQID' } });
    host.frame(1, true);
    host.frame(2, false, [0, 0, 0, 2, 1, 2]);
    host.say({ window: { title: 'Docs — edited', width: 900, height: 700, scale: 2 } });
    expect(log).toEqual([
      'opened 42 h264',
      'format avc1.640028 1600x1200',
      'frame 1 key 5/15',
      'frame 2 6/16',
      'window Docs — edited 900x700',
    ]);
  });

  it('hears whether input reaches the window, and sends input as the client’s text frames', () => {
    const { host, connect } = screenSocket();
    const heard: unknown[] = [];
    const stream = openScreenStream({ url: 'u', ticket: 't', size: { width: 1, height: 1 }, codecs: [] }, { ...recorded().events, input: (input) => heard.push(input) }, connect);
    host.open();
    host.say({ window: WINDOW, codec: 'hevc' });
    host.say({ input: { available: false, reason: 'Accessibility isn’t allowed' } });
    stream.send({ pointer: { action: 'down', x: 0.5, y: 0.25, clicks: 1 } });
    stream.send({ text: { text: 'hi' } });
    expect(heard).toEqual([{ available: false, reason: 'Accessibility isn’t allowed' }]);
    expect(host.said().slice(1)).toEqual([{ pointer: { action: 'down', x: 0.5, y: 0.25, clicks: 1 } }, { text: { text: 'hi' } }]);
  });

  it('uses the latest size and scale when a device rotates before the connection opens', () => {
    const { host, connect } = screenSocket();
    const stream = openScreenStream({
      url: 'u', ticket: 't', size: { width: 1440, height: 1000 }, scale: 2, codecs: ['h264'], ownDisplay: true,
    }, recorded().events, connect);
    stream.resize({ width: 1060, height: 1440 }, 2);
    stream.resize({ width: 560, height: 790 }, 1);
    stream.send({ text: { text: 'never buffer input' } });
    expect(host.said()).toEqual([]);
    host.open();
    expect(host.said()).toEqual([{
      ticket: 't', size: { width: 560, height: 790 }, scale: 1, codecs: ['h264'], ownDisplay: true,
    }]);
    stream.resize({ width: 560, height: 900 }, 1);
    expect(host.said()[1]).toEqual({ resize: { width: 560, height: 900, scale: 1 } });
  });

  it('asks for a keyframe and tells the Block’s new size', () => {
    const { host, connect } = screenSocket();
    const stream = openScreenStream({ url: 'u', ticket: 't', size: { width: 1, height: 1 }, codecs: [] }, recorded().events, connect);
    host.open();
    stream.keyframe();
    stream.resize({ width: 640, height: 480 });
    // No codecs named: the Host takes HEVC.
    expect(host.said()).toEqual([{ ticket: 't', size: { width: 1, height: 1 } }, { keyframe: {} }, { resize: { width: 640, height: 480 } }]);
  });

  it('ends saying the window closed, or why the capture failed, before the Host closes it', () => {
    const closed = screenSocket();
    const one = recorded();
    openScreenStream({ url: 'u', ticket: 't', size: { width: 1, height: 1 }, codecs: [] }, one.events, closed.connect);
    closed.host.open();
    closed.host.say({ window: WINDOW, codec: 'hevc' });
    closed.host.say({ closed: {} });
    closed.host.close(4011);
    expect(one.log).toEqual(['opened 42 hevc', 'closed 4011 closed']);

    const failed = screenSocket();
    const two = recorded();
    openScreenStream({ url: 'u', ticket: 't', size: { width: 1, height: 1 }, codecs: ['h264'] }, two.events, failed.connect);
    failed.host.open();
    // A client that can't decode the window's codec is told so in place of Opened.
    failed.host.say({ error: { message: 'the window is captured in HEVC, which this client does not decode' } });
    failed.host.close(4012);
    expect(two.log).toEqual(['closed 4012 failed: the window is captured in HEVC, which this client does not decode']);
  });

  it('closed from this end says nothing more', () => {
    const { host, socket, connect } = screenSocket();
    const { log, events } = recorded();
    const stream = openScreenStream({ url: 'u', ticket: 't', size: { width: 1, height: 1 }, codecs: [] }, events, connect);
    host.open();
    stream.close();
    expect(socket.close).toHaveBeenCalled();
    host.close(1000);
    expect(log).toEqual([]);
  });

  it('asks for a display of the window’s own with this device’s pixels per CSS pixel, and tells the ratio with a resize', () => {
    const { host, connect } = screenSocket();
    const stream = openScreenStream({ url: 'u', ticket: 't', size: { width: 800, height: 600 }, codecs: ['hevc'], ownDisplay: true, scale: 2 }, recorded().events, connect);
    host.open();
    stream.resize({ width: 640, height: 480 }, 3);
    expect(host.said()).toEqual([
      { ticket: 't', size: { width: 800, height: 600 }, codecs: ['hevc'], ownDisplay: true, scale: 2 },
      { resize: { width: 640, height: 480, scale: 3 } },
    ]);

    // Not asking leaves the field out, as an older client's `Open` did.
    const plain = screenSocket();
    openScreenStream({ url: 'u', ticket: 't', size: { width: 1, height: 1 }, codecs: [], scale: 1 }, recorded().events, plain.connect);
    plain.host.open();
    expect(plain.host.said()).toEqual([{ ticket: 't', size: { width: 1, height: 1 }, scale: 1 }]);
  });

  it('hears where the window is: on a display of its own, or kept where it was, and the stream goes on', () => {
    const { host, connect } = screenSocket();
    const { log, events } = recorded();
    openScreenStream({ url: 'u', ticket: 't', size: { width: 1, height: 1 }, codecs: [], ownDisplay: true }, events, connect);
    host.open();
    host.say({ window: WINDOW, codec: 'hevc' });
    host.say({ display: { virtual: true, id: 7, width: 1600, height: 1260, scale: 2, windowWidth: 800, windowHeight: 600, fitted: true } });
    host.say({ display: { virtual: false, reason: 'No Accessibility.' } });
    host.frame(1, true);
    expect(log).toEqual(['opened 42 hevc', 'display 1600x1260 @2', 'kept: No Accessibility.', 'frame 1 key 5/15']);
  });
});
