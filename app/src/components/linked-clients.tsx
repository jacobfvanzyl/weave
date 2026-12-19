import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Link01Icon, RefreshIcon } from '@hugeicons/core-free-icons';
import type { LinkedClient, LinkedClients, LinkRequest } from '@/host/linked-clients';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';

const touch = 'min-h-9 pointer-coarse:min-h-11';

export function ClientLinks({ client }: { client: LinkedClients }) {
  const [open, setOpen] = useState<LinkedClients>();
  return (
    <>
      <Button
        variant="outline"
        className="min-h-10 flex-1 gap-2 rounded-lg pointer-coarse:min-h-11"
        onClick={() => setOpen(client)}
      >
        <HugeiconsIcon icon={Link01Icon} />
        Linked clients
      </Button>
      {open === client && <Access client={client} close={() => setOpen(undefined)} />}
    </>
  );
}

function scope(row: LinkedClient) {
  if (row.signInUntil)
    return 'Waiting for sign-in · Expires ' + new Date(row.signInUntil).toLocaleTimeString();
  if (row.personal) return 'All Projects and Computers · Until unlinked';
  const machines = row.policy.computers;
  const review = row.policy.permissions.includes('run')
    ? row.policy.automatic
      ? 'Automatic commands'
      : 'Review each command'
    : 'No commands';
  return [
    row.projectName,
    ...machines,
    review,
    'Expires ' + new Date(row.policy.expiresAt).toLocaleString(),
  ].join(' · ');
}

type Selection = { kind: 'link'; request: LinkRequest } | { kind: 'unlink'; row: LinkedClient };

