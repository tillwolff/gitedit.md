// Root postinstall: Electron 44 downloads its binary lazily on first use. Download it at install time so parallel
// work (tests, builds, `pnpm dev`) never races to fetch it.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
let pkgDir;
try {
  pkgDir = dirname(require.resolve('electron/package.json'));
} catch {
  process.exit(0); // electron not installed (e.g. filtered install)
}
const pathFile = join(pkgDir, 'path.txt');
if (existsSync(pathFile) && existsSync(join(pkgDir, 'dist', readFileSync(pathFile, 'utf8')))) process.exit(0);
console.log('[postinstall] downloading the Electron binary…');
const r = spawnSync(process.execPath, [join(pkgDir, 'install.js')], { stdio: 'inherit' });
process.exit(r.status ?? 1);
