import { useEffect, useRef, useState } from 'react';
import type { ComputeReview, NativeThreads } from '@/host/native-threads';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { cost, time } from './status';

type Props = { client: NativeThreads; onDecision(): void };
type Page = { client: NativeThreads; before: number | null; approvals: ComputeReview[] };

export function ComputeReviews({ client, onDecision }: Props) {
  const [page, setPage] = useState<Page>();
  const [before, older] = useState<number>();
  const [inspect, show] = useState<ComputeReview>();
  const [error, fail] = useState('');
  const [refresh, reload] = useState(0);
  const [pending, send] = useState<boolean>();
  const [notice, announce] = useState('');
  const busy = useRef(false);

  useEffect(() => {
    show(undefined);
    setPage(undefined);
    older(undefined);
    fail('');
    announce('');
  }, [client]);

  // Only poll in Home or Computers. Another device can answer the
  // command, but a new arrival can never replace it under the approval button.
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let fetching = false;
    async function read() {
      clearTimeout(timer);
      if (document.hidden || fetching || pending !== undefined || !active) return;
      fetching = true;
      try {
        const result = await client.computeReviews(before);
        if (!active || !result) return;
        setPage({ client, ...result });
        fail('');
      } catch {
        if (active) fail('Couldn’t refresh external commands.');
      } finally {
        fetching = false;
      }
      if (active && !document.hidden) timer = setTimeout(() => void read(), 5000);
    }
    document.addEventListener('visibilitychange', read);
    if (pending === undefined) void read();
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [client, before, refresh, pending]);

  function change(cursor?: number) {
    setPage(undefined);
    older(cursor);
    reload((v) => v + 1);
  }
  const rows = page?.client === client ? page.approvals : [];
  const current = inspect && rows.some((r) => r.id === inspect.id && r.approval === inspect.approval);
  async function decide(allow: boolean) {
    if (!current || busy.current || !inspect || error) return;
    busy.current = true;
    send(allow);
    try {
      await client.decideCompute(inspect, allow);
      announce(allow ? 'Command approved.' : 'Command denied.');
      onDecision();
    } catch {
      announce("Decision unconfirmed. Check Computers and pending commands before retrying.");
    } finally {
      show(undefined);
      change();
      busy.current = false;
      send(undefined);
    }
  }

  if (!rows.length && !before && !inspect && !notice && !error) return null;
  return (
    <div className="min-w-0 text-xs">
      {notice && (
        <p role="status" className="mb-2 text-muted-foreground">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {(rows.length > 0 || before) && (
        <section className="rounded-lg border p-2" aria-label="External commands">
          <h3 className="px-1 py-1 font-medium">Awaiting your approval</h3>
          {rows.map((r) => (
            <button
              key={r.id}
              className="flex w-full items-center gap-2 rounded-md p-2 text-left hover:bg-accent"
              onClick={() => {
                show(r);
                announce('');
              }}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">
                  {r.name} · {r.projectName}
                </span>
                <code className="block truncate text-muted-foreground">{literal(r.command)}</code>
              </span>
              <span>Review</span>
            </button>
          ))}
          {before && (
            <Button variant="ghost" onClick={() => change()}>
              Latest requests
            </Button>
          )}
          {page?.before && (
            <Button variant="ghost" onClick={() => change(page.before!)}>
              Older requests
            </Button>
          )}
        </section>
      )}
      {inspect && page?.client === client && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy.current) show(undefined);
          }}
        >
          <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>
                {inspect.terminalControl == null ? 'Review external command' : 'Open persistent Terminal'}
              </DialogTitle>
              <DialogDescription>
                {inspect.terminalControl == null
                  ? 'Approve this command once for ' + inspect.name + '.'
                  : inspect.terminalControl
                    ? inspect.name + ' can type commands without further review until your first input or takeover.'
                    : 'Only you can type into this Terminal.'}
              </DialogDescription>
            </DialogHeader>
            <Details review={inspect} />
            {(!current || error) && (
              <p role="alert" className="text-sm">
                This request is no longer in the current list. Check pending commands again.
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button variant="ghost" disabled={pending !== undefined} onClick={() => show(undefined)}>
                Back
              </Button>
              <Button
                variant="outline"
                busy={pending === false}
                disabled={!current || !!error || busy.current}
                onClick={() => void decide(false)}
              >
                Deny
              </Button>
              <Button
                busy={pending === true}
                disabled={!current || !!error || busy.current}
                onClick={() => void decide(true)}
              >
                {inspect.terminalControl == null
                  ? 'Approve once'
                  : inspect.terminalControl
                    ? 'Allow interactive control'
                    : 'Open Terminal'}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

// Render untrusted shell text inertly. Make bidirectional overrides and
// invisible control characters visible, including in multiline commands.
function literal(command: string) {
  if (!/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/u.test(command.replaceAll('\n', ''))) return command;
  return JSON.stringify(command).replace(
    /[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu,
    (c) => '\\u{' + c.codePointAt(0)!.toString(16) + '}',
  );
}

function Details({ review: r }: { review: ComputeReview }) {
  const price =
    r.billing === 'metered'
      ? r.monthlyLimitMicros !== null
        ? 'Metered · Shared monthly limit USD ' + cost(r.monthlyLimitMicros)
        : 'Metered · USD ' + cost(r.costMicros) + ' reserved'
      : (r.billing === 'simulated' ? 'Test credit ' : 'Fixed charge ') + cost(r.costMicros);
  const rows = [
    ["Connection", r.name + " · " + r.grant + " · v" + r.version],
    ...(r.tree === "computer-only"
      ? [["Workspace", "Computer only · No files sync to Weave"]]
      : [
          ["Project", r.projectName + " · " + r.project],
          ["Working Tree", r.tree + " · revision " + r.revision],
          ["Directory", r.directory || "Project root"],
        ]),
    ["Computer", r.computer + " · " + r.profile],
    ["Environment", r.environment],
    [
      "Run",
      (r.terminalControl != null ? "Terminal" : r.background ? "Background" : "Command") +
        " · up to " +
        r.limitMs / 1000 +
        "s",
    ],
    ["Cost", price],
    ["Decide by", time(r.expiresAt)],
  ];
  return (
    <>
      <pre
        dir="ltr"
        className="max-h-[28dvh] min-w-0 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs/relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
      >
        {literal(r.command)}
      </pre>
      <dl className="grid min-w-0 gap-1.5 text-xs/relaxed">
        {rows.map(([label, value]) => (
          <div key={label} className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="[overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
      {(r.billing === 'metered' || r.shared) && (
        <div className="space-y-1 text-xs/relaxed text-muted-foreground">
          {r.billing === 'metered' && <p>Metering can lag. Cold storage is extra.</p>}
          {r.shared && <p>This machine is shared. Shells may reach other Project directories.</p>}
        </div>
      )}
    </>
  );
}
