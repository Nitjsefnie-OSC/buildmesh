export type ContentId = string | null;

export type ReviewStatus = 'reviewed' | 'changed' | 'unchecked';

export type ChangesetMarks = ReadonlyMap<string, string>;

export const REVIEW_MARKS_STORAGE_KEY = 'buildmesh.review-marks.v1';

export const REVIEW_MARKS_LIMIT = 10_000;

export const localChangeset = (nodeId: number | null, rootPath: string) =>
  nodeId === null ? `head:${rootPath}` : `base:${nodeId}:${rootPath}`;

export const prChangeset = (meshId: number, prNumber: number) => `pr:${meshId}:${prNumber}`;

export function joinContentIds(ids: Array<string | null | undefined>): ContentId {
  return ids.length > 0 && ids.every(Boolean) ? ids.join('+') : null;
}

export function reviewStatus(mark: string | undefined, now: Array<ContentId | undefined>): ReviewStatus | null {
  if (mark === undefined) return null;
  const known = now.filter((id) => id !== undefined);
  if (known.length === 0) return 'unchecked';
  return known.every((id) => id === mark) ? 'reviewed' : 'changed';
}

export function withinLimit(marks: ReadonlyMap<string, ChangesetMarks>): ReadonlyMap<string, ChangesetMarks> {
  let count = 0;
  for (const files of marks.values()) count += files.size;
  const kept = new Map(marks);
  for (const [changeset, files] of marks) {
    if (count <= REVIEW_MARKS_LIMIT || kept.size === 1) break;
    kept.delete(changeset);
    count -= files.size;
  }
  return kept;
}

function isPairs<T>(value: unknown, isValue: (entry: unknown) => entry is T): value is Array<[string, T]> {
  return Array.isArray(value) && value.every((pair) =>
    Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && isValue(pair[1]));
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isMarks = (value: unknown): value is Array<[string, string]> => isPairs(value, isText);

export function loadReviewMarks(): ReadonlyMap<string, ChangesetMarks> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(REVIEW_MARKS_STORAGE_KEY) ?? '[]');
    if (!isPairs(saved, isMarks)) return new Map();
    return new Map(saved.map(([changeset, files]) => [changeset, new Map(files)]));
  } catch {
    return new Map();
  }
}

export function saveReviewMarks(marks: ReadonlyMap<string, ChangesetMarks>): void {
  try {
    localStorage.setItem(
      REVIEW_MARKS_STORAGE_KEY,
      JSON.stringify([...marks].map(([changeset, files]) => [changeset, [...files]])),
    );
  } catch {
  }
}
