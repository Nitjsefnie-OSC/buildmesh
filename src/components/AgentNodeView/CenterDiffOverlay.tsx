/**
 * CenterDiffOverlay — issue #379 (PRD #372).
 *
 * A full-height, full-width diff viewer that temporarily overlays the center
 * terminal grid when the user clicks a changed file in the Probe. Where the
 * Probe's 🔍 review tab stacks *every* changed file into its narrow 360px body,
 * this overlay gives one file the whole center workspace for a spacious read —
 * "playlist-style" review: the Probe stays open and interactive on the right,
 * so clicking another file just swaps the diff in place (the parent
 * `SessionView` re-mounts us with the new `diff` prop).
 *
 * The terminal grid behind the overlay is only *covered*, never torn down — the
 * `TerminalManager` singleton keeps every PTY alive, so "Back to Terminals"
 * returns the user to exactly the grid they left (hard rule: never dispose).
 *
 * Auto-close (acceptance criterion): the diff belongs to a specific lens — the
 * focused node and selected mesh captured in `diff.nodeId` / `diff.meshId` at
 * open time. If the user focuses a *different* background node card, or selects
 * a *different* project in the sidebar, the diff no longer matches what they're
 * looking at, so we close it rather than show a mismatched diff. The shared
 * `DiffOverlayShell` owns the toolbar + Esc + auto-close; this file owns the
 * per-source body (head/base local-git fetch vs `source: 'pr'` GitHub fetch).
 *
 * Source dispatch: `source: 'head' | 'base'` fetches from the local git
 * commands the existing review surface uses; `source: 'pr'` (issue #421)
 * routes to `PrDiffView`, which talks to GitHub's `/pulls/{n}/files` and
 * doesn't need a local checkout of the PR's head branch.
 *
 * Rules-of-Hooks discipline (issue #803): the two source bodies call a
 * *different number* of hooks (the head/base body owns the local-git fetch
 * state; the PR body delegates that to `PrDiffView`). The Probe stays
 * interactive, so `diff.source` can flip base→pr on the *same* mounted
 * overlay (open a base diff, then click a PR in the Probe). To keep the hook
 * order stable, this component is a thin dispatcher that always calls the
 * same three store hooks, then renders a *different child component* per
 * source — each child owns its own hooks unconditionally, and a source flip
 * swaps the component type (a clean remount) instead of changing the hook
 * count of one fiber.
 */

import { formatError } from '../../lib/errorUtils';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  diffFileAgainstHead,
  diffNodeFileAgainstBase,
  diffContentIds,
  stageFile,
  revertFile,
  type DiffHunk,
  type DiffResult,
  type FileDiff,
} from '../../lib/tauri';
import {
  useUIStore,
  type DiffContext,
  type FileDiffContext,
  type PrDiffContext,
} from '../../stores/uiStore';
import { useMeshStore } from '../../stores/meshStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useToastStore } from '../../stores/toastStore';
import { useAgentChangedFiles } from '../../hooks/useAgentChangedFiles';
import { useChangedFiles } from '../../hooks/useChangedFiles';
import { useLocalChangesetReview } from '../../hooks/useChangesetReview';
import { joinContentIds, type ContentId } from '../../lib/reviewMarks';
import { useGitPathInvalidation } from '../../hooks/useGitPathInvalidation';
import { useNodeRevert } from '../../hooks/useNodeRevert';
import { invalidateWorktreeChanges } from '../../hooks/invalidateWorktreeChanges';
import { Diff } from '../Diff/Diff';
import { buildDiffClipboardText } from '../Diff/diffPatchText';
import { DiffReviewBar } from '../Diff/DiffReview';
import { useLineComments, useReviewNode } from '../Diff/useLineComments';
import { PrDiffView } from './PrDiffView';
import { DiffOverlayShell } from './DiffOverlayShell';
import { ChangesetNavigation } from './ChangesetNavigation';
import { RevertedBar } from './RevertedBar';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { LoadingState } from '../shared/Spinner';
import { NodeIdentityBranch } from '../shared/NodeIdentityMeta';
import { nodeIdentity, type NodeIdentity } from '../../lib/nodeIdentity';

