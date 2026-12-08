import type { LonLat } from "../../src/foundation/geo";
import { haversine } from "../../src/foundation/geo";
import { Heap } from "../../src/search/heap";
import { crossingOf, nearestOn } from "../../src/plan/line-bridges";

/**
 * The line graph's construction and traversal as signalk-route-planner made them before the
 * 2026-12-07 rewrite (`fairway.ts`, `line-bridges.ts` at PR #48): endpoint joins and bridges
 * over every leg, junctions by a grid as then, text keys, a set of the pairs met, nodes and edges
 * in the order they were made, and Dijkstra's ties broken as they were. The property tests hold
 * the present code to it: the same joins, cuts, nodes, edges and ways.
 *
 * It is a reference for that construction and order, not a frozen copy of 0.7.0: it imports the
 * production primitives `nearestOn`, `crossingOf` and `Heap`, so a change to one of those
 * changes both sides alike and passes here; such a change is held by its own tests.
 */

interface Legs {
  legs: [LonLat, LonLat][];
  lineOf: number[];
}

/** Legs a point is joined to at its nearest points, and lines it is joined to, at most this many. */
const JOINS = 4;

/** Longitude `x` shifted by whole turns to lie within half a turn of `x0`. */
const unwrapped = (x: number, x0: number): number => x - 360 * Math.round((x - x0) / 360);

/**
 * The joins of `found`, nearest first: the JOINS nearest legs' nearest points, as in 0.7.0, then
 * the nearest point of each line not joined yet (`lineOf`, each leg's line; absent, every leg a
 * line of its own, so none), until JOINS lines are joined, no point of these twice. Four joins
 * to the nearest legs fell on one line with close points and hid a line beyond it that a way
 * passed along (planner-lines review, 2026-12-07). A graph asks for these only where 0.7.0's
 * gave no way (`LINE_GRAPHS`).
 */
function perLine<T extends { i: number; at: LonLat; d: number }>(
  found: T[],
  lineOf?: readonly number[]
): T[] {
  const sorted = [...found].sort((x, y) => x.d - y.d);
  const out = sorted.slice(0, JOINS);
  const lineAt = (j: T): number => lineOf?.[j.i] ?? -1 - j.i;
  const pointAt = (j: T): string => `${j.at[0].toFixed(7)},${j.at[1].toFixed(7)}`;
  const lines = new Set(out.map(lineAt));
  const points = new Set(out.map(pointAt));
  for (const j of sorted.slice(JOINS)) {
    if (lines.size >= JOINS) {
      break;
    }
    if (!lines.has(lineAt(j)) && !points.has(pointAt(j))) {
      lines.add(lineAt(j));
      points.add(pointAt(j));
      out.push(j);
    }
  }
  return out;
}

/** The joins of `e` within `reach` to the legs `which` allows (`perLine`). */
export function nearest(
  legs: [LonLat, LonLat][],
  e: LonLat,
  reach: number,
  lineOf?: readonly number[],
  which: (i: number) => boolean = () => true
): { i: number; at: LonLat }[] {
  const found = legs
    .map(([a, b], i) => ({ i, at: nearestOn(e, a, b) }))
    .filter((j) => which(j.i))
    .map((j) => ({ ...j, d: haversine(e, j.at) }))
    .filter((j) => j.d <= reach);
  return perLine(found, lineOf).map(({ i, at }) => ({ i, at }));
}

/** How much farther along the lines than straight a bridged point must be: a shortcut, no detour. */
const BRIDGE_DETOUR = 2;

type Adjacent = Map<string, [string, number][]>;

/** Each endpoint's neighbours along the legs, with the leg's length, by endpoint key. */
function adjacency(legs: [LonLat, LonLat][], keys: readonly [string, string][]): Adjacent {
  const next: Adjacent = new Map();
  const add = (p: string, q: string, d: number): void => {
    const list = next.get(p);
    if (list) {
      list.push([q, d]);
    } else {
      next.set(p, [[q, d]]);
    }
  };
  legs.forEach(([a, b], i) => {
    const [ka, kb] = keys[i] as [string, string];
    const d = haversine(a, b);
    add(ka, kb, d);
    add(kb, ka, d);
  });
  return next;
}

