import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CenterDiffOverlay } from '../../src/components/AgentNodeView/CenterDiffOverlay';
import { __resetDiffViewModeForTests } from '../../src/components/Diff/Diff';
import { AgentChangedFilesList } from '../../src/components/Probe/AgentChangedFilesList';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import { useDiffCommentStore } from '../../src/stores/diffCommentStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';
import { useUIStore, type DiffContext } from '../../src/stores/uiStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { DiffComment } from '../../src/types/generated/DiffComment';
import type { DiffHunk } from '../../src/types/generated/DiffHunk';
import type { FileDiff } from '../../src/types/generated/FileDiff';
import type { InputOutcome } from '../../src/types/generated/InputOutcome';
import type { LifecycleKind } from '../../src/types/generated/LifecycleKind';
import type { Mesh } from '../../src/types/generated/Mesh';
import { changedFileList } from './helpers/changedFileList';
import { seedAgentNodes } from './helpers/seedAgentNodes';

const PATH = 'src/a.ts';
const ROOT = '/repo/wt/fix';
const BASE: DiffContext = { view: 'file', filePath: PATH, rootPath: ROOT, nodeId: 7, meshId: 1, source: 'base' };
const MESH = { id: 1, name: 'demo', path: '/repo', layout: 'grid', position: 0, created_at: '', scratchpad: '', sandbox: false } as Mesh;
const SENT: InputOutcome = { disposition: 'accepted', activity: { user_input: true, submitted: true }, unverified: false };

const node = (over: Partial<AgentNode> = {}): AgentNode => ({
  id: 7, mesh_id: 1, name: 'fix', path: '/repo', branch: 'main', env: 'windows', provider: 'anthropic', status: 'ready',
  use_worktree: true, worktree_name: 'fix', worktree_path: ROOT, position: 0, created_at: '2026-01-01', ...over,
} as AgentNode);

const waitingOn = (kind: LifecycleKind): Partial<AgentNode> =>
  ({ status: 'awaiting_input', lifecycle: { kind, status: 'awaiting_input' } as AgentNode['lifecycle'] });

const hunk = (start: number, rows: string[]): DiffHunk => {
  let [old, now] = [start, start];
  const lines = rows.map((row) => ({
    line_type: row[0] === '+' ? 'add' : row[0] === '-' ? 'remove' : 'context',
    content: row.slice(1),
    old_num: row[0] === '+' ? null : old++,
    new_num: row[0] === '-' ? null : now++,
  }));
  return {
    old_start: start, old_lines: old - start, new_start: start, new_lines: now - start,
    old_highlighted: '', new_highlighted: '', lines, lines_highlighted: [],
  };
};

const comment = (over: Partial<DiffComment> = {}): DiffComment => ({
  id: 1, path: PATH, side: 'new', start_line: 11, end_line: 11, quote: ['new one'], body: 'Why?',
  state: 'draft', placement: 'found', location: 'line 11 (new version)', ...over,
});

const ROWS = [' above', '-old one', '-old two', '+new one', '+new two', ' below'];
let file: Partial<FileDiff>;
let stored: DiffComment[];
let changedPaths: string[];
let unread: string | null;
let answer: () => Promise<unknown>;

const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === command).map(([, args]) => args);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const line = (name: string) => button(`Comment on ${name}`);
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Comment on/ });
const write = (body: string) => fireEvent.change(box(), { target: { value: body } });
const toasts = () => useToastStore.getState().toasts.map((toast) => toast.message);

async function open(diff: DiffContext = BASE) {
  const view = render(<CenterDiffOverlay diff={diff} />);
  await screen.findAllByText(/^@@|Large file|No changes/);
  return view;
}

async function openReview() {
  fireEvent.click(await screen.findByRole('button', { name: /review…$/ }));
  return screen.findByRole('dialog', { name: 'Review of fix' });
}

