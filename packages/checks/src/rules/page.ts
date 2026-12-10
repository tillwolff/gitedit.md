import type { RelPath } from '@gitedit/platform';
import { buildSourceMap, type ParsedDocument, type SourceMap } from '@gitedit/markdown';
import { LineIndex } from '@gitedit/text';
import { effectiveSeverity, type ChecksConfig } from '../config';
import type { CheckContext } from '../context';
import { extractProse, type ProseBlock } from '../prose';
import type { Fix, ProblemAction, ProblemData, RelatedLocation, RuleId, Severity } from '../types';

/** What a rule reports; the runner adds category, severity, quote, line, id and filters ignores. */
export interface Finding {
  readonly rule: RuleId;
  readonly from: number;
  readonly to: number;
  readonly message: string;
  readonly fixes?: readonly Fix[];
  readonly actions?: readonly ProblemAction[];
  readonly data?: ProblemData;
  readonly related?: readonly RelatedLocation[];
  /** One step lower than the rule's effective severity (timeouts, generic alt text, missing required fields). */
  readonly demote?: boolean;
}

/** Everything a rule needs about one page; derived data is computed lazily and shared between rules. */
export class PageContext {
  readonly lines: LineIndex;
  readonly config: ChecksConfig;
  #map: SourceMap | undefined;
  #prose: ProseBlock[] | undefined;
  #allProse: ProseBlock[] | undefined;
  readonly #severities = new Map<RuleId, Severity | 'off'>();

  constructor(
    readonly page: RelPath,
    readonly doc: ParsedDocument,
    readonly ctx: CheckContext,
    readonly frontMatter: Readonly<Record<string, unknown>> | null,
    /** The page's `conflict-marker-size` when git's is known (`PageInput.markerSize`), else `undefined` (seven). */
    readonly markerSize?: number,
  ) {
    this.lines = new LineIndex(doc.text);
    this.config = ctx.config;
  }

  get text(): string {
    return this.doc.text;
  }

  get sourceMap(): SourceMap {
    this.#map ??= buildSourceMap(this.doc);
    return this.#map;
  }

  /** Prose without `gitedit-ignore spelling` regions (spelling, repeated words, terminology). */
  get prose(): readonly ProseBlock[] {
    this.#prose ??= extractProse(this.doc, { frontMatterKeys: this.config.spelling.frontMatterKeys });
    return this.#prose;
  }

  /** All prose (leftover rules; ignore regions are filtered per rule by the runner). */
  get allProse(): readonly ProseBlock[] {
    this.#allProse ??= extractProse(this.doc, { frontMatterKeys: this.config.spelling.frontMatterKeys, ignoreRegions: false });
    return this.#allProse;
  }

  severity(rule: RuleId): Severity | 'off' {
    let s = this.#severities.get(rule);
    if (s === undefined) {
      // Rules left out of `CheckContext.rules` (the checks while typing, F31) count as off.
      s = this.ctx.rules && !this.ctx.rules.has(rule) ? 'off' : effectiveSeverity(this.config, rule, this.page, this.frontMatter ?? undefined);
      this.#severities.set(rule, s);
    }
    return s;
  }

  enabled(rule: RuleId): boolean {
    return this.severity(rule) !== 'off';
  }
}
