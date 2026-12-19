/**
 * The web engine's sparse partial clone (D-12, IMPLEMENTATION 3.7, the web plan's phase 2) against git's own server
 * (`git http-backend` in-process, protocol version 2): history without file contents, then only the files the app shows,
 * a clean repository that git itself reads as a valid partial clone, the pack size limit, and the fallback for servers
 * that cannot filter.
 */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import * as iso from 'isomorphic-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { createIsoGitFs } from '../src/web/fs';
import { readIndexEntries } from '../src/web/index-file';
import { inspectLocalRepository, localGitWriteBlocker } from '../src/web/local';
import { receivePackAdvertisement } from '../src/web/push';
import { discoverV2, fetchPack, isPackTooLarge, lsRefs, pkt, readPkts } from '../src/web/remote';
import { webFetch } from '../src/web/fetch';
import { cappedHttp, fetchBlobs, sparseClone } from '../src/web/sparse-clone';
import { webStatus } from '../src/web/status';
import { createHttpBackend } from './helpers/http-backend';
import { cleanupTempDirs, createTestFileSystem, git, isolatedGitEnv, packRef, tempDir, writeFiles } from './helpers/node';

beforeAll(() => {
  isolatedGitEnv();
});
afterAll(async () => {
  await cleanupTempDirs();
});

const docs = (p: RelPath) => p.endsWith('.md') || p.endsWith('.png') || p.startsWith('.gitedit/');

/** A served bare repository `srv/repo.git` with two commits, pages, an image, code and a large file. */
function serve(o: { filter?: boolean; big?: number } = {}) {
  const root = tempDir('gesparse-');
  const work = nodePath.join(root, 'work');
  git(root, ['init', '-q', '-b', 'main', work]);
  writeFiles(work, {
    'README.md': '# Platform\n',
    'docs/guides/deploy.md': '# Deploy\n\nSteps.\n',
    'docs/img/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
    '.gitedit/config.yml': 'spaces:\n  - root: docs\n',
    'src/main.ts': 'export const x = 1;\n',
    'package.json': '{}\n',
  });
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'first']);
  writeFiles(work, { 'docs/guides/deploy.md': '# Deploy\n\nSteps, revised.\n' });
  if (o.big) {
    // Random bytes do not compress: the pack holding it is about this size.
    let s = 1;
    const bytes = new Uint8Array(o.big).map(() => ((s ^= s << 13), (s ^= s >>> 17), (s ^= s << 5), s & 0xff));
    writeFiles(work, { 'docs/video.png': bytes });
  }
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'second']);
  git(root, ['clone', '-q', '--bare', work, nodePath.join(root, 'srv', 'repo.git')]);
  const bare = nodePath.join(root, 'srv', 'repo.git');
  if (o.filter !== false) git(bare, ['config', 'uploadpack.allowFilter', 'true']);
  const http = createHttpBackend(nodePath.join(root, 'srv'), isolatedGitEnv());
  return { root, work, bare, http, url: http.url('repo.git') };
}

/** `http` whose `ls-refs` answers have each line passed through `lie`: a server that does not answer as asked. */
function lyingLsRefs(http: iso.HttpClient, lie: (line: string) => string): iso.HttpClient {
  const all = async (body: AsyncIterable<Uint8Array> | undefined) => {
    const parts: Uint8Array[] = [];
    if (body) for await (const p of body) parts.push(p);
    return parts;
  };
  async function* stream(parts: Uint8Array[]) {
    yield* parts;
  }
  return {
    async request(req) {
      const up = await all(req.body);
      const res = await http.request({ ...req, body: stream(up) });
      if (!new TextDecoder().decode(Buffer.concat(up)).includes('command=ls-refs')) return res;
      const out: Uint8Array[] = [];
      for await (const p of readPkts(res.body)) {
        if (p.kind === 'data') out.push(pkt(lie(new TextDecoder().decode(p.data))));
        else out.push(new TextEncoder().encode(p.kind === 'flush' ? '0000' : p.kind === 'delim' ? '0001' : '0002'));
      }
      return { ...res, body: stream(out) };
    },
  };
}

