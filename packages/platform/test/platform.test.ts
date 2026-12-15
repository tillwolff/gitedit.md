import { describe, expect, it, vi } from 'vitest';
import {
  DisposableStore,
  Emitter,
  GitEditError,
  ValueStore,
  basename,
  deserializeError,
  dirname,
  extname,
  formatShortcut,
  isAbortError,
  isAllowedExternalUrl,
  isGitEditError,
  isInside,
  mapObservable,
  notImplemented,
  relativeLink,
  resolveRelative,
  runTask,
  serializeError,
  stem,
  toGitEditError,
  toRelPath,
  validateFileName,
} from '../src/index';

describe('errors', () => {
  it('round-trips through serialization with code, retryable, details and cause', () => {
    const cause = new GitEditError('IO_ERROR', 'disk busy');
    const err = new GitEditError('LOCKED', 'index.lock held', { details: { path: '.git/index.lock' }, cause });
    const wire = JSON.parse(JSON.stringify(serializeError(err)));
    const back = deserializeError(wire);
    expect(back).toBeInstanceOf(GitEditError);
    expect(back.code).toBe('LOCKED');
    expect(back.retryable).toBe(true);
    expect(back.details).toEqual({ path: '.git/index.lock' });
    expect((back.cause as GitEditError).code).toBe('IO_ERROR');
  });

  it('normalizes foreign errors', () => {
    expect(toGitEditError(new Error('boom')).code).toBe('INTERNAL');
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    expect(isAbortError(abort)).toBe(true);
    expect(toGitEditError(abort).code).toBe('CANCELLED');
    expect(toGitEditError('text').message).toBe('text');
  });

  it('isGitEditError works structurally and filters by code', () => {
    const e = { name: 'GitEditError', code: 'NOT_FOUND', message: 'x' };
    expect(isGitEditError(e)).toBe(true);
    expect(isGitEditError(e, 'LOCKED')).toBe(false);
    expect(GitEditError.is(e, 'NOT_FOUND', 'LOCKED')).toBe(true);
  });

  it('notImplemented throws NOT_IMPLEMENTED', () => {
    expect(() => notImplemented('x')).toThrowError(expect.objectContaining({ code: 'NOT_IMPLEMENTED' }));
  });
});

describe('events', () => {
  it('ValueStore notifies only on change and keeps identity', () => {
    const s = new ValueStore({ n: 1 });
    const seen: number[] = [];
    const off = s.subscribe((v) => seen.push(v.n));
    const first = s.get();
    s.set(first);
    s.update((v) => ({ n: v.n + 1 }));
    off();
    s.set({ n: 9 });
    expect(seen).toEqual([2]);
  });

  it('mapObservable memoizes on source identity', () => {
    const s = new ValueStore({ items: [1, 2, 3] });
    const project = vi.fn((v: { items: number[] }) => v.items.length);
    const len = mapObservable(s, project);
    expect(len.get()).toBe(3);
    expect(len.get()).toBe(3);
    expect(project).toHaveBeenCalledTimes(1);
    const got: number[] = [];
    len.subscribe((v) => got.push(v));
    s.set({ items: [1] });
    expect(got).toEqual([1]);
  });

  it('Emitter isolates throwing listeners; DisposableStore disposes in reverse', () => {
    const e = new Emitter<number>();
    const ok = vi.fn();
    e.subscribe(() => {
      throw new Error('listener');
    });
    e.subscribe(ok);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    e.emit(1);
    spy.mockRestore();
    expect(ok).toHaveBeenCalledWith(1);
    const order: string[] = [];
    const store = new DisposableStore();
    store.add({ dispose: () => order.push('a') });
    store.add({ dispose: () => order.push('b') });
    store.dispose();
    store.dispose();
    expect(order).toEqual(['b', 'a']);
  });
});

describe('tasks', () => {
  it('reports progress and resolves', async () => {
    const t = runTask('Counting', async (ctx) => {
      ctx.report({ phase: 'count', completed: 1, total: 2 });
      ctx.log('line 1');
      return 42;
    });
    await expect(t.result).resolves.toBe(42);
    expect(t.state.get()).toBe('succeeded');
    expect(t.progress.get()).toMatchObject({ phase: 'count', completed: 1, log: ['line 1'] });
  });

  it('cancel rejects with CANCELLED', async () => {
    const t = runTask('Waiting', (ctx) => new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('stop')))));
    t.cancel();
    await expect(t.result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(t.state.get()).toBe('cancelled');
  });

  it('normalizes executor failures', async () => {
    const t = runTask('Failing', async () => {
      throw new GitEditError('LOCKED', 'locked');
    });
    await expect(t.result).rejects.toMatchObject({ code: 'LOCKED', retryable: true });
    expect(t.state.get()).toBe('failed');
  });
});

