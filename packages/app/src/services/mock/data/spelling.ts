/**
 * Built-in test dictionaries of the mock ChecksService (FR-CHECK-12..14): tiny Hunspell `.aff`/`.dic` pairs read by the
 * real `@gitedit/spell` engine, so dev:web and the unit tests (happy-dom, no network, no vendored files) spell-check
 * deterministically. English covers every word of the mock pages plus common English; German covers the German mock
 * page (`guides/einrichtung.md`) plus common German, with real Hunspell compounding (COMPOUNDBEGIN / COMPOUNDEND /
 * ONLYINCOMPOUND, Fugen-s forms such as `Entwicklungs-`). Misspellings the Problems board shows ("pipline",
 * "Projektverzeichniss") are deliberately missing. Suggestions come from {@link suggestWords} (forced case, then edit
 * distance over the speller and the word list), not from `Speller.suggest`, so the mock's suggestions stay the same
 * while the engine's suggestion algorithm evolves.
 */
import type { HunspellData, Speller } from '@gitedit/spell';

const ENGLISH_WORDS = [
  // Every word of the mock pages (data/pages.ts, data/problems.ts, the seeded drafts).
  'about actions admin after again against all allows and another any api app approval approvals architecture are as ask at automatic',
  'automatically away back backend bad before behind belong below billing branch broken broker build bus but by call calls catch change',
  'changes channel checklist choose clean client clone command commands connection console consumers contract copy create cross dashboard',
  'data database days decisions deploy deploys development docs does each east edited end endpoints engineer environment environments eu',
  'event events every fail failover fails few find first five fix flag folder follow for freeze fresh from frozen full gateway getting give',
  'glossary go good guide guides happen header hotfix hotfixes how if in incident inspects install instances instead is it its job jobs',
  'keep kept key keys last latency line link local logs machine main make manager managing manual mark members merged minutes mirrors',
  'miss model more must name need needs new no not notes nothing number of old on once one only open operating order out over overview',
  'owner owners owns page parallel pass password people person pipeline platform pool post previous problem process producer production',
  'projects promote public publishes pull push queue read reading reads record recorded redeploy redeploys reference region regions',
  'release releases replica replicas repository request response reverse reviewers revoke right role roll rollback rolling rolls rotate',
  'run runbooks runs same says scales scaling scope scopes script search secret see seed send separate service services set settings ship',
  'shipping short shows since single size skip smaller smallest smoke so staging start started starting stateless status step steps store',
  'string summary synthetic tables tag takes talks team teams tell test testing tests that the their them then they this through ticket',
  'time to tool two undo unit up update updated us use used uses usual walks watch we web west what when where which window with worker',
  'workers working works write you your image tip faster rollbacks',
  // Proper nouns and product names (Hunspell casing: `GitHub` rejects "Github" and "github").
  'Docker Friday Fridays September Postgres GitHub Markdown Kubernetes',
  // Suggestion targets of the board ("pipline" → pipeline, piping, pipelines).
  'pipelines piping',
  // Loanwords spelled without accents, as the real (SCOWL) English dictionaries list them: café, naïve, résumé, Zoë
  // pass through the engine's diacritic folding (`foldDiacritics`, set for English).
  'cafe naive resume fiancee facade Zoe',
  // Common English, so typing in dev:web does not underline everyday words.
  "a able above add added adds also always an anything around available be because become been being best better between both can can't",
  "cannot case check checked checks close code come comes could current default did didn't different do doesn't done don't down during",
  'easy edit edits editor either else enough error errors even example examples explain false feature features file files fine following',
  "found get gets given going had has have hello help here high however idea important include includes information into issue issues it's",
  'just know large later least less let like list little long look low made many may maybe me might most move much my never next note',
  'now often or other others our own part place please point possible problems put quick quickly rather really reason remove required',
  'result return said save saved second section should show simple some something still such sure system take than thank thanks there',
  'these thing things think those three today together too true try under until user users using very version want was way well were',
  'while who why will without word words work world would yes yet heading headings images links lists text title titles preview',
  "we're you're that's there's isn't won't let's",
];

const GERMAN_WORDS = [
  // The German mock page (guides/einrichtung.md).
  'Anleitung Anwendung Browser Dienste Docker Einrichtung Rechner Schritte Zugang',
  'auf aus beschreibt brauchst das deinem dem den der die diese dort du ein einen einrichten erste im in lade mit starte steht trage und zum öffne',
  // Compound parts: begin (standalone too), Fugen-s forms (only in compounds), and lower-case ends (only in compounds).
  'Datenbank/B Passwort/B Projekt/B Test/B Benutzer/B Entwicklungs/BO Konfigurations/BO',
  'verbindung/EO umgebung/EO datei/EO namen/EO manager/EO daten/EO verzeichnis/EO',
  'Verbindung Umgebung Entwicklung Konfiguration Datei Name Namen Manager Daten Verzeichnis',
  // Common German.
  'aber alle als also am an andere auch bei bis bitte da dann darf dass dein deine deinen deiner des dich dir doch durch eine einem einer',
  'eines er es etwa für gibt habe haben hat hier ich ihr immer ist jetzt kann kein keine können man mehr mein meine muss nach neu neue',
  'nicht noch nur oder ohne schon sein seine sich sie sind so soll über um uns unter viel vom von vor war was weil wenn wer wie wieder wir',
  'wird werden zu zur zwei Beispiel Dateien Ordner Seite Seiten Text Titel Fehler Hilfe Änderung Änderungen Version',
];

