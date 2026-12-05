import { describe, expect, it } from 'vitest';
import { describeMermaid, isMermaidSandboxRequest, isMermaidSandboxResponse, mermaidConfig, normalizeMermaidError } from '../src/index';
import { mermaidCacheKey } from '../src/dom/host';

/** Error objects as thrown by mermaid 11.17.2 `mermaid.parse` (captured in Node, see test/fixtures notes). */
function jison(message: string, hash: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { hash });
}

describe('Mermaid error normalization (FR-MD-04)', () => {
  it('jison parsers: line from the message, column from loc, readable message', () => {
    const src = 'graph TD\n  A-->B\n  B-->>C\n';
    const err = jison(
      "Parse error on line 3:\n...ph TD  A-->B  B-->>C\n---------------------^\nExpecting 'AMP', 'COLON', 'PIPE', 'TESTSTR', 'DOWN', 'DEFAULT', 'NUM', 'COMMA', 'NODE_STRING', 'BRKT', 'MINUS', 'MULT', 'UNICODE_TEXT', got 'TAGEND'",
      {
        text: '>',
        token: 'TAGEND',
        line: 2,
        loc: { first_line: 3, last_line: 3, first_column: 3, last_column: 6 },
        expected: [
          "'AMP'",
          "'COLON'",
          "'PIPE'",
          "'TESTSTR'",
          "'DOWN'",
          "'DEFAULT'",
          "'NUM'",
          "'COMMA'",
          "'NODE_STRING'",
          "'BRKT'",
          "'MINUS'",
          "'MULT'",
          "'UNICODE_TEXT'",
        ],
      },
    );
    expect(normalizeMermaidError(err, src)).toEqual({ line: 3, column: 4, message: 'Unexpected ">".' });
  });

  it('jison at end of input: clamped to the last non-empty line', () => {
    const src = 'flowchart LR\n  a --> b\n  b --> \n  c[x\n';
    const err = jison("Parse error on line 6:\n...> b  b -->   c[x\n-------------------^\nExpecting 'SQE', ..., got '1'", {
      text: '',
      token: 1,
      line: 5,
      loc: { first_line: 4, last_line: 6, first_column: 4, last_column: 0 },
      expected: ["'SQE'", "'DOUBLECIRCLEEND'", "'PE'", "'-)'", "'STADIUMEND'", "'SUBROUTINEEND'"],
    });
    expect(normalizeMermaidError(err, src)).toEqual({ line: 4, column: 5, message: 'Unexpected end of diagram.' });
  });

  it('jison with a short expectation list names it', () => {
    const src = 'sequenceDiagram\n  Alice->>Bob: hi\n  Bob-->Alice hello\n';
    const err = jison("Parse error on line 3:\n...  Bob-->Alice hello\n----------------------^\nExpecting 'TXT', got 'NEWLINE'", {
      text: '\n\n',
      token: 'NEWLINE',
      line: 4,
      loc: { first_line: 3, last_line: 3, first_column: 8, last_column: 19 },
      expected: ["'TXT'"],
    });
    expect(normalizeMermaidError(err, src)).toEqual({ line: 3, column: 9, message: 'Unexpected end of line; expected TXT.' });
  });

  it('Langium parsers (pie, gitGraph, ...): token positions', () => {
    const src = 'pie title Pets\n  "Dogs" : 386\n  "Cats" 85\n';
    const err = Object.assign(new Error("Parsing failed:  Parse error on line 3, column 10: Expecting token of type ':' but found `85`."), {
      result: { lexerErrors: [], parserErrors: [{ message: "Expecting token of type ':' but found `85`.", token: { startLine: 3, startColumn: 10 } }] },
    });
    expect(normalizeMermaidError(err, src)).toEqual({ line: 3, column: 10, message: "Expecting token of type ':' but found `85`." });
    // Only the message (structured result lost across a realm boundary).
    expect(
      normalizeMermaidError(
        new Error('Parsing failed:  Parse error on line 3, column 3: Expecting token of type EOF but found `brnch`.'),
        'gitGraph\n commit\n brnch x\n',
      ),
    ).toEqual({
      line: 3,
      column: 3,
      message: 'Expecting token of type EOF but found `brnch`.',
    });
  });

  it('unknown diagram types and other errors', () => {
    const unknown = Object.assign(new Error('No diagram type detected matching given configuration for text: notADiagram\n x'), {
      name: 'UnknownDiagramError',
    });
    expect(normalizeMermaidError(unknown, 'notADiagram\n x')).toEqual({ line: 1, message: 'Unknown diagram type "notADiagram".' });
    expect(normalizeMermaidError(unknown, '')).toEqual({ line: 1, message: 'The diagram is empty.' });
    expect(normalizeMermaidError('boom', 'graph TD')).toEqual({ line: 1, message: 'boom.' });
  });
});

