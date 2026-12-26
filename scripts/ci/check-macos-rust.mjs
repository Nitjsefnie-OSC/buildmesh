#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

const TARGET = 'aarch64-apple-darwin';
const COMPILER = `#!/bin/sh
while [ $# -gt 0 ]; do
  if [ "$1" = -o ]; then shift; : > "$1"; fi
  shift
done
`;
const ARCHIVER = `#!/bin/sh
for arg in "$@"; do
  case "$arg" in *.a) : > "$arg" ;; esac
done
`;

const stubs = mkdtempSync(path.join(tmpdir(), 'buildmesh-macos-cc-'));
try {
  const compiler = path.join(stubs, 'cc');
  const archiver = path.join(stubs, 'ar');
  writeFileSync(compiler, COMPILER, { mode: 0o755 });
  writeFileSync(archiver, ARCHIVER, { mode: 0o755 });
  const suffix = TARGET.replaceAll('-', '_');
  const result = spawnSync('cargo', ['clippy', '--locked', '--all-targets', '--target', TARGET, '--', '-D', 'warnings'], {
    cwd: 'src-tauri',
    env: {
      ...process.env,
      [`CC_${suffix}`]: compiler,
      [`CXX_${suffix}`]: compiler,
      [`AR_${suffix}`]: archiver,
    },
    stdio: 'inherit',
  });
  if (result.error) console.error(`::error::cargo could not start: ${result.error.message}`);
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(stubs, { recursive: true, force: true });
}
