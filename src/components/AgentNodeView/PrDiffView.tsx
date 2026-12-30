
import { formatError } from '../../lib/errorUtils';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getPrFiles, type PrFileEntry } from '../../lib/tauri';
import { FeedCompletenessNote } from '../Probe/FeedCompletenessNote';
import type { GitHubPageCompleteness } from '../../types/generated/GitHubPageCompleteness';
import { useUIStore, type PrDiffContext } from '../../stores/uiStore';
import { changedFileKey, fileDiffStatusMeta } from '../../lib/status';
import { splitPath, parsePatchIntoHunks } from '../Diff/diffFormat';
import { HunkBlock } from '../Diff/Diff';
import { useDiffFind, type DiffFindView } from '../Diff/useDiffFind';
import type { DiffFindSection } from '../Diff/diffFind';
import { LoadingState } from '../shared/Spinner';
import { PathFilter } from '../shared/PathFilter';
import { changesetPathCount, filterChangesetFiles, type ChangesetFile } from '../../lib/changesetNavigation';
import { useChangesetReview, type ChangesetReview } from '../../hooks/useChangesetReview';
import { joinContentIds, prChangeset, type ContentId } from '../../lib/reviewMarks';
import { ReviewMark, ReviewProgress } from '../shared/ReviewProgress';
import { ChangesetNavigation } from './ChangesetNavigation';

interface PrDiffViewProps {
  diff: PrDiffContext;
}

export function PrDiffView({ diff }: PrDiffViewProps) {
  const openDiff = useUIStore((s) => s.openDiff);
  const prNumber = diff.prNumber;

  // Issue #1242: every hook below runs unconditionally, regardless of
  // `prNumber`. The earlier shape had an early `return` for the
  // prNumber-undefined case BEFORE the hook declarations, which is a
  // Rules-of-Hooks violation — React records the hook count per fiber
  // and a later render that calls a different number of hooks throws
  // "Rendered more hooks than during the previous render" and trips the
  // workspace-wide ErrorBoundary. Today the placeholder text stays put
  // for any mounted overlay that ever sees prNumber===undefined (a
  // malformed `openDiff({source:'pr'})`, or a future refactor that
  // flips the lens), so the defensive guard must live BELOW the hooks
  // and decide what to *render*, not whether to *run*.

  const [files, setFiles] = useState<PrFileEntry[] | null>(null);
  // Issue #2024 rank 6 — a PR with more changed files than one page holds
  // must not render as a whole diff, so the truncation rides with the list.
  const [completeness, setCompleteness] =
    useState<GitHubPageCompleteness | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const navigationFiles = useMemo(() => files?.map(toChangesetFile) ?? null, [files]);
  const contentIds = useMemo(() => prContentIds(files ?? []), [files]);
  const review = useChangesetReview(
    prNumber === undefined ? null : prChangeset(diff.meshId, prNumber), navigationFiles, contentIds,
  );

  // Monotonic token — identical pattern to CenterDiffOverlay.
  // A rapid `setActiveDiffFile` switch (e.g. list → file) must not let an
  // older fetch's resolution overwrite the new state.
  const reqId = useRef(0);

  const fetchFiles = useCallback(() => {
    // Defensive: callers should only mount us with `source === 'pr'`,
    // but a missing prNumber is a programming error worth surfacing
    // instead of silently rendering empty state. No-op the fetch — the
    // placeholder JSX below explains why — rather than throwing into a
    // then/catch that would mask the real problem.
    if (prNumber === undefined) return;
    const myId = ++reqId.current;
    setFiles(null);
    setError(null);
    getPrFiles(diff.meshId, prNumber)
      .then((result) => {
        if (reqId.current !== myId) return;
        setFiles(result.items);
        setCompleteness(result.completeness);
      })
      .catch((e) => {
        if (reqId.current !== myId) return;
        setError(formatError(e));
      });
  }, [diff.meshId, prNumber]);

  useEffect(() => {
    fetchFiles();
  }, [fetchFiles]);

  // Now — and only now — is it safe to short-circuit on prNumber===undefined.
  // The hooks above have already run, so this branch renders the
  // placeholder without changing the fiber's hook count for the next
  // render.
  if (prNumber === undefined) {
    return (
      <div className="h-full flex items-center justify-center text-accent-red text-micro px-3 text-center">
        PR diff opened without a prNumber
      </div>
    );
  }

  if (error) {
    return (
      <div className="h-full flex items-center justify-center text-accent-red text-micro px-3 text-center">
        {error}
      </div>
    );
  }
  if (files === null) {
    return (
      <div className="h-full flex items-center justify-center">
        <LoadingState label="Loading PR…" />
      </div>
    );
  }

  const openFile = (filename: string) =>
    openDiff({ ...diff, view: 'pr-file', filePath: filename });

  // ----- List view -------------------------------------------------------
  if (diff.view === 'pr-list') {
    if (files.length === 0) {
      return (
        <div className="h-full flex items-center justify-center text-text-muted text-micro">
          No files changed in this PR
        </div>
      );
    }
    return (
      <div>
        <FeedCompletenessNote completeness={completeness} label="changed files" />
        <PrFileList
          files={files}
          prNumber={prNumber}
          onSelectFile={openFile}
          query={query}
          onQueryChange={setQuery}
          review={review}
          partial={completeness !== null && !completeness.complete}
        />
      </div>
    );
  }

  // ----- File view -------------------------------------------------------
  return (
    <ChangesetNavigation
      files={navigationFiles}
      windowNote={completeness && !completeness.complete ? partialListNote(completeness) : null}
      error={null}
      currentPath={diff.filePath}
      onSelectFile={openFile}
      query={query}
      onQueryChange={setQuery}
      review={review}
      contentId={contentIds.get(diff.filePath)}
      noContentReason={contentIds.has(diff.filePath)
        ? 'GitHub sent no content hash for this file'
        : 'The file is not in this pull request'}
    >
      <PrFilePatches files={files} path={diff.filePath} />
    </ChangesetNavigation>
  );
}

