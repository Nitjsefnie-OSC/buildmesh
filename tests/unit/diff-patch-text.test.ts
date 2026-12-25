import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, lstatSync, readlinkSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildDiffClipboardText } from '../../src/components/Diff/diffPatchText';
import type { DiffHunk, DiffLine, FileDiff } from '../../src/lib/tauri';

const NO_EOL = '<no eol>';

function hunk(oldStart: number, newStart: number, rows: string[]): DiffHunk {
  let oldNum = oldStart;
  let newNum = newStart;
  const lines: DiffLine[] = rows.map((row) => {
    const noEol = row.endsWith(NO_EOL);
    const text = noEol ? row.slice(1, -NO_EOL.length) : row.slice(1);
    const cr = text.endsWith('\r');
    const content = cr ? text.slice(0, -1) : text;
    const ending = { ...(cr ? { cr } : {}), ...(noEol ? { no_eol: noEol } : {}) };
    if (row[0] === '+') return { line_type: 'add', content, old_num: null, new_num: newNum++, ...ending };
    if (row[0] === '-') return { line_type: 'remove', content, old_num: oldNum++, new_num: null, ...ending };
    return { line_type: 'context', content, old_num: oldNum++, new_num: newNum++, ...ending };
  });
  return {
    old_start: oldStart,
    old_lines: rows.filter((row) => row[0] !== '+').length,
    new_start: newStart,
    new_lines: rows.filter((row) => row[0] !== '-').length,
    old_highlighted: '',
    new_highlighted: '',
    lines,
    lines_highlighted: [],
  };
}

function file(path: string, status: string, hunks: DiffHunk[], oldPath: string | null = null): FileDiff {
  return {
    path, status, hunks, old_path: oldPath,
    additions: 0, deletions: 0, binary: false, large: false, old_bytes: 0, new_bytes: 0,
  };
}

