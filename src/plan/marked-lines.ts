import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { Session } from "../oracle/contract";
import { crossable } from "../search/fallback";
import type { PassRule } from "../search/passes";
import type { Graph } from "./fairway";
import { LINE_GRAPHS, lineGraph, shortest } from "./fairway";
import { LineMemo } from "./line-base";
import { strictMode } from "./modes";
import { checkLeg } from "./search";

/** The way along the lines over water the check fails, priced (plan §4.4, shorter route). */

/** A way along the lines that crosses water the check fails, and how much of it, metres. */
export interface MarkedWay {
  way: LonLat[];
  failing: number;
  /** The way's legs that fail, by index: leg i runs from way[i] to way[i + 1]. */
  fails: number[];
}

/** A failing leg is cut to its failing middle to within this, metres. */
const CUT_TO = 2;

/** The point a share t of the way from p to q. */
const along = (p: LonLat, q: LonLat, t: number): LonLat => [
  p[0] + (q[0] - p[0]) * t,
  p[1] + (q[1] - p[1]) * t
];

/**
 * The share of leg p–q from p (`fromEnd` false) or to q (true) that passes, bisected to
 * CUT_TO: a line's leg runs kilometres, the water that fails on it often tens of metres.
 */
function passingShare(
  p: LonLat,
  q: LonLat,
  fromEnd: boolean,
  passes: (a: LonLat, b: LonLat) => boolean
): number {
  const steps = Math.ceil(Math.log2(Math.max(2, haversine(p, q) / CUT_TO)));
  let ok = 0;
  let bad = 1;
  for (let k = 0; k < steps; k++) {
    const t = (ok + bad) / 2;
    const piece = fromEnd ? passes(along(q, p, t), q) : passes(p, along(p, q, t));
    [ok, bad] = piece ? [t, bad] : [ok, t];
  }
  return ok;
}

/**
 * The way with each failing leg cut to its failing middle, the passing pieces on either side
 * their own legs, and the length of what fails; none once the work is spent.
 */
function narrowed(
  points: LonLat[],
  fails: (i: number) => boolean,
  passes: (a: LonLat, b: LonLat) => boolean,
  exhausted: () => boolean
): MarkedWay | undefined {
  const way: LonLat[] = [points[0] as LonLat];
  const failed: number[] = [];
  let failing = 0;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1] as LonLat;
    const q = points[i] as LonLat;
    if (!fails(i)) {
      way.push(q);
      continue;
    }
    if (exhausted()) {
      return undefined;
    }
    const head = passingShare(p, q, false, passes);
    const tail = passingShare(p, q, true, passes);
    if (head + tail < 1) {
      const a = along(p, q, head);
      const b = along(q, p, tail);
      if (head > 0) {
        way.push(a);
      }
      failed.push(way.length - 1);
      way.push(...(tail > 0 ? [b] : []), q);
      failing += haversine(a, b);
    } else {
      failed.push(way.length - 1);
      way.push(q);
      failing += haversine(p, q);
    }
  }
  return exhausted() ? undefined : { way, failing, fails: failed };
}

/** Rounds of the marked way's search, each after pricing the legs its last way checked. */
const MARKED_ROUNDS = 200;

/**
 * The cheapest way from `a` to `b` along the charted lines (plan §4.4, shorter route), each leg
 * checked as the fairway stage checks it: a leg that passes costs its length, one that fails
 * but whose flags let the fallback cross it (`crossable`: charted shallows, never land, water
 * with no chart or a hard rule) costs `1 + weight` times its length, any other is closed. The
 * legs it crosses that fail are the reply's to mark; the route check decides each (invariant
 * 1). None when no lines join the ends, no way along them is left, or the work ran out.
 */
export function markedFairway(
  session: Session,
  [a, b]: [LonLat, LonLat],
  c: {
    rule: PassRule;
    draft?: number;
    reach: number;
    /** How far a line's dead end is joined across to another line, metres (`bridges`). */
    bridge: number;
    weight: number;
    exhausted: () => boolean;
    /** The plan's line bases (`LineMemo`); absent, this call's own. */
    lines?: LineMemo;
  }
): MarkedWay | undefined {
  const memo = c.lines ?? new LineMemo();
  // Each graph of the lines in turn, as the fairway stage asks (`LINE_GRAPHS`, plan §4.4).
  for (const how of LINE_GRAPHS) {
    const g = lineGraph(session, [a, b], c.draft, c.reach, c.bridge, how, memo);
    if (!g) {
      return undefined;
    }
    const way = markedOn(session, g, [g.node(a), g.node(b)], c);
    if (way || c.exhausted()) {
      return way;
    }
  }
  return undefined;
}

/** `markedFairway` on one graph of the lines, between its nodes `from` and `to`. */
function markedOn(
  session: Session,
  g: Graph,
  [from, to]: [number, number],
  c: Parameters<typeof markedFairway>[2]
): MarkedWay | undefined {
  const strict = strictMode(c.rule);
  /**
   * Each checked pair's factor: 1 passing, 1 + weight failing but crossable, else Infinity; 0
   * not checked yet, priced as passing.
   */
  const priced = new Float64Array(g.pairs);
  const key = (p: number, q: number): number => g.pairOf(p, q);
  for (let round = 0; round < MARKED_ROUNDS; round++) {
    const path = shortest(g, from, to, (pair) => priced[pair] || 1);
    if (!path) {
      return undefined;
    }
    let fresh = false;
    for (let i = 1; i < path.length; i++) {
      const kk = key(path[i - 1] as number, path[i] as number);
      if (priced[kk] !== 0) {
        continue;
      }
      if (c.exhausted()) {
        return undefined;
      }
      const v = checkLeg(
        session,
        g.points[path[i - 1] as number] as LonLat,
        g.points[path[i] as number] as LonLat
      );
      priced[kk] = strict.joins(v) ? 1 : crossable(v) ? 1 + c.weight : Infinity;
      fresh = true;
    }
    if (!fresh) {
      const points = path.map((n) => g.points[n] as LonLat);
      const fails = (i: number): boolean =>
        priced[key(path[i - 1] as number, path[i] as number)] !== 1;
      return narrowed(points, fails, (p, q) => strict.joins(checkLeg(session, p, q)), c.exhausted);
    }
  }
  return undefined;
}
