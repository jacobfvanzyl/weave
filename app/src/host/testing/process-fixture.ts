// Public receipts only. No machine or command execution in a browser fixture.
import type {
  CommandAction,
  CommandResult,
  CommandInfo,
  TreeAttachment,
  ComputeReview,
  ProcessAction,
  ProcessInfo,
  ProcessResult,
  ResourceChoices,
  ResourceOption,
} from '../native-threads';

export function fixtureChoices(process: boolean, pin?: string, home?: string | null): ResourceChoices {
  const options: ResourceOption[] = [];
  for (const tree of ['weave', 'reader']) {
    const base = {
      tree,
      label: tree === 'weave' ? 'Weave' : 'Reader',
      directory: tree === 'weave' ? 'app' : '',
    };
    if (!process)
      options.push({ ...base, id: tree, environment: null, version: null, profile: null, computer: null });
    for (const environment of tree === 'weave' ? ['web', 'build'] : ['web']) {
      for (const computer of environment === 'web' ? [null, 'Mac', 'Homelab'] : [null, 'Homelab']) {
        options.push({
          ...base,
          id: [tree, environment, computer || 'auto'].join('/'),
          environment,
          profile: 'personal',
          version: '3',
          computer,
        });
      }
    }
  }
  const inherited = home === 'b' ? 'reader/web/auto' : 'weave/web/auto';
  return {
    revision: 'choices-' + (pin ?? inherited),
    source: pin ? 'thread' : home ? 'session' : 'default',
    options,
    inherited,
    selected: pin ?? inherited,
  };
}

export const sampleProcess = 'wp-TvBk8sLDbwaQh_8GAs2cMw';

export function sampleReview(): ComputeReview {
  const createdAt = Date.now();
  return {
    id: 'wp-' + 'x'.repeat(22),
    approval: 'a'.repeat(64),
    grant: 'cg-' + 's'.repeat(22),
    version: 3,
    name: 'T3',
    projectName: 'Weave',
    project: 'p-12345678901234567890',
    tree: 'p-12345678901234567890',
    directory: 'app',
    revision: 42,
    computer: 'fly-sprite',
    profile: 'small',
    environment: 'linux@1',
    command: 'bun run check',
    background: false,
    billing: 'metered',
    costMicros: 0,
    monthlyLimitMicros: 5_000_000,
    shared: true,
    limitMs: 300_000,
    createdAt,
    expiresAt: createdAt + 600_000,
  };
}

export function processFixture(threadId: string) {
  const now = Date.now();
  const shared: ProcessInfo = {
    id: sampleProcess,
    threadId,
    name: 'Preview server',
    mode: 'terminal',
    state: 'running',
    computer: 'Build',
    tree: 'weave',
    directory: 'app',
    environment: 'web@3',
    revision: 42,
    published: null,
    exitCode: null,
    createdAt: now - 3300000,
    startedAt: now - 3300000,
    deadline: now + 270000,
    warningAt: now - 30000,
    costMicros: 21000,
    hourMicros: 21000,
    maxCostMicros: 84000,
    keepAlive: false,
    controller: threadId,
    epoch: 0,
    columns: 80,
    rows: 24,
    detail: 'Time limit approaching. Extend this command to keep it running.',
  };
  const rows = new Map<string, ProcessInfo>();
  const output = new Map<string, string>();
  rows.set(sampleProcess, shared);
  output.set(
    sampleProcess,
    '\x1b[36m~/weave/app\x1b[0m $ bun run dev\r\n\r\n  \x1b[32mReady\x1b[0m in 312 ms\r\n  Serving on localhost:5174\r\n\r\n  Updated src/app.tsx\r\n',
  );
  const work = {
    ...shared,
    id: 'wp-TKzyO7aO5Nk2UYD6W3nLAw',
    name: 'Check types',
    mode: 'background' as const,
    computer: 'Mac',
    controller: null,
    deadline: null,
    warningAt: null,
    hourMicros: null,
    maxCostMicros: null,
    costMicros: 0,
  };
  rows.set(work.id, {
    ...work,
    state: 'conflict',
    exitCode: 7,
    detail: 'Publication blocked. Working directory retained.',
  });
  const lost = 'wp-mJ7lwKvXa3yft8so13eUfw';
  rows.set(lost, {
    ...work,
    id: lost,
    name: 'Build library',
    state: 'unknown',
    detail: 'Outcome unknown. Work retained. Do not repeat.',
  });
  let next: ProcessInfo | undefined;
  return (a: ProcessAction): ProcessResult => {
    if (a.kind === 'resources') return { kind: 'resources', choices: fixtureChoices(true) };
    if (a.kind === 'list') return { kind: 'list', processes: [...rows.values()], before: null };
    if (a.kind === 'plan') {
      const target = fixtureChoices(true).options.find((o) => o.id === a.choice);
      const id = 'wp-' + crypto.randomUUID().slice(0, 22);
      next = {
        ...work,
        computer: target?.computer ?? 'Mac',
        tree: target?.tree ?? 'weave',
        name: a.name ?? 'Shell',
        controller: null,
        threadId: null,
        id,
        detail: '',
        mode: !a.command ? 'terminal' : a.background ? 'background' : 'command',
        state: 'running',
      };
      return {
        kind: 'plan',
        id,
        approval: 'fixture',
        summary:
          [next.name, next.computer, next.tree, target?.environment, 'revision 42'].join(' · ') +
          '\n' +
          (a.command ?? 'Persistent Terminal'),
      };
    }
    if (a.kind === 'start' && next?.id === a.id) rows.set(a.id, next);
    const p = rows.get(a.id)!;
    const previous = output.get(a.id) ?? '';
    if (a.kind === 'logs') {
      const end = new TextEncoder().encode(previous);
      const screen = a.screen && p.mode === 'terminal' ? previous : null;
      const data = btoa(String.fromCharCode(...end.slice(a.cursor ?? 0)));
      return {
        kind: 'logs',
        process: p,
        screen,
        next: end.length,
        gap: false,
        output: data && screen === null ? [{ stream: 'stdout', data }] : [],
      };
    }
    if (a.kind === 'input') {
      if (p.controller) {
        p.epoch++;
        p.controller = null;
      }
      output.set(p.id, previous + a.text);
    }
    if (a.kind === 'handoff') {
      p.epoch++;
      p.controller = a.threadId ?? null;
    }
    if (a.kind === 'background') p.mode = 'background';
    if (a.kind === 'extend') {
      p.keepAlive = a.keepAlive ?? p.keepAlive;
      if (a.hours && p.deadline && p.warningAt) {
        p.deadline += a.hours * 3600000;
        p.warningAt += a.hours * 3600000;
        p.costMicros += a.hours * p.hourMicros!;
        p.detail = '';
      }
    }
    if (a.kind === 'stop') {
      p.state = 'cancelled';
      p.published = 43;
      p.detail = '';
    }
    if (a.kind === 'resize') {
      p.rows = a.rows;
      p.columns = a.columns;
    }
    return { kind: 'status', process: p };
  };
}

