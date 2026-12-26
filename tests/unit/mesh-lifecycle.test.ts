import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useMeshStore } from '../../src/stores/meshStore';
import type { Mesh } from '../../src/types/generated/Mesh';
import { useToastStore } from '../../src/stores/toastStore';
import { SCOPE_NOTICE_PROVIDER } from '../../src/lib/scopeNotices';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const DELETED_MESH: Mesh = {
  id: 1, name: 'doomed', path: '/repo/1', branch: 'main', position: 0,
  color: null, layout: 'grid', use_worktree: false, created_at: '2026-01-01',
  github_owner: null, github_repo: null, github_last_synced: null, pre_spawn_pool_size: 0,
};
const OTHER_MESH: Mesh = { ...DELETED_MESH, id: 2, name: 'survivor', path: '/repo/2', position: 1 };

const mockInvoke = invoke as ReturnType<typeof vi.fn>;

const agentStoreMock = vi.hoisted(() => {
  const fetchAgentNodes = vi.fn().mockResolvedValue(undefined);
  const setActiveNode = vi.fn();
  // Mirrors the store: dropping a row clears the focus that pointed at it.
  const removeAgentNode = vi.fn();
  const state: {
    nodesById: Record<number, AgentNode>;
    nodeIds: number[];
    activeNodeId: number | null;
    fetchAgentNodes: typeof fetchAgentNodes;
    setActiveNode: typeof setActiveNode;
    removeAgentNode: typeof removeAgentNode;
  } = {
    nodesById: {},
    nodeIds: [],
    activeNodeId: null,
    fetchAgentNodes,
    setActiveNode,
    removeAgentNode,
  };
  removeAgentNode.mockImplementation((id: number) => {
    if (state.activeNodeId === id) state.activeNodeId = null;
  });
  setActiveNode.mockImplementation((id: number | null) => {
    state.activeNodeId = id;
  });
  return {
    state,
    useAgentNodeStore: {
      getState: vi.fn(() => state),
    },
  };
});

vi.mock('../../src/stores/agentNodeStore', () => ({
  useAgentNodeStore: agentStoreMock.useAgentNodeStore,
}));

const { deleteMeshWithCleanup } = await import('../../src/lib/meshLifecycle');

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 1,
    mesh_id: 1,
    name: 'node',
    path: '/p',
    branch: 'main',
    env: 'windows',
    provider: 'claude',
    status: 'idle',
    use_worktree: true,
    position: 0,
    created_at: '',
    ...overrides,
  };
}

function seedAgentNodes(nodes: AgentNode[]) {
  const nodesById: Record<number, AgentNode> = {};
  const nodeIds: number[] = [];
  for (const node of nodes) {
    nodesById[node.id] = node;
    nodeIds.push(node.id);
  }
  agentStoreMock.state.nodesById = nodesById;
  agentStoreMock.state.nodeIds = nodeIds;
}

function seedMeshes(meshes: Mesh[]) {
  useMeshStore.setState({
    meshes,
    meshesById: new Map(meshes.map((mesh) => [mesh.id, mesh])),
  });
}

function stubDelete(remaining: Mesh[] = []) {
  mockInvoke
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(remaining);
}

beforeEach(() => {
  useMeshStore.setState({
    meshes: [],
    meshesById: new Map(),
    selectedMeshId: null,
    loading: false,
    error: null,
  });
  agentStoreMock.state.nodesById = {};
  agentStoreMock.state.nodeIds = [];
  agentStoreMock.state.activeNodeId = null;
  useToastStore.setState({ toasts: [] });
  vi.clearAllMocks();
});

afterEach(() => {
  mockInvoke.mockReset();
  mockInvoke.mockResolvedValue({});
});

