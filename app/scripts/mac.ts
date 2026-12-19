// Builds the Mac app (ADR 0032, WVE-204) in release and installs it in ~/Applications, replacing
// the one there, so `weave://` links open it.
//
//   bun scripts/mac.ts install [--open] [--with-projects]
//
// It signs with the Apple Development identity of the iOS app's team when this Mac has one,
// otherwise ad hoc (`WEAVE_SIGNING_IDENTITY` names another, `-` for ad hoc). Nothing is notarized,
// and the app doesn't update itself: run this again after pulling. A Weave already running quits
// first, and opens again after.
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const [command, ...rest] = process.argv.slice(2);

const run = async (args: string[], options: { quiet?: boolean; env?: Record<string, string> } = {}) => {
  const child = Bun.spawn(args, {
    stdout: options.quiet ? 'pipe' : 'inherit',
    stderr: options.quiet ? 'pipe' : 'inherit',
    cwd: root,
    env: { ...process.env, ...options.env },
  });
  const output = options.quiet ? await new Response(child.stdout).text() : '';
  if ((await child.exited) !== 0) throw new Error(`${args.join(' ')} failed`);
  return output;
};

/** The team the iPad's and iPhone's app signs with (`bundle.iOS.developmentTeam`). */
const team = async () => {
  const config = await Bun.file(resolve(root, 'src-tauri/tauri.conf.json')).json() as { bundle?: { iOS?: { developmentTeam?: string } } };
  return config.bundle?.iOS?.developmentTeam;
};

/** The Apple Development identity of the iOS app's team, or ad hoc. */
const identity = async () => {
  const named = process.env.WEAVE_SIGNING_IDENTITY;
  if (named) return named;
  const wanted = await team();
  const listed = await run(['security', 'find-identity', '-v', '-p', 'codesigning'], { quiet: true });
  for (const [, name] of listed.matchAll(/"(Apple Development: [^"]+)"/g)) {
    const pem = await run(['security', 'find-certificate', '-c', name, '-p'], { quiet: true });
    const openssl = Bun.spawn(['openssl', 'x509', '-noout', '-subject'], { stdin: new TextEncoder().encode(pem), stdout: 'pipe' });
    const subject = await new Response(openssl.stdout).text();
    if (wanted && subject.includes(`OU=${wanted}`)) return name;
  }
  return '-';
};

// Private PandoFS access is only required for an installation with the Mac
// sync engine. Do not restart the Host, an active transfer or any shell.
async function installProjectTools(signing: string, app: string) {
  const wanted = await team();
  if (!wanted || signing === '-') throw new Error('The Project tools require the development team signature.');
  const verify = async (path: string) => {
    await run(['codesign', '--verify', '--strict', path]);
    const result = Bun.spawnSync(['codesign', '-d', '--verbose=4', path]);
    if (!result.success || !result.stderr.toString().split('\n').includes('TeamIdentifier=' + wanted)) {
      throw new Error('Unexpected signing team for ' + path);
    }
  };
  await verify(app);
  const bin = resolve(homedir(), '.local/bin');
  await mkdir(bin, { recursive: true });
  const dir = await mkdtemp(resolve(bin, '.weave-setup-'));
  const tools = [
    ['weave', '..'],
    ['weave-sync-engine', '../pandofs'],
  ] as const;
  try {
    for (const [name, source] of tools) {
      const target = resolve(root, source, 'target');
      await run([
        'cargo', 'build', '--release', '--locked', '--manifest-path', resolve(root, source, 'Cargo.toml'),
        '--target-dir', target, '--bin', name,
      ], { env: { CARGO_NET_GIT_FETCH_WITH_CLI: 'true' } });
      const file = resolve(dir, name);
      await cp(resolve(target, 'release', name), file);
      await chmod(file, 0o755);
      await run(['codesign', '--force', '--sign', signing, '--identifier', 'com.veezee.weave.' + name, file]);
      await verify(file);
    }
    await run([resolve(dir, 'weave'), 'projects', 'sync', '--help'], { quiet: true });
    // New invocations use the verified copies. Running processes keep their
    // open executable, and the next scheduled pass uses the new version.
    for (const [name] of [...tools].reverse()) await rename(resolve(dir, name), resolve(bin, name));
    console.log('Installed the Weave CLI and folder sync engine.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const running = async () => (await Bun.spawn(['pgrep', '-x', 'weave-app']).exited) === 0;

switch (command) {
  case 'install': {
    const signing = await identity();
    console.log(`Signing with ${signing === '-' ? 'an ad hoc signature' : signing}.`);
    await run(['bun', '--bun', 'run', 'tauri', 'build', '--bundles', 'app'], { env: { APPLE_SIGNING_IDENTITY: signing } });
    const built = resolve(root, 'src-tauri/target/release/bundle/macos/Weave.app');
    if (!existsSync(built)) throw new Error(`Tauri built no app at ${built}.`);
    const apps = resolve(homedir(), 'Applications');
    await mkdir(apps, { recursive: true });
    const installed = resolve(apps, 'Weave.app');
    const dir = await mkdtemp(resolve(apps, '.weave-setup-'));
    const staged = resolve(dir, 'Weave.app');
    const previous = resolve(dir, 'previous.app');
    let wasRunning = false;
    let keep = false;
    try {
      await cp(built, staged, { recursive: true, verbatimSymlinks: true });
      await run(['codesign', '--verify', '--deep', '--strict', staged]);
      if (rest.includes('--with-projects')) await installProjectTools(signing, staged);
      wasRunning = await running();
      if (wasRunning) {
        await run(['osascript', '-e', 'quit app "Weave"']);
        for (let tries = 0; tries < 100 && await running(); tries += 1) await Bun.sleep(100);
        if (await running()) throw new Error('Weave is still running. The installed app is unchanged.');
      }
      if (existsSync(installed)) await rename(installed, previous);
      try {
        await rename(staged, installed);
      } catch (error) {
        if (existsSync(previous)) {
          keep = true;
          await rename(previous, installed);
          keep = false;
        }
        throw error;
      }
    } finally {
      if (keep) console.error('The previous app is still at ' + previous);
      else await rm(dir, { recursive: true, force: true });
    }
    // Launch Services learns its `weave://` scheme from the copy.
    await run(['/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', '-f', installed]);
    console.log(`Installed ${installed}.`);
    if (wasRunning || rest.includes('--open')) await run(['open', installed]);
    break;
  }
  default:
    console.error('Usage: bun scripts/mac.ts install [--open] [--with-projects]');
    process.exit(1);
}