export function commandFixture(process: ReturnType<typeof processFixture>) {
  const mounts = new Map<string, TreeAttachment>();
  const commands = new Map<string, CommandInfo>();
  const receipt = (p: ProcessInfo): CommandInfo => ({
    ...p,
    pty: p.mode === 'terminal',
    tree: p.tree === 'computer-only' ? null : p.tree,
  });
  return (action: CommandAction): CommandResult => {
    switch (action.kind) {
      case 'inventory':
        return {
          kind: 'inventory',
          computers: [
            { id: 'Mac', os: 'macOS', arch: 'arm64', available: true, managed: false, limitCents: null },
            { id: 'Homelab', os: 'Linux', arch: 'x86_64', available: true, managed: false, limitCents: null },
            { id: 'Build', os: 'Linux', arch: 'x86_64', available: true, managed: true, limitCents: 500 },
          ],
        };
      case 'attachments':
        return { kind: 'attachments', attachments: [...mounts.values()] };
      case 'attach': {
        const { computer, tree } = action;
        const attachment = { computer, tree, explicit: true, revision: 42, busy: false, name: tree };
        mounts.set(computer + '/' + tree, attachment);
        return { kind: 'attached', attachment };
      }
      case 'detach': {
        const { computer, tree } = action;
        mounts.delete(computer + '/' + tree);
        return { kind: 'detached', computer, tree };
      }
      case 'commands': {
        const list = process({ kind: 'list' });
        if (list.kind === 'list')
          return {
            kind: 'commands',
            commands: list.processes
              .filter((p) => !action.computer || action.computer === p.computer)
              .map(receipt),
            before: null,
          };
        break;
      }
      case 'exec': {
        const key = action.key!;
        let info = commands.get(key);
        if (!info) {
          const plan = process({
            kind: 'plan',
            key,
            name: action.command,
            command: action.pty ? undefined : action.command,
          });
          if (plan.kind !== 'plan') break;
          process({ kind: 'start', id: plan.id, approval: plan.approval });
          const list = process({ kind: 'list' });
          if (list.kind !== 'list') break;
          const row = list.processes.find((p) => p.id === plan.id)!;
          row.tree = action.tree ?? 'computer-only';
          row.computer = action.computer;
          info = receipt(row);
          commands.set(key, info);
        }
        return { kind: 'execution', key, info, output: [], next: 0, gap: false, screen: null };
      }
    }
    return { kind: 'refused', message: 'Unsupported fixture operation.' };
  };
}
