import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AppController, AppModel, HostSummary, ProjectSummary } from '@/app/app-controller';
import { CloneProjectDialog, cloneableHosts, defaultClonePath, derivedCloneUrl } from './clone-project-dialog';
import { NewSessionDialog } from './new-session-dialog';

const mac: HostSummary = { id: 'h-mac', name: 'MacBook', status: 'connected', canClone: true, canBrowse: true };
const homelab: HostSummary = { id: 'h-home', name: 'Homelab', status: 'connected', canClone: true, canBrowse: true };
const cloud: HostSummary = { id: 'h-cloud', name: 'cloud-1', status: 'connected', canClone: true, canBrowse: true };
const offline: HostSummary = { id: 'h-off', name: 'Studio', status: 'unreachable', canClone: true };

const weave: ProjectSummary = {
  id: 'p-weave',
  name: 'Weave',
  kind: 'git',
  remote: 'github.com/jacobfvanzyl/weave',
  gitCredential: 'personal-git',
  locations: [
    { hostId: 'h-mac', path: '/Users/jaco/Documents/VeeZee/weave' },
    { hostId: 'h-home', path: '/var/home/admin/Documents/weave' },
  ],
};

const odin: ProjectSummary = {
  id: 'p-odin',
  name: 'Odin',
  kind: 'git',
  remote: 'github.com/Keyphase-Technologies/odin',
  locations: [
    { hostId: 'h-off', path: '/Users/jaco/Documents/Keyphase/odin' },
  ],
};

const notes: ProjectSummary = {
  id: 'p-notes',
  name: 'Notes',
  kind: 'directory',
  locations: [{ hostId: 'h-mac', path: '/Users/jaco/notes' }],
};

function mockController(overrides?: Partial<AppModel>, actionOverrides?: Partial<AppController['actions']>): AppController {
  const model: AppModel = {
    hosts: [mac, homelab, cloud, offline],
    threads: [],
    agents: {
      'h-mac': [{ id: 'claude', name: 'Claude' }],
      'h-cloud': [{ id: 'claude', name: 'Claude' }],
    },
    projects: [weave, odin, notes],
    canManageProjects: true,
    canCloneProjects: true,
    unread: new Set(),
    ...overrides,
  };
  const noop = vi.fn();
  return {
    model,
    actions: {
      selectThread: noop,
      createFixtureThread: vi.fn(),
      listDirectory: vi.fn(),
      listWorktrees: vi.fn(),
      createWorktree: vi.fn(),
      removeWorktree: vi.fn(),
      closeThread: noop,
      renameThread: noop,
      deleteThread: noop,
      pairDispatcher: noop,
      forgetDispatcher: noop,
      reconnectDispatcher: noop,
      reconnectHost: noop,
      newTerminal: vi.fn(),
      closeTerminal: vi.fn(),
      renameTerminal: vi.fn(),
      attachTerminal: vi.fn(),
      sendPrompt: noop,
      cancelTurn: noop,
      setMode: noop,
      setConfigOption: noop,
      answerPending: noop,
      removeQueued: noop,
      resumeQueue: noop,
      reopenThread: noop,
      updateAgent: noop,
      dismissThreadError: noop,
      dismissThreadNotice: noop,
      cloneProject: vi.fn(),
      cancelCloneProject: vi.fn(),
      ...actionOverrides,
    } as AppController['actions'],
  };
}

describe('Clone Project helpers', () => {
  it('filters connected clone-capable Hosts missing a git Project with a remote', () => {
    expect(cloneableHosts([mac, homelab, cloud, offline], weave).map((h) => h.id)).toEqual(['h-cloud']);
    expect(cloneableHosts([mac, homelab, cloud, offline], notes)).toEqual([]);
    expect(cloneableHosts([{ ...cloud, canClone: false }], weave)).toEqual([]);
  });

  it('picks default clone path from projectsRoot, common git parent, or ~/repos', () => {
    expect(defaultClonePath(weave, { ...cloud, projectsRoot: '/srv/code' }, [weave])).toBe('/srv/code/weave');
    expect(defaultClonePath(odin, homelab, [weave, odin])).toBe('/var/home/admin/Documents/odin');
    expect(defaultClonePath(weave, cloud, [weave, odin])).toBe('~/repos/weave');
  });

  it('derives HTTPS and SSH clone URLs from normalized remotes', () => {
    expect(derivedCloneUrl('github.com/jacobfvanzyl/weave', 'https')).toBe('https://github.com/jacobfvanzyl/weave.git');
    expect(derivedCloneUrl('github.com/jacobfvanzyl/weave', 'ssh')).toBe('git@github.com:jacobfvanzyl/weave.git');
  });
});

