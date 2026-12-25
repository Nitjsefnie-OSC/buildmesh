import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

test('every workflow installs the Rust version in rust-toolchain.toml', () => {
  const root = new URL('../../', import.meta.url);
  const channel = /^channel = "(\d+\.\d+\.\d+)"$/m.exec(readFileSync(new URL('rust-toolchain.toml', root), 'utf8'))?.[1];
  assert.ok(channel, 'rust-toolchain.toml pins an exact version');
  let installs = 0;
  for (const name of readdirSync(new URL('.github/workflows/', root))) {
    const lines = readFileSync(new URL(`.github/workflows/${name}`, root), 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!/uses: dtolnay\/rust-toolchain@/.test(line)) return;
      installs += 1;
      assert.equal(lines[index + 1]?.trim(), 'with:', `${name}:${index + 1}`);
      assert.equal(lines[index + 2]?.trim(), `toolchain: ${channel}`, `${name}:${index + 1}`);
    });
  }
  assert.ok(installs > 0);
});
