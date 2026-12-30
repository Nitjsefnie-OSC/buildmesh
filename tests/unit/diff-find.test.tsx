import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { CenterDiffOverlay } from '../../src/components/AgentNodeView/CenterDiffOverlay';
import { __resetDiffViewModeForTests } from '../../src/components/Diff/Diff';
import {
  currentMatchIndex,
  diffFindStatus,
  findDiffMatches,
  type DiffFindSection,
} from '../../src/components/Diff/diffFind';
import { isDiffFindKey } from '../../src/lib/diffFindShortcut';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import { dispatchShortcut } from '../../src/lib/shortcutDispatch';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore, type DiffContext } from '../../src/stores/uiStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { DiffHunk } from '../../src/types/generated/DiffHunk';
import type { DiffLine } from '../../src/types/generated/DiffLine';
import type { FileDiff } from '../../src/types/generated/FileDiff';
import type { Mesh } from '../../src/types/generated/Mesh';
import { changedFileList } from './helpers/changedFileList';
import { seedAgentNodes } from './helpers/seedAgentNodes';

type Row = ['context' | 'add' | 'remove', string];

function hunk(rows: Row[], start = 1): DiffHunk {
  let old = start;
  let next = start;
  const lines: DiffLine[] = rows.map(([line_type, content]) => ({
    line_type,
    content,
    old_num: line_type === 'add' ? null : old++,
    new_num: line_type === 'remove' ? null : next++,
  }));
  return {
    old_start: start,
    old_lines: old - start,
    new_start: start,
    new_lines: next - start,
    old_highlighted: '',
    new_highlighted: '',
    lines,
    lines_highlighted: [],
  };
}

function fileDiff(hunks: DiffHunk[], extra: Partial<FileDiff> = {}): FileDiff {
  return {
    path: 'src/app.ts',
    status: 'modified',
    old_path: null,
    additions: 1,
    deletions: 1,
    binary: false,
    large: false,
    old_bytes: 10,
    new_bytes: 10,
    hunks,
    ...extra,
  };
}

const section = (...hunks: DiffHunk[]): DiffFindSection[] => [{ path: 'src/app.ts', hunks }];
const MIXED = hunk([
  ['context', 'const total = 0;'],
  ['remove', 'total += a; total += b;'],
  ['remove', 'log(TOTAL);'],
  ['add', 'sum(total);'],
  ['context', 'return total;'],
]);

describe('findDiffMatches', () => {
  it('finds every occurrence once in both views, from top to bottom', () => {
    const unified = findDiffMatches(section(MIXED), 'total', false);
    expect(unified.map(({ line, start }) => [line, start])).toEqual([
      [0, 6], [1, 0], [1, 12], [2, 4], [3, 4], [4, 7],
    ]);
    const split = findDiffMatches(section(MIXED), 'total', true);
    expect(split.map(({ line, start }) => [line, start])).toEqual([
      [0, 6], [1, 0], [1, 12], [3, 4], [2, 4], [4, 7],
    ]);
  });

  it('takes the query as plain text and keeps the offsets of the line', () => {
    const source = section(hunk([['add', 'İİ a.b(c)[d] a+b \\w']]));
    for (const query of ['a.b(c)[d]', 'A+B', '\\w']) {
      const [match, ...rest] = findDiffMatches(source, query, false);
      expect(rest).toEqual([]);
      expect(source[0].hunks?.[0].lines[0].content.slice(match.start, match.end).toLowerCase())
        .toBe(query.toLowerCase());
    }
    expect(findDiffMatches(source, 'a.c', false)).toEqual([]);
    expect(findDiffMatches(source, '', false)).toEqual([]);
  });

  it('leaves out a line that is not content of the file', () => {
    const marked = hunk([['add', 'newline']]);
    marked.lines.push({
      line_type: 'context', content: ' No newline at end of file', old_num: null, new_num: null,
    });
    expect(findDiffMatches(section(marked), 'newline', false)).toHaveLength(1);
  });
});