describe('deleteMeshWithCleanup', () => {
  it('refetches agent nodes after a successful backend delete', async () => {
    stubDelete();

    await deleteMeshWithCleanup(1);

    expect(agentStoreMock.state.fetchAgentNodes).toHaveBeenCalledTimes(1);
  });

  it('drops each doomed node and its terminal before the re-read answers, and leaves the survivors alone', async () => {
    seedAgentNodes([
      makeNode({ id: 10, mesh_id: 1 }),
      makeNode({ id: 11, mesh_id: 1 }),
      makeNode({ id: 12, mesh_id: 2 }),
    ]);
    stubDelete([OTHER_MESH]);
    agentStoreMock.state.fetchAgentNodes.mockReturnValueOnce(new Promise(() => {}));

    await deleteMeshWithCleanup(1);

    expect(agentStoreMock.state.removeAgentNode).toHaveBeenCalledTimes(2);
    expect(agentStoreMock.state.removeAgentNode).toHaveBeenCalledWith(10);
    expect(agentStoreMock.state.removeAgentNode).toHaveBeenCalledWith(11);
    expect(agentStoreMock.state.removeAgentNode).not.toHaveBeenCalledWith(12);
  });

  it('disposes nothing when the doomed Mesh had no nodes', async () => {
    seedAgentNodes([makeNode({ id: 99, mesh_id: 2 })]);
    stubDelete([OTHER_MESH]);

    await deleteMeshWithCleanup(7);

    expect(agentStoreMock.state.removeAgentNode).not.toHaveBeenCalled();
  });

  it('announces the scope move when the deleted Mesh was the selected one', async () => {
    seedMeshes([DELETED_MESH]);
    useMeshStore.setState({ selectedMeshId: 1 });
    stubDelete();

    await deleteMeshWithCleanup(1);
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].provider).toBe(SCOPE_NOTICE_PROVIDER);
    expect(toasts[0].message).toBe('Mesh “doomed” was deleted — the canvas moved to All Nodes.');
    expect(toasts[0].severity).toBe('info');
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
  });

  it('announces nothing when a different Mesh was selected', async () => {
    seedMeshes([DELETED_MESH, OTHER_MESH]);
    useMeshStore.setState({ selectedMeshId: 2 });
    stubDelete([OTHER_MESH]);

    await deleteMeshWithCleanup(1);

    expect(useToastStore.getState().toasts).toEqual([]);
    expect(useMeshStore.getState().selectedMeshId).toBe(2);
  });

  it('nulls activeNodeId when it pointed at a doomed node', async () => {
    agentStoreMock.state.activeNodeId = 10;
    seedAgentNodes([makeNode({ id: 10, mesh_id: 1 })]);
    stubDelete();

    await deleteMeshWithCleanup(1);

    expect(agentStoreMock.state.activeNodeId).toBeNull();
  });

  it('leaves activeNodeId alone when it pointed into another Mesh', async () => {
    agentStoreMock.state.activeNodeId = 99;
    seedAgentNodes([
      makeNode({ id: 10, mesh_id: 1 }),
      makeNode({ id: 99, mesh_id: 2 }),
    ]);
    stubDelete([OTHER_MESH]);

    await deleteMeshWithCleanup(1);

    expect(agentStoreMock.state.activeNodeId).toBe(99);
    expect(agentStoreMock.state.setActiveNode).not.toHaveBeenCalled();
  });

  it('does nothing beyond the refused write when the backend says no', async () => {
    agentStoreMock.state.activeNodeId = 10;
    seedAgentNodes([makeNode({ id: 10, mesh_id: 1 })]);
    seedMeshes([DELETED_MESH]);
    useMeshStore.setState({ selectedMeshId: 1 });
    mockInvoke.mockRejectedValueOnce(new Error('backend says no'));

    await expect(deleteMeshWithCleanup(1)).rejects.toThrow('backend says no');
    expect(useMeshStore.getState().error).toContain('backend says no');
    expect(agentStoreMock.state.removeAgentNode).not.toHaveBeenCalled();
    expect(agentStoreMock.state.fetchAgentNodes).not.toHaveBeenCalled();
    expect(agentStoreMock.state.activeNodeId).toBe(10);
    expect(useMeshStore.getState().selectedMeshId).toBe(1);
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
