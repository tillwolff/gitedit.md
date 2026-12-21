import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { strToU8, unzipSync, zipSync } from 'fflate';
import {
  buildFilePreview,
  compareTables,
  detectDelimiter,
  docxToHtml,
  fileText,
  fileTypeOf,
  formatExcelDate,
  formatExcelNumber,
  parseCellRef,
  parseDelimited,
  PREVIEW_LIMITS,
  readPptx,
  readXlsx,
  sniffKind,
  toDelimited,
  type FileContent,
  type TableSheet,
} from '../src';
import { sanitizeDocumentHtml } from '../src/docx';
import { sampleDocx, samplePdf, samplePptx, sampleXlsx } from '../src/testing';

const enc = (s: string) => new TextEncoder().encode(s);

describe('fileTypeOf (FR-ASSET-12)', () => {
  it.each([
    ['docs/report.pdf', 'pdf', 'PDF document'],
    ['a/b/Photo.JPG', 'image', 'JPEG image'],
    ['x.drawio.svg', 'diagram', 'draw.io diagram · SVG'],
    ['guide.md', 'markdown', 'Page'],
    ['budget.xlsx', 'spreadsheet', 'Excel workbook'],
    ['notes.docx', 'document', 'Word document'],
    ['deck.pptx', 'slides', 'PowerPoint presentation'],
    ['costs.csv', 'table', 'CSV table'],
    ['costs.tsv', 'table', 'TSV table'],
    ['src/app.ts', 'code', 'TypeScript'],
    ['Dockerfile', 'code', 'Dockerfile'],
    ['.gitignore', 'text', 'Git ignore rules'],
    ['build.log', 'text', 'Log file'],
    ['clip.mp4', 'video', 'MP4 video'],
    ['voice.mp3', 'audio', 'MP3 audio'],
    ['bundle.zip', 'binary', 'ZIP archive'],
    ['data.xyz', 'binary', 'XYZ file'],
    ['LICENSE', 'binary', 'File'],
  ])('%s → %s', (path, kind, label) => {
    const t = fileTypeOf(path);
    expect(t.kind).toBe(kind);
    expect(t.label).toBe(label);
  });

  it('gives code its Shiki language', () => {
    expect(fileTypeOf('a.py').language).toBe('python');
    expect(fileTypeOf('a.yml').language).toBe('yaml');
    expect(fileTypeOf('a.pdf').language).toBeNull();
  });

  it('treats unknown files whose bytes are text as text, never known binary formats', () => {
    expect(sniffKind(fileTypeOf('LICENSE'), enc('MIT License')).kind).toBe('text');
    expect(sniffKind(fileTypeOf('data.xyz'), enc('a,b')).kind).toBe('text');
    expect(sniffKind(fileTypeOf('LICENSE'), new Uint8Array([1, 0, 2])).kind).toBe('binary');
    expect(sniffKind(fileTypeOf('bundle.zip'), enc('PK')).kind).toBe('binary');
  });
});

describe('CSV and TSV', () => {
  it('parses quotes, escaped quotes, line breaks in fields and CRLF', () => {
    const p = parseDelimited('name,note\r\n"Smith, J","said ""hi""\nthen left"\r\nx,\n');
    expect(p.rows).toEqual([
      ['name', 'note'],
      ['Smith, J', 'said "hi"\nthen left'],
      ['x', ''],
    ]);
    expect(p.rowCount).toBe(3);
    expect(p.columnCount).toBe(2);
  });

  it('detects the delimiter', () => {
    expect(detectDelimiter('a;b;c\n1;2;3\n')).toBe(';');
    expect(detectDelimiter('a\tb\n1\t2\n')).toBe('\t');
    expect(detectDelimiter('a,b\n"x;y",2\n')).toBe(',');
    expect(detectDelimiter('just one column\n')).toBe(',');
  });

  it('keeps only maxRows rows but counts them all', () => {
    const p = parseDelimited('a\nb\nc\nd', { maxRows: 2 });
    expect(p.rows).toEqual([['a'], ['b']]);
    expect(p.rowCount).toBe(4);
  });

  it('drops a BOM', () => {
    expect(parseDelimited('﻿a,b').rows).toEqual([['a', 'b']]);
  });

  it('round-trips any table through toDelimited (property)', () => {
    const field = fc.string({ unit: fc.constantFrom('a', 'b', ' ', ',', '"', '\n', '\r', ';', 'é') });
    const row = fc.array(field, { minLength: 1, maxLength: 5 });
    fc.assert(
      fc.property(fc.array(row, { minLength: 1, maxLength: 8 }), fc.constantFrom<',' | ';' | '\t'>(',', ';', '\t'), (rows, d) => {
        // A last row of one empty field is the final line break, not a row.
        fc.pre(!(rows.at(-1)!.length === 1 && rows.at(-1)![0] === ''));
        expect(parseDelimited(toDelimited(rows, d), { delimiter: d }).rows).toEqual(rows);
      }),
    );
  });
});

