import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import RelayDesk from '../../src/components/Relay/RelayDesk';
import { terminalRemainsCovered } from '../../src/components/Terminal/terminalFocus';
import { mergePullRequest } from '../../src/lib/pullRequestActions';
import { useMeshStore } from '../../src/stores/meshStore';
import { loadOpenPulls, resetOpenPullsForTests, useOpenPulls } from '../../src/stores/openPullsStore';
import { resetPresenceForTests } from '../../src/stores/relayPresenceStore';
import { refreshStream, resetRelayStoreForTests, setRelayMeshFilter, toggleRelayKind } from '../../src/stores/relayStore';
import { useUIStore } from '../../src/stores/uiStore';
import type { GitHubPullRequest } from '../../src/types/generated/GitHubPullRequest';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { RelayMessage } from '../../src/types/generated/RelayMessage';
import type { RepoOpenPulls } from '../../src/types/generated/RepoOpenPulls';
import { makeAgentNode } from './helpers/makeAgentNode';
import { seedAgentNodes } from './helpers/seedAgentNodes';

const backend = vi.hoisted(() => ({
  getOpenPullsByRepo: vi.fn(),
  mergePr: vi.fn(),
  createPrNode: vi.fn(),
  getPrFiles: vi.fn(),
  messages: [] as unknown[],
}));
vi.mock('../../src/lib/tauri/github', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/github')>()),
  getOpenPullsByRepo: backend.getOpenPullsByRepo,
  mergePr: backend.mergePr,
  createPrNode: backend.createPrNode,
  getPrFiles: backend.getPrFiles,
}));
vi.mock('../../src/lib/tauri/relay', () => ({
  relayStream: vi.fn(async () => ({ messages: backend.messages, latestSeq: backend.messages.length })),
  relayRollup: vi.fn(async () => ({ generatedAt: Date.now(), needsYou: [], stalled: [], working: [], finished: [], active: [], idle: [], relayUnread: 0 })),
  relayUnread: vi.fn(async () => ({ relay: 0, meshes: [] })),
  relayMarkRead: vi.fn(async () => undefined),
  relaySend: vi.fn(),
  openCompanionTaskInRelay: vi.fn(async () => undefined),
}));
vi.mock('../../src/lib/tauri/companion', () => ({
  getCompanionTask: vi.fn(async () => null),
  executeCompanionPrompt: vi.fn(),
  cancelCompanionTask: vi.fn(),
  respondCompanionConfirmation: vi.fn(),
}));
vi.mock('../../src/lib/tauri/eventListen', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/eventListen')>()),
  listen: vi.fn(async () => () => undefined),
}));

const mesh = (id: number, name: string): Mesh => ({
  id, name, path: `/repo/${name}`, layout: 'grid', position: id, created_at: '2026-01-01',
  build_command: null, run_command: null, model: null, effort: null, use_worktree: false, worktree_mode: null,
  default_provider: null, base_ref: 'main', scratchpad: '', sandbox: false, pre_spawn_pool_size: 0, color: null,
  root_build_command: null, root_run_command: null, circuit_run_capacity: 2, worktree_directory: null,
});
const pull = (repo: string, number: number, extra: Partial<GitHubPullRequest> = {}): GitHubPullRequest => ({
  number, title: `Change ${number}`, body: '', url: `https://github.com/octo/${repo}/pull/${number}`, state: 'open', draft: false,
  head_ref: `branch-${number}`, head_repo_owner: 'octo', head_repo_clone_url: `https://github.com/octo/${repo}.git`, head_sha: `head-${number}`,
  author: 'octocat', mergeable: true, mergeable_state: 'clean', checks_state: 'success', review_decision: null, ...extra,
});
const repo = (name: string, mesh_ids: number[], items: GitHubPullRequest[], error: string | null = null): RepoOpenPulls =>
  ({ repo: `octo/${name}`, mesh_ids, items, complete: error === null, error });

