import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { Session } from "../oracle/contract";
import { Heap } from "../search/heap";
import type { PassRule } from "../search/passes";
import { strictMode } from "./modes";
import { checkLeg } from "./search";
import { laidOutFor } from "./laid-out";
import { bridges, crossingOf, nearest, nearestOn } from "./line-bridges";

/**
 * The fairway stage (plan §4.1 step 15): the way along the charted navigation lines. A swept
 * fairway a few tens of metres wide is narrower than the squares of any search the work budget
 * allows, though a leg along its line passes; so the lines are searched as a graph of their own,
 * their points its nodes, each line's legs its edges, the start and destination joined to the
 * nearest points on them. Dijkstra finds the shortest way; each of its legs is checked through
 * the session, and a leg that does not pass leaves the graph until a way passes or none is left.
 * The route it gives is a candidate like the search's: the proof decides (invariant 1).
 */

/** Lines a fairway stage follows: a fairway's navigation line, a leading line, a recommended track. */
const FOLLOWED = new Set(["NAVLINE", "NAVLNE", "RECTRC"]);

export interface Edge {
  to: number;
  length: number;
  key: string;
}

export class Graph {
  readonly points: LonLat[] = [];
  readonly edges: Edge[][] = [];
  private readonly ids = new Map<string, number>();
  /** The node of each point already asked for, by the point itself: a line's legs share theirs. */
  private readonly known = new Map<LonLat, number>();

