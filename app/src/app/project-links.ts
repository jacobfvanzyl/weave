import { pairingKey } from '@/app/pairing-profile';
import { useEffect, useMemo, useState } from 'react';

export type ProjectLink = { id: string; projectId: string; name: string; href: string };

export function linkAddress(input: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(input.trim());
  } catch {
    // A partial address and an unsupported scheme get the same actionable message.
  }
  if (!url || url.protocol !== 'https:' || !/^https:\/\//i.test(input.trim()) || url.href.length > 4096) {
    throw new Error('Enter an HTTPS address, including https://.');
  }
  const secret = /^(?:access[_-]?token|auth|api[_-]?key|password|secret|token|signature|sig|x-amz-signature|id_token|refresh_token)$/i;
  if (url.username || url.password || [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()].some((key) => secret.test(key))) {
    throw new Error('Remove the login or access token before saving this link.');
  }
  return url;
}

function readLinks(key?: string): ProjectLink[] {
  if (!key) return [];
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(saved)) return [];
    const seen = new Set<string>();
    return saved.flatMap((item) => {
      if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)
        || typeof item.name !== 'string' || !item.name.trim() || typeof item.href !== 'string'
        || typeof item.projectId !== 'string' || !item.projectId) return [];
      try {
        const { href } = linkAddress(item.href);
        seen.add(item.id);
        return [{ id: item.id, name: item.name.trim().slice(0, 80), projectId: item.projectId, href }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/** Explicit bookmarks only. No network previews or clipboard reads, including while searching. */
export function useProjectLinks(dispatcher?: string) {
  const key = dispatcher && pairingKey(`weave.links.${dispatcher}`);
  const [revision, reload] = useState(0);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (!event.key || event.key === key) reload((value) => value + 1);
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [key]);
  const links = useMemo(() => readLinks(key), [key, revision]);
  const write = (items: ProjectLink[]) => {
    if (!key) throw new Error('Connect a Dispatcher before saving a link.');
    try {
      if (items.length) localStorage.setItem(key, JSON.stringify(items));
      else localStorage.removeItem(key);
    } catch {
      throw new Error('This device couldn’t save the change. Check the available storage.');
    }
    reload((value) => value + 1);
  };
  const save = (projectId: string, name: string, address: string, editing?: string) => {
    const { href } = linkAddress(address);
    const current = readLinks(key);
    if (!name.trim()) throw new Error('Give the link a name.');
    if (editing && !current.some((item) => item.id === editing && item.projectId === projectId)) {
      throw new Error('This link was removed.');
    }
    if (current.some((item) => item.projectId === projectId && item.id !== editing && item.href === href)) {
      throw new Error('This Project already has that link.');
    }
    const next = { id: editing ?? crypto.randomUUID(), name: name.trim().slice(0, 80), projectId, href };
    write(editing ? current.map((item) => item.id === editing ? next : item) : [next, ...current]);
  };
  const remove = (id: string) => write(readLinks(key).filter((item) => item.id !== id));
  return { links, save, remove };
}
