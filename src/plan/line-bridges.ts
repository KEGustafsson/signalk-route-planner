import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import { Heap } from "../search/heap";
import { LegGrid, PointKeys } from "./line-grid";

/** Where a line graph's ends and its lines' dead ends join other lines (`fairway.ts`). */

/** Legs a point is joined to at its nearest points, and lines it is joined to, at most this many. */
const JOINS = 4;

/** Longitude `x` shifted by whole turns to lie within half a turn of `x0`. */
const unwrapped = (x: number, x0: number): number => x - 360 * Math.round((x - x0) / 360);

/** Longitude `x` brought into -180–180. */
const wrapped = (x: number): number => unwrapped(x, 0);

/**
 * The point of segment a–b nearest p, in a local plane at p (short distances). Longitudes are
 * taken within half a turn of p's, so a segment across the antimeridian is measured as it lies.
 */
export function nearestOn(p: LonLat, a: LonLat, b: LonLat): LonLat {
  const k = Math.cos((p[1] * Math.PI) / 180);
  const a0 = unwrapped(a[0], p[0]);
  const b0 = unwrapped(b[0], a0);
  const ax = (a0 - p[0]) * k;
  const ay = a[1] - p[1];
  const dx = (b0 - a0) * k;
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2));
  return [wrapped(a0 + (b0 - a0) * t), a[1] + (b[1] - a[1]) * t];
}

/**
 * Legs whose angle has a sine below this, as their degrees lie, run parallel. Closer to parallel,
 * where they meet is lost in rounding: legs along one another within a few ulps were found to
 * cross at points hundreds of metres apart, and up to half a metre off a leg, by which leg came
 * first (2026-12-08). At this angle two legs 25 km long part by a quarter of a millimetre.
 */
const PARALLEL = 1e-8;

/**
 * Where segments a–b and c–d cross, strictly inside both, in a local plane at a (short
 * distances); none when they do not cross or run parallel (`PARALLEL`). Longitudes are taken as
 * they lie, within half a turn of a's. The same legs either way round answer alike within
 * rounding, but where they touch at an end one way round may find a crossing there and the other
 * not: `crossings` takes such a point, within SNAP of the end, for a T.
 */
export function crossingOf(a: LonLat, b: LonLat, c: LonLat, d: LonLat): LonLat | undefined {
  const k = Math.cos((a[1] * Math.PI) / 180);
  const b0 = unwrapped(b[0], a[0]);
  const c0 = unwrapped(c[0], a[0]);
  const d0 = unwrapped(d[0], c0);
  const rl = b0 - a[0];
  const ry = b[1] - a[1];
  const sl = d0 - c0;
  const sy = d[1] - c[1];
  // In degrees, the same whichever leg comes first, so both ways round call the legs parallel
  // alike.
  const cross = rl * sy - ry * sl;
  if (cross * cross <= PARALLEL * PARALLEL * (rl * rl + ry * ry) * (sl * sl + sy * sy)) {
    return undefined;
  }
  const rx = rl * k;
  const sx = sl * k;
  const qx = (c0 - a[0]) * k;
  const qy = c[1] - a[1];
  const den = rx * sy - ry * sx;
  if (den === 0) {
    return undefined;
  }
  const t = (qx * sy - qy * sx) / den;
  const u = (qx * ry - qy * rx) / den;
  if (!(t > 0 && t < 1 && u > 0 && u < 1)) {
    return undefined;
  }
  return [wrapped(a[0] + (b0 - a[0]) * t), a[1] + ry * t];
}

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

/** Degrees of latitude a distance spans at most: a degree is at least 110 km. */
const latSpan = (metres: number): number => metres / 110_000;

/** Degrees of longitude `dLat` degrees of distance span at most, at latitude `lat` give or take `dLat`. */
const lonSpan = (dLat: number, lat: number): number =>
  dLat / Math.max(Math.cos((Math.abs(lat) + dLat) * (Math.PI / 180)), 1e-6);

/**
 * The joins of `e` within `reach` to the legs of `grid` that `which` allows (`perLine`). Only
 * the legs whose box lies within `reach` of `e` are measured: the others' nearest points lie
 * farther.
 */
export function nearest(
  grid: LegGrid,
  e: LonLat,
  reach: number,
  lineOf?: readonly number[],
  which: (i: number) => boolean = () => true
): { i: number; at: LonLat }[] {
  const dLat = latSpan(reach);
  const dLon = lonSpan(dLat, e[1]);
  const found: { i: number; at: LonLat; d: number }[] = [];
  for (const i of grid.around(e[0] - dLon, e[1] - dLat, e[0] + dLon, e[1] + dLat)) {
    if (!which(i)) {
      continue;
    }
    const [a, b] = grid.legs[i] as [LonLat, LonLat];
    const at = nearestOn(e, a, b);
    const d = haversine(e, at);
    if (d <= reach) {
      found.push({ i, at, d });
    }
  }
  return perLine(found, lineOf).map(({ i, at }) => ({ i, at }));
}

/** How much farther along the lines than straight a bridged point must be: a shortcut, no detour. */
const BRIDGE_DETOUR = 2;

/**
 * The legs' endpoints as a graph by point number (`PointKeys`): each endpoint's neighbours and
 * the legs' lengths, in leg order, and how many leg ends each point is.
 */
class Endpoints {
  readonly ends: Int32Array;
  readonly uses: Int32Array;
  private readonly start: Int32Array;
  private readonly next: Int32Array;
  private readonly lengths: Float64Array;
  private readonly dist: Float64Array;
  private readonly heap = new Heap<number>();