interface CenterDiffOverlayProps {
  /** The file + lens to render. The parent only mounts us when this is
   *  non-null, so we never have to handle the empty case. */
  diff: DiffContext;
}

export function CenterDiffOverlay({ diff }: CenterDiffOverlayProps) {
  const closeDiff = useUIStore((s) => s.closeDiff);

  // Toolbar label — the file's "parent". Prefer the owning agent node's name;
  // a mesh-scoped diff (Project Files with no node focused) falls back to the
  // mesh name. Looked up live (not stored in the context) so a rename shows
  // through immediately. Used by both head/base and PR breadcrumb paths.
  // Issue #1384 — subscribe to the normalized `nodesById` directly. The
  // selector returns the same object reference for any other node's change,
  // so unrelated attention/rename events don't re-render this overlay.
  const node = useAgentNodeStore((s) =>
    diff.nodeId === null ? null : s.nodesById[diff.nodeId] ?? null,
  );
  const meshName = useMeshStore((s) => s.meshesById.get(diff.meshId)?.name ?? null);
  const parentLabel = node?.name ?? meshName ?? 'Workspace';
  const identity = node ? nodeIdentity(node) : null;

  // These three hooks run every render, in the same order, regardless of
  // source. The per-source bodies (which call a differing number of hooks)
  // live in their own components below — see the Rules-of-Hooks note above.
  if (diff.source === 'pr') {
    return <CenterPrDiff key={`${diff.meshId}:${diff.prNumber}`} diff={diff} closeDiff={closeDiff} parentLabel={parentLabel} identity={identity} />;
  }
  return <CenterHeadBaseDiff key={`${diff.source}:${diff.nodeId}:${diff.rootPath}`} diff={diff} closeDiff={closeDiff} parentLabel={parentLabel} identity={identity} />;
}

interface DiffBranchProps<D extends DiffContext> {
  diff: D;
  closeDiff: () => void;
  parentLabel: string;
  identity: NodeIdentity | null;
}

function DiffIdentityBreadcrumb({ identity }: { identity: NodeIdentity | null }) {
  if (!identity?.isWorktree) return null;
  return (
    <>
      <span className="text-text-muted text-micro shrink-0">·</span>
      <NodeIdentityBranch
        identity={identity}
        copyable
        showRoot={false}
        testId="diff-overlay-node-identity"
        copyButtonTestId="diff-overlay-copy-branch"
        className="shrink-[4]"
      />
    </>
  );
}

// PR diffs (`source: 'pr'`) don't use the local-git fetch path at all —
// PrDiffView handles its own state. The shell is the same; only the
// breadcrumb + mode label + body differ.
function CenterPrDiff({ diff, closeDiff, parentLabel, identity }: DiffBranchProps<PrDiffContext>) {
  const prLabel = diff.prNumber !== undefined ? `PR #${diff.prNumber}` : 'PR';
  return (
    <DiffOverlayShell
      diff={diff}
      onClose={closeDiff}
      modeLabel={{
        text: diff.view === 'pr-list' ? 'PR list' : 'PR file',
        title:
          diff.view === 'pr-list'
            ? 'Files changed in this pull request'
            : 'Diff for one file in this pull request',
      }}
      breadcrumb={
        <>
          {diff.view === 'pr-file' && (
            <>
              <span
                className="font-mono text-micro text-text-primary truncate"
                title={diff.filePath}
              >
                {diff.filePath}
              </span>
              <span className="text-text-muted text-micro shrink-0">in</span>
            </>
          )}
          <span
            className="text-text-secondary text-micro font-mono font-medium shrink-0"
            title={prLabel}
          >
            {prLabel}
          </span>
          <span className="text-text-muted text-micro shrink-0">in</span>
          <span
            className="text-text-secondary text-micro font-medium truncate shrink-[4]"
            title={parentLabel}
          >
            {parentLabel}
          </span>
          <DiffIdentityBreadcrumb identity={identity} />
        </>
      }
    >
      <PrDiffView diff={diff} />
    </DiffOverlayShell>
  );
}

