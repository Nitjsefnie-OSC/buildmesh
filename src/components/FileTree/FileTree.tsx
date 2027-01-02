import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { FileNode, GitStatus } from '../../lib/tauri';
import { useChangedFiles } from '../../hooks/useChangedFiles';
import { fileDiffStatusMeta as statusMeta, fileKindWord } from '../../lib/status';
import { LoadingState } from '../shared/Spinner';
import { useDirectoryListings, type VisibleRow } from './useDirectoryListings';

/** Lucide-style glyphs for the tree rows. */
function ChevronRightIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

function FolderIcon({ className }: { className?: string }) {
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
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function FileIcon({ className }: { className?: string }) {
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
    </svg>
  );
}

type ChangedFileSelect = (path: string, relativePath: string) => void;

interface FileTreeSelectionProps {
  rootPath: string;
  /** Git query and watcher identity, independent of the browsed folder. */
  gitRootPath?: string;
  /** Called when an unchanged file is selected (to open in editor) */
  onUnchangedFileSelect?: (path: string) => void;
  /** Currently selected file path (to show diff inline) */
  selectedFile: string | null;
  /** Callback to set the selected file */
  onFileSelect: (path: string | null) => void;
  /** A containing panel can keep recovery outside its body scroller. */
  onReadError?: (error: string | null, retry: () => void) => void;
  showHidden?: boolean;
}

type FileTreeProps = FileTreeSelectionProps & (
  | { showGitStatus: true; onChangedFileSelect: ChangedFileSelect }
  | { showGitStatus: false; onChangedFileSelect?: ChangedFileSelect }
);

export function FileTree(props: FileTreeProps) {
  return <RootedFileTree key={props.rootPath} {...props} />;
}