function PrFilePatches({ files, path }: { files: PrFileEntry[]; path: string }) {
  const patches = useMemo(() => files.filter((file) => file.filename === path), [files, path]);
  const sections = useMemo<DiffFindSection[]>(
    () => patches.map(({ patch }) => ({
      path,
      hunks: patch === '' ? null : parsePatchIntoHunks(patch),
    })),
    [patches, path],
  );
  const find = useDiffFind(sections, false);
  if (patches.length === 0) {
    return (
      <div className="h-full flex items-center justify-center text-text-muted text-micro px-3 text-center">
        File {path} not in this PR
      </div>
    );
  }
  return (
    <div className="h-full flex flex-col">
      {patches.map((file, section) => (
        <PrPatch
          key={prFileKey(file)}
          file={file}
          hunks={sections[section].hunks}
          section={section}
          find={find}
        />
      ))}
    </div>
  );
}

function prContentIds(files: PrFileEntry[]): ReadonlyMap<string, ContentId> {
  const ids = new Map<string, Array<string | null>>();
  for (const { filename, content_id } of files) ids.set(filename, [...ids.get(filename) ?? [], content_id]);
  return new Map([...ids].map(([path, entries]) => [path, joinContentIds(entries)]));
}

function toChangesetFile(file: PrFileEntry): ChangesetFile {
  return {
    path: file.filename,
    previous_path: file.previous_filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
  };
}

function partialListNote({ returned, reported_total }: GitHubPageCompleteness): string {
  return reported_total === null
    ? `Showing the first ${returned}; more files may exist`
    : `Showing ${returned} of ${reported_total}`;
}

function prFileKey(file: PrFileEntry): string {
  return changedFileKey({ path: file.filename, status: file.status });
}

/** PR file list — the overlay's "list view" mode. Each row mirrors the
 *  sticky-header card style of the existing `<FileDiffCard>` so users
 *  recognise it from the review tab. Click drills in. */
