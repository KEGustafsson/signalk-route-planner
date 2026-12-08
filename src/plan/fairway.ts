import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { Session } from "../oracle/contract";
import { Heap } from "../search/heap";
import type { PassRule } from "../search/passes";
import { strictMode } from "./modes";
import { checkLeg } from "./search";
import type { Along, LineBase } from "./line-base";
import { LineMemo, NONE, sortedAlong } from "./line-base";
import { nearest } from "./line-bridges";
import { keyOf, PointKeys } from "./line-grid";

/**
 * The fairway stage (plan §4.1 step 15): the way along the charted navigation lines. A swept
 * fairway a few tens of metres wide is narrower than the squares of any search the work budget
 * allows, though a leg along its line passes; so the lines are searched as a graph of their own,
 * their points its nodes, each line's legs its edges, the start and destination joined to the
 * nearest points on them. Dijkstra finds the shortest way; each of its legs is checked through
 * the session, and a leg that does not pass leaves the graph until a way passes or none is left.
 * The route it gives is a candidate like the search's: the proof decides (invariant 1).
 */

/**
 * The graph of a box's lines: its points, each once by its text to 1e-7 degrees (`keyOf`), and
 * the legs between them. Each link is an edge each way; every link between the same two points
 * shares one `pair`, which is what a leg check opens or closes.
 */
/** Nodes a graph may number: a pair's key is exact below this many. */
const MAX_NODES = 2 ** 26;

/** The key of the pair between nodes a and b, the same either way round. */
const pairKey = (a: number, b: number): number => {
  if (a >= MAX_NODES || b >= MAX_NODES) {
    throw new RangeError(`a line graph of more than ${MAX_NODES} nodes`);
  }
  return a < b ? a * MAX_NODES + b : b * MAX_NODES + a;
};

export class Graph {
  readonly points: LonLat[] = [];
  /** Each node's edges, by number, in the order linked. */
  readonly edges: number[][] = [];
  /** Each edge's far node, length and pair. */
  readonly to: number[] = [];
  readonly length: number[] = [];
  readonly pair: number[] = [];
  pairs = 0;
  /** The node of each of `keys`' point numbers, -1 before it is asked for. */
  private readonly nodes: Int32Array;
  /** The nodes of points `keys` does not number, by text. */
  private readonly others = new Map<string, number>();
  /** Each pair by its two nodes (`pairKey`). */
  private readonly pairBy = new Map<number, number>();

  constructor(private readonly keys: PointKeys = new PointKeys()) {
    this.nodes = new Int32Array(keys.size).fill(-1);
  }

  node(p: LonLat): number {
    const key = keyOf(p);
    const k = this.keys.ids.get(key);
    if (k !== undefined && k < this.nodes.length) {
      return this.keyed(k, p);
    }
    let id = this.others.get(key);
    if (id === undefined) {
      id = this.add(p);
      this.others.set(key, id);
    }
    return id;
  }

  /** The node of point number `k` of `keys`, made at `p` when first asked for. */
  keyed(k: number, p: LonLat): number {
    let id = this.nodes[k] as number;
    if (id < 0) {
      id = this.add(p);
      this.nodes[k] = id;
    }
    return id;
  }

  private add(p: LonLat): number {
    this.points.push(p);
    this.edges.push([]);
    return this.points.length - 1;
  }

  /**
   * The pair of the link between nodes a and b, -1 when there is none: looked up by the two
   * nodes, either way round, not by looking through their edges. A junction many legs start
   * at, or two linked to each other again and again, looked through their edges for each new
   * link (CodeRabbit on PR #49, 2026-12-08: 1 000 spokes from one point, 499 500 edges).
   */
  pairOf(a: number, b: number): number {
    return this.pairBy.get(pairKey(a, b)) ?? -1;
  }

  link(a: number, b: number): void {
    if (a === b) {
      return;
    }
    const length = haversine(this.points[a] as LonLat, this.points[b] as LonLat);
    const key = pairKey(a, b);
    let pair = this.pairBy.get(key);
    if (pair === undefined) {
      pair = this.pairs++;
      this.pairBy.set(key, pair);
    }
    for (const [from, to] of [
      [a, b],
      [b, a]
    ] as const) {
      (this.edges[from] as number[]).push(this.to.length);
      this.to.push(to);
      this.length.push(length);
      this.pair.push(pair);
    }
  }
}