function dic(lines: readonly string[]): string {
  const words = lines.flatMap((l) => l.split(/\s+/)).filter((w) => w !== '');
  return `${words.length}\n${words.join('\n')}\n`;
}

/** English (en-US, en-GB): a plain word list, every form listed. */
const ENGLISH: HunspellData = {
  aff: ['SET UTF-8', "TRY esianrtolcdugmphbyfvkwzESIANRTOLCDUGMPHBYFVKWZ'", "WORDCHARS '", ''].join('\n'),
  dic: dic(ENGLISH_WORDS),
};

/** German (de-DE, de-AT, de-CH): Hunspell compounding, so `Datenbankverbindung` is correct without being listed. */
const GERMAN: HunspellData = {
  aff: [
    'SET UTF-8',
    'TRY enristahldugcmobfkzwpvüäößjyqxENRISTAHLDUGCMOBFKZWPVÜÄÖJYQX',
    'WORDCHARS -.',
    'COMPOUNDMIN 3',
    'COMPOUNDBEGIN B',
    'COMPOUNDEND E',
    'ONLYINCOMPOUND O',
    '',
  ].join('\n'),
  dic: dic(GERMAN_WORDS),
};

/** The built-in test dictionary for a catalogue language (`en-US`, `de-CH`, …), `null` when the mock has none. */
export function mockDictionaryData(lang: string): HunspellData | null {
  const base = lang.split('-')[0]!.toLowerCase();
  return base === 'en' ? ENGLISH : base === 'de' ? GERMAN : null;
}

/** The standalone words of a `.dic` (entries without the only-in-compound flag `O`), for distance-2 suggestions. */
export function dictionaryWords(data: HunspellData): string[] {
  const out: string[] = [];
  for (const line of data.dic.split('\n').slice(1)) {
    const [word, flags = ''] = line.trim().split('/');
    if (word && !flags.includes('O')) out.push(word);
  }
  return out;
}

/** Optimal string alignment distance, or `max + 1` when it is larger. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur.push(v);
    }
    prev2 = prev;
    prev = cur;
  }
  return Math.min(prev[b.length]!, max + 1);
}

/** `candidate` in the letter case of `word` (Capitalized or ALL CAPS input keeps that form). */
function inCaseOf(word: string, candidate: string): string {
  if (word.length > 1 && word === word.toUpperCase() && word !== word.toLowerCase()) return candidate.toUpperCase();
  if (/^\p{Lu}/u.test(word) && /^\p{Ll}/u.test(candidate)) return candidate[0]!.toUpperCase() + candidate.slice(1);
  return candidate;
}

/**
 * Suggestions for a misspelled word, best first (at most `max`): its one correct letter case (`github` → `GitHub`),
 * then every word one edit away that the speller accepts (swaps, deletions, insertions and replacements of letters;
 * compounds included), then list words two edits away (closest length first). Deterministic and independent of the
 * engine's own suggestion algorithm (`Speller.suggest`), which the real service uses.
 */
export function suggestWords(speller: Speller, words: readonly string[], word: string, max: number): string[] {
  const out: string[] = [];
  const push = (w: string) => {
    if (out.length < max && w !== word && w.trim() !== '' && !out.includes(w)) out.push(w);
  };
  const forced = speller.forcedCase(word);
  if (forced !== null) push(forced);
  if (out.length >= max || [...word].length > 40) return out;
  // Letters only: inserting dots or hyphens makes words the engine accepts for other reasons (`Haus.`, `Haus..`).
  const letters = [...new Set([...word.toLowerCase(), ...'abcdefghijklmnopqrstuvwxyzäöüß'])].filter((c) => /\p{L}/u.test(c));
  const chars = [...word];
  const join = (parts: readonly string[]) => parts.join('');
  const tries: string[] = [];
  for (let i = 0; i + 1 < chars.length; i++) {
    const c = [...chars];
    [c[i], c[i + 1]] = [c[i + 1]!, c[i]!];
    tries.push(join(c));
  }
  for (let i = 0; i < chars.length; i++) tries.push(join([...chars.slice(0, i), ...chars.slice(i + 1)]));
  for (let i = 0; i <= chars.length; i++) for (const l of letters) tries.push(join([...chars.slice(0, i), l, ...chars.slice(i)]));
  for (let i = 0; i < chars.length; i++) for (const l of letters) if (l !== chars[i]) tries.push(join([...chars.slice(0, i), l, ...chars.slice(i + 1)]));
  for (const t of tries) {
    if (out.length >= max) return out;
    if (t !== word && !out.includes(t) && speller.check(t)) push(t);
  }
  const lower = word.toLowerCase();
  const far = words
    .map((w) => ({ w, d: distance(w.toLowerCase(), lower, 2), len: Math.abs(w.length - word.length) }))
    .filter((x) => x.d === 2)
    .sort((a, b) => a.len - b.len || (a.w < b.w ? -1 : a.w > b.w ? 1 : 0));
  for (const x of far) push(inCaseOf(word, x.w));
  return out;
}
