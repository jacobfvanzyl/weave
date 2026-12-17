import { expect, it } from 'vitest';
import { ProcessView } from './process-view';
import { type ProcessAction, type ProcessResult, processSelection, selectedProcess } from './native-threads';
import { processFixture, sampleProcess } from './testing/process-fixture';
import { processBlock, processOf, terminalOf, nativeOf } from '../session/blocks';

const id = sampleProcess;
const owner = 'wt-' + 'a'.repeat(22);
const tick = () => new Promise<void>((done) => setTimeout(done, 0));
function delayed() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

function pair() {
  const requests: ProcessAction[] = [];
  const failures: string[] = [];
  const delivered: string[] = [];
  const remote = processFixture(owner);
  const pending = delayed();
  let lost = false;
  const client = {
    async process(a: ProcessAction): Promise<ProcessResult> {
      requests.push(a);
      const r = structuredClone(remote(a));
      if (a.kind === 'input') {
        delivered.push(a.text);
        await pending.wait;
        if (lost) throw new Error('Acknowledgement lost');
      }
      return r;
    },
  };
  const observer = new ProcessView(client, id, {
    status() {},
    page() {},
    connection() {},
    failed(message) {
      failures.push(message);
    },
  });
  return {
    requests,
    failures,
    delivered,
    remote,
    pending,
    observer,
    lose: () => {
      lost = true;
    },
  };
}

it('stores only a Process ID and cannot turn a view into a Host terminal', () => {
  const block = processBlock(id);
  expect(processOf(block)).toBe(id);
  expect(terminalOf(block)).toBeUndefined();
  expect(nativeOf(block)).toBeUndefined();
  expect(block.props).toEqual({ processId: id });
  expect(selectedProcess(processSelection(id))).toBe(id);
  expect(selectedProcess(processSelection(id + '/anything'))).toBeUndefined();
});

it('does not mutate the remote terminal on open, passive fit or view closure', async () => {
  const { requests, observer } = pair();
  await observer.refresh();
  expect(await observer.fit(40, 20)).toBe(false);
  observer.close();
  expect(requests).toEqual([{ kind: 'logs', id, cursor: 0, screen: true }]);
});

it('typing while takeover is being acknowledged uses the new epoch, without multiple takeovers', async () => {
  const { requests, delivered, pending, observer } = pair();
  try {
    await observer.refresh();
    observer.type('a');
    observer.type('b');
    observer.type('c');
    expect(delivered).toEqual(['a']);
    pending.release();
    await tick();
    expect(delivered).toEqual(['a', 'bc']);
    expect(requests.filter((a) => a.kind === 'input').map((a) => a.epoch)).toEqual([0, 1]);
    expect(await observer.fit(42, 12)).toBe(true);
  } finally {
    observer.close();
  }
});

it('drops buffered input on an uncertain delivery, reconnects at its byte cursor and never sends stop', async () => {
  const { requests, failures, delivered, pending, observer, lose } = pair();
  try {
    await observer.refresh();
    lose();
    observer.type('once');
    observer.type('must not follow');
    pending.release();
    await tick();
    await observer.refresh();
    expect(delivered).toEqual(['once']);
    expect(failures.join(' ')).toMatch(/lost/);
    const pages = requests.filter((a) => a.kind === 'logs');
    expect(pages.at(-1)?.cursor).toBeGreaterThan(0);
    expect(pages.at(-1)?.screen).toBe(false);
  } finally {
    observer.close();
  }
  expect(requests.some((a) => a.kind === 'stop')).toBe(false);
});

it('does not flush buffered input after closing a view during takeover', async () => {
  const { observer, delivered, pending } = pair();
  await observer.refresh();
  observer.type('once');
  observer.type('never');
  observer.close();
  pending.release();
  await tick();
  expect(delivered).toEqual(['once']);
});

it('discards queued typing on suspension and resumes at the same cursor after a handoff elsewhere', async () => {
  const { observer, remote, delivered, requests, pending } = pair();
  try {
    await observer.visibility(true);
    observer.type('a');
    observer.type('b');
    observer.visibility(false);
    pending.release();
    await tick();
    remote({ kind: 'handoff', id, key: 'handoff', epoch: 1, threadId: owner });
    observer.type('c');
    await observer.refresh();
    expect(requests.map((a) => a.kind)).toEqual(['logs', 'input']);
    await observer.visibility(true);
    expect(requests.at(-1)).toMatchObject({ kind: 'logs', screen: false, cursor: expect.any(Number) });
    observer.type('d');
    expect(delivered).toEqual(['a', 'd']);
    expect(requests.at(-1)).toMatchObject({ kind: 'input', epoch: 2 });
  } finally {
    observer.close();
  }
});
