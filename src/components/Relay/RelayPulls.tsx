import { useEffect, useMemo, useRef, useState } from 'react';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useFeedRowSpawn } from '../../hooks/useFeedRowSpawn';
import { useMergeRows, type MergeRows } from '../../hooks/useMergeRows';
import { useProviderList } from '../../hooks/useProviderList';
import { isDocumentHidden, onDocumentVisible } from '../../lib/documentVisibility';
import { dropdownId } from '../../lib/dropdownId';
import { nodesOnPullRequest, spawnOnPullRequest } from '../../lib/pullRequestActions';
import { deriveMergeStatus, isReadyToMerge, pullRequestState } from '../../lib/pullRequests';
import { useAllAgentNodes } from '../../stores/agentNodeStore';
import { useMeshStore } from '../../stores/meshStore';
import { isUndecided, loadOpenPulls, markPullViewed, refreshOpenPulls, useOpenPulls } from '../../stores/openPullsStore';
import { useRelayStore } from '../../stores/relayStore';
import { useUIStore } from '../../stores/uiStore';
import type { GitHubPullRequest } from '../../types/generated/GitHubPullRequest';
import { PullRequestMergeControl } from '../Probe/PullRequestMergeControl';
import { SafeLink } from '../shared/SafeLink';
import { SpawnButtonCluster } from '../Sidebar/SpawnButtonCluster';
import { RelaySource } from './RelaySource';
import { useMeshFilter } from './RelayStreamPane';

const REFRESH_MS = 5 * 60_000;
const button = 'min-h-6 min-w-6 rounded-md border border-border-default px-2 text-meta text-text-primary hover:bg-bg-card-hover disabled:opacity-50';
const PULL_EVENTS = new Set(['pr_opened', 'pr_closed', 'pr_merged']);

interface PullRow {
  pr: GitHubPullRequest;
  repo: string;
  meshIds: number[];
  meshId: number;
  confirmed: boolean;
  undecided: boolean;
}

function useOpenPullsSync(): void {
  const meshKey = useMeshStore(state => state.meshes.map(mesh => mesh.id).sort((a, b) => a - b).join());
  const messages = useRelayStore(state => state.messages);
  const streamLoaded = useRelayStore(state => state.loaded);
  const seen = useRef<number | null>(null);

  useEffect(() => {
    if (meshKey !== '') void loadOpenPulls();
  }, [meshKey]);
  useEffect(() => {
    const refresh = () => {
      if (!isDocumentHidden() && Date.now() - useOpenPulls.getState().loadedAt >= REFRESH_MS) void loadOpenPulls();
    };
    const timer = setInterval(refresh, 60_000);
    const stop = onDocumentVisible(refresh);
    return () => { clearInterval(timer); stop(); };
  }, []);
  useEffect(() => {
    if (!streamLoaded) return;
    const last = seen.current;
    seen.current = messages.reduce((latest, message) => Math.max(latest, message.seq), last ?? 0);
    if (last === null) return;
    const changed = new Set(messages.flatMap(message => message.seq > last && message.meshId !== undefined && PULL_EVENTS.has(message.category) ? [message.meshId] : []));
    if (changed.size > 0) void loadOpenPulls([...changed]);
  }, [messages, streamLoaded]);
}

