import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import type { FsCaps } from '@gitedit/platform';
import { isMac, isWindows, longPath } from './paths';

/**
 * File system capabilities (NFR-10). {@link defaultFsCaps} guesses from the OS; {@link probeFsCaps} measures a real
 * folder by creating (and removing) a few `.gitedit-probe-*` files in it; {@link probeLocalVolume} tells whether a
 * folder is on a local volume.
 */

export function defaultFsCaps(o: { trash?: boolean } = {}): FsCaps {
  return {
    // NTFS is case-insensitive by default; APFS can be either (unknown until probed); Linux file systems are not.
    caseSensitive: isWindows ? false : isMac ? 'unknown' : true,
    unicodeNormalizing: isMac,
    symlinks: !isWindows,
    execBit: !isWindows,
    dirRename: 'atomic',
    watch: 'native',
    trash: o.trash ?? false,
  };
}

/**
 * Probes `dir` (use the git dir, so the working tree sees no events): case sensitivity (a file named `…Aa` looked up
 * as `…aA`), Unicode normalization (an NFC name read back as NFD, or found under its NFD spelling), symlink creation
 * and the exec bit. Falls back to {@link defaultFsCaps} values for anything that cannot be measured (read-only
 * folder).
 */
export async function probeFsCaps(dir: string, o: { trash?: boolean } = {}): Promise<FsCaps> {
  const caps = { ...defaultFsCaps(o) } as { -readonly [K in keyof FsCaps]: FsCaps[K] };
  const tag = randomBytes(4).toString('hex');
  const base = `.gitedit-probe-${tag}`;
  const created: string[] = [];
  const make = async (name: string) => {
    const p = nodePath.join(dir, name);
    await fsp.writeFile(longPath(p), 'probe', { flag: 'wx' });
    created.push(p);
    return p;
  };
  const exists = async (p: string) => {
    try {
      await fsp.lstat(longPath(p));
      return true;
    } catch {
      return false;
    }
  };
  try {
    const mixed = await make(`${base}-Aa`);
    caps.caseSensitive = !(await exists(nodePath.join(dir, `${base.toUpperCase()}-aA`)));

    const nfc = `${base}-é`;
    await make(nfc);
    const listed = (await fsp.readdir(longPath(dir))).find((n) => n.startsWith(`${base}-e`) || n.startsWith(`${base}-é`));
    const storesNfd = listed !== undefined && listed !== nfc;
    const findsNfd = await exists(nodePath.join(dir, `${base}-é`));
    caps.unicodeNormalizing = storesNfd || findsNfd;

    const link = nodePath.join(dir, `${base}-link`);
    try {
      await fsp.symlink(mixed, longPath(link), 'file');
      created.push(link);
      caps.symlinks = true;
    } catch {
      caps.symlinks = false;
    }

    if (!isWindows) {
      try {
        await fsp.chmod(mixed, 0o755);
        caps.execBit = ((await fsp.stat(mixed)).mode & 0o100) !== 0;
      } catch {
        caps.execBit = false;
      }
    }
  } catch {
    // Not writable: keep the defaults.
  } finally {
    for (const p of created.toReversed()) await fsp.rm(longPath(p), { force: true }).catch(() => {});
  }
  return caps;
}

/** How long {@link probeLocalVolume} waits before it answers "unknown". */
const LOCAL_VOLUME_PROBE_MS = 5000;

/**
 * Whether the folder `realRoot` (a real path: links resolved, and on Windows a mapped network drive resolved to
 * `\\server\share`) is on a local volume (`FsCaps.localVolume`, D-36): its `stat` shows what the disk holds, with no
 * client attribute cache that can show another machine's write seconds late (NFS, SMB/CIFS, FUSE).
 *
 * - Linux: the file system type from `statfs`, against a list of local ones ({@link isLocalLinuxFsType}).
 * - macOS: the volume's file system type and `local` mount flag: `df -P` names the volume holding the folder (by
 *   `statfs`, so firmlinks and other links do not matter), `mount` lists its type and flags ({@link isLocalMacVolume}).
 * - Windows: a drive-letter path is local, a `\\server\share` path is not ({@link isLocalWindowsPath}). Known limit: a
 *   drive letter served by a user-mode file system (WinFsp, Dokan: rclone mount, Cryptomator) counts as local too,
 *   although such a program may cache attributes (rclone's directory cache). Telling it apart needs the volume's file
 *   system name, which Node cannot get without starting a program (PowerShell on every open costs time and alarms
 *   endpoint security).
 *
 * Only the root's volume is looked at: another volume mounted inside the working tree takes the root's answer.
 * `undefined` when it cannot be told: another OS, a failure, or no answer within 5 s (a hung network mount; the probe
 * stops waiting, the command is killed where it can be). Callers treat `undefined` as not local.
 */
