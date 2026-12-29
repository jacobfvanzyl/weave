// Explicit reference mode exercises the identical private pipe and GUI with
// WVE-383. The Rust path never imports or falls back to this module.
import { createInterface } from 'node:readline';
import { discover, Rex } from '../app/rex-zero/rex.ts';

const [project, session, block] = process.argv.slice(2);
const client = new Rex(discover(), project, session ? { kind: 'open', session, block } : undefined, update => {
  process.stdout.write(JSON.stringify(update) + '\n');
  if (update.kind === 'offline' || (!session && update.kind === 'directory')) client.close();
});
if (session) {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', line => {
    const cmd = JSON.parse(line);
    if (cmd.kind === 'fit') client.fit(cmd.size);
    if (cmd.kind === 'input') client.input(cmd.text);
  });
  lines.on('close', () => client.close());
}
