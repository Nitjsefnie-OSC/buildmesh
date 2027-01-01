import type { AgentNode } from '../types/generated/AgentNode';
import type { CommentSide } from '../types/generated/CommentSide';
import type { DiffHunk } from '../types/generated/DiffHunk';
import type { DiffLine } from '../types/generated/DiffLine';

export interface CommentRange {
  side: CommentSide;
  start: number;
  end: number;
  quote: string[];
}

export interface ShownPlace {
  hunk: number;
  first: number;
  last: number;
}

const numberOn = (line: DiffLine, side: CommentSide) => (side === 'old' ? line.old_num : line.new_num);
const shownText = (line: DiffLine) => line.content.replace(/[\r\n]+$/, '');

export function commentLabel(line: DiffLine, removedLines: boolean): string | undefined {
  if (line.new_num !== null) return `Comment on line ${line.new_num}`;
  return removedLines && line.old_num !== null ? `Comment on removed line ${line.old_num}` : undefined;
}

export function rangeBetween(hunk: DiffHunk, from: number, to: number): CommentRange {
  const first = Math.min(from, to);
  const side = hunk.lines[first].line_type === 'remove' ? 'old' : 'new';
  const lines = hunk.lines.slice(first, Math.max(from, to) + 1).filter((line) => numberOn(line, side) !== null);
  return {
    side,
    start: numberOn(lines[0], side) ?? 0,
    end: numberOn(lines[lines.length - 1], side) ?? 0,
    quote: lines.map(shownText),
  };
}

export function findShown(hunks: DiffHunk[], { side, start, end, quote }: CommentRange): ShownPlace | null {
  for (const [hunk, { lines }] of hunks.entries()) {
    const found = lines.flatMap((line, index) => {
      const number = numberOn(line, side);
      return number !== null && number >= start && number <= end ? [index] : [];
    });
    if (found.length > 0 && found.length === quote.length
      && found.every((index, at) => shownText(lines[index]) === quote[at])) {
      return { hunk, first: found[0], last: found[found.length - 1] };
    }
  }
  return null;
}

export function reviewBlocked(node: Pick<AgentNode, 'status' | 'lifecycle'>): string | null {
  if (node.status === 'running' || node.status === 'pending' || node.status === 'spawning') {
    return 'The agent is in the middle of a turn.';
  }
  const waitingOn = node.status === 'awaiting_input' ? node.lifecycle?.kind : undefined;
  if (waitingOn === 'permission_requested') return 'The agent is waiting on a permission request.';
  if (waitingOn === 'question_requested') return 'The agent is waiting for an answer to its question.';
  return null;
}
