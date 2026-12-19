import { useHostController } from '@/app/use-host-controller';
import { noteFixture } from '@/host/testing/note-fixture';
import { mockScenarioFromLocation, useMockController } from '@/app/use-mock-controller';
import { watchSoftKeyboard } from '@/app/use-soft-keyboard';
import { useEffect, useState } from 'react';
import { LinkFailure } from '@/components/external-link';
import { AppShell } from '@/components/app-shell';
import { usePush } from '@/mac/push';
import { useMacMenu, useMacShell } from '@/mac/shell';
import { TerminalCheck } from '@/mac/terminal-check';
import { TooltipProvider } from '@/components/ui/tooltip';

function HostApp() {
  const controller = useHostController();
  // The app's `weave://` links and, on the Mac, its notifications (ADR 0032).
  const links = useMacShell(controller);
  return <AppShell controller={controller} push={usePush(controller)} {...links} />;
}

function MockApp() {
  const scenario = mockScenarioFromLocation();
  const [notes] = useState(noteFixture);
  const [enabled, setEnabled] = useState(false);
  return <AppShell controller={useMockController(scenario)} notes={scenario === 'native' || scenario === 'home' || scenario === 'sync' ? notes : undefined} push={scenario === 'inbox' ? {
    status: enabled ? 'registered' : 'available',
    enable: () => setEnabled(true),
  } : undefined} />;
}

// The app talks to its Hosts through the Dispatcher it's paired with; `?mock=<scenario>` (or a
// debug build's `--mock`) runs it on fixtures instead, for UI work.
export function App() {
  const search = new URLSearchParams(location.search);
  // The Mac's app started by its terminal check (`scripts/mac-terminal-check.ts`): one terminal.
  const check = search.get('terminal-check');
  if (check) return <TerminalCheck terminal={check} />;
  return <DeviceApp mock={search.has('mock')} />;
}

function DeviceApp({ mock }: { mock: boolean }) {
  useMacMenu();
  // The page follows a software keyboard, where there is one (WVE-221).
  useEffect(watchSoftKeyboard, []);
  useEffect(() => {
    // The composer accepts a file before this bubbles here. Elsewhere, a missed drop
    // mustn't navigate the webview to a local document and throw away the workspace.
    const ignoreFile = (event: DragEvent) => {
      if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', ignoreFile);
    window.addEventListener('drop', ignoreFile);
    return () => {
      window.removeEventListener('dragover', ignoreFile);
      window.removeEventListener('drop', ignoreFile);
    };
  }, []);
  return (
    <TooltipProvider>
      {mock ? <MockApp /> : <HostApp />}
      <LinkFailure />
    </TooltipProvider>
  );
}