/**
 * The graph of `base`'s legs, with `ends` joined to the nearest points on them within `reach`
 * metres: to the nearest legs', and with `perLine` also to each further line's (`nearest`).
 * Nodes are numbered and linked in the order 0.7.0 made them, leg by leg, so Dijkstra's ties
 * fall the same way.
 */
function graphOf(
  base: LineBase,
  ends: [LonLat, LonLat],
  reach: number,
  bridge = 0,
  how: LineGraph = { crossed: true, perLine: true }
): Graph {
  const along = base.along(how.crossed);
  const lines = how.perLine ? base.lineOf : undefined;
  const joins = [
    ...ends.map((e) => ({ e, near: nearest(base.grid, e, reach, lines) })),
    ...(bridge > 0 ? base.bridges(bridge, how.perLine) : [])
  ];
  // The points an end or a dead end joins each leg at, in the order joined.
  const joinedAt = new Map<number, LonLat[]>();
  for (const { near } of joins) {
    for (const j of near) {
      const held = joinedAt.get(j.i);
      if (held) {
        held.push(j.at);
      } else {
        joinedAt.set(j.i, [j.at]);
      }
    }
  }
  const g = new Graph(base.keys);
  base.legs.forEach(([a, b], i) => {
    // The leg's meeting points and joins in order along it, a meeting point first on a tie.
    const own = along[i] as Along;
    const more = joinedAt.has(i) ? sortedAlong(a, joinedAt.get(i) as LonLat[]) : NONE;
    let last = g.keyed(base.ends[2 * i] as number, a);
    let m = 0;
    for (let o = 0; o < own.p.length || m < more.p.length;) {
      const takeOwn =
        o < own.p.length && (m >= more.p.length || (own.d[o] as number) <= (more.d[m] as number));
      const next = takeOwn
        ? g.keyed(own.k[o] as number, own.p[o++] as LonLat)
        : g.node(more.p[m++] as LonLat);
      g.link(last, next);
      last = next;
    }
    g.link(last, g.keyed(base.ends[2 * i + 1] as number, b));
  });
  for (const { e, near } of joins) {
    const id = g.node(e);
    for (const j of near) {
      g.link(id, g.node(j.at));
    }
  }
  return g;
}

/**
 * The cheapest way from `from` to `to`, each edge's length times `factor` of its pair (Infinity
 * closes it), as nodes; none when cut off.
 */
export function shortest(
  g: Graph,
  from: number,
  to: number,
  factor: (pair: number) => number
): number[] | undefined {
  const n = g.points.length;
  const dist = new Float64Array(n).fill(Infinity);
  const back = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  dist[from] = 0;
  const open = new Heap<number>();
  open.push(from, 0);
  while (open.size > 0) {
    const u = open.pop();
    if (done[u] === 1) {
      continue;
    }
    done[u] = 1;
    if (u === to) {
      const path = [to];
      let at = to;
      while (at !== from) {
        at = back[at] as number;
        path.push(at);
      }
      return path.reverse();
    }
    const here = dist[u] as number;
    for (const e of g.edges[u] as number[]) {
      const v = g.to[e] as number;
      const d = here + (g.length[e] as number) * factor(g.pair[e] as number);
      if (Number.isFinite(d) && d < (dist[v] as number)) {
        dist[v] = d;
        back[v] = u;
        open.push(v, d);
      }
    }
  }
  return undefined;
}

/**
 * How a graph of the lines is made: `crossed`, lines meet also where they cross at no point of
 * either (an X), not only at shared points and Ts (`junctions`); `perLine`, an end is joined to
 * the nearest point of each line besides the nearest legs' (`nearest`).
 */
export interface LineGraph {
  crossed: boolean;
  perLine: boolean;
}

/**
 * The graphs a way along the lines is asked of, in turn, until one gives a way (plan §4.4,
 * decisions 2026-12-07 and 2026-12-08). The shortest way along the lines is not always the
 * shortest once drawn, so a way 0.7.0's graphs gave stays as it was: they come first, without
 * then with crossings. Only where they give none is an end joined to each line as well, which
 * finds a line the nearest legs of another hid. Joined to each line from the first, the
 * Parainen–Nauvo route was 161 m longer drawn.
 */