describe('Excel workbooks', () => {
  it('reads sheets in order with strings, numbers, booleans, dates and merges', () => {
    const bytes = sampleXlsx([
      {
        name: 'Budget',
        rows: [
          ['Item', 'Cost', 'Approved', 'Due'],
          ['Servers', 1200.5, true, new Date('2026-09-28T00:00:00Z')],
          ['Licences', 0.1 + 0.2, false, null],
        ],
        merges: ['A1:B1'],
      },
      { name: 'Notes & <ideas>', rows: [['', 'second column only']] },
    ]);
    const sheets = readXlsx(bytes);
    expect(sheets.map((s) => s.name)).toEqual(['Budget', 'Notes & <ideas>']);
    expect(sheets[0]!.rows).toEqual([
      ['Item', 'Cost', 'Approved', 'Due'],
      ['Servers', '1200.5', 'TRUE', '2026-09-28'],
      ['Licences', '0.3', 'FALSE'],
    ]);
    expect(sheets[0]!.merges).toEqual([{ top: 0, left: 0, bottom: 0, right: 1 }]);
    expect(sheets[0]!.columnCount).toBe(4);
    expect(sheets[1]!.rows).toEqual([['', 'second column only']]);
  });

  it('formats numbers the way simple format codes say', () => {
    expect(formatExcelNumber(0.256, '0.0%')).toBe('25.6%');
    expect(formatExcelNumber(1234.5, '#,##0.00')).toBe('1,234.50');
    expect(formatExcelNumber(-1234.5, '#,##0.00;(#,##0.00)')).toBe('(1,234.50)');
    expect(formatExcelNumber(42, '"$"#,##0')).toBe('$42');
    expect(formatExcelNumber(1e21, null)).toBe('1e+21');
    expect(formatExcelNumber(1 / 3, 'General')).toBe('0.333333333333333');
  });

  it('reads serial dates and times', () => {
    expect(formatExcelDate(46293, 'yyyy-mm-dd')).toBe('2026-09-28');
    expect(formatExcelDate(46293.6041666667, 'yyyy-mm-dd h:mm')).toBe('2026-09-28 14:30');
    expect(formatExcelDate(0.5, 'h:mm')).toBe('12:00');
    expect(formatExcelDate(1.5, '[h]:mm')).toBe('36:00');
    expect(formatExcelDate(1, 'd-mmm-yy')).toBe('1900-01-01');
    expect(formatExcelDate(0, 'yyyy-mm-dd', true)).toBe('1904-01-01');
  });

  it('parses cell references', () => {
    expect(parseCellRef('A1')).toEqual({ col: 0, row: 0 });
    expect(parseCellRef('$AB$12')).toEqual({ col: 27, row: 11 });
    expect(parseCellRef('nope')).toBeNull();
  });

  it('refuses files that are not workbooks', async () => {
    await expect(buildFilePreview('a.xlsx', enc('not a zip'))).resolves.toMatchObject({ kind: 'none', reason: 'unreadable' });
    await expect(buildFilePreview('a.xlsx', zipSync({ 'a.txt': strToU8('x') }))).resolves.toMatchObject({ kind: 'none', reason: 'unreadable' });
  });
});