  node(p: LonLat): number {
    let id = this.known.get(p);
    if (id !== undefined) {
      return id;
    }
    const key = `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
    id = this.ids.get(key);
    if (id === undefined) {
      id = this.points.length;
      this.ids.set(key, id);
      this.points.push(p);
      this.edges.push([]);
    }
    this.known.set(p, id);
    return id;
  }

  link(a: number, b: number): void {
    if (a === b) {
      return;
    }
    const length = haversine(this.points[a] as LonLat, this.points[b] as LonLat);
    const key = a < b ? `${a}-${b}` : `${b}-${a}`;
    (this.edges[a] as Edge[]).push({ to: b, length, key });
    (this.edges[b] as Edge[]).push({ to: a, length, key });
  }
}

/** A box's lines as legs. */
interface Legs {
  legs: [LonLat, LonLat][];
  /** Each leg's line, by its index among the lines listed. */
  lineOf: number[];
}

/** The lines' legs: consecutive points of each line the session lists in the box. */
function legsIn(session: Session, sw: LonLat, ne: LonLat, draft: number | undefined): Legs {
  let objects;
  try {
    objects = session.objects?.(sw, ne) ?? [];
  } catch (err) {
    // A region too large to list has no fairway stage: it only ever adds a candidate.
    if (err instanceof RangeError) {
      return { legs: [], lineOf: [] };
    }
    throw err;
  }
  const legs: [LonLat, LonLat][] = [];
  const lineOf: number[] = [];
  objects.forEach((o, line) => {
    if (!FOLLOWED.has(o.class) || o.geometry.type !== "LineString" || !laidOutFor(o, draft)) {
      return;
    }
    const c = o.geometry.coordinates as LonLat[];
    for (let i = 1; i < c.length; i++) {
      legs.push([c[i - 1] as LonLat, c[i] as LonLat]);
      lineOf.push(line);
    }
  });
  return { legs, lineOf };
}

/** A line's point within this of another line's leg meets it there, metres. */
const SNAP = 5;

/** Side of the grid squares the legs are looked up by (`junctions`), degrees. */
const GRID_DEG = 0.01;
/** A leg whose box meets more grid squares than this is held against every point instead. */
const GRID_SQUARES_AT_MOST = 64;

/** No legs: a grid square none lies in. */
const NO_LEGS: readonly number[] = [];

/**
 * Where the lines meet: a line's point within SNAP of another line's leg, and two legs crossing
 * (`crossings`), by leg. Lines meet at shared points, but a branch often ends on another line's
 * leg between its points (a T), and one leading line often crosses the next at no point of
 * either (an X); without those points on the legs the graph falls apart into the lines that
 * happen to share one.
 */
function junctions(legs: [LonLat, LonLat][], crossed = true): Map<number, LonLat[]> {
  const cuts = new Map<number, LonLat[]>();
  const cut = (j: number, p: LonLat): void => {
    const held = cuts.get(j);
    if (held) {
      held.push(p);
    } else {
      cuts.set(j, [p]);
    }
  };
  const pad = SNAP / 111_320;
  const boxes = legs.map(([a, b]) => {
    const k = pad / Math.max(Math.cos((a[1] * Math.PI) / 180), 1e-6);
    return [
      Math.min(a[0], b[0]) - k,
      Math.min(a[1], b[1]) - pad,
      Math.max(a[0], b[0]) + k,
      Math.max(a[1], b[1]) + pad
    ];
  });
  // The legs by the grid squares their boxes meet: a point is held against the legs of its
  // own square alone, not every leg of the region, and against the few legs too long to grid.
  const grid = new Map<number, number[]>();
  const long: number[] = [];
  const square = (v: number): number => Math.floor(v / GRID_DEG);
  // A square's column and row as one number: a row is within ±9 000 of the equator's.
  const at = (x: number, y: number): number => x * 32_768 + y;
  boxes.forEach((box, j) => {
    const [w, s, e, n] = box as [number, number, number, number];
    if ((square(e) - square(w) + 1) * (square(n) - square(s) + 1) > GRID_SQUARES_AT_MOST) {
      long.push(j);
      return;
    }
    for (let x = square(w); x <= square(e); x++) {
      for (let y = square(s); y <= square(n); y++) {
        const held = grid.get(at(x, y));
        if (held) {
          held.push(j);
        } else {
          grid.set(at(x, y), [j]);
        }
      }
    }
  });
  /** Point `p` of leg `i` held against leg `j`: a cut of `j` where it lies on it. */
  const hold = (p: LonLat, i: number, j: number): void => {
    const leg = legs[j] as [LonLat, LonLat];
    const a = leg[0];
    const b = leg[1];
    const box = boxes[j] as number[];
    if (
      j === i ||
      (p[0] === a[0] && p[1] === a[1]) ||
      (p[0] === b[0] && p[1] === b[1]) ||
      p[0] < (box[0] as number) ||
      p[0] > (box[2] as number) ||
      p[1] < (box[1] as number) ||
      p[1] > (box[3] as number)
    ) {
      return;
    }
    if (haversine(p, nearestOn(p, a, b)) <= SNAP) {
      cut(j, p);
    }
  };
  legs.forEach((leg, i) => {
    for (const p of leg) {
      // The legs of the point's own square, then the legs held apart for spanning many.
      for (const j of grid.get(at(square(p[0]), square(p[1]))) ?? NO_LEGS) {
        hold(p, i, j);
      }
      for (const j of long) {
        hold(p, i, j);
      }
    }
  });
  if (crossed) {
    crossings(legs, boxes, { grid, long, square, at }, cut);
  }
  return cuts;
}

/** The legs by grid square (`junctions`): each square's legs, and the legs too long to grid. */
interface LegGrid {
  grid: Map<number, number[]>;
  long: number[];
  square: (v: number) => number;
  at: (x: number, y: number) => number;
}

/**
 * Where two lines cross at no point of either (an X): both legs cut at the crossing, so a way
 * may turn there from one line onto the other, as a boat turns from one leading line onto the
 * next where they cross. A crossing within SNAP of a leg's end is a T, which `junctions` joins.
 * Each pair of legs whose boxes meet is looked at once: a leg against the legs of the grid
 * squares its box meets, and against the long ones; a long leg against every leg.
 */
function crossings(
  legs: [LonLat, LonLat][],
  boxes: number[][],
  g: LegGrid,
  cut: (j: number, p: LonLat) => void
): void {
  const seen = new Set<number>();
  const n = legs.length;
  const meet = (i: number, j: number): void => {
    if (i === j) {
      return;
    }
    const lo = Math.min(i, j);
    const hi = Math.max(i, j);
    const key = lo * n + hi;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    const p = boxes[lo] as number[];
    const q = boxes[hi] as number[];
    if (
      (p[2] as number) < (q[0] as number) ||
      (q[2] as number) < (p[0] as number) ||
      (p[3] as number) < (q[1] as number) ||
      (q[3] as number) < (p[1] as number)
    ) {
      return;
    }
    const [a, b] = legs[lo] as [LonLat, LonLat];
    const [c, d] = legs[hi] as [LonLat, LonLat];
    const x = crossingOf(a, b, c, d);
    if (x && [a, b, c, d].every((e) => haversine(e, x) > SNAP)) {
      cut(lo, x);
      cut(hi, x);
    }
  };
  const isLong = new Set(g.long);
  boxes.forEach((box, i) => {
    if (isLong.has(i)) {
      for (let j = 0; j < n; j++) {
        meet(i, j);
      }
      return;
    }
    const [w, s, e, north] = box as [number, number, number, number];
    for (let x = g.square(w); x <= g.square(e); x++) {
      for (let y = g.square(s); y <= g.square(north); y++) {
        for (const j of g.grid.get(g.at(x, y)) ?? NO_LEGS) {
          meet(i, j);
        }
      }
    }
  });
}

/**
 * The graph of `legs`, with `ends` joined to the nearest points on them within `reach` metres:
 * to the nearest legs', and with `perLine` also to each further line's (`nearest`).
 */
function graphOf(
  { legs, lineOf }: Legs,
  ends: [LonLat, LonLat],
  reach: number,
  bridge = 0,
  how: LineGraph = { crossed: true, perLine: true }
): Graph {
  const g = new Graph();
  const lines = how.perLine ? lineOf : undefined;
  const joins = [
    ...ends.map((e) => ({ e, near: nearest(legs, e, reach, lines) })),
    ...(bridge > 0 ? bridges(legs, bridge, lines) : [])
  ];
  // Each leg with the points an end joins it at, and the lines meeting it, in order along it.
  const cuts = junctions(legs, how.crossed);
  for (const { near } of joins) {
    for (const j of near) {
      cuts.set(j.i, [...(cuts.get(j.i) ?? []), j.at]);
    }
  }
  legs.forEach(([a, b], i) => {
    const along = (cuts.get(i) ?? []).sort((p, q) => haversine(a, p) - haversine(a, q));
    const chain = [a, ...along, b].map((p) => g.node(p));
    for (let k = 1; k < chain.length; k++) {
      g.link(chain[k - 1] as number, chain[k] as number);
    }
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
 * The cheapest way from `from` to `to`, each edge's length times `factor` of its key (Infinity
 * closes it), as nodes; none when cut off.
 */
export function shortest(
  g: Graph,
  from: number,
  to: number,
  factor: (key: string) => number
): number[] | undefined {
  const dist = new Map<number, number>([[from, 0]]);
  const back = new Map<number, number>();
  const open = new Heap<number>();
  open.push(from, 0);
  const done = new Set<number>();
  while (open.size > 0) {
    const n = open.pop();
    if (done.has(n)) {
      continue;
    }
    done.add(n);
    if (n === to) {
      const path = [to];
      let at = to;
      while (at !== from) {
        at = back.get(at) as number;
        path.push(at);
      }
      return path.reverse();
    }
    for (const e of g.edges[n] as Edge[]) {
      const d = (dist.get(n) as number) + e.length * factor(e.key);
      if (Number.isFinite(d) && d < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, d);
        back.set(e.to, n);
        open.push(e.to, d);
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
 * line lies there.
 */
export function lineGraph(
  session: Session,
  [a, b]: [LonLat, LonLat],
  draft: number | undefined,
  reach: number,
  bridge = 0,
  how: LineGraph = { crossed: true, perLine: true }
): Graph | undefined {
  const margin = Math.max(2000, haversine(a, b) / 2) / 111_320;
  const k = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
  const sw: LonLat = [Math.min(a[0], b[0]) - margin / k, Math.min(a[1], b[1]) - margin];
  const ne: LonLat = [Math.max(a[0], b[0]) + margin / k, Math.max(a[1], b[1]) + margin];
  const listed = legsIn(session, sw, ne, draft);
  return listed.legs.length === 0 ? undefined : graphOf(listed, [a, b], reach, bridge, how);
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
  }
): LonLat[] | undefined {
  const how = { crossed: c.crossed ?? true, perLine: c.perLine ?? true };
  const g = lineGraph(session, [a, b], c.draft, c.reach, 0, how);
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
  const checked = new Map<string, boolean>();
  const closed = new Set<string>();
  /** Whether leg p–q passes, closed when it does not; undefined when the work is spent first. */
  const legPasses = (p: number, q: number): boolean | undefined => {
    const key = p < q ? `${p}-${q}` : `${q}-${p}`;
    let ok = checked.get(key);
    if (ok === undefined) {
      if (exhausted()) {
        return undefined;
      }
      ok = passes(g.points[p] as LonLat, g.points[q] as LonLat);
      checked.set(key, ok);
    }
    if (!ok) {
      closed.add(key);
    }
    return ok;
  };
  for (;;) {
    const path = shortest(g, from, to, (k) => (closed.has(k) ? Infinity : 1));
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
