import { describe, expect, it } from 'vitest';

import { crashReport, exitOnUnexpectedErrors, type CrashKind } from '../src/crash';

/**
 * The relay's handler for errors nothing else handled (F58 review, round 3, hardening): it reports the error's kind and
 * stack frames without its message, which may hold an address, and exits so that the hosting restarts it.
 */
describe('the relay on an unexpected error', () => {
  it('reports the kind and the stack frames, never the message', () => {
    const error = Object.assign(new Error('connect ECONNREFUSED 203.0.113.7:443\n    at 198.51.100.9'), { code: 'ECONNREFUSED' });
    const report = crashReport('uncaughtException', error);
    expect(report.startsWith('relay stopped: uncaughtException: Error ECONNREFUSED\n')).toBe(true);
    expect(report).toMatch(/\n {4}at .*crash\.test\.ts/);
    expect(report).not.toContain('203.0.113.7');
    expect(report).not.toContain('198.51.100.9');
    expect(report).not.toContain('connect');
    expect(report.endsWith('\n')).toBe(true);
  });

  it('gives no frames when the stack no longer starts with the message', () => {
    // V8 writes the stack when it is first read: a name changed after that leaves the old header, message included.
    const error = new Error('boom\n    at 203.0.113.7:443');
    void error.stack;
    error.name = 'AbortError';
    expect(crashReport('uncaughtException', error)).toBe('relay stopped: uncaughtException: AbortError\n');
  });

  it('keeps only plain names and codes', () => {
    const odd = Object.assign(new TypeError('x'), { name: 'Bad name 10.0.0.1', code: 'host 10.0.0.1' });
    expect(crashReport('unhandledRejection', odd).split('\n')[0]).toBe('relay stopped: unhandledRejection: Error');
    expect(crashReport('unhandledRejection', new RangeError('203.0.113.7')).split('\n')[0]).toBe('relay stopped: unhandledRejection: RangeError');
    // A rejection with something other than an error: only its type.
    expect(crashReport('unhandledRejection', '203.0.113.7')).toBe('relay stopped: unhandledRejection: string\n');
    expect(crashReport('unhandledRejection', null)).toBe('relay stopped: unhandledRejection: null\n');
    expect(crashReport('unhandledRejection', undefined)).toBe('relay stopped: unhandledRejection: undefined\n');
  });

  it('reports once and exits with 1 on either event', () => {
    const listeners = new Map<CrashKind, (error: unknown) => void>();
    const exits: number[] = [];
    const written: string[] = [];
    exitOnUnexpectedErrors(
      {
        on: (event, listener) => listeners.set(event, listener),
        exit: (code) => exits.push(code),
      },
      (text) => written.push(text),
    );
    expect([...listeners.keys()].sort()).toEqual(['uncaughtException', 'unhandledRejection']);
    listeners.get('unhandledRejection')!(new Error('203.0.113.7'));
    listeners.get('uncaughtException')!(new Error('second'));
    expect(exits).toEqual([1, 1]);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^relay stopped: unhandledRejection: Error\n/);
  });

  it('exits even when stderr cannot be written', () => {
    let listener: ((error: unknown) => void) | undefined;
    const exits: number[] = [];
    exitOnUnexpectedErrors(
      {
        on: (event, l) => {
          if (event === 'uncaughtException') listener = l;
        },
        exit: (code) => exits.push(code),
      },
      () => {
        throw new Error('EPIPE');
      },
    );
    listener!(new Error('x'));
    expect(exits).toEqual([1]);
  });
});
