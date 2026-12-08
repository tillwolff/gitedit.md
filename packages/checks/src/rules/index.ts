import { throwIfAborted } from '@gitedit/platform';
import { checkAccessibility } from './accessibility';
import { checkLeftovers } from './leftovers';
import { checkGrammar } from './grammar';
import { checkLinks } from './links';
import type { Finding, PageContext } from './page';
import { checkSafety } from './safety';
import { checkGlossary, checkRepeatedWords, checkSpelling } from './spelling';
import { checkStructure } from './structure';

/**
 * The rule catalogue and the rule modules, one per category (CONTRACTS 3.2). `RULES` is the single list of rule
 * ids; every module checks `pc.enabled(rule)` before doing work, so rules that are off cost nothing.
 */
export { RULES } from './catalogue';
export type { Finding } from './page';
export { PageContext } from './page';

/** Runs every rule module on one page. Cancellation is checked between modules. */
export function runRules(pc: PageContext, signal?: AbortSignal): Finding[] {
  const out: Finding[] = [];
  const step = (f: () => Finding[]) => {
    throwIfAborted(signal);
    for (const x of f()) out.push(x);
  };
  step(() => checkSafety(pc));
  step(() => checkLinks(pc));
  step(() => checkStructure(pc));
  step(() => checkAccessibility(pc));
  step(() => checkLeftovers(pc));
  const glossary = checkGlossary(pc);
  out.push(...glossary);
  step(() => checkRepeatedWords(pc));
  step(() => checkSpelling(pc, glossary));
  step(() => checkGrammar(pc));
  return out;
}
