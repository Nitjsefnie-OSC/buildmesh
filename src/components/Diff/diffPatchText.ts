import type { FileDiff } from '../../lib/tauri/git';

function escapeGitPathChar(char: string): string {
  if (char === '"' || char === '\\') return `\\${char}`;
  const code = char.charCodeAt(0);
  const isAsciiControl = code < 0x20 || code === 0x7f;
  return isAsciiControl ? `\\${code.toString(8).padStart(3, '0')}` : char;
}

function gitPath(prefix: string, path: string): string {
  const full = `${prefix}${path}`;
  const escaped = Array.from(full, escapeGitPathChar).join('');
  return escaped === full ? full : `"${escaped}"`;
}

function headerName(prefix: string, path: string): string {
  const name = gitPath(prefix, path);
  return name.includes(' ') && !name.startsWith('"') ? `${name}\t` : name;
}

function filePatchLines(f: FileDiff): string[] {
  const oldPath = f.old_path ?? f.path;
  const isNew = f.status === 'added' || f.status === 'untracked';
  const isDeleted = f.status === 'deleted';
  const mode = f.symlink ? '120000' : f.submodule ? '160000' : '100644';
  const lines = [`diff --git ${gitPath('a/', oldPath)} ${gitPath('b/', f.path)}`];
  if (isNew) lines.push(`new file mode ${mode}`);
  if (isDeleted) lines.push(`deleted file mode ${mode}`);
  if (oldPath !== f.path) {
    lines.push(`rename from ${gitPath('', oldPath)}`, `rename to ${gitPath('', f.path)}`);
  }
  if (f.large) {
    lines.push(`(large file: full diff not loaded; ${f.old_bytes} -> ${f.new_bytes} bytes)`);
  }
  if (f.binary) {
    lines.push(`Binary files ${isNew ? '/dev/null' : gitPath('a/', oldPath)} and ${isDeleted ? '/dev/null' : gitPath('b/', f.path)} differ`);
  }
  if (f.hunks.length > 0) {
    lines.push(`--- ${isNew ? '/dev/null' : headerName('a/', oldPath)}`);
    lines.push(`+++ ${isDeleted ? '/dev/null' : headerName('b/', f.path)}`);
  }
  for (const h of f.hunks) {
    lines.push(`@@ -${h.old_start},${h.old_lines} +${h.new_start},${h.new_lines} @@`);
    for (const l of h.lines) {
      const marker = l.line_type === 'add' ? '+' : l.line_type === 'remove' ? '-' : ' ';
      lines.push(`${marker}${l.content}${l.cr ? '\r' : ''}`);
      if (l.no_eol) lines.push('\\ No newline at end of file');
    }
  }
  return lines;
}

export function buildDiffClipboardText(filePath: string, files: FileDiff[] | null): string {
  if (!files || files.length === 0) {
    return `diff --git a/${filePath} b/${filePath}\n(no diff data loaded)`;
  }
  return `${files.flatMap(filePatchLines).join('\n')}\n`;
}
