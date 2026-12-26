import { useState } from 'react';
import { useChangedFiles } from '../../hooks/useChangedFiles';
import { fileDiffStatusMeta } from '../../lib/status';
import { ChangedFileRow } from './ChangedFileRow';
import { ChangedFileList } from '../shared/ChangedFileList';
import { formatError } from '../../lib/errorUtils';

const ROW_HEIGHT = 20;

const LIST_MAX_HEIGHT = 'max-h-64';

/** Lucide chevron-right, rotated 90° when the section is expanded.
 *  Matches the FileTree rows' chevron — keeps the probe body's expand
 *  affordance uniform (one SVG glyph, one rotation rule). */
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

interface ChangedFilesSectionProps {
  /** Repo root whose uncommitted changes we list. */
  rootPath: string;
  /** Currently open diff path, to highlight the active row. */
  selectedFile: string | null;
  /** Called with the file's path relative to the repo root. The destination
   *  loads the diff, so the click is answered at once. */
  onChangedFileSelect: (path: string) => void;
}

export function ChangedFilesSection({
  rootPath,
  selectedFile,
  onChangedFileSelect,
}: ChangedFilesSectionProps) {
  // Shared git-status cache: dedupes the fetch with FileTree / useMeshGitStatus
  // and refreshes on GIT_CHANGED (the old hand-rolled fetch did neither — it
  // went stale until remount). Issue #2328: the hook now reports the three
  // outcomes separately instead of collapsing "nothing known" into `[]`, so a
  // failed status fetch can no longer render as a confident "No changes".
  const { files, total, truncated, loading, error, stale, refresh } = useChangedFiles(rootPath || null);
  const [expanded, setExpanded] = useState(true);

  return (
    <div className="border-b border-border-subtle">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-1 px-2 py-1.5 text-micro font-medium text-text-secondary hover:bg-bg-card transition-colors"
      >
        <span
          className={`w-3 h-3 flex items-center justify-center text-text-muted transition-transform ${
            expanded ? 'rotate-90' : ''
          }`}
        >
          <ChevronRightIcon className="w-3 h-3" />
        </span>
        <span className="flex-1 text-left">Changed Files</span>
        {/* Never print a count the app has not observed. `files === null`
            means no successful status has ever landed for this path, so the
            header shows an em dash instead of an authoritative-looking 0. */}
        <span
          className="text-text-muted text-micro"
          data-testid="changed-files-count"
          title={
            files === null
              ? 'Change status unavailable'
              : stale
                ? 'Last known change count — the latest refresh failed'
                : truncated
                  ? `Showing the first ${files.length} of ${total} changed files`
                  : undefined
          }
        >
          {files === null ? '—' : truncated ? `${files.length}/${total}` : files.length}
        </span>
      </button>
      {expanded && (
        <div className="pb-1">
          {truncated && files !== null && (
            <div className="px-3 py-1.5 text-text-muted text-micro">
              Showing the first {files.length} of {total} changed files.
            </div>
          )}
          {/* Last known rows are still useful after a background refresh
              fails, but they must not read as current. The label plus Retry
              lives here rather than in the toast stream so it stays attached
              to the list it describes. */}
          {error && stale && (
            <div role="alert" className="px-3 py-1.5 text-micro text-status-error">
              <p className="break-all">
                {formatError(error)} — showing last known changes.
              </p>
              <button
                type="button"
                disabled={loading}
                onClick={refresh}
                className="mt-1 min-h-[24px] rounded-md border border-border-default px-2 text-text-primary hover:bg-bg-card-hover disabled:opacity-60"
              >
                Retry
              </button>
            </div>
          )}
          {loading && files === null ? (
            <div className="px-3 py-1.5 text-text-muted text-micro">Loading…</div>
          ) : files === null ? (
            <div role="alert" className="px-3 py-1.5 text-micro">
              <p className="break-all text-status-error">
                {error
                  ? `${formatError(error)} — changes unavailable.`
                  : 'Change status is unavailable.'}
              </p>
              <button
                type="button"
                disabled={loading}
                onClick={refresh}
                className="mt-1 min-h-[24px] rounded-md border border-border-default px-2 text-text-primary hover:bg-bg-card-hover disabled:opacity-60"
              >
                Retry
              </button>
            </div>
          ) : files.length === 0 ? (
            <div className="px-3 py-1.5 text-text-muted text-micro">No changes</div>
          ) : (
            <ChangedFileList
              files={files}
              estimatedRowHeight={ROW_HEIGHT}
              selectedPath={selectedFile}
              resetKey={rootPath}
              className={`${LIST_MAX_HEIGHT} min-h-0 overflow-y-auto overflow-x-hidden`}
              renderRow={(file) => {
                const meta = fileDiffStatusMeta(file.status);
                return (
                  <button
                    onClick={() => onChangedFileSelect(file.path)}
                    title={file.path}
                    className={`
                      w-full flex items-center gap-2 px-2 py-0.5 text-micro font-mono text-left
                      hover:bg-bg-card transition-colors
                      ${selectedFile === file.path ? 'bg-bg-overlay' : ''}
                    `}
                    style={{ paddingLeft: 20 }}
                  >
                    <ChangedFileRow file={file} meta={meta} />
                  </button>
                );
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}