const failing = pull('api', 1, { mergeable_state: 'unstable', checks_state: 'failure' });
const ready = pull('web', 7);
const row = (key: string) => screen.getByTestId(`relay-pull-octo/${key}`);
const rowKeys = () => screen.getAllByTestId(/^relay-pull-octo/).map(element => element.dataset.testid!.replace('relay-pull-octo/', ''));

async function desk(repos: RepoOpenPulls[], { github = true } = {}) {
  backend.getOpenPullsByRepo.mockResolvedValue(repos);
  if (github) toggleRelayKind('github');
  const view = render(<RelayDesk />);
  await waitFor(() => expect(useOpenPulls.getState().loaded).toBe(true));
  return view;
}

beforeEach(() => {
  localStorage.clear();
  backend.messages = [];
  for (const mock of [backend.getOpenPullsByRepo, backend.mergePr, backend.createPrNode, backend.getPrFiles]) mock.mockReset();
  backend.mergePr.mockResolvedValue('Merged');
  backend.createPrNode.mockResolvedValue({});
  backend.getPrFiles.mockResolvedValue({ items: [], completeness: { returned: 0, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: 0 } });
  resetRelayStoreForTests();
  resetPresenceForTests();
  resetOpenPullsForTests();
  const meshes = [mesh(1, 'api'), mesh(2, 'web')];
  useMeshStore.setState({ meshes, meshesById: new Map(meshes.map(item => [item.id, item])), selectedMeshId: 1, getDefaultReviewerProvider: async () => 'codex' });
  seedAgentNodes([makeAgentNode({ id: 20, mesh_id: 2, name: 'fix-nav', use_worktree: true, worktree_name: 'branch-7' })]);
  useUIStore.setState({ shellMode: 'relay', activeDiffFile: null, diffShell: 'workspace', probeOpen: false });
});
afterEach(() => {
  resetOpenPullsForTests();
  vi.useRealTimers();
});

