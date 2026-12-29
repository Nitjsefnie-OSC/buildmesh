import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CenterDiffOverlay } from '../../src/components/AgentNodeView/CenterDiffOverlay';
import { AgentChangedFilesList } from '../../src/components/Probe/AgentChangedFilesList';
import { changesetStep, filterChangesetFiles, type ChangesetFile } from '../../src/lib/changesetNavigation';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore, type DiffContext } from '../../src/stores/uiStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { PrFileEntry } from '../../src/types/generated/PrFileEntry';
import { changedFileList } from './helpers/changedFileList';
import { seedAgentNodes } from './helpers/seedAgentNodes';

const file = (path: string, extra: Partial<ChangesetFile> = {}): ChangesetFile => ({
  path, status: 'modified', additions: 1, deletions: 0, ...extra,
});

const REVIEW: ChangesetFile[] = [
  ...Array.from({ length: 20 }, (_, i) => file(`src/api/part-${String(i).padStart(2, '0')}.ts`)),
  file('src/api/index.ts'),
  file('src/ui/index.ts'),
  file('src/ui/logo.png', { binary: true }),
  file('src/ui/old.ts', { status: 'deleted' }),
  ...Array.from({ length: 56 }, (_, i) =>
    file(`src/generated/type-${String(i).padStart(2, '0')}.ts`, { review_group: 'generated' })),
];

const BASE: DiffContext = {
  view: 'file', filePath: 'src/api/part-10.ts', rootPath: '/repo/wt', nodeId: 7, meshId: 1, source: 'base',
};
const PR: DiffContext = {
  view: 'pr-list', filePath: '', rootPath: '', nodeId: null, meshId: 1, source: 'pr', prNumber: 5,
};

const node = (id: number): AgentNode => ({
  id, mesh_id: 1, name: `agent-${id}`, path: '/repo', branch: 'main', env: 'windows', provider: 'anthropic',
  status: 'running', use_worktree: true, position: 0, created_at: '2026-01-01',
});

let listed: ChangesetFile[];
let prFiles: PrFileEntry[] | null;

function Overlay() {
  const diff = useUIStore((s) => s.activeDiffFile);
  return diff ? <CenterDiffOverlay diff={diff} /> : null;
}

function open(diff: DiffContext) {
  useUIStore.setState({ activeDiffFile: diff });
  render(<Overlay />);
}

const current = () => useUIStore.getState().activeDiffFile;
const position = () => screen.getByTestId('changeset-position').textContent;
const filterBox = () => screen.getByRole('textbox', { name: 'Filter files by path' });
const type = (value: string) => fireEvent.change(filterBox(), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  resetPathInvalidatedCacheForTests();
  listed = REVIEW;
  prFiles = null;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((cmd: string) => {
    if (cmd === 'node_changed_files') return Promise.resolve(changedFileList(listed));
    if (cmd === 'diff_node_file_against_base') return Promise.resolve({ files: [] });
    if (cmd === 'get_pr_files') {
      const items = prFiles ?? [
        { filename: 'docs/guide.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+guide text\n', previous_filename: null },
        { filename: 'src/new.ts', status: 'renamed', additions: 0, deletions: 0, patch: '', previous_filename: 'src/legacy.ts' },
        { filename: 'src/tail.ts', status: 'removed', additions: 0, deletions: 1, patch: '@@ -1 +0,0 @@\n-tail text\n', previous_filename: null },
      ];
      return Promise.resolve({
        items,
        completeness: { returned: 3, pages_fetched: 1, complete: false, incomplete_reason: 'safety_cap', reported_total: 9 },
      });
    }
    return Promise.resolve({});
  });
  useMeshStore.setState({ meshes: [], meshesById: new Map(), selectedMeshId: 1 });
  seedAgentNodes([node(7), node(8)], 7);
  useUIStore.setState({ probeOpen: true, probeTab: 'review' });
});

describe('the navigation model (#2798)', () => {
  it('matches a name or a folder in any letter case, and the old name of a moved file', () => {
    const files = [file('src/App.ts'), file('lib/app/core.ts'), file('b.ts', { previous_path: 'old/app.ts' }), file('c.ts')];
    const paths = (query: string) => filterChangesetFiles(files, query).map((entry) => entry.path);
    expect(paths(' APP ')).toEqual(['src/App.ts', 'lib/app/core.ts', 'b.ts']);
    expect(paths('lib\\app')).toEqual(['lib/app/core.ts']);
    expect(paths('[')).toEqual([]);
    expect(filterChangesetFiles(files, ' ')).toBe(files);
  });

  it('steps from a file outside the filter to its neighbours, and counts a path listed twice once', () => {
    const files = [file('a'), file('b', { status: 'deleted' }), file('b'), file('c'), file('d')];
    expect(changesetStep(files, files, 'b')).toEqual({ index: 1, count: 4, previous: 'a', next: 'c' });
    const visible = [files[0], files[4]];
    expect(changesetStep(files, visible, 'c')).toEqual({ index: -1, count: 2, previous: 'a', next: 'd' });
    expect(changesetStep(files, visible, 'gone')).toEqual({ index: -1, count: 2, previous: null, next: 'a' });
    expect(changesetStep(files, [], 'a')).toEqual({ index: -1, count: 0, previous: null, next: null });
  });
});

