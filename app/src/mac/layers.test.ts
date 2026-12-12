// The Mac's layers through its core (WVE-236, the local path): opened on a service, placed one at
// a time with the latest place, closed once.
import { describe, expect, it } from 'vitest';
import type { LayerEvent, LayerPlace } from '@/screen/layer';
import { type Core, macLayers, macRoutes } from './routes';

const place = (x: number): LayerPlace => ({ visible: true, box: { x, y: 0, width: 10, height: 10 }, radius: 0, picture: { x, y: 0, width: 10, height: 10 }, pieces: [], viewport: { width: 100, height: 100 } });

function fakeCore(answers: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const channels: { onmessage: (event: LayerEvent) => void }[] = [];
  const core: Core = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      calls.push({ command, args });
      const answer = answers[command];
      return (answer ? await answer(args ?? {}) : undefined) as T;
    },
    channel: () => {
      const channel = { onmessage: (_event: LayerEvent) => {} };
      channels.push(channel);
      return channel as never;
    },
  };
  return { core, calls, channels };
}

describe("the Mac's layers", () => {
  it('open on the service the Host named, and pass on what the core says until closed', async () => {
    const { core, calls, channels } = fakeCore({ screen_layer_open: () => 3 });
    const heard: LayerEvent[] = [];
    const layer = await macLayers(core).open('com.veezee.weave.screen.surfaces.9', (event) => heard.push(event));
    expect(calls[0]).toMatchObject({ command: 'screen_layer_open', args: { service: 'com.veezee.weave.screen.surfaces.9', channel: channels[0] } });
    channels[0].onmessage({ type: 'picture', width: 1600, height: 1200 });
    layer.close();
    layer.close();
    channels[0].onmessage({ type: 'ended' });
    expect(heard).toEqual([{ type: 'picture', width: 1600, height: 1200 }]);
    expect(calls.filter(({ command }) => command === 'screen_layer_close')).toEqual([{ command: 'screen_layer_close', args: { id: 3 } }]);
  });

  it('send one place at a time, the latest, and none once closed', async () => {
    let release = () => {};
    const { core, calls } = fakeCore({
      screen_layer_open: () => 3,
      screen_layer_place: () => new Promise<void>((resolve) => { release = resolve; }),
    });
    const layer = await macLayers(core).open('s', () => {});
    layer.place(place(1));
    layer.place(place(2));
    layer.place(place(3));
    const placed = () => calls.filter(({ command }) => command === 'screen_layer_place').map(({ args }) => (args?.place as LayerPlace).box.x);
    expect(placed()).toEqual([1]);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(placed()).toEqual([1, 3]);
    layer.close();
    layer.place(place(4));
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(placed()).toEqual([1, 3]);
  });

  it('are refused as the core refuses them', async () => {
    const { core } = fakeCore({ screen_layer_open: () => { throw 'no service com.x on this Mac'; } });
    await expect(macLayers(core).open('com.x', () => {})).rejects.toBe('no service com.x on this Mac');
  });

  it("are the Mac's routes' alone", () => {
    expect(macRoutes(fakeCore().core, { layers: true }).screenLayers).toBeDefined();
    expect(macRoutes(fakeCore().core, { layers: false }).screenLayers).toBeUndefined();
  });
});