describe('buildDiffClipboardText', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  function applyTo(files: Record<string, string>, diff: FileDiff): string {
    dir = mkdtempSync(join(tmpdir(), 'bm-patch-'));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '-'], {
      cwd: dir,
      input: buildDiffClipboardText(diff.path, [diff]),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return dir;
  }

  it('produces a patch git applies to a modified file with two hunks', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const root = applyTo({ 'dir with space/ünï file.txt': `${before.join('\n')}\n` },
      file('dir with space/ünï file.txt', 'modified', [
        hunk(1, 1, [' line 1', '-line 2', '+LINE 2', '+extra', ' line 3', ' line 4', ' line 5']),
        hunk(15, 16, [' line 15', ' line 16', ' line 17', '-line 18', ' line 19', ' line 20']),
      ]));
    const after = readFileSync(join(root, 'dir with space/ünï file.txt'), 'utf8').split('\n');
    expect(after.slice(0, 4)).toEqual(['line 1', 'LINE 2', 'extra', 'line 3']);
    expect(after).not.toContain('line 18');
  });

  it('produces patches git applies for new, deleted and renamed files', () => {
    let root = applyTo({}, file('new.txt', 'untracked', [hunk(0, 1, ['+a', '+b'])]));
    expect(readFileSync(join(root, 'new.txt'), 'utf8')).toBe('a\nb\n');
    rmSync(root, { recursive: true, force: true });

    root = applyTo({ 'gone.txt': 'a\n' }, file('gone.txt', 'deleted', [hunk(1, 0, ['-a'])]));
    expect(existsSync(join(root, 'gone.txt'))).toBe(false);
    rmSync(root, { recursive: true, force: true });

    root = applyTo({ 'old.txt': 'a\nb\n' },
      file('moved.txt', 'renamed', [hunk(1, 1, [' a', '-b', '+c'])], 'old.txt'));
    expect(readFileSync(join(root, 'moved.txt'), 'utf8')).toBe('a\nc\n');
  });

  it.skipIf(process.platform === 'win32')('produces patches git applies to symlinks', () => {
    const link = (status: string, rows: string[]) => ({
      ...file('latest', status, [hunk(1, 1, rows.map((row) => `${row}${NO_EOL}`))]),
      symlink: true,
    });
    const apply = (cwd: string, files: FileDiff[]) =>
      execFileSync('git', ['apply', '-'], {
        cwd, input: buildDiffClipboardText('latest', files), stdio: ['pipe', 'pipe', 'pipe'],
      });
    const target = (cwd: string) =>
      lstatSync(join(cwd, 'latest')).isSymbolicLink() ? readlinkSync(join(cwd, 'latest')) : 'not a symlink';

    for (const status of ['untracked', 'added']) {
      const root = applyTo({}, link(status, ['+releases/v1']));
      expect(target(root)).toBe('releases/v1');
      rmSync(root, { recursive: true, force: true });
    }

    dir = mkdtempSync(join(tmpdir(), 'bm-patch-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    symlinkSync('releases/v1', join(dir, 'latest'));
    apply(dir, [link('modified', ['-releases/v1', '+releases/v2'])]);
    expect(target(dir)).toBe('releases/v2');

    expect(buildDiffClipboardText('latest', [link('deleted', ['-releases/v2'])]))
      .toContain('deleted file mode 120000\n');
    apply(dir, [link('deleted', ['-releases/v2'])]);
    expect(lstatSync(join(dir, 'latest'), { throwIfNoEntry: false })).toBeUndefined();

    writeFileSync(join(dir, 'latest'), 'text\n');
    apply(dir, [file('latest', 'deleted', [hunk(1, 0, ['-text'])]), link('added', ['+releases/v3'])]);
    expect(target(dir)).toBe('releases/v3');
  });

  it('produces patches git applies to an added and a removed submodule', () => {
    const commit = '3f1c0a7be2d94c5586a1f0e7b9d2c4a683157e90';
    const submodule = (status: string, sign: string): FileDiff => ({
      ...file('vendor', status, [hunk(1, 1, [`${sign}Subproject commit ${commit}`])]),
      submodule: true,
    });
    const root = mkdtempSync(join(tmpdir(), 'bm-patch-'));
    dir = root;
    const git = (args: string[], input?: string) =>
      execFileSync('git', args, { cwd: root, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    git(['init', '-q']);
    const applyToIndex = (diff: FileDiff) => {
      git(['apply', '--cached', '-'], buildDiffClipboardText(diff.path, [diff]));
      return git(['ls-files', '--stage']);
    };

    expect(applyToIndex(submodule('added', '+'))).toBe(`160000 ${commit} 0\tvendor\n`);
    expect(applyToIndex(submodule('deleted', '-'))).toBe('');
  });

  it.skipIf(process.platform === 'win32')('quotes names git would otherwise misread', () => {
    const name = 'a "b"\\c\td\u0001.txt';
    const root = applyTo({ [name]: 'a\n' }, file(name, 'modified', [hunk(1, 1, ['-a', '+z'])]));
    expect(readFileSync(join(root, name), 'utf8')).toBe('z\n');
  });

  it('applies to a file with Windows line endings', () => {
    const root = applyTo({ 'crlf.txt': 'a\r\nb\r\n' },
      file('crlf.txt', 'modified', [hunk(1, 1, [' a\r', '-b\r', '+c\r'])]));
    expect(readFileSync(join(root, 'crlf.txt'), 'utf8')).toBe('a\r\nc\r\n');
  });

  it('applies to a file with no final newline', () => {
    const root = applyTo({ 'bare.txt': 'a\nb' },
      file('bare.txt', 'modified', [hunk(1, 1, ['-a', '+z', ` b${NO_EOL}`])]));
    expect(readFileSync(join(root, 'bare.txt'), 'utf8')).toBe('z\nb');
  });

  it.each([
    ['a final newline added', 'a\nb', [' a', `-b${NO_EOL}`, '+b'], 'a\nb\n'],
    ['a final newline removed', 'a\nb\n', [' a', '-b', `+b${NO_EOL}`], 'a\nb'],
    ['a line appended after an unterminated last line', 'a\nb', [' a', `-b${NO_EOL}`, '+b', '+c'], 'a\nb\nc\n'],
    ['a last line dropped before an unterminated end', 'a\nb\nc\n', [' a', '-b', `+b${NO_EOL}`, '-c'], 'a\nb'],
    ['mixed line endings', 'a\r\nb\nc\r\n', [' a\r', '-b', '+B\r', ' c\r'], 'a\r\nB\r\nc\r\n'],
    ['a last line that ends in a bare carriage return', 'a\nb\r', ['-a', '+z', ` b\r${NO_EOL}`], 'z\nb\r'],
  ])('applies to a file with %s', (_name, before, rows, after) => {
    const root = applyTo({ 'ends.txt': before }, file('ends.txt', 'modified', [hunk(1, 1, rows)]));
    expect(readFileSync(join(root, 'ends.txt'), 'utf8')).toBe(after);
  });
});
