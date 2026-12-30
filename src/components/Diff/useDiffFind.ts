import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type RefObject,
} from 'react';
import type { DiffHunk } from '../../types/generated/DiffHunk';
import {
  currentMatchIndex,
  findDiffMatches,
  type DiffFindAnchor,
  type DiffFindMatch,
  type DiffFindReport,
  type DiffFindSection,
} from './diffFind';
import './diffFind.css';

export interface DiffFindRequest {
  query: string;
  anchor: DiffFindAnchor | null;
  jump: number;
  report: (report: DiffFindReport | null) => void;
}

export const DiffFindContext = createContext<DiffFindRequest | null>(null);

export interface DiffFindView {
  matchesByHunk: Map<string, DiffFindMatch[]>;
  current: DiffFindMatch | null;
  jumpPending: () => boolean;
  takeJump: () => boolean;
}

const NO_MATCHES: DiffFindMatch[] = [];
const MATCH_HIGHLIGHT = 'diff-find';
const CURRENT_HIGHLIGHT = 'diff-find-current';

export function useDiffFind(sections: DiffFindSection[], split: boolean): DiffFindView | null {
  const request = useContext(DiffFindContext);
  const query = request?.query ?? '';
  const anchor = request?.anchor ?? null;
  const report = request?.report;
  const jumpKey = `${request?.jump}:${split}`;
  const takenJump = useRef<string | null>(null);

  const matches = useMemo(() => findDiffMatches(sections, query, split), [sections, query, split]);
  const index = useMemo(
    () => currentMatchIndex(sections, matches, anchor),
    [sections, matches, anchor],
  );

  useLayoutEffect(() => {
    if (!report) return;
    report({ sections, matches, index });
    return () => report(null);
  }, [report, sections, matches, index]);

  const jumpPending = useCallback(() => takenJump.current !== jumpKey, [jumpKey]);
  const takeJump = useCallback(() => {
    const pending = takenJump.current !== jumpKey;
    takenJump.current = jumpKey;
    return pending;
  }, [jumpKey]);

  useLayoutEffect(() => {
    if (query !== '' && matches.length === 0) takeJump();
  }, [query, matches, takeJump]);

  return useMemo(() => {
    if (query === '') return null;
    const matchesByHunk = new Map<string, DiffFindMatch[]>();
    for (const match of matches) {
      const key = `${match.section}:${match.hunk}`;
      const group = matchesByHunk.get(key);
      if (group) group.push(match);
      else matchesByHunk.set(key, [match]);
    }
    return { matchesByHunk, current: matches[index] ?? null, jumpPending, takeJump };
  }, [query, matches, index, jumpPending, takeJump]);
}

export function canHighlight(): boolean {
  return typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && 'highlights' in CSS;
}

function namedHighlight(name: string, priority: number): Highlight {
  let highlight = CSS.highlights.get(name);
  if (!highlight) {
    highlight = new Highlight();
    highlight.priority = priority;
    CSS.highlights.set(name, highlight);
  }
  return highlight;
}

function textRange(element: HTMLElement, start: number, end: number): Range | null {
  const range = document.createRange();
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (!started && start < offset + length) {
      range.setStart(node, start - offset);
      started = true;
    }
    if (started && end <= offset + length) {
      range.setEnd(node, end - offset);
      return range;
    }
    offset += length;
  }
  return null;
}

function scrollToMatch(element: HTMLElement, range: Range): void {
  element.scrollIntoView?.({ block: 'center' });
  const box = element.getBoundingClientRect();
  const match = range.getBoundingClientRect();
  if (match.left < box.left || match.right > box.right) {
    element.scrollLeft += match.left - box.left - element.clientWidth / 3;
  }
}

export function useHunkFind(
  rows: RefObject<HTMLElement | null>,
  hunk: DiffHunk,
  visible: number,
  find: DiffFindView | null | undefined,
  key: string,
): void {
  const matches = find?.matchesByHunk.get(key) ?? NO_MATCHES;
  const current = matches.find((match) => match === find?.current) ?? null;
  const takeJump = find?.takeJump;

  useLayoutEffect(() => {
    if (!rows.current || matches.length === 0) return;
    const lines = new Map<string, HTMLElement[]>();
    for (const element of rows.current.querySelectorAll<HTMLElement>('[data-diff-line]')) {
      const line = element.dataset.diffLine ?? '';
      lines.set(line, [...(lines.get(line) ?? []), element]);
    }
    const drawn = matches.flatMap((match) =>
      (lines.get(String(match.line)) ?? []).flatMap((element) => {
        const range = textRange(element, match.start, match.end);
        return range ? [{ match, element, range }] : [];
      }),
    );
    if (drawn.some(({ match }) => match === current) && takeJump?.()) {
      for (const { match, element, range } of drawn) {
        if (match === current) scrollToMatch(element, range);
      }
    }
    if (!canHighlight()) return;
    const painted = drawn.map(({ match, range }) => ({
      range,
      highlight: match === current
        ? namedHighlight(CURRENT_HIGHLIGHT, 1)
        : namedHighlight(MATCH_HIGHLIGHT, 0),
    }));
    for (const { highlight, range } of painted) highlight.add(range);
    return () => {
      for (const { highlight, range } of painted) highlight.delete(range);
    };
  }, [rows, hunk, visible, matches, current, takeJump]);
}
