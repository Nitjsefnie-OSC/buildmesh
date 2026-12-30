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
    listing: object,
    paths: string[],
    load: (paths: string[]) => Promise<Record<string, string>>,
  ) => Promise<void>;
}

interface ContentCheck {
  listing: object;
  asked: Set<string>;
  waiting: Set<string>;
}

const checks = new Map<string, ContentCheck>();
const watchers = new Map<string, number>();

export function watchContent(changeset: string): () => void {
  watchers.set(changeset, (watchers.get(changeset) ?? 0) + 1);
  return () => {
    const left = (watchers.get(changeset) ?? 1) - 1;
    if (left > 0) {
      watchers.set(changeset, left);
      return;
    }
    watchers.delete(changeset);
    checks.delete(changeset);
  };
}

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
    if (marks.has(changeset)) {
      const ids = new Map(contentIds.get(changeset));
      if (contentId === null) ids.delete(path);
      else ids.set(path, contentId);
      contentIds.set(changeset, ids);
    }
    checks.get(changeset)?.asked.delete(path);
    checks.get(changeset)?.waiting.delete(path);
    for (const key of [...checks.keys()]) if (!marks.has(key)) checks.delete(key);
    set({ marks, contentIds });
    saveReviewMarks(marks);
  },

  checkContent: async (changeset, listing, paths, load) => {
    const previous = checks.get(changeset);
    const asked = new Set(previous?.listing === listing ? previous.asked : []);
    const unasked = paths.filter((path) => !asked.has(path));
    if (unasked.length === 0) return;
    for (const path of unasked) asked.add(path);
    const waiting = new Set([...previous?.waiting ?? [], ...unasked]);
    const check = { listing, asked, waiting };
    checks.set(changeset, check);
    const found = await load([...waiting]).then((ids) => new Map(Object.entries(ids)), () => null);
    if (checks.get(changeset) !== check) return;
    const ids = new Map(get().contentIds.get(changeset));
    for (const path of waiting) {
      if (found === null) {
        ids.delete(path);
        asked.delete(path);
      } else {
        ids.set(path, found.get(path) ?? null);
      }
    }
    waiting.clear();
    set({ contentIds: new Map(get().contentIds).set(changeset, ids) });
  },
}));
