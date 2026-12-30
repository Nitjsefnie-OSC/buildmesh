import { create } from 'zustand';
import {
  loadReviewMarks, saveReviewMarks, withinLimit, type ChangesetMarks, type ContentId,
} from '../lib/reviewMarks';

interface ReviewMarksState {
  marks: ReadonlyMap<string, ChangesetMarks>;
  contentIds: ReadonlyMap<string, ReadonlyMap<string, ContentId>>;
  setMark: (changeset: string, path: string, contentId: ContentId) => void;
  checkContent: (
    changeset: string,
    paths: string[],
    load: (paths: string[]) => Promise<Record<string, string>>,
  ) => Promise<void>;
}

let checks = 0;
const latestCheck = new Map<string, number>();

export const useReviewMarksStore = create<ReviewMarksState>((set, get) => ({
  marks: loadReviewMarks(),
  contentIds: new Map(),

  setMark: (changeset, path, contentId) => {
    const files = new Map(get().marks.get(changeset));
    if (contentId === null) files.delete(path);
    else files.set(path, contentId);
    const next = new Map(get().marks);
    next.delete(changeset);
    if (files.size > 0) next.set(changeset, files);
    const marks = withinLimit(next);
    const contentIds = new Map([...get().contentIds].filter(([key]) => marks.has(key)));
    if (contentId !== null) contentIds.set(changeset, new Map(contentIds.get(changeset)).set(path, contentId));
    set({ marks, contentIds });
    saveReviewMarks(marks);
  },

  checkContent: async (changeset, paths, load) => {
    const check = ++checks;
    latestCheck.set(changeset, check);
    const found = await load(paths).then((ids) => new Map(Object.entries(ids)), () => null);
    if (latestCheck.get(changeset) !== check) return;
    latestCheck.delete(changeset);
    const ids = new Map(get().contentIds.get(changeset));
    for (const path of paths) {
      if (found === null) ids.delete(path);
      else ids.set(path, found.get(path) ?? null);
    }
    set({ contentIds: new Map(get().contentIds).set(changeset, ids) });
  },
}));