export const LINE_GRAPHS: readonly LineGraph[] = [
  { crossed: false, perLine: false },
  { crossed: true, perLine: false },
  { crossed: false, perLine: true },
  { crossed: true, perLine: true }
];

/**
 * The graph of the lines in a box round `a`–`b`, the ends joined within `reach`; none when no
 * line lies there. The box's lines are `memo`'s, made ready once (`LineBase`).
 */
export function lineGraph(
  session: Session,
  [a, b]: [LonLat, LonLat],
  draft: number | undefined,
  reach: number,
  bridge = 0,
  how: LineGraph = { crossed: true, perLine: true },
  memo: LineMemo = new LineMemo()
): Graph | undefined {
  const margin = Math.max(2000, haversine(a, b) / 2) / 111_320;
  const k = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
  const sw: LonLat = [Math.min(a[0], b[0]) - margin / k, Math.min(a[1], b[1]) - margin];
  const ne: LonLat = [Math.max(a[0], b[0]) + margin / k, Math.max(a[1], b[1]) + margin];
  const base = memo.of(session, sw, ne, draft);
  return base.legs.length === 0 ? undefined : graphOf(base, [a, b], reach, bridge, how);
}

/**
 * The way from `a` to `b` along the charted lines whose every leg passes `rule` in `session`, or
 * none: no lines near both ends, no way along them, or the work spent (`exhausted`).
 */
export function fairwayRoute(
  session: Session,
  [a, b]: [LonLat, LonLat],
  c: {
    rule: PassRule;
    draft?: number;
    reach: number;
    exhausted: () => boolean;
    /** false: lines meet only at shared points and Ts, not where they cross (`crossings`). */
    crossed?: boolean;
    /** false: an end is joined to the nearest legs alone, not also to each line (`LineGraph`). */
    perLine?: boolean;
    /** The plan's line bases (`LineMemo`); absent, this call's own. */
    lines?: LineMemo;
  }
): LonLat[] | undefined {
  const how = { crossed: c.crossed ?? true, perLine: c.perLine ?? true };
  const g = lineGraph(session, [a, b], c.draft, c.reach, 0, how, c.lines);
  if (!g) {
    return undefined;
  }
  return passingWay(
    g,
    [g.node(a), g.node(b)],
    (p, q) => strictMode(c.rule).joins(checkLeg(session, p, q)),
    c.exhausted
  );
}

/**
 * Dijkstra's way between `ends`, its legs checked (`passes`) once each; every leg of it that does
 * not pass is closed and the way found again, until a way passes or none is left. Each round
 * checks a leg not checked before, so the rounds end. Once the work is spent with a leg of the
 * way unchecked, or by its last check, there is none. Closing only the first failing leg a round,
 * 40 rounds at most, gave up beside a line that passed (planner-lines review, 2026-12-07).
 */
function passingWay(
  g: Graph,
  [from, to]: [number, number],
  passes: (p: LonLat, q: LonLat) => boolean,
  exhausted: () => boolean
): LonLat[] | undefined {
  /** Each pair's check: 0 not asked, 1 passes, 2 fails and is closed. */
  const checked = new Uint8Array(g.pairs);
  /** Whether leg p–q passes; undefined when the work is spent first. */
  const legPasses = (p: number, q: number): boolean | undefined => {
    const pair = g.pairOf(p, q);
    if (checked[pair] === 0) {
      if (exhausted()) {
        return undefined;
      }
      checked[pair] = passes(g.points[p] as LonLat, g.points[q] as LonLat) ? 1 : 2;
    }
    return checked[pair] === 1;
  };
  for (;;) {
    const path = shortest(g, from, to, (pair) => (checked[pair] === 2 ? Infinity : 1));
    if (!path) {
      return undefined;
    }
    let ok = true;
    for (let i = 1; i < path.length; i++) {
      const leg = legPasses(path[i - 1] as number, path[i] as number);
      if (leg === undefined) {
        return undefined;
      }
      ok &&= leg;
    }
    if (ok) {
      return exhausted() ? undefined : path.map((n) => g.points[n] as LonLat);
    }
  }
}
