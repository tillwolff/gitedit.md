import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { createSpeller, decodeDictionary, type Speller } from '@gitedit/spell';
import { dictionaryPaths, ensureDictionaries, FETCH_COMMAND } from '@gitedit/spell/dictionaries';
import { checkPage, createSpellingEngine, planAutofix, type ManagedSpellingEngine, type Problem } from '../src/index';
import { ctxOf, only } from './helpers';

/**
 * Spelling with the real pinned dictionaries (FR-CHECK-12, FR-CHECK-14, D-33): realistic English and German pages
 * produce no false positives (compounds, umlauts, ß, abbreviations, hyphenated and truncated compounds, quotes,
 * apostrophes, numbers, units, URLs, code, tables, HTML, emoji), and planted misspellings are reported exactly.
 * The dictionaries are read from `packages/spell/vendor/<lang>/` with node:fs (downloaded once when missing).
 */

const LANGS = ['en-US', 'en-GB', 'de-DE', 'de-CH'];
const spellers = new Map<string, Speller>();

beforeAll(async () => {
  try {
    await ensureDictionaries({ langs: LANGS, log: () => {} });
  } catch (err) {
    throw new Error(`The real dictionaries are missing and could not be downloaded. Run "${FETCH_COMMAND}" with network access.\n${String(err)}`, {
      cause: err,
    });
  }
  for (const lang of LANGS) {
    const p = dictionaryPaths(lang);
    spellers.set(lang, createSpeller(decodeDictionary(new Uint8Array(readFileSync(p.aff)), new Uint8Array(readFileSync(p.dic))), { lang }));
  }
}, 120_000);

const engine = (o: { defaultLanguages?: readonly string[]; projectWords?: ReadonlyMap<string, readonly string[]> } = {}): ManagedSpellingEngine =>
  createSpellingEngine({
    load: (lang) => spellers.get(lang) ?? null,
    defaultLanguages: o.defaultLanguages ?? ['en-US'],
    ...(o.projectWords ? { projectWords: o.projectWords } : {}),
  });

const FILES: RelPath[] = ['CONTRIBUTING.md', 'docs/guide.md', 'docs/release-notes.md', 'docs/images/pipeline.png'];
const run = (text: string, spelling: ManagedSpellingEngine, projectWords?: ReadonlyMap<string, readonly string[]>): Problem[] =>
  checkPage(
    { path: 'docs/guide.md', text },
    ctxOf({ files: FILES, headings: { 'docs/release-notes.md': ['upcoming'] }, spelling, ...(projectWords ? { projectWords } : {}) }),
  );
const words = (text: string, ps: readonly Problem[]) => only(ps, 'spelling/misspelled').map((p) => [text.slice(p.from, p.to), p.from]);
const at = (text: string, needle: string, from = 0): [string, number] => {
  const i = text.indexOf(needle, from);
  if (i < 0) throw new Error(`not found: ${needle}`);
  return [needle, i];
};

const EN = `---
title: Deploying the documentation site
description: How the team publishes the handbook, step by step.
---

# Deploying the documentation site

This guide walks you through the release process. It's short, but don't skip the checks: a broken link costs readers’ time, and the team's weekly report counts them.

## Before you start

You need a terminal, an editor and about 15 minutes. The build takes 2–3 minutes on a laptop with 16 GB of memory and an SSD; on older machines it can take up to 10 min.

- [x] Install the dependencies with \`pnpm install\`.
- [ ] Run \`pnpm build\` and check the output in \`dist/\`.
- [ ] Read the [contributing guide](../CONTRIBUTING.md) and the [release notes](release-notes.md#upcoming).

> **Note:** The well-known "first-time setup" problem is a one-off: once the cache is warm, rebuilds are 3× faster.

> [!WARNING]
> Never commit tokens or passwords. Use the environment variable \`DEPLOY_TOKEN\` instead.

## Steps

1. Open a pull request against \`main\` and wait for the reviewers' approval.
2. Merge it. The pipeline tags the commit (for example \`v2.4.1\`) and uploads the archive to https://example.com/releases.
3. Check the live site at <https://docs.example.com> within 5 minutes. If something looks wrong, roll back with \`git revert HEAD\` and open an issue.

| Step | Owner | Duration |
| --- | --- | --- |
| Build | CI | 3 min |
| Review | Two maintainers | 1 day |
| Publish | The release manager | 10 s |

The configuration lives in \`.github/workflows/deploy.yml\`, and the server reads \`config/site.json\` at startup. Questions go to docs@example.com or the #docs channel. We’re happy to help :smile: 🎉.

\`\`\`sh
pnpm run deploy --env production
# misspeled words in code are never checked
\`\`\`

<details>
<summary>Why we don't deploy on Fridays</summary>

Deploying late in the week means nobody is around if it breaks. It's a simple rule, and it's saved us more than once.

</details>

Self-hosted runners, e-mail notifications, read-only mirrors and up-to-date previews are covered in a separate guide.[^1] The U.S. and U.K. teams follow the same process, i.e. the steps above, e.g. on Mondays.

[^1]: See the operations handbook, chapter 3.

![A diagram of the deploy pipeline with build, review and publish stages](images/pipeline.png)
`;

