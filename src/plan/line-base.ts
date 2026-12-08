import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import { TupleMap } from "../foundation/tuple-map";
import type { Session } from "../oracle/contract";
import { laidOutFor } from "./laid-out";
import { bridges, crossingOf, nearestOn } from "./line-bridges";
import { LegGrid, PointKeys } from "./line-grid";

/**
 * A box's charted lines made ready for the line graphs of the fairway stage and the shorter
 * route (`fairway.ts`): listed once a plan, gridded, their points numbered, where they meet found.
 */

/** Lines a fairway stage follows: a fairway's navigation line, a leading line, a recommended track. */
const FOLLOWED = new Set(["NAVLINE", "NAVLNE", "RECTRC"]);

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

/** Points on a leg, in order along it: each point, its distance from the leg's start and number. */
export interface Along {
  p: LonLat[];
  d: number[];
  k: number[];
}

export const NONE: Along = { p: [], d: [], k: [] };

/** `cuts` of the leg from `a`, sorted by distance from `a`, a tie in the order given. */
export function sortedAlong(a: LonLat, cuts: readonly LonLat[], keys?: PointKeys): Along {
  const d = cuts.map((p) => haversine(a, p));
  const order = cuts.map((_, i) => i).sort((x, y) => (d[x] as number) - (d[y] as number));
  return {
    p: order.map((i) => cuts[i] as LonLat),
    d: order.map((i) => d[i] as number),
    k: keys ? order.map((i) => keys.of(cuts[i] as LonLat)) : []
  };
}

/**
 * A box's lines made ready for every graph asked of them (`graphOf`): the legs, their grid,
 * their points numbered, where the lines meet (`junctions`, the crossings when first asked
 * for), each leg's meeting points in order along it, and the dead ends' bridges by distance.
 * None of it depends on the ends a graph joins, so a plan makes it once a box (`LineMemo`).
 */
export class LineBase {
  readonly legs: [LonLat, LonLat][];
  readonly lineOf: number[];
  readonly grid: LegGrid;
  readonly keys = new PointKeys();
  /** Each leg's start and end, by point number. */
  readonly ends: Int32Array;
  /** Each leg's Ts (`junctions`), then, once asked for, its Xs (`crossings`). */
  private readonly ts: LonLat[][];
  private readonly sorted: (Along[] | undefined)[] = [undefined, undefined];
  private readonly bridged = new Map<string, ReturnType<typeof bridges>>();

  constructor({ legs, lineOf }: Legs) {
    this.legs = legs;
    this.lineOf = lineOf;
    this.grid = new LegGrid(legs, SNAP);
    this.ends = new Int32Array(2 * legs.length);
    legs.forEach(([a, b], i) => {
      this.ends[2 * i] = this.keys.of(a);
      this.ends[2 * i + 1] = this.keys.of(b);
    });
    this.ts = junctions(legs, this.grid);
  }

  /** Each leg's meeting points in order along it, the crossings with them when `crossed`. */
  along(crossed: boolean): Along[] {
    const at = crossed ? 1 : 0;
    let out = this.sorted[at];
    if (!out) {
      // The crossings found here are kept only in the sorted result, not a second list besides.
      const xs = crossed ? crossings(this.legs, this.grid) : undefined;
      out = this.legs.map(([a], i) => {
        const cuts = [...(this.ts[i] as LonLat[]), ...(xs?.[i] ?? [])];
        return cuts.length === 0 ? NONE : sortedAlong(a, cuts, this.keys);
      });
      this.sorted[at] = out;
    }
    return out;
  }

  /** The dead ends' bridges within `bridge` (`bridges`), joined to each line when `perLine`. */
  bridges(bridge: number, perLine: boolean): ReturnType<typeof bridges> {
    const key = `${bridge},${perLine}`;
    let out = this.bridged.get(key);
    if (!out) {
      out = bridges(this.legs, bridge, perLine ? this.lineOf : undefined, this);
      this.bridged.set(key, out);
    }
    return out;
  }
}

/**
 * The line bases a plan made (`LineBase`), by their box and draft. The lines a fairway stage
 * follows depend on the index alone, not on a session's corridor, rule, time or water, so the
 * sessions on one index list the same. A plan over a prepared index (`pinned`, `onPrepared`)
 * shares its bases across its sessions; any other plan's sessions may each run on a newer index
 * than the last, so each session shares its bases only with itself, the graph modes of one
 * fairway stage (CodeRabbit on PR #49, 2026-12-08: a shorter route's session given the bases
 * an older index listed missed a shortcut). A plan keeps its own memo, since the index may be
 * rebuilt between plans.
 */
export class LineMemo {
  private readonly shared?: TupleMap<LineBase>;
  private readonly bySession = new WeakMap<Session, TupleMap<LineBase>>();

  /** `pinned`: every session of the plan is on one index. */
  constructor(pinned = false) {
    if (pinned) {
      this.shared = new TupleMap<LineBase>(5);
    }
  }