function RootedFileTree({
  rootPath,
  gitRootPath = rootPath,
  showGitStatus,
  onChangedFileSelect,
  onUnchangedFileSelect,
  selectedFile,
  onFileSelect,
  onReadError,
  showHidden = true,
}: FileTreeProps) {
  // Lifted from per-TreeNode state (issue #728) so the keyboard handler
  // can compute a stable visible-order index space without walking the DOM.
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const { root, rows: visible, retry } = useDirectoryListings({
    rootPath, watchPath: gitRootPath, expandedPaths, showHidden,
  });
  const errorState = root?.error ?? null;
  const retryRead = useCallback(() => retry(rootPath), [retry, rootPath]);
  useEffect(() => { onReadError?.(errorState, retryRead); }, [errorState, retryRead, onReadError]);
  useEffect(() => () => { onReadError?.(null, retryRead); }, [onReadError, retryRead]);
  const [active, setActive] = useState<{ key: string; index: number } | null>(null);
  const lastRow = Math.max(visible.length - 1, 0);
  const keptIndex = active ? visible.findIndex(row => row.key === active.key) : 0;
  const activeIndex = keptIndex >= 0 ? keptIndex : Math.min(active?.index ?? 0, lastRow);

  // Issue #2328: `files` is `null` until a status fetch succeeds, so an
  // unavailable or never-observed status resolves to "no badges" here. That is
  // deliberate — the tree annotates rows, it never asserts a repo is clean, so
  // withholding a badge cannot make a false claim. Surfaces that DO make such a
  // claim (ChangedFilesSection, the node header) render the unavailable state
  // explicitly instead.
  const { files: changedFiles, total: changedTotal, truncated: statusTruncated } = useChangedFiles(
    showGitStatus ? gitRootPath || null : null,
  );

  // Declared before `handleKeyDown` so the keyboard handler's closure can
  // read it on every render without tripping the TDZ (issue #728). Wrapped
  // in `useMemo` keyed on `changedFiles` so the downstream `useCallback`
  // (line 335) sees a stable reference; otherwise the inline construction makes
  // the deps list change on every render (issue #1542 — `exhaustive-deps`
  // would warn and any consumer re-running on identity churn would defeat
  // `changedFiles` deduplication in `pathInvalidatedCache.ts`). The `?? []`
  // for an unknown status lives INSIDE the callback for the same reason: a
  // fresh array on every render would defeat the memo it feeds.
  const gitStatusMap = useMemo(
    () => new Map((changedFiles ?? []).flatMap(s => {
      const path = gitRootPath === rootPath ? (s.project_path === undefined ? s.path : s.project_path) : s.path;
      return path === null ? [] : [[normalizePath(path), s] as const];
    })),
    [changedFiles, gitRootPath, rootPath],
  );

  const handleFileClick = useCallback(
    (path: string, relPath: string, isChanged: boolean) => {
      if (isChanged && onChangedFileSelect) {
        onFileSelect(path);
        onChangedFileSelect(path, relPath);
      } else if (onUnchangedFileSelect) {
        onUnchangedFileSelect(path);
      }
    },
    [onChangedFileSelect, onUnchangedFileSelect, onFileSelect]
  );

  const toggleExpanded = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const activateRow = useCallback((row: VisibleRow) => {
    if (row.kind === 'error') retry(row.parent);
    else if (row.kind === 'entry' && row.node.is_dir) toggleExpanded(row.node.path);
    else if (row.kind === 'entry') {
      const relPath = relativeToRoot(gitRootPath, row.node.path);
      const status = relPath != null ? gitStatusMap.get(relPath) : undefined;
      handleFileClick(row.node.path, status?.path ?? relPath ?? row.node.path, status !== undefined);
    }
  }, [retry, toggleExpanded, gitRootPath, gitStatusMap, handleFileClick]);

  const treeRef = useRef<HTMLDivElement>(null);
  const hasFocus = useRef(false);
  useLayoutEffect(() => {
    const row = visible[activeIndex];
    setActive(before => before && row && (before.key !== row.key || before.index !== activeIndex)
      ? { key: row.key, index: activeIndex }
      : before);
    const tree = treeRef.current;
    if (!hasFocus.current || !tree || tree.contains(document.activeElement)) return;
    tree.querySelectorAll<HTMLElement>('[role="treeitem"]')[activeIndex]?.focus();
  }, [visible, activeIndex]);

  // Sync the roving tabindex to whichever row currently holds focus.
  // Without this, focusing a non-active row via mouse click or tab leaves
  // `activeIndex` pointing at the old row — the next ArrowDown would jump
  // from the OLD activeIndex, not the row the user is actually on. This
  // mirrors how `useAriaMenu` keeps its menuitem index in step with focus.
  const handleFocus = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.getAttribute('role') !== 'treeitem') return;
    hasFocus.current = true;
    const root = treeRef.current;
    if (!root) return;
    const items = root.querySelectorAll<HTMLElement>('[role="treeitem"]');
    const idx = Array.from(items).indexOf(target);
    if (visible[idx]) setActive({ key: visible[idx].key, index: idx });
  }, [visible]);

  // WAI-ARIA tree keyboard contract (issue #728). Delegated on the tree
  // container so a single handler covers every row, regardless of how
  // many rows the flat render emits. Reads the actually-focused row on
  // entry — NOT `activeIndex` from state — because `setActiveIndex` from
  // a just-fired focus event hasn't propagated through React's batch
  // boundary by the time the next synchronous event (e.g. Enter right
  // after `element.focus()`) arrives.
  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (visible.length === 0) return;
      const root = treeRef.current;
      if (!root) return;

      const items = root.querySelectorAll<HTMLElement>('[role="treeitem"]');
      const focused = document.activeElement;
      let currentIndex = activeIndex;
      if (focused instanceof HTMLElement) {
        const idx = Array.from(items).indexOf(focused);
        if (idx >= 0) currentIndex = idx;
      }
      const current = visible[currentIndex];
      if (!current) return;

      let nextIndex: number | null = null;
      let action: 'expand' | 'collapse' | 'activate' | null = null;

      switch (e.key) {
        case 'ArrowDown':
          nextIndex = Math.min(currentIndex + 1, visible.length - 1);
          break;
        case 'ArrowUp':
          nextIndex = Math.max(currentIndex - 1, 0);
          break;
        case 'Home':
          nextIndex = 0;
          break;
        case 'End':
          nextIndex = visible.length - 1;
          break;
        case 'ArrowRight':
          if (current.kind === 'entry' && current.node.is_dir) {
            if (!expandedPaths.has(current.node.path)) {
              action = 'expand';
            } else {
              // Already open — ArrowRight descends to the first child.
              const childIdx = currentIndex + 1;
              if (childIdx < visible.length && visible[childIdx].depth === current.depth + 1) {
                nextIndex = childIdx;
              }
            }
          }
          break;
        case 'ArrowLeft':
          if (current.kind === 'entry' && current.node.is_dir && expandedPaths.has(current.node.path)) {
            action = 'collapse';
          } else {
            // Leaf or already-collapsed folder — ArrowLeft ascends to the
            // nearest visible ancestor.
            const parentDepth = current.depth - 1;
            for (let i = currentIndex - 1; i >= 0; i--) {
              if (visible[i].depth === parentDepth) {
                nextIndex = i;
                break;
              }
            }
          }
          break;
        case 'Enter':
        case ' ':
          action = 'activate';
          break;
        default:
          return;
      }

      e.preventDefault();
      if (action !== null) activateRow(current);
      if (nextIndex !== null && nextIndex !== currentIndex) {
        setActive({ key: visible[nextIndex].key, index: nextIndex });
        items[nextIndex]?.focus();
      }
    },
    [visible, activeIndex, expandedPaths, activateRow]
  );

  if (rootPath && !root) {
    return (
      <div className="flex items-center justify-center h-20">
        <LoadingState label="Loading files…" />
      </div>
    );
  }

  if (errorState) {
    if (onReadError) return null;
    return (
      <div role="alert" className="min-w-0 break-all px-3 py-4 text-status-error text-micro">
        <p className="line-clamp-3" title={errorState}>Error: {errorState}</p>
        <button type="button" onClick={retryRead} className="mt-2 block min-h-[24px] rounded-md border border-border-default px-2 text-text-primary hover:bg-bg-card-hover">Retry files</button>
      </div>
    );
  }

  if (visible.length === 0) {
    return (
      <div className="flex items-center justify-center h-20 text-text-muted text-micro">
        No files found
      </div>
    );
  }

  return (
    <>
    {showGitStatus && statusTruncated && changedFiles !== null && (
      <div className="px-3 py-1 text-text-muted text-micro">
        Status shown for the first {changedFiles.length} of {changedTotal} changed files.
      </div>
    )}
    <div
      ref={treeRef}
      role="tree"
      aria-label={rootPath ? `Files in ${rootPath}` : 'Files'}
      onKeyDown={handleKeyDown}
      onFocus={handleFocus}
      onBlur={() => { hasFocus.current = false; }}
      className="text-micro font-mono"
    >
      {visible.map((row, index) => {
        const isActive = index === activeIndex;
        if (row.kind !== 'entry') {
          return <PendingRow key={row.key} row={row} isActive={isActive} onActivate={activateRow} />;
        }
        const relPath = relativeToRoot(gitRootPath, row.node.path);
        return (
          <TreeRow
            key={row.key}
            row={row}
            expanded={expandedPaths.has(row.node.path)}
            isActive={isActive}
            isSelected={selectedFile === row.node.path}
            showGitStatus={showGitStatus}
            status={relPath != null ? gitStatusMap.get(relPath) : undefined}
            onActivate={activateRow}
          />
        );
      })}
    </div>
    </>
  );
}

