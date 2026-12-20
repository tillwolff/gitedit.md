// The packaged or installed desktop app for the install checks of the live AI checks workflow (T15, T16). Prints
// `GITEDIT_PACKAGED_APP=<executable>` for $GITHUB_ENV, which apps/desktop/test/built/mcp-relay.test.ts (and the installed-app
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
  const started = Date.now();
  const r = spawnSync(installer, ['/S', `/${scope}`], { stdio: ['ignore', 2, 2] });
  console.error(`[packaged-app] the installer exited with ${r.status ?? r.error} after ${Math.round((Date.now() - started) / 1000)} s`);
  if (r.status !== 0) throw new Error(`The installer exited with ${r.status ?? r.error}.`);
  const base = scope === 'allusers' ? process.env.ProgramFiles : join(process.env.LOCALAPPDATA ?? '', 'Programs');
  const exe = join(base ?? '', 'GitEdit.md', 'GitEdit.md.exe');
  if (!existsSync(exe)) {
    whereDidItGo();
    throw new Error(`GitEdit.md.exe is not where an install ${scope === 'allusers' ? 'for all users' : 'for the current user'} puts it: ${exe}`);
  }
  const found = peMachine(exe);
  if (machine && found !== machine.toUpperCase()) throw new Error(`${exe} is built for machine type ${found}, not ${machine}.`);
  console.error(`[packaged-app] installed ${exe} (machine type ${found})`);
  console.log(`GITEDIT_PACKAGED_APP=${exe}`);
}

/** After an install that left no GitEdit.md.exe where expected: what the installer registered and where any copy went. */
function whereDidItGo() {
  for (const hive of ['HKCU', 'HKLM']) {
    for (const key of ['Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall']) {
      const q = spawnSync('reg', ['query', `${hive}\\${key}`, '/s', '/f', 'GitEdit', '/d'], { encoding: 'utf8' });
      if (q.stdout?.includes('GitEdit')) console.error(`[packaged-app] ${hive}\\${key}:\n${q.stdout.trim()}`);
    }
  }
  const roots = [
    join(process.env.LOCALAPPDATA ?? '', 'Programs'),
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramW6432,
    process.env.TEMP,
  ].filter((d) => d && existsSync(d));
  const found = [];
  const walk = (dir, depth) => {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (/^GitEdit\.md(\.exe)?$|^app-(64|arm64)\.7z$/i.test(name)) found.push(path);
      if (depth > 0) {
        try {
          if (statSync(path).isDirectory()) walk(path, depth - 1);
        } catch {
          // A folder this account cannot read.
        }
      }
    }
  };
  for (const dir of new Set(roots)) walk(dir, 3);
  console.error(`[packaged-app] GitEdit.md files found: ${found.length ? found.join(', ') : 'none'} (searched ${[...new Set(roots)].join(', ')})`);
  // What the install folder holds (an extraction that stopped half-way), and whether Microsoft Defender took a file.
  for (const dir of found.filter((f) => /GitEdit\.md$/i.test(f))) {
    try {
      console.error(`[packaged-app] ${dir}: ${readdirSync(dir).join(', ') || '(empty)'}`);
    } catch (err) {
      console.error(`[packaged-app] ${dir}: ${String(err)}`);
    }
  }
  const defender = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      'Get-MpThreatDetection | Select-Object InitialDetectionTime,ThreatID,ActionSuccess,Resources | Format-List; Get-MpThreat | Select-Object ThreatName,SeverityID | Format-List',
    ],
    { encoding: 'utf8' },
  );
  console.error(`[packaged-app] Microsoft Defender detections:\n${(defender.stdout || defender.stderr || '').trim() || 'none'}`);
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
  // electron-builder.yml's linux.executableName (the beta's in scripts/release-channels.mjs).
  const exe = ['gitedit-md', 'gitedit-md-beta'].find((f) => existsSync(join(dir, f)));
  if (!exe) throw new Error(`No gitedit-md in ${dir}.`);
  return join(dir, exe);
}
