import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import { Heap } from "../search/heap";

/** Where a line graph's ends and its lines' dead ends join other lines (`fairway.ts`). */

/** Points of the lines nearest a point it is joined to, at most this many. */
const JOINS = 4;

/** The point of segment a–b nearest p, in a local plane at p (short distances). */
export function nearestOn(p: LonLat, a: LonLat, b: LonLat): LonLat {
  const k = Math.cos((p[1] * Math.PI) / 180);
  const ax = (a[0] - p[0]) * k;
  const ay = a[1] - p[1];
  const dx = (b[0] - a[0]) * k;
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2));
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** The nearest points of the legs `which` allows to `e`, within `reach`, JOINS at most. */
export function nearest(
  legs: [LonLat, LonLat][],
  e: LonLat,
  reach: number,
  which: (i: number) => boolean = () => true
): { i: number; at: LonLat }[] {
  return legs
    .map(([a, b], i) => ({ i, at: nearestOn(e, a, b) }))
    .filter((j) => which(j.i))
    .map((j) => ({ ...j, d: haversine(e, j.at) }))
    .filter((j) => j.d <= reach)
    .sort((x, y) => x.d - y.d)
    .slice(0, JOINS);
}

/** How much farther along the lines than straight a bridged point must be: a shortcut, no detour. */
const BRIDGE_DETOUR = 2;

type Adjacent = Map<string, [string, number][]>;

/** Each endpoint's neighbours along the legs, with the leg's length, by endpoint key. */
function adjacency(legs: [LonLat, LonLat][], key: (p: LonLat) => string): Adjacent {
  const next: Adjacent = new Map();
  const add = (p: string, q: string, d: number): void => {
    const list = next.get(p);
    if (list) {
      list.push([q, d]);
    } else {
      next.set(p, [[q, d]]);
    }
  };
  for (const [a, b] of legs) {
    const d = haversine(a, b);
    add(key(a), key(b), d);
    add(key(b), key(a), d);
  }
  return next;
}

/** Distance along the legs from `from` to every endpoint within `limit` metres, by endpoint key. */
function alongLegs(
  next: Adjacent,
  key: (p: LonLat) => string,
  from: LonLat,
  limit: number
): Map<string, number> {
  const dist = new Map<string, number>([[key(from), 0]]);
  const open = new Heap<string>();
  open.push(key(from), 0);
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
  bridge: number
): { e: LonLat; near: { i: number; at: LonLat }[] }[] {
  const key = (p: LonLat): string => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
  const seen = new Map<string, number>();
  for (const p of legs.flat()) {
    seen.set(key(p), (seen.get(key(p)) ?? 0) + 1);
  }
  const dead = legs.flat().filter((p) => seen.get(key(p)) === 1);
  const next = adjacency(legs, key);
  // A leg whose bounds lie farther than `bridge` from a dead end is not looked at: degrees of
  // latitude are at least 110 km, so the margin is never short.
  const dLat = bridge / 110_000;
  const bounds = legs.map(([a, b]) => [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1])
  ]);
  return dead.map((e) => {
    const dLon = dLat / Math.max(Math.cos((Math.abs(e[1]) + dLat) * (Math.PI / 180)), 1e-6);
    const within = (i: number): boolean => {
      const [x0, y0, x1, y1] = bounds[i] as number[];
      return (
        e[0] >= (x0 as number) - dLon &&
        e[0] <= (x1 as number) + dLon &&
        e[1] >= (y0 as number) - dLat &&
        e[1] <= (y1 as number) + dLat
      );
    };
    const round = alongLegs(next, key, e, 2 * BRIDGE_DETOUR * bridge);
    const viaLines = (i: number, at: LonLat): number => {
      const [a, b] = legs[i] as [LonLat, LonLat];
      return Math.min(
        (round.get(key(a)) ?? Infinity) + haversine(a, at),
        (round.get(key(b)) ?? Infinity) + haversine(b, at)
      );
    };
    const near = legs
      .flatMap(([a, b], i) => (within(i) ? [{ i, at: nearestOn(e, a, b) }] : []))
      .map((j) => ({ ...j, d: haversine(e, j.at) }))
      .filter((j) => j.d > 0 && j.d <= bridge && viaLines(j.i, j.at) > BRIDGE_DETOUR * j.d)
      .sort((x, y) => x.d - y.d)
      .slice(0, JOINS);
    return { e, near };
  });
}
