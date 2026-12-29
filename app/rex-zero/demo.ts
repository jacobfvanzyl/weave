// Explicit, disposable fixture. Normal Project navigation creates nothing.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { launch } from './run.ts';

const { values } = parseArgs({ options: {
  cloud: { type: 'boolean' },
  check: { type: 'boolean' },
} });
const project = 'Zero ' + randomUUID().slice(0, 8);
const label = 'Weave · ' + project;
const rex = (...args: string[]) => execFileSync('rex', ['--autostart=false', ...args], { encoding: 'utf8' });
const shell = ['--env', 'HISTFILE=/dev/null', '--shell=none', '--json', '--', '/bin/bash', '--noprofile', '--norc', '-i'];
const created = JSON.parse(rex('new', label, '--window', 'Mac', ...shell));
const session: string = created.session_id;
const ours = new Set<string>(created.initial_windows[0].block_ids);
if (!session) throw new Error('Expected a new Rex Session ID');
console.log('Disposable Session', label, session);
console.log('Closing the demo ends this Session and all its shells.');

function clean() {
  // Never select by label for cleanup. Preserve the Session if repurposed.
  const entries = JSON.parse(rex('ls', '--json')).sessions ?? [];
  const current = entries.find((s: { session_id: string }) => s.session_id === session);
  if (!current) return;
  const { blocks } = JSON.parse(rex('api', 'call', 'session.list_blocks', JSON.stringify({ session_id: session })));
  if (current.label !== label || !blocks?.every((b: { block_id: string }) => ours.has(b.block_id))) {
    console.warn('Session changed, leaving it running', session);
    return;
  }
  rex('session', 'kill', session);
}
process.once('exit', clean);
try {
  if (values.cloud) {
    const remote = JSON.parse(rex('window', 'new', '-s', session, 't3-cloud', '--host', 't3-cloud', '--focus=false', ...shell));
    for (const block of remote.block_ids) ours.add(block);
  }
  const { context, page } = await launch(project, values.check);
  try {
    page.setDefaultTimeout(15000);
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
    const ready = () => page.getByText('Live', { exact: true }).waitFor();
    await click(project);
    await ready();
    if (!values.check) {
      await context.waitForEvent('close', { timeout: 0 });
    } else {
      for (const tab of values.cloud ? ['Mac', 't3-cloud'] : ['Mac']) {
        await click(tab);
        await ready();
        // A fast burst, encoded by TerminalView. Look for a contiguous result
        // that never appears in the command itself, including after a new ticket.
        const line = 'abcdefghijklmnopqrstuvwxyz0123456789';
        await page.keyboard.type("read -r text; printf 'received=%s\\n' \"$text\"");
        await page.keyboard.press('Enter');
        await page.keyboard.type(line);
        await page.keyboard.press('Enter');
        const find = page.getByRole('searchbox');
        const once = async () => {
          await find.fill('received=' + line);
          await page.locator('output').getByText('1', { exact: true }).waitFor({ timeout: 5000 });
          await find.fill('');
        };
        await once();
        await click('Disconnect');
        await click('Reconnect');
        await ready();
        await once();
        console.log(tab, 'passed keyboard order and snapshot restore');
      }
    }
  } finally { await context.close(); }
} finally {
  process.removeListener('exit', clean);
  clean();
}
