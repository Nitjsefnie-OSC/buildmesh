import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({
  platform: { isWindows: false },
  focus: null as null | ((event: { payload: boolean }) => void),
  stopFocus: vi.fn(),
  isFocused: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock('../../src/lib/platform', () => bridge.platform);
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isFocused: bridge.isFocused,
    onFocusChanged: (handler: (event: { payload: boolean }) => void) => {
      bridge.focus = handler;
      return Promise.resolve(bridge.stopFocus);
    },
  }),
}));
vi.mock('../../src/lib/tauri/eventListen', () => ({
  listen: (name: string, handler: (event: { payload: unknown }) => void) => {
    bridge.listeners.set(name, handler);
    return Promise.resolve(() => bridge.listeners.delete(name));
  },
}));

import { invoke } from '@tauri-apps/api/core';
import { CanvasEmptyStateContainer } from '../../src/components/AgentNodeView/CanvasEmptyStateContainer';
import { ProviderDropdown } from '../../src/components/Sidebar/ProviderDropdown';
import { __resetSharedProviderListForTests } from '../../src/hooks/useProviderList';
import { __resetProviderCachesForTests } from '../../src/lib/tauri/provider';
import { __resetProviderListStreamForTests } from '../../src/lib/streams/providerListStream';
import { deriveScope } from '../../src/lib/viewModes';
import { useMeshStore } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';
import { useUIStore } from '../../src/stores/uiStore';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { ProviderInfo } from '../../src/types/generated/ProviderInfo';

const TERMINAL = { id: 'terminal', label: 'Terminal', harness_id: 'terminal', group_key: 'terminal' } as ProviderInfo;
const CLAUDE = { id: 'claude', label: 'Claude Code', harness_id: 'claude', group_key: 'claude' } as ProviderInfo;
const MESH = { id: 7, name: 'App', path: '/app' } as Mesh;

let installed: ProviderInfo[];
let rescan: () => Promise<boolean>;
let list: () => Promise<ProviderInfo[]>;

const rescans = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === 'rescan_harnesses').length;
const checkAgain = () => screen.getByRole('button', { name: 'Check again' });
const focusWindow = (focused: boolean) => act(async () => bridge.focus!({ payload: focused }));

async function install(cli: ProviderInfo) {
  installed = [TERMINAL, cli];
  bridge.listeners.get('provider-list-changed')!({ payload: null });
  return true;
}

function renderCanvas(meshId: number | null = MESH.id) {
  return render(
    <CanvasEmptyStateContainer
      selectedMeshId={meshId}
      agentNodes={[]}
      scope={deriveScope({
        viewMode: 'mesh', lastNonSingleMode: 'mesh', selectedMeshId: meshId, agentNodes: [], activeNodeId: null,
      })}
    />,
  );
}

