import type { DiffHunk } from '../types/generated/DiffHunk';

export function hunkPlace(hunk: DiffHunk): string {
  const added = hunk.lines.flatMap((line) => (line.line_type === 'add' ? [line.new_num ?? 0] : []));
  if (added.length > 0) {
    const [first, last] = [added[0], added[added.length - 1]];
    return first === last ? `line ${first}` : `lines ${first}-${last}`;
  }
  const removed = hunk.lines.findIndex((line) => line.line_type === 'remove');
  const above = hunk.lines.slice(0, removed).reverse().find((line) => line.new_num !== null);
  return above ? `after line ${above.new_num}` : 'at the start of the file';
}

export function revertNote(path: string, place: string | null): string {
  if (place === null) return `The user reverted your changes to \`${path}\`. Do not reintroduce them.`;
  return `The user reverted your change to \`${path}\`, ${place}. Do not reintroduce it.`;
}