/** Distance along the legs from the endpoint `from` to every endpoint within `limit` metres, by endpoint key. */
function alongLegs(next: Adjacent, from: string, limit: number): Map<string, number> {
  const dist = new Map<string, number>([[from, 0]]);
  const open = new Heap<string>();
  open.push(from, 0);
  while (open.size > 0) {
    const k = open.pop();
    const here = dist.get(k) as number;
    for (const [to, d] of next.get(k) ?? []) {
      const there = here + d;
      if (there <= limit && there < (dist.get(to) ?? Infinity)) {
        dist.set(to, there);
        open.push(to, there);
      }
    }
  }
  return dist;
}

/**
 * The dead ends of the lines, each with the nearest points within `bridge` that the lines reach
 * only BRIDGE_DETOUR times farther round, if at all: lines drawn from fairway areas end where the
 * areas leave a gap, and a way on across the gap is a leg like any other, checked as they are.
 */
export function bridges(
  legs: [LonLat, LonLat][],
  bridge: number,
  lineOf?: readonly number[]
): { e: LonLat; near: { i: number; at: LonLat }[] }[] {
  // Each leg's two endpoint keys, made once: every step below reads them.
  const key = (p: LonLat): string => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
  const keys = legs.map(([a, b]): [string, string] => [key(a), key(b)]);
  const seen = new Map<string, number>();
  for (const pair of keys) {
    for (const k of pair) {
      seen.set(k, (seen.get(k) ?? 0) + 1);
    }
  }
  const dead: { e: LonLat; k: string }[] = [];
  legs.forEach((leg, i) => {
    const pair = keys[i] as [string, string];
    leg.forEach((e, end) => {
      const k = pair[end] as string;
      if (seen.get(k) === 1) {
        dead.push({ e, k });
      }
    });
  });
  const next = adjacency(legs, keys);
  // A leg whose bounds lie farther than `bridge` from a dead end is not looked at: degrees of
  // latitude are at least 110 km, so the margin is never short.
  const dLat = bridge / 110_000;
  // A leg's longitudes as it lies, b's within half a turn of a's: across the antimeridian its
  // bounds run past 180.
  const bounds = legs.map(([a, b]) => {
    const b0 = unwrapped(b[0], a[0]);
    return [Math.min(a[0], b0), Math.min(a[1], b[1]), Math.max(a[0], b0), Math.max(a[1], b[1])];
  });
  return dead.map(({ e, k }) => {
    const dLon = dLat / Math.max(Math.cos((Math.abs(e[1]) + dLat) * (Math.PI / 180)), 1e-6);
    const within = (i: number): boolean => {
      const [x0, y0, x1, y1] = bounds[i] as [number, number, number, number];
      // The dead end's longitude taken nearest the leg's middle, so a leg across the
      // antimeridian, or on its far side, is looked at as it lies.
      const x = unwrapped(e[0], (x0 + x1) / 2);
      return x >= x0 - dLon && x <= x1 + dLon && e[1] >= y0 - dLat && e[1] <= y1 + dLat;
    };
    const round = alongLegs(next, k, 2 * BRIDGE_DETOUR * bridge);
    const viaLines = (i: number, at: LonLat): number => {
      const [a, b] = legs[i] as [LonLat, LonLat];
      const [ka, kb] = keys[i] as [string, string];
      return Math.min(
        (round.get(ka) ?? Infinity) + haversine(a, at),
        (round.get(kb) ?? Infinity) + haversine(b, at)
      );
    };
    const found: { i: number; at: LonLat; d: number }[] = [];
    legs.forEach(([a, b], i) => {
      if (!within(i)) {
        return;
      }
      const at = nearestOn(e, a, b);
      const d = haversine(e, at);
      if (d > 0 && d <= bridge && viaLines(i, at) > BRIDGE_DETOUR * d) {
        found.push({ i, at, d });
      }
    });
    return { e, near: perLine(found, lineOf) };
  });
}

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
export function junctions(legs: [LonLat, LonLat][], crossed = true): Map<number, LonLat[]> {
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
export function graphOf(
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

export interface LineGraph {
  crossed: boolean;
  perLine: boolean;
}