describe('pkt-lines', () => {
  it('reads packets however the stream is split', async () => {
    const bytes = new Uint8Array([...pkt('version 2\n'), ...new TextEncoder().encode('0000'), ...pkt('fetch=filter\n'), ...new TextEncoder().encode('0001')]);
    for (const size of [1, 2, 3, 5, 7, bytes.length]) {
      async function* chunks() {
        for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
      }
      const seen: string[] = [];
      for await (const p of readPkts(chunks())) seen.push(p.kind === 'data' ? new TextDecoder().decode(p.data) : p.kind);
      expect(seen).toEqual(['version 2\n', 'flush', 'fetch=filter\n', 'delim']);
    }
  });

  it('refuses a stream that is not pkt-lines, and one cut off', async () => {
    const run = async (text: string) => {
      async function* one() {
        yield new TextEncoder().encode(text);
      }
      for await (const _ of readPkts(one())) {
        // drain
      }
    };
    await expect(run('HTTP/1.1 200')).rejects.toMatchObject({ code: 'PARSE_ERROR' });
    await expect(run('0010abc')).rejects.toMatchObject({ code: 'NETWORK' });
  });
});

describe('protocol version 2', () => {
  it('reads the capabilities, the refs and a filtered pack', async () => {
    const s = serve();
    const caps = await discoverV2({ http: s.http, url: s.url });
    expect(caps?.fetch?.has('filter')).toBe(true);
    const refs = await lsRefs({ http: s.http, url: s.url });
    const head = refs.find((r) => r.name === 'HEAD');
    expect(head?.target).toBe('refs/heads/main');
    expect(refs.find((r) => r.name === 'refs/heads/main')?.oid).toBe(git(s.bare, ['rev-parse', 'main']));
    const pack = await fetchPack({ http: s.http, url: s.url, wants: [head!.oid], filter: 'blob:none', maxBytes: 1 << 20 });
    expect(new TextDecoder().decode(pack.subarray(0, 4))).toBe('PACK');
    // 2 commits, 2 versions of 4 trees (root, docs, docs/guides, plus src/.gitedit/docs/img once), no blobs
    const objects = new DataView(pack.buffer, pack.byteOffset).getUint32(8);
    expect(objects).toBe(Number(git(s.bare, ['rev-list', '--objects', '--no-object-names', '--filter=blob:none', 'main']).split('\n').length));
  });

  it('stops reading an answer that is not a pack over its limit (F58 review part 2, L2)', async () => {
    const s = serve();
    const tooLarge = { code: 'TOO_LARGE', details: { reason: 'answer-too-large', maxBytes: 64 } };
    await expect(discoverV2({ http: s.http, url: s.url, maxAnswerBytes: 64 })).rejects.toMatchObject(tooLarge);
    await expect(lsRefs({ http: s.http, url: s.url, maxAnswerBytes: 64 })).rejects.toMatchObject(tooLarge);
    await expect(receivePackAdvertisement({ http: s.http, url: s.url, maxAnswerBytes: 64 })).rejects.toMatchObject(tooLarge);
    // The defaults read them.
    expect((await lsRefs({ http: s.http, url: s.url })).map((r) => r.name)).toContain('refs/heads/main');
    expect((await receivePackAdvertisement({ http: s.http, url: s.url })).refs.get('refs/heads/main')).toBe(git(s.bare, ['rev-parse', 'main']));
  });

  it('stops a pack over its limit with TOO_LARGE', async () => {
    const s = serve({ big: 200_000 });
    const head = git(s.bare, ['rev-parse', 'main']);
    const err = await fetchPack({ http: s.http, url: s.url, wants: [head], maxBytes: 50_000 }).catch((e: unknown) => e);
    expect(isPackTooLarge(err)).toBe(true);
  });
});

