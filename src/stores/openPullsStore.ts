import { create } from 'zustand';
import { formatError } from '../lib/errorUtils';
import { MAX_MERGEABILITY_READS, isMergeabilityPending, mergeabilityDelay } from '../lib/pullRequests';
import { getOpenPullsByRepo } from '../lib/tauri/github';
import type { RepoOpenPulls } from '../types/generated/RepoOpenPulls';

interface OpenPullsState {
  repos: RepoOpenPulls[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  loadedAt: number;
  merged: ReadonlySet<string>;
  viewed: Readonly<Record<string, string>>;
  undecided: ReadonlySet<string>;
}

const initial: OpenPullsState = {
  repos: [], loaded: false, loading: false, error: null, loadedAt: 0, merged: new Set(), viewed: {}, undecided: new Set(),
};

export const useOpenPulls = create<OpenPullsState>(() => initial);

type Scope = 'all' | ReadonlySet<number>;

let running: Promise<void> | null = null;
let queued: Scope | null = null;
let generation = 0;
const reads = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

const keyOf = (repo: RepoOpenPulls) => repo.repo?.toLowerCase() ?? `mesh/${repo.mesh_ids[0]}`;

function merge(previous: RepoOpenPulls[], incoming: RepoOpenPulls[], scope: Scope): RepoOpenPulls[] {
  const answered = new Set(incoming.filter(entry => entry.error === null).map(keyOf));
  const next = new Map<string, RepoOpenPulls>();
  if (scope !== 'all') {
    for (const entry of previous) {
      const mesh_ids = entry.mesh_ids.filter(id => !scope.has(id));
      if (mesh_ids.length > 0) next.set(entry.repo === null ? keyOf({ ...entry, mesh_ids }) : keyOf(entry), { ...entry, mesh_ids });
    }
  }
  const failures = new Map<string, Set<string>>();
  for (const entry of incoming) {
    const last = entry.error === null ? undefined : previous.find(held => held.repo !== null
      && (entry.repo === null ? held.mesh_ids.includes(entry.mesh_ids[0]) : keyOf(held) === keyOf(entry)));
    const stillRead = last && (answered.has(keyOf(last)) || (entry.repo === null && next.get(keyOf(last))?.error === null));
    const shown = last && !stillRead ? { ...entry, repo: last.repo, items: last.items } : entry;
    const key = keyOf(shown);
    const mesh_ids = [...new Set([...(next.get(key)?.mesh_ids ?? []), ...shown.mesh_ids])].sort((a, b) => a - b);
    if (shown.error !== null) failures.set(key, (failures.get(key) ?? new Set()).add(shown.error));
    next.set(key, { ...shown, mesh_ids, error: shown.error && [...failures.get(key)!].join('; ') });
  }
  return [...next.values()];
}

function settleMergeability(repos: RepoOpenPulls[]): void {
  const undecided = new Set(useOpenPulls.getState().undecided);
  for (const repo of repos) {
    const key = keyOf(repo);
    clearTimeout(timers.get(key));
    timers.delete(key);
    const { merged } = useOpenPulls.getState();
    if (repo.error !== null) continue;
    if (!repo.items.some(pr => !merged.has(pr.url) && isMergeabilityPending(pr))) {
      reads.delete(key);
      undecided.delete(key);
      continue;
    }
    const attempt = reads.get(key) ?? 0;
    if (attempt >= MAX_MERGEABILITY_READS) {
      undecided.add(key);
      continue;
    }
    reads.set(key, attempt + 1);
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      void loadOpenPulls(repo.mesh_ids);
    }, mergeabilityDelay(attempt)));
  }
  useOpenPulls.setState({ undecided });
}

async function read(scope: Scope): Promise<void> {
  const started = generation;
  useOpenPulls.setState({ loading: true });
  try {
    const incoming = await getOpenPullsByRepo(scope === 'all' ? undefined : [...scope]);
    if (generation !== started) return;
    const repos = merge(useOpenPulls.getState().repos, incoming, scope);
    useOpenPulls.setState({ repos, ...(scope === 'all' ? { loaded: true, error: null, loadedAt: Date.now() } : {}) });
    const read = new Set(incoming.flatMap(repo => repo.mesh_ids));
    settleMergeability(repos.filter(repo => repo.mesh_ids.some(id => read.has(id))));
  } catch (error) {
    if (generation === started) useOpenPulls.setState({ error: formatError(error) });
  } finally {
    if (generation === started) useOpenPulls.setState({ loading: false });
  }
}

export function loadOpenPulls(meshIds?: readonly number[]): Promise<void> {
  const scope: Scope = meshIds ? new Set(meshIds) : 'all';
  if (running) {
    queued = scope === 'all' || queued === 'all' ? 'all' : new Set([...(queued ?? []), ...scope]);
    return running;
  }
  const started = generation;
  running = (async () => {
    let next: Scope | null = scope;
    while (next && generation === started) {
      queued = null;
      await read(next);
      next = queued;
    }
    if (generation === started) running = null;
  })();
  return running;
}

export function refreshOpenPulls(): Promise<void> {
  reads.clear();
  useOpenPulls.setState({ undecided: new Set() });
  return loadOpenPulls();
}

export function markPullMerged(url: string, meshIds: readonly number[]): void {
  useOpenPulls.setState(state => ({ merged: new Set(state.merged).add(url) }));
  if (useOpenPulls.getState().loaded) void loadOpenPulls(meshIds);
}

export function markPullViewed(url: string, head: string): void {
  useOpenPulls.setState(state => ({ viewed: { ...state.viewed, [url]: head } }));
}

export function isUndecided(repo: RepoOpenPulls, undecided: ReadonlySet<string>): boolean {
  return undecided.has(keyOf(repo));
}

export function resetOpenPullsForTests(): void {
  generation += 1;
  running = null;
  queued = null;
  reads.clear();
  timers.forEach(timer => clearTimeout(timer));
  timers.clear();
  useOpenPulls.setState(initial, true);
}
