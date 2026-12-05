import fspDefault from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLocalLinuxFsType, isLocalMacVolume, isLocalWindowsPath, probeLocalVolume } from '../src/caps';

/**
 * Whether a volume is local (`FsCaps.localVolume`, D-36): the workspace trusts the stat of its own last write in place
 * of reading the file only there, because NFS, SMB/CIFS and FUSE clients cache attributes. Unknown is not local.
 */

describe('isLocalLinuxFsType', () => {
  it.each([
    ['ext4', 0xef53],
    ['XFS', 0x58465342],
    ['Btrfs', 0x9123683e],
    ['tmpfs', 0x01021994],
    ['overlayfs', 0x794c7630],
    ['ZFS', 0x2fc12fc1],
    ['vfat', 0x4d44],
  ])('%s is local', (_, type) => {
    expect(isLocalLinuxFsType(type)).toBe(true);
    expect(isLocalLinuxFsType(BigInt(type))).toBe(true);
  });

  it.each([
    ['NFS', 0x6969],
    ['SMB', 0x517b],
    ['SMB2', 0xfe534d42],
    ['CIFS', 0xff534d42],
    ['FUSE', 0x65735546],
    ['9p (WSL drives)', 0x01021997],
    ['Ceph', 0x00c36400],
    ['an unknown type', 0x12345678],
  ])('%s is not', (_, type) => {
    expect(isLocalLinuxFsType(type)).toBe(false);
  });

  it('reads only the low 32 bits (a sign-extended type)', () => {
    expect(isLocalLinuxFsType(0xffffffff9123683en)).toBe(true);
    expect(isLocalLinuxFsType(0xffffffffff534d42n)).toBe(false);
  });
});

describe('isLocalMacVolume', () => {
  const MOUNT = [
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
    'devfs on /dev (devfs, local, nobrowse)',
    '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)',
    'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
    '//till@nas._smb._tcp.local/docs on /Volumes/docs (smbfs, nodev, nosuid, mounted by till)',
    'nas:/export/home on /Volumes/home (nfs, nodev, nosuid, mounted by till)',
    'sshfs@macfuse0 on /Volumes/remote (macfuse, nodev, nosuid, synchronous, mounted by till)',
    'sshfs@macfuse1 on /Volumes/remote local (macfuse, local, nodev, nosuid, synchronous, mounted by till)',
    'dfsfuse_DFS@osxfuse0 on /Volumes/GoogleDrive (osxfuse, local, nodev, nosuid, synchronous, mounted by till)',
    '/dev/disk4s1 on /Volumes/My Stick (50%) (msdos, local, nodev, nosuid, noowners, noatime, mounted by till)',
    '',
  ].join('\n');
  const df = (device: string, mountedOn: string, inodes = false) =>
    `Filesystem 512-blocks Used Available Capacity${inodes ? ' iused ifree %iused' : ''} Mounted on\n` +
    `${device} 1942700360 812354200 1130346160 42%${inodes ? ' 4012345 5651730800 0%' : ''}    ${mountedOn}\n`;

  it('reads the local flag of the volume df names (also through firmlinks: df reports the volume itself)', () => {
    expect(isLocalMacVolume(df('/dev/disk3s5', '/System/Volumes/Data'), MOUNT)).toBe(true);
    expect(isLocalMacVolume(df('/dev/disk3s5', '/System/Volumes/Data', true), MOUNT)).toBe(true);
    expect(isLocalMacVolume(df('/dev/disk4s1', '/Volumes/My Stick (50%)'), MOUNT)).toBe(true);
  });

  it('network and FUSE volumes are not local', () => {
    expect(isLocalMacVolume(df('//till@nas._smb._tcp.local/docs', '/Volumes/docs'), MOUNT)).toBe(false);
    expect(isLocalMacVolume(df('nas:/export/home', '/Volumes/home'), MOUNT)).toBe(false);
    expect(isLocalMacVolume(df('sshfs@macfuse0', '/Volumes/remote'), MOUNT)).toBe(false);
    expect(isLocalMacVolume(df('map auto_home', '/System/Volumes/Data/home'), MOUNT)).toBe(false);
  });

  it('a FUSE volume mounted with the local flag (macFUSE `-o local`) is still not local: its type decides', () => {
    expect(isLocalMacVolume(df('sshfs@macfuse1', '/Volumes/remote local'), MOUNT)).toBe(false);
    expect(isLocalMacVolume(df('dfsfuse_DFS@osxfuse0', '/Volumes/GoogleDrive'), MOUNT)).toBe(false);
  });

  it('a mount point listed twice is local only when both lines say so', () => {
    const stacked = `${MOUNT}nas:/export/data on /System/Volumes/Data (nfs, nodev)\n`;
    expect(isLocalMacVolume(df('/dev/disk3s5', '/System/Volumes/Data'), stacked)).toBe(false);
  });

  it('is unknown when the volume is not listed or the output is not understood', () => {
    expect(isLocalMacVolume(df('/dev/disk9s1', '/Volumes/Gone'), MOUNT)).toBeUndefined();
    expect(isLocalMacVolume('', MOUNT)).toBeUndefined();
    expect(isLocalMacVolume('df: /nope: No such file or directory\n', MOUNT)).toBeUndefined();
    expect(isLocalMacVolume(df('/dev/disk3s5', '/System/Volumes/Data'), '')).toBeUndefined();
  });
});

describe('isLocalWindowsPath', () => {
  it('a drive-letter path is local, a share is not (a mapped network drive resolves to its share)', () => {
    expect(isLocalWindowsPath('C:\\Users\\me\\docs')).toBe(true);
    expect(isLocalWindowsPath('d:\\')).toBe(true);
    expect(isLocalWindowsPath('\\\\nas\\docs\\handbook')).toBe(false);
    expect(isLocalWindowsPath('\\\\wsl.localhost\\Ubuntu\\home\\till')).toBe(false);
    expect(isLocalWindowsPath('docs')).toBeUndefined();
  });
});

describe.runIf(process.platform === 'darwin')('probeLocalVolume on macOS', () => {
  it('the temp folder is on the local APFS data volume: real df and mount output are understood', async () => {
    expect(await probeLocalVolume(await fspDefault.realpath(tmpdir()))).toBe(true);
  });
});

describe.runIf(process.platform === 'linux')('probeLocalVolume', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  it('answers unknown after 5 s when the file system does not answer (a hung network mount)', async () => {
    vi.useFakeTimers();
    vi.spyOn(fspDefault, 'statfs').mockImplementation(() => new Promise(() => {}));
    syncBuiltinESMExports();
    let answer: boolean | undefined | 'pending' = 'pending';
    void probeLocalVolume('/srv/nfs/docs').then((a) => (answer = a));
    await vi.advanceTimersByTimeAsync(4_900);
    expect(answer).toBe('pending');
    await vi.advanceTimersByTimeAsync(200);
    expect(answer).toBeUndefined();
  });

  it('answers unknown when statfs fails, and by the type when it answers', async () => {
    const statfs = vi.spyOn(fspDefault, 'statfs').mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    syncBuiltinESMExports();
    expect(await probeLocalVolume('/srv/docs')).toBeUndefined();
    statfs.mockResolvedValueOnce({ type: 0x6969n } as never);
    expect(await probeLocalVolume('/srv/docs')).toBe(false);
    statfs.mockResolvedValueOnce({ type: 0xef53n } as never);
    expect(await probeLocalVolume('/srv/docs')).toBe(true);
  });
});