describe('the diff overlay of an 80-file changeset (#2798)', () => {
  it('filters, steps inside the filter, and comes back to the same place', async () => {
    open(BASE);
    await waitFor(() => expect(position()).toBe('11 of 80'));
    press('Show file navigation');
    type('INDEX.ts');
    expect(screen.getAllByTestId('diff-file-nav-row').map((row) => row.getAttribute('aria-label'))).toEqual([
      'src/api/index.ts (Modified, +1, -0)', 'src/ui/index.ts (Modified, +1, -0)',
    ]);
    expect(screen.getByTestId('path-filter-count').textContent).toBe('2 of 80 files');
    expect(current()).toEqual(BASE);
    expect(position()).toBe('Not in this filter · 2 matching');

    press('Next matching file');
    expect(current()).toEqual({ ...BASE, filePath: 'src/api/index.ts' });
    press('Next matching file');
    expect(current()?.filePath).toBe('src/ui/index.ts');
    expect(position()).toBe('2 of 2 matching');
    press('Next matching file');
    expect(current()?.filePath).toBe('src/ui/index.ts');
    press('Previous matching file');
    press('Clear');
    expect(document.activeElement).toBe(filterBox());
    expect(current()).toEqual({ ...BASE, filePath: 'src/api/index.ts' });
    expect(position()).toBe('21 of 80');
    press('Next file');
    press('Next file');
    press('Next file');
    expect(current()?.filePath).toBe('src/ui/old.ts');
    await act(async () => {});
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'node_changed_files')).toHaveLength(1);
  });

  it('keeps the filter when the drawer is hidden, and says when nothing matches', async () => {
    open(BASE);
    press('Show file navigation');
    await screen.findAllByTestId('diff-file-nav-row');
    type('nowhere');
    expect(screen.getByTestId('diff-file-nav-empty').textContent).toBe('No files match this filter');
    expect(current()).toEqual(BASE);
    press('Next matching file');
    expect(current()).toEqual(BASE);
    press('Hide file navigation');
    expect(position()).toBe('Not in this filter · 0 matching');
  });

  it('stays on a file that leaves the changeset, and says so', async () => {
    open(BASE);
    await waitFor(() => expect(position()).toBe('11 of 80'));
    const later = Date.now() + 120_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    listed = REVIEW.filter((entry) => entry.path !== BASE.filePath);
    await act(async () => { await emit('git-changed', { path: BASE.rootPath }); });
    clock.mockRestore();
    await waitFor(() => expect(position()).toBe('Not in the file list · 79'));
    expect(current()).toEqual(BASE);
  });

  it('starts another node without the filter of the one before', async () => {
    open(BASE);
    press('Show file navigation');
    await screen.findAllByTestId('diff-file-nav-row');
    type('index');
    act(() => {
      seedAgentNodes([node(7), node(8)], 8);
      useUIStore.setState({ activeDiffFile: { ...BASE, nodeId: 8, rootPath: '/repo/other' } as DiffContext });
    });
    await waitFor(() => expect(position()).toBe('11 of 80'));
  });

  it('clears the filter on the first Escape and closes on the second', async () => {
    open(BASE);
    press('Show file navigation');
    await screen.findAllByTestId('diff-file-nav-row');
    type('index');
    fireEvent.keyDown(filterBox(), { key: 'Escape' });
    expect((filterBox() as HTMLInputElement).value).toBe('');
    expect(current()).toEqual(BASE);
    fireEvent.keyDown(filterBox(), { key: 'Escape' });
    expect(current()).toBeNull();
  });

  it('says that the list did not load, and loads it on Retry', async () => {
    const answer = vi.mocked(invoke).getMockImplementation()!;
    let fail = true;
    vi.mocked(invoke).mockImplementation((cmd, args) =>
      cmd === 'node_changed_files' && fail ? Promise.reject(new Error('index.lock')) : answer(cmd, args));
    open(BASE);
    await waitFor(() => expect(position()).toBe('File list unavailable'));
    press('Show file navigation');
    expect(screen.getByTestId('diff-file-nav-error').textContent).toContain('index.lock');
    fail = false;
    press('Retry files');
    await waitFor(() => expect(position()).toBe('11 of 80'));
  });

  it('says beside the position that a later load failed, also while the drawer is closed', async () => {
    const answer = vi.mocked(invoke).getMockImplementation()!;
    let fail = false;
    vi.mocked(invoke).mockImplementation((cmd, args) =>
      cmd === 'node_changed_files' && fail ? Promise.reject(new Error('index.lock')) : answer(cmd, args));
    open(BASE);
    await waitFor(() => expect(position()).toBe('11 of 80'));
    fail = true;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    await act(async () => { await emit('git-changed', { path: BASE.rootPath }); });
    clock.mockRestore();
    await waitFor(() => expect(position()).toBe('11 of 80 · List refresh failed'));
    expect(screen.getByText('List refresh failed').getAttribute('title')).toContain('index.lock');
    expect(screen.queryByTestId('diff-file-nav')).toBeNull();
    fail = false;
    press('Show file navigation');
    press('Retry files');
    await waitFor(() => expect(position()).toBe('11 of 80'));
  });
});

