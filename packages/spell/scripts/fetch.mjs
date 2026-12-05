// `pnpm --filter @gitedit/spell run fetch [lang …|--all]`: downloads and verifies the pinned Hunspell dictionaries into
// packages/spell/vendor/<lang>/ (see dictionaries.mjs). Without arguments: en-US plus the en/de test set.
import { catalogue, ensureDictionaries, TEST_LANGS } from './dictionaries.mjs';

const args = process.argv.slice(2);
const langs = args.includes('--all') ? catalogue().map((e) => e.lang) : args.length > 0 ? args : TEST_LANGS;
try {
  const done = await ensureDictionaries({ langs });
  const fetched = done.filter((d) => d.fetched).map((d) => d.lang);
  console.log(`[spell] ready: ${done.map((d) => d.lang).join(', ')}${fetched.length ? ` (downloaded ${fetched.join(', ')})` : ' (already verified)'}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
