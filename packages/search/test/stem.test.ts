import { describe, expect, it } from 'vitest';
import { maxTypos, typoDistance } from '../src/fuzzy';
import { stemEnglish, stemGerman } from '../src/stem';
import { foldKey } from '../src/tokenize';
import { ENGLISH_SAMPLE, GERMAN_SAMPLE } from './snowball-samples';

/** F36 (FR-SRCH-01): the Snowball stemmers and the typo distance behind word forms and typo tolerance. */

const pairs = (sample: string) =>
  sample
    .trim()
    .split(/\s+/)
    .map((p) => p.split(':') as [string, string]);

describe('stemEnglish (Snowball Porter2)', () => {
  it('matches the official Snowball vocabulary sample', () => {
    const wrong = pairs(ENGLISH_SAMPLE).filter(([w, s]) => stemEnglish(w) !== s);
    expect(wrong).toEqual([]);
  });

  it('groups the word forms people search for', () => {
    for (const group of [
      ['deploy', 'deploys', 'deployed', 'deploying', 'deployment'],
      ['run', 'runs', 'running'],
      ['policy', 'policies'],
      ['configure', 'configured', 'configuration', 'configuring'],
      ['merge', 'merged', 'merging', 'merges'],
    ])
      expect({ group, stems: new Set(group.map(stemEnglish)).size }).toEqual({ group, stems: 1 });
    // Irregular forms are not grouped (no dictionary).
    expect(stemEnglish('froze')).not.toBe(stemEnglish('freeze'));
  });

  it('keeps words with digits, other letters or under three letters as they are', () => {
    expect(stemEnglish('v2')).toBe('v2');
    expect(stemEnglish('h2s')).toBe('h2s');
    expect(stemEnglish('ok')).toBe('ok');
    expect(stemEnglish('größe')).toBe('größe');
  });
});

describe('stemGerman (Snowball German)', () => {
  it('matches the official Snowball vocabulary sample', () => {
    const wrong = pairs(GERMAN_SAMPLE).filter(([w, s]) => stemGerman(w) !== s);
    expect(wrong).toEqual([]);
  });

  it('groups folded index keys the same way (umlauts and ae/oe/ue)', () => {
    for (const group of [
      ['Haus', 'Häuser', 'Haeuser', 'Hauses'],
      ['Bereitstellung', 'Bereitstellungen'],
      ['Änderung', 'Änderungen', 'Aenderungen'],
      ['schnell', 'schneller', 'schnellste'],
      ['Straße', 'Strasse', 'Straßen'],
    ])
      expect({ group, stems: new Set(group.map((w) => stemGerman(foldKey(w)))).size }).toEqual({ group, stems: 1 });
  });
});

describe('typoDistance', () => {
  it('counts edits to the whole word and to the closest word start', () => {
    expect(typoDistance('documnet', 'document', 2)).toEqual({ word: 1, start: 1 });
    expect(typoDistance('deplyo', 'deploy', 1)).toEqual({ word: 1, start: 1 });
    expect(typoDistance('deplyo', 'deployment', 1)).toEqual({ word: -1, start: 1 });
    expect(typoDistance('cluster', 'clustr', 1)).toEqual({ word: 1, start: 1 });
    expect(typoDistance('kubernets', 'kubernetes', 2)).toEqual({ word: 1, start: 1 });
    expect(typoDistance('zzzq', 'deploy', 1)).toEqual({ word: -1, start: -1 });
    expect(typoDistance('abc', 'abc', 0)).toEqual({ word: -1, start: -1 });
  });

  it('allows no typo below 4 letters, one up to 7, two from 8', () => {
    expect([3, 4, 7, 8, 20].map(maxTypos)).toEqual([0, 1, 1, 2, 2]);
  });
});