  constructor(legs: readonly (readonly [LonLat, LonLat])[], keys: PointKeys) {
    const n = legs.length;
    this.ends = new Int32Array(2 * n);
    legs.forEach(([a, b], i) => {
      this.ends[2 * i] = keys.of(a);
      this.ends[2 * i + 1] = keys.of(b);
    });
    const count = keys.size;
    this.uses = new Int32Array(count);
    for (const k of this.ends) {
      (this.uses[k] as number)++;
    }
    this.start = new Int32Array(count + 1);
    for (let k = 0; k < count; k++) {
      this.start[k + 1] = (this.start[k] as number) + (this.uses[k] as number);
    }
    const fill = this.start.slice(0, count);
    this.next = new Int32Array(2 * n);
    this.lengths = new Float64Array(2 * n);
    legs.forEach(([a, b], i) => {
      const d = haversine(a, b);
      const ka = this.ends[2 * i] as number;
      const kb = this.ends[2 * i + 1] as number;
      this.next[fill[ka] as number] = kb;
      this.lengths[(fill[ka] as number)++] = d;
      this.next[fill[kb] as number] = ka;
      this.lengths[(fill[kb] as number)++] = d;
    });
    this.dist = new Float64Array(count).fill(Infinity);
  }

  /**
   * Distance along the legs from endpoint `from` to every endpoint within `limit` metres, by
   * point number, Infinity beyond; valid until the next call.
   */
  along(from: number, limit: number, reached: number[]): Float64Array {
    const { dist, heap, start, next, lengths } = this;
    for (const k of reached) {
      dist[k] = Infinity;
    }
    reached.length = 0;
    dist[from] = 0;
    reached.push(from);
    heap.push(from, 0);
    while (heap.size > 0) {
      const k = heap.pop();
      const here = dist[k] as number;
      for (let e = start[k] as number; e < (start[k + 1] as number); e++) {
        const to = next[e] as number;
        const there = here + (lengths[e] as number);
        if (there <= limit && there < (dist[to] as number)) {
          if (dist[to] === Infinity) {
            reached.push(to);
          }
          dist[to] = there;
          heap.push(to, there);
        }
      }
    }
    return dist;
  }
}

/**
 * The dead ends of the lines, each with the nearest points within `bridge` that the lines reach
 * only BRIDGE_DETOUR times farther round, if at all: lines drawn from fairway areas end where the
 * areas leave a gap, and a way on across the gap is a leg like any other, checked as they are.
 * `on` is the legs' grid and point numbers, made for them when not given.
 */
export function bridges(
  legs: readonly (readonly [LonLat, LonLat])[],
  bridge: number,
  lineOf?: readonly number[],
  on: { grid: LegGrid; keys: PointKeys } = { grid: new LegGrid(legs, 0), keys: new PointKeys() }
): { e: LonLat; near: { i: number; at: LonLat }[] }[] {
  const { grid } = on;
  const points = new Endpoints(legs, on.keys);
  // A leg whose bounds lie farther than `bridge` from a dead end is not looked at.
  const dLat = latSpan(bridge);
  // A leg's longitudes as it lies, b's within half a turn of a's: across the antimeridian its
  // bounds run past 180.
  const bounds = new Float64Array(4 * legs.length);
  legs.forEach(([a, b], i) => {
    const b0 = unwrapped(b[0], a[0]);
    bounds[4 * i] = Math.min(a[0], b0);
    bounds[4 * i + 1] = Math.min(a[1], b[1]);
    bounds[4 * i + 2] = Math.max(a[0], b0);
    bounds[4 * i + 3] = Math.max(a[1], b[1]);
  });
  const reached: number[] = [];
  const out: { e: LonLat; near: { i: number; at: LonLat }[] }[] = [];
  legs.forEach((leg, li) => {
    leg.forEach((e, end) => {
      const k = points.ends[2 * li + end] as number;
      if (points.uses[k] !== 1) {
        return;
      }
      const dLon = lonSpan(dLat, e[1]);
      const within = (i: number): boolean => {
        const x0 = bounds[4 * i] as number;
        const x1 = bounds[4 * i + 2] as number;
        // The dead end's longitude taken nearest the leg's middle, so a leg across the
        // antimeridian, or on its far side, is looked at as it lies.
        const x = unwrapped(e[0], (x0 + x1) / 2);
        return (
          x >= x0 - dLon &&
          x <= x1 + dLon &&
          e[1] >= (bounds[4 * i + 1] as number) - dLat &&
          e[1] <= (bounds[4 * i + 3] as number) + dLat
        );
      };
      // Distances along the lines from the dead end, found on the first leg near enough.
      let round: Float64Array | undefined;
      const viaLines = (i: number, at: LonLat): number => {
        round ??= points.along(k, 2 * BRIDGE_DETOUR * bridge, reached);
        const [a, b] = legs[i] as [LonLat, LonLat];
        return Math.min(
          (round[points.ends[2 * i] as number] as number) + haversine(a, at),
          (round[points.ends[2 * i + 1] as number] as number) + haversine(b, at)
        );
      };
      const found: { i: number; at: LonLat; d: number }[] = [];
      for (const i of grid.around(e[0] - dLon, e[1] - dLat, e[0] + dLon, e[1] + dLat)) {
        if (!within(i)) {
          continue;
        }
        const [a, b] = legs[i] as [LonLat, LonLat];
        const at = nearestOn(e, a, b);
        const d = haversine(e, at);
        if (d > 0 && d <= bridge && viaLines(i, at) > BRIDGE_DETOUR * d) {
          found.push({ i, at, d });
        }
      }
      out.push({ e, near: perLine(found, lineOf) });
    });
  });
  return out;
}
