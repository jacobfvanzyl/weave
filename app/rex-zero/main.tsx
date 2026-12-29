import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import { FAMILY, terminalRuntime } from '../src/terminal/web/runtime';
import { TerminalView } from '../src/terminal/web/view';
import type { Bridge, Command, Project, Size, Tab } from './types';
import './style.css';

declare global { interface Window extends Bridge {} }

const paths = {
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  tab: 'M3 5h18v14H3z M3 9h18 M8 5v4',
  shell: 'm5 6 6 6-6 6m8 0h6',
  reload: 'M20 11a8 8 0 1 0-2 6 M20 4v7h-7',
  pause: 'M8 6v12m8-12v12',
  screen: 'M3 4h18v13H3z M12 17v3m-4 0h8',
  network: 'M12 3a9 9 0 1 0 .01 0 M3 12h18 M12 3q-8 9 0 18q8-9 0-18',
  chevron: 'm9 6 6 6-6 6',
};
function Icon({ name }: { name: keyof typeof paths }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={paths[name]}/></svg>;
}

function App() {
  const surface = useRef<HTMLDivElement>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [session, setSession] = useState('');
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [block, setBlock] = useState('');
  const [state, setState] = useState('Connecting');
  const [owner, setOwner] = useState('');
  const [grid, setGrid] = useState<Size>();
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [matches, setMatches] = useState(0);
  const generation = useRef(0);
  const view = useRef<TerminalView | undefined>(undefined);
  const project = projects.find(p => p.sessions.some(s => s.id === session));
  const tab = tabs.find(t => t.blocks.some(b => b.id === block));
  const selected = tab?.blocks.find(b => b.id === block);
  const live = state === 'Live';

  useEffect(() => {
    const terminal = view.current;
    if (!terminal || !live || !search) return;
    let timer: ReturnType<typeof setTimeout>;
    const unwatch = terminal.onScreenChange(() => {
      clearTimeout(timer);
      timer = setTimeout(() => setMatches(terminal.find(search, undefined, false).count), 100);
    });
    return () => { clearTimeout(timer); unwatch(); };
  }, [live, search]);

  function open(id?: string, target?: string) {
    view.current?.dispose();
    view.current = undefined;
    setSession(id ?? '');
    setBlock(target ?? '');
    setError('');
    setGrid(undefined);
    setSearch('');
    setOwner('');
    setState('Connecting');
    if (!target) setTabs([]);
    void window.send(++generation.current, id ? { kind: 'open', session: id, block: target } : { kind: 'start' });
  }

  function stop(reason = '') {
    void window.send(generation.current++, { kind: 'disconnect' });
    setState('Offline');
    setError(reason);
    view.current?.blur();
  }

  useEffect(() => {
    terminalRuntime().then(({ ghostty }) => {
      let actual: Size | undefined;
      let measuring = false;
      // Another client may own a larger grid. Shrink the replica's type until
      // it fits, but always advertise our preferred grid at the normal font size.
      function fit(terminal: TerminalView, id: number, advertise = true) {
        if (measuring || id !== generation.current) return;
        measuring = true;
        try {
          terminal.setFontSize(14);
          const size = terminal.fits;
          for (let font = 13; actual && font >= 6 &&
            (terminal.fits.rows < actual.rows || terminal.fits.cols < actual.cols); font--)
            terminal.setFontSize(font);
          if (advertise) void window.send(id, { kind: 'fit', size });
        } finally { measuring = false; }
      }

      window.receive = (id, update) => {
        if (generation.current !== id) return;
        const send = (cmd: Command) => { if (generation.current === id) void window.send(id, cmd); };
        try {
          switch (update.kind) {
            case 'directory':
              setProjects(update.projects);
              if (!update.opening) setState('Ready');
              break;
            case 'layout':
              setState('Connecting');
              setTabs(update.tabs);
              setBlock(update.selected ?? '');
              break;
            case 'snapshot': {
              actual = undefined;
              const decoder = new TextDecoder();
              const terminal = view.current = new TerminalView(surface.current!, ghostty, {
                fontSize: 14, family: FAMILY, open() {},
                input: bytes => send({ kind: 'input', text: decoder.decode(bytes, { stream: true }) }),
                fit: () => { if (view.current) fit(view.current, id); },
              });
              const bytes = Uint8Array.from(atob(update.data), c => c.charCodeAt(0));
              if (!terminal.restore({ kind: 'snapshot', bytes, size: terminal.fits }))
                throw new Error('Ghostty could not decode this Rex snapshot');
              send({ kind: 'fit', size: terminal.fits });
              setState('Live');
              terminal.focus();
              break;
            }
            case 'output':
              view.current?.write(Uint8Array.from(atob(update.data), c => c.charCodeAt(0)));
              break;
            case 'resize':
              actual = update.mine ? undefined : update.size;
              view.current?.resized(update.size);
              if (view.current) fit(view.current, id, false);
              setGrid(update.size);
              setOwner(update.mine ? 'Weave owns size' : update.owned ? 'Another client owns size' : 'Shared');
              break;
            case 'offline': stop(update.reason); break;
          }
        } catch (e) { stop(String(e)); }
      };
      open();
    }).catch(e => stop(String(e)));
  }, []);

  return <main>
    <aside>
      <header><svg width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden>
        <path d="M3 7l8 14 8-14M10 7l8 14 7-14" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round"/>
      </svg>Weave <small>ZERO</small></header>
      <div className="section">Projects<button aria-label="Refresh Projects" onClick={() => open()}><Icon name="reload"/></button></div>
      <nav>{projects.map(p => <div key={p.name}>
        <button className="project" aria-expanded={project === p} onClick={() => open(p.sessions[0].id)}>
          <Icon name="folder"/><span>{p.name}</span><Icon name="chevron"/>
        </button>
        {p === project && p.sessions.map(s => <div key={s.id}>
          <button className="session" onClick={() => open(s.id)}>Session <strong>{s.label}</strong></button>
          {session === s.id && tabs.map(t => <div className="tab" key={t.id}>
            <button disabled={!t.blocks.some(b => b.terminal)} onClick={() => open(s.id, t.blocks.find(b => b.terminal)?.id)}>
              <Icon name="tab"/>{t.label}
            </button>
            {t.blocks.map(b => <button key={b.id} className="block" disabled={!b.terminal}
              aria-current={b.id === block} onClick={() => open(s.id, b.id)}>
              <Icon name="shell"/><span>{b.label}</span><small>{b.host}</small>
            </button>)}
          </div>)}
        </div>)}
      </div>)}</nav>
      <footer><Icon name="screen"/>Rex on this Mac</footer>
    </aside>
    <article>
      <header>
        <span>{project?.name ?? 'Projects'}</span>
        {tab && <><Icon name="chevron"/>{tab.label}<Icon name="chevron"/>{selected?.label}</>}
        {live && <label><input type="search" placeholder="Find in terminal" aria-label="Find in terminal" value={search}
          onChange={e => { setSearch(e.target.value); setMatches(view.current?.find(e.target.value).count ?? 0); }}/>
          {search && <output>{matches}</output>}</label>}
        {session && <button onClick={() => live ? stop() : open(session, block || undefined)} disabled={state === 'Connecting'}>
          <Icon name={live ? 'pause' : 'reload'}/>{live ? 'Disconnect' : 'Reconnect'}
        </button>}
      </header>
      <div className="surface" ref={surface}/>
      {!live && <div className="message">
        <h2>{state === 'Ready' ? projects.length ? 'Open a Project' : 'No matching Projects' : state}</h2>
        <p>{error || (state === 'Ready' ? projects.length ? 'Select a Project to restore its Rex Session.' :
          'Use a Rex Session named Weave · Project.' : state === 'Offline' ? 'The shell stays in Rex.' : 'Opening Rex…')}</p>
      </div>}
      <footer><i className={state}/><strong>{state}</strong>
        {selected && <><Icon name={selected.host === 'Local' ? 'screen' : 'network'}/>{selected.host}</>}
        <span/>{live && owner}{live && grid && <code>{grid.cols} × {grid.rows}</code>}
      </footer>
    </article>
  </main>;
}
createRoot(document.getElementById('root')!).render(<App/>);
