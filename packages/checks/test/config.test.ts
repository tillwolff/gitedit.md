import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  addRuleOverride,
  addToWordList,
  blocksCommit,
  CHECKS_CONFIG_STARTER,
  compareWords,
  DEFAULT_CHECKS_CONFIG,
  disableRule,
  effectiveSeverity,
  escapeGlob,
  normalizeLangTag,
  parseChecksConfig,
  parseWordList,
  PROJECT_DICTIONARY_STARTER,
  removeFromWordList,
  ruleMatchesKey,
  setCommitBlock,
  wordListSize,
} from '../src/index';

/** `.gitedit/checks.json`, page overrides and `.gitedit/dictionary.txt` (CONTRACTS 3.4; FR-CHECK-15, FR-CHECK-19). */

const CONTRACT_EXAMPLE = `{
  "version": 1,
  "language": "en-US",                       // default page language; page front matter \`lang\`/\`language\` overrides
  "rules": { "structure/code-language": "off", "a11y/link-text": "warning" },   // "off" | severity
  "ignore": ["docs/_generated/**"],          // picomatch globs, repo-relative
  "overrides": [{ "files": ["docs/legacy/**"], "rules": { "spelling/misspelled": "off" } }],
  "terminology": [{ "use": "GitHub", "avoid": ["Github", "github"] }, { "use": "email", "avoid": ["e-mail", "E-Mail"] }],
  "spelling": { "ignoreAllCaps": true, "ignoreIdentifiers": true, "frontMatterKeys": ["title", "description", "summary"] },
  "frontMatter": { "required": ["title"] },
  "externalLinks": { "ignoreDomains": ["localhost", "example.com"], "cacheHours": 24, "timeoutSeconds": 10 }
}
`;

