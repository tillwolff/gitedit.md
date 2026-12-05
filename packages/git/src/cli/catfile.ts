import { GitEditError, type ProcessHandle } from '@gitedit/platform';
import { utf8 } from './util';

export interface CatFileObject {
  readonly oid: string;
  readonly type: string;
  readonly bytes: Uint8Array;
}

interface Pending {
  resolve(o: CatFileObject | null): void;
  reject(e: unknown): void;
}

/**
 * One long-lived `git cat-file --batch-command --buffer` child per repository (IMPLEMENTATION 3.7 "Process cost").
 * Requests are pipelined: each `read`/`readMany` call writes its `contents <spec>` lines plus `flush` and consumes
 * the answers in order. The child is closed after `idleMs` without requests, because its open pack handles make
 * another tool's `git gc` fail on Windows. A crashed child rejects the pending reads; the next read restarts it.
 */
export class CatFileReader {
  readonly #start: () => ProcessHandle;
  readonly #idleMs: number;
  #proc: ProcessHandle | null = null;
  #pending: Pending[] = [];
  #idle: ReturnType<typeof setTimeout> | null = null;
  #stderr = '';
  // parser state
  #header: Uint8Array[] = [];
  #body: Uint8Array | null = null;
  #bodyPos = 0;
  #bodyMeta: { oid: string; type: string } | null = null;
  #needLf = false;
  #disposed = false;
  /** Number of children started (diagnostics, tests). */
  spawned = 0;

  constructor(start: () => ProcessHandle, o: { idleMs?: number } = {}) {
    this.#start = start;
    this.#idleMs = o.idleMs ?? 10_000;
  }

  get running(): boolean {
    return this.#proc !== null;
  }

  /** Reads one object (`<oid>`, `<rev>:<path>`, `:0:<path>`). `null` when missing or ambiguous. */
  read(spec: string): Promise<CatFileObject | null> {
    return this.#send([spec])[0]!;
  }

  /** Pipelines many reads; results keep the request order. */
  readMany(specs: readonly string[]): Promise<CatFileObject | null>[] {
    return this.#send(specs);
  }

  close(): void {
    this.#clearIdle();
    const p = this.#proc;
    this.#proc = null;
    if (p) {
      try {
        p.endInput();
      } catch {
        // already closed
      }
      const killTimer = setTimeout(() => p.kill(), 1000);
      void p.exited.finally(() => clearTimeout(killTimer));
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.close();
    this.#failAll(new GitEditError('CANCELLED', 'The repository was closed.'));
  }

  #send(specs: readonly string[]): Promise<CatFileObject | null>[] {
    if (this.#disposed) return specs.map(() => Promise.reject(new GitEditError('CANCELLED', 'The repository was closed.')));
    for (const s of specs) {
      if (/[\n\0]/.test(s)) return specs.map(() => Promise.reject(new GitEditError('INVALID_ARGUMENT', 'Invalid object name.', { details: { spec: s } })));
    }
    this.#clearIdle();
    const proc = this.#ensure();
    const promises = specs.map(
      (_) =>
        new Promise<CatFileObject | null>((resolve, reject) => {
          this.#pending.push({ resolve, reject });
        }),
    );
    proc.write(`${specs.map((s) => `contents ${s}\n`).join('')}flush\n`);
    return promises;
  }

  #ensure(): ProcessHandle {
    if (this.#proc) return this.#proc;
    this.spawned++;
    const p = this.#start();
    this.#proc = p;
    this.#stderr = '';
    this.#resetParser();
    p.onStdout((chunk) => {
      if (this.#proc === p) this.#feed(chunk);
    });
    p.onStderr((t) => {
      this.#stderr = (this.#stderr + t).slice(-4096);
    });
    void p.exited.then(
      () => this.#onExit(p),
      () => this.#onExit(p),
    );
    return p;
  }

  #onExit(p: ProcessHandle): void {
    if (this.#proc === p) this.#proc = null;
    if (this.#pending.length > 0 && !this.#proc) {
      this.#failAll(new GitEditError('GIT_FAILED', 'git cat-file stopped unexpectedly.', { details: { stderr: this.#stderr } }));
    }
  }

  #failAll(e: unknown): void {
    const pending = this.#pending;
    this.#pending = [];
    for (const r of pending) r.reject(e);
    this.#resetParser();
  }

  #resetParser(): void {
    this.#header = [];
    this.#body = null;
    this.#bodyPos = 0;
    this.#bodyMeta = null;
    this.#needLf = false;
  }

  #feed(chunk: Uint8Array): void {
    let i = 0;
    while (i < chunk.length) {
      if (this.#needLf) {
        // The LF that terminates every object's content.
        i++;
        this.#needLf = false;
        this.#complete({ oid: this.#bodyMeta!.oid, type: this.#bodyMeta!.type, bytes: this.#body! });
        continue;
      }
      if (this.#body) {
        const n = Math.min(this.#body.length - this.#bodyPos, chunk.length - i);
        this.#body.set(chunk.subarray(i, i + n), this.#bodyPos);
        this.#bodyPos += n;
        i += n;
        if (this.#bodyPos === this.#body.length) this.#needLf = true;
        continue;
      }
      const nl = chunk.indexOf(10, i);
      if (nl < 0) {
        this.#header.push(chunk.slice(i));
        return;
      }
      this.#header.push(chunk.subarray(i, nl));
      i = nl + 1;
      const line = utf8(joinBytes(this.#header));
      this.#header = [];
      this.#onHeader(line);
    }
  }

  #onHeader(line: string): void {
    if (/ (missing|ambiguous)$/.test(line)) {
      this.#complete(null);
      return;
    }
    const m = /^([0-9a-f]+) (\S+) (\d+)$/.exec(line);
    if (!m) {
      this.#failAll(new GitEditError('PARSE_ERROR', 'Unexpected git cat-file output.', { details: { line: line.slice(0, 200) } }));
      this.close();
      return;
    }
    const size = Number(m[3]);
    this.#bodyMeta = { oid: m[1]!, type: m[2]! };
    this.#body = new Uint8Array(size);
    this.#bodyPos = 0;
    if (size === 0) this.#needLf = true;
  }

  #complete(o: CatFileObject | null): void {
    this.#body = null;
    this.#bodyMeta = null;
    this.#bodyPos = 0;
    const p = this.#pending.shift();
    p?.resolve(o);
    if (this.#pending.length === 0) this.#armIdle();
  }

  #armIdle(): void {
    this.#clearIdle();
    if (!this.#proc) return;
    this.#idle = setTimeout(() => this.close(), this.#idleMs);
    // Do not keep a Node event loop alive for the idle timer.
    (this.#idle as { unref?: () => void }).unref?.();
  }

  #clearIdle(): void {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = null;
  }
}

function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
