/**
 * Front matter diff as a property table (FR-DIFF-10): one row per top-level key (field, old, new). Keys keep the new
 * side's order with deleted keys at their old position. Values display like the page's property list: scalars as
 * text, flat lists comma-separated, other structures as compact YAML-ish JSON. Invalid YAML falls back to
 * `key: value` lines of the raw text.
 */
import type { FrontMatter } from '@gitedit/markdown';
import type { PropertyRow } from '../types';
import { Interner } from './hash';
import { alignSteps, xdiff } from './xdiff';

function display(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (Array.isArray(v) && v.every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x))) return v.map((x) => display(x)).join(', ');
  return JSON.stringify(v);
}

function entries(fm: FrontMatter | null): [string, string, string][] {
  if (!fm) return [];
  if (fm.data) return Object.entries(fm.data).map(([k, v]) => [k, display(v), JSON.stringify(v) ?? '']);
  // Invalid or non-mapping YAML: top-level `key: value` lines.
  const out: [string, string, string][] = [];
  for (const line of fm.raw.split('\n')) {
    const m = /^([^\s:#][^:]*):[ \t]?(.*)$/.exec(line);
    if (m) out.push([m[1]!.trim(), m[2]!.trim(), m[2]!.trim()]);
  }
  return out;
}

export function diffFrontMatter(a: FrontMatter | null, b: FrontMatter | null): PropertyRow[] | null {
  if (!a && !b) return null;
  const ea = entries(a);
  const eb = entries(b);
  const interner = new Interner();
  const ka = Int32Array.from(ea, ([k]) => interner.id(k));
  const kb = Int32Array.from(eb, ([k]) => interner.id(k));
  const newByKey = new Map(eb.map((e) => [e[0], e]));
  const oldByKey = new Map(ea.map((e) => [e[0], e]));
  const rows: PropertyRow[] = [];
  const emitted = new Set<string>();
  const both = (k: string) => {
    const o = oldByKey.get(k)!;
    const n = newByKey.get(k)!;
    rows.push(o[2] === n[2] ? { key: k, op: 'equal', old: o[1], new: n[1] } : { key: k, op: 'modified', old: o[1], new: n[1] });
    emitted.add(k);
  };
  for (const st of alignSteps(xdiff(ka, kb), ka.length, kb.length)) {
    if (st.op === 'equal') {
      both(ea[st.a]![0]);
      continue;
    }
    // Reordered keys appear in both runs: show them once, at the new position.
    for (let i = st.a; i < st.a + st.chg1; i++) {
      const k = ea[i]![0];
      if (!newByKey.has(k)) {
        rows.push({ key: k, op: 'delete', old: ea[i]![1] });
        emitted.add(k);
      }
    }
    for (let j = st.b; j < st.b + st.chg2; j++) {
      const k = eb[j]![0];
      if (emitted.has(k)) continue;
      if (oldByKey.has(k)) both(k);
      else {
        rows.push({ key: k, op: 'insert', new: eb[j]![1] });
        emitted.add(k);
      }
    }
  }
  return rows;
}
