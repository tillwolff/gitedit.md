/// <reference types="node" />
import { describe, expect, it, vi } from 'vitest';
import type { Speller } from '@gitedit/spell';
import { createChecksWorkerApi } from '../../src/workers/checksCore';
import { createMemoryHost, REPO_ID } from './harness';
import { bundledEnglish } from './dictionaries';

/**
 * A failing suggestion engine never breaks a check (D-33): misspellings are still reported (without fixes), "More
 * suggestions…" gives none, and the failure is logged once. The spell engine's `suggest` is replaced by one that
 * throws; everything else is the real engine with the real English (US) dictionary.
 */
vi.mock('@gitedit/spell', async (importOriginal) => {
  const real = await importOriginal<typeof import('@gitedit/spell')>();
  const broken = (s: Speller): Speller =>
    new Proxy(s, {
      get(target, key) {
        if (key === 'suggest')
          return () => {
            throw new Error('suggestions are broken');
          };
        const v = Reflect.get(target, key) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  return { ...real, createSpeller: (...args: Parameters<typeof real.createSpeller>) => broken(real.createSpeller(...args)) };
});

describe('checks worker: a failing suggestion engine', () => {
  it('keeps reporting misspellings, gives no suggestions and logs the failure once', async () => {
    const host = await createMemoryHost({ 'docs/a.md': '# A\n\nWe recieve teh data.\n' }, { commit: false });
    const errors: unknown[] = [];
    const core = createChecksWorkerApi({ emit: () => {}, host: host.connect(), loadBundledDictionary: bundledEnglish, onError: (e) => void errors.push(e) });
    await core.setRepository({ repoId: REPO_ID, docsRoot: 'docs', config: null });
    await core.setFiles(1, ['docs/a.md']);
    const r = await core.run({ runId: 'r', scope: { kind: 'pages', paths: ['docs/a.md'], label: 'page' }, buffers: [], ignored: [], external: false });
    expect(r.failed).toEqual([]);
    const spelling = r.problems.filter((p) => p.rule === 'spelling/misspelled');
    expect(spelling.map((p) => p.data?.word)).toEqual(['recieve', 'teh']);
    expect(spelling.every((p) => p.fixes.length === 0)).toBe(true);
    expect(await core.suggest({ word: 'recieve', lang: 'en-US', max: 5 })).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('suggestions are broken');
    core.dispose();
  });
});