describe('parseChecksConfig', () => {
  it('gives the defaults without a file, and never throws', () => {
    expect(parseChecksConfig(null)).toEqual({ config: DEFAULT_CHECKS_CONFIG, diagnostics: [] });
    expect(parseChecksConfig('').config).toMatchObject({ exists: true, rules: {} });
    expect(parseChecksConfig('\u0000').diagnostics).toEqual([
      { severity: 'error', code: 'CONFIG_INVALID', pointer: '', message: 'The file is not readable text; using the defaults.' },
    ]);
  });

  it('reads the contract example (comments are accepted and noted)', () => {
    const { config, diagnostics } = parseChecksConfig(CONTRACT_EXAMPLE);
    expect(diagnostics).toEqual([{ severity: 'info', pointer: '', message: 'Comments are not standard JSON.', line: 3 }]);
    expect(config).toEqual({
      version: 1,
      exists: true,
      language: 'en-US',
      rules: { 'structure/code-language': 'off', 'a11y/link-text': 'warning' },
      ignore: ['docs/_generated/**'],
      overrides: [{ files: ['docs/legacy/**'], rules: { 'spelling/misspelled': 'off' } }],
      terminology: [
        { use: 'GitHub', avoid: ['Github', 'github'] },
        { use: 'email', avoid: ['e-mail', 'E-Mail'] },
      ],
      spelling: { ignoreAllCaps: true, ignoreIdentifiers: true, frontMatterKeys: ['title', 'description', 'summary'] },
      frontMatter: { required: ['title'] },
      externalLinks: { ignoreDomains: ['localhost', 'example.com'], cacheHours: 24, timeoutSeconds: 10 },
      commit: { block: [] },
    });
    expect(Object.isFrozen(config.rules)).toBe(true);
  });

  it('reports invalid JSON with its line and keeps the defaults', () => {
    const { config, diagnostics } = parseChecksConfig('{\n  "rules": {\n    "x": \n}\n');
    expect(config.rules).toEqual({});
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ severity: 'error', code: 'CONFIG_INVALID', pointer: '', line: 4 });
    expect(diagnostics[0]!.message).toMatch(/^The file is not valid JSON: .* Using the defaults\.$/);
    expect(parseChecksConfig('[1, 2]').diagnostics[0]).toMatchObject({ severity: 'error', pointer: '' });
  });

  it('reports unknown keys as info and invalid values as CONFIG_INVALID warnings with JSON pointers and lines', () => {
    const text = JSON.stringify(
      {
        version: 2,
        language: 'not a tag!',
        rules: { 'link/nope': 'off', 'a11y/image-alt': 'loud', links: false, structure: 'info' },
        ignore: 'docs/**',
        overrides: [{ files: [], rules: {} }, { files: 'docs/a.md', rules: { spelling: 'off' }, extra: 1 }, 5],
        terminology: [{ use: 'GitHub' }, { avoid: ['x'] }, { use: 'Ok', avoid: 'okay' }],
        spelling: { ignoreAllCaps: 'yes', frontMatterKeys: ['title', 3], other: true },
        frontMatter: { required: 'title' },
        externalLinks: { cacheHours: -1, timeoutSeconds: 1000, ignoreDomains: ['*.Example.COM.'] },
        surprise: true,
      },
      null,
      2,
    );
    const { config, diagnostics } = parseChecksConfig(text);
    const byPointer = Object.fromEntries(diagnostics.map((d) => [d.pointer, [d.severity, d.code ?? null, d.line !== undefined]]));
    expect(byPointer).toEqual({
      '/surprise': ['info', null, true],
      '/version': ['warning', 'CONFIG_INVALID', true],
      '/language': ['warning', 'CONFIG_INVALID', true],
      '/rules/link~1nope': ['warning', 'CONFIG_INVALID', true],
      '/rules/a11y~1image-alt': ['warning', 'CONFIG_INVALID', true],
      '/ignore': ['warning', 'CONFIG_INVALID', true],
      '/overrides/0/files': ['warning', 'CONFIG_INVALID', true],
      '/overrides/1/extra': ['info', null, true],
      '/overrides/2': ['warning', 'CONFIG_INVALID', true],
      '/terminology/0/avoid': ['warning', 'CONFIG_INVALID', true],
      '/terminology/1/use': ['warning', 'CONFIG_INVALID', true],
      '/spelling/other': ['info', null, true],
      '/spelling/ignoreAllCaps': ['warning', 'CONFIG_INVALID', true],
      '/spelling/frontMatterKeys/1': ['warning', 'CONFIG_INVALID', true],
      '/frontMatter/required': ['warning', 'CONFIG_INVALID', true],
      '/externalLinks/cacheHours': ['warning', 'CONFIG_INVALID', true],
      '/externalLinks/timeoutSeconds': ['warning', 'CONFIG_INVALID', true],
    });
    expect(config.rules).toEqual({ links: 'off', structure: 'info' });
    expect(config.overrides).toEqual([{ files: ['docs/a.md'], rules: { spelling: 'off' } }]);
    expect(config.terminology).toEqual([{ use: 'Ok', avoid: ['okay'] }]);
    expect(config.spelling.frontMatterKeys).toEqual(['title']);
    expect(config.externalLinks).toEqual({ ignoreDomains: ['example.com'], cacheHours: 24, timeoutSeconds: 10 });
    expect(diagnostics.find((d) => d.pointer === '/surprise')!.message).toBe('Unknown key “surprise”; it is ignored.');
  });

  it('never lets "__proto__" keys change prototypes', () => {
    const { config } = parseChecksConfig('{ "rules": { "__proto__": "off" }, "__proto__": { "x": 1 } }');
    expect(Object.getPrototypeOf(config.rules)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });

  it('normalizes language tags', () => {
    expect(normalizeLangTag('de_de')).toBe('de-DE');
    expect(normalizeLangTag('EN')).toBe('en');
    expect(normalizeLangTag('zh-hant-tw')).toBe('zh-Hant-TW');
    expect(normalizeLangTag('es-419')).toBe('es-419');
    expect(normalizeLangTag('english')).toBeNull();
  });
});