describe('paths', () => {
  it('normalizes to RelPath', () => {
    expect(toRelPath('docs\\guides\\./deploy.md')).toBe('docs/guides/deploy.md');
    expect(toRelPath('docs/guides/../README.md')).toBe('docs/README.md');
    expect(toRelPath('')).toBe('');
    expect(() => toRelPath('/abs')).toThrowError(expect.objectContaining({ code: 'INVALID_PATH' }));
    expect(() => toRelPath('C:/x')).toThrowError(expect.objectContaining({ code: 'INVALID_PATH' }));
    expect(() => toRelPath('../x')).toThrowError(expect.objectContaining({ code: 'OUTSIDE_WORKSPACE' }));
    expect(toRelPath('Cafe\u0301.md')).toBe('Café.md');
  });

  it('splits names and extensions', () => {
    expect(dirname('docs/guides/deploy.md')).toBe('docs/guides');
    expect(dirname('README.md')).toBe('');
    expect(basename('docs/guides/deploy.md')).toBe('deploy.md');
    expect(extname('a/b/overview.drawio.svg')).toBe('.drawio.svg');
    expect(extname('x.PNG')).toBe('.png');
    expect(extname('.gitignore')).toBe('');
    expect(stem('docs/overview.drawio.png')).toBe('overview');
    expect(isInside('docs/a.md', 'docs')).toBe(true);
    expect(isInside('docsx/a.md', 'docs')).toBe(false);
  });

  it('computes relative links both ways', () => {
    expect(relativeLink('docs/guides/deploy.md', 'docs/runbooks/incident-response.md')).toBe('../runbooks/incident-response.md');
    expect(relativeLink('docs/guides/deploy.md', 'docs/guides/deploy.assets/pipeline.png')).toBe('deploy.assets/pipeline.png');
    expect(relativeLink('docs/guides/deploy.md', 'docs/guides/testing.md', { dotSlash: true })).toBe('./testing.md');
    expect(resolveRelative('docs/guides/deploy.md', '../runbooks/incident-response.md')).toBe('docs/runbooks/incident-response.md');
    expect(resolveRelative('docs/a.md', '../../x.md')).toBeNull();
  });

  it('validates file names', () => {
    expect(validateFileName('deploy.md')).toEqual([]);
    expect(validateFileName('CON.md')).toContain('reserved-windows-name');
    expect(validateFileName('a:b.md')).toContain('invalid-character');
    expect(validateFileName('name.')).toContain('trailing-dot-or-space');
    expect(validateFileName('')).toEqual(['empty']);
  });
});

describe('platform helpers', () => {
  it('allow-lists external URLs', () => {
    expect(isAllowedExternalUrl('https://github.com')).toBe(true);
    expect(isAllowedExternalUrl('mailto:a@b.c')).toBe(true);
    expect(isAllowedExternalUrl('http://example.com')).toBe(false);
    expect(isAllowedExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false);
  });

  it('formats shortcuts like the design', () => {
    expect(formatShortcut('win', ['Mod', 'S'])).toBe('Ctrl S');
    expect(formatShortcut('mac', ['Mod', 'Shift', 'Z'])).toBe('⌘ ⇧ Z');
  });
});

describe('git folder and dot segments (FR-GIT-11, F58 security review S7)', () => {
  it('finds .git in every spelling that reaches the git folder on Windows or macOS', async () => {
    const { hasGitSegment } = await import('../src/paths');
    for (const p of ['.git', '.git/config', 'docs/.GIT', '.git.', '.git. .', '.git ', '.git::$INDEX_ALLOCATION', '.g‌it', '﻿.git', 'GIT~1', 'a/.git~2/b'])
      expect(hasGitSegment(p), `${p}`).toBe(true);
    for (const p of ['', '.gitignore', '.github/workflows', 'docs/git', 'my.git', '.gitkeep', 'git~', 'x/.gita']) expect(hasGitSegment(p), `${p}`).toBe(false);
  });

  it('finds names Windows reads as "." or ".."', async () => {
    const { hasDotSegment } = await import('../src/paths');
    for (const p of ['...', 'docs/.. /x', '. ', 'a/ . /b', '..:x']) expect(hasDotSegment(p), `${p}`).toBe(true);
    for (const p of ['', 'docs/.hidden', '.x.', 'a b', 'docs/v1..2']) expect(hasDotSegment(p), `${p}`).toBe(false);
  });
});

describe('the git folder check on long names (F58 security review, S7)', () => {
  it('takes linear time on a long run of dots and spaces', async () => {
    const { hasGitSegment, hasDotSegment } = await import('../src/paths');
    const long = `${'. '.repeat(100_000)}x`;
    const started = performance.now();
    expect(hasGitSegment(long)).toBe(false);
    expect(hasDotSegment(long)).toBe(false);
    expect(hasGitSegment(`.git${' .'.repeat(100_000)}`)).toBe(true);
    // Quadratic, this took minutes; linear, a few milliseconds.
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
