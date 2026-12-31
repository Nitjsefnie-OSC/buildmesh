import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CenterDiffOverlay } from '../../src/components/AgentNodeView/CenterDiffOverlay';
import { hunkPlace } from '../../src/lib/nodeRevert';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import { useMeshStore } from '../../src/stores/meshStore';
import { useNodeRevertStore } from '../../src/stores/nodeRevertStore';
import { useRelayStore } from '../../src/stores/relayStore';
import { useToastStore } from '../../src/stores/toastStore';
import { useUIStore, type DiffContext } from '../../src/stores/uiStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { DiffHunk } from '../../src/types/generated/DiffHunk';
import type { FileDiff } from '../../src/types/generated/FileDiff';
import type { Mesh } from '../../src/types/generated/Mesh';
import { changedFileList } from './helpers/changedFileList';
import { seedAgentNodes } from './helpers/seedAgentNodes';

const PATH = 'src/a.ts';
const ROOT = '/repo/wt/fix';
const BASE: DiffContext = { view: 'file', filePath: PATH, rootPath: ROOT, nodeId: 7, meshId: 1, source: 'base' };
const MESH = { id: 1, name: 'demo', path: '/repo', layout: 'grid', position: 0, created_at: '', scratchpad: '', sandbox: false } as Mesh;

const node = (over: Partial<AgentNode> = {}): AgentNode => ({
  id: 7, mesh_id: 1, name: 'fix', path: '/repo', branch: 'main', env: 'windows', provider: 'anthropic', status: 'ready',
  use_worktree: true, worktree_name: 'fix', worktree_path: ROOT, position: 0, created_at: '2026-01-01', ...over,
});

const hunk = (start: number, types: string): DiffHunk => {
  let [old, now] = [start, start];
  const lines = [...types].map((type) => ({
    line_type: type === '+' ? 'add' : type === '-' ? 'remove' : 'context',
    content: 'x',
    old_num: type === '+' ? null : old++,
    new_num: type === '-' ? null : now++,
  }));
  return {
    old_start: start, old_lines: old - start, new_start: start, new_lines: now - start,
    old_highlighted: '', new_highlighted: '', lines, lines_highlighted: [],
  };
};

const REVERTED = { files: [{ path: PATH, before: null, after: null }], was_committed: true };
let file: Partial<FileDiff>;
let answer: () => Promise<unknown>;
let identify: () => Promise<unknown>;

const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === command).map(([, args]) => args);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const blocked = (name: string | RegExp) => button(name).getAttribute('aria-disabled') === 'true';

async function open(diff: DiffContext = BASE) {
  render(<CenterDiffOverlay diff={diff} />);
  await screen.findAllByText(/^@@|Large file|No changes/);
}

beforeEach(() => {
  cleanup();
  resetPathInvalidatedCacheForTests();
  file = { content_id: 'shown', hunks: [hunk(10, '  -++  '), hunk(40, '  --  ')] };
  answer = () => Promise.resolve(REVERTED);
  identify = () => Promise.resolve({ [PATH]: 'large-id' });
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
    switch (cmd) {
      case 'diff_node_file_against_base':
      case 'diff_file_against_head':
        return Promise.resolve({ files: [{
          path: (args as { filePath: string }).filePath, status: 'modified', old_path: null, additions: 2, deletions: 1, binary: false, large: false,
          old_bytes: 1, new_bytes: 1, ...file,
        }] });
      case 'node_changed_files':
      case 'get_git_status':
        return Promise.resolve(changedFileList([{ path: PATH, status: 'modified', additions: 2, deletions: 1 }]));
      case 'diff_content_ids':
        return identify();
      case 'revert_node_change':
      case 'undo_node_revert':
        return answer();
      default:
        return Promise.resolve({});
    }
  });
  useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[1, MESH]]), selectedMeshId: 1 });
  seedAgentNodes([node()], 7);
  useNodeRevertStore.setState({ last: {} });
  useRelayStore.setState({ draft: '' });
  useToastStore.setState({ toasts: [] });
  useUIStore.setState({ activeDiffFile: BASE, shellMode: 'workspace', diffShell: 'workspace' });
});

