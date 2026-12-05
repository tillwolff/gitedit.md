import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLineSplitter, createNodeProcessRunner, mergeEnv, parseLoginShellOutput, whichIn } from '../src/index';
import { dec, isAlive, isWindows, tempDir, waitFor } from './helpers';

const node = process.execPath;
let dir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ dir, cleanup } = await tempDir('gepp-'));
});

afterEach(async () => {
  await cleanup();
});

describe('run', () => {
  const runner = createNodeProcessRunner();

  it('runs without a shell: args verbatim, binary stdout, stderr text, exit code', async () => {
    const script =
      'process.stdout.write(Buffer.from([0,255,10,13])); process.stdout.write(JSON.stringify(process.argv.slice(1))); process.stderr.write("wärning\\n"); process.exit(3)';
    const args = ['-e', script, '--', 'a b', '$HOME', '"quoted"', '*.md', '&& echo pwned', ''];
    const r = await runner.run(node, args, { cwd: dir });
    expect(r.exitCode).toBe(3);
    expect(r.signal).toBeNull();
    expect([...r.stdout.subarray(0, 4)]).toEqual([0, 255, 10, 13]);
    expect(JSON.parse(dec(r.stdout.subarray(4)))).toEqual(['a b', '$HOME', '"quoted"', '*.md', '&& echo pwned', '']);
    expect(r.stderr).toBe('wärning\n');
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    // The stdout buffer is exclusively owned (transferable).
    expect(r.stdout.byteOffset).toBe(0);
    expect(r.stdout.buffer.byteLength).toBe(r.stdout.byteLength);
  });

  it('merges env over a sanitized environment, uses cwd and writes stdin', async () => {
    process.env.NODE_OPTIONS_TEST_LEAK = 'x';
    const r = await runner.run(
      node,
      [
        '-e',
        'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify({s,cwd:process.cwd(),lang:process.env.LANGUAGE,gone:process.env.GITEDIT_GONE ?? null,opts:process.env.NODE_OPTIONS ?? null,el:process.env.ELECTRON_RUN_AS_NODE ?? null})))',
      ],
      {
        cwd: dir,
        env: { LANGUAGE: 'C', GITEDIT_GONE: undefined },
        stdin: 'hello\nworld',
      },
    );
    delete process.env.NODE_OPTIONS_TEST_LEAK;
    const out = JSON.parse(dec(r.stdout)) as Record<string, unknown>;
    expect(out).toMatchObject({ s: 'hello\nworld', lang: 'C', gone: null, opts: null, el: null });
    expect((await fsp.realpath(out.cwd as string)).toLowerCase()).toBe((await fsp.realpath(dir)).toLowerCase());
  });

  it('streams lines from stdout and stderr (\\n, \\r\\n and \\r)', async () => {
    const outLines: string[] = [];
    const errLines: string[] = [];
    await runner.run(
      node,
      ['-e', 'process.stdout.write("one\\r\\ntwo\\nthr"); setTimeout(()=>{process.stdout.write("ee\\n"); process.stderr.write("10%\\r50%\\r100%\\n")}, 20)'],
      {
        cwd: dir,
        onStdoutLine: (l) => outLines.push(l),
        onStderrLine: (l) => errLines.push(l),
      },
    );
    expect(outLines).toEqual(['one', 'two', 'three']);
    expect(errLines).toEqual(['10%', '50%', '100%']);
  });

  it('spawn failures reject: NOT_FOUND for a missing program, INVALID_ARGUMENT for a missing cwd', async () => {
    await expect(runner.run('gitedit-no-such-program', ['x'], { cwd: dir })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(runner.run(node, ['-e', '1'], { cwd: nodePath.join(dir, 'missing') })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('timeout kills the child and rejects TIMEOUT', async () => {
    const t = Date.now();
    await expect(runner.run(node, ['-e', 'setInterval(()=>{}, 1000)'], { cwd: dir, timeoutMs: 300 })).rejects.toMatchObject({
      code: 'TIMEOUT',
      retryable: true,
    });
    expect(Date.now() - t).toBeLessThan(4000);
  });

  it('the output size guard kills the child and rejects IO_ERROR', async () => {
    await expect(
      runner.run(node, ['-e', 'const b=Buffer.alloc(65536,97); const w=()=>{while(process.stdout.write(b)){}; process.stdout.once("drain", w)}; w()'], {
        cwd: dir,
        maxBuffer: 1024 * 1024,
      }),
    ).rejects.toMatchObject({
      code: 'IO_ERROR',
    });
  });

  it('an already aborted signal rejects without spawning', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(runner.run(node, ['-e', '1'], { cwd: dir, signal: ac.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('abort kills the whole process tree (taskkill /T /F on Windows, process group elsewhere)', async () => {
    const pidFile = nodePath.join(dir, 'grandchild.pid');
    const grandchild = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(()=>{}, 1000)`;
    const parent = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" }); setInterval(()=>{}, 1000)`;
    const ac = new AbortController();
    const running = runner.run(node, ['-e', parent], { cwd: dir, signal: ac.signal });
    const gpid = Number(await waitFor(() => fsp.readFile(pidFile, 'utf8').catch(() => '')));
    expect(isAlive(gpid)).toBe(true);
    ac.abort();
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' });
    await waitFor(() => !isAlive(gpid), 5000);
  });
});

describe('spawn (streaming)', () => {
  const runner = createNodeProcessRunner();

  it('streams stdin to a long-lived child and reads stdout incrementally', async () => {
    const h = runner.spawn(
      node,
      ['-e', 'process.stdin.on("data", d => process.stdout.write(String(d).toUpperCase())); process.stdin.on("end", () => process.exit(7))'],
      { cwd: dir },
    );
    expect(typeof h.pid).toBe('number');
    const chunks: string[] = [];
    h.onStdout((c) => chunks.push(dec(c)));
    h.write('abc');
    await waitFor(() => chunks.join('') === 'ABC');
    h.write(new TextEncoder().encode('def\n'));
    await waitFor(() => chunks.join('') === 'ABCDEF\n');
    h.endInput();
    expect(await h.exited).toEqual({ exitCode: 7, signal: null });
  });

  it('line streams and stderr', async () => {
    const h = runner.spawn(node, ['-e', 'console.log("a"); console.log("b"); console.error("e1"); process.stdout.write("tail")'], { cwd: dir });
    const lines: string[] = [];
    const errs: string[] = [];
    h.onStdoutLine((l) => lines.push(l));
    h.onStderrLine((l) => errs.push(l));
    await h.exited;
    await waitFor(() => lines.length === 3);
    expect(lines).toEqual(['a', 'b', 'tail']);
    expect(errs).toEqual(['e1']);
  });

  it('kill() and the abort signal end the child; spawn errors surface through onError', async () => {
    const h = runner.spawn(node, ['-e', 'setInterval(()=>{}, 1000)'], { cwd: dir });
    await h.killTree();
    const ex = await h.exited;
    expect(isWindows ? ex.exitCode !== 0 : ex.signal !== null || ex.exitCode !== 0).toBe(true);

    const ac = new AbortController();
    const h2 = runner.spawn(node, ['-e', 'setInterval(()=>{}, 1000)'], { cwd: dir, signal: ac.signal });
    ac.abort();
    await h2.exited;

    const h3 = runner.spawn('gitedit-no-such-program', [], { cwd: dir });
    const err = await new Promise<{ code: string }>((resolve) => h3.onError(resolve));
    expect(err.code).toBe('NOT_FOUND');
    expect((await h3.exited).exitCode).toBe(-1);
  });

  it('timeoutMs kills a streaming child', async () => {
    const h = runner.spawn(node, ['-e', 'setInterval(()=>{}, 1000)'], { cwd: dir, timeoutMs: 200 });
    const t = Date.now();
    await h.exited;
    expect(Date.now() - t).toBeLessThan(4000);
  });
});

describe('which, env and helpers', () => {
  it('which finds programs on PATH and returns null for missing ones', async () => {
    const runner = createNodeProcessRunner({ loginShellPath: true });
    const found = await runner.which('node');
    expect(found).not.toBeNull();
    expect(nodePath.isAbsolute(found!)).toBe(true);
    expect(!isWindows || found!.toLowerCase().endsWith('.exe')).toBe(true);
    expect(await runner.which('gitedit-no-such-program')).toBeNull();
    expect(await runner.which(node)).toBe(node);
    expect(typeof (await runner.searchPath())).toBe('string');
  });

  it('whichIn searches the given PATH in order', async () => {
    const a = nodePath.join(dir, 'a');
    const b = nodePath.join(dir, 'b');
    await fsp.mkdir(a);
    await fsp.mkdir(b);
    const exe = isWindows ? 'tool.exe' : 'tool';
    await fsp.writeFile(nodePath.join(b, exe), '');
    if (!isWindows) await fsp.chmod(nodePath.join(b, exe), 0o755);
    await fsp.writeFile(nodePath.join(a, isWindows ? 'tool.cmd' : 'tool.txt'), '');
    expect(await whichIn('tool', [a, b].join(nodePath.delimiter))).toBe(nodePath.join(b, exe));
  });

  it.skipIf(isWindows)('whichIn skips files without the exec bit (POSIX)', async () => {
    const a = nodePath.join(dir, 'a');
    const b = nodePath.join(dir, 'b');
    await fsp.mkdir(a);
    await fsp.mkdir(b);
    await fsp.writeFile(nodePath.join(b, 'tool'), '');
    await fsp.chmod(nodePath.join(b, 'tool'), 0o755);
    await fsp.writeFile(nodePath.join(a, 'tool'), '');
    await fsp.chmod(nodePath.join(a, 'tool'), 0o644);
    expect(await whichIn('tool', [a, b].join(nodePath.delimiter))).toBe(nodePath.join(b, 'tool'));
  });

  it('mergeEnv strips Node/Electron variables and merges case-insensitively on Windows', () => {
    const env = mergeEnv(
      { PATH: '/bin', NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1', KEEP: 'k', DROP: 'd' },
      { Path: '/usr/bin', DROP: undefined, NEW: 'n' },
    );
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.KEEP).toBe('k');
    expect(env.DROP).toBeUndefined();
    expect(env.NEW).toBe('n');
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toEqual(isWindows ? ['Path'] : ['PATH', 'Path']);
    expect(env.Path).toBe('/usr/bin');
  });

  it('createLineSplitter handles chunk boundaries inside CRLF and UTF-8 sequences', () => {
    const lines: string[] = [];
    const s = createLineSplitter((l) => lines.push(l));
    const bytes = new TextEncoder().encode('ä€\r\nb\rc\n\nlast');
    for (const b of bytes) s.push(new Uint8Array([b]));
    s.end();
    expect(lines).toEqual(['ä€', 'b', 'c', '', 'last']);
  });

  it('parses the login-shell PATH probe output', () => {
    expect(parseLoginShellOutput('motd noise\n__GITEDIT_PATH__/opt/homebrew/bin:/usr/bin__GITEDIT_PATH__')).toBe('/opt/homebrew/bin:/usr/bin');
    expect(parseLoginShellOutput('no markers')).toBeNull();
  });
});
