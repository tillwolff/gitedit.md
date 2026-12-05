import { sampleDocx, samplePdf, samplePng, samplePptx, sampleXlsx } from '@gitedit/preview/testing';
import type { MockPage } from './pages';

/**
 * Sample files of every previewed kind (not on the boards; D-40, dev:web `?files=1`): the Q3 review page links to a PDF,
 * a Word document, an Excel workbook, PowerPoint slides, a CSV table, an SVG chart, a JSON file and a ZIP archive in
 * its `.assets` folder. Most changed since the last commit (`head` → `worktree`), so Changes and Compare show both
 * versions; the workbook also changed on `main` (`theirs`), for a whole-file merge choice with `?merge-assets=1`.
 */

export const SAMPLE_PAGE_PATH = 'docs/reports/q3-review.md';
const ASSETS = 'docs/reports/q3-review.assets';

export interface MockFileVersions {
  readonly path: string;
  /** At HEAD (and in the index); `null`: new since the last commit. */
  readonly head: Uint8Array | null;
  /** In the working tree; `null`: deleted. */
  readonly worktree: Uint8Array | null;
  /** On `main` (MERGE_HEAD) when it differs from HEAD. */
  readonly theirs?: Uint8Array;
  readonly ownerPage: string;
}

const text = (s: string) => new TextEncoder().encode(s);

const chart = (bars: readonly number[], label: string) =>
  text(
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="240" viewBox="0 0 480 240"><rect width="480" height="240" fill="#FAFAFA"/>` +
      bars
        .map(
          (h, i) =>
            `<rect x="${40 + i * 100}" y="${200 - h}" width="60" height="${h}" fill="#0A0A0A"/><text x="${70 + i * 100}" y="222" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#6B6B6B">Q${i + 1}</text>`,
        )
        .join('') +
      `<text x="24" y="28" font-family="sans-serif" font-size="14" fill="#0A0A0A">${label}</text></svg>`,
  );

const BUDGET_HEAD = [
  {
    name: 'Budget',
    rows: [
      ['Team', 'Q3 budget', 'Q3 spent', 'Owner'],
      ['Platform', 120000, 98500, 'Jonas Brandt'],
      ['Docs', 40000, 41200, 'Maria Keller'],
      ['Support', 65000, 60100, 'Lea Novak'],
      ['Total', 225000, 199800, null],
    ],
  },
  {
    name: 'Notes',
    rows: [
      ['Reviewed', new Date('2026-09-01T00:00:00Z')],
      ['Status', 'Draft'],
    ],
  },
];
const BUDGET_NOW = [
  {
    name: 'Budget',
    rows: [
      ['Team', 'Q3 budget', 'Q3 spent', 'Owner'],
      ['Platform', 120000, 101250, 'Jonas Brandt'],
      ['Docs', 45000, 41200, 'Maria Keller'],
      ['Design', 20000, 12400, 'Sam Ortiz'],
      ['Support', 65000, 60100, 'Lea Novak'],
      ['Total', 250000, 214950, null],
    ],
  },
  {
    name: 'Notes',
    rows: [
      ['Reviewed', new Date('2026-09-26T00:00:00Z')],
      ['Status', 'Approved'],
    ],
  },
];
const BUDGET_MAIN = [
  {
    name: 'Budget',
    rows: [
      ['Team', 'Q3 budget', 'Q3 spent', 'Owner'],
      ['Platform', 130000, 98500, 'Jonas Brandt'],
      ['Docs', 40000, 41200, 'Maria Keller'],
    ],
  },
];

/** An empty ZIP archive (only the end-of-central-directory record). */
const EMPTY_ZIP = new Uint8Array([0x50, 0x4b, 0x05, 0x06, ...Array.from({ length: 18 }, () => 0)]);