beforeEach(() => {
  cleanup();
  resetPathInvalidatedCacheForTests();
  localStorage.clear();
  __resetDiffViewModeForTests();
  file = { content_id: 'shown', hunks: [hunk(10, ROWS)] };
  stored = [];
  unread = null;
  changedPaths = [PATH];
  answer = () => Promise.resolve(SENT);
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
    switch (cmd) {
      case 'diff_node_file_against_base':
      case 'diff_file_against_head':
        return Promise.resolve({ files: [{
          path: (args as { filePath: string }).filePath, status: 'modified', old_path: null, additions: 2, deletions: 2, binary: false, large: false,
          old_bytes: 1, new_bytes: 1, ...file,
        }] });
      case 'node_changed_files':
      case 'get_git_status':
        return Promise.resolve(changedFileList(changedPaths.map((path) => ({ path, status: 'modified', additions: 2, deletions: 2 }))));
      case 'list_diff_comments':
        return unread === null ? Promise.resolve(stored) : Promise.reject(unread);
      case 'send_diff_review':
      case 'add_diff_comment':
      case 'reply_to_diff_comment':
      case 'edit_diff_comment':
      case 'delete_diff_comment':
      case 'resolve_diff_comment':
        return answer();
      default:
        return Promise.resolve({});
    }
  });
  useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[1, MESH]]), selectedMeshId: 1 });
  seedAgentNodes([node()], 7);
  useDiffCommentStore.setState({ open: {}, texts: {}, notes: {}, waiting: {} });
  useToastStore.setState({ toasts: [] });
  useUIStore.setState({ activeDiffFile: BASE, shellMode: 'workspace', diffShell: 'workspace' });
});