describe('CloneProjectDialog', () => {
  it('defaults to HTTPS when gitCredential is set, streams progress, and calls onCloned', async () => {
    const user = userEvent.setup();
    let resolveClone!: (value: { project: ProjectSummary; location: { hostId: string; path: string } }) => void;
    const cloneProject = vi.fn().mockImplementation(({ onProgress }) => {
      onProgress?.({ phase: 'receiving', percent: 42, message: 'Receiving objects: 42% (10/24)' });
      return new Promise((resolve) => {
        resolveClone = resolve;
      });
    });
    const onCloned = vi.fn();
    const onClose = vi.fn();

    render(
      <CloneProjectDialog
        controller={mockController(undefined, { cloneProject })}
        target={{ project: weave }}
        onCloned={onCloned}
        onClose={onClose}
      />,
    );

    expect(screen.getByLabelText('Directory')).toHaveValue('~/repos/weave');
    expect(screen.getByLabelText('Clone over')).toHaveValue('https');
    expect(screen.getByText('https://github.com/jacobfvanzyl/weave.git')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clone' }));
    expect(screen.getByRole('status')).toHaveTextContent('Receiving objects: 42% (10/24)');
    expect(screen.getByRole('status')).toHaveTextContent('42%');

    const result = {
      project: { ...weave, locations: [...weave.locations, { hostId: 'h-cloud', path: '/data/home/repos/weave' }] },
      location: { hostId: 'h-cloud', path: '/data/home/repos/weave' },
    };
    resolveClone(result);

    await waitFor(() => expect(onCloned).toHaveBeenCalledWith(result));
    expect(onClose).toHaveBeenCalled();
  });

  it('cancels an in-flight clone via cancelCloneProject', async () => {
    const user = userEvent.setup();
    let rejectClone!: (err: Error) => void;
    let capturedId: string | undefined;
    const cloneProject = vi.fn().mockImplementation(({ cloneId }) => {
      capturedId = cloneId;
      return new Promise((_resolve, reject) => {
        rejectClone = reject;
      });
    });
    const cancelCloneProject = vi.fn().mockImplementation(async () => {
      rejectClone(new Error('clone cancelled'));
    });

    render(
      <CloneProjectDialog
        controller={mockController(undefined, { cloneProject, cancelCloneProject })}
        target={{ project: odin }}
        onClose={vi.fn()}
      />,
    );

    // No gitCredential on Odin -> defaults to SSH.
    expect(screen.getByLabelText('Clone over')).toHaveValue('ssh');
    await user.click(screen.getByRole('button', { name: 'Clone' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(cancelCloneProject).toHaveBeenCalledWith(capturedId));
    expect(await screen.findByText('clone cancelled')).toBeInTheDocument();
  });
});

describe('NewSessionDialog clone entry point', () => {
  it('offers Clone to another Host when a git Project has no connected location', async () => {
    const user = userEvent.setup();
    const onCloneProject = vi.fn();
    const onClose = vi.fn();

    render(
      <NewSessionDialog
        controller={mockController({ hosts: [offline, cloud] })}
        sessions={[]}
        target={{ projectId: odin.id }}
        onCloneProject={onCloneProject}
        onClose={onClose}
      />,
    );

    const button = screen.getByRole('button', { name: 'Clone to cloud-1…' });
    await user.click(button);
    expect(onClose).not.toHaveBeenCalled();
    expect(onCloneProject).toHaveBeenCalledWith({ project: odin });
  });
});