export async function probeLocalVolume(realRoot: string): Promise<boolean | undefined> {
  const probe = (async (): Promise<boolean | undefined> => {
    if (isWindows) return isLocalWindowsPath(realRoot);
    if (isMac) {
      const [df, mounts] = await Promise.all([output('/bin/df', ['-P', realRoot]), output('/sbin/mount', [])]);
      return isLocalMacVolume(df, mounts);
    }
    if (process.platform === 'linux') return isLocalLinuxFsType((await fsp.statfs(realRoot, { bigint: true })).type);
    return undefined;
  })().catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, LOCAL_VOLUME_PROBE_MS, undefined);
    timer.unref?.();
  });
  try {
    return await Promise.race([probe, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Linux `statfs` types (`f_type`, `linux/magic.h`) of local file systems: ext2/3/4, XFS, Btrfs, tmpfs, ramfs, F2FS,
 * bcachefs, ZFS, JFS, ReiserFS, NILFS2, overlayfs (containers), FAT, exFAT, NTFS (ntfs3), HFS+. Not here, so not
 * local: NFS, SMB/CIFS, 9p (WSL's Windows drives), FUSE (sshfs, ntfs-3g, cloud drives), Ceph and other cluster file
 * systems, and every type not known.
 */
const LOCAL_LINUX_FS_TYPES: ReadonlySet<bigint> = new Set([
  0xef53n, // ext2, ext3, ext4
  0x58465342n, // XFS
  0x9123683en, // Btrfs
  0x01021994n, // tmpfs
  0x858458f6n, // ramfs
  0xf2f52010n, // F2FS
  0xca451a4en, // bcachefs
  0x2fc12fc1n, // ZFS
  0x3153464an, // JFS
  0x52654973n, // ReiserFS
  0x3434n, // NILFS2
  0x794c7630n, // overlayfs
  0x4d44n, // FAT (msdos, vfat)
  0x2011bab0n, // exFAT
  0x7366746en, // NTFS (ntfs3)
  0x482bn, // HFS+
]);

/** Whether a Linux `statfs` type is a local file system (only the low 32 bits count, as some ABIs sign-extend them). */
export function isLocalLinuxFsType(type: bigint | number): boolean {
  return LOCAL_LINUX_FS_TYPES.has(BigInt(type) & 0xffffffffn);
}

/** macOS file systems on a local disk (the first entry in `mount`'s parentheses). */
const LOCAL_MAC_FS_TYPES: ReadonlySet<string> = new Set(['apfs', 'hfs', 'msdos', 'exfat']);

/**
 * Whether the volume `df -P <folder>` reports is a local disk, from macOS `mount` output (lines like
 * `/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)`): a local file system type
 * (APFS, HFS+, FAT, exFAT) mounted `local`. Network volumes have no `local` flag; FUSE volumes (macFUSE) can be mounted
 * with one (`-o local`), so their type (`macfuse`, `osxfuse`, …) decides. `undefined` when either output cannot be read
 * or no mount line names the volume; when several do, each must be local.
 */
export function isLocalMacVolume(dfOutput: string, mountOutput: string): boolean | undefined {
  const last = dfOutput.trimEnd().split('\n').at(-1) ?? '';
  // The mount point is everything after the capacity column ("45%"); names may contain spaces.
  const volume = /\s\d+%\s+(\/.*)$/.exec(last)?.[1];
  if (volume === undefined) return undefined;
  let local: boolean | undefined;
  for (const line of mountOutput.split('\n')) {
    const m = / on (\/.*) \(([^()]*)\)$/.exec(line);
    if (m?.[1] !== volume) continue;
    const [type = '', ...flags] = (m[2] ?? '').split(',').map((f) => f.trim());
    local = (local ?? true) && LOCAL_MAC_FS_TYPES.has(type) && flags.includes('local');
  }
  return local;
}

/** Whether a real Windows path is local: a drive-letter path is, a UNC (`\\server\share`) path is not. */
export function isLocalWindowsPath(realRoot: string): boolean | undefined {
  if (/^[a-z]:\\/i.test(realRoot)) return true;
  if (realRoot.startsWith('\\\\')) return false;
  return undefined;
}

/** A command's standard output; fails on a non-zero exit, and kills the command after 5 s. */
function output(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: LOCAL_VOLUME_PROBE_MS, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}
