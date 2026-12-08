import { BUNDLED_LANG, dictionaryFor } from '@gitedit/spell/catalogue';
import type { Attribution } from './types';

/**
 * The credits Help / About shows (`AppInfoService.attributions`), the same for the real and the mock services: the
 * GitHub Copilot icon, the Lucide icons, the bundled diagram editor and the AI's draw.io knowledge, the bundled git, the built-in
 * English (US) dictionary, the grammar checker and the file viewers. The marks' notices are also in apps/desktop/build/ATTRIBUTION.txt.
 */
export function appAttributions(): Attribution[] {
  return [
    // The `brand-copilot` glyph (packages/ui/src/icons.tsx; D-42): Primer Octicons' `copilot-24` in simple-icons' version
    // (`githubcopilot`), under Octicons' MIT licence, which asks for the notice.
    {
      subject: 'GitHub Copilot icon',
      text: 'The GitHub Copilot icon is the copilot icon of Primer Octicons, in the version simple-icons publishes, copyright GitHub Inc., licensed MIT.',
      license: 'MIT',
      url: 'https://github.com/primer/octicons/blob/main/LICENSE',
    },
    // About 20 UI icons (packages/ui/src/icons.tsx) are copied from or based on Lucide (ISC; its Feather-derived
    // icons MIT), whose licence asks for the notice in copies. The full texts are in ATTRIBUTION.txt.
    {
      subject: 'Lucide icons',
      text: 'Some interface icons are copied from or based on Lucide, copyright Lucide Icons and Contributors (ISC), and Feather, copyright Cole Bemis (MIT).',
      license: 'ISC AND MIT',
      url: 'https://github.com/lucide-icons/lucide/blob/main/LICENSE',
    },
    {
      subject: 'Diagram editor',
      text: 'draw.io (jgraph/drawio 32.6.1) by JGraph Ltd, bundled unmodified apart from pruning. Includes libavoid for edge routing (Adaptagrams, LGPL-2.1; you may build the app with your own version: THIRD-PARTY-NOTICES.txt says where its source code is and how), templates (CC BY 4.0, © JGraph Ltd) and shape libraries under their own terms (stencils/LICENSE, img/LICENSE in resources/licenses/drawio).',
      license: 'Apache-2.0',
      url: 'https://github.com/jgraph/drawio/blob/v32.6.1/LICENSE',
    },
    // The AI's diagram knowledge and repairs (D-43): drawio-mcp's references and parts of its code, modified.
    {
      subject: 'Diagram knowledge for AI',
      text: "The AI's draw.io references, XML rules and diagram repairs come from draw.io's MCP servers (jgraph/drawio-mcp) by JGraph Ltd, modified for GitEdit.md. The licence text ships with the bundled diagram editor.",
      license: 'Apache-2.0',
      url: 'https://github.com/jgraph/drawio-mcp/blob/main/LICENSE',
    },
    // The git that ships with the desktop app (Q-02, F6; apps/desktop/bundled-git.json): GPL-2.0, whose notices say
    // where its source code is. A test in apps/desktop keeps the version in step with the pin.
    {
      subject: 'Git',
      text: 'Git 2.56.1 ships with the app (dugite-native by GitHub, unmodified; on Windows Git for Windows with Git LFS and Git Credential Manager) and is used when no git 2.39 or newer is installed. THIRD-PARTY-NOTICES.txt says where its source code is.',
      license: 'GPL-2.0',
      url: 'https://github.com/git/git/blob/v2.56.1/COPYING',
    },
    ...spellingAttributions(),
    // The grammar checker of Checks (FR-CHECK-22, D-56): harper.js with its WebAssembly binary, Apache-2.0.
    {
      subject: 'Grammar checker',
      text: 'Grammar and style are checked with Harper 3.2.0 (harper.js) by Automattic Inc., bundled unmodified. It runs on this computer; nothing is sent anywhere.',
      license: 'Apache-2.0',
      url: 'https://github.com/Automattic/harper/blob/master/LICENSE',
    },
    ...viewerAttributions(),
  ];
}

/**
 * The libraries that show files that are not pages (FR-ASSET-12..14, D-40), bundled unmodified; their licence texts
 * and notices ship with the desktop app (dist/licenses). pptx-renderer bundles the MPL-2.0 mtx-decompressor, whose
 * source must be named, and preset shapes derived from ECMA-376, whose copyright notice must be kept.
 */
function viewerAttributions(): Attribution[] {
  return [
    {
      subject: 'File viewers',
      text: 'PDF, Word and PowerPoint files are shown with pdf.js by Mozilla, docx-preview 0.4.1 and pptx-renderer 1.4.0, which includes Apache ECharts (copyright The Apache Software Foundation), zrender, JSZip and preset shapes derived from ECMA-376 (© Ecma International). mammoth and fflate read Office files. All bundled unmodified; their licence texts ship with the app.',
      license: 'Apache-2.0',
      url: 'https://www.apache.org/licenses/LICENSE-2.0',
    },
    {
      subject: 'Embedded font decoder',
      text: 'pptx-renderer includes mtx-decompressor 1.4.2 by ChristopherVR, unmodified, to read fonts embedded in presentations. Its source code: https://github.com/ChristopherVR/mtx-decompressor/tree/v1.4.2.',
      license: 'MPL-2.0',
      url: 'https://mozilla.org/MPL/2.0/',
    },
  ];
}

/**
 * The built-in English (US) dictionary (FR-CHECK-13, D-33): wooorm/dictionaries' `dictionary-en`, pinned in the
 * catalogue. Dictionaries downloaded later carry their own licences (shown when a language is added).
 */
function spellingAttributions(): Attribution[] {
  const en = dictionaryFor(BUNDLED_LANG);
  if (!en) return [];
  return [
    {
      subject: 'Spelling dictionary',
      text: `${en.name} dictionary (${en.package} ${en.version} from wooorm/dictionaries, based on SCOWL and Hunspell en_US), bundled unmodified. Dictionaries for other languages are downloaded on request and carry their own licences, shown when you add a language.`,
      license: 'MIT AND BSD',
      url: en.licenseUrl,
    },
  ];
}
