import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { CanvasEmptyStateContainer } from '../../src/components/AgentNodeView/CanvasEmptyStateContainer';
import { __resetSharedProviderListForTests } from '../../src/hooks/useProviderList';
import { DEFAULT_MESH_CREATE_SETTINGS } from '../../src/lib/meshCreateSettings';
import { startNewMeshSetup } from '../../src/lib/newMeshSetup';
import { startMeshSetup } from '../../src/lib/startMeshSetup';
import { isMeshSetupWanted, rememberMeshSetup } from '../../src/lib/wantedMeshSetups';
import { __resetProviderCachesForTests } from '../../src/lib/tauri';
import { deriveScope } from '../../src/lib/viewModes';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';
import { useUIStore } from '../../src/stores/uiStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';

const MESH = { id: 7, name: 'demo', path: '/repos/demo', use_worktree: true } as Mesh;
const NODE = { id: 71, mesh_id: 7, name: 'setup', provider: 'codex', status: 'idle' } as AgentNode;
const SETTINGS = { ...DEFAULT_MESH_CREATE_SETTINGS, setupProvider: 'codex' };

function pendingNode() {
  seedAgentNodes([NODE]);
  let finish: (node: AgentNode) => void = () => {};
  const createAgentNode = vi.fn(() => new Promise<AgentNode>(resolve => { finish = resolve; }));
  useAgentNodeStore.setState({
    createAgentNode, spawnAgent: vi.fn(async () => undefined), activeNodeId: null,
  } as never);
  return { createAgentNode, finish: () => finish(NODE) };
}

describe('starting the setup agent in a new Mesh', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockResolvedValue(undefined);
    __resetProviderCachesForTests();
    __resetSharedProviderListForTests();
    useToastStore.setState({ toasts: [] });
    useUIStore.setState({ viewMode: 'mesh' });
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[7, MESH]]), selectedMeshId: 7 });
  });

  it('focuses the agent while the user is still looking at the new Mesh', async () => {
    const { finish } = pendingNode();
    const started = startNewMeshSetup(MESH, SETTINGS);
    finish();
    await started;
    expect(useAgentNodeStore.getState().activeNodeId).toBe(NODE.id);
  });

  it('leaves focus on a node the user opened while the agent was starting', async () => {
    const { finish } = pendingNode();
    const started = startNewMeshSetup(MESH, SETTINGS);
    useAgentNodeStore.setState({ activeNodeId: 5 });
    finish();
    await started;
    expect(useAgentNodeStore.getState().activeNodeId).toBe(5);
  });

  it('leaves a user working in another Mesh where they are and says the agent is running', async () => {
    const { finish } = pendingNode();
    useMeshStore.setState({ selectedMeshId: 3 });
    const started = startNewMeshSetup(MESH, SETTINGS);
    finish();
    await started;
    expect(useMeshStore.getState().selectedMeshId).toBe(3);
    expect(useAgentNodeStore.getState().activeNodeId).toBeNull();
    expect(useToastStore.getState().toasts.map(toast => toast.message))
      .toEqual(['The setup agent is running in demo.']);
  });

  it('refuses a second start until the first one has finished', async () => {
    const { createAgentNode, finish } = pendingNode();
    const first = startMeshSetup(MESH, { providerId: 'codex' });
    await expect(startMeshSetup(MESH, { providerId: 'codex' })).rejects.toThrow('already starting in demo');
    finish();
    await first;
    expect(createAgentNode).toHaveBeenCalledTimes(1);

    const again = startMeshSetup(MESH, { providerId: 'codex' });
    finish();
    await again;
    expect(createAgentNode).toHaveBeenCalledTimes(2);
  });

  it('keeps a wanted setup until its agent has started', async () => {
    const { finish } = pendingNode();
    localStorage.clear();
    await startNewMeshSetup(MESH, { ...DEFAULT_MESH_CREATE_SETTINGS, setupWanted: true });
    expect(isMeshSetupWanted(MESH.path)).toBe(true);
    expect(isMeshSetupWanted('/repos/other')).toBe(false);

    useAgentNodeStore.setState({ spawnAgent: vi.fn(async () => { throw new Error('codex exited'); }) } as never);
    const failed = startMeshSetup(MESH, { providerId: 'codex' });
    finish();
    await expect(failed).rejects.toThrow('codex exited');
    expect(isMeshSetupWanted(MESH.path)).toBe(true);

    useAgentNodeStore.setState({ spawnAgent: vi.fn(async () => undefined) } as never);
    const started = startMeshSetup(MESH, { providerId: 'codex' });
    finish();
    await started;
    expect(isMeshSetupWanted(MESH.path)).toBe(false);
  });

  it('remembers nothing when the stored list is damaged', () => {
    localStorage.setItem('buildmesh.wanted-mesh-setups', '{"broken');
    expect(isMeshSetupWanted(MESH.path)).toBe(false);
    rememberMeshSetup(MESH.path);
    expect(isMeshSetupWanted(MESH.path)).toBe(true);
    localStorage.clear();
  });

  it('starts an installed agent from the empty canvas when the default is not installed', async () => {
    const { createAgentNode, finish } = pendingNode();
    localStorage.clear();
    rememberMeshSetup(MESH.path);
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === 'list_providers') {
        return [{ id: 'codex', name: 'Codex', harness_id: 'codex', capabilities: { accepts_initial_prompt: true } }];
      }
      if (command === 'get_default_provider') return 'claude';
      return undefined;
    });
    render(<CanvasEmptyStateContainer selectedMeshId={7} agentNodes={[]}
      scope={deriveScope({ viewMode: 'mesh', lastNonSingleMode: 'mesh', selectedMeshId: 7, agentNodes: [], activeNodeId: null })} />);

    const setup = await screen.findByTestId('canvas-empty-mesh-setup');
    expect(screen.getAllByRole('button')[0]).toBe(setup);
    fireEvent.click(setup);

    await waitFor(() => expect(createAgentNode).toHaveBeenCalledTimes(1));
    expect(createAgentNode.mock.calls[0]).toContain('codex');
    await act(async () => finish());
    expect(isMeshSetupWanted(MESH.path)).toBe(false);
  });
});