describe('currentMatchIndex', () => {
  const matches = (sections: DiffFindSection[]) => findDiffMatches(sections, 'total', false);

  it('keeps the place after a refresh, or takes the next match when it is gone', () => {
    const before = section(MIXED);
    const anchor = { ...matches(before)[3], path: 'src/app.ts' };
    expect(currentMatchIndex(before, matches(before), anchor)).toBe(3);
    const after = section(hunk(MIXED.lines.map(({ line_type, content }, index) => [
      line_type as Row[0], index === 2 ? 'gone' : content,
    ])));
    expect(currentMatchIndex(after, matches(after), anchor)).toBe(3);
    expect(matches(after)[3].line).toBe(3);
    expect(currentMatchIndex([{ path: 'other.ts', hunks: [MIXED] }], matches(before), anchor)).toBe(0);
    expect(currentMatchIndex(before, [], anchor)).toBe(-1);
  });
});

describe('diffFindStatus', () => {
  it('tells "no matches" from a diff that was not loaded', () => {
    const report = (sections: DiffFindSection[]) => {
      const found = findDiffMatches(sections, 'total', false);
      return { sections, matches: found, index: found.length ? 0 : -1 };
    };
    const unloaded: DiffFindSection = { path: 'src/app.ts', hunks: null };
    expect(diffFindStatus('total', report(section(MIXED)))).toBe('1 of 6');
    expect(diffFindStatus('total', report(section(hunk([['add', 'x']]))))).toBe('No matches');
    expect(diffFindStatus('total', report([unloaded]))).toBe('Diff not loaded');
    expect(diffFindStatus('total', report([unloaded, ...section(MIXED)]))).toBe('1 of 6 in the loaded part');
    expect(diffFindStatus('total', null)).toBe('');
    expect(diffFindStatus('total', report([]))).toBe('');
    expect(diffFindStatus('', report(section(MIXED)))).toBe('');
  });
});