/**
 * A copy of `zip` whose directory claims that part `name` unpacks to `size` bytes, as a zip bomb's does, without making
 * the file any bigger. Office readers refuse on these claims before inflating anything, so a hand-edited directory
 * proves the refusal without compressing 160 MiB on every run (#188: that took seconds and timed out under coverage).
 */
function claimUnpackedSize(zip: Uint8Array, name: string, size: number): Uint8Array {
  const out = zip.slice();
  const view = new DataView(out.buffer);
  let eocd = out.byteLength - 22;
  while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) eocd--;
  const entries = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);
  for (let i = 0; i < entries; i++) {
    const nameLength = view.getUint16(at + 28, true);
    const entryName = new TextDecoder().decode(out.subarray(at + 46, at + 46 + nameLength));
    if (entryName === name) {
      view.setUint32(at + 24, size, true); // central directory: uncompressed size
      view.setUint32(view.getUint32(at + 42, true) + 22, size, true); // local header: uncompressed size
      return out;
    }
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  throw new Error(`no part ${name}`);
}

describe('Office packages that unpack to too much (zip bombs, #188)', () => {
  const limit = PREVIEW_LIMITS.officeUnpackedBytes;
  const workbook = () => sampleXlsx([{ name: 'S', rows: [['a', 1]] }]);
  const withPart = (zip: Uint8Array, name: string) => zipSync({ ...unzipSync(zip), [name]: strToU8('<x/>') });

  it('refuses a workbook part that claims to unpack to more than the limit, before inflating it', async () => {
    // The part's real bytes are tiny, so the refusal can only come from the size its directory entry claims.
    const bomb = claimUnpackedSize(workbook(), 'xl/workbook.xml', limit + 1);
    await expect(buildFilePreview('a.xlsx', bomb)).resolves.toMatchObject({ kind: 'none', reason: 'too-large' });
  });

  it('refuses parts that are each under the limit but add up to more', async () => {
    let deck: Uint8Array = withPart(withPart(samplePptx([{ title: 'One' }]), 'ppt/slides/extra1.xml'), 'ppt/slides/extra2.xml');
    for (const part of ['ppt/slides/extra1.xml', 'ppt/slides/extra2.xml']) deck = claimUnpackedSize(deck, part, Math.ceil(limit / 2) + 1);
    await expect(buildFilePreview('a.pptx', deck)).resolves.toMatchObject({ kind: 'none', reason: 'too-large' });
    expect(() => readPptx(deck)).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }));
  });

  it('does not count parts the preview never reads, such as embedded media', async () => {
    const book = claimUnpackedSize(withPart(workbook(), 'xl/media/image1.png'), 'xl/media/image1.png', limit * 2);
    await expect(buildFilePreview('a.xlsx', book)).resolves.toMatchObject({ kind: 'table', sheets: [{ name: 'S' }] });
  });

  it('refuses Word documents on the whole package, media included, before mammoth reads them', async () => {
    const doc = claimUnpackedSize(withPart(sampleDocx([{ paragraph: 'Hello' }]), 'word/media/image1.png'), 'word/media/image1.png', limit + 1);
    await expect(buildFilePreview('a.docx', doc)).resolves.toMatchObject({ kind: 'none', reason: 'too-large' });
    await expect(buildFilePreview('a.docx', sampleDocx([{ paragraph: 'Hello' }]))).resolves.toMatchObject({ kind: 'document' });
  });

  it('refuses Office files that are too large to read at all', async () => {
    await expect(buildFilePreview('a.xlsx', new Uint8Array(PREVIEW_LIMITS.officeBytes + 1))).resolves.toMatchObject({ kind: 'none', reason: 'too-large' });
  });
});

describe('PowerPoint presentations', () => {
  it('reads titles, bullets with levels and notes in presentation order', () => {
    const slides = readPptx(
      samplePptx([{ title: 'Q3 review', bullets: ['Revenue up', { text: 'EMEA +12%', level: 1 }], notes: 'Mention the hiring plan' }, { title: 'Next steps' }]),
    );
    expect(slides).toEqual([
      {
        number: 1,
        title: 'Q3 review',
        paragraphs: [
          { text: 'Revenue up', level: 0 },
          { text: 'EMEA +12%', level: 1 },
        ],
        notes: ['Mention the hiring plan'],
      },
      { number: 2, title: 'Next steps', paragraphs: [], notes: [] },
    ]);
  });
});

