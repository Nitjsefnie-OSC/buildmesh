import { changesetPathCount, type ChangesetFile } from '../../lib/changesetNavigation';
import { fileDiffStatusMeta, fileKindWord } from '../../lib/status';
import { LoadingState } from '../shared/Spinner';
import { ChangedFileList } from '../shared/ChangedFileList';
import { PathFilter } from '../shared/PathFilter';
import { splitPath } from '../Diff/diffFormat';
import type { ChangesetReview } from '../../hooks/useChangesetReview';
import type { ReviewStatus } from '../../lib/reviewMarks';
import { ReviewMark, ReviewProgress, reviewWords } from '../shared/ReviewProgress';

const ROW_HEIGHT = 26;

export interface DiffFileNavDrawerProps {
  files: ChangesetFile[] | null;
  visibleFiles: ChangesetFile[];
  windowNote: string | null;
  error: string | null;
  onRetry?: () => void;
  /** Currently-viewed file path — highlighted in the list so the user
   *  can see at a glance which file the diff body is rendering. */
  currentFilePath: string;
  /** Called when the user clicks a row. The parent updates
   *  `activeDiffFile` in the UI store so the diff body re-fetches. */
  onSelectFile: (path: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  review?: ChangesetReview;
}

export function DiffFileNavDrawer({
  files,
  visibleFiles,
  windowNote,
  error,
  onRetry,
  currentFilePath,
  onSelectFile,
  query,
  onQueryChange,
  review,
}: DiffFileNavDrawerProps) {
  return (
    <aside
      data-testid="diff-file-nav"
      aria-label="Changed files in this changeset"
      className="w-64 shrink-0 border-r border-border-subtle bg-bg-surface flex flex-col min-h-0"
    >
      <div className="px-3 py-2 border-b border-border-subtle text-micro uppercase tracking-wide text-text-muted font-medium">
        Changed files
        {windowNote && (
          <span className="block normal-case tracking-normal text-text-muted">
            {windowNote}
          </span>
        )}
      </div>
      {files !== null && files.length > 0 && (
        <div className="shrink-0 border-b border-border-subtle px-3 py-1.5">
          <PathFilter
            query={query}
            onQueryChange={onQueryChange}
            matching={changesetPathCount(visibleFiles)}
            total={changesetPathCount(files)}
          />
          {review && <ReviewProgress review={review} partial={windowNote !== null} />}
        </div>
      )}
      {error && (
        <div
          role="alert"
          data-testid="diff-file-nav-error"
          className="shrink-0 px-3 py-2 text-micro text-accent-red wrap-anywhere"
        >
          {error}
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="mt-2 block min-h-[24px] rounded-md border border-border-default px-2 text-text-primary hover:bg-bg-card-hover"
            >
              Retry files
            </button>
          )}
        </div>
      )}
      {files === null ? (
        !error && (
          <div className="flex items-center justify-center py-6">
            <LoadingState label="Loading files…" />
          </div>
        )
      ) : visibleFiles.length === 0 ? (
        <div
          data-testid="diff-file-nav-empty"
          className="px-3 py-2 text-micro text-text-muted italic"
        >
          {emptyText(files.length === 0, query, review?.remainingOnly ?? false)}
        </div>
      ) : (
        <ChangedFileList
          files={visibleFiles}
          estimatedRowHeight={ROW_HEIGHT}
          selectedPath={currentFilePath}
          resetKey={`${query}|${review?.remainingOnly ?? false}`}
          className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden"
          spacerTag="ul"
          rowTag="li"
          renderRow={(file) => (
            <DrawerRow
              file={file}
              isCurrent={file.path === currentFilePath}
              status={review?.statusOf(file.path) ?? null}
              onSelect={() => onSelectFile(file.path)}
            />
          )}
        />
      )}
    </aside>
  );
}

function emptyText(unchanged: boolean, query: string, remainingOnly: boolean): string {
  if (unchanged) return 'No changes';
  return remainingOnly && query.trim() === '' ? 'Every file is reviewed' : 'No files match this filter';
}

/** One file row in the drawer. The badge reuses the shared
 *  `fileDiffStatusMeta` so the M/A/D colour scheme matches the file
 *  cards in the diff body and the Probe's Project Files tree. */
function DrawerRow({
  file,
  isCurrent,
  status,
  onSelect,
}: {
  file: ChangesetFile;
  isCurrent: boolean;
  status: ReviewStatus | null;
  onSelect: () => void;
}) {
  const meta = fileDiffStatusMeta(file.status);
  const kind = fileKindWord(file);
  const { dir, name } = splitPath(file.path);
  const moved = file.previous_path && file.previous_path !== file.path ? file.previous_path : null;
  const words = reviewWords(status);
  const counts = `${kind ?? `+${file.additions}, -${file.deletions}`}${words ? `, ${words}` : ''}`;
  return (
    <button
      type="button"
      onClick={onSelect}
      data-testid="diff-file-nav-row"
      data-path={file.path}
      aria-current={isCurrent ? 'true' : undefined}
      aria-label={`${file.path} (${meta.label}${moved ? ` from ${moved}` : ''}, ${counts})`}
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
      <span
        dir="rtl"
        className="flex-1 truncate min-w-0 text-left"
        title={moved ? `${moved} → ${file.path}` : file.path}
      >
        <bdi dir="ltr">
          {dir && <span className="text-text-muted">{dir}</span>}
          <span className="text-text-primary">{name}</span>
        </bdi>
      </span>
      {kind && <span className="text-text-muted flex-shrink-0">{kind}</span>}
      {!kind && file.additions > 0 && (
        <span className="text-accent-green flex-shrink-0">+{file.additions}</span>
      )}
      {!kind && file.deletions > 0 && (
        <span className="text-accent-red flex-shrink-0">-{file.deletions}</span>
      )}
      <ReviewMark status={status} />
    </button>
  );
}
