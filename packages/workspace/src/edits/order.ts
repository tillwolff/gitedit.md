import { GitEditError } from '@gitedit/platform';
import { isMap, isScalar, stringify } from 'yaml';
import { configFileTooLarge, configTooLargeToChange } from '../config';
import { pairWithKey, parseConfigYaml } from '../config/yaml';

/**
 * Order files and small config writes (FR-TREE-04/05, Q-15).
 *
 * `.order` uses the Azure DevOps Wiki format: one entry per line, names without `.md`, unlisted entries appended
 * alphabetically by the tree. Rewrites keep leading `#` comment lines. Config writes splice one scalar so every other
 * byte of `.gitedit/config.yml` stays (IMPLEMENTATION 3.8 "YAML write-back").
 */

/** Order-file entry of a child (`deploy.md` → `deploy`, folders as named). */
export function orderEntryName(name: string): string {
  return name.replace(/\.(md|markdown)$/i, '');
}

/** Text of an order file listing `names`, keeping the header comments of `previous`. */
export function orderFileText(names: readonly string[], previous: string | null): string {
  const header: string[] = [];
  if (previous !== null) {
    for (const line of previous.split('\n')) {
      if (line.trim().startsWith('#')) header.push(line);
      else if (line.trim() !== '') break;
    }
  }
  return [...header, ...names].join('\n') + '\n';
}

/** Order entries after removing `name` and inserting `insert` before `before` (`null`: at the end). */
export function reorderEntries(
  entries: readonly string[],
  o: { remove?: string; insert?: string; before?: string | null; replace?: { from: string; to: string } },
): string[] {
  let out = entries.filter((e) => e !== o.remove);
  if (o.replace) out = out.map((e) => (e === o.replace!.from ? o.replace!.to : e));
  if (o.insert !== undefined) {
    out = out.filter((e) => e !== o.insert);
    const at = o.before ? out.indexOf(orderEntryName(o.before)) : -1;
    if (at >= 0) out.splice(at, 0, o.insert);
    else out.push(o.insert);
  }
  return out;
}

const lineEndAt = (text: string, offset: number): number => {
  const i = text.indexOf('\n', offset);
  return i < 0 ? text.length : i;
};

/**
 * Sets a nested scalar (`['pages', 'order']`) in YAML config text with a minimal splice; creates the text when
 * `null`. Throws `CONFIG_INVALID` when the existing text is not a YAML mapping or is too large to be used.
 */
export function setConfigScalarInText(text: string | null, path: readonly [string, string], value: string | number | boolean): string {
  const scalar = stringify(value).trimEnd();
  const [section, key] = path;
  if (text === null || text.trim() === '') return `${text ?? ''}version: 1\n\n${section}:\n  ${key}: ${scalar}\n`;
  if (configFileTooLarge(text)) throw configTooLargeToChange();
  const doc = parseConfigYaml(text, { keepSourceTokens: true });
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) {
    throw new GitEditError('CONFIG_INVALID', '.gitedit/config.yml is not valid YAML; fix it before changing this setting.', {
      details: { path: '.gitedit/config.yml' },
    });
  }
  const map = doc.contents;
  const sectionPair = map ? pairWithKey(map, section) : undefined;
  const nl = text.endsWith('\n') ? '' : '\n';
  if (!sectionPair) return `${text}${nl}\n${section}:\n  ${key}: ${scalar}\n`;
  const sec = sectionPair.value;
  if (isMap(sec) && !sec.flow) {
    const pair = pairWithKey(sec, key);
    if (pair && isScalar(pair.value) && pair.value.range) {
      const [from, to] = pair.value.range;
      return text.slice(0, from) + scalar + text.slice(to);
    }
    const first = sec.items[0];
    const firstKey = first && isScalar(first.key) && first.key.range ? first.key.range[0] : null;
    const indent = firstKey !== null ? ' '.repeat(firstKey - (text.lastIndexOf('\n', firstKey - 1) + 1)) : '  ';
    const last = sec.items[sec.items.length - 1];
    const lastNode = (last?.value ?? last?.key) as { range?: [number, number, number] } | null | undefined;
    const lastEnd = lastNode?.range ? lastNode.range[1] : sec.range ? sec.range[1] : text.length;
    const at = lineEndAt(text, Math.max(0, lastEnd - 1));
    const insert = `\n${indent}${key}: ${scalar}`;
    return text.slice(0, at) + insert + text.slice(at);
  }
  if (sectionPair.key && isScalar(sectionPair.key) && sectionPair.key.range && (sec === null || (isScalar(sec) && sec.value === null))) {
    const at = lineEndAt(text, sectionPair.key.range[1]);
    return `${text.slice(0, at)}\n  ${key}: ${scalar}${text.slice(at)}`;
  }
  throw new GitEditError('CONFIG_INVALID', `"${section}" in .gitedit/config.yml is not a block mapping; change "${section}.${key}" by hand.`, {
    details: { path: '.gitedit/config.yml', key: `${section}.${key}` },
  });
}
