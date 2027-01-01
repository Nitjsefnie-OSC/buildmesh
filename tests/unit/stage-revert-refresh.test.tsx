import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ChangedFilesSection } from '../../src/components/FileTree/ChangedFilesSection';
import { FileTree } from '../../src/components/FileTree/FileTree';
import { AgentChangedFilesList } from '../../src/components/Probe/AgentChangedFilesList';
import { CenterDiffOverlay } from '../../src/components/AgentNodeView/CenterDiffOverlay';
import { useGitSummary } from '../../src/hooks/useGitSummary';
import { useMeshHealth } from '../../src/hooks/useMeshHealth';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import { useMeshStore } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';
import type { DiffContext } from '../../src/stores/uiStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';
import { changedFileList } from './helpers/changedFileList';
import { seedAgentNodes } from './helpers/seedAgentNodes';

const ROOT = '/repo';
const MESH = { id: 1, name: 'demo', path: ROOT, base_ref: 'origin/main' } as Mesh;
const TWIN = { ...MESH, id: 2, name: 'twin' } as Mesh;
const NODE = { id: 7, mesh_id: 1, name: 'agent', path: ROOT, provider: 'anthropic', use_worktree: false, status: 'running' } as AgentNode;
const DIFF: DiffContext = {
  view: 'file', filePath: 'new.md', rootPath: ROOT, nodeId: NODE.id, meshId: MESH.id, source: 'head',
};

let status: 'untracked' | 'added' | null = 'untracked';
let failure: string | null = null;

const reads = (command: string) =>
  vi.mocked(invoke).mock.calls.filter(([name]) => name === command).length;

function Header({ mesh = MESH }: { mesh?: Mesh }) {
  const { summary } = useGitSummary(ROOT);
  const { health } = useMeshHealth(mesh.id, ROOT);
  return (
    <div data-testid={mesh === MESH ? 'header' : mesh.name}>
      {summary ? `${summary.total} changed` : 'no changes'}, {health?.is_dirty ? 'dirty' : 'clean'}
    </div>
  );
}

const agentChanges = (
  <div data-testid="agent-changes">
    <AgentChangedFilesList nodeId={NODE.id} rootPath={ROOT} selectedFile={null} onOpenFile={() => {}} />
  </div>
);

const letterIn = (testId: string) =>
  screen.getByTestId(testId).querySelector('.font-bold')?.textContent ?? 'none';

const letters = () => ['explorer', 'tree', 'agent-changes', 'overlay'].map(letterIn);

async function renderEverywhere() {
  render(
    <>
      <Header />
      <div data-testid="explorer">
        <ChangedFilesSection rootPath={ROOT} selectedFile={null} onChangedFileSelect={() => {}} />
      </div>
      <div data-testid="tree">
        <FileTree rootPath={ROOT} showGitStatus onChangedFileSelect={() => {}} selectedFile={null} onFileSelect={() => {}} />
      </div>
      {agentChanges}
      <div data-testid="overlay"><CenterDiffOverlay diff={DIFF} /></div>
    </>,
  );
  await waitFor(() => expect(letters()).toEqual(['?', '?', '?', '?']));
  await waitFor(() => expect(screen.getByTestId('header').textContent).toBe('1 changed, dirty'));
}