const DE = `---
title: Veröffentlichung der Dokumentation
lang: de
---

# Veröffentlichung der Dokumentation

Diese Anleitung beschreibt, wie das Team die Dokumentation veröffentlicht. Sie ist kurz, aber überspringen Sie die Prüfungen nicht: Ein fehlerhafter Verweis kostet die Leserinnen und Leser Zeit.

## Vorbereitung

Sie brauchen ein Terminal, einen Texteditor und ca. 15 Minuten. Das Erstellen dauert auf einem Laptop mit 16 GB Arbeitsspeicher etwa 2–3 Minuten, d.h. Sie können währenddessen einen Kaffee trinken. Ältere Rechner brauchen bis zu 10 min.

- [x] Abhängigkeiten mit \`pnpm install\` installieren.
- [ ] Die Ausgabe im Ordner \`dist/\` prüfen, z.B. die Startseite und das Inhaltsverzeichnis.
- [ ] Die [Hinweise für Mitwirkende](../CONTRIBUTING.md) lesen.

> **Hinweis:** Das bekannte „Ersteinrichtungsproblem“ tritt nur einmal auf. Danach geht’s deutlich schneller, und gibt’s Probleme, hilft ein Neustart.

## Schritte

1. Öffnen Sie eine Änderungsanfrage und warten Sie auf die Freigabe durch die Prüferinnen bzw. Prüfer.
2. Führen Sie die Änderungen zusammen. Die Pipeline erzeugt ein Archiv und lädt es nach https://example.com/releases hoch.
3. Prüfen Sie die Website unter <https://docs.example.com> innerhalb von 5 Minuten. Falls etwas nicht stimmt, machen Sie die Änderung mit \`git revert HEAD\` rückgängig.

| Schritt | Verantwortlich | Dauer |
| --- | --- | --- |
| Erstellen | Automatisch | 3 Min. |
| Prüfung | Zwei Betreuerinnen | 1 Tag |
| Veröffentlichung | Die Teamleitung | 10 Sek. |

Die Haus- und Gartenarbeit bleibt liegen, ebenso Bettdecken und -laken. Herr Dr. Müller nennt das „Straßenfest“, Frau Prof. Weiß spricht von einer “Übergangsphase” bzw. ‚Zwischenzeit‘. Die Konfiguration steht in der Datei \`config/site.json\`, Fragen gehen an docs@example.com. Größere Änderungen, z.B. am Seitenaufbau, bespricht das Team vorher, u.a. im wöchentlichen Treffen. Die Außentemperatur lag bei 20 °C, die Datei ist 3,5 MB groß, und die Straße ist 1,2 km lang. Weitere Informationen gibt es ggf. in Kapitel 3, evtl. auch in Abschnitt Nr. 4 usw.

Die E-Mail-Adresse und die Schlüssel-Wert-Paare stehen im Abschnitt über Sicherheitseinstellungen. Übrigens: Fußgängerzonen, Datenbankverbindungen und Haustürschlüssel sind zusammengesetzte Wörter.

\`\`\`sh
pnpm run deploy --env production
# Rechtschreibfeler im Code werden nie geprüft
\`\`\`

![Ein Diagramm der Veröffentlichung mit den Stufen Erstellen, Prüfen und Veröffentlichen](images/pipeline.png)
`;

