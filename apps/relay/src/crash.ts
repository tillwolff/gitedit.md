/**
 * What the relay does with an error nothing else handled (F58 review, round 3, hardening): it writes one report to
 * stderr and exits with 1, so the hosting starts a fresh process (Railway's restart policy `ALWAYS`,
 * `.railway/railway.ts`). A process that goes on after such an error may hold half-closed sockets or broken limits.
 *
 * The report names the error's kind (its `name`, and its `code` when that is a plain constant such as `ECONNRESET`)
 * and its stack frames, never its message: a message can hold a client's or git host's address, and the relay logs
 * nothing about connections (apps/relay/README.md, the privacy policy's "The relay").
 */

/** Only Node's own error constants (`ECONNRESET`, `ERR_STREAM_DESTROYED`); anything else is left out. */
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** A stack frame as V8 prints it. */
const FRAME = /^\s+at /;
/** At most this many frames, as V8's default stack. */
const MAX_FRAMES = 10;

export type CrashKind = 'uncaughtException' | 'unhandledRejection';

/** The report for one error: its kind and stack frames, without its message. */
export function crashReport(kind: CrashKind, error: unknown): string {
  const lines = [`relay stopped: ${kind}: ${errorKind(error)}`];
  if (error instanceof Error && typeof error.stack === 'string') {
    // V8 starts the stack with "<name>: <message>", possibly over several lines: cut it off whole, so that no line of a
    // message can pass for a frame, then keep only the frames. A stack that does not start with it (the name or message
    // changed after the stack was read) gives no frames at all.
    lines.push(
      ...withoutHeader(error.stack, error)
        .split('\n')
        .filter((line) => FRAME.test(line))
        .slice(0, MAX_FRAMES)
        .map((line) => `    ${line.trim()}`),
    );
  }
  return `${lines.join('\n')}\n`;
}

function withoutHeader(stack: string, error: Error): string {
  let header: string;
  try {
    header = String(error);
  } catch {
    return '';
  }
  return stack.startsWith(header) ? stack.slice(header.length) : '';
}

function errorKind(error: unknown): string {
  if (!(error instanceof Error)) return error === null ? 'null' : typeof error;
  // A name is the class's own (TypeError, RangeError) unless code set another; keep only a plain identifier.
  const name = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : 'Error';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && CODE.test(code) ? `${name} ${code}` : name;
}

interface CrashProcess {
  on(event: CrashKind, listener: (error: unknown) => void): unknown;
  exit(code: number): void;
}

/** Registers the report-and-exit handler on `proc` (the relay's `process`). */
export function exitOnUnexpectedErrors(proc: CrashProcess, write: (text: string) => void): void {
  let reported = false;
  for (const kind of ['uncaughtException', 'unhandledRejection'] as const) {
    proc.on(kind, (error) => {
      // A second error while the first exits is not reported again.
      if (!reported) {
        reported = true;
        try {
          write(crashReport(kind, error));
        } catch {
          // stderr gone: exit all the same.
        }
      }
      proc.exit(1);
    });
  }
}
