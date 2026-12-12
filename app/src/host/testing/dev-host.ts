/// <reference types="bun" />
// A dev weave Host for integration tests: the repository's debug `weave`, in a directory of its own
// (`WEAVE_DAEMON_DIR`), so it never touches an installed Host, with the fake agent as `fake`.
// `fake-minimal` is the fake agent advertising nothing optional, steering included, and
// `fake-auth` one that needs signing in, and `gone` a command that exits 127 before it starts,
// as a missing `npx` does (WVE-245). With the debug holder beside `weave`, it has terminals
// too. The app reaches it through a dev Dispatcher it joins (`dev-dispatcher.ts`), and tests on
// its computer through its Unix socket (`unixConnector`): a Host listens for nothing else
// (WVE-197). Its directory is new, so it never touches Tailscale Serve, which only a Host that
// served remote clients before does, to remove its old entry. Build the binaries first:
//
//   (cd .. && cargo build -p weave-cli -p weave-fake-agent -p weave-holder)
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Connector } from '../connection';

const repository = resolve(import.meta.dirname, '../../../..');
export const weave = join(repository, 'target/debug/weave');
const fakeAgent = join(repository, 'target/debug/weave-fake-agent');
const fakeScreen = join(repository, 'target/debug/weave-fake-screen');

/** Whether the debug binaries are there; the integration tests skip without them. */
export const devHostAvailable = () => existsSync(weave) && existsSync(fakeAgent);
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
  await writeFile(config, [
    '[agents.fake]',
    `command = ${JSON.stringify(fakeAgent)}`,
    '',
    '[agents.fake-minimal]',
    `command = ${JSON.stringify(fakeAgent)}`,
    'env = { WEAVE_FAKE_AGENT_MINIMAL = "1" }',
    '',
    '[agents.fake-auth]',
    `command = ${JSON.stringify(fakeAgent)}`,
    `env = { WEAVE_FAKE_AGENT_REQUIRE_AUTH = "1", WEAVE_FAKE_AGENT_STATE = ${JSON.stringify(join(root, 'fake-auth.json'))} }`,
    '',
    '[agents.gone]',
    'command = "/bin/sh"',
    `args = ["-c", ${JSON.stringify("echo 'loading' >&2; echo 'weave-agent: line 0: exec: npx: not found' >&2; exit 127")}]`,
    '',
  ].join('\n'));
  const daemon = join(root, 'daemon');
  const socket = join(daemon, 'daemon.sock');
  const fixture = join(root, 'screen');
  if (screens) await mkdir(fixture);
  const spawn = () => Bun.spawn([weave, 'daemon', 'run', '--config', config], {
    env: {
      ...process.env, WEAVE_DAEMON_DIR: daemon, WEAVE_FAKE_AGENT_STATE: join(root, 'fake-agent.json'),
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
