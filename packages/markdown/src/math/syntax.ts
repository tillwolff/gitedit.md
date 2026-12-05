import { markdownLineEnding, markdownLineEndingOrSpace, markdownSpace, unicodeWhitespace } from 'micromark-util-character';
import type { Code, Construct, Effects, Extension, State, Token, TokenizeContext } from 'micromark-util-types';

/**
 * `micromark-extension-github-math` (IMPLEMENTATION 3.5, FR-MD-05, Q-29): GitHub's math delimiter rules as a
 * micromark text extension. It produces `mathText` tokens that {@link ./mdast} turns into mdast-util-math
 * compatible `inlineMath` nodes (and, for paragraphs that open and close with `$$`, `math` nodes).
 *
 * GitHub's rules (as observed):
 * - A `$` opens math only if it is not followed by whitespace and not preceded by an alphanumeric.
 * - A `$` closes math only if it is not preceded by whitespace and not followed by an alphanumeric. The first
 *   unescaped `$` after the opener decides: if it cannot close, the opener is literal text (no skipping ahead).
 * - Inline math opens and closes on the same line. `\$` is never a delimiter.
 * - `` $`…`$ `` is a code-span variant and takes priority; a `$` directly followed by a backtick never opens
 *   `$…$` math.
 * - A paragraph that opens and closes with `$$` is display math (it may span lines); `$$…$$` inside text is inline
 *   math with double delimiters. Fences with the info string `math` stay `code` nodes (lang `math`).
 *
 * Deliberate differences from GitHub (Q-29: render what the author meant, a lint rule warns):
 * - Backslash escapes inside `$…$` are kept verbatim in the value (`$\{x\}$` → `\{x\}`).
 * - Math wins over emphasis, links and code spans that *start inside* it (like code spans in CommonMark).
 * - Math works inside lists and link text.
 *
 * Runs of three or more `$` never delimit math. A run of a different length inside math is content.
 */

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    mathText: 'mathText';
    mathTextSequence: 'mathTextSequence';
    mathTextData: 'mathTextData';
  }
}

const DOLLAR = 36;
const BACKTICK = 96;
const BACKSLASH = 92;

/** `\p{L}` / `\p{N}` on one UTF-16 code unit (surrogates count as non-alphanumeric). */
const ALNUM_RE = /^[\p{L}\p{N}]$/u;

export function isAlphanumericCode(code: Code): boolean {
  if (code === null || code < 0) return false;
  if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return true;
  if (code < 128) return false;
  return ALNUM_RE.test(String.fromCharCode(code));
}

/** Whitespace for the flanking rules; end of input counts as whitespace. */
function isWhitespaceCode(code: Code): boolean {
  return code === null || markdownLineEndingOrSpace(code) || unicodeWhitespace(code);
}

/**
 * The construct may not start inside a `$` run, unless the previous `$` was escaped (`\$$x$`).
 *
 * Note: micromark only uses `previous` to decide whether to *attempt* the constructs registered for a character
 * (any one passing is enough), so every tokenizer below re-checks its own `previous` before consuming.
 */
function notInsideRun(context: TokenizeContext, code: Code): boolean {
  if (code !== DOLLAR) return true;
  const tail = context.events[context.events.length - 1];
  return tail !== undefined && tail[1].type === 'characterEscape';
}

/** `` $`…`$ ``: code-span variant, priority over everything else at a `$`. No flanking restrictions. */
const mathCode: Construct = {
  name: 'githubMathCode',
  previous(code) {
    return notInsideRun(this, code);
  },
  tokenize(effects, ok, nok) {
    if (!mathCode.previous!.call(this, this.previous)) return nok;
    let sizeOpen = 0;
    let size = 0;
    let closing: Token | undefined;

    const start: State = (code) => {
      if (code !== DOLLAR) return nok(code);
      effects.enter('mathText');
      effects.enter('mathTextSequence');
      effects.consume(code);
      return openTicks;
    };
    const openTicks: State = (code) => {
      if (code === BACKTICK) {
        effects.consume(code);
        sizeOpen++;
        return openTicks;
      }
      if (sizeOpen === 0) return nok(code);
      effects.exit('mathTextSequence');
      return between(code);
    };
    const between: State = (code) => {
      if (code === null) return nok(code);
      if (markdownLineEnding(code)) {
        effects.enter('lineEnding');
        effects.consume(code);
        effects.exit('lineEnding');
        return between;
      }
      if (code === BACKTICK) {
        closing = effects.enter('mathTextSequence');
        size = 0;
        return closeTicks(code);
      }
      effects.enter('mathTextData');
      return data(code);
    };
    const data: State = (code) => {
      if (code === null || code === BACKTICK || markdownLineEnding(code)) {
        effects.exit('mathTextData');
        return between(code);
      }
      effects.consume(code);
      return data;
    };
    const closeTicks: State = (code) => {
      if (code === BACKTICK) {
        effects.consume(code);
        size++;
        return closeTicks;
      }
      if (size === sizeOpen) {
        // The code span closes here: it is math only when a `$` follows immediately.
        if (code !== DOLLAR) return nok(code);
        effects.consume(code);
        effects.exit('mathTextSequence');
        effects.exit('mathText');
        return ok;
      }
      // A run of another length is content.
      closing!.type = 'mathTextData';
      return data(code);
    };
    return start;
  },
};