  of(session: Session, sw: LonLat, ne: LonLat, draft: number | undefined): LineBase {
    const bases = this.basesFor(session);
    const fill = (): void => {
      bases.key.set([sw[0], sw[1], ne[0], ne[1], draft ?? -1]);
    };
    fill();
    let base = bases.get();
    if (!base) {
      base = new LineBase(legsIn(session, sw, ne, draft));
      fill();
      bases.set(base);
    }
    return base;
  }

  /** The bases `session` may be given: the plan's when it is pinned, else the session's own. */
  private basesFor(session: Session): TupleMap<LineBase> {
    if (this.shared) {
      return this.shared;
    }
    let own = this.bySession.get(session);
    if (!own) {
      own = new TupleMap<LineBase>(5);
      this.bySession.set(session, own);
    }
    return own;
  }
}

/**
 * Where the lines meet: a line's point within SNAP of another line's leg, by leg, in order (a
 * T). Lines meet at shared points, but a branch often ends on another line's leg between its
 * points; without those points on the legs the graph falls apart into the lines that happen to
 * share one. A point is held against the legs of its own grid square and the long ones alone.
 */
function junctions(legs: [LonLat, LonLat][], grid: LegGrid): LonLat[][] {
  const cuts: LonLat[][] = legs.map(() => []);
  const { boxes } = grid;
  /** Point `p` of leg `i` held against leg `j`: a cut of `j` where it lies on it. */
  const hold = (p: LonLat, i: number, j: number): void => {
    const leg = legs[j] as [LonLat, LonLat];
    const a = leg[0];
    const b = leg[1];
    if (
      j === i ||
      (p[0] === a[0] && p[1] === a[1]) ||
      (p[0] === b[0] && p[1] === b[1]) ||
      p[0] < (boxes[4 * j] as number) ||
      p[0] > (boxes[4 * j + 2] as number) ||
      p[1] < (boxes[4 * j + 1] as number) ||
      p[1] > (boxes[4 * j + 3] as number)
    ) {
      return;
    }
    if (haversine(p, nearestOn(p, a, b)) <= SNAP) {
      (cuts[j] as LonLat[]).push(p);
    }
  };
  legs.forEach((leg, i) => {
    for (const p of leg) {
      for (const j of grid.legsOf(p)) {
        hold(p, i, j);
      }
      for (const j of grid.long) {
        hold(p, i, j);
      }
    }
  });
  return cuts;
}

/**
 * Where two lines cross at no point of either (an X), by leg: both legs cut at the crossing, so
 * a way may turn there from one line onto the other, as a boat turns from one leading line onto
 * the next where they cross. A crossing within SNAP of a leg's end is a T, which `junctions`
 * joins. Each pair of legs is looked at once, as 0.7.0 first met it, so each leg's crossings
 * come in its order: a gridded leg with each later gridded leg in the first of its squares the
 * two share (both boxes' highest first column and row), a long leg with every leg but the long
 * ones before it. 0.7.0 kept a set of the pairs met, long legs times legs (planner-lines review,
 * 2026-12-07: 398 MB at 30 000 legs and 300 long ones).
 */
function crossings(legs: [LonLat, LonLat][], grid: LegGrid): LonLat[][] {
  const cuts: LonLat[][] = legs.map(() => []);
  const { boxes, isLong, col0, row0 } = grid;
  const n = legs.length;
  const meet = (i: number, j: number): void => {
    const lo = Math.min(i, j);
    const hi = Math.max(i, j);
    if (
      (boxes[4 * lo + 2] as number) < (boxes[4 * hi] as number) ||
      (boxes[4 * hi + 2] as number) < (boxes[4 * lo] as number) ||
      (boxes[4 * lo + 3] as number) < (boxes[4 * hi + 1] as number) ||
      (boxes[4 * hi + 3] as number) < (boxes[4 * lo + 1] as number)
    ) {
      return;
    }
    const [a, b] = legs[lo] as [LonLat, LonLat];
    const [c, d] = legs[hi] as [LonLat, LonLat];
    const x = crossingOf(a, b, c, d);
    if (x && [a, b, c, d].every((e) => haversine(e, x) > SNAP)) {
      (cuts[lo] as LonLat[]).push(x);
      (cuts[hi] as LonLat[]).push(x);
    }
  };
  for (let i = 0; i < n; i++) {
    if (isLong[i] === 1) {
      for (let j = 0; j < n; j++) {
        if (j !== i && !(j < i && isLong[j] === 1)) {
          meet(i, j);
        }
      }
      continue;
    }
    const x0 = col0[i] as number;
    const y0 = row0[i] as number;
    for (let x = x0; x <= (grid.col1[i] as number); x++) {
      for (let y = y0; y <= (grid.row1[i] as number); y++) {
        for (const j of grid.legsAt(x, y)) {
          if (
            j > i &&
            x === Math.max(x0, col0[j] as number) &&
            y === Math.max(y0, row0[j] as number)
          ) {
            meet(i, j);
          }
        }
      }
    }
  }
  return cuts;
}
