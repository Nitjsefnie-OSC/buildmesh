import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { Sidebar } from '../../src/components/Sidebar/Sidebar';
import { runOmnibarCommand } from '../../src/components/CommandOmnibar/omnibarActions';
import { startTemporaryMesh } from '../../src/lib/temporaryMesh';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';
import type { Mesh } from '../../src/types/generated/Mesh';
import { expectSurfaceHover } from './helpers/hoverStates';

vi.mock('../../src/hooks/useMeshHealth', () => ({
  useMeshHealth: () => ({ health: null, refresh: vi.fn() }),
}));
vi.mock('../../src/hooks/useGitBranchStatus', () => ({
  useGitBranchStatus: () => ({ branchStatus: null, refresh: vi.fn() }),
}));
vi.mock('../../src/hooks/useMeshGitHubUrl', () => ({
  useMeshGitHubUrl: () => ({ url: null, loading: false, refresh: vi.fn() }),
}));

const mockInvoke = vi.mocked(invoke);
const base = { layout: 'grid', position: 0, created_at: '2026-01-01', color: null, custom_commands: [] };
const temp = { ...base, id: 7, name: 'brave-otter', path: '/home/u/buildmesh-temporary/brave-otter', temporary: true } as unknown as Mesh;
const regular = { ...base, id: 1, name: 'API', path: '/api', temporary: false } as unknown as Mesh;
const node = { id: 70, mesh_id: 7, name: 'n', path: temp.path, branch: 'main', provider: 'codex', status: 'idle', position: 0 };

let responses: Record<string, () => unknown>;
let listed: Mesh[];
const calls = (cmd: string) => mockInvoke.mock.calls.filter(([name]) => name === cmd);
const toasts = () => useToastStore.getState().toasts.map((t) => JSON.stringify(t)).join('\n');

function seed(meshes: Mesh[]) {
  listed = meshes;
  useMeshStore.setState({ meshes, meshesById: new Map(meshes.map((m) => [m.id, m])), selectedMeshId: null });
}

beforeEach(() => {
  useAgentNodeStore.setState({ nodesById: {}, nodeIds: [], activeNodeId: null, error: null });
  useToastStore.setState({ toasts: [], notifications: [] });
  seed([regular]);
  responses = {
    create_temporary_mesh: () => temp,
    get_default_provider: () => 'codex',
    create_agent_node: () => node,
    list_meshes: () => listed,
    list_agent_nodes: () => [],
    delete_mesh: () => { listed = listed.filter((m) => m.id !== 7); },
  };
  mockInvoke.mockReset();
  mockInvoke.mockImplementation(async (cmd) => responses[cmd]?.());
});
afterEach(cleanup);

describe('starting a temporary mesh', () => {
  it('creates the mesh and one agent on the default provider from a single click', async () => {
    render(<Sidebar />);
    const button = screen.getByRole('button', { name: 'New temporary mesh' });
    expectSurfaceHover(button);
    expectSurfaceHover(screen.getByRole('button', { name: 'New mesh' }));
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(useAgentNodeStore.getState().activeNodeId).toBe(70));
    expect(calls('create_temporary_mesh')).toHaveLength(1);
    expect(calls('create_agent_node')).toHaveLength(1);
    expect(calls('create_agent_node')[0][1]).toMatchObject({ meshId: 7, provider: 'codex', useWorktree: false });
    expect(useMeshStore.getState().selectedMeshId).toBe(7);
  });

  it('is reachable from the omnibar', async () => {
    const handled = runOmnibarCommand('new-temporary-mesh', { meshes: [], spawnOptions: [], setViewMode: vi.fn(), openProbeTab: vi.fn() });
    expect(handled).toBe(true);
    await waitFor(() => expect(calls('create_agent_node')).toHaveLength(1));
  });

  it('removes the mesh again when the agent cannot be created', async () => {
    responses.create_agent_node = () => { throw new Error('no harness'); };
    await startTemporaryMesh();
    expect(calls('delete_mesh')).toEqual([['delete_mesh', { meshId: 7 }]]);
    expect(useMeshStore.getState().meshesById.has(7)).toBe(false);
    expect(toasts()).toContain('no harness');
  });

  it('creates no agent and keeps no mesh when no agent is installed', async () => {
    responses.list_providers = () => [{ id: 'terminal', name: 'Terminal', harness_id: 'terminal' }];
    await startTemporaryMesh();
    expect(calls('create_agent_node')).toHaveLength(0);
    expect(calls('delete_mesh')).toEqual([['delete_mesh', { meshId: 7 }]]);
    expect(toasts()).toContain('No agent CLI was found');
  });

  it('reports a failed creation without touching other meshes', async () => {
    responses.create_temporary_mesh = () => { throw new Error('disk full'); };
    await startTemporaryMesh();
    expect(toasts()).toContain('disk full');
    expect(calls('delete_mesh')).toHaveLength(0);
  });
});

describe('ending a temporary mesh', () => {
  it('discards only after confirming what is deleted', async () => {
    seed([regular, temp]);
    render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: 'Discard temporary mesh brave-otter' }));
    expect(screen.getByText(/deletes the folder \/home\/u\/buildmesh-temporary\/brave-otter/)).toBeTruthy();
    expect(calls('delete_mesh')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(useMeshStore.getState().meshesById.has(7)).toBe(false));
  });

  it('keeps the row and shows the reason when the folder cannot be deleted', async () => {
    seed([regular, temp]);
    responses.delete_mesh = () => { throw new Error('folder is in use'); };
    render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: 'Discard temporary mesh brave-otter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(toasts()).toContain('folder is in use'));
    expect(screen.getByRole('button', { name: 'Discard temporary mesh brave-otter' })).toBeTruthy();
  });

  it('turns into a regular mesh when kept', async () => {
    seed([regular, temp]);
    render(<Sidebar />);
    fireEvent.contextMenu(screen.getByText('brave-otter'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Keep this mesh' }));
    await waitFor(() => expect(useMeshStore.getState().meshesById.get(7)?.temporary).toBe(false));
    expect(calls('keep_mesh')).toEqual([['keep_mesh', { meshId: 7 }]]);
    expect(screen.queryByRole('button', { name: 'Discard temporary mesh brave-otter' })).toBeNull();
  });

  it('offers neither action on a regular mesh', async () => {
    render(<Sidebar />);
    fireEvent.contextMenu(screen.getByText('API'));
    await screen.findByRole('menu');
    expect(screen.queryByRole('menuitem', { name: 'Keep this mesh' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Discard/ })).toBeNull();
  });
});
