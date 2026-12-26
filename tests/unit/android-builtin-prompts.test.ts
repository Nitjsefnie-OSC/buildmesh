import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { BUILT_IN_PROMPTS, MESH_SETUP_PROMPT_ID } from '../../src/lib/promptLibrary';
import { BUILT_IN_PROMPTS_KT, androidBuiltInPrompts } from '../../scripts/generate-android-builtin-prompts.mjs';

describe('the Android built-in prompts', () => {
  const committed = readFileSync(BUILT_IN_PROMPTS_KT, 'utf8');

  it('the committed list is what the generator produces from BUILT_IN_PROMPTS', () => {
    expect(committed).toBe(androidBuiltInPrompts());
  });

  it('offers every desktop built-in except the one only the desktop can start', () => {
    const ids = [...committed.matchAll(/"(builtin:[^"]+)"/g)].map(match => match[1]);
    expect(ids).toEqual(BUILT_IN_PROMPTS.map(prompt => prompt.id).filter(id => id !== MESH_SETUP_PROMPT_ID));
  });

  it('escapes text Kotlin would read as a template or an ended string', () => {
    expect(androidBuiltInPrompts([{ id: 'x', name: 'Say "$name"', body: 'a\nb' }]))
      .toContain('"Say \\"\\$name\\"",\n        "a\\nb",');
  });
});
