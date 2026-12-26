import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const source = readFileSync(new URL('../../scripts/ci/macos-bin/hdiutil', import.meta.url), 'utf8');
const skip = process.platform === 'win32';

function shim(...args) {
  const dir = mkdtempSync(path.join(tmpdir(), 'buildmesh-hdiutil-'));
  try {
    const real = path.join(dir, 'real');
    const script = path.join(dir, 'hdiutil');
    const recorder = (prefix) => `#!/bin/bash\nprintf '%s\\n' "${prefix}$(IFS='|'; echo "$*")" >> '${dir}/calls'\n`;
    writeFileSync(real, recorder(''), { mode: 0o755 });
    writeFileSync(path.join(dir, 'ditto'), recorder('ditto|'), { mode: 0o755 });
    assert.match(source, /^real=\/usr\/bin\/hdiutil$/m);
    writeFileSync(script, source.replace('real=/usr/bin/hdiutil', `real='${real}'`), { mode: 0o755 });
    mkdirSync(path.join(dir, 'My App.app/Contents'), { recursive: true });
    mkdirSync(path.join(dir, 'plain'));
    const { status, stderr } = spawnSync(script, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` } });
    const log = path.join(dir, 'calls');
    return { status, stderr, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the create call from bundle_dmg.sh copies the app into the volume root and forces the detach', { skip }, () => {
  const { status, stderr, calls } = shim('create', '-srcfolder', 'My App.app', '-volname', 'Buildmesh', '-fs', 'HFS+', '-fsargs', '-c c=64,a=16,e=16', '-format', 'UDRW', 'rw.dmg');
  assert.equal(status, 0, stderr);
  assert.match(calls[0], /^create\|-size\|\d+m\|-fs\|HFS\+\|-volname\|Buildmesh\|-type\|UDIF\|rw\.dmg$/);
  const volume = calls[1].match(/^attach\|-readwrite\|.*\|-mountpoint\|([^|]+)\|rw\.dmg$/)?.[1];
  assert.ok(volume, calls[1]);
  assert.deepEqual(calls.slice(2), [`ditto|My App.app|${volume}/My App.app`, `detach|-force|${volume}`]);
});

test('a create call the shim does not understand fails instead of changing the image', { skip }, () => {
  for (const args of [['-size', '20m'], ['-fs', 'APFS'], ['-format', 'UDZO'], ['-srcfolder', 'plain']]) {
    const { status, calls } = shim('create', '-srcfolder', 'My App.app', '-volname', 'V', ...args, 'rw.dmg');
    assert.equal(status, 2, args.join(' '));
    assert.deepEqual(calls, []);
  }
});

test('detach is forced and every other command passes through', { skip }, () => {
  assert.deepEqual(shim('detach', '/dev/disk2').calls, ['detach|-force|/dev/disk2']);
  assert.deepEqual(shim('attach', '-nobrowse', 'rw.dmg').calls, ['attach|-nobrowse|rw.dmg']);
});