describe('sparseClone', () => {
  it('downloads the history without contents, then only the included files, into a clean partial clone git accepts', async () => {
    const s = serve();
    const dir = tempDir('gesparse-clone-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    const phases = new Set<string>();
    const r = await sparseClone({ fs, http: s.http, url: s.url, include: docs, onProgress: (p) => phases.add(p.phase) });
    expect(r).toMatchObject({ branch: 'main', head: git(s.bare, ['rev-parse', 'main']), checkedOut: 4, outside: 2, tooLarge: [], mode: 'filter' });
    expect([...phases]).toEqual(['connecting', 'history', 'files', 'writing']);
    // v2: capabilities, ls-refs, the history, one batch of files
    expect(s.http.stats.log).toEqual(['GET refs?service=git-upload-pack', 'POST git-upload-pack', 'POST git-upload-pack', 'POST git-upload-pack']);

    // Only the included files are on disk; the others are in the index, outside the sparse checkout.
    expect(git(dir, ['ls-files', '-t']).split('\n').sort()).toEqual(
      ['H .gitedit/config.yml', 'H README.md', 'H docs/guides/deploy.md', 'H docs/img/logo.png', 'S package.json', 'S src/main.ts'].sort(),
    );
    const index = readIndexEntries((await fs.promises.readFile('/.git/index')) as Uint8Array);
    expect(index.filter((e) => e.skipWorktree).map((e) => e.path)).toEqual(['package.json', 'src/main.ts']);
    expect(await fs.promises.stat('/src/main.ts').catch((e: { code: string }) => e.code)).toBe('ENOENT');

    // git: a clean partial clone of the right commit, its objects complete once the promisor remote is asked.
    expect(git(dir, ['status', '--porcelain=v2'])).toBe('');
    expect(git(dir, ['config', 'extensions.partialclone'])).toBe('origin');
    expect(git(dir, ['rev-parse', 'HEAD', 'origin/main'])).toBe(`${r.head}\n${r.head}`);
    expect(git(dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('2');
    // The web engine's status agrees (and never hashes the files it wrote: their times match the index).
    expect(await webStatus({ fs, dir: '/', execBit: false })).toEqual([]);
    // Only the included blobs of the last commit were downloaded: the first version of the page is missing.
    const oldPage = git(s.bare, ['rev-parse', 'main~1:docs/guides/deploy.md']);
    await expect(iso.readBlob({ fs, dir: '/', oid: oldPage })).rejects.toMatchObject({ code: 'NotFoundError' });
    await fetchBlobs({ fs, http: s.http, url: s.url, oids: [oldPage] });
    expect(new TextDecoder().decode((await iso.readBlob({ fs, dir: '/', oid: oldPage })).blob)).toBe('# Deploy\n\nSteps.\n');
    // git fsck passes (it lists promisor objects as dangling, as on a clone with `git clone --filter=blob:none`).
    const fsck = git(dir, ['fsck', '--no-progress', '--connectivity-only'])
      .split('\n')
      .filter((l) => l !== '' && !l.startsWith('dangling '));
    expect(fsck).toEqual([]);
  });

  it('makes a folder the browser may write git in as a local folder only when every file is checked out', async () => {
    // The web app's local folder test (apps/e2e/tests/webapp/local-folder.spec.ts) stands in a clone for a folder of
    // the computer. One that left code on the git host marks it skip-worktree, which keeps a local folder's git
    // read-only (review of the round 3 fixes), so that test clones a repository of pages only.
    const s = serve();
    const blocker = async (include: (p: RelPath) => boolean) => {
      const fs = createIsoGitFs(await createTestFileSystem(tempDir('gesparse-local-')));
      const r = await sparseClone({ fs, http: s.http, url: s.url, include });
      return { outside: r.outside, blocker: localGitWriteBlocker(await inspectLocalRepository(fs, { maxPackBytes: 1e9 })) };
    };
    const sparse = await blocker(docs);
    expect(sparse.outside).toBe(2);
    expect(sparse.blocker).toMatchObject({ code: 'READ_ONLY', details: { reason: 'local-git-read-only', problem: 'skip-worktree' } });
    expect(await blocker(() => true)).toEqual({ outside: 0, blocker: null });
  });

  it('leaves out a file that alone is over the pack limit, and keeps the rest', async () => {
    const s = serve({ big: 300_000 });
    const dir = tempDir('gesparse-big-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    const r = await sparseClone({ fs, http: s.http, url: s.url, include: docs, maxPackBytes: 100_000, batchSize: 10 });
    expect(r.tooLarge).toEqual(['docs/video.png']);
    expect(r.checkedOut).toBe(4);
    expect(git(dir, ['ls-files', '-t', 'docs/video.png'])).toBe('S docs/video.png');
    expect(git(dir, ['status', '--porcelain=v2'])).toBe('');
  });

  it('refuses a repository whose history alone is over the limit', async () => {
    const s = serve();
    const dir = tempDir('gesparse-hist-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    const err = await sparseClone({ fs, http: s.http, url: s.url, include: docs, maxPackBytes: 100 }).catch((e: unknown) => e);
    expect(isPackTooLarge(err)).toBe(true);
  });

  it('refuses a main branch whose name could not go into the config (F58 security review, S5)', async () => {
    for (const filter of [true, false]) {
      const s = serve({ filter });
      // Packed, because Windows cannot create the loose ref file `refs/heads/say"hi`.
      packRef(s.bare, 'refs/heads/say"hi', git(s.bare, ['rev-parse', 'main']));
      git(s.bare, ['update-ref', '-d', 'refs/heads/main']);
      git(s.bare, ['symbolic-ref', 'HEAD', 'refs/heads/say"hi']);
      const dir = tempDir('gesparse-quote-');
      const fs = createIsoGitFs(await createTestFileSystem(dir));
      await expect(sparseClone({ fs, http: s.http, url: s.url, include: docs })).rejects.toMatchObject({ code: 'INVALID_REF' });
      expect(nodeFs.existsSync(nodePath.join(dir, '.git', 'config')) ? nodeFs.readFileSync(nodePath.join(dir, '.git', 'config'), 'utf8') : '').not.toContain(
        'say',
      );
      // Nor a ref: the name is checked before anything is fetched (on Windows, writing that ref file failed first).
      const refs = (await iso.listBranches({ fs, dir: '/', remote: 'origin' }).catch((): string[] => [])).concat(
        await iso.listBranches({ fs, dir: '/' }).catch((): string[] => []),
      );
      expect(refs.filter((r) => r.includes('say'))).toEqual([]);
    }
  });

  it('falls back to the whole branch on a server that cannot filter', async () => {
    const s = serve({ filter: false });
    const dir = tempDir('gesparse-nofilter-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    const r = await sparseClone({ fs, http: s.http, url: s.url, include: docs });
    expect(r).toMatchObject({ branch: 'main', mode: 'full', checkedOut: 4, outside: 2 });
    expect(git(dir, ['status', '--porcelain=v2'])).toBe('');
    expect(git(dir, ['fsck', '--no-progress'])).toBe('');
    expect(git(dir, ['ls-files', '-t', 'src/main.ts'])).toBe('S src/main.ts');
  });

  it('refuses a default branch that is not a branch, or an object id that is not one (F58 review part 2, L3)', async () => {
    const s = serve();
    const main = git(s.bare, ['rev-parse', 'main']);
    const lies: ((line: string) => string)[] = [
      // HEAD names a tag, and the server lists it although only branches were asked for.
      (l) => l.replaceAll('refs/heads/main', 'refs/tags/main'),
      (l) => l.replaceAll(main, 'z'.repeat(40)),
    ];
    for (const lie of lies) {
      const dir = tempDir('gesparse-lie-');
      const fs = createIsoGitFs(await createTestFileSystem(dir));
      await expect(sparseClone({ fs, http: lyingLsRefs(s.http, lie), url: s.url, include: docs })).rejects.toMatchObject({
        code: 'NETWORK',
        details: { reason: 'bad-ref' },
      });
    }
  });

  it('keeps the pack size limit when fetching from a server that cannot filter (F58 review part 2, L1)', async () => {
    const s = serve({ filter: false });
    const dir = tempDir('gesparse-fetchcap-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    await sparseClone({ fs, http: s.http, url: s.url, include: docs });
    let n = 1;
    const bytes = new Uint8Array(200_000).map(() => ((n ^= n << 13), (n ^= n >>> 17), (n ^= n << 5), n & 0xff));
    writeFiles(s.work, { 'docs/video.png': bytes });
    git(s.work, ['add', '-A']);
    git(s.work, ['commit', '-q', '-m', 'big']);
    git(s.work, ['push', '-q', s.bare, 'main']);
    const err = await webFetch({ store: { fs, cache: {} }, remote: 'origin', http: s.http, url: s.url, maxPackBytes: 50_000 }).catch((e: unknown) => e);
    expect(isPackTooLarge(err)).toBe(true);
    // Under the limit, the same fetch goes through.
    await expect(webFetch({ store: { fs, cache: {} }, remote: 'origin', http: s.http, url: s.url, maxPackBytes: 1 << 20 })).resolves.toMatchObject({
      defaultBranch: 'main',
    });
  });

  it('leaves out a branch whose name is not NFC, which the browser would store as its NFC twin (F58 review part 2)', async () => {
    const nfd = 'cafe\u0301';
    const s = serve();
    const dir = tempDir('gesparse-nfdbranch-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    await sparseClone({ fs, http: s.http, url: s.url, include: docs });
    git(s.bare, ['branch', nfd, 'main']);
    git(s.bare, ['branch', 'docs/new', 'main']);
    const r = await webFetch({ store: { fs, cache: {} }, remote: 'origin', http: s.http, url: s.url, maxPackBytes: 1 << 20 });
    expect(r.updatedRefs.map((u) => u.ref)).toEqual(['refs/remotes/origin/docs/new']);
    // A clone whose main branch has such a name is refused before anything is written.
    git(s.bare, ['symbolic-ref', 'HEAD', `refs/heads/${nfd}`]);
    const other = createIsoGitFs(await createTestFileSystem(tempDir('gesparse-nfdmain-')));
    await expect(sparseClone({ fs: other, http: s.http, url: s.url, include: docs })).rejects.toMatchObject({ code: 'INVALID_REF' });
  });

  it('says why a server that cannot filter cannot be fetched from when a branch name is not NFC (F58 review part 2)', async () => {
    const s = serve({ filter: false });
    const dir = tempDir('gesparse-nfdfull-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    await sparseClone({ fs, http: s.http, url: s.url, include: docs });
    git(s.bare, ['branch', 'cafe\u0301', 'main']);
    await expect(webFetch({ store: { fs, cache: {} }, remote: 'origin', http: s.http, url: s.url, maxPackBytes: 1 << 20 })).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'web-nfd-name' },
    });
  });

  it("reads a server's version 1 ref list under the answer limit, not the pack limit (F58 review part 2, L2)", async () => {
    const s = serve({ filter: false });
    const capped = cappedHttp({ http: s.http, maxAnswerBytes: 64 }, 1 << 20, () => {});
    // isomorphic-git reports the cut-off list as an empty answer: what matters is that reading it stopped.
    await expect(iso.getRemoteInfo({ http: capped, url: s.url })).rejects.toBeInstanceOf(Error);
    expect((await iso.getRemoteInfo({ http: cappedHttp({ http: s.http }, 0, () => {}), url: s.url })).HEAD).toBe('refs/heads/main');
  });

  it('stops when cancelled', async () => {
    const s = serve();
    const dir = tempDir('gesparse-cancel-');
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    const ac = new AbortController();
    const err = await sparseClone({
      fs,
      http: s.http,
      url: s.url,
      include: docs,
      signal: ac.signal,
      onProgress: (p) => {
        if (p.phase === 'files') ac.abort();
      },
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'CANCELLED' });
  });
});
