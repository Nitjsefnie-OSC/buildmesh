import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CenterDiffOverlay } from '../../src/components/AgentNodeView/CenterDiffOverlay';
import { AgentChangedFilesList } from '../../src/components/Probe/AgentChangedFilesList';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import {
  joinContentIds, loadReviewMarks, reviewStatus, REVIEW_MARKS_LIMIT, REVIEW_MARKS_STORAGE_KEY,
} from '../../src/lib/reviewMarks';
import { useMeshStore } from '../../src/stores/meshStore';
import { useReviewMarksStore } from '../../src/stores/reviewMarksStore';
import { useUIStore, type DiffContext } from '../../src/stores/uiStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import { changedFileList } from './helpers/changedFileList';
import { seedAgentNodes } from './helpers/seedAgentNodes';

const PATHS = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
const BASE = { view: 'file', filePath: 'src/a.ts', rootPath: '/repo/wt', nodeId: 7, meshId: 1, source: 'base' } as const;
const HEAD = { ...BASE, nodeId: null, source: 'head' } as const;
const PR = { view: 'pr-file', filePath: 'src/a.ts', nodeId: null, meshId: 1, source: 'pr', prNumber: 5 } as const;

const node = (id: number): AgentNode => ({
  id, mesh_id: 1, name: `agent-${id}`, path: '/repo', branch: 'main', env: 'windows', provider: 'anthropic',
  status: 'running', use_worktree: true, position: 0, created_at: '2026-01-01',
});

let content: Record<string, string>;
let checkFails: boolean;
let shown: Record<string, unknown>;

function Overlay() {
  const diff = useUIStore((s) => s.activeDiffFile);
  return diff ? <CenterDiffOverlay diff={diff} /> : null;
}

function open(diff: DiffContext) {
  cleanup();
  useUIStore.setState({ activeDiffFile: diff });
  render(<Overlay />);
}

function relaunch() {
  cleanup();
  resetPathInvalidatedCacheForTests();
  useReviewMarksStore.setState({ marks: loadReviewMarks(), contentIds: new Map() });
}

const checkedPaths = () => vi.mocked(invoke).mock.calls
  .filter(([cmd]) => cmd === 'diff_content_ids')
  .map(([, args]) => (args as { filePaths: string[] }).filePaths);
const markButton = () => screen.getByRole('button', { name: 'Mark reviewed' });
const pressed = () => markButton().getAttribute('aria-pressed');
const status = () => screen.getByTestId('review-status').textContent;
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const rows = () => screen.getAllByTestId('diff-file-nav-row').map((row) => row.getAttribute('aria-label'));
const ready = () => waitFor(() => expect(markButton().getAttribute('aria-disabled')).toBe('false'));

async function markOpenFile() {
  await ready();
  fireEvent.click(markButton());
  await waitFor(() => expect(pressed()).toBe('true'));
}

async function gitChanged() {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
  await act(async () => { await emit('git-changed', { path: BASE.rootPath }); });
  clock.mockRestore();
}

beforeEach(() => {
  localStorage.clear();
  relaunch();
  content = { 'src/a.ts': 'a1', 'src/b.ts': 'b1', 'src/c.ts': 'c1' };
  checkFails = false;
  shown = {};
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const { filePath, filePaths, prNumber } = (args ?? {}) as { filePath: string; filePaths: string[]; prNumber: number };
    const listed = PATHS.filter((path) => path in content)
      .map((path) => ({ path, status: 'modified', additions: 1, deletions: 0 }));
    const diff = (path: string) => ({
      path, status: 'modified', hunks: [], old_path: null, additions: 1, deletions: 0, binary: false, large: false,
      old_bytes: 1, new_bytes: 1, ...(content[path] ? { content_id: content[path] } : {}), ...shown,
    });
    switch (cmd) {
      case 'node_changed_files':
      case 'get_git_status':
        return changedFileList(listed);
      case 'diff_node_file_against_base':
      case 'diff_file_against_head':
        return { files: filePath in content ? [diff(filePath)] : [] };
      case 'diff_content_ids':
        if (checkFails) throw new Error('index.lock');
        return Object.fromEntries(filePaths.filter((path) => content[path]).map((path) => [path, content[path]]));
      case 'get_pr_files':
        return {
          items: listed.map(({ path, ...rest }) => ({
            ...rest, filename: path, patch: `@@ -0,0 +1 @@\n+${prNumber}\n`, previous_filename: null,
            content_id: content[path],
          })),
          completeness: { returned: 3, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: 3 },
        };
      default:
        return {};
    }
  });
  useMeshStore.setState({ meshes: [], meshesById: new Map(), selectedMeshId: 1 });
  seedAgentNodes([node(7), node(8)], 7);
  useUIStore.setState({ probeOpen: true, probeTab: 'review' });
});