describe('the diff overlay of a pull request (#2798)', () => {
  it('counts a path listed twice once, beside the filter as in the summary and the position', async () => {
    const entry = { additions: 1, deletions: 0, patch: '', previous_filename: null };
    prFiles = [
      { ...entry, filename: 'src/swap', status: 'removed' },
      { ...entry, filename: 'src/swap', status: 'added' },
      { ...entry, filename: 'src/tail.ts', status: 'modified' },
    ];
    open(PR);
    await screen.findByText('2 files in PR #5');
    type('swap');
    expect(screen.getByTestId('path-filter-count').textContent).toBe('1 of 2 files');
    fireEvent.click(screen.getAllByRole('button', { name: /swap/ })[0]);
    expect(position()).toBe('1 of 1 matching');
    press('Show file navigation');
    expect(screen.getByTestId('path-filter-count').textContent).toBe('1 of 2 files');
  });

  it('keeps the filter from the list to a file, with the files still in reach', async () => {
    open(PR);
    await screen.findByRole('button', { name: /guide\.md/ });
    type('src/');
    expect(screen.queryByRole('button', { name: /guide\.md/ })).toBeNull();
    expect(screen.getByTestId('path-filter-count').textContent).toBe('2 of 3 files');
    fireEvent.click(screen.getByRole('button', { name: /new\.ts/ }));
    expect(current()).toEqual({ ...PR, view: 'pr-file', filePath: 'src/new.ts' });
    expect(position()).toBe('1 of 2 matching');
    press('Next matching file');
    expect(screen.getByText('tail text')).toBeTruthy();

    press('Show file navigation');
    const drawer = within(screen.getByTestId('diff-file-nav'));
    expect(drawer.getByText('Showing 3 of 9')).toBeTruthy();
    expect(drawer.getByRole('button', { name: 'src/new.ts (Renamed from src/legacy.ts, +0, -0)' })).toBeTruthy();
    press('Clear');
    expect(position()).toBe('3 of 3 loaded');
    fireEvent.click(drawer.getByRole('button', { name: /docs\/guide\.md/ }));
    expect(screen.getByText('guide text')).toBeTruthy();
    expect(current()).toEqual({ ...PR, view: 'pr-file', filePath: 'docs/guide.md' });
  });
});

describe('the Agent Changes list (#2798)', () => {
  it('filters its groups, and shows matches in a group that starts collapsed', async () => {
    const onOpenFile = vi.fn();
    render(<AgentChangedFilesList nodeId={7} rootPath="/repo/wt" selectedFile={null} onOpenFile={onOpenFile} />);
    await screen.findByText('80 files changed');
    expect(screen.queryByText('src/generated/type-07.ts')).toBeNull();
    type('type-07');
    expect(screen.getByTestId('path-filter-count').textContent).toBe('1 of 80 files');
    fireEvent.click(screen.getByText('src/generated/type-07.ts'));
    expect(onOpenFile).toHaveBeenCalledWith('src/generated/type-07.ts');
    expect(screen.getByText('80 files changed')).toBeTruthy();
    type('nowhere');
    expect(within(screen.getByTestId('agent-changes-header')).getByText('No files match this filter')).toBeTruthy();
    press('Clear');
    expect(screen.queryByText('src/generated/type-07.ts')).toBeNull();
    expect(screen.getByText('src/api/index.ts')).toBeTruthy();
  });

  it('leaves the group of the open file collapsed after a filter, and opens it for the next file', async () => {
    const list = (selectedFile: string) =>
      <AgentChangedFilesList nodeId={7} rootPath="/repo/wt" selectedFile={selectedFile} onOpenFile={vi.fn()} />;
    const view = render(list('src/generated/type-07.ts'));
    const group = async () => (await screen.findByTestId('review-group-generated')).getAttribute('aria-expanded');
    await waitFor(async () => expect(await group()).toBe('true'));
    fireEvent.click(screen.getByTestId('review-group-generated'));
    expect(await group()).toBe('false');
    type('type-07');
    press('Clear');
    expect(await group()).toBe('false');
    view.rerender(list('src/generated/type-08.ts'));
    expect(await group()).toBe('true');
  });
});
