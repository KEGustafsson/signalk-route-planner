import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import { Heap } from "../search/heap";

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
 * Where segments a–b and c–d cross, strictly inside both, in a local plane at a (short
 * distances); none when they do not cross or run parallel. Longitudes are taken as they lie,
 * within half a turn of a's.
 */
export function crossingOf(a: LonLat, b: LonLat, c: LonLat, d: LonLat): LonLat | undefined {
  const k = Math.cos((a[1] * Math.PI) / 180);
  const b0 = unwrapped(b[0], a[0]);
  const c0 = unwrapped(c[0], a[0]);
  const d0 = unwrapped(d[0], c0);
  const rx = (b0 - a[0]) * k;
  const ry = b[1] - a[1];
  const sx = (d0 - c0) * k;
  const sy = d[1] - c[1];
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
