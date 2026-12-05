/**
 * Token-level cleanup of a raw diff-match-patch diff, so word diffs read like a person would mark them up:
 *
 * 1. Glued equalities: an unchanged fragment inside a changed word (`deploy` in `deploy` → `**deploy-staging**`) and
 *    the leading sigil of a replaced word (`@payments` → `@billing-team`) join the change, so whole words are
 *    replaced. Punctuation next to a change (`queue.`, `}{t_{job}}`) stays unchanged. Scripts written without
 *    spaces (CJK, Thai, ...) are exempt: their words touch by design.
 * 2. Semantic cleanup (diff-match-patch's `cleanupSemantic` algorithm) with lengths counted in words, so a short
 *    phrase between two edits ("job in CI") survives when it is longer than the edits around it.
 * 3. Lossless boundary shifting (`cleanupSemanticLossless` on tokens): a change slides to the most natural boundary,
 *    e.g. after a sentence's full stop.
 */
export type Op = -1 | 0 | 1;

export interface D {
  op: Op;
  keys: string[];
}

const NO_SPACE_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WORDISH = /[\p{L}\p{N}]/u;
const SIGILS = new Set(['@', '#']);

const isWs = (k: string | undefined) => k === ' ';
/** Atoms (inline code, math, images) and words weigh 1; whitespace and punctuation 0. */
const weight = (k: string) => (k.charCodeAt(0) === 3 || WORDISH.test(k) ? 1 : 0);
const wlen = (keys: readonly string[]) => keys.reduce((n, k) => n + weight(k), 0);

export function mergeOps(ds: readonly D[], factor = true): D[] {
  const out: D[] = [];
  let del: string[] = [];
  let ins: string[] = [];
  const pushEq = (keys: string[]) => {
    if (!keys.length) return;
    const last = out[out.length - 1];
    if (last?.op === 0) last.keys.push(...keys);
    else out.push({ op: 0, keys: [...keys] });
  };
  const flush = () => {
    let suffix: string[] = [];
    if (factor && del.length && ins.length) {
      let p = 0;
      while (p < del.length && p < ins.length && del[p] === ins[p]) p++;
      if (p) {
        pushEq(del.slice(0, p));
        del = del.slice(p);
        ins = ins.slice(p);
      }
      let s = 0;
      while (s < del.length && s < ins.length && del[del.length - 1 - s] === ins[ins.length - 1 - s]) s++;
      if (s) {
        suffix = del.slice(del.length - s);
        del = del.slice(0, del.length - s);
        ins = ins.slice(0, ins.length - s);
      }
    }
    if (del.length) out.push({ op: -1, keys: del });
    if (ins.length) out.push({ op: 1, keys: ins });
    pushEq(suffix);
    del = [];
    ins = [];
  };
  for (const d of ds) {
    if (d.op === 0) {
      flush();
      pushEq(d.keys);
    } else if (d.op === -1) del.push(...d.keys);
    else ins.push(...d.keys);
  }
  flush();
  return out;
}

function glued(ds: D[]): D[] {
  const out: D[] = [];
  ds.forEach((d, k) => {
    if (d.op !== 0) {
      out.push(d);
      return;
    }
    const prev = ds[k - 1];
    const next = ds[k + 1];
    const keys = d.keys;
    const lastOf = (x: D) => x.keys[x.keys.length - 1]!;
    // A fragment inside one changed word: edits touch it on both sides and it holds no whitespace.
    if (
      prev &&
      next &&
      prev.op !== 0 &&
      next.op !== 0 &&
      !isWs(lastOf(prev)) &&
      !isWs(next.keys[0]) &&
      !keys.some(isWs) &&
      keys.some((x) => weight(x) === 1) &&
      !keys.some((x) => NO_SPACE_SCRIPT.test(x)) &&
      !NO_SPACE_SCRIPT.test(lastOf(prev)) &&
      !NO_SPACE_SCRIPT.test(next.keys[0]!)
    ) {
      out.push({ op: -1, keys: [...keys] }, { op: 1, keys: [...keys] });
      return;
    }
    // A leading sigil of a replaced word (`@payments` → `@billing-team`).
    const sig = keys[keys.length - 1]!;
    const startsWord = keys.length === 1 ? !prev || isWs(lastOf(prev)) : isWs(keys[keys.length - 2]);
    if (
      next &&
      next.op !== 0 &&
      !isWs(next.keys[0]) &&
      SIGILS.has(sig) &&
      startsWord &&
      ds.slice(k + 1, k + 3).some((x) => x.op === -1) &&
      ds.slice(k + 1, k + 3).some((x) => x.op === 1)
    ) {
      if (keys.length > 1) out.push({ op: 0, keys: keys.slice(0, -1) });
      out.push({ op: -1, keys: [sig] }, { op: 1, keys: [sig] });
      return;
    }
    out.push(d);
  });
  return mergeOps(out, false);
}