describe('effectiveSeverity', () => {
  const { config } = parseChecksConfig(
    JSON.stringify({
      rules: { links: 'warning', 'link/broken-anchor': 'error', a11y: 'off', 'structure/code-language': 'warning' },
      ignore: ['docs/_generated/**'],
      overrides: [
        { files: ['docs/legacy/**'], rules: { spelling: 'off', 'structure/code-language': 'off' } },
        { files: ['docs/legacy/keep.md'], rules: { 'spelling/misspelled': 'info' } },
      ],
    }),
  );

  it('uses the default, then rules (exact id > prefix > category)', () => {
    expect(effectiveSeverity(DEFAULT_CHECKS_CONFIG, 'link/broken-internal', 'docs/a.md')).toBe('error');
    expect(effectiveSeverity(config, 'link/broken-internal', 'docs/a.md')).toBe('warning');
    expect(effectiveSeverity(config, 'link/broken-anchor', 'docs/a.md')).toBe('error');
    expect(effectiveSeverity(config, 'a11y/link-text', 'docs/a.md')).toBe('off');
    expect(effectiveSeverity(config, 'structure/code-language', 'docs/a.md')).toBe('warning');
  });

  it('applies overrides in order (the last match wins) and ignore globs', () => {
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/legacy/old.md')).toBe('off');
    expect(effectiveSeverity(config, 'terms/glossary', 'docs/legacy/old.md')).toBe('off');
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/legacy/keep.md')).toBe('info');
    expect(effectiveSeverity(config, 'structure/code-language', 'docs/legacy/keep.md')).toBe('off');
    expect(effectiveSeverity(config, 'safety/secret', 'docs/_generated/x.md')).toBe('off');
    expect(effectiveSeverity(config, 'safety/secret', 'docs/.hidden/x.md')).toBe('error');
  });

  it('lets front matter switch everything, a category or single rules', () => {
    expect(effectiveSeverity(config, 'safety/secret', 'docs/a.md', { checks: false })).toBe('off');
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/a.md', { checks: { spelling: false } })).toBe('off');
    expect(effectiveSeverity(config, 'terms/glossary', 'docs/a.md', { checks: { spelling: false } })).toBe('off');
    expect(effectiveSeverity(config, 'link/broken-internal', 'docs/a.md', { checks: { spelling: false } })).toBe('warning');
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/legacy/old.md', { checks: { rules: { 'spelling/misspelled': 'error' } } })).toBe('error');
    expect(effectiveSeverity(config, 'a11y/image-alt', 'docs/a.md', { checks: { rules: { a11y: 'warning' } } })).toBe('warning');
    expect(effectiveSeverity(config, 'a11y/image-alt', 'docs/a.md', { checks: 'nonsense' })).toBe('off');
  });
});

