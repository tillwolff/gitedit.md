import { markdownRefusalError, markdownRefusalOf, markdownSizeRefusal, markdownTimeLimitMs, type MarkdownRefusal, type PageStructure } from '@gitedit/markdown';
import type { RelPath } from '@gitedit/platform';
import type { PageReader } from '@gitedit/workspace';
import type { ParseCore, ParseIndexRequest, ParseIndexResult, ParseMessage, ParseReply } from './parseCore';

/**
 * The parser in the calling thread, loaded on first use: the main thread's start page must not bring micromark along
 * (the web app's first-load budget), and a guard whose worker runs never needs it.
 */
const loadCore = (): Promise<ParseCore> => import('./parseCore').then((m) => m.createParseCore());

/**
 * Whole pages parsed in a worker that is ended when one page takes the Markdown parser too long (R3-15, #186).
 *
 * micromark's time for some shapes of text grows with the square of their length or faster, and no list of such shapes
 * can be complete for a parser we do not control. So a reader that must stay responsive does not parse a page somebody
 * else wrote itself: the workspace worker has its indexes made here ({@link PageParser.index}), and the main thread
 * asks here first before it parses a page or hands it to the markdown worker ({@link PageParser.check}). One request
 * runs at a time; past `markdownTimeLimitMs` of its length (2 s, plus 10 ms per 1,024 characters) the worker is
 * ended, the request refused (`time`), and the next request starts a new worker. Pages past the length or nesting
 * limits, or that the parser throws on, are refused as well (`parseWithinLimits`). The page and why are named in the
 * `PARSE_ERROR` of {@link markdownRefusalError}.
 *
 * A worker that does not start (no `ready` within {@link PageParserOptions.startTimeoutMs}, or an error before it) is
 * not a page's fault: the guard then parses in the calling thread, as the app did before, and says so once.
 */
export interface PageParser extends PageReader {
  /**
   * `null` when the page may be parsed in a thread that must not be held up, else why not. Answers for the same text
   * are remembered (by its SHA-256), so a page asked about again is answered at once; so are refusals of
   * {@link index} and {@link read}.
   */
  check(text: string): Promise<MarkdownRefusal | null>;
  /** The page's source map, title heading and full-text document. Rejects `PARSE_ERROR` for a refused page. */
  index(request: ParseIndexRequest): Promise<ParseIndexResult>;
  /** Drops the parse kept for `path` (`ParseIndexRequest.keep`; the page was closed). */
  forget(path: RelPath): void;
  /** Ends the worker; pending requests are refused. */
  dispose(): void;
}

/** The part of a `Worker` the guard uses. */
export interface ParseWorkerLike {
  postMessage(message: ParseMessage): void;
  addEventListener(type: 'message', listener: (e: { readonly data: unknown }) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (e: unknown) => void): void;
  terminate(): void;
}

export interface PageParserOptions {
  /** Starts a parse worker (`spawnParseWorker` of `@gitedit/app/workers/parse`). */
  readonly spawn: () => ParseWorkerLike;
  /** The time a request may take (default `markdownTimeLimitMs` of the text's length). */
  readonly timeLimitMs?: (chars: number) => number;
  /** The time a new worker has to say it runs (default 10 s); then the guard parses in the calling thread. */
  readonly startTimeoutMs?: number;
  /** A worker that did not start (default `console.error`). */
  readonly onError?: (err: unknown) => void;
}

/** Texts whose answer is remembered (by SHA-256). */
const KNOWN_TEXTS = 1024;

interface Job {
  readonly id: number;
  readonly message: ParseMessage & { readonly id: number };
  readonly chars: number;
  /** The text's SHA-256 (what is known of it is remembered by this). */
  readonly key: string;
  readonly path: RelPath | undefined;
  readonly resolve: (value: ParseIndexResult | null) => void;
  readonly reject: (err: unknown) => void;
}

interface Slot {
  readonly worker: ParseWorkerLike;
  ready: boolean;
  /** The ready wait, then the running request's time limit. */
  timer: ReturnType<typeof setTimeout> | null;
}

