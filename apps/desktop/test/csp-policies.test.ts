import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TRUSTED_TYPES_POLICIES } from '@gitedit/platform-electron';

/**
 * The production CSP enforces Trusted Types with an explicit policy list (IMPLEMENTATION 3.11). A library that
 * creates a policy not on the list breaks at runtime only, so this scans the built renderer bundle (after
 * `pnpm --filter @gitedit/desktop build`) for `createPolicy` calls.
 */
const assets = join(import.meta.dirname, '../dist/renderer/assets');

describe('Trusted Types policies of the built renderer', () => {
  it.skipIf(!existsSync(assets))(
    'creates only policies the CSP allows',
    async () => {
      const files = (await readdir(assets)).filter((f) => f.endsWith('.js'));
      const code = (await Promise.all(files.map((f) => readFile(join(assets, f), 'utf8')))).join('\n');
      const literal = new Set([...code.matchAll(/createPolicy\((["'`])([^"'`]+)\1/g)].map((m) => m[2]!));
      for (const name of literal) expect(TRUSTED_TYPES_POLICIES).toContain(name);
      // Names passed through variables: render's HTML_POLICY_NAME and DOMPurify's fallback policy.
      expect(code).toContain('gitedit-html');
      expect(code).toMatch(/[`'"]dompurify[`'"]/);
    },
    60_000,
  );
});