afterEach(() => vi.restoreAllMocks());

describe('what a mark says (#2800)', () => {
  it('holds only while everything known of the content is what was marked', () => {
    expect(reviewStatus(undefined, ['x'])).toBeNull();
    expect(reviewStatus('x', [undefined, undefined])).toBe('unchecked');
    expect(reviewStatus('x', ['x', undefined])).toBe('reviewed');
    expect(reviewStatus('x', ['x', 'y'])).toBe('changed');
    expect(reviewStatus('x', [null])).toBe('changed');
    expect(joinContentIds(['a', 'b'])).toBe('a+b');
    expect(joinContentIds(['a', null])).toBeNull();
    expect(joinContentIds([])).toBeNull();
  });
});

describe('review marks of a node (#2800)', () => {
  it('marks a file only when asked, and keeps the mark over a relaunch', async () => {
    open(BASE);
    await ready();
    press('Next file');
    await ready();
    expect(status()).toBe('');
    expect(loadReviewMarks().size).toBe(0);

    await markOpenFile();
    expect(status()).toBe('1 of 3 reviewed');
    press('Show file navigation');
    expect(rows()).toEqual([
      'src/a.ts (Modified, +1, -0)', 'src/b.ts (Modified, +1, -0, reviewed)', 'src/c.ts (Modified, +1, -0)',
    ]);

    relaunch();
    open(BASE);
    await waitFor(() => expect(status()).toBe('1 of 3 reviewed'));
    expect(pressed()).toBe('false');
    press('Next file');
    await waitFor(() => expect(pressed()).toBe('true'));
    fireEvent.click(markButton());
    expect(pressed()).toBe('false');
    expect(status()).toBe('');
    expect(loadReviewMarks().size).toBe(0);
  });

  it('asks for another review when the content changes, and keeps the other marks', async () => {
    open(BASE);
    await markOpenFile();
    press('Next file');
    await markOpenFile();
    expect(status()).toBe('2 of 3 reviewed');

    content['src/b.ts'] = 'b2';
    await gitChanged();
    await waitFor(() => expect(status()).toBe('Changed since review · 1 of 3 reviewed'));
    expect(pressed()).toBe('false');
    press('Show file navigation');
    expect(rows()[1]).toBe('src/b.ts (Modified, +1, -0, changed since review)');

    await waitFor(() => {
      fireEvent.click(markButton());
      expect(status()).toBe('2 of 3 reviewed');
    });
  });

  it('finds a change made while the file was not open, also after a relaunch', async () => {
    open(BASE);
    await markOpenFile();
    content['src/a.ts'] = 'a2';
    relaunch();
    open({ ...BASE, filePath: 'src/c.ts' });
    press('Show file navigation');
    await waitFor(() => expect(rows()[0]).toContain('changed since review'));
    expect(status()).toBe('0 of 3 reviewed');
  });

  it('counts a file as remaining when its content could not be checked', async () => {
    open(BASE);
    await markOpenFile();
    press('Next file');
    await waitFor(() => expect(status()).toBe('1 of 3 reviewed'));
    checkFails = true;
    await gitChanged();
    await waitFor(() => expect(status()).toBe('0 of 3 reviewed'));
    checkFails = false;
    await gitChanged();
    await waitFor(() => expect(status()).toBe('1 of 3 reviewed'));
  });

  it('gives a deleted file no mark when another file comes in its place', async () => {
    open(BASE);
    await markOpenFile();
    delete content['src/a.ts'];
    await gitChanged();
    await waitFor(() => expect(screen.getByTestId('changeset-position').textContent).toBe('Not in the file list · 2'));
    expect(pressed()).toBe('false');
    content['src/a.ts'] = 'a9';
    await gitChanged();
    await waitFor(() => expect(status()).toBe('Changed since review · 0 of 3 reviewed'));
  });

  it.each([
    ['a withheld diff', { large: true }, 'The whole diff has to load first'],
    ['a file over the limit', { large: true, new_bytes: 64 * 1024 * 1024 + 1 }, 'A file over 64 MiB cannot be marked'],
    ['a file that cannot be read', {}, 'The file could not be read'],
  ])('does not mark %s, and says why', async (_what, how, reason) => {
    content['src/a.ts'] = '';
    shown = how;
    open(BASE);
    await waitFor(() => expect(markButton().getAttribute('title')).toBe(reason));
    expect(markButton().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(markButton());
    expect(loadReviewMarks().size).toBe(0);
  });

  it('says why a file without a diff cannot be marked', async () => {
    const reason = () => markButton().getAttribute('title');
    open({ ...BASE, filePath: 'src/gone.ts' });
    await waitFor(() => expect(reason()).toBe('The file has no changes'));

    const answer = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'diff_node_file_against_base') throw new Error('index.lock');
      return answer?.(cmd, args);
    });
    open(BASE);
    await waitFor(() => expect(reason()).toBe('The diff could not be loaded'));

    content['src/a.ts'] = '';
    open(PR);
    await waitFor(() => expect(reason()).toBe('GitHub sent no content hash for this file'));
    open({ ...PR, filePath: 'src/gone.ts' });
    await waitFor(() => expect(reason()).toBe('The file is not in this pull request'));
  });

  it('checks a file once for all surfaces, and again when they open anew', async () => {
    open(BASE);
    render(<AgentChangedFilesList nodeId={7} rootPath="/repo/wt" selectedFile={null} onOpenFile={vi.fn()} />);
    await markOpenFile();
    press('Next file');
    await markOpenFile();
    await waitFor(() => expect(checkedPaths()).toEqual([['src/a.ts'], ['src/b.ts']]));
    fireEvent.click(markButton());
    await gitChanged();
    await waitFor(() => expect(checkedPaths().slice(2)).toEqual([['src/a.ts']]));

    content['src/a.ts'] = 'a2';
    open({ ...BASE, filePath: 'src/c.ts' });
    await waitFor(() => expect(status()).toBe('0 of 3 reviewed'));
  });

  it('leaves the remaining files, and Previous and Next follow them', async () => {
    open({ ...BASE, filePath: 'src/b.ts' });
    await markOpenFile();
    press('Show file navigation');
    press('Remaining only');
    expect(rows().map((row) => row?.split(' ')[0])).toEqual(['src/a.ts', 'src/c.ts']);
    expect(screen.getByTestId('changeset-position').textContent).toBe('Not in this filter · 2 matching');
    press('Next matching file');
    expect(useUIStore.getState().activeDiffFile).toMatchObject({ filePath: 'src/c.ts' });
    await markOpenFile();
    press('Previous matching file');
    await markOpenFile();
    expect(screen.getByTestId('diff-file-nav-empty').textContent).toBe('Every file is reviewed');
    press('Remaining only');
    expect(rows()).toHaveLength(3);
  });
});

