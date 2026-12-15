import { blockReveal, sessionKey, type AppModel, type SessionSummary } from '@/app/app-controller';
import { remoteBlockOfThread } from './blocks';
import { botOfThread, botSelection } from './bots';
import { sessionWith } from './sessions';

/** A remote view is addressed by its Block. Passing just the Thread ID to the
 * Session would open an unrelated local Thread when the IDs happen to match. */
export function threadDestination(model: Pick<AppModel, 'known' | 'bots' | 'session'>, sessions: readonly SessionSummary[], key: string) {
  const owner = botOfThread(model.bots, key);
  if (owner) return { selection: botSelection(owner.id), reveal: owner.thread ? key : undefined };
  const local = sessionWith(sessions, key);
  if (local) return { selection: local.key, reveal: key };
  const slash = key.indexOf('/');
  if (slash < 1) return;
  const host = key.slice(0, slash);
  const thread = key.slice(slash + 1);
  for (const session of model.known ?? []) {
    if (session.hostId === host) continue;
    const selection = sessionKey(session.hostId, session.directory);
    if (!sessions.some((item) => item.key === selection)) continue;
    const layout = model.session?.key === selection ? model.session.layout : session.layout;
    const block = layout && remoteBlockOfThread(layout, host, thread);
    if (block) return { selection, reveal: blockReveal(block.id) };
  }
}