/** Normalize separators to `/` and drop any trailing slash. */
function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** Path of `abs` relative to `root`, or null if `abs` is not under `root`. */
function relativeToRoot(root: string, abs: string): string | null {
  const nr = normalizePath(root);
  const na = normalizePath(abs);
  if (na === nr) return '';
  const prefix = nr + '/';
  return na.startsWith(prefix) ? na.slice(prefix.length) : null;
}

const rowClass = ({ isSelected = false, isInert = false } = {}) => `
        flex min-h-[24px] min-w-0 items-center gap-1 px-2 py-0.5 rounded-md outline-none
        ${isInert ? '' : 'cursor-pointer hover:bg-bg-card transition-colors'}
        focus-visible:ring-2 focus-visible:ring-accent-blue/60
        ${isSelected ? 'bg-bg-overlay' : ''}
      `;
const rowIndent = (depth: number) => ({ paddingLeft: `${depth * 16 + 8}px` });

function PendingRow({ row, isActive, onActivate }: {
  row: Exclude<VisibleRow, { kind: 'entry' }>;
  isActive: boolean;
  onActivate: (row: VisibleRow) => void;
}) {
  return (
    <div
      role="treeitem"
      aria-level={row.depth + 1}
      tabIndex={isActive ? 0 : -1}
      className={rowClass({ isInert: row.kind === 'loading' })}
      style={rowIndent(row.depth)}
      onClick={() => onActivate(row)}
    >
      <span className="w-3 h-3" />
      {row.kind === 'loading'
        ? <span className="text-text-muted">Loading…</span>
        : <span title={row.error} className="flex-1 min-w-0 truncate text-status-error">Retry: {row.error}</span>}
    </div>
  );
}

