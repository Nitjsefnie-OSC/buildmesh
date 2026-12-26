import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { focusNodeMock, apiSpawnAgentMock } = vi.hoisted(() => ({
  focusNodeMock: vi.fn(),
  apiSpawnAgentMock: vi.fn(),
}));

vi.mock('@dnd-kit/core', () => ({
  useDraggable: () => ({ setNodeRef: vi.fn(), listeners: {}, attributes: {}, isDragging: false }),
  useDroppable: () => ({ setNodeRef: vi.fn() }),
}));
vi.mock('../../src/components/Terminal/Terminal', () => ({
  AgentTerminal: () => <div data-testid="agent-terminal" />,
}));
vi.mock('../../src/components/Terminal/BuildRunTerminal', () => ({
  BuildRunTerminal: () => <div data-testid="build-run-terminal" />,
}));
vi.mock('../../src/components/AgentNodeView/GridNodeHeader', () => ({
  GridNodeHeader: () => <div data-testid="grid-node-header" />,
}));
vi.mock('../../src/components/AgentNodeView/nodeDrag', () => ({
  NodeDropCue: () => null,
}));
vi.mock('../../src/lib/navigation', () => ({
  focusNode: focusNodeMock,
}));
vi.mock('../../src/lib/tauri/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/tauri/agent')>();
  return {
    ...actual,
    spawnAgent: apiSpawnAgentMock,
  };
});

import { NodeCard } from '../../src/components/AgentNodeView/NodeCard';
import { useToastStore } from '../../src/stores/toastStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useNodeActivityStore } from '../../src/stores/nodeActivityStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { LifecycleChangedPayload } from '../../src/types/generated/LifecycleChangedPayload';

const realSpawnAgent = useAgentNodeStore.getState().spawnAgent;
const realRestartFreshAgent = useAgentNodeStore.getState().restartFreshAgent;

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 5,
    mesh_id: 1,
    name: 'bold-keen-brook',
    path: '/a',
    branch: 'main',
    env: 'windows',
    provider: 'anthropic',
    status: 'idle',
    created_at: '',
    use_worktree: true,
    position: 0,
    ...overrides,
  };
}

const newConversationFailed: LifecycleChangedPayload = {
  session_id: 5,
  provider: null,
  kind: 'error',
  status: 'error',
  message: 'claude binary not found on PATH',
  provider_event: null,
  provider_session_id: null,
  completion_reason: null,
  transcript_path: null,
  timestamp: '2026-10-03T14:32:26+00:00',
  signal_health: 'ok',
  semantic_turn: null,
  new_conversation_failed: true,
};

function renderCard(node: AgentNode, nodeErrors: Record<number, string> = {}) {
  useAgentNodeStore.setState({
    nodesById: { [node.id]: node },
    nodeIds: [node.id],
    nodeErrors,
  });
  return render(<NodeCard nodeId={node.id} isActive={false} onActivate={vi.fn()} />);
}

