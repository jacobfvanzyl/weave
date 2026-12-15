// Each test starts a private machine Host and keeps the installed Host untouched.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Connector } from '../connection';

const repository = resolve(import.meta.dirname, '../../../..');
export const weave = join(repository, 'target/debug/weave');
const fakeScreen = join(repository, 'target/debug/weave-fake-screen');

/** Whether the debug binaries are there; the integration tests skip without them. */
export const devHostAvailable = () => existsSync(weave);
/** Whether the dev Host has terminals: the debug holder is beside `weave`. */
export const devHostHasTerminals = () => devHostAvailable() && existsSync(join(repository, 'target/debug/weave-holder'));

export const devHostHasScreens = () => devHostAvailable() && existsSync(fakeScreen);

export type DevHost = {
  /** Its directory (`WEAVE_DAEMON_DIR`). */
  dir: string;
  /** The Unix socket local clients use. */
  socket: string;
  /** A directory threads can run in. */
  cwd: string;
  /**
   * Stops the Host as `weave daemon restart --now` does, its running turns cut off and its open
   * threads suspended, and starts it again in the same directory, with the same config.
   */
  restart(): Promise<void>;
  /** Stops it as `restart` does, and leaves it stopped until `up`. */
  down(): Promise<void>;
  up(): Promise<void>;
  stop(): Promise<void>;
};

export const freePort = () => {
  const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = server;
  server.stop(true);
  return port;
};

export const until = async (ready: () => boolean | Promise<boolean>, what: string, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`Didn't get ${what} within ${ms} ms.`);
    await Bun.sleep(50);
  }
};

export async function startDevHost({ screens = false } = {}): Promise<DevHost> {
  // Its sockets, a holder's among them, need a short path: macOS allows 104 bytes, and its
  // per-user temporary directory takes half of them.
  const root = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'weave-host-'));
  const config = join(root, 'config.toml');
  const cwd = join(root, 'work');
  await Bun.write(join(cwd, 'README.md'), 'A directory for test threads.\n');
  await writeFile(config, '');
  const daemon = join(root, 'daemon');
  const socket = join(daemon, 'daemon.sock');
  const fixture = join(root, 'screen');
  if (screens) await mkdir(fixture);
  const spawn = () => Bun.spawn([weave, 'daemon', 'run', '--config', config], {
    env: {
      ...process.env, WEAVE_DAEMON_DIR: daemon,
      // Never start an installed screen helper or inherit another test's fixture.
      WEAVE_SCREEN_HELPER: screens ? fakeScreen : join(root, 'no-screen-helper'),
      WEAVE_FAKE_SCREEN_DIR: fixture,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  let host = spawn();
  // SIGTERM stops it as `weave daemon stop` does, letting running turns end first (WVE-143); a
  // second stops it at once, as `--now` does. It removes its socket on the way out.
  const halt = async () => {
    host.kill();
    await Bun.sleep(100);
    if (host.exitCode === null && host.signalCode === null) host.kill();
    await host.exited;
  };
  const stop = async () => {
    await halt();
    await rm(root, { recursive: true, force: true });
  };
  const started = async () => {
    try {
      await until(() => existsSync(socket), 'its socket');
    } catch (error) {
      await stop();
      throw error;
    }
  };
  await started();
  const up = async () => {
    host = spawn();
    await started();
  };
  const restart = async () => {
    await halt();
    await up();
  };
  return { dir: daemon, socket, cwd, restart, down: halt, up, stop };
}

/** The Host's Unix socket as a transport: one JSON-RPC message per line. */
export const unixConnector = (path: string): Connector => (events) => {
  let buffer = '';
  const decoder = new TextDecoder();
  return Bun.connect({
    unix: path,
    socket: {
      data(_socket, data) {
        buffer += decoder.decode(data, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (line.trim()) events.message(line);
        }
      },
      close() {
        events.closed({});
      },
    },
  }).then((socket) => ({
    send: (message: string) => { socket.write(`${message}\n`); },
    close: () => { socket.end(); },
  }));
};
