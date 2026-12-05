// Root postinstall (after ensure-electron.mjs): fetch and verify the pinned Hunspell dictionaries (en-US, built into the
// app, plus the en/de test set) so tests and builds work offline afterwards. Never fails the install: without network
// it warns and names the command to run later. Set GITEDIT_SKIP_DICTIONARIES=1 to skip.
import { existsSync } from 'node:fs';

const helper = new URL('../packages/spell/scripts/dictionaries.mjs', import.meta.url);
if (process.env.GITEDIT_SKIP_DICTIONARIES === '1' || !existsSync(helper)) process.exit(0);

try {
  const { ensureDictionaries } = await import(helper.href);
  const done = await ensureDictionaries({ log: (m) => console.log(`[postinstall] ${m}`), retries: 1, timeoutMs: 30_000 });
  const fetched = done.filter((d) => d.fetched);
  if (fetched.length > 0) console.log(`[postinstall] dictionaries ready: ${fetched.map((d) => d.lang).join(', ')}`);
} catch (err) {
  console.warn(`[postinstall] warning: ${err instanceof Error ? err.message : String(err)}`);
}
process.exit(0);