function PrFileList({
  files,
  prNumber,
  onSelectFile,
  query,
  onQueryChange,
  review,
  partial,
}: {
  files: PrFileEntry[];
  prNumber: number;
  onSelectFile: (filename: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  review: ChangesetReview;
  partial: boolean;
}) {
  const entries = useMemo(() => files.map((file) => ({ ...toChangesetFile(file), entry: file })), [files]);
  const visible = useMemo(
    () => review.remaining(filterChangesetFiles(entries, query)),
    [entries, query, review],
  );
  const totals = files.reduce(
    (acc, f) => ({
      additions: acc.additions + f.additions,
      deletions: acc.deletions + f.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
  const fileCount = changesetPathCount(entries);
  return (
    <div className="min-h-0">
      {/* Summary bar — same shape as the Agent Changes list's. "vs base" would be
       *  a lie here (we're diffing head against the PR's base, but
       *  "vs base" overloads the term with the local merge-base meaning);
       *  "PR #N" is unambiguous and matches the chip users clicked. */}
      <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 px-3 py-1.5 bg-bg-overlay border-b border-border-subtle text-micro">
        <span className="text-text-secondary font-medium">
          {fileCount} {fileCount === 1 ? 'file' : 'files'} in PR #{prNumber}
        </span>
        {totals.additions > 0 && (
          <span className="text-accent-green font-mono">+{totals.additions}</span>
        )}
        {totals.deletions > 0 && (
          <span className="text-accent-red font-mono">-{totals.deletions}</span>
        )}
        <span
          className="ml-auto text-text-muted"
          title="Files changed in this pull request"
        >
          PR diff
        </span>
        <div className="w-full">
          <PathFilter query={query} onQueryChange={onQueryChange} matching={changesetPathCount(visible)} total={fileCount} />
          <ReviewProgress review={review} partial={partial} />
        </div>
      </div>

      {visible.length === 0 && (
        <p className="px-3 py-2 text-micro text-text-muted italic">
          {review.remainingOnly && query.trim() === '' ? 'Every file is reviewed' : 'No files match this filter'}
        </p>
      )}
      <div>
        {visible.map(({ entry: file }) => {
          const meta = fileDiffStatusMeta(file.status);
          const { dir, name } = splitPath(file.filename);
          return (
            <button
              key={prFileKey(file)}
              type="button"
              onClick={() => onSelectFile(file.filename)}
              className="w-full flex items-center gap-2 px-3 py-1.5 bg-bg-surface hover:bg-bg-card transition-colors text-left border-b border-border-subtle"
            >
              <span className={`font-bold w-3 flex-shrink-0 ${meta.color}`} title={meta.label}>
                {meta.letter}
              </span>
              <span className="flex-1 truncate font-mono text-micro min-w-0">
                {file.previous_filename && file.previous_filename !== file.filename && (
                  <span className="text-text-secondary">
                    {file.previous_filename} <span aria-hidden="true">→</span>{' '}
                  </span>
                )}
                <span className="text-text-secondary">{dir}</span>
                <span className="text-text-primary">{name}</span>
              </span>
              {file.additions > 0 && (
                <span className="text-accent-green flex-shrink-0 font-mono text-micro">
                  +{file.additions}
                </span>
              )}
              {file.deletions > 0 && (
                <span className="text-accent-red flex-shrink-0 font-mono text-micro">
                  -{file.deletions}
                </span>
              )}
              <ReviewMark status={review.statusOf(file.filename)} />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function explainMissingPatch(file: PrFileEntry): string {
  if (file.additions + file.deletions > 0) {
    return 'Diff not available — GitHub did not send it for this file.';
  }
  if (file.status === 'renamed') {
    return file.previous_filename
      ? `Renamed from ${file.previous_filename} — no text lines changed.`
      : 'Renamed — no text lines changed.';
  }
  return 'GitHub sent no text diff for this file. It may be binary or empty, or only its mode changed.';
}

/** Single-file patch view — line-by-line +/−/context rendering of
 *  GitHub's unified diff text. Issue #725: the body now flows through the
 *  shared `<HunkBlock>` from `<Diff>`, so PR diffs pick up the canonical
 *  `w-10` gutters and `/15` accent-fill opacity the desktop review surface
 *  uses (the previous bespoke renderer used just a `w-4` marker column). */
function PrPatch({
  file,
  hunks,
  section,
  find,
}: {
  file: PrFileEntry;
  hunks: DiffFindSection['hunks'];
  section: number;
  find: DiffFindView | null;
}) {
  if (hunks === null) {
    return (
      <div className="h-full flex items-center justify-center text-text-muted text-micro italic px-3 text-center wrap-anywhere">
        {explainMissingPatch(file)}
      </div>
    );
  }

  return (
    <div className="font-mono text-micro leading-5">
      {hunks.map((hunk, i) => (
        <HunkBlock
          key={i}
          hunk={hunk}
          last={i === hunks.length - 1}
          find={find}
          findKey={`${section}:${i}`}
        />
      ))}
    </div>
  );
}
