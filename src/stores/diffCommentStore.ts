import { create } from 'zustand';
import type { CommentRange } from '../lib/diffComments';

export interface OpenComment extends CommentRange {
  body: string;
  error: string | null;
}

export interface WaitingReview {
  rootPath: string;
  ids: number[];
}

interface DiffCommentState {
  open: Readonly<Record<string, OpenComment>>;
  texts: Readonly<Record<string, string>>;
  notes: Readonly<Record<number, string>>;
  waiting: Readonly<Record<number, WaitingReview>>;
  setOpen: (key: string, comment: OpenComment | null) => void;
  setText: (key: string, text: string | null) => void;
  setNote: (nodeId: number, note: string | null) => void;
  setWaiting: (nodeId: number, review: WaitingReview | null) => void;
  dropWaiting: (nodeId: number, id: number) => void;
}

function put<T>(record: Readonly<Record<PropertyKey, T>>, key: PropertyKey, value: T | null): Record<PropertyKey, T> {
  const { [key]: _previous, ...rest } = record;
  return value === null ? rest : { ...rest, [key]: value };
}

export const openCommentKey = (nodeId: number, path: string): string => `${nodeId}\n${path}`;

export const useDiffCommentStore = create<DiffCommentState>((set) => ({
  open: {},
  texts: {},
  notes: {},
  waiting: {},
  setOpen: (key, comment) => set(({ open }) => ({ open: put(open, key, comment) })),
  setText: (key, text) => set(({ texts }) => ({ texts: put(texts, key, text) })),
  setNote: (nodeId, note) => set(({ notes }) => ({ notes: put(notes, nodeId, note) })),
  setWaiting: (nodeId, review) => set(({ waiting }) => ({ waiting: put(waiting, nodeId, review) })),
  dropWaiting: (nodeId, id) => set(({ waiting }) => {
    const review: WaitingReview | undefined = waiting[nodeId];
    if (review === undefined) return {};
    const ids = review.ids.filter((waitingId) => waitingId !== id);
    return { waiting: put(waiting, nodeId, ids.length > 0 ? { ...review, ids } : null) };
  }),
}));
