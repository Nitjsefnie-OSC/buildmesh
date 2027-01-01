import {
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type { DiffHunk } from '../../types/generated/DiffHunk';
import { commentLabel, type ShownPlace } from '../../lib/diffComments';

export interface LineComments {
  path: string;
  removedLines: boolean;
  selected: ShownPlace | null;
  lastHunk: number;
  lastLineIn: (hunk: number) => number;
  open: (hunk: DiffHunk, from: number, to: number) => void;
  below: (hunk: number, line: number, leave: () => void) => ReactNode;
}

export interface RowComment {
  commentLabel?: string;
  tabStop?: boolean;
  selected?: boolean;
}

interface HunkComments {
  atLeast: number;
  row: (line: number) => RowComment;
  below: (line: number) => ReactNode;
  events: {
    onClick?: (event: MouseEvent<HTMLElement>) => void;
    onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
    onBlur?: (event: FocusEvent<HTMLElement>) => void;
  };
}

const NO_ROW: RowComment = {};
const NO_COMMENTS: HunkComments = { atLeast: 0, row: () => NO_ROW, below: () => null, events: {} };

function lineAt(target: EventTarget): number | null {
  const button = target instanceof Element ? target.closest<HTMLElement>('[data-comment-line]') : null;
  return button ? Number(button.dataset.commentLine) : null;
}

export function useHunkComments(
  rows: RefObject<HTMLElement | null>,
  hunk: DiffHunk,
  index: number,
  comments: LineComments | undefined,
): HunkComments {
  const [range, setRange] = useState<{ anchor: number; head: number } | null>(null);
  const wantsBox = useRef(false);

  useLayoutEffect(() => {
    if (!wantsBox.current) return;
    const box = rows.current?.querySelector<HTMLElement>('[data-comment-box="new"]');
    if (!box) return;
    wantsBox.current = false;
    box.focus();
  });

  if (comments === undefined) return NO_COMMENTS;

  const open = comments.selected?.hunk === index ? comments.selected : null;
  const focusLine = (line: number) =>
    rows.current?.querySelector<HTMLElement>(`[data-comment-line="${line}"]`)?.focus();
  const collapse = () => setRange((now) => now && { anchor: now.head, head: now.head });
  const openBox = (from: number, to: number) => {
    setRange({ anchor: from, head: to });
    wantsBox.current = true;
    comments.open(hunk, from, to);
  };
  const leave = () => {
    collapse();
    focusLine(open?.last ?? range?.head ?? 0);
  };

  const first = hunk.lines.findIndex((line) => commentLabel(line, comments.removedLines) !== undefined);
  const head = range !== null && range.head < hunk.lines.length ? range.head : first;
  const shown = open
    ?? (range && range.anchor !== range.head
      ? { first: Math.min(range.anchor, range.head), last: Math.max(range.anchor, range.head) }
      : null);

  return {
    atLeast: comments.lastLineIn(index) + 1,
    row: (line) => ({
      commentLabel: commentLabel(hunk.lines[line], comments.removedLines),
      tabStop: line === head,
      selected: shown !== null && line >= shown.first && line <= shown.last,
    }),
    below: (line) => comments.below(index, line, leave),
    events: {
      onClick: (event) => {
        const line = lineAt(event.target);
        if (line === null) return;
        const anchor = range?.anchor ?? open?.first;
        openBox(event.shiftKey && anchor !== undefined ? anchor : line, line);
      },
      onKeyDown: (event) => {
        const line = lineAt(event.target);
        if (line === null || event.ctrlKey || event.metaKey || event.altKey) return;
        const anchor = range?.head === line ? range.anchor : line;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openBox(anchor, line);
          return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const lines = [...rows.current?.querySelectorAll<HTMLElement>('[data-comment-line]') ?? []]
          .map((button) => Number(button.dataset.commentLine))
          .sort((a, b) => a - b);
        const next = lines[lines.indexOf(line) + (event.key === 'ArrowDown' ? 1 : -1)];
        if (next === undefined) return;
        setRange({ anchor: event.shiftKey ? anchor : next, head: next });
        focusLine(next);
      },
      onBlur: (event) => {
        if (range && range.anchor !== range.head && !event.currentTarget.contains(event.relatedTarget)) collapse();
      },
    },
  };
}