function Row({ row, merges, spawn }: { row: PullRow; merges: MergeRows; spawn: ReturnType<typeof useFeedRowSpawn<string>> }) {
  const { pr, meshId, meshIds } = row;
  const nodes = useAllAgentNodes();
  const onBranch = nodesOnPullRequest(pr, meshIds, nodes);
  const node = onBranch.find(item => item.mesh_id === meshId) ?? onBranch[0];
  const providers = useProviderList();
  const getDefaultReviewerProvider = useMeshStore(state => state.getDefaultReviewerProvider);
  const viewed = useOpenPulls(state => state.viewed[pr.url]);
  const ready = isReadyToMerge(pr);
  const changed = viewed !== undefined && viewed !== pr.head_sha;
  const name = `pull request #${pr.number} in ${row.repo}`;
  const error = merges.errorFor(pr) ?? spawn.errorFor(pr.url);
  const view = () => {
    markPullViewed(pr.url, pr.head_sha);
    useUIStore.getState().openDiff({ view: 'pr-list', nodeId: null, meshId, source: 'pr', prNumber: pr.number });
  };
  const merge = async () => {
    if (!await merges.merge(pr, meshIds)) void loadOpenPulls(meshIds);
  };
  return <li data-testid={`relay-pull-${row.repo}#${pr.number}`} data-ready={ready || undefined}
    className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border-subtle py-1">
    <span className="min-w-0 max-w-full @4xl/relay:w-56 @4xl/relay:shrink-0"><RelaySource meshId={node?.mesh_id ?? meshId} nodeId={node?.id} name={node?.name} /></span>
    <SafeLink url={pr.url} external title={`Open ${name} on GitHub: ${pr.title}`}
      className="min-w-[12rem] flex-1 truncate text-label text-text-primary underline decoration-border-strong underline-offset-2 hover:decoration-text-secondary">
      #{pr.number} {pr.title}
    </SafeLink>
    <span className={`shrink-0 text-meta ${ready ? 'font-medium text-text-primary' : 'text-text-secondary'}`}>
      {pullRequestState(pr, row.undecided)}{changed && ' · changed since you viewed it'}
    </span>
    <div className="ml-auto flex min-h-6 shrink-0 items-center gap-1.5">
      <button type="button" className={button} aria-label={`View changes in ${name}`} onClick={view}>View</button>
      <SpawnButtonCluster compact providers={providers} dropdownKey={dropdownId('relay-pr', pr.url)}
        primaryAriaLabel={`Review ${name} with an agent`}
        getDefaultProvider={() => getDefaultReviewerProvider(meshId)}
        isOpen={spawn.isOpen(pr.url)} onToggleDropdown={() => spawn.toggleDropdown(pr.url)}
        onSpawnDefault={() => void spawn.run(pr.url, async () => spawnOnPullRequest(meshId, pr, await getDefaultReviewerProvider(meshId)))}
        onSelectProvider={(provider, _altKey, configurationId, loginId) => void spawn.run(pr.url, () => spawnOnPullRequest(meshId, pr, provider, configurationId, loginId))}
        disabled={spawn.busy} isSpawning={spawn.isSpawning(pr.url)} />
      {deriveMergeStatus(pr, row.undecided).kind === 'mergeable' &&
        <PullRequestMergeControl pr={pr} rows={merges} disabled={!row.confirmed} name={name} onMerge={() => void merge()} />}
    </div>
    {error && <p role="alert" className="basis-full break-words text-meta text-status-error-strong">{error}</p>}
  </li>;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function RelayPulls() {
  useOpenPullsSync();
  const { repos, loaded: read, loading, error, merged, undecided } = useOpenPulls();
  const meshFilter = useMeshFilter();
  const meshesById = useMeshStore(state => state.meshesById);
  const loaded = read || meshesById.size === 0;
  const onGitHub = useRelayStore(state => state.kinds.includes('github'));
  const [choice, setChoice] = useState<{ onGitHub: boolean; open: boolean } | null>(null);
  const merges = useMergeRows();
  const spawn = useFeedRowSpawn<string>({ logLabel: 'Failed to spawn PR agent:' });
  useClickOutside<string>(spawn.openDropdownKey === null ? null : dropdownId('relay-pr', spawn.openDropdownKey), spawn.closeDropdown);

  const { rows, failures, partial } = useMemo(() => {
    const shown = repos.flatMap(entry => {
      const meshIds = entry.mesh_ids.filter(id => meshesById.has(id));
      return meshIds.length === 0 || (meshFilter !== null && !meshIds.includes(meshFilter)) ? [] : [{ entry, meshIds }];
    });
    const nameOf = (meshId: number) => meshesById.get(meshId)?.name ?? '';
    return {
      rows: shown.flatMap(({ entry, meshIds }) => entry.items.filter(pr => !merged.has(pr.url)).map((pr): PullRow => ({
        pr, meshIds, repo: entry.repo ?? '', meshId: meshFilter ?? meshIds[0], confirmed: entry.error === null, undecided: isUndecided(entry, undecided),
      }))).sort((a, b) => Number(isReadyToMerge(b.pr)) - Number(isReadyToMerge(a.pr)) || Number(a.pr.draft) - Number(b.pr.draft)
        || nameOf(a.meshId).localeCompare(nameOf(b.meshId)) || b.pr.number - a.pr.number),
      failures: shown.flatMap(({ entry, meshIds }) => entry.error === null ? [] : [{ meshId: meshIds[0], name: entry.repo ?? nameOf(meshIds[0]), error: entry.error }]),
      partial: shown.flatMap(({ entry }) => entry.error === null && !entry.complete && entry.repo ? [entry.repo] : []),
    };
  }, [repos, merged, undecided, meshFilter, meshesById]);

  const open = choice?.onGitHub === onGitHub ? choice.open : onGitHub;
  const ready = rows.filter(row => isReadyToMerge(row.pr)).length;
  if (rows.length === 0 && !onGitHub) return null;
  const notes = [
    ready > 0 && `${ready} ready to merge`,
    failures.length > 0 && `${plural(failures.length, 'repository', 'repositories')} could not be read`,
  ].filter(Boolean);

  return <section aria-label="Open pull requests" data-testid="relay-pulls" data-pulls-open={open || undefined} className="px-3 py-1">
    <div className="flex flex-wrap items-center gap-x-2">
      {loaded
        ? <button type="button" aria-expanded={open} onClick={() => setChoice({ onGitHub, open: !open })}
          className="flex min-h-6 items-center gap-1 rounded-md pr-1 text-meta font-medium text-text-primary hover:bg-bg-card-hover">
          <span aria-hidden className="w-3 text-center">{open ? '▾' : '▸'}</span>
          {rows.length === 0 ? 'No open pull requests' : plural(rows.length, 'open pull request', 'open pull requests')}
          {notes.length > 0 && <span className="font-normal text-text-secondary">· {notes.join(' · ')}</span>}
        </button>
        : !error && <p role="status" className="min-h-6 text-meta text-text-secondary">Loading open pull requests…</p>}
      {open && loaded && <button type="button" className={`${button} ml-auto`} disabled={loading} onClick={() => void refreshOpenPulls()}>{loading ? 'Refreshing…' : 'Refresh'}</button>}
    </div>
    {open && error && <p role="alert" className="flex flex-wrap items-center gap-2 py-1 text-meta text-status-error-strong">
      <span>{loaded ? 'Showing the last known pull requests: ' : 'Open pull requests could not be read: '}{error}</span>
      <button type="button" className={button} disabled={loading} onClick={() => void refreshOpenPulls()}>Retry</button>
    </p>}
    {open && failures.map(failure => <p key={failure.meshId} className="break-words py-0.5 text-meta text-text-secondary">{failure.name} could not be read: {failure.error}</p>)}
    {open && partial.length > 0 && <p className="py-0.5 text-meta text-text-secondary">Only some pull requests are listed for {partial.join(', ')}</p>}
    {open && rows.length > 0 && <ul aria-label="Open pull requests">
      {rows.map(row => <Row key={row.pr.url} row={{ ...row, confirmed: row.confirmed && !error }} merges={merges} spawn={spawn} />)}
    </ul>}
  </section>;
}