describe('disableRule (Turn rule off for the repository)', () => {
  it('creates a new file with stable formatting', () => {
    expect(disableRule(null, 'a11y/link-text')).toBe('{\n  "version": 1,\n  "rules": {\n    "a11y/link-text": "off"\n  }\n}\n');
    expect(disableRule('  \n', 'a11y/link-text')).toBe(disableRule(null, 'a11y/link-text'));
  });

  it('adds a rule to an existing multi-line rules object, keeping comments and everything else byte-identical', () => {
    const text = '{\n  // our rules\n  "rules": {\n    "structure/code-language": "off" // noisy\n  },\n  "ignore": ["x/**"]\n}\n';
    const out = disableRule(text, 'a11y/link-text');
    expect(out).toBe(
      '{\n  // our rules\n  "rules": {\n    "structure/code-language": "off", // noisy\n    "a11y/link-text": "off"\n  },\n  "ignore": ["x/**"]\n}\n',
    );
    expect(parseChecksConfig(out).config.rules).toEqual({ 'structure/code-language': 'off', 'a11y/link-text': 'off' });
  });

  it('replaces an existing setting, leaves "off" unchanged, and handles one-line, empty and missing rules', () => {
    expect(disableRule('{ "rules": { "a11y/link-text": "warning" } }\n', 'a11y/link-text')).toBe('{ "rules": { "a11y/link-text": "off" } }\n');
    const off = '{ "rules": { "a11y/link-text": "off" } }';
    expect(disableRule(off, 'a11y/link-text')).toBe(off);
    expect(disableRule('{ "rules": { "a": "off" } }', 'a11y/link-text')).toBe('{ "rules": { "a": "off", "a11y/link-text": "off" } }');
    expect(disableRule('{\n  "rules": {}\n}\n', 'a11y/link-text')).toBe('{\n  "rules": {\n    "a11y/link-text": "off"\n  }\n}\n');
    expect(disableRule('{\n  "version": 1\n}\n', 'a11y/link-text')).toBe('{\n  "version": 1,\n  "rules": {\n    "a11y/link-text": "off"\n  }\n}\n');
    expect(disableRule('{}', 'a11y/link-text')).toBe('{\n  "rules": {\n    "a11y/link-text": "off"\n  }\n}');
    expect(disableRule('{\n  "rules": "bad"\n}\n', 'a11y/link-text')).toBe('{\n  "rules": {\n    "a11y/link-text": "off"\n  }\n}\n');
  });

  it('keeps the file’s indentation (tabs) and a trailing comma style', () => {
    expect(disableRule('{\n\t"rules": {\n\t\t"a": "off",\n\t},\n}\n', 'safety/secret')).toBe(
      '{\n\t"rules": {\n\t\t"a": "off",\n\t\t"safety/secret": "off",\n\t},\n}\n',
    );
  });

  it('also turns the rule off where an `overrides` entry sets it (overrides win over `rules`)', () => {
    const pages = ['docs/a.md', 'docs/sub/b.md', 'README.md'];
    const offEverywhere = (text: string) => {
      const { config, diagnostics } = parseChecksConfig(text);
      expect(diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
      for (const page of pages) expect(effectiveSeverity(config, 'spelling/misspelled', page)).toBe('off');
      return config;
    };
    // A category set by an override for some pages.
    const byCategory = '{\n  "overrides": [{ "files": ["docs/**"], "rules": { "spelling": "warning" } }]\n}\n';
    const out = disableRule(byCategory, 'spelling/misspelled');
    const config = offEverywhere(out);
    expect(config.rules).toEqual({ 'spelling/misspelled': 'off' });
    expect(config.overrides).toEqual([
      { files: ['docs/**'], rules: { spelling: 'warning' } },
      { files: ['**'], rules: { 'spelling/misspelled': 'off' } },
    ]);
    // Only this rule: the rest of the category keeps the override's setting.
    expect(effectiveSeverity(config, 'spelling/repeated-word', 'docs/a.md')).toBe('warning');
    // Doing it again changes nothing; an existing last entry for every page is extended instead of adding another.
    expect(disableRule(out, 'spelling/misspelled')).toBe(out);
    const more = disableRule(out.replace('"spelling": "warning"', '"spelling": "warning", "terms": "error"'), 'terms/glossary');
    expect(parseChecksConfig(more).config.overrides.at(-1)).toEqual({ files: ['**'], rules: { 'spelling/misspelled': 'off', 'terms/glossary': 'off' } });
    // The exact id and the id prefix in an override, and an override that already turns it off (nothing to add).
    for (const key of ['spelling/misspelled', 'spelling'])
      offEverywhere(disableRule(`{ "overrides": [{ "files": ["docs/sub/*.md"], "rules": { "${key}": "error" } }] }`, 'spelling/misspelled'));
    const alreadyOff = '{ "overrides": [{ "files": ["docs/**"], "rules": { "spelling/misspelled": "off" } }] }';
    expect(disableRule(alreadyOff, 'spelling/misspelled')).toBe(
      '{ "overrides": [{ "files": ["docs/**"], "rules": { "spelling/misspelled": "off" } }], "rules": { "spelling/misspelled": "off" } }',
    );
  });

  it('keeps comments inside an empty rules object', () => {
    const text = '{\n  "version": 1,\n  "rules": { /* add rules here */ }\n}\n';
    const out = disableRule(text, 'structure/code-language');
    expect(out).toBe('{\n  "version": 1,\n  "rules": { /* add rules here */\n    "structure/code-language": "off"\n  }\n}\n');
    expect(parseChecksConfig(out).config.rules).toEqual({ 'structure/code-language': 'off' });
    const own = '{\n  "rules": {\n    // nothing yet\n  }\n}\n';
    expect(disableRule(own, 'a11y/link-text')).toBe('{\n  "rules": {\n    // nothing yet\n    "a11y/link-text": "off"\n  }\n}\n');
  });

  it('throws CONFIG_INVALID for files it cannot edit and INVALID_ARGUMENT for unknown rules', () => {
    expect(() => disableRule('{ broken', 'a11y/link-text')).toThrowError(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() => disableRule('[]', 'a11y/link-text')).toThrowError(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() => disableRule(null, 'nope/rule' as 'a11y/link-text')).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});

describe('addRuleOverride (Ignore rule on this page)', () => {
  it('creates a new file with an override for exactly this page', () => {
    const out = addRuleOverride(null, 'docs/guides/deploy.md', 'spelling/misspelled');
    expect(out).toBe(
      '{\n  "version": 1,\n  "overrides": [\n    {\n      "files": [\n        "docs/guides/deploy.md"\n      ],\n      "rules": {\n        "spelling/misspelled": "off"\n      }\n    }\n  ]\n}\n',
    );
    const { config } = parseChecksConfig(out);
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/guides/deploy.md')).toBe('off');
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/guides/other.md')).toBe('warning');
  });

  it('extends an existing entry for the page, else appends one; escapes glob characters', () => {
    const base = addRuleOverride(null, 'docs/a.md', 'spelling/misspelled');
    const twice = addRuleOverride(base, 'docs/a.md', 'a11y/image-alt');
    expect(parseChecksConfig(twice).config.overrides).toEqual([{ files: ['docs/a.md'], rules: { 'spelling/misspelled': 'off', 'a11y/image-alt': 'off' } }]);
    expect(addRuleOverride(twice, 'docs/a.md', 'a11y/image-alt')).toBe(twice);
    const special = addRuleOverride(twice, 'docs/notes [draft] (v2)!.md', 'safety/secret');
    const { config } = parseChecksConfig(special);
    expect(config.overrides[1]).toEqual({ files: ['docs/notes \\[draft\\] \\(v2\\)\\!.md'], rules: { 'safety/secret': 'off' } });
    expect(effectiveSeverity(config, 'safety/secret', 'docs/notes [draft] (v2)!.md')).toBe('off');
    expect(effectiveSeverity(config, 'safety/secret', 'docs/notes d (v2)!.md')).toBe('error');
    expect(special.startsWith(twice.slice(0, twice.lastIndexOf('    }')))).toBe(true);
  });

  it('appends a new last entry when a later entry would still turn the rule on for the page', () => {
    const text =
      '{\n  "overrides": [\n    { "files": ["docs/a.md"], "rules": { "a11y/link-text": "off" } },\n    { "files": ["docs/**"], "rules": { "spelling/misspelled": "warning" } }\n  ]\n}\n';
    const out = addRuleOverride(text, 'docs/a.md', 'spelling/misspelled');
    const { config } = parseChecksConfig(out);
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/a.md')).toBe('off');
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/b.md')).toBe('warning');
    expect(effectiveSeverity(config, 'a11y/link-text', 'docs/a.md')).toBe('off');
    expect(config.overrides).toEqual([
      { files: ['docs/a.md'], rules: { 'a11y/link-text': 'off' } },
      { files: ['docs/**'], rules: { 'spelling/misspelled': 'warning' } },
      { files: ['docs/a.md'], rules: { 'spelling/misspelled': 'off' } },
    ]);
    // A category or prefix set by the later entry counts too; doing it again changes nothing.
    const byCategory = text.replace('"spelling/misspelled": "warning"', '"spelling": "error"');
    const out2 = addRuleOverride(byCategory, 'docs/a.md', 'spelling/misspelled');
    expect(effectiveSeverity(parseChecksConfig(out2).config, 'spelling/misspelled', 'docs/a.md')).toBe('off');
    expect(addRuleOverride(out2, 'docs/a.md', 'spelling/misspelled')).toBe(out2);
  });

  it('keeps comments inside an empty overrides list', () => {
    const text = '{\n  "version": 1,\n  "overrides": [\n    // none yet\n  ]\n}\n';
    const out = addRuleOverride(text, 'docs/a.md', 'structure/code-language');
    expect(out).toBe(
      '{\n  "version": 1,\n  "overrides": [\n    // none yet\n    {\n      "files": [\n        "docs/a.md"\n      ],\n      "rules": {\n        "structure/code-language": "off"\n      }\n    }\n  ]\n}\n',
    );
    const { config, diagnostics } = parseChecksConfig(out);
    expect(diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
    expect(effectiveSeverity(config, 'structure/code-language', 'docs/a.md')).toBe('off');
    const oneLine = '{ "overrides": [ /* later */ ] }';
    expect(addRuleOverride(oneLine, 'docs/a.md', 'safety/secret')).toBe(
      '{ "overrides": [ /* later */\n  {\n    "files": [\n      "docs/a.md"\n    ],\n    "rules": {\n      "safety/secret": "off"\n    }\n  }\n] }',
    );
  });

  it('adds "overrides" to a file without it', () => {
    const out = addRuleOverride('{\n  "rules": { "a11y": "off" }\n}\n', 'docs/a.md', 'safety/secret');
    expect(out).toBe(
      '{\n  "rules": { "a11y": "off" },\n  "overrides": [\n    {\n      "files": [\n        "docs/a.md"\n      ],\n      "rules": {\n        "safety/secret": "off"\n      }\n    }\n  ]\n}\n',
    );
  });

  it('escapeGlob escapes every glob character', () => {
    expect(escapeGlob('a*b?c[d]{e}(f)!g+h@i\\j.md')).toBe('a\\*b\\?c\\[d\\]\\{e\\}\\(f\\)\\!g\\+h\\@i\\\\j.md');
  });
});

describe('commit.block (the summary before a commit; F32, D-55)', () => {
  it('reads rule ids, prefixes and categories, a single text too, and reports what it cannot use', () => {
    expect(parseChecksConfig('{ "commit": { "block": ["safety", "link/broken-internal", "spelling", "safety"] } }').config.commit).toEqual({
      block: ['safety', 'link/broken-internal', 'spelling'],
    });
    expect(parseChecksConfig('{ "commit": { "block": "safety/secret" } }').config.commit).toEqual({ block: ['safety/secret'] });
    const bad = parseChecksConfig('{\n  "commit": { "block": ["safety", "secrets", 3], "warn": true }\n}');
    expect(bad.config.commit).toEqual({ block: ['safety'] });
    expect(bad.diagnostics).toEqual([
      { severity: 'info', pointer: '/commit/warn', message: 'Unknown key “warn”; it is ignored.', line: 2 },
      { severity: 'warning', code: 'CONFIG_INVALID', pointer: '/commit/block/1', message: 'Unknown rule “secrets”; it is ignored.', line: 2 },
      {
        severity: 'warning',
        code: 'CONFIG_INVALID',
        pointer: '/commit/block/2',
        message: 'Expected a rule, such as "safety"; this entry is ignored.',
        line: 2,
      },
    ]);
    expect(parseChecksConfig('{ "commit": true }').config.commit).toEqual({ block: [] });
    expect(parseChecksConfig('{ "commit": { "block": 1 } }').diagnostics.map((d) => d.pointer)).toEqual(['/commit/block']);
  });

  it('matches problems by rule id, id prefix or category', () => {
    expect(ruleMatchesKey('safety/secret', 'safety')).toBe(true);
    expect(ruleMatchesKey('safety/secret', 'safety/secret')).toBe(true);
    expect(ruleMatchesKey('safety/conflict-marker', 'safety/secret')).toBe(false);
    expect(ruleMatchesKey('a11y/image-alt', 'accessibility')).toBe(true);
    expect(ruleMatchesKey('terms/glossary', 'spelling')).toBe(true);
    expect(ruleMatchesKey('terms/glossary', 'terms')).toBe(true);
    expect(ruleMatchesKey('link/orphan-page', 'leftovers')).toBe(false);
    const config = parseChecksConfig('{ "commit": { "block": ["safety"] } }').config;
    expect(blocksCommit(config, 'safety/secret')).toBe(true);
    expect(blocksCommit(config, 'safety/conflict-marker')).toBe(true);
    expect(blocksCommit(config, 'link/broken-internal')).toBe(false);
    expect(blocksCommit(DEFAULT_CHECKS_CONFIG, 'safety/secret')).toBe(false);
  });

  it('setCommitBlock writes the list in place and keeps the rest of the file', () => {
    expect(setCommitBlock(null, ['safety'])).toBe('{\n  "version": 1,\n  "commit": {\n    "block": [\n      "safety"\n    ]\n  }\n}\n');
    expect(setCommitBlock(null, [])).toBeNull();
    expect(setCommitBlock(CHECKS_CONFIG_STARTER, ['safety'])).toBe('{\n  "version": 1,\n  "commit": {\n    "block": [\n      "safety"\n    ]\n  }\n}\n');
    expect(setCommitBlock(CHECKS_CONFIG_STARTER, [])).toBe(CHECKS_CONFIG_STARTER);
    const text = '{\n  // ours\n  "commit": { "block": ["safety"] }, "rules": {}\n}\n';
    expect(setCommitBlock(text, [])).toBe('{\n  // ours\n  "commit": { "block": [] }, "rules": {}\n}\n');
    expect(setCommitBlock(text, ['safety'])).toBe(text);
    expect(setCommitBlock('{ "commit": {} }', ['safety'])).toBe('{ "commit": {\n  "block": [\n    "safety"\n  ]\n} }');
    expect(setCommitBlock('{ "commit": 1 }', ['safety'])).toBe('{ "commit": {\n  "block": [\n    "safety"\n  ]\n} }');
    for (const t of [text, CHECKS_CONFIG_STARTER, '{ "commit": {} }', '{ "commit": 1 }'])
      for (const keys of [['safety'], [], ['safety/secret', 'link']])
        expect(parseChecksConfig(setCommitBlock(t, keys)).config.commit.block).toEqual(t === CHECKS_CONFIG_STARTER && keys.length === 0 ? [] : keys);
    expect(() => setCommitBlock(text, ['secrets'])).toThrow(/Unknown rule/);
    expect(() => setCommitBlock('{ nope', ['safety'])).toThrow(/not valid JSON/);
  });
});

describe('starter files (Settings → Checks "Create file")', () => {
  it('checks.json holds only the version, formatted like the writers, and has no diagnostics', () => {
    expect(CHECKS_CONFIG_STARTER).toBe('{\n  "version": 1\n}\n');
    expect(parseChecksConfig(CHECKS_CONFIG_STARTER)).toEqual({ config: { ...DEFAULT_CHECKS_CONFIG, exists: true }, diagnostics: [] });
    // The writers extend it in the same style.
    expect(disableRule(CHECKS_CONFIG_STARTER, 'a11y/link-text')).toBe('{\n  "version": 1,\n  "rules": {\n    "a11y/link-text": "off"\n  }\n}\n');
    expect(parseChecksConfig(addRuleOverride(CHECKS_CONFIG_STARTER, 'docs/a.md', 'safety/secret')).config.overrides).toEqual([
      { files: ['docs/a.md'], rules: { 'safety/secret': 'off' } },
    ]);
  });

  it('dictionary.txt is one comment line without words; added words go below it', () => {
    expect(PROJECT_DICTIONARY_STARTER).toBe('# Project words for spelling checks, one per line\n');
    expect(parseWordList(PROJECT_DICTIONARY_STARTER).size).toBe(0);
    expect(addToWordList(PROJECT_DICTIONARY_STARTER, 'Kubernetes')).toBe(`${PROJECT_DICTIONARY_STARTER}Kubernetes\n`);
    expect(addToWordList(PROJECT_DICTIONARY_STARTER, 'Haus', 'de-DE')).toBe(`${PROJECT_DICTIONARY_STARTER}\n[de-DE]\nHaus\n`);
  });
});

describe('project dictionary (.gitedit/dictionary.txt)', () => {
  const file = '# Project words\nGitEdit\nkubectl\n\n[de-DE]\n# German\nHaustür\n\n[en_gb]\ncolour\n';

  it('parses sections (normalized), comments and blank lines', () => {
    expect([...parseWordList(file)]).toEqual([
      ['*', ['GitEdit', 'kubectl']],
      ['de-DE', ['Haustür']],
      ['en-GB', ['colour']],
    ]);
    expect(parseWordList(null).size).toBe(0);
    expect([...parseWordList('a\na\n[de]\nb\n[de]\nc\n')]).toEqual([
      ['*', ['a']],
      ['de', ['b', 'c']],
    ]);
  });

  it('adds words at their sorted place, byte-minimal, and leaves comments alone', () => {
    expect(addToWordList(file, 'Helm')).toBe('# Project words\nGitEdit\nHelm\nkubectl\n\n[de-DE]\n# German\nHaustür\n\n[en_gb]\ncolour\n');
    expect(addToWordList(file, 'zebra')).toBe('# Project words\nGitEdit\nkubectl\nzebra\n\n[de-DE]\n# German\nHaustür\n\n[en_gb]\ncolour\n');
    expect(addToWordList(file, 'Autobahn', 'de-DE')).toBe('# Project words\nGitEdit\nkubectl\n\n[de-DE]\n# German\nAutobahn\nHaustür\n\n[en_gb]\ncolour\n');
    expect(addToWordList(file, 'favour', 'en-GB')).toBe(`${file}favour\n`);
    expect(addToWordList(file, 'GitEdit')).toBe(file);
  });

  it('creates files and sections', () => {
    expect(addToWordList(null, 'GitEdit')).toBe('GitEdit\n');
    expect(addToWordList(null, 'Haustür', 'de_DE')).toBe('[de-DE]\nHaustür\n');
    expect(addToWordList('a\n', 'b', 'fr')).toBe('a\n\n[fr]\nb\n');
    expect(addToWordList('a', 'b')).toBe('a\nb\n');
    expect(addToWordList('[de-DE]\nHaus\n', 'GitEdit')).toBe('GitEdit\n[de-DE]\nHaus\n');
    expect(addToWordList('# only a comment\n', 'x')).toBe('# only a comment\nx\n');
    expect(addToWordList('[de-DE]\n', 'Haus', 'de-DE')).toBe('[de-DE]\nHaus\n');
  });

  it('removes words from one section only', () => {
    expect(removeFromWordList(file, 'kubectl')).toBe('# Project words\nGitEdit\n\n[de-DE]\n# German\nHaustür\n\n[en_gb]\ncolour\n');
    expect(removeFromWordList(file, 'Haustür')).toBe(file);
    expect(removeFromWordList(file, 'Haustür', 'de-DE')).toBe('# Project words\nGitEdit\nkubectl\n\n[de-DE]\n# German\n\n[en_gb]\ncolour\n');
    expect(removeFromWordList('a\nb', 'b')).toBe('a\n');
    expect(removeFromWordList(null, 'x')).toBe('');
  });

  it('counts the words of every section, each once per section (Settings: "128 words")', () => {
    expect(wordListSize(parseWordList(file))).toBe(4);
    expect(wordListSize(parseWordList(null))).toBe(0);
    expect(wordListSize(parseWordList('# only a comment\n\n'))).toBe(0);
    expect(wordListSize(parseWordList('a\na\nA\n[de]\na\n[de]\na\nb\n'))).toBe(4);
  });

  it('parses a large list in linear time (duplicates found by a set)', () => {
    const words = Array.from({ length: 60_000 }, (_, i) => `word${i}`);
    const text = `${words.join('\n')}\n${words.slice(0, 1000).join('\n')}\n`;
    const t0 = performance.now();
    const parsed = parseWordList(text);
    const ms = performance.now() - t0;
    expect(parsed.get('*')).toHaveLength(60_000);
    expect(wordListSize(parsed)).toBe(60_000);
    // Quadratic de-duplication took seconds here; linear parsing takes a few milliseconds.
    expect(ms).toBeLessThan(1_000);
  });

  it('rejects words that cannot be lines of the list', () => {
    for (const bad of ['', 'two words', '#comment', '[de-DE]', 'a\nb'])
      expect(() => addToWordList(null, bad)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('property: adding keeps a sorted list sorted and removing restores the original bytes', () => {
    const word = fc.stringMatching(/^[A-Za-zÄÖÜäöüß][A-Za-zÄÖÜäöüß'-]{0,8}$/);
    fc.assert(
      fc.property(fc.uniqueArray(word, { maxLength: 12 }), word, (list, w) => {
        const sorted = [...new Set(list)].filter((x) => x !== w).sort(compareWords);
        const text = sorted.map((x) => `${x}\n`).join('');
        const added = addToWordList(text, w);
        const words = parseWordList(added).get('*') ?? [];
        expect(words).toEqual([...sorted, w].sort(compareWords));
        expect(removeFromWordList(added, w)).toBe(text);
      }),
    );
  });
});
