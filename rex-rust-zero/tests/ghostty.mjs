// Only synthetic terminal contents ever go to disk.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Ghostty } from '../../app/src/terminal/web/core.ts';

const generated = new URL('../../app/src/terminal/web/generated/', import.meta.url);
const fixture = new URL('ghostty-v1.bin', import.meta.url);
const ghostty = await Ghostty.load(await readFile(new URL('weave-terminal.wasm', generated)));
const { commit } = JSON.parse(await readFile(new URL('pin.json', generated)));
const create = () => ghostty.terminal({ columns: 32, rows: 4 }, { width: 8, height: 16 });

if (process.argv.includes('--write')) {
  const term = create();
  term.write(Buffer.from('first\r\nsecond\r\nthird\r\nfourth\r\nλ-last'));
  await writeFile(fixture, term.snapshot());
  term.close();
}

test('pinned Ghostty restores a v1 snapshot including history and rejects damage', async () => {
  assert.equal(ghostty.codec(commit), 'ghostty 108cacb17ed8990840cd14abfce43d8ed8503ca1 snapshot 1');
  const bytes = await readFile(fixture);
  const term = create();
  try {
    assert.ok(term.restore(bytes));
    assert.equal(term.frame().text(3 * 32), 'λ');
    term.scroll(-1);
    assert.equal(term.frame().text(0), 'f');
    const future = Buffer.from(bytes);
    future[8] = 2;
    const damaged = Buffer.from(bytes);
    damaged[20] ^= 1;
    for (const invalid of [future, damaged, bytes.subarray(0, -1)]) {
      assert.equal(term.restore(invalid), false);
      assert.equal(term.frame().text(0), 'f');
    }
  } finally { term.close(); }
});