describe('Open pull requests in Relay', () => {
  it('counts them in one line, and lists every Mesh with the ready ones first under GitHub', async () => {
    await desk([repo('api', [1], [failing, pull('api', 2, { draft: true })]), repo('web', [2], [ready])], { github: false });
    const line = screen.getByRole('button', { name: /3 open pull requests/ });
    expect(line.textContent).toContain('1 ready to merge');
    expect(screen.queryByRole('list', { name: 'Open pull requests' })).toBeNull();

    act(() => toggleRelayKind('github'));
    expect(rowKeys()).toEqual(['web#7', 'api#1', 'api#2']);
    expect(row('web#7').textContent).toContain('Ready to merge');
    expect(row('api#1').textContent).toContain('Checks failed');
    expect(row('api#2').textContent).toContain('Draft');
    expect(within(row('web#7')).getByRole('button', { name: 'fix-nav' })).toBeTruthy();
    expect(backend.getOpenPullsByRepo).toHaveBeenCalledTimes(1);

    act(() => setRelayMeshFilter(1));
    expect(rowKeys()).toEqual(['api#1', 'api#2']);
  });

  it('draws nothing at rest without open pull requests, and says so under GitHub', async () => {
    await desk([repo('api', [1], [])], { github: false });
    expect(screen.queryByTestId('relay-pulls')).toBeNull();
    act(() => toggleRelayKind('github'));
    expect(screen.getByRole('button', { name: /No open pull requests/ })).toBeTruthy();
  });

  it('merges the listed commit after a confirm and drops the row', async () => {
    await desk([repo('web', [2], [ready])]);
    fireEvent.click(screen.getByRole('button', { name: 'Merge pull request #7 in octo/web' }));
    expect(backend.mergePr).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm squash merge of pull request #7 in octo/web' }));
    await waitFor(() => expect(screen.queryByTestId('relay-pull-octo/web#7')).toBeNull());
    expect(backend.mergePr).toHaveBeenCalledWith(ready.url, 'squash', 'head-7');
    await waitFor(() => expect(backend.getOpenPullsByRepo).toHaveBeenLastCalledWith([2]));
    expect(screen.queryByTestId('relay-pull-octo/web#7')).toBeNull();
  });

  it('merges the commit that was listed when the merge was started, not one that arrived since', async () => {
    await desk([repo('web', [2], [ready])]);
    fireEvent.click(screen.getByRole('button', { name: 'Merge pull request #7 in octo/web' }));
    backend.getOpenPullsByRepo.mockResolvedValue([repo('web', [2], [{ ...ready, head_sha: 'pushed-later' }])]);
    await act(() => loadOpenPulls());
    fireEvent.click(screen.getByRole('button', { name: /^Confirm squash merge/ }));
    await waitFor(() => expect(backend.mergePr).toHaveBeenCalledWith(ready.url, 'squash', 'head-7'));
  });

  it('keeps the row and shows why when GitHub refuses', async () => {
    backend.mergePr.mockRejectedValue('This pull request has new commits');
    await desk([repo('web', [2], [ready])]);
    fireEvent.click(screen.getByRole('button', { name: 'Merge pull request #7 in octo/web' }));
    fireEvent.click(screen.getByRole('button', { name: /^Confirm squash merge/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('This pull request has new commits');
    expect(row('web#7')).toBeTruthy();
  });

  it('shows the changes over Relay whichever Mesh is selected, and says when they have moved on', async () => {
    await desk([repo('web', [2], [ready])]);
    fireEvent.click(screen.getByRole('button', { name: 'View changes in pull request #7 in octo/web' }));
    const overlay = await screen.findByRole('dialog', { name: 'Files changed in this pull request' });
    expect(backend.getPrFiles).toHaveBeenCalledWith(2, 7);
    expect(useUIStore.getState()).toMatchObject({ shellMode: 'relay', probeOpen: false });
    fireEvent.click(within(overlay).getByRole('button', { name: 'Back to Relay' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    backend.getOpenPullsByRepo.mockResolvedValue([repo('web', [2], [{ ...ready, head_sha: 'pushed-later' }])]);
    await act(() => loadOpenPulls());
    expect(row('web#7').textContent).toContain('changed since you viewed it');
  });

  it('does not count a diff left open in Relay as covering a Workspace terminal', async () => {
    await desk([repo('api', [1], [failing])]);
    fireEvent.click(screen.getByRole('button', { name: 'View changes in pull request #1 in octo/api' }));
    await screen.findByRole('dialog');
    act(() => useUIStore.getState().setShellMode('workspace'));
    expect(useUIStore.getState().activeDiffFile).not.toBeNull();
    expect(terminalRemainsCovered()).toBe(false);
    act(() => useUIStore.getState().openDiff({ view: 'pr-list', nodeId: null, meshId: 1, source: 'pr', prNumber: 1 }));
    expect(terminalRemainsCovered()).toBe(true);
  });

  it('leaves a diff opened in Workspace out of Relay', async () => {
    useUIStore.setState({ shellMode: 'workspace' });
    useUIStore.getState().openDiff({ view: 'pr-list', nodeId: null, meshId: 1, source: 'pr', prNumber: 1 });
    useUIStore.getState().setShellMode('relay');
    await desk([]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('starts a reviewer in the pull request\'s own Mesh', async () => {
    await desk([repo('web', [2], [ready])]);
    fireEvent.click(screen.getByRole('button', { name: 'Review pull request #7 in octo/web with an agent' }));
    await waitFor(() => expect(backend.createPrNode).toHaveBeenCalled());
    expect(backend.createPrNode.mock.calls[0].slice(0, 6)).toEqual([2, 7, 'Change 7', 'branch-7', 'head-7', 'codex']);
  });

  it('keeps the last rows of a repository that fails, without a merge, and names it', async () => {
    await desk([repo('api', [1], [failing]), repo('web', [2], [ready])]);
    backend.getOpenPullsByRepo.mockResolvedValue([repo('api', [1], [failing]), repo('web', [2], [], 'GitHub said no')]);
    await act(() => loadOpenPulls());
    expect(screen.getByRole('button', { name: /2 open pull requests/ }).textContent).toContain('1 repository could not be read');
    expect(screen.getByText('octo/web could not be read: GitHub said no')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Merge pull request #7 in octo/web' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Merge pull request #1 in octo/api' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('reads one Mesh again when Relay reports a pull request there', async () => {
    await desk([repo('web', [2], [ready])]);
    backend.messages = [{ seq: 5, category: 'pr_opened', meshId: 2, message: { id: 'github/2/pr_opened/8', at: Date.now(), author: 'octocat', kind: 'system', text: 'New', event: 'pr',
      pr: { number: 8, url: 'https://github.com/octo/web/pull/8', title: 'New', state: 'open' } } } satisfies RelayMessage];
    await act(() => refreshStream());
    await waitFor(() => expect(backend.getOpenPullsByRepo).toHaveBeenLastCalledWith([2]));
  });

  it('keeps every Mesh of a shared repository when only one is read again', async () => {
    await desk([repo('web', [1, 2], [ready])]);
    backend.getOpenPullsByRepo.mockResolvedValue([repo('web', [2], [ready, pull('web', 8)])]);
    await act(() => loadOpenPulls([2]));
    act(() => setRelayMeshFilter(1));
    expect(rowKeys()).toEqual(['web#8', 'web#7']);

    backend.getOpenPullsByRepo.mockResolvedValue([{ ...repo('web', [2], [], 'folder is gone'), repo: null }]);
    await act(() => loadOpenPulls([2]));
    expect((screen.getByRole('button', { name: 'Merge pull request #7 in octo/web' }) as HTMLButtonElement).disabled).toBe(false);
    act(() => setRelayMeshFilter(2));
    expect(screen.getByText('web could not be read: folder is gone')).toBeTruthy();
  });

  it.each([
    ['both folders are gone', [{ ...repo('web', [1], [], 'gone'), repo: null }, { ...repo('web', [2], [], 'gone'), repo: null }]],
    ['one folder is gone and GitHub refuses the other', [repo('web', [1], [], 'refused'), { ...repo('web', [2], [], 'gone'), repo: null }]],
  ])('lists a shared repository once when %s', async (_case, failures) => {
    await desk([repo('web', [1, 2], [ready])]);
    backend.getOpenPullsByRepo.mockResolvedValue(failures);
    await act(() => loadOpenPulls());
    expect(rowKeys()).toEqual(['web#7']);
    expect(screen.getByRole('button', { name: /1 open pull request/ }).textContent).toContain('1 repository could not be read');
    const reasons = [...new Set(failures.map(failure => failure.error))].join('; ');
    expect(screen.getByText(`octo/web could not be read: ${reasons}`)).toBeTruthy();
  });

  it('names the Mesh the agent is in when Meshes share the repository', async () => {
    await desk([repo('web', [1, 2], [ready])]);
    expect(within(row('web#7')).getByRole('button', { name: 'fix-nav' })).toBeTruthy();
    expect(within(row('web#7')).getByTitle('Open the Channel for web')).toBeTruthy();
    expect(within(row('web#7')).queryByTitle('Open the Channel for api')).toBeNull();
  });

  it('drops a pull request merged from another surface', async () => {
    await desk([repo('web', [2], [ready])]);
    await act(() => mergePullRequest(ready, [2], 'squash', ready.head_sha));
    expect(screen.queryByTestId('relay-pull-octo/web#7')).toBeNull();
  });

  it('does not wait for a read when there are no Meshes', () => {
    useMeshStore.setState({ meshes: [], meshesById: new Map() });
    toggleRelayKind('github');
    render(<RelayDesk />);
    expect(screen.getByRole('button', { name: /No open pull requests/ })).toBeTruthy();
  });

  it('asks three more times while GitHub works out mergeability, then stops', async () => {
    vi.useFakeTimers();
    backend.getOpenPullsByRepo.mockResolvedValue([repo('web', [2], [{ ...ready, mergeable: null, mergeable_state: 'unknown' }])]);
    toggleRelayKind('github');
    render(<RelayDesk />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(row('web#7').textContent).toContain('Checking…');
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(backend.getOpenPullsByRepo).toHaveBeenCalledTimes(4);
    expect(row('web#7').textContent).toContain('Mergeability unknown');
  });
});