describe('Comments on diff lines (issue #3371)', () => {
  it('selects a range with the keyboard from one tab stop and saves it with the content on screen', async () => {
    await open();
    const stops = screen.getAllByRole('button', { name: /^Comment on/ }).filter((candidate) => candidate.tabIndex === 0);
    expect(stops).toEqual([line('line 10')]);
    act(() => stops[0].focus());
    for (const shiftKey of [false, false, false, true]) {
      fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown', shiftKey });
    }
    expect(document.activeElement).toBe(line('line 12'));
    expect(line('line 12').tabIndex).toBe(0);
    fireEvent.keyDown(line('line 12'), { key: 'Enter' });
    expect(document.activeElement).toBe(box());
    expect(line('line 11').getAttribute('aria-pressed')).toBe('true');
    expect(line('line 13').getAttribute('aria-pressed')).toBe('false');

    write('Use one name.');
    stored = [comment({ end_line: 12, quote: ['new one', 'new two'], body: 'Use one name.' })];
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
    expect(await screen.findByTestId('diff-comment')).toBeTruthy();
    expect(calls('add_diff_comment')).toEqual([{
      nodeId: 7,
      comment: { path: PATH, content_id: 'shown', side: 'new', start_line: 11, end_line: 12, body: 'Use one name.' },
    }]);
    expect(document.activeElement).toBe(line('line 12'));
    expect(screen.queryByRole('textbox', { name: /^Comment on/ })).toBeNull();
  });

  it.each(['unified', 'split'])('gives each line one button and takes the side of the first line (%s)', async (mode) => {
    localStorage.setItem('buildmesh.diff-view', mode);
    __resetDiffViewModeForTests();
    await open();
    expect(screen.getAllByRole('button', { name: /^Comment on/ })).toHaveLength(ROWS.length);
    fireEvent.click(line('removed line 11'));
    write('Keep this.');
    fireEvent.click(line('removed line 12'), { shiftKey: true });
    expect(box().value).toBe('Keep this.');
    fireEvent.click(button('Save draft'));
    await waitFor(() => expect(calls('add_diff_comment')).toHaveLength(1));
    expect(calls('add_diff_comment')[0]).toMatchObject({ comment: { side: 'old', start_line: 11, end_line: 12 } });
  });

  it('keeps the text through Escape, another file and a closed diff, until Cancel', async () => {
    const view = await open();
    fireEvent.click(line('line 11'));
    write('Not finished');
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(useUIStore.getState().activeDiffFile).toEqual(BASE);
    expect(document.activeElement).toBe(line('line 11'));
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(useUIStore.getState().activeDiffFile).toBeNull();

    view.rerender(<CenterDiffOverlay diff={{ ...BASE, filePath: 'src/b.ts' }} />);
    await waitFor(() => expect(screen.queryByRole('textbox', { name: /^Comment on/ })).toBeNull());
    view.unmount();
    await open();
    expect(box().value).toBe('Not finished');
    fireEvent.click(button('Cancel'));
    expect(screen.queryByRole('textbox', { name: /^Comment on/ })).toBeNull();
    expect(useDiffCommentStore.getState().open).toEqual({});
  });

  it('keeps a refused comment, reads the diff again and asks for the lines once they have changed', async () => {
    await open();
    fireEvent.click(line('line 11'));
    write('Why?');
    answer = () => Promise.reject('this file has changed since you opened the diff');
    file = { content_id: 'later', hunks: [hunk(10, [' above', '-old one', '+newer one', ' below'])] };
    fireEvent.click(button('Save draft'));
    await screen.findByText('These lines have changed. Select them again in the diff.');
    expect(box().value).toBe('Why?');
    expect(button('Save draft')).toHaveProperty('disabled', true);
    expect(screen.getByText('new one')).toBeTruthy();

    answer = () => Promise.resolve(null);
    fireEvent.click(line('line 11'));
    expect(box().value).toBe('Why?');
    fireEvent.click(button('Save draft'));
    await waitFor(() => expect(calls('add_diff_comment')).toHaveLength(2));
    expect(calls('add_diff_comment')[1]).toMatchObject({ comment: { content_id: 'later', start_line: 11, body: 'Why?' } });
  });

  it('shows a comment below its lines only while they are the lines it quotes', async () => {
    stored = [
      comment({ id: 1, body: 'in place' }),
      comment({ id: 2, body: 'rewritten', quote: ['gone'], placement: 'outdated', location: 'line 11 (new version, changed since this comment)' }),
      comment({ id: 3, body: 'list is newer', quote: ['something else'] }),
      comment({ id: 4, body: 'far from the change', start_line: 90, end_line: 90 }),
      comment({ id: 5, body: 'done', state: 'resolved' }),
      comment({ id: 6, body: 'other file', path: 'src/b.ts' }),
    ];
    await open();
    await screen.findByText('in place');
    const above = screen.getByRole('region', { name: 'Comments on this file' });
    for (const body of ['rewritten', 'list is newer', 'far from the change']) expect(within(above).getByText(body)).toBeTruthy();
    expect(within(above).getByText('gone')).toBeTruthy();
    expect(within(above).queryByText('in place')).toBeNull();
    expect(screen.queryByText('other file')).toBeNull();
    expect(screen.queryByText('done')).toBeNull();
    fireEvent.click(button('Show resolved (1)'));
    expect(screen.getByText('done')).toBeTruthy();
    fireEvent.click(button('Reopen'));
    await waitFor(() => expect(calls('resolve_diff_comment')).toEqual([{ id: 5, resolved: false }]));
  });

  it.each(['unified', 'split'])('draws the rows down to a comment far into a long hunk (%s)', async (mode) => {
    localStorage.setItem('buildmesh.diff-view', mode);
    __resetDiffViewModeForTests();
    file = { ...file, hunks: [hunk(1, Array.from({ length: 600 }, (_, index) => `+row ${index + 1}`))] };
    stored = [comment({ start_line: 450, end_line: 450, quote: ['row 450'] })];
    await open();
    expect(await screen.findByText('Why?')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Comment on line 451' })).toBeNull();
  });

  it('edits and deletes drafts, and answers sent comments', async () => {
    stored = [comment(), comment({ id: 2, state: 'sent', body: 'Sent before', start_line: 12, end_line: 12, quote: ['new two'] })];
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const edit = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Edit the comment/ });
    expect(document.activeElement).toBe(edit);
    expect(edit.value).toBe('Why?');
    fireEvent.change(edit, { target: { value: 'Why two?' } });
    fireEvent.keyDown(edit, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(calls('edit_diff_comment')).toEqual([{ id: 1, body: 'Why two?' }]));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());

    answer = () => Promise.reject('this comment was not sent yet');
    fireEvent.click(button('Reply'));
    fireEvent.change(screen.getByRole('textbox', { name: /^Reply/ }), { target: { value: 'Still wrong' } });
    fireEvent.click(button('Save draft'));
    await waitFor(() => expect(toasts()).toEqual(['The reply was not saved: this comment was not sent yet']));
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Reply/ }).value).toBe('Still wrong');

    answer = () => Promise.resolve(null);
    fireEvent.click(button('Resolve'));
    await waitFor(() => expect(calls('resolve_diff_comment')).toEqual([{ id: 2, resolved: true }]));
    fireEvent.click(button('Delete'));
    expect(calls('delete_diff_comment')).toEqual([]);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete this comment?' })).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(calls('delete_diff_comment')).toEqual([{ id: 1 }]));
  });

  it('keeps an unsaved edit as a reply when its draft is sent meanwhile', async () => {
    stored = [comment()];
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: /^Edit the comment/ }), { target: { value: 'Why both?' } });
    answer = () => {
      stored = [comment({ state: 'sent' })];
      return Promise.resolve(SENT);
    };
    fireEvent.click(within(await openReview()).getByRole('button', { name: 'Send review' }));
    expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /^Reply/ })).value).toBe('Why both?');
    fireEvent.click(button('Save draft'));
    await waitFor(() => expect(calls('reply_to_diff_comment')).toEqual([{ id: 1, body: 'Why both?' }]));
  });

  it('puts an unsaved reply away while its comment is resolved', async () => {
    stored = [comment({ state: 'sent' })];
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    fireEvent.change(screen.getByRole('textbox', { name: /^Reply/ }), { target: { value: 'Still wrong' } });
    answer = () => {
      stored = [comment({ state: stored[0].state === 'sent' ? 'resolved' : 'sent' })];
      return Promise.resolve(null);
    };
    fireEvent.click(button('Resolve'));
    fireEvent.click(await screen.findByRole('button', { name: 'Show resolved (1)' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(button('Reopen'));
    expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /^Reply/ })).value).toBe('Still wrong');
  });

  it('can cancel a waiting review while the comments cannot be loaded', async () => {
    unread = 'the database is locked';
    useDiffCommentStore.setState({ waiting: { 7: { rootPath: ROOT, ids: [1] } } });
    seedAgentNodes([node({ status: 'running' })], 7);
    await open();
    fireEvent.click(within(await openReview()).getByRole('button', { name: 'Cancel sending' }));
    expect(useDiffCommentStore.getState().waiting).toEqual({});
  });

  it('says what became of a sent comment only after the turn', async () => {
    stored = [comment({ state: 'sent' })];
    seedAgentNodes([node({ status: 'running' })], 7);
    await open();
    expect(await screen.findByText('Sent')).toBeTruthy();
    act(() => seedAgentNodes([node()], 7));
    expect(screen.getByText('Sent · lines unchanged')).toBeTruthy();
  });

  it('sends the drafts of all files with the note, and leads to each of them', async () => {
    stored = [comment(), comment({ id: 2, path: 'src/b.ts', body: 'Other file' }), comment({ id: 3, state: 'sent', body: 'Earlier' })];
    await open();
    let dialog = await openReview();
    fireEvent.click(within(dialog).getByRole('button', { name: /src\/b\.ts/ }));
    expect(useUIStore.getState().activeDiffFile).toMatchObject({ filePath: 'src/b.ts', source: 'base' });

    dialog = await openReview();
    expect(within(dialog).getByText('2 draft comments')).toBeTruthy();
    expect(within(dialog).getByText('Earlier')).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Small things' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send review' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review of fix' })).toBeNull());
    expect(calls('send_diff_review')).toEqual([{ nodeId: 7, note: 'Small things', commentIds: [1, 2] }]);
    expect(toasts()).toEqual(['Sent the review to the agent.']);
    expect(useDiffCommentStore.getState().notes).toEqual({});
  });

  it.each<[string, () => Promise<unknown>, RegExp]>([
    ['was left in the input box', () => Promise.resolve({ ...SENT, activity: { user_input: true, submitted: false } }), /input box but was not submitted/],
    ['was not accepted', () => Promise.resolve({ ...SENT, disposition: 'closed' }), /did not accept the review/],
    ['was refused', () => Promise.reject('fix is in the middle of a turn, so nothing was sent.'), /nothing was sent/],
  ])('keeps the dialog and the note when the review %s', async (_what, outcome, reason) => {
    stored = [comment()];
    answer = outcome;
    await open();
    const dialog = await openReview();
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Note' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send review' }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(reason);
    expect(within(dialog).getByRole<HTMLTextAreaElement>('textbox').value).toBe('Note');
    expect(toasts()).toEqual([]);
  });

  it.each<[string, Partial<AgentNode>]>([
    ['works', { status: 'running' }],
    ['waits on a permission', waitingOn('permission_requested')],
    ['waits for an answer', waitingOn('question_requested')],
  ])('offers to send later while the agent %s, and does so once', async (_what, busy) => {
    stored = [comment()];
    seedAgentNodes([node(busy)], 7);
    const view = await open();
    const dialog = await openReview();
    expect(within(dialog).queryByRole('button', { name: 'Send review' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send when it is next ready' }));
    expect(within(dialog).getByText(/^1 comment will be sent/)).toBeTruthy();
    view.unmount();
    act(() => seedAgentNodes([node({ ...busy, name: 'renamed' })], 7));
    expect(calls('send_diff_review')).toEqual([]);
    answer = () => Promise.reject('the terminal is closed');
    act(() => seedAgentNodes([node()], 7));
    act(() => seedAgentNodes([node({ name: 'later' })], 7));
    await waitFor(() => expect(toasts()).toEqual(['The review for fix was not sent: the terminal is closed']));
    expect(calls('send_diff_review')).toEqual([{ nodeId: 7, note: '', commentIds: [1] }]);
  });

  it.each([
    ['it is cancelled', async () => {
      fireEvent.click(button('Cancel sending'));
      act(() => seedAgentNodes([node()], 7));
    }],
    ['the node is closed', async () => {
      act(() => seedAgentNodes([], null));
      act(() => seedAgentNodes([node()], 7));
    }],
  ])('sends nothing later once %s', async (_what, end) => {
    stored = [comment()];
    seedAgentNodes([node({ status: 'running' })], 7);
    await open();
    await openReview();
    fireEvent.click(button('Send when it is next ready'));
    await end();
    expect(useDiffCommentStore.getState().waiting).toEqual({});
    expect(calls('send_diff_review')).toEqual([]);
  });

  it.each<[string, number[], number[][]]>([
    ['every', [1, 2], []],
    ['one', [1], [[2]]],
  ])('forgets %s deleted draft of a review that waits', async (_what, deleted, sent) => {
    stored = [comment(), comment({ id: 2, body: 'Other', start_line: 12, end_line: 12, quote: ['new two'] })];
    seedAgentNodes([node({ status: 'running' })], 7);
    await open();
    fireEvent.click(within(await openReview()).getByRole('button', { name: 'Send when it is next ready' }));
    fireEvent.click(button('Close'));
    for (const id of deleted) {
      fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
      stored = stored.filter((candidate) => candidate.id !== id);
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete this comment?' })).getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(screen.queryAllByTestId('diff-comment')).toHaveLength(stored.length));
    }
    act(() => seedAgentNodes([node()], 7));
    await waitFor(() => expect(useDiffCommentStore.getState().waiting).toEqual({}));
    expect(calls('send_diff_review')).toEqual(sent.map((commentIds) => ({ nodeId: 7, note: '', commentIds })));
  });

  it('warns when the review went to an agent that had not reported its start', async () => {
    stored = [comment()];
    answer = () => Promise.resolve({ ...SENT, unverified: true });
    await open();
    fireEvent.click(within(await openReview()).getByRole('button', { name: 'Send review' }));
    await waitFor(() => expect(toasts()).toEqual([expect.stringMatching(/^Delivery is unverified/)]));
    expect(useToastStore.getState().toasts[0].severity).toBe('warning');
  });

  it('keeps a note that was written while the review went out', async () => {
    stored = [comment()];
    let finish: (outcome: InputOutcome) => void = () => {};
    answer = () => new Promise((resolve) => { finish = resolve; });
    await open();
    const dialog = await openReview();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send review' }));
    act(() => useDiffCommentStore.getState().setNote(7, 'For the next one'));
    await act(async () => finish(SENT));
    await waitFor(() => expect(toasts()).toEqual(['Sent the review to the agent.']));
    expect(useDiffCommentStore.getState().notes).toEqual({ 7: 'For the next one' });
  });

  it('says in Agent Changes that the comments could not be loaded', async () => {
    unread = 'the database is locked';
    render(<AgentChangedFilesList nodeId={7} rootPath={ROOT} selectedFile={null} onOpenFile={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toBe('The comments could not be loaded: the database is locked');
  });

  it('sends at once when a harness only says that it wants input', async () => {
    stored = [comment()];
    seedAgentNodes([node(waitingOn('input_required'))], 7);
    await open();
    const dialog = await openReview();
    expect(within(dialog).getByRole('button', { name: 'Send review' })).toBeTruthy();
  });

  it.each<[string, DiffContext, Partial<AgentNode>]>([
    ['uncommitted changes', { ...BASE, source: 'head' }, {}],
    ['a plain terminal', BASE, { provider: 'terminal' }],
    ['a harness that takes prompts only from a person', BASE, { provider: 'freebuff' }],
  ])('stays away from the diff of %s', async (_what, diff, over) => {
    seedAgentNodes([node(over)], 7);
    await open(diff);
    expect(screen.queryByRole('button', { name: /^Comment on/ })).toBeNull();
    expect(calls('list_diff_comments')).toEqual([]);
  });

  it('offers no comment on the removed lines of a file that was too large to show', async () => {
    const hunks = file.hunks;
    file = { ...file, large: true, content_id: undefined, hunks: [] };
    await open();
    file = { ...file, large: false, content_id: 'shown', hunks };
    fireEvent.click(button('Load full diff'));
    await screen.findAllByText(/^@@/);
    expect(line('line 11')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Comment on removed/ })).toBeNull();
  });

  it.each([[[PATH]], [[]]])('counts the drafts above the changed files (%j)', async (paths) => {
    changedPaths = paths;
    stored = [comment(), comment({ id: 2, path: 'src/gone.ts' })];
    const opened = vi.fn();
    render(<AgentChangedFilesList nodeId={7} rootPath={ROOT} selectedFile={null} onOpenFile={opened} />);
    expect(await screen.findByText('2 draft comments')).toBeTruthy();
    const dialog = await openReview();
    fireEvent.click(within(dialog).getByRole('button', { name: /src\/gone\.ts/ }));
    expect(opened).toHaveBeenCalledWith('src/gone.ts');
  });
});