function semantic(input: D[]): D[] {
  const ds = input.map((d) => ({ op: d.op, keys: [...d.keys] }));
  let changes = false;
  const equalities: number[] = [];
  let lastEquality: string[] | null = null;
  let pointer = 0;
  let ins1 = 0;
  let del1 = 0;
  let ins2 = 0;
  let del2 = 0;
  while (pointer < ds.length) {
    const d = ds[pointer]!;
    if (d.op === 0) {
      equalities.push(pointer);
      ins1 = ins2;
      del1 = del2;
      ins2 = 0;
      del2 = 0;
      lastEquality = d.keys;
    } else {
      if (d.op === 1) ins2 += wlen(d.keys);
      else del2 += wlen(d.keys);
      if (lastEquality && wlen(lastEquality) <= Math.max(ins1, del1) && wlen(lastEquality) <= Math.max(ins2, del2)) {
        const at = equalities[equalities.length - 1]!;
        ds.splice(at, 0, { op: -1, keys: [...lastEquality] });
        ds[at + 1]!.op = 1;
        equalities.pop();
        equalities.pop();
        pointer = equalities.length ? equalities[equalities.length - 1]! : -1;
        ins1 = del1 = ins2 = del2 = 0;
        lastEquality = null;
        changes = true;
      }
    }
    pointer++;
  }
  return changes ? mergeOps(ds, false) : ds;
}

function score(one: readonly string[], two: readonly string[]): number {
  if (!one.length || !two.length) return 6;
  const c1 = one[one.length - 1]!;
  const c2 = two[0]!;
  const non1 = weight(c1) === 0;
  const non2 = weight(c2) === 0;
  const ws1 = isWs(c1);
  const ws2 = isWs(c2);
  if (non1 && !ws1 && ws2) return 3;
  if (ws1 || ws2) return 2;
  if (non1 || non2) return 1;
  return 0;
}

function lossless(input: D[]): D[] {
  const ds = input.map((d) => ({ op: d.op, keys: [...d.keys] }));
  let changed = false;
  for (let p = 1; p < ds.length - 1; p++) {
    const prev = ds[p - 1]!;
    const next = ds[p + 1]!;
    if (prev.op !== 0 || next.op !== 0) continue;
    let eq1 = prev.keys;
    let edit = ds[p]!.keys;
    let eq2 = next.keys;
    let off = 0;
    while (off < eq1.length && off < edit.length && eq1[eq1.length - 1 - off] === edit[edit.length - 1 - off]) off++;
    if (off) {
      const common = edit.slice(edit.length - off);
      eq1 = eq1.slice(0, eq1.length - off);
      edit = [...common, ...edit.slice(0, edit.length - off)];
      eq2 = [...common, ...eq2];
    }
    let best = { eq1, edit, eq2, s: score(eq1, edit) + score(edit, eq2) };
    while (edit.length && eq2.length && edit[0] === eq2[0]) {
      eq1 = [...eq1, edit[0]!];
      edit = [...edit.slice(1), eq2[0]!];
      eq2 = eq2.slice(1);
      const s = score(eq1, edit) + score(edit, eq2);
      if (s >= best.s) best = { eq1, edit, eq2, s };
    }
    if (best.eq1.length !== prev.keys.length) {
      prev.keys = best.eq1;
      ds[p]!.keys = best.edit;
      next.keys = best.eq2;
      changed = true;
    }
  }
  return changed
    ? mergeOps(
        ds.filter((d) => d.keys.length > 0),
        false,
      )
    : ds;
}

/** The whole pipeline on a raw diff. */
export function cleanupTokens(raw: D[]): D[] {
  return mergeOps(lossless(semantic(glued(mergeOps(raw)))), false);
}
