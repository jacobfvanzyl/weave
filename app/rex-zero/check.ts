import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directory } from './rex.ts';
import { hello, Stream } from './stream.ts';

test('only matching Project Sessions, in server order', () => {
  const entries = ['Personal', 'Weave · East', 'Weave · West', 'Weave · East / Build']
    .map((label, i) => ({ label, session_id: String(i) }));
  assert.deepEqual(directory(entries, 'East'), [{
    name: 'East', sessions: [{ id: '1', label: 'East' }, { id: '3', label: 'Build' }],
  }]);
  assert.deepEqual(directory(entries, 'Missing'), []);
});

const welcome = Buffer.alloc(32);
welcome[0] = 0x81;
const nonce = 18446744073709551614n;
welcome.writeBigUInt64LE(nonce, 24);
const snapshot = Buffer.from('GHOSTSNP\x01\x00binary\x00');
const resize = Buffer.from('\x1b_rex1;' + nonce + ';{"type":"resize","cols":90,"rows":30,"owner":null}\x1b\\');
const output = Buffer.from('λ\x1b_rex1;42;{"type":"child_exited"}\x1b\\✓');

test('fragmented snapshots, control sequences, other nonces and UTF-8', () => {
  const wire = Buffer.concat([snapshot, resize, output, resize]);
  for (const width of [1, 2, 3, 19, 47, wire.length]) {
    const decoder = new Stream();
    assert.deepEqual([...decoder.read(welcome)], []);
    const parts = [];
    for (let i = 0; i < wire.length; i += width) parts.push(...decoder.read(wire.subarray(i, i + width)));
    assert.deepEqual(parts[0], { kind: 'snapshot', bytes: snapshot });
    assert.deepEqual(parts[1], { kind: 'resize', cols: 90, rows: 30, owner: null });
    assert.deepEqual(parts.at(-1), parts[1]);
    assert.deepEqual(Buffer.concat(parts.slice(2, -1).map(p => {
      assert.ok(p.kind === 'output');
      return p.bytes;
    })), output);
  }
});

test('reject invalid tickets, handshakes and snapshot versions', () => {
  assert.deepEqual(hello(Buffer.alloc(16, 255).toString('base64url')), Buffer.concat([Buffer.of(1), Buffer.alloc(16, 255)]));
  assert.throws(() => hello('short'), /ticket/);
  assert.throws(() => [...new Stream().read(Buffer.of(0x82, 2))], /rejected/);
  const stream = new Stream();
  [...stream.read(welcome)];
  assert.throws(() => [...stream.read(Buffer.concat([Buffer.from('GHOSTSNP\x02\x00'), resize]))], /Unsupported/);
});
