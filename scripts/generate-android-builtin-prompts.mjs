import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUILT_IN_PROMPTS, MESH_SETUP_PROMPT_ID } from '../src/lib/promptLibrary.ts';
import { literal } from './generate-android-status-table.mjs';

export const BUILT_IN_PROMPTS_KT = resolve(
  import.meta.dirname,
  '../android/app/src/main/java/dev/buildmesh/remote/BuiltInPrompts.kt',
);

export function androidBuiltInPrompts(prompts = BUILT_IN_PROMPTS) {
  const rows = prompts
    .filter(prompt => prompt.id !== MESH_SETUP_PROMPT_ID)
    .map(({ id, name, body }) => `    SavedPrompt(
        ${literal(id)},
        ${literal(name)},
        ${literal(body)},
    ),`)
    .join('\n');
  return `package dev.buildmesh.remote

val BUILT_IN_PROMPTS: List<SavedPrompt> = listOf(
${rows}
)
`;
}

function main(argv) {
  const generated = androidBuiltInPrompts();
  if (argv.includes('--check')) {
    if (readFileSync(BUILT_IN_PROMPTS_KT, 'utf8') !== generated) {
      throw new Error('The committed Android built-in prompts are stale. Run `npm run android:builtin-prompts` and commit the result.');
    }
    process.stdout.write('Android built-in prompts are current.\n');
    return;
  }
  writeFileSync(BUILT_IN_PROMPTS_KT, generated);
  process.stdout.write(`Wrote ${BUILT_IN_PROMPTS_KT}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
