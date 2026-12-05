// `pnpm --filter @gitedit/drawio run fetch [--update-manifest]`: fetches, prunes and installs the pinned draw.io webapp
// into packages/drawio/vendor/<version>/ (see webapp.mjs). The desktop build calls ensureWebapp() itself.
import { ensureWebapp } from './webapp.mjs';

const dir = await ensureWebapp({ updateManifest: process.argv.includes('--update-manifest') });
console.log(`[drawio] ready: ${dir}`);