function shownContent(files: FileDiff[] | null, path: string): ContentId | undefined {
  if (files === null || files.some((file) => file.path !== path)) return undefined;
  return joinContentIds(files.map((file) => file.content_id));
}

const MAX_IDENTIFIED_BYTES = 64 * 1024 * 1024;

function noContentReason(files: FileDiff[] | null, path: string, failed: boolean, action = 'marked'): string {
  if (failed) return 'The diff could not be loaded';
  if (files === null || files.some((file) => file.path !== path)) return 'The diff has not loaded';
  if (files.length === 0) return 'The file has no changes';
  if (files.some((file) => file.new_bytes > MAX_IDENTIFIED_BYTES)) return `A file over 64 MiB cannot be ${action}`;
  if (files.some((file) => file.large)) return 'The whole diff has to load first';
  return 'The file could not be read';
}

// Head/base diffs fetch from the local git commands the existing review
// surface uses, and live-refresh while the agent keeps editing.
function CenterHeadBaseDiff({ diff, closeDiff, parentLabel, identity }: DiffBranchProps<FileDiffContext>) {
  const [files, setFiles] = useState<FileDiff[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Issue #1264 — track the most recent BACKGROUND refresh failure so a
  // long-lived overlay doesn't keep showing a stale diff after a
  // transient git error (the previous shape was: "if the initial load
  // worked, the overlay keeps showing whatever files it last received,
  // silently". The first-load failure still routes through `error`
  // and replaces the body; the background chip is a non-blocking
  // signal that the live refresh is failing. Cleared on the next
  // successful refresh.
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const openDiff = useUIStore((s) => s.openDiff);
  // Issue #1374 — destructive Revert needs an explicit confirmation
  // (Revert discards uncommitted work for tracked files, outright
  // deletes untracked files). Stage is non-destructive (the file's
  // working copy is unchanged) so it does NOT need a confirm gate.
  const [revertConfirm, setRevertConfirm] = useState<{ path: string; contentId: string | null } | null>(null);
  const nodeRevert = useNodeRevert(
    diff.source === 'base' && identity?.isWorktree ? diff.nodeId : null, diff.rootPath,
  );

  // Issue #1181 — per-file diffs also go through `run_blocking`, and rapid
  // file switching in
  // the overlay + `git-changed` bursts can pile up the same way the
  // review panel does. Owning an AbortController + matching the
  // existing reqId pattern keeps the two consumers symmetric.
  // Monotonic token so an older in-flight fetch (rapid file switching,
  // or a burst of GIT_CHANGED events) can't overwrite the newest result.
  const reqId = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const includeLargeRef = useRef(false);
  const [loadedLarge, setLoadedLarge] = useState(false);
  const viewRef = useRef<object | null>(null);

  const fetchDiff = useCallback(
    (opts?: { background?: boolean; includeLarge?: boolean }) => {
      const myId = ++reqId.current;
      // Abort the prior fetch (if any) before kicking off a new one.
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const includeLarge = Boolean(opts?.includeLarge || includeLargeRef.current);
      if (!opts?.background) {
        setFiles(null);
        // A new explicit load is the user's "I'm paying attention now"
        // signal — clear the stale background-error chip too, even if
        // the next refresh fails, so the chip is a one-failure-at-a-time
        // signal rather than sticky history.
        setBackgroundError(null);
      }
      setError(null);
      const promise: Promise<DiffResult> =
        diff.source === 'base' && diff.nodeId !== null
          ? diffNodeFileAgainstBase(diff.nodeId, diff.filePath, controller.signal, includeLarge)
          : diffFileAgainstHead(diff.rootPath, diff.filePath, includeLarge);
      return promise
        .then((d) => {
          if (reqId.current !== myId) return;
          if (opts?.includeLarge) includeLargeRef.current = true;
          setLoadedLarge(includeLarge);
          setFiles(d.files);
          // A successful refresh — background OR explicit — clears the
          // chip so a transient error doesn't haunt the overlay past
          // recovery.
          setBackgroundError(null);
        })
        .catch((e) => {
          if (reqId.current !== myId) return;
          // Cancellation is the expected end-state for any superseded
          // fetch — surface it as nothing so a background-refresh
          // abort doesn't masquerade as a real failure.
          if (controller.signal.aborted) return;
          if (opts?.includeLarge) {
            throw e;
          }
          if (opts?.background) {
            // The diff is still showing the last-successful result;
            // surface the failure as a non-blocking chip so the user
            // can tell the live refresh is failing without losing the
            // visible diff.
            setBackgroundError(formatError(e));
          } else {
            setError(formatError(e));
          }
        });
    },
    [diff.source, diff.nodeId, diff.filePath, diff.rootPath],
  );

  const refreshQueuedRef = useRef(false);
  const refreshDiffOnce = () => {
    if (refreshQueuedRef.current) return;
    refreshQueuedRef.current = true;
    queueMicrotask(() => {
      refreshQueuedRef.current = false;
      void fetchDiff({ background: true });
    });
  };

  useEffect(() => {
    includeLargeRef.current = false;
    viewRef.current = {};
    return () => {
      viewRef.current = null;
      setRevertConfirm(null);
    };
  }, [diff.filePath, diff.source, diff.nodeId, diff.rootPath]);

  const loadLargeFile = useCallback(
    async (_path: string) => {
      await fetchDiff({ background: true, includeLarge: true });
    },
    [fetchDiff],
  );

  useEffect(() => {
    fetchDiff();
    // Abort pending fetches on unmount or dep change so a stale `.then` can't
    // setState.
    return () => {
      abortRef.current?.abort();
    };
  }, [fetchDiff]);

  // Live refresh: the agent keeps editing while the overlay is open, so re-pull
  // when the watcher reports a change in this worktree.
  // Issue #1165: same 2 s freshness window — a burst of `GIT_CHANGED` events
  // during a heavy edit session collapses to one trailing refetch instead of
  // one per emit (each refetch hits the libgit2 walk + a per-line syntect
  // pass).
  useGitPathInvalidation(diff.rootPath, refreshDiffOnce, {
    minRefetchIntervalMs: 2_000,
  });

  // Issue #1374 — per-file quick actions. Stage and Revert surface
  // failures via the project's shared toast pipeline (the previous
  // shape `console.error` left the user with zero visual feedback on
  // a destructive operation — issue #1374 review feedback). Revert is
  // destructive (discards uncommitted work / deletes untracked
  // files), so it opens a `ConfirmDialog` first. Copy Diff serializes
  // the fetched `FileDiff[]` into a GitHub-style unified diff text
  // block; its only failure mode is clipboard access denied, which the
  // OS surfaces natively.
  const addToast = useToastStore((s) => s.addToast);
  const failed = Boolean(error || backgroundError);
  const contentId = failed ? undefined : shownContent(files, diff.filePath);
  const canIdentify = Boolean(contentId)
    || Boolean(!failed && files?.some((file) => file.large && file.new_bytes <= MAX_IDENTIFIED_BYTES));
  const revertBlocked = nodeRevert
    ? nodeRevert.blocked ?? (canIdentify ? null : noContentReason(files, diff.filePath, failed, 'reverted'))
    : diff.source === 'base' && !identity ? 'The agent has not loaded' : null;
  const hunkBlocked = revertBlocked
    ?? (loadedLarge ? 'The diff is too large to revert one hunk. Revert the whole file instead' : null);
  const quickActions = {
    onStageFile: () => {
      const path = diff.filePath;
      stageFile(diff.rootPath, path)
        .then(() => {
          invalidateWorktreeChanges(diff.rootPath);
          addToast('Review', `Staged ${path}`, 'success');
        })
        .catch((e) => {
          addToast(
            'Review',
            `Stage failed for ${path}: ${formatError(e)}`,
            'error',
          );
        });
    },
    onRevertFile: () => {
      // Open the confirm modal; the actual revert happens on confirm.
      const path = diff.filePath;
      if (!nodeRevert || !files?.some((file) => file.large)) {
        setRevertConfirm({ path, contentId: contentId ?? null });
        return;
      }
      const view = viewRef.current;
      diffContentIds(diff.nodeId, diff.rootPath, [path])
        .then((ids) => {
          if (viewRef.current !== view) return;
          if (!ids[path]) throw new Error('its content could not be read');
          setRevertConfirm({ path, contentId: ids[path] });
        })
        .catch((e) => addToast('Review', `Revert failed for ${path}: ${formatError(e)}`, 'error'));
    },
    revertBlocked,
    onCopyDiff: () => {
      const text = buildDiffClipboardText(diff.filePath, files);
      navigator.clipboard.writeText(text).catch((e) => {
        addToast(
          'Review',
          `Copy failed: ${formatError(e)}`,
          'error',
        );
      });
    },
  };

  const doRevert = useCallback(() => {
    if (!revertConfirm) return;
    const { path, contentId: shownId } = revertConfirm;
    setRevertConfirm(null);
    if (nodeRevert) {
      if (shownId) void nodeRevert.revert(path, shownId, null);
      return;
    }
    revertFile(diff.rootPath, path)
      .then((restored) => {
        invalidateWorktreeChanges(diff.rootPath);
        addToast(
          'Review',
          `Reverted ${path} to HEAD${restored ? ` and restored ${restored}` : ''}`,
          'success',
        );
      })
      .catch((e) => {
        addToast(
          'Review',
          `Revert failed for ${path}: ${formatError(e)}`,
          'error',
        );
      });
  }, [revertConfirm, nodeRevert, diff.rootPath, addToast]);

  const revertHunk = (file: FileDiff, hunk: DiffHunk) => {
    if (nodeRevert && file.content_id) void nodeRevert.revert(file.path, file.content_id, hunk);
  };

  const [query, setQuery] = useState('');
  const baseNodeId = diff.source === 'base' ? diff.nodeId : null;
  const baseList = useAgentChangedFiles(baseNodeId, baseNodeId === null ? null : diff.rootPath);
  const headList = useChangedFiles(baseNodeId === null ? diff.rootPath : null);
  const list = baseNodeId === null ? headList : baseList;
  const listFiles = list.files === null || (list.files.length === 0 && (list.loading || list.error))
    ? null
    : list.files;
  const review = useLocalChangesetReview(
    baseNodeId, diff.rootPath, listFiles, list.error, { path: diff.filePath, id: contentId },
  );

  const comments = useLineComments(useReviewNode(baseNodeId), diff.rootPath, diff.filePath, files, !loadedLarge);

  // Jump-to-file: update `activeDiffFile` in the UI store so the overlay
  // body re-fetches the new file's diff via the existing `fetchDiff`
  // path. Reuses the same context shape, only the `filePath` changes.
  const jumpToFile = useCallback(
    (path: string) => {
      openDiff({ ...diff, filePath: path });
    },
    [openDiff, diff],
  );

  return (
    <>
      <DiffOverlayShell
        diff={diff}
        onClose={closeDiff}
        quickActions={quickActions}
        modeLabel={{
          text: diff.source === 'base' ? 'vs base' : 'vs HEAD',
          title:
            diff.source === 'base'
              ? 'Changes since this agent branched from its base'
              : 'Uncommitted changes vs HEAD',
      }}
      breadcrumb={
        <>
          <span
            className="font-mono text-micro text-text-primary truncate"
            title={diff.filePath}
          >
            {diff.filePath}
          </span>
          <span className="text-text-muted text-micro shrink-0">in</span>
          <span
            className="text-text-secondary text-micro font-medium truncate shrink-[4]"
            title={parentLabel}
          >
            {parentLabel}
          </span>
          <DiffIdentityBreadcrumb identity={identity} />
        </>
      }
    >
      {/* Issue #1374 — render-prop so the shell's Unified/Split mode is
          threaded into `<Diff>` as a single source of truth. The shell's
          toolbar toggle AND each `<FileDiffCard>`'s inline toggle both
          route through `setViewMode`, so they stay in sync without
          duplicating the localStorage write. */}
      {(viewMode, setViewMode) =>
        (
          <ChangesetNavigation
            files={listFiles}
            windowNote={list.truncated ? `Showing ${list.files?.length} of ${list.total}` : null}
            error={list.error ? formatError(list.error) : null}
            onRetry={list.refresh}
            currentPath={diff.filePath}
            onSelectFile={jumpToFile}
            query={query}
            onQueryChange={setQuery}
            review={review}
            contentId={contentId}
            noContentReason={noContentReason(files, diff.filePath, failed)}
          >
                {nodeRevert && diff.nodeId !== null && <RevertedBar nodeId={diff.nodeId} actions={nodeRevert} />}
                <DiffReviewBar nodeId={baseNodeId} rootPath={diff.rootPath} onOpenFile={jumpToFile} />
                {comments.unplaced}
                {error ? (
                  <div role="alert" className="h-full flex flex-col items-center justify-center gap-2 px-3 text-center text-micro text-accent-red">
                    <p className="max-w-full break-words">{error}</p>
                    <button type="button" onClick={() => void fetchDiff()}
                      className="min-h-[24px] rounded-md border border-border-default px-2 text-text-primary hover:bg-bg-card-hover">
                      Retry
                    </button>
                  </div>
                ) : files === null ? (
                  <div className="h-full flex items-center justify-center">
                    <LoadingState label="Loading diff…" />
                  </div>
                ) : <>
                {backgroundError && (
                  // Issue #1264 — subtle "refresh failed" chip. The diff
                  // below is still the last-successful render; the chip
                  // tells the user the live refresh is failing so the
                  // visible diff is potentially stale. Non-blocking so a
                  // transient git hiccup doesn't tear down the overlay.
                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="background-refresh-failed"
                    className="px-3 py-1.5 bg-status-warning/10 border-b border-status-warning/30 text-micro text-status-warning flex items-center gap-2"
                  >
                    <span
                      aria-hidden="true"
                      className="inline-block h-1.5 w-1.5 rounded-full bg-status-warning"
                    />
                    Refresh failed — showing last known diff
                    <span className="text-text-muted truncate" title={backgroundError}>
                      ({backgroundError})
                    </span>
                  </div>
                )}
                <Diff
                  files={files}
                  mode={viewMode}
                  onModeChange={setViewMode}
                  onLoadLargeFile={loadLargeFile}
                  hunkRevert={nodeRevert ? { blocked: hunkBlocked, run: revertHunk } : undefined}
                  comments={comments.lines}
                />
                </>}
          </ChangesetNavigation>
        )
      }
      </DiffOverlayShell>
      {revertConfirm && (
        <ConfirmDialog
          title="Revert file?"
          message={nodeRevert
            ? `Put ${revertConfirm.path} back as it was when this agent branched? A file that the agent added is deleted, and a renamed file gets its old name back. You can undo this.`
            : `Revert ${revertConfirm.path}? This discards any uncommitted edits to tracked files (or deletes the file outright if it's untracked). The change can't be undone.`}
          confirmLabel="Revert"
          onConfirm={doRevert}
          onCancel={() => setRevertConfirm(null)}
        />
      )}
    </>
  );
}