describe('NodeCard status overlay', () => {
  const spawnAgentSpy = vi.fn(async () => {});
  const restartFreshAgentSpy = vi.fn(async () => {});

  beforeEach(() => {
    useAgentNodeStore.setState({
      nodesById: {},
      nodeIds: [],
      activeNodeId: null,
      loading: false,
      error: null,
      nodeErrors: {},
      closingNodeIds: new Set(),
      semanticTurns: {},
      spawnAgent: spawnAgentSpy,
      restartFreshAgent: restartFreshAgentSpy,
    });
    vi.clearAllMocks();
  });

  it('does not render an overlay for running or idle nodes', () => {
    const { rerender } = renderCard(makeNode({ id: 5, status: 'running' }));
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();
    expect(screen.getByTestId('agent-terminal')).toBeTruthy();

    act(() => {
      useAgentNodeStore.setState({ nodesById: { 5: makeNode({ id: 5, status: 'idle' }) } });
    });
    rerender(<NodeCard nodeId={5} isActive={false} onActivate={vi.fn()} />);
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();
  });

  it.each([
    ['Start fresh', 'lost' as const, null],
    ['Resume', 'suspended' as const, 'sess-1'],
  ])('%s activates the card and hands keyboard focus to its terminal', async (label, status, sessionId) => {
    const user = userEvent.setup();
    const onActivate = vi.fn((id: number) => useAgentNodeStore.setState({ activeNodeId: id }));
    useAgentNodeStore.setState({
      nodesById: { 5: makeNode({ id: 5, status, cli_session_id: sessionId }) }, nodeIds: [5],
    });
    render(<NodeCard nodeId={5} isActive={false} onActivate={onActivate} />);

    await user.click(screen.getByRole('button', { name: label }));

    expect(onActivate).toHaveBeenLastCalledWith(5, false, undefined, true);
  });

  it('does not take focus back when the person moved elsewhere during the launch', async () => {
    const user = userEvent.setup();
    const onActivate = vi.fn((id: number) => useAgentNodeStore.setState({ activeNodeId: id }));
    let finish = () => {};
    restartFreshAgentSpy.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    useAgentNodeStore.setState({
      nodesById: { 5: makeNode({ id: 5, status: 'lost', cli_session_id: null }) }, nodeIds: [5],
    });
    render(<><NodeCard nodeId={5} isActive={false} onActivate={onActivate} /><input aria-label="Elsewhere" /></>);

    await user.click(screen.getByRole('button', { name: 'Start fresh' }));
    screen.getByLabelText('Elsewhere').focus();
    await act(async () => { finish(); });

    expect(onActivate).not.toHaveBeenCalledWith(5, false, undefined, true);
  });

  it('leaves another tab of the same card alone when the launch resolves', async () => {
    const user = userEvent.setup();
    const onActivate = vi.fn((id: number) => useAgentNodeStore.setState({ activeNodeId: id }));
    let finish = () => {};
    restartFreshAgentSpy.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    useAgentNodeStore.setState({
      nodesById: { 5: makeNode({ id: 5, status: 'lost', cli_session_id: null }) }, nodeIds: [5],
    });
    render(<NodeCard nodeId={5} isActive={false} onActivate={onActivate} />);

    await user.click(screen.getByRole('button', { name: 'Start fresh' }));
    act(() => { useNodeActivityStore.setState({ selections: { 5: { nodeId: 5, utility: true } } }); });
    await act(async () => { finish(); });

    expect(onActivate).not.toHaveBeenCalledWith(5, false, undefined, true);
    act(() => { useNodeActivityStore.setState({ selections: {} }); });
  });

  it('renders error overlay with captured failure message while keeping terminal mounted', async () => {
    const user = userEvent.setup();
    renderCard(makeNode({ id: 5, status: 'error', cli_session_id: null }), {
      5: 'claude binary not found on PATH',
    });

    expect(screen.getByTestId('agent-terminal')).toBeTruthy();
    const overlay = screen.getByTestId('node-terminal-overlay');
    expect(overlay).toBeTruthy();
    expect(screen.getByText('Agent failed to start')).toBeTruthy();
    expect(screen.getByText('claude binary not found on PATH')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(spawnAgentSpy).toHaveBeenCalledWith(5, 'anthropic');

    await user.click(screen.getByRole('button', { name: 'Node details' }));
    expect(focusNodeMock).toHaveBeenCalledWith(5, { probeTab: 'properties' });
  });

  it('leads with Start fresh when the launch of a new conversation failed', async () => {
    const user = userEvent.setup();
    renderCard(makeNode({ status: 'error', cli_session_id: 'sess-1', lifecycle: newConversationFailed }));

    const overlay = within(screen.getByTestId('node-terminal-overlay'));
    expect(overlay.getByRole('heading').textContent).toBe('Agent failed to start');
    expect(overlay.getByText(/Start fresh to launch again/)).toBeTruthy();
    expect(overlay.queryByText(/Retry/)).toBeNull();
    const [first, second] = overlay.getAllByRole('button');
    expect(first.textContent).toBe('Start fresh');
    expect(first.className).toContain('text-on-accent-cyan');
    expect(second.textContent).toBe('Resume');
    expect(second.className).not.toContain('text-on-accent-cyan');

    await user.click(first);
    expect(restartFreshAgentSpy).toHaveBeenCalledWith(5);
    expect(spawnAgentSpy).not.toHaveBeenCalled();
    await user.click(second);
    expect(spawnAgentSpy).toHaveBeenCalledWith(5, 'anthropic');
  });

  it.each<[string, Partial<AgentNode>, string, string[]]>([
    [
      'a failed launch of a stored conversation',
      { cli_session_id: 'sess-1', lifecycle: { ...newConversationFailed, new_conversation_failed: undefined } },
      'Agent stopped with an error',
      ['Resume', 'Start fresh'],
    ],
    [
      'a record of an earlier status',
      { cli_session_id: 'sess-1', lifecycle: { ...newConversationFailed, status: 'suspended' } },
      'Agent stopped with an error',
      ['Resume', 'Start fresh'],
    ],
    [
      'a node without a stored conversation',
      { cli_session_id: null, lifecycle: newConversationFailed },
      'Agent failed to start',
      ['Retry', 'Node details'],
    ],
  ])('keeps the launch button first for %s', (_case, overrides, title, buttons) => {
    renderCard(makeNode({ status: 'error', ...overrides }));

    const overlay = within(screen.getByTestId('node-terminal-overlay'));
    expect(overlay.getByRole('heading').textContent).toBe(title);
    expect(overlay.getAllByRole('button').slice(0, 2).map((button) => button.textContent)).toEqual(buttons);
  });

  it('copies the complete error message and reports a refused copy', async () => {
    const user = userEvent.setup();
    const message = 'provision_for_spawn: manual warm upgrade failed:\n0 [main] git (78996) *** fatal error - add_item';
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    try {
      useToastStore.setState({ toasts: [] });
      renderCard(makeNode({ id: 5, status: 'error', cli_session_id: null }), { 5: message });

      await user.click(screen.getByRole('button', { name: 'Copy error' }));
      expect(writeText).toHaveBeenCalledWith(message);
      expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ severity: 'success' });

      writeText.mockRejectedValueOnce(new Error('denied'));
      await user.click(screen.getByRole('button', { name: 'Copy error' }));
      expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ severity: 'error' });
    } finally {
      writeText.mockRestore();
      useToastStore.setState({ toasts: [] });
    }
  });

  it('offers no copy action without a captured error', () => {
    renderCard(makeNode({ id: 5, status: 'error', cli_session_id: null }));
    expect(screen.getByTestId('node-terminal-overlay')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy error' })).toBeNull();
  });

  it('distinguishes resumable vs non-resumable suspended nodes', async () => {
    const user = userEvent.setup();
    const { rerender } = renderCard(
      makeNode({ id: 5, status: 'suspended', cli_session_id: 'sess-123' }),
    );

    expect(screen.getByText('Session suspended')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start fresh' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Resume' }));
    expect(spawnAgentSpy).toHaveBeenCalledWith(5, 'anthropic');

    act(() => {
      useAgentNodeStore.setState({
        nodesById: { 5: makeNode({ id: 5, status: 'suspended', cli_session_id: null }) },
      });
    });
    rerender(<NodeCard nodeId={5} isActive={false} onActivate={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Start fresh' }));
    expect(restartFreshAgentSpy).toHaveBeenCalledWith(5);
  });

  it('renders lost state with Start fresh and Node details', async () => {
    const user = userEvent.setup();
    renderCard(makeNode({ id: 5, status: 'lost', cli_session_id: null }));

    expect(screen.getByText('Session lost')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Start fresh' }));
    expect(restartFreshAgentSpy).toHaveBeenCalledWith(5);
  });

  it('allows dismissing the overlay to inspect the terminal underneath', async () => {
    const user = userEvent.setup();
    renderCard(makeNode({ id: 5, status: 'error' }), { 5: 'Exited with code 1' });

    expect(screen.getByTestId('node-terminal-overlay')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Show terminal' }));
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();
    expect(screen.getByTestId('agent-terminal')).toBeTruthy();
  });

  it('hides status overlay while node is closing', () => {
    useAgentNodeStore.setState({ closingNodeIds: new Set([5]) });
    renderCard(makeNode({ id: 5, status: 'error' }), { 5: 'Exited with code 1' });

    expect(screen.getByText('Closing…')).toBeTruthy();
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();
  });

  it('re-shows overlay on a new error after the node leaves and re-enters overlay state', async () => {
    const user = userEvent.setup();
    renderCard(makeNode({ id: 5, status: 'error' }), { 5: 'First error' });

    await user.click(screen.getByRole('button', { name: 'Show terminal' }));
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();

    act(() => {
      useAgentNodeStore.setState({
        nodesById: { 5: makeNode({ id: 5, status: 'spawning' }) },
      });
    });
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();

    act(() => {
      useAgentNodeStore.setState({
        nodesById: { 5: makeNode({ id: 5, status: 'error' }) },
        nodeErrors: { 5: 'Second error' },
      });
    });
    expect(screen.getByTestId('node-terminal-overlay')).toBeTruthy();
    expect(screen.getByText('Second error')).toBeTruthy();
  });

  it('transitions lost node through spawning to error and records nodeErrors on restart failure', async () => {
    apiSpawnAgentMock.mockRejectedValueOnce(new Error('binary missing'));
    useAgentNodeStore.setState({
      nodesById: { 5: makeNode({ id: 5, status: 'lost', cli_session_id: null }) },
      nodeIds: [5],
      spawnAgent: realSpawnAgent,
      restartFreshAgent: realRestartFreshAgent,
    });

    await expect(useAgentNodeStore.getState().restartFreshAgent(5)).rejects.toThrow('binary missing');
    const state = useAgentNodeStore.getState();
    expect(state.nodesById[5]?.status).toBe('error');
    expect(state.nodeErrors[5]).toContain('binary missing');
  });
});
