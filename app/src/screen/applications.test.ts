import { afterEach, describe, expect, it, vi } from 'vitest';
import { openScreenStream } from './stream';
import { screenSocket } from './testing';

const desktop = { id: 0, title: '', app: 'Virtual Desktop', pid: 0, width: 1280, height: 800, scale: 2, onScreen: false };
const app = { id: '41df9312-93ce-4a61-80d3-530214fd519a', name: 'TextEdit', bundleId: 'com.apple.TextEdit' };
const other = { id: '7e811557-ca91-4eb0-af70-097f2b0b9b79', name: 'Preview', bundleId: 'com.apple.Preview' };

function viewer(available = true) {
  const { host, connect } = screenSocket();
  const stream = openScreenStream({ url: 'u', ticket: 't', size: { width: 320, height: 200 }, codecs: ['h264'] }, {
    opened() {}, frame() {}, format() {}, closed() {},
  }, connect);
  host.open();
  host.say({ window: desktop, codec: 'h264' });
  host.say({ desktop: { windows: [], ...(available ? { canOpenApps: true } : {}) } });
  const apps = stream.applications;
  const choose = async () => {
    const choices = apps.list();
    host.say({ applications: { items: [app, other] } });
    expect(await choices).toEqual([app, other]);
  };
  return { apps, host, stream, choose };
}

afterEach(() => vi.useRealTimers());

describe('a Virtual Desktop app list', () => {
  it('uses an explicit list request, then only the chosen id, once', async () => {
    const { apps, host, choose } = viewer();
    expect(host.said()).toHaveLength(1);
    await choose();
    await expect(apps.open('/Applications/Example.app')).rejects.toThrow(/Refresh/);
    const opening = apps.open(app.id);
    await expect(apps.open(app.id)).rejects.toThrow();
    await expect(apps.list()).rejects.toThrow(/starting/);
    host.say({ applicationOpened: { id: other.id, error: 'Not my request' } });
    host.say({ applicationOpened: { id: app.id } });
    await opening;
    await expect(apps.open(other.id)).rejects.toThrow(/Refresh/);
    expect(host.said().slice(1)).toEqual([{ applications: {} }, { openApplication: { id: app.id } }]);
  });

  it('shares an in-flight list and invalidates earlier choices on refresh or loss of the desktop', async () => {
    const { apps, host, choose } = viewer(false);
    await expect(apps.list()).rejects.toThrow(/can’t open/);
    host.say({ desktop: { windows: [], canOpenApps: true } });
    const first = apps.list();
    expect(apps.list()).toBe(first);
    host.say({ applications: { items: [app] } });
    await first;
    const second = apps.list();
    await expect(apps.open(app.id)).rejects.toThrow();
    host.say({ applications: { items: [], error: 'Check Accessibility' } });
    await expect(second).rejects.toThrow(/Accessibility/);
    await choose();
    host.say({ desktop: { windows: [] } });
    host.say({ desktop: { windows: [], canOpenApps: true } });
    await expect(apps.open(app.id)).rejects.toThrow();
    expect(host.said().slice(1)).toEqual([{ applications: {} }, { applications: {} }, { applications: {} }]);
  });

  it('expires a list and allows a new choice after a launch fails without retrying it', async () => {
    vi.useFakeTimers();
    const { apps, host, choose } = viewer();
    await choose();
    vi.advanceTimersByTime(60_000);
    await expect(apps.open(app.id)).rejects.toThrow(/expired/);
    await choose();
    const opening = apps.open(app.id);
    host.say({ applicationOpened: { id: app.id, error: 'Choose a window' } });
    await expect(opening).rejects.toThrow('Choose a window');
    await expect(apps.open(app.id)).rejects.toThrow(/Refresh/);
    await choose();
    expect(host.said().filter((message) => 'openApplication' in (message as object))).toHaveLength(1);
  });

  it('drops pending requests on stream close and accepts no choices from a different viewer', async () => {
    const first = viewer();
    const second = viewer();
    await first.choose();
    await expect(second.apps.open(app.id)).rejects.toThrow();
    const pending = second.apps.list();
    second.stream.close();
    await expect(pending).rejects.toThrow(/can’t open/);
    const launching = first.apps.open(app.id);
    first.host.close(1001);
    await expect(launching).rejects.toThrow(/Check the windows/);
    expect(first.host.said()).toHaveLength(3);
  });

  it('times out a missing reply, never resends and admits a fresh explicit request', async () => {
    vi.useFakeTimers();
    const { apps, host, choose } = viewer();
    const waiting = expect(apps.list()).rejects.toThrow(/too long/);
    await vi.advanceTimersByTimeAsync(10_000);
    await waiting;
    await choose();
    const launching = expect(apps.open(other.id)).rejects.toThrow(/Check the windows/);
    await vi.advanceTimersByTimeAsync(12_000);
    await launching;
    host.say({ applicationOpened: { id: other.id } });
    expect(host.said()).toHaveLength(4);
    await choose();
  });
});
