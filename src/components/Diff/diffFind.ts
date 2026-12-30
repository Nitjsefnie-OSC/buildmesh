import type { DiffHunk } from '../../types/generated/DiffHunk';
import type { DiffLine } from '../../types/generated/DiffLine';
import { alignHunkRows } from './diffFormat';

export interface DiffFindSection {
  path: string;
  hunks: DiffHunk[] | null;
}

export interface DiffFindMatch {
  section: number;
  hunk: number;
  line: number;
  start: number;
  end: number;
}

export interface DiffFindAnchor extends DiffFindMatch {
  path: string;
}

export interface DiffFindReport {
  sections: DiffFindSection[];
  matches: DiffFindMatch[];
  index: number;
}

export function lineIndexes(hunk: DiffHunk): Map<DiffLine, number> {
  return new Map(hunk.lines.map((line, index) => [line, index]));
}

function readingOrder(hunk: DiffHunk, split: boolean): number[] {
  if (!split) return hunk.lines.map((_, index) => index);
  const indexes = lineIndexes(hunk);
  return alignHunkRows(hunk).flatMap((row) =>
    [row.old, row.new === row.old ? null : row.new]
      .flatMap((line) => (line === null ? [] : [indexes.get(line) ?? 0])),
  );
}

export function findDiffMatches(
  sections: DiffFindSection[],
  query: string,
  split: boolean,
): DiffFindMatch[] {
  if (query === '') return [];
  const pattern = new RegExp(query.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'giu');
  const matches: DiffFindMatch[] = [];
  sections.forEach(({ hunks }, section) => {
    hunks?.forEach((hunk, hunkIndex) => {
      for (const line of readingOrder(hunk, split)) {
        const { content, old_num, new_num } = hunk.lines[line];
        if (old_num === null && new_num === null) continue;
        for (const found of content.matchAll(pattern)) {
          matches.push({
            section,
            hunk: hunkIndex,
            line,
            start: found.index,
            end: found.index + found[0].length,
          });
        }
      }
    });
  });
  return matches;
}

function compareMatches(a: DiffFindMatch, b: DiffFindMatch): number {
  return a.section - b.section || a.hunk - b.hunk || a.line - b.line || a.start - b.start;
}

export function currentMatchIndex(
  sections: DiffFindSection[],
  matches: DiffFindMatch[],
  anchor: DiffFindAnchor | null,
): number {
  if (matches.length === 0) return -1;
  if (anchor === null || sections[anchor.section]?.path !== anchor.path) return 0;
  const same = matches.findIndex((match) => compareMatches(match, anchor) === 0);
  if (same >= 0) return same;
  return Math.max(0, matches.findIndex((match) => compareMatches(match, anchor) > 0));
}

export function diffFindStatus(query: string, report: DiffFindReport | null): string {
  if (query === '') return '';
  const unloaded = report?.sections.filter(({ hunks }) => hunks === null).length ?? 0;
  if (report === null || (unloaded > 0 && unloaded === report.sections.length)) {
    return 'Diff not loaded';
  }
  const scope = unloaded > 0 ? ' in the loaded part' : '';
  return report.matches.length === 0
    ? `No matches${scope}`
    : `${report.index + 1} of ${report.matches.length}${scope}`;
}
