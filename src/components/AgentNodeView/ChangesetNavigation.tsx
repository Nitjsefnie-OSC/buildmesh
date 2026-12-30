import { useMemo, useState, type ReactNode } from 'react';
import {
  changesetStep,
  filterChangesetFiles,
  type ChangesetFile,
  type ChangesetStep,
} from '../../lib/changesetNavigation';
import type { ChangesetReview } from '../../hooks/useChangesetReview';
import type { ContentId } from '../../lib/reviewMarks';
import { reviewCount } from '../shared/ReviewProgress';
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
  review: ChangesetReview;
  contentId: ContentId | undefined;
  noContentReason: string;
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
  review,
  contentId,
  noContentReason,
  children,
}: ChangesetNavigationProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const visible = useMemo(
    () => review.remaining(filterChangesetFiles(files ?? [], query)),
    [files, query, review],
  );
  const step = useMemo(
    () => changesetStep(files ?? [], visible, currentPath),
    [files, visible, currentPath],
  );
  const filtered = query.trim() !== '' || review.remainingOnly;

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
          review={review}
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
          <MarkReviewedButton
            review={review}
            path={currentPath}
            contentId={contentId}
            noContentReason={noContentReason}
          />
          <span role="status" data-testid="review-status" className="text-micro text-text-secondary">
            {review.statusOf(currentPath) === 'changed' && 'Changed since review'}
            {review.statusOf(currentPath) === 'changed' && review.started && ' · '}
            {review.started && reviewCount(review, windowNote !== null)}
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

function MarkReviewedButton({
  review,
  path,
  contentId,
  noContentReason,
}: {
  review: ChangesetReview;
  path: string;
  contentId: ContentId | undefined;
  noContentReason: string;
}) {
  const reviewed = review.statusOf(path) === 'reviewed';
  const available = reviewed || Boolean(contentId);
  return (
    <button
      type="button"
      data-testid="mark-reviewed"
      aria-label="Mark reviewed"
      aria-pressed={reviewed}
      aria-disabled={!available}
      title={available ? 'Only you see this mark. It ends when the file changes.' : noContentReason}
      onClick={() => {
        if (reviewed) review.mark(path, null);
        else if (contentId) review.mark(path, contentId);
      }}
      className={`inline-flex min-h-[24px] items-center gap-1 rounded-md border border-border-subtle px-2 text-micro transition-colors ${
        available
          ? 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'
          : 'cursor-default text-text-muted'
      }`}
    >
      {reviewed && <span aria-hidden="true" className="text-accent-green">✓</span>}
      {reviewed ? 'Reviewed' : 'Mark reviewed'}
    </button>
  );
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
