import { grammarKey, type GrammarInput, type GrammarLint, type GrammarResults } from '@gitedit/checks';

/**
 * A small stand-in for the grammar checker of the mock services (FR-CHECK-22): the real one (Harper) is a 20 MB
 * WebAssembly binary that only the checks worker loads. It finds a few common mistakes with regular expressions, in
 * Harper's shape (kinds `Miscellaneous`, `WordChoice`, `Agreement`, `Style`), so the rules, the Problems panel and the
 * cards work as with the real checker. Synchronous, so the mock's `checkPage` calls need no lint pass before them.
 */

interface ToyRule {
  readonly name: string;
  readonly kind: string;
  readonly re: RegExp;
  readonly message: string;
  /** The replacement of the match's first group (`group` 1), or of the whole match. */
  readonly replace: (m: RegExpExecArray) => string;
}

const RULES: readonly ToyRule[] = [
  {
    name: 'AnA',
    kind: 'Miscellaneous',
    // `a` before a word starting with a vowel letter, except the sounds of `u`, `eu` and `one` (`a user`, `a one`).
    re: /\b([Aa]) (?=(?![Uu]|[Ee]u|[Oo]ne\b)[AEIOaeio][a-z])/g,
    message: 'Incorrect indefinite article.',
    replace: (m) => (m[1] === 'A' ? 'An' : 'an'),
  },
  {
    name: 'TheirThere',
    kind: 'WordChoice',
    re: /\b([Tt]heir) (?=is\b|are\b|was\b|were\b)/g,
    message: 'Did you mean `there`?',
    replace: (m) => (m[1] === 'Their' ? 'There' : 'there'),
  },
  {
    name: 'PronounVerbAgreement',
    kind: 'Agreement',
    re: /\b(?:they|we|you|I) (has)\b/g,
    message: 'The form of the verb must agree in grammatical number with the pronoun.',
    replace: () => 'have',
  },
  {
    name: 'AvoidAndAlso',
    kind: 'Style',
    re: /\b(and also)\b/g,
    message: 'Consider using just `and`.',
    replace: () => 'and',
  },
];

/** The toy checker's findings in one text. */
export function mockGrammarLints(text: string): GrammarLint[] {
  const out: GrammarLint[] = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (let m = rule.re.exec(text); m; m = rule.re.exec(text)) {
      const group = m[1] ?? m[0];
      const from = m.index + m[0].indexOf(group);
      out.push({
        from,
        to: from + group.length,
        name: rule.name,
        kind: rule.kind,
        message: rule.message.replace(/`([^`]*)`/g, '“$1”'),
        suggestions: [{ kind: 'replace', text: rule.replace(m) }],
      });
    }
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** `CheckContext.grammar` of the mock: every text is linted on demand (and kept). */
export function mockGrammarResults(defaultLanguages: readonly string[]): GrammarResults {
  const cache = new Map<string, readonly GrammarLint[]>();
  return {
    defaultLanguages,
    lints(input: GrammarInput) {
      const key = grammarKey(input);
      let lints = cache.get(key);
      if (!lints) {
        // Like Harper's check, a text of a page with other languages too is linted only when it looks English.
        lints = input.onlyIfEnglish && !/\b(?:the|and|is|are|to|of)\b/i.test(input.text) ? [] : mockGrammarLints(input.text);
        cache.set(key, lints);
      }
      return lints;
    },
  };
}