export function mockSampleFiles(): MockFileVersions[] {
  const f = (name: string, head: Uint8Array | null, worktree: Uint8Array | null, theirs?: Uint8Array): MockFileVersions => ({
    path: `${ASSETS}/${name}`,
    head,
    worktree,
    ...(theirs ? { theirs } : {}),
    ownerPage: SAMPLE_PAGE_PATH,
  });
  return [
    f(
      'q3-report.pdf',
      samplePdf([
        ['Q3 report (draft)', 'Revenue grew 8% over Q2.', 'Hiring is on plan.'],
        ['Appendix', 'Numbers by team.'],
      ]),
      samplePdf([
        ['Q3 report', 'Revenue grew 11% over Q2.', 'Hiring is on plan.', 'Signed off by the board on 26 September.'],
        ['Appendix', 'Numbers by team and region.'],
      ]),
    ),
    f(
      'summary.docx',
      sampleDocx([
        { heading: 'Q3 summary' },
        { paragraph: 'Revenue grew 8% over the second quarter.' },
        { heading: 'Highlights', level: 2 },
        { bullets: ['New deploy pipeline', 'Docs moved to GitEdit.md'] },
      ]),
      sampleDocx([
        { heading: 'Q3 summary' },
        { paragraph: 'Revenue grew 11% over the second quarter, ', bold: 'ahead of plan.' },
        { heading: 'Highlights', level: 2 },
        { bullets: ['New deploy pipeline', 'Docs moved to GitEdit.md', 'Support answers within a day'] },
        {
          table: [
            ['Team', 'Owner'],
            ['Platform', 'Jonas Brandt'],
            ['Docs', 'Maria Keller'],
          ],
        },
        { picture: samplePng(240, 80, [64, 64, 64]), alt: 'Revenue by quarter' },
      ]),
    ),
    f('budget.xlsx', sampleXlsx(BUDGET_HEAD), sampleXlsx(BUDGET_NOW), sampleXlsx(BUDGET_MAIN)),
    f(
      'kickoff.pptx',
      null,
      samplePptx([
        {
          title: 'Q4 kickoff',
          bullets: ['Where we are', { text: 'Revenue +11%', level: 1 }, { text: 'Two new hires', level: 1 }],
          notes: 'Thank the support team.',
          picture: samplePng(160, 120, [96, 96, 96]),
        },
        { title: 'Goals for Q4', bullets: ['Ship the web app', 'Halve the time to review a change'] },
      ]),
    ),
    f(
      'costs.csv',
      text('team,month,cost\nPlatform,July,31000\nPlatform,August,33500\nDocs,July,12000\nDocs,August,14100\n'),
      text('team,month,cost\nPlatform,July,31000\nPlatform,August,34250\nPlatform,September,36000\nDocs,July,12000\nDocs,August,14100\n'),
    ),
    f('revenue.svg', chart([90, 120, 140, 0], 'Revenue (draft)'), chart([90, 120, 165, 0], 'Revenue')),
    f(
      'export.json',
      text('{\n  "format": "pdf",\n  "pageSize": "A4",\n  "includeAppendix": true\n}\n'),
      text('{\n  "format": "pdf",\n  "pageSize": "A4",\n  "includeAppendix": true\n}\n'),
    ),
    f('raw-data.zip', EMPTY_ZIP, EMPTY_ZIP),
  ];
}

export const SAMPLE_PAGE: MockPage = {
  path: SAMPLE_PAGE_PATH,
  text: `---
title: Q3 review
description: The signed report, the numbers and the slides of the quarterly review.
---
# Q3 review

The quarterly review in one place. Every file opens as a read-only page of its own, and Changes and Compare show
both versions side by side.

- [Signed report](q3-review.assets/q3-report.pdf)
- [Summary](q3-review.assets/summary.docx)
- [Budget](q3-review.assets/budget.xlsx)
- [Kickoff slides](q3-review.assets/kickoff.pptx)
- [Costs per team](q3-review.assets/costs.csv)
- [Export settings](q3-review.assets/export.json)
- [Raw data](q3-review.assets/raw-data.zip)

![Revenue by quarter](q3-review.assets/revenue.svg)
`,
  lastCommit: { sha: 'e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0', subject: 'docs: add the Q3 review', authorName: 'Maria Keller', date: '2026-09-20T09:30:00Z' },
};

/** With `?merge-assets=1`: the workbook changed on both branches, a whole-file choice in Merge. */
export const SAMPLE_MERGE_FILE_CONFLICTS = [{ path: `${ASSETS}/budget.xlsx`, displayPath: 'reports/q3-review.assets/budget.xlsx', title: 'budget.xlsx' }];