/**
 * Display math: a `$$` at the very start of a text (a paragraph, heading or cell) whose first closing `$$` run is
 * followed only by spaces up to the end of that text. May span lines; no flanking restrictions (GitHub's
 * paragraph rule). The mdast transform turns a paragraph consisting of exactly this into a `math` node.
 */
const mathDisplay: Construct = {
  name: 'githubMathDisplay',
  previous(code) {
    return code === null && this.events.length === 0;
  },
  tokenize(effects, ok, nok) {
    if (!mathDisplay.previous!.call(this, this.previous)) return nok;
    return dollarTokenizer(effects, ok, nok, 2, 'display');
  },
};

/** `$$…$$` inside text (same line, flanking rules). */
const mathDouble: Construct = {
  name: 'githubMathDouble',
  previous(code) {
    return notInsideRun(this, code) && !isAlphanumericCode(code);
  },
  tokenize(effects, ok, nok) {
    if (!mathDouble.previous!.call(this, this.previous)) return nok;
    return dollarTokenizer(effects, ok, nok, 2, 'inline');
  },
};

/** `$…$` (same line, flanking rules). */
const mathSingle: Construct = {
  name: 'githubMathSingle',
  previous(code) {
    return notInsideRun(this, code) && !isAlphanumericCode(code);
  },
  tokenize(effects, ok, nok) {
    if (!mathSingle.previous!.call(this, this.previous)) return nok;
    return dollarTokenizer(effects, ok, nok, 1, 'inline');
  },
};

/** Lookahead: only spaces/tabs until the end of the text. */
const onlySpaceToEnd: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const rest: State = (code) => {
      if (code === null) return ok(code);
      if (markdownSpace(code)) {
        effects.consume(code);
        return rest;
      }
      return nok(code);
    };
    return rest;
  },
};

function dollarTokenizer(effects: Effects, ok: State, nok: State, sizeOpen: 1 | 2, mode: 'inline' | 'display'): State {
  let opened = 0;
  let size = 0;
  /** Previous consumed content code (for "not preceded by whitespace"). */
  let previous: Code = DOLLAR;
  let sequence: Token | undefined;

  const start: State = (code) => {
    if (code !== DOLLAR) return nok(code);
    effects.enter('mathText');
    effects.enter('mathTextSequence');
    return open(code);
  };
  const open: State = (code) => {
    if (code === DOLLAR) {
      if (opened === sizeOpen) return nok(code); // a longer run never delimits math
      effects.consume(code);
      opened++;
      return open;
    }
    if (opened !== sizeOpen) return nok(code);
    if (mode === 'inline') {
      if (isWhitespaceCode(code)) return nok(code);
      if (sizeOpen === 1 && code === BACKTICK) return nok(code); // reserved for $`…`$
    }
    effects.exit('mathTextSequence');
    return between(code);
  };
  const between: State = (code) => {
    if (code === null) return nok(code);
    if (markdownLineEnding(code)) {
      if (mode === 'inline') return nok(code);
      // Display math keeps the indentation of continuation lines (container prefixes are not part of the text).
      effects.enter('lineEnding');
      effects.consume(code);
      effects.exit('lineEnding');
      previous = code;
      return between;
    }
    if (code === DOLLAR) return closeStart(code);
    effects.enter('mathTextData');
    return data(code);
  };
  const data: State = (code) => {
    if (code === null || code === DOLLAR || markdownLineEnding(code)) {
      effects.exit('mathTextData');
      return between(code);
    }
    effects.consume(code);
    previous = code;
    if (code === BACKSLASH) return escaped;
    return data;
  };
  /** `\$` and `\\` are content pairs: `\$` never closes, `\\$` does. */
  const escaped: State = (code) => {
    if (code === DOLLAR || code === BACKSLASH) {
      effects.consume(code);
      previous = code;
      return data;
    }
    return data(code);
  };
  const closeStart: State = (code) => {
    // In inline single-dollar math any `$` after whitespace ends the attempt (GitHub, comrak).
    if (mode === 'inline' && sizeOpen === 1 && isWhitespaceCode(previous)) return nok(code);
    sequence = effects.enter('mathTextSequence');
    size = 0;
    return close(code);
  };
  const close: State = (code) => {
    if (code === DOLLAR) {
      effects.consume(code);
      size++;
      return close;
    }
    if (size === sizeOpen) {
      if (mode === 'display') {
        return effects.check(onlySpaceToEnd, closeOk, notEnd)(code);
      }
      if (isWhitespaceCode(previous) || isAlphanumericCode(code)) return nok(code);
      return closeOk(code);
    }
    // A run of another length is content.
    sequence!.type = 'mathTextData';
    previous = DOLLAR;
    return data(code);
  };
  const closeOk: State = (code) => {
    effects.exit('mathTextSequence');
    effects.exit('mathText');
    return ok(code);
  };
  // Display: the first closing `$$` is not at the end of the text, so this is not a display paragraph.
  const notEnd: State = (code) => nok(code);
  return start;
}

/**
 * The micromark extension. Constructs at `$`, in priority order: `` $`…`$ ``, display `$$…$$` at the start of a
 * text, inline `$$…$$`, inline `$…$`.
 */
export function githubMath(): Extension {
  return { text: { [DOLLAR]: [mathCode, mathDisplay, mathDouble, mathSingle] } };
}
