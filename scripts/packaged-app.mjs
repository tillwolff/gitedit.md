// The packaged or installed desktop app for the install checks of the live AI checks workflow (T15, T16). Prints
// `GITEDIT_PACKAGED_APP=<executable>` for $GITHUB_ENV, which apps/desktop/test/mcp-relay.test.ts (and the installed-app
// specs) run instead of the development build.
//
//   node scripts/packaged-app.mjs install --installer <GitEdit.md-Setup.exe> --scope currentuser|allusers --machine 8664|AA64
//       Windows: installs silently (/S, as software distribution tools do) for the current user or for all users,
//       checks where the app went and that its GitEdit.md.exe is built for the machine type (8664: x64, AA64: arm64).
//   node scripts/packaged-app.mjs find
//       macOS and Linux: the executable in apps/desktop/release/*-unpacked or *.app (`pnpm --filter @gitedit/desktop
//       package:dir`).

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { root, runMain } from './lib/run.mjs';

const release = join(root, 'apps/desktop/release');

runMain('packaged-app', async () => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { installer: { type: 'string' }, scope: { type: 'string' }, machine: { type: 'string' } },
  });
  const [command] = positionals;
  if (command === 'install') return install(values);
  if (command === 'find') return console.log(`GITEDIT_PACKAGED_APP=${find()}`);
  throw new Error('Use: node scripts/packaged-app.mjs install --installer <exe> --scope currentuser|allusers --machine 8664|AA64, or find.');
});

function install({ installer, scope, machine }) {
  if (process.platform !== 'win32') throw new Error('install runs on Windows only.');
  if (!installer || !existsSync(installer)) throw new Error(`No installer at ${installer}.`);
  if (scope !== 'currentuser' && scope !== 'allusers') throw new Error('--scope is currentuser or allusers.');
  const r = spawnSync(installer, ['/S', `/${scope}`], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`The installer exited with ${r.status ?? r.error}.`);
  const base = scope === 'allusers' ? process.env.ProgramFiles : join(process.env.LOCALAPPDATA ?? '', 'Programs');
  const exe = join(base ?? '', 'GitEdit.md', 'GitEdit.md.exe');
  if (!existsSync(exe))
    throw new Error(`GitEdit.md.exe is not where an install ${scope === 'allusers' ? 'for all users' : 'for the current user'} puts it: ${exe}`);
  const found = peMachine(exe);
  if (machine && found !== machine.toUpperCase()) throw new Error(`${exe} is built for machine type ${found}, not ${machine}.`);
  console.error(`[packaged-app] installed ${exe} (machine type ${found})`);
  console.log(`GITEDIT_PACKAGED_APP=${exe}`);
}

/** The machine type in a Windows executable's PE header, as hex (`8664` x64, `AA64` arm64). */
function peMachine(path) {
  const b = readFileSync(path);
  const pe = b.readUInt32LE(0x3c);
  if (b.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error(`${path} is not a Windows executable.`);
  return b
    .readUInt16LE(pe + 4)
    .toString(16)
    .toUpperCase();
}

function find() {
  if (!existsSync(release)) throw new Error('No apps/desktop/release: run pnpm --filter @gitedit/desktop package:dir first.');
  const dirs = readdirSync(release).filter((d) => statSync(join(release, d)).isDirectory());
  if (process.platform === 'darwin') {
    // This Mac's own architecture first (mac-arm64 on Apple silicon), then any.
    const ordered = [...dirs.filter((d) => d === (process.arch === 'arm64' ? 'mac-arm64' : 'mac')), ...dirs.filter((d) => d.startsWith('mac'))];
    for (const d of ordered) {
      const app = readdirSync(join(release, d)).find((f) => f.endsWith('.app'));
      if (!app) continue;
      const macos = join(release, d, app, 'Contents/MacOS');
      const exe = readdirSync(macos).find((f) => !f.startsWith('.'));
      if (exe) return join(macos, exe);
    }
    throw new Error(`No .app in ${release}.`);
  }
  const unpacked = dirs.find((d) => d === 'linux-unpacked') ?? dirs.find((d) => d.endsWith('-unpacked'));
  if (!unpacked) throw new Error(`No *-unpacked folder in ${release}.`);
  const dir = join(release, unpacked);
  // The app's own executable: not Chromium's helpers or libraries.
  const exe = readdirSync(dir).find(
    (f) => statSync(join(dir, f)).isFile() && statSync(join(dir, f)).mode & 0o111 && !/^(chrome-sandbox|chrome_crashpad_handler)$|\.so(\.|$)/.test(f),
  );
  if (!exe) throw new Error(`No executable in ${dir}.`);
  return join(dir, exe);
}