describe('isDiffFindKey', () => {
  const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);

  it('takes the find keys of the platform and leaves the others', () => {
    expect(isDiffFindKey(key({ key: 'f', ctrlKey: true }), false)).toBe(true);
    expect(isDiffFindKey(key({ key: 'F', ctrlKey: true, shiftKey: true }), false)).toBe(true);
    expect(isDiffFindKey(key({ key: 'f', metaKey: true }), true)).toBe(true);
    expect(isDiffFindKey(key({ key: 'f', metaKey: true, altKey: true }), true)).toBe(false);
    expect(isDiffFindKey(key({ key: 'f', ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(isDiffFindKey(key({ key: 'f', ctrlKey: true, isComposing: true }), false)).toBe(false);
    expect(isDiffFindKey(key({ key: 'f' }), false)).toBe(false);
  });
});

const MESH: Mesh = {
  id: 1,
  name: 'demo-mesh',
  path: '/repo',
  layout: 'grid',
  position: 0,
  created_at: '2026-01-01',
  scratchpad: '',
  sandbox: false,
};

const NODE: AgentNode = {
  id: 7,
  mesh_id: 1,
  name: 'fix-the-bug',
  path: '/repo/worktrees/fix-the-bug',
  branch: 'main',
  env: 'windows',
  provider: 'anthropic',
  status: 'running',
  use_worktree: true,
  position: 0,
  created_at: '2026-01-01',
};

const FILE: DiffContext = {
  view: 'file',
  filePath: 'src/app.ts',
  rootPath: NODE.path,
  nodeId: NODE.id,
  meshId: MESH.id,
  source: 'base',
};

const PR_FILE: DiffContext = {
  view: 'pr-file',
  filePath: 'src/app.ts',
  nodeId: null,
  meshId: MESH.id,
  source: 'pr',
  prNumber: 12,
};

let diffFiles: FileDiff[];
let prFiles: unknown[];

function prFile(patch: string, filename = 'src/app.ts') {
  return {
    filename, previous_filename: null, status: 'modified',
    additions: 1, deletions: 1, changes: 2, patch, blob_url: '', raw_url: '',
  };
}

async function openFind(diff: DiffContext = FILE) {
  render(<CenterDiffOverlay diff={diff} />);
  await screen.findByTestId('changeset-position');
  fireEvent.click(screen.getByTestId('diff-find-toggle'));
  return screen.getByRole<HTMLInputElement>('textbox', { name: 'Find in this file' });
}

const status = () => screen.getByTestId('diff-find-status').textContent;
const overlay = () => screen.getAllByRole('dialog')[0];
const outlined = () => [...overlay().querySelectorAll('.ring-accent-cyan')];

describe('find in the open diff', () => {
  beforeEach(() => {
    resetPathInvalidatedCacheForTests();
    __resetDiffViewModeForTests();
    localStorage.clear();
    Range.prototype.getBoundingClientRect = () => new DOMRect();
    diffFiles = [fileDiff([MIXED])];
    prFiles = [prFile('@@ -1,2 +1,2 @@\n const total = 0;\n-old total\n+new total\n')];
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockImplementation((command: string) => {
      if (command === 'diff_node_file_against_base') return Promise.resolve({ files: diffFiles });
      if (command === 'node_changed_files') {
        return Promise.resolve(changedFileList([
          { path: 'src/app.ts', status: 'modified', additions: 1, deletions: 1 },
        ]));
      }
      if (command === 'get_pr_files') {
        return Promise.resolve({
          items: prFiles,
          completeness: {
            returned: prFiles.length, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: null,
          },
        });
      }
      return Promise.resolve({});
    });
    useMeshStore.setState({
      meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id,
    });
    seedAgentNodes([NODE], NODE.id);
    useUIStore.setState({ activeDiffFile: FILE, focusGridSearchRequest: 0 });
  });

  afterEach(() => {
    useUIStore.setState({ activeDiffFile: null });
    vi.unstubAllGlobals();
  });

  it('counts, steps both ways around the ends, and says when nothing matches', async () => {
    const input = await openFind();
    expect(document.activeElement).toBe(input);
    expect(status()).toBe('');
    fireEvent.change(input, { target: { value: 'total' } });
    await waitFor(() => expect(status()).toBe('1 of 6'));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(status()).toBe('2 of 6');
    fireEvent.click(screen.getByRole('button', { name: 'Previous match' }));
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(status()).toBe('6 of 6');
    fireEvent.click(screen.getByRole('button', { name: 'Next match' }));
    expect(status()).toBe('1 of 6');
    fireEvent.change(input, { target: { value: 'absent' } });
    expect(status()).toBe('No matches');
    expect(screen.getByRole('button', { name: 'Next match' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('keeps the count in split view and outlines the row of the current match', async () => {
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'sum(' } });
    await waitFor(() => expect(status()).toBe('1 of 1'));
    expect(outlined().map((row) => row.textContent)).toEqual(['2+sum(total);']);
    fireEvent.click(screen.getByTestId('diff-view-toggle'));
    fireEvent.change(input, { target: { value: 'total' } });
    expect(status()).toBe('1 of 6');
    expect(outlined()).toHaveLength(1);
  });

  it('counts the rows that are not drawn yet and draws the one it goes to', async () => {
    diffFiles = [fileDiff([
      hunk(Array.from({ length: 900 }, (_, index): Row => ['add', index % 899 === 0 ? 'needle' : 'hay'])),
    ])];
    const scrolled = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrolled;
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'needle' } });
    await waitFor(() => expect(status()).toBe('1 of 2'));
    expect(within(overlay()).getAllByText('needle')).toHaveLength(1);
    scrolled.mockClear();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(status()).toBe('2 of 2');
    const drawn = within(overlay()).getAllByText('needle');
    expect(drawn).toHaveLength(2);
    expect(scrolled.mock.contexts).toEqual([drawn[1]]);
  });

  it('marks the matches without changing the highlighted code', async () => {
    const ranges = new Map<string, Set<Range>>();
    class FakeHighlight extends Set<Range> { priority = 0; }
    vi.stubGlobal('Highlight', FakeHighlight);
    vi.stubGlobal('CSS', { highlights: ranges });
    const colored = hunk([['add', 'let total = total;']]);
    colored.lines_highlighted = ['<span>let to</span><span>tal = total;</span>\n'];
    diffFiles = [fileDiff([colored])];
    const input = await openFind();
    await screen.findByText('tal = total;');
    const markup = () => [...overlay().querySelectorAll('[data-diff-line]')].map((line) => line.innerHTML);
    const before = markup();
    fireEvent.change(input, { target: { value: 'total' } });
    const text = (name: string) => [...(ranges.get(name) ?? [])].map((range) => range.toString());
    expect(text('diff-find-current')).toEqual(['total']);
    expect(text('diff-find')).toEqual(['total']);
    expect(markup()).toEqual(before);
    expect(outlined()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Close find' }));
    expect([...text('diff-find-current'), ...text('diff-find')]).toEqual([]);
  });

  it('opens on the find key, which then does not reach the grid search', async () => {
    render(<CenterDiffOverlay diff={FILE} />);
    await screen.findByTestId('changeset-position');
    expect(dispatchShortcut('focus-grid-search')).toBe('blocked-focus');
    fireEvent.keyDown(document.body, { key: 'f', ctrlKey: true });
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Find in this file' });
    fireEvent.change(input, { target: { value: 'total' } });
    screen.getByTestId('diff-view-toggle').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'F', ctrlKey: true, shiftKey: true });
    expect(document.activeElement).toBe(input);
    expect(input.selectionEnd).toBe('total'.length);
  });

  it('leaves the key to a focused terminal and to another dialog', async () => {
    render(
      <>
        <textarea className="xterm-helper-textarea" data-testid="terminal" />
        <div role="dialog"><button type="button">Other</button></div>
        <CenterDiffOverlay diff={FILE} />
      </>,
    );
    await screen.findByTestId('changeset-position');
    for (const focused of [screen.getByTestId('terminal'), screen.getByText('Other')]) {
      focused.focus();
      expect(fireEvent.keyDown(focused, { key: 'F', ctrlKey: true, shiftKey: true })).toBe(true);
      expect(screen.queryByTestId('diff-find')).toBeNull();
      expect(dispatchShortcut('focus-grid-search')).toBe('handled');
    }
  });

  it('closes on the first Escape, gives the focus back, and leaves the diff open', async () => {
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'total' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('diff-find')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('diff-find-toggle'));
    expect(outlined()).toEqual([]);
    expect(useUIStore.getState().activeDiffFile).not.toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(useUIStore.getState().activeDiffFile).toBeNull();
  });

  it('says that a binary file has no loaded diff', async () => {
    diffFiles = [fileDiff([], { binary: true })];
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'total' } });
    await waitFor(() => expect(status()).toBe('Diff not loaded'));
  });

  it('searches the patch of a pull request file, and says when GitHub sent none', async () => {
    const input = await openFind(PR_FILE);
    fireEvent.change(input, { target: { value: 'total' } });
    await waitFor(() => expect(status()).toBe('1 of 3'));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(outlined().map((row) => row.textContent)).toEqual(['2-old total']);
  });

  it('says that GitHub sent no patch for a pull request file', async () => {
    prFiles = [prFile('')];
    const input = await openFind(PR_FILE);
    fireEvent.change(input, { target: { value: 'total' } });
    await waitFor(() => expect(status()).toBe('Diff not loaded'));
  });

  it('searches the new content after a refresh without scrolling', async () => {
    const scrolled = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrolled;
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'total' } });
    await waitFor(() => expect(status()).toBe('1 of 6'));
    for (let step = 0; step < 3; step++) fireEvent.keyDown(input, { key: 'Enter' });
    expect(status()).toBe('4 of 6');
    scrolled.mockClear();
    diffFiles = [fileDiff([hunk([
      ['context', 'const total = 0;'],
      ['remove', 'gone'],
      ['remove', 'log(TOTAL);'],
      ['add', 'sum(total);'],
    ])])];
    await act(() => emit('git-changed', { path: NODE.path }));
    await waitFor(() => expect(status()).toBe('2 of 3'));
    expect(scrolled).not.toHaveBeenCalled();
  });

  it('starts a new query at the first match', async () => {
    const scrolled = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrolled;
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'total' } });
    await waitFor(() => expect(status()).toBe('1 of 6'));
    for (let step = 0; step < 3; step++) fireEvent.keyDown(input, { key: 'Enter' });
    expect(status()).toBe('4 of 6');
    scrolled.mockClear();
    fireEvent.change(input, { target: { value: 'o' } });
    expect(status()).toBe('1 of 8');
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it.each([['a local diff', FILE], ['a pull request', PR_FILE]])(
    'goes to the first match of every file it opens in %s',
    async (_, first) => {
      const scrolled = vi.fn();
      HTMLElement.prototype.scrollIntoView = scrolled;
      const patch = '@@ -1,1 +1,3 @@\n const total = 0;\n+one total\n+two total\n';
      prFiles = [prFile(patch), prFile(patch, 'src/next.ts')];
      vi.mocked(invoke).mockImplementation(((original) => (command: string, args?: unknown) => {
        if (command !== 'diff_node_file_against_base') return original(command, args as never);
        const path = (args as { filePath: string }).filePath;
        const rows: Row[] = [['context', 'const total = 0;'], ['add', 'one total'], ['add', 'two total']];
        return Promise.resolve({ files: [fileDiff([hunk(rows)], { path })] });
      })(vi.mocked(invoke).getMockImplementation()!));
      const { rerender } = render(<CenterDiffOverlay diff={first} />);
      await screen.findByTestId('changeset-position');
      fireEvent.click(screen.getByTestId('diff-find-toggle'));
      const input = screen.getByRole('textbox', { name: 'Find in this file' });
      fireEvent.change(input, { target: { value: 'total' } });
      await waitFor(() => expect(status()).toBe('1 of 3'));
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(status()).toBe('2 of 3');
      for (const filePath of ['src/next.ts', 'src/app.ts']) {
        scrolled.mockClear();
        rerender(<CenterDiffOverlay diff={{ ...first, filePath } as DiffContext} />);
        await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
        expect(status()).toBe('1 of 3');
        expect(scrolled.mock.contexts[0]).toHaveProperty('textContent', 'const total = 0;');
      }
    },
  );

  it('leaves loading and a failed load to the diff, and searches after a retry', async () => {
    let fail: (error: Error) => void = () => {};
    const original = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation((command, args) => command === 'diff_node_file_against_base'
      ? new Promise((_, reject) => { fail = reject; })
      : original(command, args));
    const input = await openFind();
    fireEvent.change(input, { target: { value: 'total' } });
    expect(screen.getByText('Loading diff…')).toBeTruthy();
    expect(status()).toBe('');
    await act(async () => fail(new Error('git is busy')));
    expect(screen.getByText('git is busy')).toBeTruthy();
    expect(status()).toBe('');
    vi.mocked(invoke).mockImplementation(original);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(status()).toBe('1 of 6'));
  });

  it('does not count matches for a file that is not in the pull request', async () => {
    const input = await openFind({ ...PR_FILE, filePath: 'src/gone.ts' });
    fireEvent.change(input, { target: { value: 'total' } });
    await screen.findByText('File src/gone.ts not in this PR');
    expect(status()).toBe('');
  });

  it('has no find in the file list of a pull request', async () => {
    render(<CenterDiffOverlay diff={{ view: 'pr-list', source: 'pr', prNumber: 12, nodeId: null, meshId: MESH.id }} />);
    await screen.findByTestId('path-filter');
    expect(screen.queryByTestId('diff-find-toggle')).toBeNull();
    expect(dispatchShortcut('focus-grid-search')).toBe('handled');
  });
});
