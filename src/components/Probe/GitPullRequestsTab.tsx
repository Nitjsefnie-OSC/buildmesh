import { PROBE_TAB_DEFINITIONS } from '../../lib/probeContext';
import { useProbeResource, type ProbeLoadContext } from '../../lib/probeResource';

import { formatError } from '../../lib/errorUtils';
import { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import {
  getRepoPulls,
  type GitHubPullRequest,
} from '../../lib/tauri';
import { useMeshStore } from '../../stores/meshStore';
import { useProbeContext } from '../../hooks/useProbeContext';
import { useMergeRows } from '../../hooks/useMergeRows';
import { MAX_MERGEABILITY_READS, checksCaution, deriveMergeStatus, isMergeabilityPending, mergeabilityDelay } from '../../lib/pullRequests';
import { spawnOnPullRequest } from '../../lib/pullRequestActions';
import { useToggleSet } from '../../hooks/useToggleSet';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useProviderList } from '../../hooks/useProviderList';
import { useFeedRowSpawn } from '../../hooks/useFeedRowSpawn';
import { useMeshGitHubUrl } from '../../hooks/useMeshGitHubUrl';
import { NO_GITHUB_REMOTE_LABEL, NO_GITHUB_REMOTE_PULLS_HINT, hasNoGitHubRemote } from '../../lib/githubRemote';
import { useUIStore } from '../../stores/uiStore';
import { dropdownId } from '../../lib/dropdownId';
import { PullRequestMergeControl } from './PullRequestMergeControl';
import { SpawnButtonCluster } from '../Sidebar/SpawnButtonCluster';
import { ProbeRow } from './ProbeRow';
import { ContributorPill } from './ContributorPill';
import { ProbeRefreshError } from './ProbeRefreshError';
import { ProbeTabBody } from './ProbeTabBody';
import { FeedCompletenessNote } from './FeedCompletenessNote';
import type { GitHubPageCompleteness } from '../../types/generated/GitHubPageCompleteness';
import { ProbeToolbar } from './ProbeToolbar';
import { ProbeFilterSegments } from './ProbeChoiceStrip';
import { SafeLink } from '../shared/SafeLink';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  RefreshControl,
} from '../shared/Spinner';

type StateFilter = 'open' | 'closed';

// Client-side page budget for "Load more". Mirrors the backend's
// `pagination::DEFAULT_MAX_PAGES`: 10 pages × 100 PRs = the same 1,000-row
// ceiling a single full read used to enforce, so lazy paging is bounded too.
const MAX_PR_PAGES = 10;

function FileTextIcon({ className }: { className?: string }) {
  // Lucide's file-text: a file outline with three content lines. Reads
  // as "view file" / "read content" — appropriate for the "open this
  // PR's diff in the center overlay" action.
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="8" y1="13" x2="16" y2="13" />
      <line x1="8" y1="17" x2="13" y2="17" />
      <line x1="8" y1="9" x2="10" y2="9" />
    </svg>
  );
}

export async function loadPulls({ meshId, filter }: ProbeLoadContext) {
  return meshId === null ? null : getRepoPulls(meshId, filter ?? 'open');
}

