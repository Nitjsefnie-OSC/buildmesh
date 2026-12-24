import type { GitStatus } from '../../lib/tauri';
import { fileKindWord, type FileDiffStatusMeta } from '../../lib/status';

interface ChangedFileRowProps {
  /** One uncommitted file, as `get_git_status` reports it. */
  file: GitStatus;
  /** `fileDiffStatusMeta(file.status)` — the caller owns it so this stays a
   *  pure span sequence and the row wrapper stays at the call site
   *  (issue #2406). */
  meta: FileDiffStatusMeta;
}

export function ChangedFileRow({ file, meta }: ChangedFileRowProps) {
  const kind = fileKindWord(file);
  return (
    <>
      <span className={`font-bold w-3 flex-shrink-0 ${meta.color}`} title={meta.label}>
        {meta.letter}
      </span>
      <span className="flex-1 truncate text-text-secondary">{file.path}</span>
      {kind ? (
        <span className="text-text-muted flex-shrink-0">{kind}</span>
      ) : (
        <>
          <span className="text-accent-green flex-shrink-0">+{file.additions}</span>
          <span className="text-accent-red flex-shrink-0">-{file.deletions}</span>
        </>
      )}
    </>
  );
}
