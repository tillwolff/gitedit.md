// `pnpm test:live-ai` (T13, T14, NFR-13): the AI checks against real models. Not part of `pnpm test:all`: they need
// API keys, cost money and depend on the model. The Live AI checks workflow (.github/workflows/live-ai.yml) runs them
// before every beta and release; run them by hand after changing a prompt or a tool description.
//
//   1. The AI prompt evaluation (apps/desktop/live-ai, Vitest): the chat's scenarios over the mock repository.
//   2. The Playwright project `live-ai` (apps/e2e/tests/live-ai) against the built desktop app, when it exists. Build the
//      desktop app first (`pnpm --filter @gitedit/desktop build`).
//
// Keys come only from GITEDIT_LIVE_ANTHROPIC_API_KEY, GITEDIT_LIVE_OPENAI_API_KEY (and GITEDIT_LIVE_OLLAMA_MODEL for a
// local server); without any, every check is skipped, unless GITEDIT_LIVE_REQUIRED=1 (the workflow), which fails.
// Both parts run even when the first fails; the summary names what failed.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pnpm, root, runMain, stepper } from './lib/run.mjs';

const step = stepper('test:live-ai');

runMain('test:live-ai', async () => {
  const keys = ['GITEDIT_LIVE_ANTHROPIC_API_KEY', 'GITEDIT_LIVE_OPENAI_API_KEY', 'GITEDIT_LIVE_OLLAMA_MODEL'].filter((k) => process.env[k]?.trim());
  if (keys.length === 0) {
    const how = 'Set GITEDIT_LIVE_ANTHROPIC_API_KEY (or GITEDIT_LIVE_OPENAI_API_KEY, GITEDIT_LIVE_OLLAMA_MODEL); see apps/desktop/live-ai/README.md.';
    if (process.env.GITEDIT_LIVE_REQUIRED === '1')
      throw new Error(`No AI key. On GitHub, add the secret GITEDIT_LIVE_ANTHROPIC_API_KEY to the live-ai environment (docs/RELEASING.md). ${how}`);
    console.log(`[test:live-ai] No AI key: every live check is skipped. ${how}`);
  } else console.log(`[test:live-ai] Using ${keys.join(', ')}.`);

  const failed = [];
  step('AI prompt evaluation (apps/desktop/live-ai)');
  await pnpm(['exec', 'vitest', 'run', '--config', 'apps/desktop/vitest.live-ai.config.ts']).catch(() => failed.push('prompt evaluation'));

  const config = await readFile(join(root, 'apps/e2e/playwright.config.ts'), 'utf8');
  if (/name:\s*'live-ai'/.test(config)) {
    step('Playwright live-ai project (apps/e2e/tests/live-ai)');
    // No traces: a spec types the API key into Settings, and a trace would keep it.
    await pnpm(['--filter', '@gitedit/e2e', 'exec', 'playwright', 'test', '--project=live-ai', '--trace', 'off']).catch(() =>
      failed.push('Playwright live-ai'),
    );
  }
  if (failed.length > 0) throw new Error(`${failed.join(', ')} failed.`);
  console.log('\n[test:live-ai] done');
});
