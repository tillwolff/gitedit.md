/**
 * Lane layout of the git graph (FR-GIT-16; Git graph board): one pass over the commits, children before parents
 * (`git log --date-order`), the way the board draws it:
 *
 * - The default branch's first-parent chain owns lane 0; every other commit takes the leftmost lane that waits for it,
 *   else the leftmost free lane (never lane 0 while the default branch is on screen).
 * - A first-parent line runs down its child's lane and curves into the parent's lane at the parent's row (a branch
 *   start).
 * - A merge leaves the merge commit sideways, curves down into the lane that waits for the merged parent (a new lane
 *   when none does), and runs down that lane.
 * - Lanes free up when the commit they wait for is placed; a parent that is not loaded yet keeps its lane open to the
 *   bottom edge.
 *
 * Pure (no DOM): {@link edgePath} turns an edge into an SVG path with the board's geometry.
 */

export interface LayoutCommit {
  readonly sha: string;
  /** First parent first. */
  readonly parents: readonly string[];
}

export interface GraphEdge {
  /** Row of the child. */
  readonly from: number;
  /** Row of the parent; `rows` (one past the last row) when the parent is not loaded. */
  readonly to: number;
  readonly fromLane: number;
  /** The lane the line runs down (and its colour). */
  readonly lane: number;
  readonly toLane: number;
  /** A merge commit's second (or later) parent. */
  readonly merge: boolean;
}

export interface GraphLayout {
  /** Lane of each row. */
  readonly lanes: readonly number[];
  readonly edges: readonly GraphEdge[];
  /** Number of lanes in use at the widest row. */
  readonly width: number;
}

/** The first-parent chain from `tip` among the loaded commits (the default branch's lane). */
export function firstParentChain(commits: readonly LayoutCommit[], tip: string | null): ReadonlySet<string> {
  const chain = new Set<string>();
  if (!tip) return chain;
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  for (let c = bySha.get(tip); c && !chain.has(c.sha); c = c.parents[0] !== undefined ? bySha.get(c.parents[0]) : undefined) chain.add(c.sha);
  return chain;
}

export function layoutGraph(commits: readonly LayoutCommit[], o: { readonly mainline?: ReadonlySet<string> } = {}): GraphLayout {
  const mainline = o.mainline ?? new Set<string>();
  const reserved = commits.some((c) => mainline.has(c.sha));
  const row = new Map<string, number>();
  commits.forEach((c, i) => {
    if (!row.has(c.sha)) row.set(c.sha, i);
  });
  /** What each lane waits for (a parent sha), `null` = free. */
  const slots: (string | null)[] = [];
  const lanes: number[] = [];
  const open: { from: number; fromLane: number; lane: number; parent: string; merge: boolean }[] = [];
  let width = 0;
  const firstFree = () => {
    for (let l = reserved ? 1 : 0; l < slots.length; l++) if (slots[l] === null) return l;
    return Math.max(slots.length, reserved ? 1 : 0);
  };
  const take = (l: number, sha: string | null) => {
    while (slots.length <= l) slots.push(null);
    slots[l] = sha;
  };

  commits.forEach((c, i) => {
    const waiting: number[] = [];
    slots.forEach((s, l) => {
      if (s === c.sha) waiting.push(l);
    });
    const lane = mainline.has(c.sha) ? 0 : (waiting[0] ?? firstFree());
    for (const l of waiting) slots[l] = null;
    take(lane, null);
    lanes.push(lane);
    const [first, ...others] = c.parents;
    if (first !== undefined) {
      take(lane, first);
      open.push({ from: i, fromLane: lane, lane, parent: first, merge: false });
    }
    for (const p of others) {
      const existing = slots.indexOf(p);
      const l = existing >= 0 ? existing : firstFree();
      take(l, p);
      open.push({ from: i, fromLane: lane, lane: l, parent: p, merge: true });
    }
    while (slots.length > 0 && slots[slots.length - 1] === null) slots.pop();
    width = Math.max(width, slots.length, lane + 1);
  });

  const edges = open.map((e): GraphEdge => {
    const r = row.get(e.parent);
    const to = r !== undefined && r > e.from ? r : commits.length;
    return { from: e.from, to, fromLane: e.fromLane, lane: e.lane, toLane: to < commits.length ? lanes[to]! : e.lane, merge: e.merge };
  });
  return { lanes, edges, width };
}

/** Board geometry: 40 px rows, lane 0 at x 18, lanes 22 px apart, 10 px corner radius. */
export const GRAPH_GEOMETRY = { row: 40, x0: 18, lane: 22, radius: 10 } as const;

export const laneX = (lane: number): number => GRAPH_GEOMETRY.x0 + lane * GRAPH_GEOMETRY.lane;
export const rowY = (row: number): number => row * GRAPH_GEOMETRY.row + GRAPH_GEOMETRY.row / 2;

/** Width of the graph column for `lanes` lanes (at least the board's 130 px). */
export function graphColumnWidth(lanes: number): number {
  return Math.max(130, 2 * GRAPH_GEOMETRY.x0 + Math.max(0, lanes - 1) * GRAPH_GEOMETRY.lane);
}

/**
 * The SVG path of an edge: sideways out of a merge commit with a rounded corner, down its lane, and a rounded corner
 * into the parent's lane. An edge to a parent that is not loaded runs to the bottom edge.
 */
export function edgePath(e: GraphEdge, rows: number): string {
  const R = GRAPH_GEOMETRY.radius;
  const x0 = laneX(e.fromLane);
  const y0 = rowY(e.from);
  const xl = laneX(e.lane);
  const parts = [`M${x0} ${y0}`];
  let y = y0;
  if (xl !== x0) {
    const right = xl > x0;
    parts.push(`H${right ? xl - R : xl + R}`, `A${R} ${R} 0 0 ${right ? 1 : 0} ${xl} ${y0 + R}`);
    y = y0 + R;
  }
  if (e.to >= rows) {
    parts.push(`V${rows * GRAPH_GEOMETRY.row}`);
    return parts.join(' ');
  }
  const yt = rowY(e.to);
  const xt = laneX(e.toLane);
  if (xt === xl) {
    parts.push(`V${yt}`);
    return parts.join(' ');
  }
  const left = xt < xl;
  if (yt - R > y) parts.push(`V${yt - R}`);
  parts.push(`A${R} ${R} 0 0 ${left ? 1 : 0} ${left ? xl - R : xl + R} ${yt}`, `H${xt}`);
  return parts.join(' ');
}