interface TreeRowProps {
  row: Extract<VisibleRow, { kind: 'entry' }>;
  expanded: boolean;
  isActive: boolean;
  isSelected: boolean;
  showGitStatus: boolean;
  status: GitStatus | undefined;
  onActivate: (row: VisibleRow) => void;
}

function TreeRow({
  row,
  expanded,
  isActive,
  isSelected,
  showGitStatus,
  status,
  onActivate,
}: TreeRowProps) {
  const node: FileNode = row.node;
  const meta = status && statusMeta(status.status);
  const kind = status && fileKindWord(status);
  return (
    <div
      role="treeitem"
      aria-level={row.depth + 1}
      // Only folder rows carry aria-expanded — it's invalid on leaf treeitems.
      aria-expanded={node.is_dir ? expanded : undefined}
      tabIndex={isActive ? 0 : -1}
      className={rowClass({ isSelected })}
      style={rowIndent(row.depth)}
      onClick={() => onActivate(row)}
    >
      {node.is_dir ? (
        <span
          className={`w-3 h-3 flex items-center justify-center text-text-muted transition-transform ${
            expanded ? 'rotate-90' : ''
          }`}
          // Decorative — the row itself owns expand on click. The
          // rotate-on-state is the cheapest way to flip the chevron
          // direction without swapping the SVG.
          data-testid={expanded ? 'folder-expanded' : 'folder-collapsed'}
        >
          <ChevronRightIcon className="w-3 h-3" />
        </span>
      ) : (
        <span className="w-3 h-3" />
      )}
      <span className="w-3 h-3 flex items-center justify-center text-text-muted">
        {node.is_dir ? (
          <FolderIcon className="w-3 h-3" />
        ) : (
          <FileIcon className="w-3 h-3" />
        )}
      </span>
      <span
        title={node.name}
        className={`flex-1 min-w-0 truncate ${
          node.is_dir ? 'text-text-secondary' : 'text-text-muted'
        }`}
      >
        {node.name}
      </span>
      {showGitStatus && meta && (
        <span
          className={`font-bold ${meta.color}`}
          title={kind ? `${meta.label}, ${kind}` : meta.label}
        >
          {meta.letter}
        </span>
      )}
    </div>
  );
}