describe('Reverting a part of an agent\'s changes (issue #3372)', () => {
  it('sends the hunk with the content on screen, and offers to undo it', async () => {
    await open();
    fireEvent.click(button(/^Revert hunk @@ -10/));
    const bar = await screen.findByTestId('reverted-bar');
    expect(calls('revert_node_change')).toEqual([{
      nodeId: 7, filePath: PATH, contentId: 'shown', hunk: { old_start: 10, old_lines: 5, new_start: 10, new_lines: 6 },
    }]);
    expect(bar.textContent).toContain('Reverted src/a.ts, lines 12-13.');
    expect(bar.textContent).toContain('uncommitted edit');

    fireEvent.click(button('Undo'));
    await waitFor(() => expect(screen.queryByTestId('reverted-bar')).toBeNull());
    expect(calls('undo_node_revert')).toEqual([{ nodeId: 7, files: REVERTED.files }]);
  });

  it('reads the diff again and says why when nothing was written', async () => {
    answer = () => Promise.reject('this file has changed since you opened the diff');
    await open();
    const before = calls('diff_node_file_against_base').length;
    fireEvent.click(button(/^Revert hunk @@ -40/));
    await waitFor(() => expect(useToastStore.getState().toasts.map((toast) => toast.message)).toEqual([
      'Revert failed for src/a.ts: this file has changed since you opened the diff',
    ]));
    await waitFor(() => expect(calls('diff_node_file_against_base').length).toBeGreaterThan(before));
    expect(screen.queryByTestId('reverted-bar')).toBeNull();
  });

  it.each([
    ['a file', {}, 'shown'],
    ['a file too large to show', { large: true, content_id: undefined, hunks: [] }, 'large-id'],
  ])('reverts %s after a confirmation', async (_what, shown, contentId) => {
    file = { ...file, ...shown };
    await open();
    fireEvent.click(button('Revert File'));
    expect((await screen.findByText(/You can undo this/)).textContent).toContain(PATH);
    expect(calls('revert_node_change')).toEqual([]);
    fireEvent.click(button('Revert'));
    await screen.findByTestId('reverted-bar');
    expect(calls('revert_node_change')).toEqual([{ nodeId: 7, filePath: PATH, contentId, hunk: null }]);
    expect(calls('revert_file')).toEqual([]);
  });

  it.each([
    ['another file is on screen', () => ({ ...BASE, filePath: 'src/b.ts' })],
    ['the diff is closed', () => null],
  ])('asks nothing about a large file once %s', async (_what, next) => {
    file = { ...file, large: true, content_id: undefined, hunks: [] };
    let found: (ids: unknown) => void = () => {};
    identify = () => new Promise((resolve) => { found = resolve; });
    const { rerender } = render(<CenterDiffOverlay diff={BASE} />);
    await screen.findByText(/Large file/);
    fireEvent.click(button('Revert File'));
    await waitFor(() => expect(calls('diff_content_ids')).toHaveLength(1));
    const diff = next();
    rerender(diff ? <CenterDiffOverlay diff={diff} /> : <></>);
    if (diff) await waitFor(() => expect(button('Revert File').getAttribute('aria-disabled')).toBe('false'));
    await act(async () => found({ [PATH]: 'large-id' }));
    expect(screen.queryByText(/You can undo this/)).toBeNull();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('drops the question about a file that is no longer on screen', async () => {
    const { rerender } = render(<CenterDiffOverlay diff={BASE} />);
    await screen.findAllByText(/^@@/);
    fireEvent.click(button('Revert File'));
    await screen.findByText(/You can undo this/);
    rerender(<CenterDiffOverlay diff={{ ...BASE, filePath: 'src/b.ts' }} />);
    await waitFor(() => expect(screen.queryByText(/You can undo this/)).toBeNull());
  });

  it('reverts a large file only as a whole, also once its diff is loaded', async () => {
    const hunks = file.hunks;
    file = { ...file, large: true, content_id: undefined, hunks: [] };
    await open();
    file = { ...file, large: false, content_id: 'shown', hunks };
    fireEvent.click(button('Load full diff'));
    await screen.findAllByText(/^@@/);
    expect(blocked(/^Revert hunk @@ -10/)).toBe(true);
    expect(button(/^Revert hunk @@ -10/).title).toContain('Revert the whole file');
    expect(blocked('Revert File')).toBe(false);
  });

  it('never falls back to HEAD while the agent of the diff is unknown', async () => {
    seedAgentNodes([], null);
    await open();
    expect(blocked('Revert File')).toBe(true);
    fireEvent.click(button('Revert File'));
    expect(screen.queryByRole('button', { name: 'Revert' })).toBeNull();
    act(() => seedAgentNodes([node()], 7));
    expect(blocked('Revert File')).toBe(false);
  });

  it('waits while the agent is mid-turn, and names the reason', async () => {
    await open();
    fireEvent.click(button(/^Revert hunk @@ -10/));
    await screen.findByTestId('reverted-bar');
    act(() => seedAgentNodes([node({ status: 'running' })], 7));
    for (const name of [/^Revert hunk @@ -10/, 'Revert File', 'Undo']) {
      expect(blocked(name)).toBe(true);
      expect(button(name).title).toBe('Available when the agent has finished its turn');
      fireEvent.click(button(name));
    }
    expect(calls('revert_node_change')).toHaveLength(1);
    expect(calls('undo_node_revert')).toHaveLength(0);
    act(() => seedAgentNodes([node()], 7));
    expect(blocked('Undo')).toBe(false);
  });

  it('writes the note to the agent into Relay after the draft that is there', async () => {
    useRelayStore.setState({ draft: 'Please add a test.' });
    await open();
    fireEvent.click(button(/^Revert hunk @@ -10/));
    await screen.findByTestId('reverted-bar');
    fireEvent.click(button('Tell the agent'));
    expect(useRelayStore.getState().draft).toBe(
      '@demo/fix Please add a test.\n\nThe user reverted your change to `src/a.ts`, lines 12-13. Do not reintroduce it.',
    );
    expect(useUIStore.getState().shellMode).toBe('relay');
  });

  it('stays away from Root Nodes and from uncommitted changes', async () => {
    await open({ ...BASE, source: 'head' });
    expect(screen.queryByRole('button', { name: /^Revert hunk/ })).toBeNull();
    cleanup();
    seedAgentNodes([node({ use_worktree: false })], 7);
    await open();
    expect(screen.queryByRole('button', { name: /^Revert hunk/ })).toBeNull();
  });

  it('names the place of a hunk by the lines the agent knows', () => {
    expect(hunkPlace(hunk(10, '  -+  '))).toBe('line 12');
    expect(hunkPlace(hunk(10, '  --  '))).toBe('after line 11');
    expect(hunkPlace(hunk(1, '--'))).toBe('at the start of the file');
  });
});