describe('Word documents', () => {
  const docx = sampleDocx([
    { heading: 'Deploy checklist' },
    { paragraph: 'Run the tests ', bold: 'before' },
    { bullets: ['Build', 'Ship'] },
    {
      table: [
        ['Step', 'Owner'],
        ['Build', 'CI'],
      ],
    },
  ]);

  it('converts headings, paragraphs, lists and tables to HTML', async () => {
    const html = await docxToHtml(docx);
    expect(html).toContain('<h1>Deploy checklist</h1>');
    expect(html).toContain('<strong>before</strong>');
    expect(html).toMatch(/<li>Build<\/li>/);
    expect(html).toContain('<table>');
    expect(html).toContain('<td><p>Owner</p></td>');
  });

  it('extracts the text, one paragraph per line', async () => {
    expect(await fileText('a.docx', docx)).toBe('Deploy checklist\nRun the tests before\nBuild\nShip\nStep\nOwner\nBuild\nCI');
  });

  it('sanitizes converter output: no scripts, handlers or remote images; data images stay', () => {
    const html = sanitizeDocumentHtml(
      '<p onclick="x()">Hi<script>alert(1)</script><img src="https://example.com/a.png"><img src="data:image/png;base64,AAAA" alt="p"><a href="javascript:alert(1)">l</a></p>',
    );
    expect(html).not.toMatch(/script|onclick|example\.com|javascript:/);
    expect(html).toContain('src="data:image/png;base64,AAAA"');
  });
});

