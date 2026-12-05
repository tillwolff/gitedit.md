import { describe, expect, it } from 'vitest';
import { check, covered } from './helpers';

/** Accessibility (FR-CHECK-17, FR-AI-05) and leftover rules (FR-CHECK-18). */

describe('a11y/image-alt', () => {
  it('reports images without alt text as warnings, on the whole image', () => {
    const text = 'Before ![](a.png) and ![  ](b.png) and ![Good alt](c.png).\n\n<img src="d.png">\n\n![][ref]\n\n[ref]: e.png\n';
    const ps = check(text, 'a11y/image-alt');
    expect(ps.map((p) => [covered(text, p), p.severity, p.message])).toEqual([
      ['![](a.png)', 'warning', 'This image has no alt text, so screen readers can’t describe it.'],
      ['![  ](b.png)', 'warning', 'This image has no alt text, so screen readers can’t describe it.'],
      ['<img src="d.png">', 'warning', 'This image has no alt text, so screen readers can’t describe it.'],
      ['![][ref]', 'warning', 'This image has no alt text, so screen readers can’t describe it.'],
    ]);
  });

  it('reports generic alt texts and file names as information (English and German)', () => {
    const text =
      '![Image](a.png) ![screenshot](b.png) ![Bild:](c.png) ![logo-2019.png](img/logo-2019.png) ![logo-2019](img/logo-2019.png) <img src="x.png" alt="Grafik">\n';
    const ps = check(text, 'a11y/image-alt');
    expect(ps.map((p) => [covered(text, p), p.severity])).toEqual([
      ['![Image](a.png)', 'info'],
      ['![screenshot](b.png)', 'info'],
      ['![Bild:](c.png)', 'info'],
      ['![logo-2019.png](img/logo-2019.png)', 'info'],
      ['![logo-2019](img/logo-2019.png)', 'info'],
      ['<img src="x.png" alt="Grafik">', 'info'],
    ]);
    expect(ps[0]!.message).toBe('The alt text “Image” doesn’t describe the image.');
  });

  it('accepts decorative HTML images (alt="" or a bare alt) and descriptive alt texts', () => {
    const text = '<img src="a.png" alt=""> <img src="b.png" alt> ![Deploy pipeline overview](c.png)\n\n```\n![](in-code.png)\n```\n';
    expect(check(text, 'a11y/image-alt')).toEqual([]);
  });
});

describe('a11y/link-text', () => {
  it('reports vague link texts in English and German', () => {
    const text = '[Click here](a.md), [here](b.md). [Read more…](c.md) [mehr](d.md) [Hier klicken](e.md) [weiterlesen](f.md) [Link](g.md)\n';
    const ps = check(text, 'a11y/link-text');
    expect(ps.map((p) => covered(text, p))).toEqual([
      '[Click here](a.md)',
      '[here](b.md)',
      '[Read more…](c.md)',
      '[mehr](d.md)',
      '[Hier klicken](e.md)',
      '[weiterlesen](f.md)',
      '[Link](g.md)',
    ]);
    expect(ps[0]!.message).toBe('The link text “Click here” doesn’t say where the link goes.');
    expect(ps[0]!.severity).toBe('info');
  });

  it('accepts descriptive texts, image links, autolinks and links in code', () => {
    const text = '[the deploy guide](a.md) [![here](i.png)](b.md) <https://here.example> `[here](x.md)` [here is the full guide](c.md)\n';
    expect(check(text, 'a11y/link-text')).toEqual([]);
  });
});

