import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
const minor = (version) => version.split('.').slice(0, 2).join('.');

function mismatches(cargoLock, packageLock) {
  const crates = new Map([...cargoLock.matchAll(/^name = "(tauri(?:-plugin-[\w-]+)?)"\r?\nversion = "([^"]+)"/gm)].map((m) => [m[1], m[2]]));
  return [...crates].flatMap(([crate, version]) => {
    const npm = crate === 'tauri' ? '@tauri-apps/api' : crate.replace('tauri-plugin-', '@tauri-apps/plugin-');
    const companion = packageLock.packages[`node_modules/${npm}`]?.version;
    return companion && minor(companion) !== minor(version) ? [`${crate} ${version} / ${npm} ${companion}`] : [];
  });
}

test('Tauri crates and their npm companions share a minor version', () => {
  const cargoLock = read('src-tauri/Cargo.lock');
  const packageLock = JSON.parse(read('package-lock.json'));
  assert.deepEqual(mismatches(cargoLock, packageLock), []);

  packageLock.packages['node_modules/@tauri-apps/plugin-updater'].version = '2.0.0';
  packageLock.packages['node_modules/@tauri-apps/api'].version = '1.0.0';
  assert.equal(mismatches(cargoLock, packageLock).length, 2, 'a drifted plugin and a drifted core must both be reported');
});