describe('the changeset that a mark belongs to (#2800)', () => {
  it('shares no mark between two nodes, two baselines, or two pull requests', async () => {
    open(BASE);
    await markOpenFile();
    for (const other of [{ ...BASE, nodeId: 8 }, HEAD, PR]) {
      act(() => seedAgentNodes([node(7), node(8)], other.nodeId ?? 7));
      open(other);
      await ready();
      expect(pressed()).toBe('false');
      expect(status()).toBe('');
    }
    await markOpenFile();
    open({ ...PR, prNumber: 6 });
    await ready();
    expect(pressed()).toBe('false');
    act(() => useMeshStore.setState({ selectedMeshId: 2 }));
    open({ ...PR, meshId: 2 });
    await ready();
    expect(pressed()).toBe('false');
    expect([...loadReviewMarks().keys()]).toEqual(['base:7:/repo/wt', 'pr:1:5']);
  });

  it('asks for another review of the files that a push to the pull request changed', async () => {
    open(PR);
    await markOpenFile();
    press('Next file');
    await markOpenFile();
    content['src/a.ts'] = 'a2';
    relaunch();
    open({ ...PR, view: 'pr-list' } as DiffContext);
    await waitFor(() => expect(screen.getByTestId('review-count').textContent).toBe('1 of 3 reviewed'));
    press('Remaining only');
    expect(screen.queryByRole('button', { name: /b\.ts/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /a\.ts.*changed since review/ }));
    await waitFor(() => expect(status()).toBe('Changed since review · 1 of 3 reviewed'));
  });
});

