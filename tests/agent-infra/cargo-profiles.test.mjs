import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const manifest = fs.readFileSync(path.join(process.cwd(), 'src-tauri', 'Cargo.toml'), 'utf8');

function profileSection(name) {
  const lines = manifest.split(/\r?\n/);
  const start = lines.indexOf(`[profile.${name}]`);
  assert.notEqual(start, -1, `src-tauri/Cargo.toml has no [profile.${name}] section`);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('[')) break;
    body.push(line);
  }
  return body.join('\n');
}

test('local dev and test Rust builds omit routine debug symbols', () => {
  for (const profile of ['dev', 'test']) {
    const body = profileSection(profile);
    assert.match(
      body,
      /^debug = 0$/m,
      `[profile.${profile}] must set debug = 0; MSVC test PDBs dominate local target-dir size and link cost while the verification gates only need pass/fail behaviour`,
    );
  }
});

test('the build script suppresses PDB emission, so the harness and a plain cargo command share compiled dependencies', () => {
  const read = file => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
  const build = read('src-tauri/build.rs');
  assert.match(build, /if msvc && !app_build && !debug_info && !symbols_requested \{\s*println!\("cargo:rustc-link-arg=\/DEBUG:NONE"\);/);
  assert.match(build, /rerun-if-env-changed=BUILDMESH_RUST_DEBUG_SYMBOLS/);
  for (const file of ['scripts/rust-test-shards.mjs', 'scripts/harness.mjs']) {
    assert.doesNotMatch(read(file), /RUSTFLAGS:|\.RUSTFLAGS\s*=/, `${file} must not set RUSTFLAGS`);
  }
});

test('a commit does not invalidate a test build, and an app build still names its commit', () => {
  const build = fs.readFileSync(path.join(process.cwd(), 'src-tauri/build.rs'), 'utf8');
  const main = build.slice(build.indexOf('fn main()'), build.indexOf('fn embed_git_identity()'));
  assert.match(main, /let app_build = release_profile \|\| std::env::var_os\("TAURI_CLI_VERBOSITY"\)\.is_some\(\);/);
  assert.match(main, /if app_build \{\s*embed_git_identity\(\);/);
  assert.doesNotMatch(main, /rerun-if-changed=src"/, 'watching src/ here reruns the build script on every edit');
  assert.doesNotMatch(main, /"rev-parse"|"describe"/);
  const git = build.slice(build.indexOf('fn embed_git_identity()'));
  for (const key of ['GIT_SHA', 'BUILDMESH_GIT_COMMIT', 'BUILDMESH_GIT_SHA_SHORT', 'BUILDMESH_BUILD_TIME_UNIX_S']) {
    assert.ok(git.includes(`cargo:rustc-env=${key}={`), key);
    assert.ok(main.includes(key), `a test build must still define ${key}`);
  }
});

test('every Cargo command in the crate carries the same artifact owner', () => {
  const config = fs.readFileSync(path.join(process.cwd(), 'src-tauri/.cargo/config.toml'), 'utf8');
  assert.match(config, /^BUILDMESH_TEST_ARTIFACT_OWNER = \{ value = "\.", relative = true, force = true \}$/m);
});

test('the dev app builds with cheap settings and no installers, and a release does not', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).scripts;
  for (const name of ['tauri:build:dev', 'tauri:build:dev:codex-hook-smoke']) {
    assert.match(scripts[name], / --no-bundle .*-- --config dev-app\.cargo\.toml$/, name);
  }
  const dev = fs.readFileSync(path.join(process.cwd(), 'src-tauri/dev-app.cargo.toml'), 'utf8');
  assert.match(dev, /^\[profile\.release\]$/m);
  assert.match(dev, /^lto = "off"$/m);
  assert.doesNotMatch(dev, /^\s*(?:panic|debug-assertions|overflow-checks)\s*=/m, 'the dev app must behave like the installed one');
  assert.match(profileSection('release'), /^lto = "thin"$/m);
  for (const file of ['.github/workflows/release.yml', '.github/workflows/build.yml']) {
    if (fs.existsSync(file)) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /dev-app\.cargo\.toml/, file);
  }
});

test('the harness run-identity documentation names the debug-symbol controls', () => {
  const documentation = fs.readFileSync(path.join(process.cwd(), 'docs/agents/development-harness.md'), 'utf8');
  for (const key of ['BUILDMESH_RUST_DEBUG_SYMBOLS', 'CARGO_PROFILE_DEV_DEBUG', 'CARGO_PROFILE_TEST_DEBUG']) {
    assert.ok(documentation.includes(key), `development-harness.md must document ${key} as part of the run identity`);
  }
});

test('the debugging documentation distinguishes PDB permission from compiler debuginfo', () => {
  const documentation = fs.readFileSync(path.join(process.cwd(), 'docs/development/README.md'), 'utf8');
  assert.match(documentation, /BUILDMESH_RUST_DEBUG_SYMBOLS=1` only permits PDB emission/);
  assert.match(documentation, /CARGO_PROFILE_TEST_DEBUG=2` for test binaries/);
});
