/**
 * ICONV / OCONV conversion tables (Hunspell RepList): at each position the longest matching pattern is replaced.
 * A leading `_` in a pattern anchors it at the word start, a trailing `_` at the word end; other `_` mean a space.
 */
export class ConvTable {
  /** pattern -> replacements by type: 0 anywhere, 1 at the start, 2 at the end, 3 whole word. */
  private readonly table = new Map<string, [string, string, string, string]>();
  private maxLen = 0;

  get size(): number {
    return this.table.size;
  }

  add(rawPattern: string, rawReplacement: string): void {
    if (rawPattern === '' || rawReplacement === '') return;
    let pattern = rawPattern;
    let type = 0;
    if (pattern.startsWith('_')) {
      pattern = pattern.slice(1);
      type = 1;
    }
    if (pattern.endsWith('_')) {
      pattern = pattern.slice(0, -1);
      type += 2;
    }
    pattern = pattern.replaceAll('_', ' ');
    if (pattern === '') return;
    let outs = this.table.get(pattern);
    if (!outs) {
      outs = ['', '', '', ''];
      this.table.set(pattern, outs);
      this.maxLen = Math.max(this.maxLen, pattern.length);
    }
    outs[type] = rawReplacement.replaceAll('_', ' ');
  }

  /** `true` when some pattern maps `text` (used to decide whether the typographic apostrophe is handled already). */
  maps(text: string): boolean {
    return this.convert(text) !== text;
  }

  convert(word: string): string {
    if (this.table.size === 0) return word;
    let out = '';
    let changed = false;
    for (let i = 0; i < word.length; i++) {
      let found: string | undefined;
      let outs: [string, string, string, string] | undefined;
      for (let len = Math.min(this.maxLen, word.length - i); len > 0; len--) {
        const key = word.slice(i, i + len);
        const o = this.table.get(key);
        if (o) {
          found = key;
          outs = o;
          break;
        }
      }
      if (found !== undefined && outs !== undefined) {
        const atStart = i === 0;
        let type = atStart ? 1 : 0;
        if (i + found.length === word.length) type = atStart ? 3 : 2;
        while (type && outs[type] === '') type = type === 2 && !atStart ? 0 : type - 1;
        const rep = outs[type]!;
        if (rep !== '') {
          out += rep;
          i += found.length - 1;
          changed = true;
          continue;
        }
      }
      out += word[i];
    }
    return changed ? out : word;
  }
}
