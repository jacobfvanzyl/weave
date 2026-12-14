import { useState } from 'react';
import type { AppController } from '@/app/app-controller';
import type { NotificationMode, NotificationPreference } from '@/host/protocol';

const categories = [
  ['permission', 'Permissions'], ['question', 'Questions'], ['review', 'Agent reviews'],
  ['failure', 'Final failures'], ['authentication', 'Expired sign-ins'],
  ['outage', 'Host offline for 5 minutes'], ['connector', 'Connector issues'],
] as const;
const delays = new Map([[0, 'Immediately'], [15, '15 seconds'], [30, '30 seconds'], [60, '1 minute'], [300, '5 minutes'], [900, '15 minutes']]);
const selectStyle = 'h-9 w-full min-w-0 truncate rounded-md border bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring';

export function NotificationSettings({ controller }: { controller?: AppController }) {
  const [scope, setScope] = useState('global');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const inbox = controller?.model.inbox;
  const save = controller?.actions.setNotificationPreference;
  if (!save || !inbox?.preferences) {
    return <p className="text-sm text-muted-foreground">Connect to an updated Dispatcher to choose what reaches your inbox.</p>;
  }
  const global = scope === 'global';
  const change = async (rule: NotificationPreference) => {
    setSaving(true);
    setError(false);
    try {
      await save(rule);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  };
  const groups = [['Projects', controller?.model.projects], ['Bots', controller?.model.bots]] as const;
  return (
    <fieldset className="min-w-0 space-y-3" disabled={saving || !inbox.current}>
      <label className="flex items-center gap-3 text-sm font-medium">
        <span className="shrink-0">Rules for</span>
        <select className={selectStyle} value={scope} onChange={(event) => setScope(event.target.value)}>
          <option value="global">All activity</option>
          {groups.map(([name, entries]) => entries?.length ? (
            <optgroup key={name} label={name}>
              {entries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </optgroup>
          ) : null)}
        </select>
      </label>
      <p className="text-xs/relaxed text-muted-foreground">
        Bot rules override Project rules and global defaults. Reading an item before the delay ends cancels its alert.
        Decisions stay in their threads even when alerts and inbox entries are off.
      </p>
      {!inbox.current && <p role="status" className="text-sm">Reconnect to edit these rules.</p>}
      {error && <p role="alert" className="text-sm text-destructive">Couldn’t save this rule. Try again.</p>}
      <div className="divide-y border-t">
        {categories.map(([kind, label]) => {
          const on = kind === 'permission' || kind === 'question' || kind === 'review';
          if (!global && !on && kind !== 'failure') return null;
          const rule = inbox.preferences?.find((p) => p.scope === scope && p.kind === kind) ?? { scope, kind };
          const mode = rule.mode ?? (global ? (on ? 'alerts' : 'off') : '');
          const delay = rule.graceSeconds ?? (global ? 30 : '');
          return (
            <div className="space-y-1.5 py-2.5" key={kind}>
              <div className="text-sm font-medium">{label}</div>
              <div className="grid grid-cols-2 gap-2">
                <select aria-label={label} className={selectStyle} value={mode}
                  onChange={(event) => void change({ ...rule, mode: event.target.value as NotificationMode || undefined })}>
                  {!global && <option value="">Inherit</option>}
                  <option value="off">Off</option>
                  <option value="inbox">Inbox only</option>
                  <option value="alerts">Inbox + alerts</option>
                </select>
                <select aria-label={label + ' alert delay'} className={selectStyle + ' disabled:opacity-45'}
                  value={delay} disabled={mode === 'off' || mode === 'inbox'}
                  onChange={(event) => void change({ ...rule, graceSeconds: event.target.value === '' ? undefined : Number(event.target.value) })}>
                  {!global && <option value="">Inherit delay</option>}
                  {typeof delay === 'number' && !delays.has(delay) && <option value={delay}>{delay} seconds</option>}
                  {[...delays].map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                </select>
              </div>
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}