describe('buildFilePreview', () => {
  it('highlights code with the given highlighter and numbers plain text by lines', async () => {
    const code = await buildFilePreview('a.ts', enc('const a = 1;\n'), { highlight: async (c, l) => `<pre class="shiki">${l}:${c}</pre>` });
    expect(code).toEqual({ kind: 'code', html: '<pre class="shiki">typescript:const a = 1;</pre>', language: 'typescript', lineCount: 1, truncated: false });
    const text = await buildFilePreview('notes.txt', enc('a <b>\nc'));
    expect(text).toMatchObject({ kind: 'code', language: null, lineCount: 2 });
    expect((text as Extract<FileContent, { kind: 'code' }>).html).toContain('<span class="line">a &lt;b&gt;</span>\n<span class="line">c</span>');
  });

  it('falls back to plain text when the grammar fails', async () => {
    const r = await buildFilePreview('a.py', enc('x = 1'), {
      highlight: () => Promise.reject(new Error('no grammar')),
    });
    expect(r).toMatchObject({ kind: 'code', language: null });
  });

  it('reads CSV and TSV tables', async () => {
    expect(await buildFilePreview('docs/costs.csv', enc('a;b\n1;2\n'))).toEqual({
      kind: 'table',
      sheets: [
        {
          name: 'costs.csv',
          rows: [
            ['a', 'b'],
            ['1', '2'],
          ],
          rowCount: 2,
          columnCount: 2,
          truncated: false,
          merges: [],
        },
      ],
    });
    expect(await buildFilePreview('t.tsv', enc('a,b\tc'))).toMatchObject({ kind: 'table', sheets: [{ rows: [['a,b', 'c']] }] });
  });

  it('shows no preview for binary files, with the reason', async () => {
    expect(await buildFilePreview('a.zip', new Uint8Array([0x50, 0x4b, 3, 4, 0]))).toEqual({
      kind: 'none',
      reason: 'binary',
      message: 'GitEdit has no preview for this kind of file.',
    });
    expect(await buildFilePreview('a.txt', new Uint8Array([0xff, 0xfe, 0x00, 0xd8]))).toMatchObject({ kind: 'none' });
  });

  it('rejects only when cancelled', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(buildFilePreview('a.csv', enc('a'), { signal: ac.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('gives text to compare for sheets, slides and text files, none for PDFs', async () => {
    expect(await fileText('b.xlsx', sampleXlsx([{ name: 'S', rows: [['a', 1]] }]))).toBe('Sheet: S\na\t1');
    expect(await fileText('d.pptx', samplePptx([{ title: 'T', bullets: ['x'], notes: 'n' }]))).toBe('Slide 1: T\n- x\nNotes: n');
    expect(await fileText('c.csv', enc('a,b'))).toBe('a,b');
    expect(await fileText('i.svg', enc('<svg/>'))).toBe('<svg/>');
    expect(await fileText('r.pdf', samplePdf([['Hello']]))).toBeNull();
  });
});

describe('compareTables (FR-ASSET-14)', () => {
  const sheet = (rows: string[][], name = 's.csv'): TableSheet => ({ name, rows, rowCount: rows.length, columnCount: 3, truncated: false, merges: [] });

  it('aligns rows and marks the cells that changed', () => {
    const a = sheet([
      ['id', 'name', 'cost'],
      ['1', 'Servers', '100'],
      ['2', 'Licences', '50'],
      ['3', 'Travel', '20'],
    ]);
    const b = sheet([
      ['id', 'name', 'cost'],
      ['1', 'Servers', '120'],
      ['3', 'Travel', '20'],
      ['4', 'Training', '30'],
    ]);
    const [s] = compareTables([a], [b]).sheets;
    expect(s!.status).toBe('changed');
    expect(s!.rows.map((r) => [r.op, r.old, r.new, r.cells])).toEqual([
      ['same', 0, 0, []],
      ['changed', 1, 1, [2]],
      ['removed', 2, null, []],
      ['same', 3, 2, []],
      ['added', null, 3, []],
    ]);
    expect(s!.counts).toEqual({ added: 1, removed: 1, changed: 1 });
  });

  it('pairs rows that still share a cell as changed, and keeps rows that share none as removed and added', () => {
    const [s] = compareTables([sheet([['Total', '225000', '199800']])], [sheet([['Total', '250000', '214950']])]).sheets;
    expect(s!.rows.map((r) => [r.op, r.cells])).toEqual([['changed', [1, 2]]]);
    const [t] = compareTables([sheet([['a', 'b', 'c']])], [sheet([['x', 'y', 'z']])]).sheets;
    expect(t!.rows.map((r) => r.op)).toEqual(['removed', 'added']);
  });

  it('matches sheets by name and lists added and removed sheets', () => {
    const r = compareTables([sheet([['a']], 'Old'), sheet([['b']], 'Kept')], [sheet([['b']], 'Kept'), sheet([['c']], 'New')]);
    expect(r.sheets.map((s) => [s.name, s.status, s.old, s.new])).toEqual([
      ['Kept', 'same', 1, 0],
      ['New', 'added', null, 1],
      ['Old', 'removed', 0, null],
    ]);
    expect(compareTables(null, [sheet([['a']])]).sheets[0]!.rows).toEqual([{ op: 'added', old: null, new: 0, cells: [] }]);
  });

  it('covers every row of both sides once, in order (property)', () => {
    const cell = fc.constantFrom('a', 'b', 'c', '');
    const rows = fc.array(fc.array(cell, { minLength: 1, maxLength: 3 }), { maxLength: 12 });
    fc.assert(
      fc.property(rows, rows, (x, y) => {
        const [s] = compareTables([sheet(x)], [sheet(y)]).sheets;
        expect(s!.rows.filter((r) => r.old !== null).map((r) => r.old)).toEqual(x.map((_, i) => i));
        expect(s!.rows.filter((r) => r.new !== null).map((r) => r.new)).toEqual(y.map((_, i) => i));
        // Trailing empty cells do not count: `a,b,` is the same row as `a,b`.
        const trim = (r: readonly string[]) => {
          const out = [...r];
          while (out.at(-1) === '') out.pop();
          return out;
        };
        for (const r of s!.rows.filter((row) => row.op === 'same')) expect(trim(x[r.old!]!)).toEqual(trim(y[r.new!]!));
      }),
    );
  });
});

describe('text that is not UTF-8 (FR-ASSET-12, FR-ASSET-14)', () => {
  /** Windows-1252 bytes of a string in the Latin-1 range, as Excel's "CSV (Comma delimited)" writes it on Windows. */
  const cp1252 = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));

  it('a CSV that Excel saved on Windows (ANSI code page) shows as a table, with a note', async () => {
    // Regression: the preview said "This file is not text that GitEdit can read." and the Text diff had nothing.
    const bytes = cp1252('Name;Stadt;Betrag\r\nMüller;Köln;12,50\r\nJosé;Málaga;3,00\r\n');
    expect(await buildFilePreview('docs/data/kunden.csv', bytes)).toMatchObject({
      kind: 'table',
      charset: 'windows-1252',
      sheets: [
        {
          rows: [
            ['Name', 'Stadt', 'Betrag'],
            ['Müller', 'Köln', '12,50'],
            ['José', 'Málaga', '3,00'],
          ],
        },
      ],
    });
    expect(await fileText('docs/data/kunden.csv', bytes)).toBe('Name;Stadt;Betrag\nMüller;Köln;12,50\nJosé;Málaga;3,00\n');
  });

  it('reads the Windows-1252 letters of 0x80 to 0x9F (euro sign, quotes, dashes) in text and code files', async () => {
    const bytes = new Uint8Array([0x80, 0x20, 0x93, 0x68, 0x69, 0x94, 0x20, 0x96, 0x20, 0x8a, 0x9f, 0x0a]);
    const text = await buildFilePreview('notes/price.txt', bytes);
    expect(text).toMatchObject({ kind: 'code', charset: 'windows-1252', lineCount: 1 });
    expect(text.kind === 'code' && text.html).toContain('€ “hi” – ŠŸ');
    expect(await buildFilePreview('build.ps1', cp1252('Write-Host "Größe"\n'))).toMatchObject({ kind: 'code', charset: 'windows-1252' });
  });

  it('UTF-8 files have no charset; binary files (NUL bytes), Markdown and unknown names that are not UTF-8 still have no preview', async () => {
    expect(await buildFilePreview('docs/costs.csv', enc('a;ö\n'))).not.toHaveProperty('charset');
    expect(await buildFilePreview('a.txt', new Uint8Array([0x61, 0xe4, 0x00, 0x62]))).toMatchObject({ kind: 'none', reason: 'binary' });
    expect(await buildFilePreview('docs/page.md', cp1252('# Größe\n'))).toMatchObject({ kind: 'none', reason: 'binary' });
    expect(await buildFilePreview('data/blob.qqq', cp1252('Größe\n'))).toMatchObject({ kind: 'none', reason: 'binary' });
    expect(await fileText('a.txt', new Uint8Array([0x61, 0xe4, 0x00, 0x62]))).toBeNull();
  });
});

describe('large text files', () => {
  it('shows the beginning of a large text file even when the limit splits a character', async () => {
    // Regression: a 4 MiB cut inside a multi-byte character made the whole file "not text that GitEdit can read".
    const line = 'Größe;Überschrift;日本語のテキスト\n';
    const big = new TextEncoder().encode(line.repeat(Math.ceil((4 * 1024 * 1024 + 100) / new TextEncoder().encode(line).length)));
    for (const extra of [0, 1, 2, 3, 5, 7]) {
      const bytes = new Uint8Array(big.length + extra);
      bytes.set(new TextEncoder().encode('x'.repeat(extra)));
      bytes.set(big, extra);
      const shown = await buildFilePreview('data/big.txt', bytes);
      expect([extra, shown.kind]).not.toEqual([extra, 'none']);
    }
  });

  it('cuts at a line break in the bytes, also for UTF-16', async () => {
    const { headEnd } = await import('../src/build');
    const utf8 = new TextEncoder().encode('ab\ncdé');
    expect(headEnd(utf8, 6)).toBe(3);
    expect(headEnd(new TextEncoder().encode('abcdé'), 5)).toBe(4);
    const le = new Uint8Array([0xff, 0xfe, 0x61, 0, 0x0a, 0, 0x05, 0x0a, 0x62, 0]);
    expect(headEnd(le, 10)).toBe(6);
    const be = new Uint8Array([0xfe, 0xff, 0, 0x61, 0, 0x0a, 0x0a, 0x05, 0, 0x62]);
    expect(headEnd(be, 10)).toBe(6);
  });
});