beforeEach(() => {
  bridge.platform.isWindows = false;
  bridge.focus = null;
  bridge.stopFocus.mockClear();
  bridge.isFocused.mockReset().mockResolvedValue(false);
  __resetProviderCachesForTests();
  __resetSharedProviderListForTests();
  __resetProviderListStreamForTests();
  installed = [TERMINAL];
  rescan = async () => false;
  list = async () => installed;
  useMeshStore.setState({ selectedMeshId: MESH.id, meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
  useToastStore.setState({ toasts: [] });
  vi.mocked(invoke).mockReset().mockImplementation(async command => {
    if (command === 'list_providers') return list();
    if (command === 'rescan_harnesses') return rescan();
    return undefined;
  });
});

afterEach(() => { vi.restoreAllMocks(); });

describe('install help on a canvas without an agent CLI', () => {
  it.each([
    [false, {
      'Claude Code': ['curl -fsSL https://claude.ai/install.sh | bash', 'claude'],
      Codex: ['curl -fsSL https://chatgpt.com/codex/install.sh | sh', 'codex'],
      Antigravity: ['curl -fsSL https://antigravity.google/cli/install.sh | bash', 'agy'],
      OpenCode: ['curl -fsSL https://opencode.ai/v2/install | bash', 'opencode'],
    }],
    [true, {
      'Claude Code': ['irm https://claude.ai/install.ps1 | iex', 'claude'],
      Codex: ['powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"', 'codex'],
      Antigravity: ['irm https://antigravity.google/cli/install.ps1 | iex', 'agy'],
      OpenCode: ['winget install --id Anomaly.OpenCode --exact', 'opencode'],
    }],
  ])('lists each CLI with the command for the platform (Windows: %s)', async (isWindows, expected) => {
    bridge.platform.isWindows = isWindows;
    renderCanvas();
    const help = await screen.findByTestId('canvas-empty-install-help');
    const shown = Object.fromEntries(within(help).getAllByRole('listitem').map(item => [
      within(item).getByRole('heading').textContent,
      [...item.querySelectorAll('code')].map(code => code.textContent),
    ]));
    expect(shown).toEqual(expected);
    expect(within(help).getAllByRole('link')).toHaveLength(4);
    expect(screen.queryByTestId('canvas-empty-open-setup')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start Terminal' })).toBeTruthy();
  });

  it('copies a command, and says so when the clipboard refuses', async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    renderCanvas();
    const copy = await screen.findByRole('button', { name: 'Copy the Codex install command' });
    fireEvent.click(copy);
    await waitFor(() => expect(useToastStore.getState().toasts.map(toast => toast.severity)).toEqual(['success']));
    expect(writeText).toHaveBeenCalledWith('curl -fsSL https://chatgpt.com/codex/install.sh | sh');
    fireEvent.click(copy);
    await waitFor(() => expect(useToastStore.getState().toasts.map(toast => toast.severity)).toContain('error'));
    vi.unstubAllGlobals();
  });

  it('keeps the way to Settings for a provider key', async () => {
    renderCanvas();
    await screen.findByTestId('canvas-empty-install-help');
    fireEvent.click(screen.getByRole('button', { name: 'Agent settings' }));
    expect(useUIStore.getState()).toMatchObject({ appSettingsOpen: true, appSettingsTab: 'providers' });
  });

  it('claims nothing about installed CLIs before the list is loaded or after it failed', async () => {
    let fail!: (error: Error) => void;
    list = () => new Promise((_, reject) => { fail = reject; });
    renderCanvas();
    expect(screen.queryByTestId('canvas-empty-install-help')).toBeNull();
    expect(screen.getByTestId('canvas-empty-open-setup')).toBeTruthy();
    await act(async () => fail(new Error('backend unavailable')));
    expect((await screen.findByRole('alert')).textContent).toContain('backend unavailable');
    expect(screen.queryByTestId('canvas-empty-install-help')).toBeNull();
    expect(rescans()).toBe(0);
  });

  it('asks for a repository first when there is no mesh', async () => {
    useMeshStore.setState({ selectedMeshId: null, meshes: [], meshesById: new Map() });
    renderCanvas(null);
    await waitFor(() => expect(screen.queryByText('Checking available harnesses…')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Add a repository' })).toBeTruthy();
    expect(screen.queryByTestId('canvas-empty-install-help')).toBeNull();
  });
});

describe('Check again', () => {
  it('offers to start an agent once a CLI is found', async () => {
    rescan = () => install(CLAUDE);
    renderCanvas();
    await screen.findByTestId('canvas-empty-install-help');
    fireEvent.click(checkAgain());
    expect(await screen.findByTestId('canvas-empty-spawn-agent')).toBeTruthy();
    expect(screen.queryByTestId('canvas-empty-install-help')).toBeNull();
    expect(rescans()).toBe(1);
  });

  it('shows that it is checking, takes one press at a time, and says when nothing was found', async () => {
    let finish!: (changed: boolean) => void;
    rescan = () => new Promise(resolve => { finish = resolve; });
    renderCanvas();
    await screen.findByTestId('canvas-empty-install-help');
    fireEvent.click(checkAgain());
    const checking = screen.getByRole('button', { name: 'Checking…' });
    fireEvent.click(checking);
    expect(rescans()).toBe(1);
    await act(async () => finish(false));
    expect(screen.getByRole('status').textContent).toContain('No new agent CLI found');
    fireEvent.click(checkAgain());
    expect(screen.getByRole('status').textContent).toBe('');
    expect(rescans()).toBe(2);
    await act(async () => finish(false));
  });

  it('reports a failed check and can try again', async () => {
    rescan = async () => { throw new Error('preferences are locked'); };
    renderCanvas();
    await screen.findByTestId('canvas-empty-install-help');
    fireEvent.click(checkAgain());
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('preferences are locked'));
    rescan = () => install(CLAUDE);
    fireEvent.click(checkAgain());
    expect(await screen.findByTestId('canvas-empty-spawn-agent')).toBeTruthy();
  });
});

describe('looking again when the window gets the focus', () => {
  it('finds a CLI that was installed in another window', async () => {
    renderCanvas();
    await screen.findByTestId('canvas-empty-install-help');
    await waitFor(() => expect(bridge.focus).not.toBeNull());
    await focusWindow(false);
    expect(rescans()).toBe(0);
    rescan = () => install(CLAUDE);
    await focusWindow(true);
    expect(await screen.findByTestId('canvas-empty-spawn-agent')).toBeTruthy();
    expect(bridge.stopFocus).toHaveBeenCalledTimes(1);
  });

  it('runs one scan at a time and stays silent when it finds nothing or fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let finish!: (changed: boolean) => void;
    rescan = () => new Promise(resolve => { finish = resolve; });
    renderCanvas();
    await screen.findByTestId('canvas-empty-install-help');
    await waitFor(() => expect(bridge.focus).not.toBeNull());
    await focusWindow(true);
    await focusWindow(true);
    expect(rescans()).toBe(1);
    await act(async () => finish(false));
    rescan = async () => { throw new Error('preferences are locked'); };
    await focusWindow(true);
    expect(rescans()).toBe(2);
    expect(screen.getByRole('status').textContent).toBe('');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not look while an agent is installed', async () => {
    installed = [TERMINAL, CLAUDE];
    renderCanvas();
    expect(await screen.findByTestId('canvas-empty-spawn-agent')).toBeTruthy();
    expect(bridge.focus).toBeNull();
    expect(rescans()).toBe(0);
  });
});

describe('the sidebar menu without an agent CLI', () => {
  it('looks when it opens and offers Check again beside Terminal', async () => {
    bridge.isFocused.mockResolvedValue(true);
    const anchorRef = { current: document.createElement('button') };
    render(<ProviderDropdown anchorRef={anchorRef} dropdownKey="mesh-7" providers={[{ ...TERMINAL, color: 'bg-gray-500' }]} onSelect={() => {}} />);
    await waitFor(() => expect(rescans()).toBe(1));
    fireEvent.click(checkAgain());
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('No new agent CLI found'));
    expect(screen.getByRole('menuitem', { name: /Terminal/ })).toBeTruthy();
  });
});