describe('the Agent Changes list (#2800)', () => {
  it('shows the marks made in the diff, and filters by them', async () => {
    const onOpenFile = vi.fn();
    useReviewMarksStore.getState().setMark('base:7:/repo/wt', 'src/a.ts', 'a1');
    render(<AgentChangedFilesList nodeId={7} rootPath="/repo/wt" selectedFile={null} onOpenFile={onOpenFile} />);
    await waitFor(() => expect(screen.getByTestId('review-count').textContent).toBe('1 of 3 reviewed'));
    expect(screen.getByRole('button', { name: /Open src\/a\.ts \(Modified, \+1, -0, reviewed\)/ })).toBeTruthy();
    press('Remaining only');
    expect(screen.queryByText('src/a.ts')).toBeNull();
    expect(screen.getByText('src/b.ts')).toBeTruthy();
    expect(screen.getByText('3 files changed')).toBeTruthy();
  });
});

describe('a mark set while its content is checked (#2800)', () => {
  const ids = () => useReviewMarksStore.getState().contentIds.get('here');
  const { setMark, checkContent } = useReviewMarksStore.getState();

  function check(listing: object, paths: string[]) {
    let answer: (found: Record<string, string>) => void = () => undefined;
    const load = vi.fn(() => new Promise<Record<string, string>>((resolve) => { answer = resolve; }));
    const done = checkContent('here', listing, paths, load);
    return { load, end: async (found: Record<string, string>) => { answer(found); await done; } };
  }

  it('wins over the answer, and the other files keep theirs', async () => {
    setMark('here', 'a', 'a1');
    setMark('here', 'b', 'b1');
    const running = check([], ['a', 'b']);
    setMark('here', 'a', 'a2');
    await running.end({ a: 'a1', b: 'b2' });
    expect([...ids() ?? []].sort()).toEqual([['a', 'a2'], ['b', 'b2']]);
  });

  it('brings back nothing of a file or a changeset without marks', async () => {
    setMark('here', 'a', 'a1');
    setMark('here', 'b', 'b1');
    const one = check([], ['a', 'b']);
    setMark('here', 'a', null);
    await one.end({ a: 'a1', b: 'b1' });
    expect([...ids() ?? []]).toEqual([['b', 'b1']]);
    const last = check([], ['b']);
    setMark('here', 'b', null);
    await last.end({ b: 'b1' });
    expect(ids()).toBeUndefined();
  });

  it('is checked together with what the superseded check still had to answer', async () => {
    const listing: object = [];
    setMark('here', 'a', 'a1');
    const first = check(listing, ['a']);
    setMark('here', 'b', 'b1');
    const second = check(listing, ['a', 'b']);
    expect(second.load).toHaveBeenCalledWith(['a', 'b']);
    await second.end({ a: 'a2', b: 'b1' });
    await first.end({ a: 'a1' });
    expect([...ids() ?? []].sort()).toEqual([['a', 'a2'], ['b', 'b1']]);
    const again = check(listing, ['a', 'b']);
    expect(again.load).not.toHaveBeenCalled();
  });
});

describe('where the marks are kept (#2800)', () => {
  it('marks for this session when storage is missing, and starts empty from a broken value', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    open(BASE);
    await markOpenFile();
    expect(status()).toBe('1 of 3 reviewed');
    vi.restoreAllMocks();
    for (const broken of ['{', '{}', '[["a"]]', '[["a",[["b",1]]]]']) {
      localStorage.setItem(REVIEW_MARKS_STORAGE_KEY, broken);
      expect(loadReviewMarks().size).toBe(0);
    }
  });

  it('drops the changesets marked longest ago past the limit', () => {
    const files = new Map(Array.from({ length: REVIEW_MARKS_LIMIT / 2 }, (_, i) => [`f${i}`, 'x']));
    useReviewMarksStore.setState({ marks: new Map([['old', files], ['new', files]]) });
    useReviewMarksStore.getState().setMark('old', 'one more', 'x');
    expect([...loadReviewMarks().keys()]).toEqual(['old']);
    expect(loadReviewMarks().get('old')?.size).toBe(REVIEW_MARKS_LIMIT / 2 + 1);
  });
});
