import { useEffect, useState } from 'react';
import { formatError } from '../../lib/errorUtils';
import type { ChangedFileList as ChangedFileListData, GitStatus } from '../../lib/tauri';
import { fileDiffStatusMeta, fileKindWord } from '../../lib/status';
import { LoadingState } from '../shared/Spinner';
import { ChangedFileList } from '../shared/ChangedFileList';
import { splitPath } from '../Diff/diffFormat';

const ROW_HEIGHT = 26;

export interface DiffFileNavDrawerProps {
  /** Bulk file-list endpoint. Base diffs use the agent-node endpoint,
   *  head diffs use the worktree-status endpoint — the parent picks
   *  based on `diff.source` and the file list shape is identical. */
  fetchFiles: () => Promise<ChangedFileListData>;
  /** Currently-viewed file path — highlighted in the list so the user
   *  can see at a glance which file the diff body is rendering. */
  currentFilePath: string;
  /** Called when the user clicks a row. The parent updates
   *  `activeDiffFile` in the UI store so the diff body re-fetches. */
  onSelectFile: (path: string) => void;
  /** Bumped by the parent after a successful Stage/Revert so the
   *  drawer refetches (a counter the parent increments rather than a
   *  state setter avoids the re-render churn of passing a callback
   *  that captures `files`). Issue #1374 review feedback — without
   *  this, the drawer's M/A/D badges went stale after every
   *  quick action. */
  refreshKey: number;
}

export function DiffFileNavDrawer({
  fetchFiles,
  currentFilePath,
  onSelectFile,
  refreshKey,
}: DiffFileNavDrawerProps) {
  const [list, setList] = useState<ChangedFileListData | null>(null);
  const [error, setError] = useState<string | null>(null);

  // One-shot fetch on mount + whenever the parent swaps `fetchFiles`
  // (i.e. lens changes: base→head, mesh A→mesh B, node X→node Y) OR
  // bumps `refreshKey` (parent re-staged or reverted a file). The
  // previous request is "cancelled" by the `cancelled` flag — a stale
  // `.then` from an earlier fetch can't overwrite a newer one (same
  // pattern as `CenterHeadBaseDiff.fetchDiff`, see #1181).
  useEffect(() => {
    let cancelled = false;
    setList(null);
    setError(null);
    fetchFiles()
      .then((fetched) => {
        if (cancelled) return;
        setList(fetched);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(formatError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [fetchFiles, refreshKey]);

  return (
    <aside
      data-testid="diff-file-nav"
      aria-label="Changed files in this changeset"
      className="w-64 shrink-0 border-r border-border-subtle bg-bg-surface flex flex-col min-h-0"
    >
      <div className="px-3 py-2 border-b border-border-subtle text-micro uppercase tracking-wide text-text-muted font-medium">
        Changed files
        {list && list.files.length < list.total && (
          <span className="block normal-case tracking-normal text-text-muted">
            Showing {list.files.length} of {list.total}
          </span>
        )}
      </div>
      {error ? (
        <div
          role="alert"
          data-testid="diff-file-nav-error"
          className="px-3 py-2 text-micro text-accent-red"
        >
          {error}
        </div>
      ) : list === null ? (
        <div className="flex items-center justify-center py-6">
          <LoadingState label="Loading files…" />
        </div>
      ) : list.files.length === 0 ? (
        <div
          data-testid="diff-file-nav-empty"
          className="px-3 py-2 text-micro text-text-muted italic"
        >
          No changes
        </div>
      ) : (
        <ChangedFileList
          files={list.files}
          estimatedRowHeight={ROW_HEIGHT}
          selectedPath={currentFilePath}
          className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden"
          spacerTag="ul"
          rowTag="li"
          renderRow={(file) => (
            <DrawerRow
              file={file}
              isCurrent={file.path === currentFilePath}
              onSelect={() => onSelectFile(file.path)}
            />
          )}
        />
      )}
    </aside>
  );
}

/** One file row in the drawer. The badge reuses the shared
 *  `fileDiffStatusMeta` so the M/A/D colour scheme matches the file
 *  cards in the diff body and the Probe's Project Files tree. */
function DrawerRow({
  file,
  isCurrent,
  onSelect,
}: {
  file: GitStatus;
  isCurrent: boolean;
  onSelect: () => void;
}) {
  const meta = fileDiffStatusMeta(file.status);
  const kind = fileKindWord(file);
  const { dir, name } = splitPath(file.path);
  return (
    <button
      type="button"
      onClick={onSelect}
      data-testid="diff-file-nav-row"
      data-path={file.path}
      aria-current={isCurrent ? 'true' : undefined}
      className={`w-full text-left px-3 py-1.5 flex items-center gap-2 text-micro font-mono transition-colors border-b border-border-subtle ${
        isCurrent
          ? 'bg-accent-cyan/10 text-text-primary'
          : 'hover:bg-bg-card text-text-secondary'
      }`}
    >
      <span
        aria-label={meta.label}
        title={meta.label}
        className={`font-bold w-3 text-center flex-shrink-0 ${meta.color}`}
      >
        {meta.letter}
      </span>
      <span className="flex-1 truncate min-w-0" title={file.path}>
        {dir && <span className="text-text-muted">{dir}</span>}
        <span className="text-text-primary">{name}</span>
      </span>
      {kind && <span className="text-text-muted flex-shrink-0">{kind}</span>}
      {!kind && file.additions > 0 && (
        <span className="text-accent-green flex-shrink-0">+{file.additions}</span>
      )}
      {!kind && file.deletions > 0 && (
        <span className="text-accent-red flex-shrink-0">-{file.deletions}</span>
      )}
    </button>
  );
}