describe('leftovers/todo', () => {
  it('reports TODO, FIXME and XXX as words in prose and HTML comments, not in code or other words', () => {
    const text = 'TODO: write this. Also FIXME and XXX here. TODOs, todo, MyTODO, `TODO` too.\n\n<!-- TODO hidden note -->\n\n```\nTODO in code\n```\n';
    const ps = check(text, 'leftovers/todo');
    expect(ps.map((p) => [covered(text, p), p.message])).toEqual([
      ['TODO', 'A “TODO” marker is still in the text.'],
      ['FIXME', 'A “FIXME” marker is still in the text.'],
      ['XXX', 'A “XXX” marker is still in the text.'],
      ['TODO', 'A “TODO” marker is still in a comment.'],
    ]);
    expect(ps[3]!.from).toBe(text.indexOf('TODO hidden'));
  });

  it('does not report a TODO section heading or the word used as a noun', () => {
    const text = [
      '## TODO',
      '',
      '- [ ] Write the guide',
      '',
      'Each package README has a TODO checklist; see TODO above. The FIXME comments and the XXX markers are gone.',
      '',
      '## To-dos',
      '',
      'Siehe die TODO-Liste und eine TODO Liste.',
      '',
      'TODO write this. Fix the parser (TODO) and FIXME: later.',
      '',
    ].join('\n');
    const ps = check(text, 'leftovers/todo');
    expect(ps.map((p) => [covered(text, p), p.line])).toEqual([
      ['TODO', 11],
      ['TODO', 11],
      ['FIXME', 11],
    ]);
    expect(check(text, 'leftovers/placeholder')).toEqual([]);
  });

  it('keeps comment offsets inside block quotes', () => {
    const text = '> <!--\n> TODO here\n> -->\n';
    const ps = check(text, 'leftovers/todo');
    expect(ps.map((p) => covered(text, p))).toEqual(['TODO']);
  });
});

describe('leftovers/placeholder', () => {
  it('reports Lorem ipsum, TBD, xxx placeholders and TODO headings', () => {
    const text =
      '# Title\n\nLorem ipsum dolor sit amet. Release date: TBD. Call 555-xxx-xxxx or use XXXX.\n\n## TODO: write intro\n\nNot XXX and not Xbox or taxxx.\n';
    const ps = check(text, 'leftovers/placeholder');
    expect(ps.map((p) => [covered(text, p), p.severity])).toEqual([
      ['Lorem ipsum', 'warning'],
      ['TBD', 'warning'],
      ['xxx', 'warning'],
      ['xxxx', 'warning'],
      ['XXXX', 'warning'],
      ['## TODO: write intro', 'warning'],
    ]);
    expect(ps.map((p) => p.message)).toEqual([
      '“Lorem ipsum” is placeholder text.',
      '“TBD” is placeholder text.',
      '“xxx” looks like placeholder text.',
      '“xxxx” looks like placeholder text.',
      '“XXXX” looks like placeholder text.',
      'This heading is still a placeholder.',
    ]);
    // A TODO heading is a placeholder, not also a TODO marker; XXX in prose is a marker, not a placeholder.
    expect(check(text, 'leftovers/todo').map((p) => [covered(text, p), p.from])).toEqual([['XXX', text.indexOf('XXX and not')]]);
  });

  it('takes only a marker heading for a placeholder ("TODO:", "TBD", "Fixme: …"), not a heading that starts with the word', () => {
    const fine = '# Todo app tutorial\n\n## Todo list component\n\n## Tbd-based planning\n\n## Fixme bot\n\n## Todos\n\n## TODO list\n';
    expect(check(fine, 'leftovers/placeholder')).toEqual([]);
    expect(check(fine, 'leftovers/todo')).toEqual([]);
    const placeholders = '## TODO: write intro\n\n## TBD\n\n## FIXME:\n\n## Todo: Einleitung\n\n# fixme: later\n';
    expect(check(placeholders, 'leftovers/placeholder').map((p) => covered(placeholders, p))).toEqual([
      '## TODO: write intro',
      '## TBD',
      '## FIXME:',
      '## Todo: Einleitung',
      '# fixme: later',
    ]);
    // A capital marker that starts a heading without a colon is still a marker in its text.
    const marker = '## TODO write the intro\n';
    expect(check(marker, 'leftovers/placeholder')).toEqual([]);
    expect(check(marker, 'leftovers/todo').map((p) => covered(marker, p))).toEqual(['TODO']);
  });
});