async function revert() {
  fireEvent.click(screen.getByRole('button', { name: 'Revert File' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Revert' }));
}

describe('Stage and Revert reload every view of the file without a watcher event', () => {
  beforeEach(() => {
    status = 'untracked';
    failure = null;
    resetPathInvalidatedCacheForTests();
    useMeshStore.setState({
      meshes: [MESH, TWIN], meshesById: new Map([[MESH.id, MESH], [TWIN.id, TWIN]]), selectedMeshId: MESH.id,
    });
    seedAgentNodes([NODE], NODE.id);
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      const files = status === null ? [] : [{ path: 'new.md', status, additions: 1, deletions: 0 }];
      switch (command) {
        case 'get_git_status':
        case 'node_changed_files':
          return changedFileList(files);
        case 'get_git_summary':
          return changedFileList(files).summary;
        case 'get_mesh_git_state_batch':
          return {
            branch_statuses: [],
            mesh_healths: [MESH, TWIN].map(({ id }) => ({
              mesh_id: id, health: { is_dirty: status !== null }, error: null,
            })),
          };
        case 'list_directory':
          return { name: 'repo', path: ROOT, is_dir: true, children: [
            { name: 'new.md', path: `${ROOT}/new.md`, is_dir: false, children: [] },
          ] };
        case 'diff_file_against_head':
          return { files: files.map((file) => ({
            ...file, hunks: [], old_path: null, binary: false, large: false, old_bytes: 0, new_bytes: 0,
          })) };
        case 'stage_file':
          if (failure) throw failure;
          status = 'added';
          return null;
        case 'revert_file':
          if (failure) throw failure;
          status = null;
          return null;
        default:
          return null;
      }
    });
  });

  afterEach(() => {
    useMeshStore.setState({ meshes: [], meshesById: new Map(), selectedMeshId: null });
    seedAgentNodes([], null);
    resetPathInvalidatedCacheForTests();
  });

  it('shows a staged file as added in the lists, the tree and the open diff', async () => {
    await renderEverywhere();
    const before = reads('diff_file_against_head');

    fireEvent.click(screen.getByRole('button', { name: 'Stage File' }));

    await waitFor(() => expect(letters()).toEqual(['A', 'A', 'A', 'A']));
    expect(reads('diff_file_against_head')).toBe(before + 1);
  });

  it('drops a reverted file from the lists, the tree, the open diff and the totals', async () => {
    await renderEverywhere();

    await revert();

    await waitFor(() => expect(letters()).toEqual(['none', 'none', 'none', 'none']));
    await waitFor(() => expect(screen.getByTestId('header').textContent).toBe('no changes, clean'));
  });

  it('does not show the old letter in a list that is opened after staging', async () => {
    const { unmount } = render(agentChanges);
    await waitFor(() => expect(letterIn('agent-changes')).toBe('?'));
    unmount();
    const overlay = render(<CenterDiffOverlay diff={DIFF} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Stage File' }));
    await waitFor(() => expect(reads('stage_file')).toBe(1));
    await waitFor(() => expect(status).toBe('added'));
    overlay.unmount();

    render(agentChanges);

    await waitFor(() => expect(letterIn('agent-changes')).toBe('A'));
  });

  it('shows every Mesh on the path as clean when it comes back on screen after a revert', async () => {
    const cards = <><Header /><Header mesh={TWIN} /></>;
    const states = () => ['header', 'twin'].map((id) => screen.getByTestId(id).textContent);
    const { unmount } = render(cards);
    await waitFor(() => expect(states()).toEqual(['1 changed, dirty', '1 changed, dirty']));
    unmount();
    const overlay = render(<CenterDiffOverlay diff={DIFF} />);
    await screen.findByRole('button', { name: 'Revert File' });
    await revert();
    await waitFor(() => expect(status).toBeNull());
    overlay.unmount();

    render(cards);

    await waitFor(() => expect(states()).toEqual(['no changes, clean', 'no changes, clean']));
  });

  it.each([['Stage File', 'stage_file'], ['Revert File', 'revert_file']])(
    'reloads nothing when %s fails', async (button, command) => {
      const toast = vi.fn();
      useToastStore.setState({ toasts: [], addToast: toast });
      await renderEverywhere();
      failure = 'index locked';
      const before = vi.mocked(invoke).mock.calls.length;

      if (command === 'revert_file') await revert();
      else fireEvent.click(screen.getByRole('button', { name: button }));

      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      expect(toast.mock.calls[0][2]).toBe('error');
      const after = vi.mocked(invoke).mock.calls.slice(before).map(([name]) => name).filter((name) => name !== 'log_frontend');
      expect(after).toEqual([command]);
    },
  );
});
