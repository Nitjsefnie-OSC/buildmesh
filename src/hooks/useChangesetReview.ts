import { useEffect, useMemo, useState } from 'react';
import { changesetPathCount, type ChangesetFile } from '../lib/changesetNavigation';
import { localChangeset, reviewStatus, type ContentId, type ReviewStatus } from '../lib/reviewMarks';
import { diffContentIds } from '../lib/tauri/git';
import { useReviewMarksStore, watchContent } from '../stores/reviewMarksStore';

export interface OpenContent {
  path: string;
  id: ContentId | undefined;
}

export interface ChangesetReview {
  statusOf: (path: string) => ReviewStatus | null;
  mark: (path: string, contentId: ContentId) => void;
  started: boolean;
  reviewed: number;
  total: number;
  remainingOnly: boolean;
  setRemainingOnly: (remainingOnly: boolean) => void;
  remaining: <T extends ChangesetFile>(files: T[]) => T[];
}

export function useChangesetReview(
  changeset: string | null,
  files: ChangesetFile[] | null,
  contentIds: ReadonlyMap<string, ContentId> | undefined,
  open?: OpenContent,
): ChangesetReview {
  const marks = useReviewMarksStore((state) => changeset === null ? undefined : state.marks.get(changeset));
  const setMark = useReviewMarksStore((state) => state.setMark);
  const [remainingWanted, setRemainingOnly] = useState(false);
  const openPath = open?.path;
  const openId = open?.id;

  return useMemo(() => {
    const statusOf = (path: string) =>
      reviewStatus(marks?.get(path), [contentIds?.get(path), path === openPath ? openId : undefined]);
    const paths = [...new Set((files ?? []).map((file) => file.path))];
    const started = paths.some((path) => marks?.has(path));
    const remainingOnly = remainingWanted && started;
    return {
      statusOf,
      mark: (path, contentId) => {
        if (changeset !== null) setMark(changeset, path, contentId);
      },
      started,
      reviewed: paths.filter((path) => statusOf(path) === 'reviewed').length,
      total: changesetPathCount(files ?? []),
      remainingOnly,
      setRemainingOnly,
      remaining: (list) => remainingOnly ? list.filter((file) => statusOf(file.path) !== 'reviewed') : list,
    };
  }, [changeset, files, contentIds, marks, openPath, openId, remainingWanted, setMark]);
}

export function useLocalChangesetReview(
  nodeId: number | null,
  rootPath: string,
  files: ChangesetFile[] | null,
  listError: Error | null,
  open?: OpenContent,
): ChangesetReview {
  const changeset = localChangeset(nodeId, rootPath);
  const marks = useReviewMarksStore((state) => state.marks.get(changeset));
  const contentIds = useReviewMarksStore((state) => state.contentIds.get(changeset));
  const checkContent = useReviewMarksStore((state) => state.checkContent);

  useEffect(() => watchContent(changeset), [changeset]);

  useEffect(() => {
    const paths = [...new Set((files ?? []).map((file) => file.path))].filter((path) => marks?.has(path));
    const listing = listError ?? files;
    if (listing === null || paths.length === 0) return;
    void checkContent(changeset, listing, paths, (marked) => diffContentIds(nodeId, rootPath, marked));
  }, [changeset, checkContent, files, listError, marks, nodeId, rootPath]);

  return useChangesetReview(changeset, files, contentIds, open);
}
