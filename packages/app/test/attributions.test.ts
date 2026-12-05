import { describe, expect, it } from 'vitest';
import { PROVIDER_MARKS } from '../src/ai/providers';
import { appAttributions } from '../src/services/attributions';

// The full MIT notice is in apps/desktop/build/ATTRIBUTION.txt, checked by apps/desktop/test/attribution.test.ts.
describe('Help / About: the GitHub Copilot icon (D-42)', () => {
  it('credits Primer Octicons under MIT, in the version simple-icons publishes', () => {
    // The icon is GitHub Copilot's mark in the model picker and in Settings > AI.
    expect(PROVIDER_MARKS.copilot).toBe('brand-copilot');
    const credit = appAttributions().find((a) => a.subject === 'GitHub Copilot icon');
    expect(credit).toMatchObject({ license: 'MIT', url: 'https://github.com/primer/octicons/blob/main/LICENSE' });
    expect(credit!.text).toContain('Primer Octicons');
    expect(credit!.text).toContain('simple-icons');
    expect(credit!.text).toContain('GitHub Inc.');
  });
});

describe("Help / About: the AI's draw.io knowledge (D-43)", () => {
  it('credits jgraph/drawio-mcp under Apache-2.0, whose references and code the diagram tools use', () => {
    const credit = appAttributions().find((a) => a.subject === 'Diagram knowledge for AI');
    expect(credit).toMatchObject({ license: 'Apache-2.0', url: 'https://github.com/jgraph/drawio-mcp/blob/main/LICENSE' });
    expect(credit!.text).toContain('jgraph/drawio-mcp');
    expect(credit!.text).toContain('modified');
  });
});

describe('Help / About: the Lucide icons', () => {
  it('credits Lucide (ISC) and Feather (MIT), whose icons some UI icons are copied from or based on', () => {
    const credit = appAttributions().find((a) => a.subject === 'Lucide icons');
    expect(credit).toMatchObject({ license: 'ISC AND MIT', url: 'https://github.com/lucide-icons/lucide/blob/main/LICENSE' });
    expect(credit!.text).toContain('Lucide Icons and Contributors');
    expect(credit!.text).toContain('Cole Bemis');
  });
});