describe('Mermaid description, config and protocol', () => {
  it('describes flowcharts, honours accTitle/accDescr, names other types', () => {
    expect(describeMermaid('graph TD\n  A[Start] --> B{OK?}\n  B -->|yes| C[Done]\n  B -->|no| A\n')).toBe(
      'Flowchart: Start, then OK?. Yes leads to Done, no leads to Start.',
    );
    expect(describeMermaid('flowchart LR\n  a --> b --> c\n')).toBe('Flowchart: a, then b, then c.');
    expect(describeMermaid('flowchart TD\n  accTitle: Release flow\n  accDescr: From tag to production\n  a --> b')).toBe(
      'Release flow. From tag to production',
    );
    expect(describeMermaid('sequenceDiagram\n  A->>B: hi')).toBe('Sequence diagram.');
    expect(describeMermaid('%%{init: {"theme": "dark"}}%%\npie title Pets\n "Dogs": 1')).toBe('Pie chart.');
    expect(describeMermaid('whatever')).toBe('Diagram.');
  });

  it('never runs loose and keeps the secure keys locked', () => {
    for (const theme of ['light', 'dark'] as const) {
      const cfg = mermaidConfig(theme);
      expect(cfg['securityLevel']).toBe('strict');
      expect(cfg['secure']).toEqual(expect.arrayContaining(['securityLevel', 'secure', 'htmlLabels', 'maxTextSize']));
      // A page's `%%{init}%%` or front matter cannot replace the app's CSS (raw CSS could load remote images, NFR-08).
      expect(cfg['secure']).toEqual(expect.arrayContaining(['themeCSS', 'fontFamily', 'altFontFamily']));
      expect(cfg['htmlLabels']).toBe(false);
    }
  });

  it('validates sandbox messages', () => {
    expect(isMermaidSandboxRequest({ id: 1, type: 'render', source: 'graph TD', theme: 'light' })).toBe(true);
    expect(isMermaidSandboxRequest({ id: 1, type: 'render', source: 'graph TD', theme: 'blue' })).toBe(false);
    expect(isMermaidSandboxRequest({ id: '1', type: 'parse', source: 'x' })).toBe(false);
    expect(isMermaidSandboxRequest({ id: 1, type: 'eval', source: 'x' })).toBe(false);
    expect(isMermaidSandboxResponse({ type: 'ready', version: '11.17.2' })).toBe(true);
    expect(isMermaidSandboxResponse({ id: 2, ok: true, svg: '<svg/>' })).toBe(true);
    expect(isMermaidSandboxResponse({ id: 2, ok: true, svg: 5 })).toBe(false);
    expect(isMermaidSandboxResponse({ id: 2, ok: false, error: { line: 1, message: 'x' } })).toBe(true);
    expect(isMermaidSandboxResponse({ id: 2, ok: false, error: { message: 'x' } })).toBe(false);
  });

  it('caches by code + theme + version', () => {
    expect(mermaidCacheKey('graph TD', 'light')).toBe(mermaidCacheKey('graph TD', 'light'));
    expect(mermaidCacheKey('graph TD', 'light')).not.toBe(mermaidCacheKey('graph TD', 'dark'));
    expect(mermaidCacheKey('graph TD', 'light')).not.toBe(mermaidCacheKey('graph LR', 'light'));
  });
});