const summary = (text: string, ps: readonly Problem[]) => ps.map((p) => [p.rule, p.severity, text.slice(p.from, p.to)]);
/** The only problems the correct pages have: their plain-text URL and email address (true findings, info). */
const BARE_URLS = [
  ['structure/bare-url', 'info', 'https://example.com/releases'],
  ['structure/bare-url', 'info', 'docs@example.com'],
];

describe('real dictionaries: correct prose has no findings', () => {
  it('English (en-US) page', () => {
    expect(summary(EN, run(EN, engine()))).toEqual(BARE_URLS);
  });

  it('English page checked with en-GB as well', () => {
    expect(summary(EN, run(EN, engine({ defaultLanguages: ['en-GB'] })))).toEqual(BARE_URLS);
  });

  it('German (de → de-DE) page', () => {
    expect(summary(DE, run(DE, engine()))).toEqual(BARE_URLS);
  });

  it('a page in English and German at once', () => {
    const both = `---\nlang: [en-US, de-DE]\n---\n\nThe Haustürschlüssel is in the drawer, z.B. next to the E-Mail-Adresse. Don’t worry, it’s well-known.\n`;
    expect(run(both, engine())).toEqual([]);
  });
});

describe('real dictionaries: planted misspellings are reported exactly', () => {
  it('English', () => {
    const text = `---\ntitle: Deploying the documantation site\n---\n\n# Deploying the site\n\nYou will recieve a well-knwon “definately” useful e-mial from the maintaner's team. Keep teh steps seperate, but don’t skip them.\n`;
    const ps = run(text, engine());
    expect(words(text, ps)).toEqual([
      at(text, 'documantation'),
      at(text, 'recieve'),
      at(text, 'knwon'),
      at(text, 'definately'),
      at(text, 'mial'),
      at(text, 'maintaner'),
      at(text, 'teh'),
      at(text, 'seperate'),
    ]);
    expect(ps.every((p) => p.rule === 'spelling/misspelled' && p.message.endsWith('(English)') && p.data?.lang === 'en-US')).toBe(true);
  });

  it('German: compounds, truncated and hyphenated compounds, ß, lower-case nouns', () => {
    const text = `---\nlang: de\n---\n\n# Veröffentlichung der Dokumantation\n\nDie Hauss- und Gartenarbeit, die E-Mail-Adrese und die Strasse sind wiederrum Standart. Danach geht’s mit der prüfung weiter, z.B. mit dem Rechtschreibfeler „Prüfungg“ usw.\n`;
    const ps = run(text, engine());
    expect(words(text, ps)).toEqual([
      at(text, 'Dokumantation'),
      at(text, 'Hauss'),
      at(text, 'Adrese'),
      at(text, 'Strasse'),
      at(text, 'wiederrum'),
      at(text, 'Standart'),
      at(text, 'prüfung'),
      at(text, 'Rechtschreibfeler'),
      at(text, 'Prüfungg'),
    ]);
    expect(ps.every((p) => p.message.endsWith('(German)') && p.data?.lang === 'de-DE')).toBe(true);
    // Swiss German has no ß: `Strasse` is correct there (the offsets are those of the text that was checked).
    const ch = text.replace('lang: de', 'lang: de-CH');
    expect(words(ch, run(ch, engine()))).toEqual([
      at(ch, 'Dokumantation'),
      at(ch, 'Hauss'),
      at(ch, 'Adrese'),
      at(ch, 'wiederrum'),
      at(ch, 'Standart'),
      at(ch, 'prüfung'),
      at(ch, 'Rechtschreibfeler'),
      at(ch, 'Prüfungg'),
    ]);
  });

  it('Swiss German (de-CH, also de-LI): ss where the dictionary has ß, and suggestions without ß', () => {
    const text = `---\nlang: de-CH\n---\n\nDie Strasse ist gross. Wir schliessen das Fussballspiel mit freundlichen Grüssen ab. Die Schlossstrasse ist heiss, das Mass ist voll.\n`;
    for (const page of [text, text.replace('de-CH', 'de-LI')]) {
      const ps = run(page, engine());
      expect(words(page, ps)).toEqual([]);
    }
    // Germany's spelling stays correct; ß is never suggested.
    expect(words(text, run(text.replace('Strasse ist gross', 'Straße ist groß'), engine()))).toEqual([]);
    const typo = `---\nlang: de-CH\n---\n\nDie Strase ist grosss, die Grüsee auch.\n`;
    const ps = only(run(typo, engine()), 'spelling/misspelled');
    expect(ps.map((p) => p.data?.word)).toEqual(['Strase', 'grosss', 'Grüsee']);
    expect(ps.every((p) => p.data?.lang === 'de-CH')).toBe(true);
    expect(ps[0]!.fixes.map((f) => f.label)).toContain('Strasse');
    for (const p of ps) for (const f of p.fixes) expect(f.label).not.toContain('ß');
    // Letter case: a noun in lower case gets its Swiss spelling as the case fix.
    const lower = only(run(`---\nlang: de-CH\n---\n\nDie strasse und GROSSE Fussballspiele.\n`, engine()), 'spelling/misspelled');
    expect(lower.map((p) => [p.data?.word, p.fixes[0]?.label])).toEqual([['strasse', 'Strasse']]);
  });

  it('accepts project words through the context and through the engine (Hunspell casing)', () => {
    const text = `---\nlang: de\n---\n\nDas Repository und der Commit. Ein REPOSITORY, aber kein repository.\n`;
    expect(words(text, run(text, engine())).map(([w]) => w)).toEqual(['Repository', 'Commit', 'REPOSITORY', 'repository']);
    const projectWords = new Map([['de', ['Repository', 'Commit']]]);
    expect(words(text, run(text, engine(), projectWords)).map(([w]) => w)).toEqual(['repository']);
    expect(words(text, run(text, engine({ projectWords }))).map(([w]) => w)).toEqual(['repository']);
  });

  it('checks a paragraph in another installed language with that language too (F33)', () => {
    const text = [
      '---\nlang: de\n---\n',
      '# Einleitung\n',
      'Diese Seite beschreibt die Instalation.\n',
      'The following section is in English because the upstream project wrote it that way, with one mistkae.\n',
      '## Pull Request\n',
      'Danach mergen wir den Branch.\n',
    ].join('\n');
    const ps = only(run(text, engine()), 'spelling/misspelled');
    // German paragraphs keep German only (English loanwords are reported as before); the English paragraph and the
    // English heading are checked with English as well, so only the real typo is left.
    expect(ps.map((p) => p.data?.word)).toEqual(['Instalation', 'mistkae', 'mergen', 'Branch']);
    const typo = ps.find((p) => p.data?.word === 'mistkae')!;
    expect(typo).toMatchObject({ message: 'Possible misspelling: “mistkae” (German, English)', data: { lang: 'de-DE,en-US' } });
    expect(typo.fixes[0]?.label).toBe('mistake');
    expect(ps.find((p) => p.data?.word === 'Instalation')).toMatchObject({ data: { lang: 'de-DE' } });
    // Without another language (or with one that is not installed) every paragraph is checked with the page's
    // languages, and nothing is reported missing.
    const germanOnly = engine({ defaultLanguages: ['de-DE'] });
    expect(only(run(text, germanOnly), 'spelling/misspelled').length).toBeGreaterThan(10);
    const notInstalled = engine({ defaultLanguages: ['fr-FR'] });
    const fr = run(text, notInstalled);
    expect(only(fr, 'spelling/dictionary-missing')).toEqual([]);
    expect(only(fr, 'spelling/misspelled').length).toBeGreaterThan(10);
    expect(notInstalled.missing).toEqual([]);
  });

  it('autofixes only mixed-case dictionary spellings (github → GitHub), not plain capitalisation', () => {
    const text = 'Push to github and javascript, in the git dir, in grey.\n';
    const ps = only(run(text, engine()), 'spelling/misspelled');
    expect(ps.map((p) => [text.slice(p.from, p.to), p.fixes[0]?.label, p.fixes[0]?.autofix])).toEqual([
      ['github', 'GitHub', true],
      ['javascript', 'JavaScript', true],
      ['dir', 'Dir', false],
      ['grey', 'Grey', false],
    ]);
    expect(planAutofix(text, ps).fixed).toEqual([ps[0]!.id, ps[1]!.id]);
  });
});