function Access({ client, close }: { client: LinkedClients; close(): void }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [selection, select] = useState<Selection>();
  const [data, setData] = useState<Awaited<ReturnType<LinkedClients['list']>>>();
  const [error, fail] = useState('');
  const [notice, announce] = useState<string | LinkedClient>('');
  const [pending, setPending] = useState(false);
  const [cursor, setCursor] = useState<{ before?: number }>({});
  const busy = useRef(false);
  const link = selection?.kind === 'link' ? selection.request : undefined;
  const unlink = selection?.kind === 'unlink' ? selection.row : undefined;
  const message = (() => {
    if (typeof notice === 'string') return notice;
    const row = data?.clients.find((entry) => entry.id === notice.id);
    if (data && !row) return 'Sign-in didn’t finish. Start a new sign-in in your client.';
    if (row && !row.signInUntil) return 'Linked ' + row.name + '.';
    return 'Return to your browser and choose Connect to finish linking ' + notice.name + '.';
  })();

  useEffect(() => {
    let active = true;
    setData(undefined);
    client
      .list(cursor.before)
      .then((page) => {
        if (active) setData(page);
      })
      .catch(() => {
        if (active) fail('Couldn’t load access. Refresh to try again.');
      });
    return () => {
      active = false;
    };
  }, [client, cursor]);

  // Only watch a pending browser handoff. A completed link should be
  // visible when the owner comes back from the browser on the same device.
  useEffect(() => {
    if (selection || pending || !data?.clients.some((row) => row.signInUntil)) return;
    let active = true;
    let fetching = false;
    const refresh = async () => {
      if (document.hidden || fetching) return;
      fetching = true;
      try {
        const page = await client.list(cursor.before);
        if (active) setData(page);
      } catch {
        if (active) fail('Couldn’t check sign-in. Refresh to try again.');
      } finally {
        fetching = false;
      }
    };
    const timer = setTimeout(refresh, 2500);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [client, cursor, data, selection, pending]);

  function reset(before?: number) {
    fail('');
    announce('');
    select(undefined);
    setCursor({ before });
  }

  async function act(action: 'lookup' | 'confirm') {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    fail('');
    announce('');
    try {
      if (action === 'lookup') {
        const request = await client.lookup(code);
        setName(request.name.length <= 80 ? request.name : '');
        select({ kind: 'link', request });
      } else if (link) {
        const linked = await client.link(link, name);
        setCode('');
        reset();
        announce(linked);
      } else if (unlink) {
        await client.unlink(unlink);
        reset();
        announce('Unlinked ' + unlink.name + '.');
      }
    } catch {
      if (action === 'lookup')
        fail('Check the code and connection. A sign-in code lasts ten minutes and works once.');
      else {
        reset();
        fail('Couldn’t confirm the change. Check the client list before trying again.');
      }
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(visible) => {
        if (!visible && !busy.current) close();
      }}
    >
      <DialogContent className="max-h-[86dvh] overflow-y-auto sm:max-w-md" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            {link ? 'Trust this client?' : unlink ? 'Unlink this client?' : 'Linked clients'}
          </DialogTitle>
          <DialogDescription>
            {link
              ? 'Only continue if you started this sign-in. The client supplied its name.'
              : unlink
                ? 'Every session using this connection will lose access. Running Processes can finish and publish changes.'
                : 'Sign in to Weave from a client such as T3, then enter the code shown in your browser.'}
          </DialogDescription>
        </DialogHeader>
        {message && (
          <p role="status" className="rounded-lg bg-muted p-3 font-medium wrap-anywhere">
            {message}
          </p>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {!selection && (
          <>
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void act('lookup');
              }}
            >
              <label className="grid min-w-32 flex-1 gap-1.5 font-medium">
                Sign-in code
                <Input
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  placeholder="ABCDE-12345"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  maxLength={16}
                  className="min-h-9 font-mono uppercase tracking-widest pointer-coarse:min-h-11"
                  disabled={pending}
                />
              </label>
              <Button
                type="submit"
                className={touch}
                disabled={pending || !/^[\da-f]{5}[- ]?[\da-f]{5}$/i.test(code.trim())}
              >
                {pending ? 'Checking…' : 'Review link'}
              </Button>
            </form>
            <section aria-label="Active access" className="border-t pt-2">
              <div className="flex items-center justify-between">
                <h3 className="font-semibold">Active access</h3>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Refresh clients"
                  onClick={() => reset()}
                  disabled={pending}
                  className="pointer-coarse:size-11"
                >
                  <HugeiconsIcon icon={RefreshIcon} />
                </Button>
              </div>
              {!data && !error && <p role="status">Loading clients…</p>}
              {data && !data.clients.length && (
                <p className="text-muted-foreground">
                  {cursor.before || data.before ? 'No active links on this page.' : 'No linked clients yet.'}
                </p>
              )}
              {data?.clients.map((row) => (
                <div key={row.id} className="flex items-center gap-2 py-2">
                  <div className="min-w-0 flex-1 wrap-anywhere">
                    <p className="font-medium">
                      <bdi>{row.name}</bdi>{' '}
                      <span className="font-mono text-muted-foreground">· {row.id.slice(-7)}</span>
                    </p>
                    <p className="text-muted-foreground">{scope(row)}</p>
                  </div>
                  <Button
                    variant="outline"
                    className={touch}
                    disabled={pending}
                    onClick={() => {
                      fail('');
                      announce('');
                      select({ kind: 'unlink', row });
                    }}
                  >
                    Unlink
                  </Button>
                </div>
              ))}
              {cursor.before && (
                <Button variant="ghost" className={touch} disabled={pending} onClick={() => reset()}>
                  Latest
                </Button>
              )}
              {data?.before && (
                <Button
                  variant="ghost"
                  className={touch}
                  disabled={pending}
                  onClick={() => reset(data.before!)}
                >
                  Older clients
                </Button>
              )}
            </section>
          </>
        )}
        {link && (
          <>
            <div className="grid gap-1 wrap-anywhere rounded-lg border bg-muted/40 p-3">
              <strong>
                <bdi>{link.name}</bdi>
              </strong>
              <p>
                Callback <code>{link.callback}</code>
              </p>
              <p>
                Code <code className="uppercase">{code.trim()}</code> · Expires{' '}
                {new Date(link.expiresAt).toLocaleTimeString()}
              </p>
            </div>
            <label className="grid gap-1.5 font-medium">
              Name in Weave
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={80}
                className={touch}
                disabled={pending}
              />
            </label>
            <div className="space-y-2">
              <p>
                <strong>All sessions using this link</strong> can read, edit and delete files in all current
                and future Projects and run commands on all Computers without review until you unlink.
              </p>
              <p>
                Commands on personal Computers run as your OS account and can reach files outside Weave.
                Managed Computers can incur charges within their existing limits.
              </p>
              <p className="text-muted-foreground">
                Terminal control and Weave’s GitHub pushes still require your approval.
              </p>
            </div>
          </>
        )}
        {unlink && (
          <div className="grid gap-1 rounded-lg border p-3 wrap-anywhere">
            <strong>
              <bdi>{unlink.name}</bdi>
            </strong>
            <code>{unlink.id}</code>
            <p>{scope(unlink)}</p>
            {unlink.active > 0 && <p>Active Processes · {unlink.active}</p>}
          </div>
        )}
        {selection && (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" className={touch} onClick={() => reset()} disabled={pending}>
              Cancel
            </Button>
            <Button
              className={touch}
              variant={link ? 'default' : 'destructive'}
              onClick={() => void act('confirm')}
              disabled={pending || (!!link && (!name.trim() || /[\p{Cc}\p{Cf}]/u.test(name)))}
            >
              {pending ? 'Saving…' : link ? 'Trust and link' : 'Confirm unlink'}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
