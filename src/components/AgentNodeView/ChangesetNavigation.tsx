import { useMemo, useState, type ReactNode } from 'react';
import {
  changesetStep,
  filterChangesetFiles,
  type ChangesetFile,
  type ChangesetStep,
} from '../../lib/changesetNavigation';
import { DiffFileNavDrawer } from './DiffFileNavDrawer';

export interface ChangesetNavigationProps {
  files: ChangesetFile[] | null;
  windowNote: string | null;
  error: string | null;
  onRetry?: () => void;
  currentPath: string;
  onSelectFile: (path: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  children: ReactNode;
}

export function ChangesetNavigation({
  files,
  windowNote,
  error,
  onRetry,
  currentPath,
  onSelectFile,
  query,
  onQueryChange,
  children,
}: ChangesetNavigationProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const visible = useMemo(() => filterChangesetFiles(files ?? [], query), [files, query]);
  const step = useMemo(
    () => changesetStep(files ?? [], visible, currentPath),
    [files, visible, currentPath],
  );
  const filtered = query.trim() !== '';

  return (
    <div className="h-full flex min-h-0">
      {drawerOpen && (
        <DiffFileNavDrawer
          files={files}
          visibleFiles={visible}
          windowNote={windowNote}
          error={error}
          onRetry={onRetry}
          currentFilePath={currentPath}
          onSelectFile={onSelectFile}
          query={query}
          onQueryChange={onQueryChange}
        />
      )}
      <div className="flex-1 min-w-0 flex flex-col min-h-0">
        <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-border-subtle bg-bg-surface shrink-0">
          <button
            type="button"
            data-testid="diff-file-nav-toggle"
            onClick={() => setDrawerOpen((open) => !open)}
            aria-pressed={drawerOpen}
            aria-label={drawerOpen ? 'Hide file navigation' : 'Show file navigation'}
            className="inline-flex min-h-[24px] items-center gap-1 px-2 py-0.5 rounded-md text-micro text-text-secondary hover:text-accent-cyan hover:bg-bg-card transition-colors border border-border-subtle"
          >
            {drawerOpen ? '◂ Hide files' : '▸ Show files'}
          </button>
          <StepButton direction="previous" target={step.previous} filtered={filtered} onSelectFile={onSelectFile} />
          <StepButton direction="next" target={step.next} filtered={filtered} onSelectFile={onSelectFile} />
          <span role="status" data-testid="changeset-position" className="text-micro text-text-secondary">
            {files === null
              ? (error ? 'File list unavailable' : '')
              : positionText(step, filtered, files.some((file) => file.path === currentPath), windowNote !== null)}
            {files !== null && error !== null && (
              <>
                {' · '}
                <span title={error} className="text-status-warning">List refresh failed</span>
              </>
            )}
          </span>
        </div>
        <div key={currentPath} className="flex-1 min-h-0 overflow-auto">
          {children}
        </div>
      </div>
    </div>
  );
}

function positionText(step: ChangesetStep, filtered: boolean, listed: boolean, partial: boolean): string {
  const count = `${step.count}${partial ? ' loaded' : ''}`;
  if (filtered) {
    if (step.index >= 0) return `${step.index + 1} of ${step.count} matching`;
    return `${listed ? 'Not in this filter' : 'Not in the file list'} · ${step.count} matching`;
  }
  if (step.index >= 0) return `${step.index + 1} of ${count}`;
  return step.count === 0 ? 'No changed files' : `Not in the file list · ${count}`;
}

function StepButton({
  direction,
  target,
  filtered,
  onSelectFile,
}: {
  direction: 'previous' | 'next';
  target: string | null;
  filtered: boolean;
  onSelectFile: (path: string) => void;
}) {
  const label = `${direction === 'previous' ? 'Previous' : 'Next'} ${filtered ? 'matching file' : 'file'}`;
  return (
    <button
      type="button"
      data-testid={`changeset-${direction}`}
      aria-label={label}
      aria-disabled={target === null}
      title={target === null ? `No ${label.toLowerCase()}` : `${label}: ${target}`}
      onClick={() => {
        if (target !== null) onSelectFile(target);
      }}
      className={`inline-flex min-h-[24px] min-w-[24px] items-center justify-center rounded-md border border-border-subtle px-2 text-micro transition-colors ${
        target === null
          ? 'cursor-default text-text-muted'
          : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'
      }`}
    >
      {direction === 'previous' ? 'Previous' : 'Next'}
    </button>
  );
}