export function GitPullRequestsTab() {
  const { activeMeshId, activeMeshPath } = useProbeContext();
  const openDiff = useUIStore((s) => s.openDiff);
  const getDefaultReviewerProvider = useMeshStore((s) => s.getDefaultReviewerProvider);

  const [stateFilter, setStateFilter] = useState<StateFilter>('open');
  const resource = useProbeResource(PROBE_TAB_DEFINITIONS.pulls.load, { meshId: activeMeshId, filter: stateFilter }, `${activeMeshId}:${stateFilter}`, { remember: true });
  const { loading, error, stale } = resource.state;
  const rowsConfirmed = !stale && error === null;
  // The first page is the resource's own read; every further page is appended
  // here by "Load more". `morePages` keeps its own cursor because once a page
  // has been appended, the next cursor comes from that page, not the first.
  const [mergedUrls, setMergedUrls] = useState<ReadonlySet<string>>(new Set());
  const listed = useCallback(
    (pr: GitHubPullRequest) => stateFilter !== 'open' || !mergedUrls.has(pr.url),
    [stateFilter, mergedUrls],
  );
  const basePrs = useMemo(() => (resource.state.data?.items ?? []).filter(listed), [resource.state.data, listed]);
  const [morePages, setMorePages] = useState<{
    items: GitHubPullRequest[];
    cursor: string | null;
    pages: number;
    /** The page's own completeness — the combined read reports this one. */
    completeness: GitHubPageCompleteness | null;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  // Identifies the list a "Load more" request belongs to. Any reset of the
  // list (mesh/filter change, manual refresh, merge) bumps it, so an in-flight
  // page that lands afterwards is dropped instead of appending rows and a
  // cursor onto a page 1 it was never read against. A ref, not the
  // `mesh:filter` string: `closed -> open -> closed` returns to the same
  // string while the list underneath has been reloaded.
  const pageGeneration = useRef(0);
  // Deduplicate by PR number: a PR created between two page reads can shift
  // the window, and the same number must not render twice.
  const prs = useMemo(() => {
    if (morePages === null) return basePrs;
    const seen = new Set(basePrs.map((pr) => pr.number));
    const appended = morePages.items.filter((pr) => {
      if (seen.has(pr.number) || !listed(pr)) return false;
      seen.add(pr.number);
      return true;
    });
    return [...basePrs, ...appended];
  }, [basePrs, morePages, listed]);
  const firstPageCompleteness = resource.state.data?.completeness ?? null;
  const nextCursor = morePages === null
    ? (resource.state.data?.next_cursor ?? null)
    : morePages.cursor;
  const pagesLoaded = morePages === null ? 1 : morePages.pages + 1;
  const canLoadMore = nextCursor !== null && pagesLoaded < MAX_PR_PAGES;
  // While more pages are available, the "Load more" button is the affordance
  // and the truncation note would only repeat it. Once paging stops (end of
  // list, or the page budget) the note describes what the list actually holds.
  // The last page read owns the completeness: it may report `complete: false`
  // with no cursor at all when GitHub says "more pages" but hands back no
  // `endCursor`, and inferring completeness from `nextCursor === null` would
  // present that truncated list as the whole history.
  const lastPageCompleteness = morePages === null ? firstPageCompleteness : morePages.completeness;
  const completeness = useMemo(() => {
    if (!lastPageCompleteness) return null;
    return { ...lastPageCompleteness, returned: prs.length, pages_fetched: pagesLoaded };
  }, [lastPageCompleteness, prs.length, pagesLoaded]);
  const mergeRows = useMergeRows();
  const resetMergeRows = mergeRows.reset;
  const spawn = useFeedRowSpawn<number>({ logLabel: 'Failed to spawn PR agent:' });
  const providerList = useProviderList();
  // Client-side search over the loaded list — mirrors GitIssuesTab and
  // ArchivedNodesTab. Matches title, body, and head_ref so a branch name
  // finds its PR. No debounce needed; the list is in memory.
  const [search, setSearch] = useState('');
  // Per-row expand state (issue #461) — Set keyed by PR number so two
  // long PRs can stay expanded side-by-side. Reset on every load
  // below (mesh + open/closed filter both change the visible set of
  // PR numbers, so the prior Set would either no-op or re-open a
  // different row). `useToggleSet` (issue #463) bundles the Set state
  // + toggle closure + clear reset into one hook.
  const expanded = useToggleSet<number>();
  // The bounded mergeability budget is a domain policy, independent of read freshness.
  const pollAttempts = useRef(0);
  const [pollExhausted, setPollExhausted] = useState(false);
  const [pollRound, setPollRound] = useState(0);
  // "View on GitHub" header button — resolves the active mesh's
  // `origin` to a `https://github.com/{owner}/{repo}/pulls` URL.
  // Mirror of GitIssuesTab's hook call; both tabs share the same
  // per-mesh cache so the IPC is deduped when the user toggles
  // between the two probes on the same mesh.
  const { url: githubUrl } = useMeshGitHubUrl(activeMeshId, activeMeshPath);

  // Client-side filter over the loaded list. Matches title, body, and
  // head_ref so a user who knows the branch name can jump straight to
  // its PR. Case-insensitive; no debounce — the list is already in memory.
  const filteredPrs = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (q === '') return prs;
    return prs.filter(
      (pr) =>
        pr.title.toLowerCase().includes(q) ||
        pr.body.toLowerCase().includes(q) ||
        pr.head_ref.toLowerCase().includes(q),
    );
  }, [prs, search]);

  const reload = resource.reload;
  const clearExpanded = expanded.clear;
  const data = resource.state.data;
  const clearRows = useCallback(() => {
    // A new list: any page still in flight belongs to the old one.
    pageGeneration.current += 1;
    resetMergeRows();
    setMorePages(null);
    setMoreError(null);
    setLoadingMore(false);
    clearExpanded();
  }, [clearExpanded, resetMergeRows]);
  const retryListLoad = useCallback(() => {
    pollAttempts.current = 0;
    setPollExhausted(false);
    clearRows();
    void reload({ manual: true });
  }, [clearRows, reload]);
  const retryUnknownRow = useCallback(() => {
    pollAttempts.current = 0;
    setPollExhausted(false);
    void reload();
  }, [reload]);

  // Read the next (older) page and append it. Guarded by the list generation
  // so a page that lands after a refresh, merge or filter round-trip is
  // dropped, and by `loadingMore` so two clicks cannot issue the same cursor
  // twice. `loadingMore` is only cleared by a response from the same
  // generation; a reset (which clears it) must not be undone by a stale one.
  const loadMore = useCallback(async () => {
    if (activeMeshId === null || nextCursor === null || loadingMore) return;
    const cursor = nextCursor;
    const generation = pageGeneration.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const feed = await getRepoPulls(activeMeshId, stateFilter, cursor);
      if (pageGeneration.current !== generation) return;
      setMorePages((prev) => ({
        items: [...(prev?.items ?? []), ...feed.items],
        cursor: feed.next_cursor ?? null,
        pages: (prev?.pages ?? 0) + 1,
        completeness: feed.completeness ?? null,
      }));
    } catch (e) {
      if (pageGeneration.current !== generation) return;
      setMoreError(formatError(e));
    } finally {
      if (pageGeneration.current === generation) setLoadingMore(false);
    }
  }, [activeMeshId, stateFilter, nextCursor, loadingMore]);
  useEffect(() => {
    pollAttempts.current = 0;
    setPollExhausted(false);
    clearRows();
  }, [activeMeshId, stateFilter, clearRows]);
  useEffect(() => {
    if (loading || error || data === null) return;
    const stillUnknown = stateFilter === 'open' && prs.some(isMergeabilityPending);
    if (!stillUnknown) {
      pollAttempts.current = 0;
      setPollExhausted(false);
      return;
    }
    if (pollAttempts.current >= MAX_MERGEABILITY_READS) {
      setPollExhausted(true);
      return;
    }
    const timer = setTimeout(() => {
      void reload().then((ok) => {
        if (ok) pollAttempts.current += 1;
        setPollRound((round) => round + 1);
      });
    }, mergeabilityDelay(pollAttempts.current));
    return () => clearTimeout(timer);
  }, [loading, error, data, stateFilter, reload, prs, pollRound]);

  // Close the provider dropdown when clicking outside it. The menu tags
  // itself with the SURFACE-PREFIXED key (`dropdownId('pr', n)` → e.g.
  // "pr-201") — the hook MUST receive that same string, not the bare
  // number, or its `[data-dropdown-for="…"]` selector matches nothing
  // and every mousedown counts as "outside" (the spawn picker only
  // survived this mismatch because its stopPropagation wrapper swallows
  // internal mousedowns before they reach `document`; see the method
  // picker below for the un-wrapped case). Matches the issue-tab
  // pattern (memory: feedback-probe-tab-test-and-jsdoc-gotchas —
  // mousedown vs click race). Issue #492 — shared `useClickOutside`
  // hook; the scoped selector lives in the hook so a future caller
  // cannot reintroduce the loose-selector drift #492 fixed in Sidebar.
  useClickOutside<string>(
    spawn.openDropdownKey !== null ? dropdownId('pr', spawn.openDropdownKey) : null,
    spawn.closeDropdown,
  );
  // One backend-owned acceptance call. The node-created event makes the row
  // visible immediately; completion/failure events arrive when the intent
  // spawner has registered (or rejected) the PTY.
  const handleSpawn = async (pr: GitHubPullRequest, providerId: string, configurationId?: string, loginId?: string) => {
    if (activeMeshId === null) return;
    await spawn.run(pr.number, async () => {
      await spawnOnPullRequest(activeMeshId, pr, providerId, configurationId, loginId);
    });
  };

  const handleDefaultSpawn = async (pr: GitHubPullRequest) => {
    if (activeMeshId === null) return;
    await spawn.run(pr.number, async () => {
      await spawnOnPullRequest(activeMeshId, pr, await getDefaultReviewerProvider(activeMeshId));
    });
  };

  const handleMerge = async (pr: GitHubPullRequest) => {
    if (activeMeshId === null) return;
    if (!await mergeRows.merge(pr, [activeMeshId])) {
      void reload();
      return;
    }
    setMergedUrls(previous => new Set(previous).add(pr.url));
    resource.mutate(feed => feed && { ...feed, items: feed.items.filter(item => item.url !== pr.url) });
    clearRows();
    void reload();
  };

  // Read-only "View changes" (issue #421). Always available — the diff is
  const handleViewChanges = (pr: GitHubPullRequest) => {
    if (activeMeshId === null) return;
    openDiff({
      view: 'pr-list',
      nodeId: null,
      meshId: activeMeshId,
      source: 'pr',
      prNumber: pr.number,
    });
  };

  return (
    <div className="flex flex-col h-full">
      {/* Toolbar mirrors GitIssuesTab. Manual Refresh on the left,
          "View on GitHub" link + Open/Closed toggle on the right. */}
      <ProbeToolbar
        trailing={
          <>
            {githubUrl && (
              <SafeLink
                url={`${githubUrl}/pulls`}
                external
                ariaLabel="Open this repo's pull requests list on GitHub"
                title="Open this repo's pull requests list on GitHub"
                className="text-micro font-medium text-text-secondary hover:text-text-primary transition-colors"
              >
                View on GitHub
              </SafeLink>
            )}
            <ProbeFilterSegments label="Pull request state"
              items={[{ id: 'open', label: 'Open' }, { id: 'closed', label: 'Closed' }]}
              value={stateFilter} onChange={setStateFilter} />
          </>
        }
      >
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter PRs…"
          aria-label="Filter pull requests"
          className="flex-1 min-w-0 bg-bg-input border border-border-default rounded-md px-2 py-1 text-micro text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent-cyan transition-colors"
        />
        <RefreshControl
          onRefresh={retryListLoad}
          isRefreshing={loading && prs.length > 0}
          ariaLabel="Refresh pull requests"
        />
      </ProbeToolbar>

      {error && prs.length > 0 && !loading && <ProbeRefreshError error={error} />}
      <ProbeTabBody padding="p-3">
        {loading && prs.length === 0 ? (
          // First-load only: refreshes keep the prior list rendered.
          <LoadingState label="Loading pull requests..." />
        ) : error && prs.length === 0 ? (
          <ErrorState title="Failed to load pull requests" detail={error} />
        ) : hasNoGitHubRemote(data?.remote_state) ? (
          <EmptyState label={NO_GITHUB_REMOTE_LABEL} hint={NO_GITHUB_REMOTE_PULLS_HINT} />
        ) : filteredPrs.length === 0 ? (
          <EmptyState
            label={prs.length === 0 ? `No ${stateFilter} pull requests` : 'No matches'}
            hint={prs.length === 0 ? undefined : `Nothing matches "${search}"`}
          />
        ) : (
          <div className="space-y-1">
            {(nextCursor === null || !canLoadMore) && (
              <FeedCompletenessNote completeness={completeness} label="pull requests" />
            )}
            {filteredPrs.map((pr) => {
              const status = deriveMergeStatus(pr, pollExhausted);
              const rowError = mergeRows.errorFor(pr);
              const caution = mergeRows.armed?.url === pr.url ? checksCaution(pr) : null;
              const isSpawning = spawn.isSpawning(pr.number);
              const isDropdownOpen = spawn.isOpen(pr.number);
              const rowSpawnError = spawn.errorFor(pr.number);
              const isExpanded = expanded.isExpanded(pr.number);
              return (
                <ProbeRow
                  key={pr.number}
                  dataAttr="pr"
                  rowKey={pr.number}
                  number={pr.number}
                  title={pr.title}
                  url={pr.url}
                  isExpanded={isExpanded}
                  onToggle={() => expanded.toggle(pr.number)}
                  body={pr.body}
                  status={
                    pr.draft || status.kind === 'blocked' ? 'blocked' : 'default'
                  }
                  metaSlot={(() => {
                    const chips: React.ReactNode[] = [];
                    // Branch ref — the one piece of context a reviewer
                    // needs to locate the work locally. font-mono matches
                    // the app's code-identifier idiom.
                    if (pr.head_ref) {
                      chips.push(
                        <span
                          key="head-ref"
                          title={`Branch: ${pr.head_ref}`}
                          className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-bg-card px-1.5 py-px text-micro font-mono text-text-secondary min-w-0 max-w-full"
                        >
                          <svg
                            width="9"
                            height="9"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                            className="shrink-0"
                          >
                            <circle cx="6" cy="6" r="3" />
                            <circle cx="6" cy="18" r="3" />
                            <circle cx="18" cy="6" r="3" />
                            <path d="M18 9a9 9 0 0 1-9 9" />
                            <line x1="6" y1="9" x2="6" y2="15" />
                          </svg>
                          <span className="min-w-0 flex-1 break-all">{pr.head_ref}</span>
                        </span>,
                      );
                    }
                    // Contributor pill — the PR's author, linking to
                    // their GitHub profile. Sits next to the branch
                    // chip (same metaSlot row); an empty author (older
                    // cached payload) renders nothing.
                    if (pr.author) {
                      chips.push(
                        <ContributorPill key="author" login={pr.author} />,
                      );
                    }
                    // Fork badge — only when the PR's head repo owner
                    // differs from the destination repo's owner. For
                    // same-repo PRs `head_repo_owner` IS the destination
                    // owner (see the GitHubPullRequest type doc), so a
                    // naive truthiness check would stamp every row with
                    // an extraneous chip. When the mesh's GitHub URL
                    // hasn't resolved (non-GitHub mesh) the comparison
                    // can't be made — hide the badge rather than guess.
                    const destOwner = githubUrl
                      ? (githubUrl.match(/github\.com\/([^/]+)/)?.[1] ?? null)
                      : null;
                    if (pr.head_repo_owner && destOwner && pr.head_repo_owner !== destOwner) {
                      chips.push(
                        <span
                          key="fork"
                          title={`From fork: ${pr.head_repo_owner}`}
                          className="rounded-md border border-border-subtle bg-bg-card px-1.5 py-px text-micro text-text-muted"
                        >
                          {pr.head_repo_owner}
                        </span>,
                      );
                    }
                    return chips.length > 0 ? <>{chips}</> : null;
                  })()}
                  rightSlot={
                    // Three action groups, all gated to the open filter
                    // (closed PRs are read-only — no merge / spawn). The
                    // `onMouseDown stopPropagation` on each wrapper keeps
                    // the document-level mousedown click-outside handler
                    // from closing the provider picker mid-click. The
                    // rightSlot is a sibling of the clickable column, so
                    // button clicks here don't bubble to the row's
                    // `onToggle` — see `ProbeRow.tsx` for the layout.
                    <>
                      {/* Merge control — open PRs only. Icon-only split
                          cluster (git-merge SVG + ▾) reclaims the 360px
                          dock from button text. The left half arms the
                          confirm for the selected strategy (default
                          squash); the ▾ picker (squash / merge commit /
                          rebase) arms the confirm with that strategy, so
                          every merge passes through exactly one confirm
                          and the confirm names the strategy. `aria-label`
                          carries the PR number for screen readers;
                          `title` is the hover tooltip. The confirm state
                          swaps to a green check + muted x — same colour
                          semantics as before (green = go, muted =
                          dismiss). */}
                      {stateFilter === 'open' && (
                        <div
                          className="shrink-0 flex items-center gap-1"
                          onMouseDown={(e) => e.stopPropagation()}
                        >
                          {status.kind === 'mergeable' ? (
                            <PullRequestMergeControl pr={pr} rows={mergeRows} disabled={!rowsConfirmed} onMerge={() => void handleMerge(pr)} />
                          ) : status.kind === 'checking' ? (
                            <span
                              className="inline-flex items-center gap-1 px-2 py-1 text-micro text-text-muted"
                              title="GitHub hasn't computed mergeability yet — retrying automatically"
                            >
                              <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-text-muted" aria-hidden="true" />
                              Checking…
                            </span>
                          ) : status.kind === 'unknown' ? (
                            <button
                              type="button"
                              onClick={retryUnknownRow}
                              aria-label={`Retry mergeability check for pull request #${pr.number}`}
                              title="GitHub hasn't reported mergeability — click to retry"
                              className="px-2 py-1 text-micro rounded-md border border-dashed border-border-subtle text-text-muted hover:text-accent-cyan-strong hover:border-accent-cyan/40 transition-colors"
                            >
                              Unknown
                            </button>
                          ) : pr.draft ? (
                            // Draft PRs can't be merged — render a
                            // proper chip so the disabled-merge state
                            // reads as intentional, not as a missing
                            // button.
                            <span className="rounded-md border border-border-subtle bg-bg-card px-2 py-1 text-micro font-medium text-text-muted">
                              Draft
                            </span>
                          ) : (
                            <span
                              className="px-2 py-1 text-micro rounded-md bg-bg-card text-text-muted"
                              title="This pull request can't be merged"
                            >
                              {status.label}
                            </span>
                          )}
                        </div>
                      )}

                      {/* Canonical `+ ▾` Spawn Menu cluster (ADR-0016 §2) —
                          the same cluster the sidebar's `NodeCreationForm`
                          and the issues-probe row use. Open PRs only;
                          closed PRs are read-only. The row is disabled while
                          any spawn is in flight (busy state shared across
                          rows); `isSpawning` flips the `+` to "Spawning…"
                          while THIS row's stage-2 IPC is in flight. The
                          outer `flex shrink-0` wrapper carries
                          `onMouseDown` stopPropagation so a click on the
                          spawn cluster doesn't toggle the row's expand
                          state (mirrors the issue-tab wrapper). */}
                      {stateFilter === 'open' && (
                        <div
                          className="flex shrink-0"
                          onMouseDown={(e) => e.stopPropagation()}
                        >
                          <SpawnButtonCluster
                            compact
                            providers={providerList}
                            // Issue #1264 — surface prefix keeps
                            // this menu's `data-dropdown-for`
                            // from colliding with a mesh-, node-,
                            // or issue-keyed menu on the same
                            // numeric id.
                            dropdownKey={dropdownId('pr', pr.number)}
                            getDefaultProvider={activeMeshId !== null ? () => getDefaultReviewerProvider(activeMeshId) : undefined}
                            isOpen={isDropdownOpen}
                            onToggleDropdown={() => spawn.toggleDropdown(pr.number)}
                            onSpawnDefault={() => handleDefaultSpawn(pr)}
                            onSelectProvider={(providerId, _altKey, configurationId, loginId) => handleSpawn(pr, providerId, configurationId, loginId)}
                            disabled={spawn.busy}
                            isSpawning={isSpawning}
                          />
                        </div>
                      )}

                      {/* Read-only "View changes" (issue #421). Always
                          available for any state filter — the diff is
                          useful on closed PRs too (review a merged change,
                          compare with a rebase). `onMouseDown`
                          stopPropagation mirrors the merge control so a
                          future click-outside picker doesn't swallow the
                          click. Icon-only (file-text SVG) — the visible
                          "View changes" text ate ~80px of the 360px dock.
                          Hover tooltip + aria-label preserve the semantics
                          for sighted and AT users. */}
                      <div
                        className="shrink-0 flex items-center"
                        onMouseDown={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => handleViewChanges(pr)}
                          aria-label={`View changes in PR #${pr.number}`}
                          title="Open the PR's diff in the center overlay"
                          className="grid h-[24px] w-[24px] place-items-center rounded-md text-text-secondary hover:text-accent-cyan-strong hover:bg-accent-cyan/10 transition-colors"
                        >
                          <FileTextIcon className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </>
                  }
                  belowSlot={
                    // Inline merge / spawn error rows (issues #419, #420,
                    // #444). Rendered below the title row, outside the
                    // clickable column — clicking an error message no
                    // longer toggles expand. This is a subtle UX
                    // improvement: the user reading an error probably
                    // doesn't expect their next click to collapse the
                    // body. The error text is still findable via
                    // `findByText` and tests still pass (no test covered
                    // the "clicking the error toggles expand" behaviour,
                    // which was almost certainly accidental anyway).
                    <>
                      {caution && (
                        <p role="status" className="text-micro text-text-primary mt-1">{caution} on this pull request</p>
                      )}
                      {rowError && (
                        <p role="alert" className="text-micro text-status-error-strong mt-1 max-w-[260px] break-words">{rowError}</p>
                      )}
                      {rowSpawnError && (
                        <p role="alert" className="text-micro text-status-error-strong mt-1 max-w-[260px] break-words">{rowSpawnError}</p>
                      )}
                    </>
                  }
                />
              );
            })}
            {canLoadMore && (
              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  disabled={loadingMore}
                  aria-label="Load older pull requests"
                  className="w-full px-2 py-1.5 text-micro font-medium rounded-md border border-border-subtle bg-bg-card text-text-secondary hover:text-accent-cyan hover:border-accent-cyan/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {loadingMore ? 'Loading more…' : `Load more (${prs.length} loaded)`}
                </button>
                {moreError && (
                  <p role="alert" className="text-micro text-status-error mt-1 break-words">{moreError}</p>
                )}
              </div>
            )}
          </div>
        )}
      </ProbeTabBody>
    </div>
  );
}
