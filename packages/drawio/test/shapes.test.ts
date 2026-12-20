import { describe, expect, it } from 'vitest';
import { searchShapeIndex, searchWords, soundex, type ShapeIndexEntry } from '../src/shapes';

/**
 * The shape search for AI (FR-AI-42, #188): the ranking after draw.io's sidebar search that picks which shapes the
 * model gets to choose from.
 */

const shape = (title: string, o: Partial<ShapeIndexEntry> = {}): ShapeIndexEntry => ({
  title,
  tags: '',
  lib: 'general',
  type: 'vertex',
  style: `shape=${title.toLowerCase().replace(/\W+/g, '_')}`,
  w: 80,
  h: 40,
  ...o,
});

const names = (entries: readonly ShapeIndexEntry[], query: string, limit = 10) => searchShapeIndex(entries, query, limit).map((m) => m.name);

describe('the shape search for AI (FR-AI-42, #188)', () => {
  it('splits text into lower-case words, also between letters and digits', () => {
    expect(searchWords('AWS4 Lambda-Function_v2')).toEqual(['aws', '4', 'lambda', 'function', 'v', '2']);
    expect(searchWords('Café  Größe')).toEqual(['café', 'größe']);
    expect(searchWords(' -- ')).toEqual([]);
  });

  it('codes words by sound (American Soundex)', () => {
    expect(['Robert', 'Rupert', 'Ashcraft', 'Tymczak', 'Pfister', 'A', 'lee'].map(soundex)).toEqual(['R163', 'R163', 'A261', 'T522', 'P236', 'A000', 'L000']);
    expect(soundex('42')).toBe('');
  });

  it('ranks exact words first, then word starts, then parts of words, then words that sound alike', () => {
    const entries = [shape('Clowd'), shape('Wordcloud'), shape('Cloudfront'), shape('Cloud'), shape('Server')];
    expect(names(entries, 'cloud')).toEqual(['Cloud', 'Cloudfront', 'Wordcloud', 'Clowd']);
    // Parts of words and sound-alikes need three letters: `cl` finds only the word starts.
    expect(names(entries, 'cl')).toEqual(['Cloud', 'Cloudfront', 'Clowd']);
  });

  it('finds the tags too, and keeps only shapes with every word when there are some', () => {
    const entries = [shape('User'), shape('Table', { tags: 'database sql' }), shape('Actor', { tags: 'user person database' })];
    expect(names(entries, 'user database')).toEqual(['Actor']);
    // No shape has every word: any word will do (equal scores by title).
    expect(names(entries, 'user printer')).toEqual(['Actor', 'User']);
    expect(names(entries, 'printer')).toEqual([]);
    expect(names(entries, '  !! ')).toEqual([]);
  });

  it('ranks the large icon libraries a little lower, as draw.io does, and equal scores by title', () => {
    const entries = [
      shape('Router', { lib: 'aws3' }),
      shape('Router', { lib: 'cisco', style: 'cisco' }),
      shape('Router', { lib: 'network2', style: 'n2' }),
      shape('Hub'),
    ];
    expect(searchShapeIndex(entries, 'router', 10).map((m) => m.library)).toEqual(['network2', 'cisco', 'aws3']);
    expect(
      names(
        [shape('Beta'), shape('Alpha'), shape('Gamma')].map((e) => ({ ...e, tags: 'box' })),
        'box',
      ),
    ).toEqual(['Alpha', 'Beta', 'Gamma']);
  });

  it('returns at most `limit` shapes, and at least one', () => {
    const entries = ['A', 'B', 'C'].map((t) => shape(t, { tags: 'block' }));
    expect(names(entries, 'block', 2)).toEqual(['A', 'B']);
    expect(names(entries, 'block', 0)).toEqual(['A']);
  });

  it('gives each result as the AI tools take it: name, library, style, size and the cells of a template', () => {
    const template = '<mxGraphModel><root><mxCell id="2"/></root></mxGraphModel>';
    const entries: ShapeIndexEntry[] = [
      { title: '', tags: 'swimlane pool', lib: null, type: 'vertex', xml: template, w: 400, h: 200 },
      { title: '', tags: ' lane', lib: 'bpmn', type: 'vertex', style: 'swimlane', w: 10, h: 20 },
      { title: 'Arrow', tags: 'pool', lib: 'general', type: 'edge', style: 'endArrow=classic', w: 50, h: 0 },
    ];
    expect(searchShapeIndex(entries, 'pool', 5)).toEqual([
      { name: 'swimlane', library: 'general', style: '', width: 400, height: 200, xml: template },
      { name: 'Arrow', library: 'general', style: 'endArrow=classic', width: 50, height: 0 },
    ]);
    expect(searchShapeIndex(entries, 'lane', 1)).toEqual([{ name: 'Shape', library: 'bpmn', style: 'swimlane', width: 10, height: 20 }]);
  });

  it('gives the same answers when the same index is searched again', () => {
    const entries = [shape('Cloud'), shape('Cloudfront')];
    const first = searchShapeIndex(entries, 'cloud', 5);
    expect(searchShapeIndex(entries, 'cloud', 5)).toEqual(first);
    expect(searchShapeIndex(entries.toReversed(), 'cloud', 5)).toEqual(first);
  });
});