export function createPageParser(o: PageParserOptions): PageParser {
  const limit = o.timeLimitMs ?? markdownTimeLimitMs;
  const startTimeoutMs = o.startTimeoutMs ?? 10_000;
  const onError = o.onError ?? ((err: unknown) => console.error('[gitedit] parse worker', err));
  const queue: Job[] = [];
  let running: Job | null = null;
  let slot: Slot | null = null;
  /** The worker could not be started: requests run in the calling thread from now on. */
  let local: Promise<ParseCore> | null = null;
  let disposed = false;
  let nextId = 1;
  /** What is known of texts by their SHA-256: a refusal, or `null` for a text that was parsed within the limits. */
  const answers = new Map<string, MarkdownRefusal | null>();
  const remember = (key: string, answer: MarkdownRefusal | null) => {
    // Most recently used last: the oldest answers go first. A closed guard's refusal says nothing about the page.
    if (disposed) return;
    answers.delete(key);
    answers.set(key, answer);
    if (answers.size > KNOWN_TEXTS) answers.delete(answers.keys().next().value!);
  };
  const closed = (path?: RelPath) => markdownRefusalError({ kind: 'error', message: 'The parse worker was closed.' }, path);

  const finish = (job: Job, reply: { value: ParseIndexResult | null } | { refusal: MarkdownRefusal }) => {
    if ('refusal' in reply) job.reject(markdownRefusalError(reply.refusal, job.path));
    else job.resolve(reply.value);
  };

  const end = (s: Slot) => {
    if (s.timer !== null) clearTimeout(s.timer);
    s.timer = null;
    if (slot === s) slot = null;
    s.worker.terminate();
  };

  /** The worker did not start: every request from now on (and those waiting) runs in this thread. */
  const fallBack = (s: Slot, why: unknown) => {
    end(s);
    if (!local) {
      local = loadCore();
      onError(
        new Error(`The parse worker did not start; pages are parsed without a time limit. ${why instanceof Error ? why.message : String(why ?? '')}`.trim()),
      );
    }
    pump();
  };

  const spawn = (): Slot => {
    const s: Slot = { worker: o.spawn(), ready: false, timer: null };
    s.worker.addEventListener('message', (e) => {
      if (slot !== s) return;
      const reply = e.data as ParseReply;
      if ('ready' in reply) {
        if (s.timer !== null) clearTimeout(s.timer);
        s.timer = null;
        s.ready = true;
        return pump();
      }
      const job = running;
      if (!job || reply.id !== job.id) return;
      if (s.timer !== null) clearTimeout(s.timer);
      s.timer = null;
      running = null;
      finish(job, reply);
      pump();
    });
    const failed = (e: unknown) => {
      if (slot !== s) return;
      if (!s.ready) return fallBack(s, e);
      // The worker ended under a request (out of memory, a stack the parser used up outside a catch): that page's fault.
      end(s);
      const job = running;
      running = null;
      if (job) finish(job, { refusal: { kind: 'error', message: 'The parse worker ended while it read this page.' } });
      pump();
    };
    s.worker.addEventListener('error', failed);
    s.worker.addEventListener('messageerror', failed);
    s.timer = setTimeout(() => {
      if (slot === s && !s.ready) fallBack(s, new Error(`No answer within ${startTimeoutMs} ms.`));
    }, startTimeoutMs);
    return s;
  };

  const pump = (): void => {
    if (disposed || running) return;
    const job = queue.shift();
    if (!job) return;
    // Refused while it waited (the same text asked for by another index): not run again.
    const refused = answers.get(job.key);
    if (refused) {
      finish(job, { refusal: refused });
      return pump();
    }
    if (local) {
      // One at a time, as in the worker.
      running = job;
      void local.then(
        (core) => {
          const reply = core.handle(job.message);
          running = null;
          if (reply && !('ready' in reply)) finish(job, reply);
          pump();
        },
        (err: unknown) => {
          running = null;
          job.reject(err);
          pump();
        },
      );
      return;
    }
    if (!slot) {
      try {
        slot = spawn();
      } catch (err) {
        // `new Worker` itself threw (a CSP or a browser without module workers).
        local = loadCore();
        onError(err);
      }
      queue.unshift(job);
      return pump();
    }
    const s = slot;
    if (!s.ready) {
      queue.unshift(job);
      return;
    }
    running = job;
    s.timer = setTimeout(() => {
      if (slot !== s || running !== job) return;
      // The page took longer than its limit: the worker is ended, and the next request starts another.
      end(s);
      running = null;
      finish(job, { refusal: { kind: 'time', limitMs: limit(job.chars) } });
      pump();
    }, limit(job.chars));
    s.worker.postMessage(job.message);
  };

  /**
   * Runs one request in the worker. A text refused before is refused at once (also for another kind of request: the
   * page tree's index, search and the link index each ask for a page once, and a slow page would cost each its time
   * limit), and so is a text past the length limit.
   */
  const request = async (
    message: { op: 'check'; text: string } | { op: 'index'; request: ParseIndexRequest },
    path?: RelPath,
    known?: string,
  ): Promise<ParseIndexResult | null> => {
    if (disposed) throw closed(path);
    const text = message.op === 'check' ? message.text : message.request.text;
    const size = markdownSizeRefusal(text);
    if (size) throw markdownRefusalError(size, path);
    const key = known ?? (await textKey(text));
    const refused = answers.get(key);
    if (refused) {
      remember(key, refused);
      throw markdownRefusalError(refused, path);
    }
    if (disposed) throw closed(path);
    try {
      const value = await new Promise<ParseIndexResult | null>((resolve, reject) => {
        const id = nextId++;
        queue.push({ id, message: { ...message, id }, chars: text.length, key, path, resolve, reject });
        pump();
      });
      remember(key, null);
      return value;
    } catch (err) {
      const refusal = markdownRefusalOf(err);
      if (refusal) remember(key, refusal);
      throw err;
    }
  };

  const checking = new Map<string, Promise<MarkdownRefusal | null>>();

  return {
    async check(text) {
      const size = markdownSizeRefusal(text);
      if (size) return size;
      const key = await textKey(text);
      if (answers.has(key)) {
        const known = answers.get(key)!;
        remember(key, known);
        return known;
      }
      let p = checking.get(key);
      if (!p) {
        p = request({ op: 'check', text }, undefined, key).then(
          () => null,
          (err: unknown) => {
            const refusal = markdownRefusalOf(err);
            if (!refusal) throw err;
            return refusal;
          },
        );
        checking.set(key, p);
        const done = () => checking.delete(key);
        p.then(done, done);
      }
      return p;
    },
    async index(req) {
      return (await request({ op: 'index', request: req }, req.search?.path ?? req.keep))!;
    },
    async read(text, path): Promise<PageStructure> {
      const r = (await request({ op: 'index', request: { text } }, path))!;
      return { map: r.map, title: r.title, name: r.name };
    },
    forget(path) {
      if (local) void local.then((core) => core.forget(path));
      else if (slot?.ready) slot.worker.postMessage({ op: 'forget', path });
    },
    dispose() {
      disposed = true;
      if (slot) end(slot);
      const pending = [...(running ? [running] : []), ...queue.splice(0)];
      running = null;
      for (const job of pending) job.reject(closed(job.path));
    },
  };
}

/**
 * The guard's work in the calling thread, without a time limit (the length and nesting limits apply): tests, the mock
 * services and tools.
 */
export function localPageParser(): PageParser {
  let core: Promise<ParseCore> | null = null;
  const run = async <T>(f: (c: ParseCore) => T) => f(await (core ??= loadCore()));
  const value = (r: { value: ParseIndexResult } | { refusal: MarkdownRefusal }, path?: RelPath) => {
    if ('refusal' in r) throw markdownRefusalError(r.refusal, path);
    return r.value;
  };
  return {
    check: (text) => run((c) => markdownSizeRefusal(text) ?? c.check(text)),
    index: (req) => run((c) => value(c.index(req), req.search?.path ?? req.keep)),
    async read(text, path) {
      const r = await run((c) => value(c.index({ text }), path));
      return { map: r.map, title: r.title, name: r.name };
    },
    forget(path) {
      void run((c) => c.forget(path));
    },
    dispose() {},
  };
}

/** The SHA-256 of a text's UTF-8 bytes, as hex (the key of remembered answers: no text can be made to stand for another). */
async function textKey(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}
