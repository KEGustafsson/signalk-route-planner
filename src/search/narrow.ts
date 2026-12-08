import type { LonLat } from "../foundation/geo";
import { grownBox, grownBoxKm2 } from "../foundation/geo";
import type { Session } from "../oracle/contract";
import type { PassRule } from "./passes";
import { passes } from "./passes";
import { fieldOf } from "./field";
import { IdMap } from "./id-map";
import type { QuadNode, QuadTree } from "./quadtree";
import { MAX_BOX_KM2 } from "./quadtree";

/**
 * Narrow water (plan §4.1 step 14): the search runs at the harbour corridor, and water only that
 * corridor passes, not the request's, costs `weight` more per metre, unless it lies on a charted
 * line (a fairway's navigation line, a leading line or a recommended track): there a corridor
 * narrower than the request's is the way the fairway is laid out. A square is wide when its box
 * grown by `margin`, the request's corridor less the harbour's, passes at the harbour corridor:
 * every point in it then has the request's corridor around it. Off the lines, the route keeps the
 * request's corridor wherever that costs less than the narrow water it would cross.
 */
export interface Narrow {
  /** Per-metre cost added in water only the narrow corridor passes. */
  weight: number;
  /**
   * Cost of entering narrow water from wide, metres, and in the tree's units: once per passage,
   * so a narrow passage is taken where it saves more than that, and a shore is not hugged for a
   * few metres (decision, 2026-12-02).
   */
  entry: number;
  entryUnits: number;
  /** The request's corridor less the session's, metres. */
  margin: number;
  /** Whether the request's corridor passes every point of square `n`. */
  wide(n: QuadNode): boolean;
  /** Whether square `n` lies on a charted line, where narrow water costs nothing more. */
  fairway(n: QuadNode): boolean;
}

/** The narrow-water pricing for a search in `session` over `tree`. */
export function narrowIn(
  tree: QuadTree,
  session: Session,
  rule: PassRule,
  c: { margin: number; weight: number; entry?: number; fairway?: (n: QuadNode) => boolean }
): Narrow {
  const seen = new IdMap<boolean>();
  const onLine = new IdMap<boolean>();
  const { fairway } = c;
  const field = fieldOf(session, rule);
  const entry = Math.max(0, c.entry ?? 0);
  return {
    weight: c.weight,
    entry,
    entryUnits: entry / tree.shape.unit,
    margin: c.margin,
    // A square's place against the lines does not change: told once.
    fairway: fairway
      ? (n) => {
          let on = onLine.get(n.id);
          if (on === undefined) {
            on = fairway(n);
            onLine.set(n.id, on);
          }
          return on;
        }
      : () => false,
    wide(n) {
      let w = seen.get(n.id);
      if (w === undefined) {
        const [w0, s0, e0, n0] = grownBox(
          tree.lonLat(n.x, n.y),
          tree.lonLat(n.x + n.size, n.y + n.size),
          c.margin
        );
        const sw: LonLat = [w0, s0];
        const ne: LonLat = [e0, n0];
        // A box the planning API would refuse is not asked: it counts as narrow.
        w =
          grownBoxKm2(sw, ne, session.halfWidth) <= MAX_BOX_KM2 &&
          (field?.box(sw, ne) ?? passes(session.box(sw, ne), rule));
        seen.set(n.id, w);
      }
      return w;
    }
  };
}

/** Whether a free square should be split to find its wide part: narrow and larger than `margin`. */
export const splitsNarrow = (nar: Narrow, n: QuadNode, unit: number): boolean =>
  n.size * unit > nar.margin && !nar.wide(n);

/** The cost added per metre in square `n` by narrow water: 0 where it is wide or on a line. */
/**
 * Whether square `n` is narrow water: not free, or free but neither on a line nor wide enough
 * for the request's corridor. Told apart from its price, so a passage is entered (`entry`)
 * whatever each metre of it costs (`weight`), 0 included.
 */
export const isNarrow = (nar: Narrow, n: QuadNode): boolean =>
  !(n.state === "free" && (nar.fairway(n) || nar.wide(n)));

/** What a unit of square `n` costs more as narrow water: `weight`, or 0 where it is not. */
export const narrowCost = (nar: Narrow, n: QuadNode): number => (isNarrow(nar, n) ? nar.weight : 0);

type XY = [number, number];

/** The stretch `clip` last found, as shares of the segment from its start: no array a square. */
let T0 = 0;
let T1 = 1;

/** One side of `clip`'s square narrowing [T0, T1]; false when the segment misses it. */
function side(p: number, q: number): boolean {
  if (p === 0) {
    return q >= 0;
  }
  const r = q / p;
  if (p < 0) {
    T0 = Math.max(T0, r);
  } else {
    T1 = Math.min(T1, r);
  }
  return !(T0 > T1);
}

/**
 * Whether segment a–b meets square `n` (Liang–Barsky), its stretch inside left in [T0, T1]
 * along it.
 */
function clip(n: Pick<QuadNode, "x" | "y" | "size">, a: XY, b: XY): boolean {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  T0 = 0;
  T1 = 1;
  return (
    side(-dx, a[0] - n.x) &&
    side(dx, n.x + n.size - a[0]) &&
    side(-dy, a[1] - n.y) &&
    side(dy, n.y + n.size - a[1])
  );
}

/** Length of segment a–b inside square `n`, units; 0 when it misses. */
export function inside(n: Pick<QuadNode, "x" | "y" | "size">, a: XY, b: XY): number {
  return clip(n, a, b) ? (T1 - T0) * Math.hypot(b[0] - a[0], b[1] - a[1]) : 0;
}

/**
 * The total length of `sorted`, spans in order of their starts, along a leg, each stretch once:
 * a leg along the edge two squares share lies in both.
 */
function covered(sorted: [number, number][]): number {
  let total = 0;
  let reached = 0;
  for (const [t0, t1] of sorted) {
    const from = Math.max(t0, reached);
    if (t1 > from) {
      total += t1 - from;
      reached = t1;
    }
  }
  return total;
}

/**
 * The share of leg a–b, 0 to 1, in squares the request's corridor does not pass: narrow water,
 * or a square not free. The squares along it are classified and priced as needed, until `stop`
 * holds.
 */
export function narrowShare(
  nar: Narrow,
  tree: QuadTree,
  a: LonLat,
  b: LonLat,
  stop: () => boolean = () => false
): number {
  return narrowRuns(nar, tree, a, b, stop).share;
}

/** How far along a leg, as a share of it, the route is looked at on either side of a join. */
const JOIN_STEP = 1e-9;

/**
 * Leg a–b's narrow water: its share, as `narrowShare`, and how many stretches of it the leg
 * enters from wide water past its start, each a passage `Narrow.entry` prices once. Whether
 * the route enters narrow water at a's own point is the join's to tell, from the leg before
 * (`entersAt`): a leg alone cannot know whether the route came to a from narrow water or wide,
 * and a passage is so entered once wherever a waypoint falls on its boundary.
 */
export function narrowRuns(
  nar: Narrow,
  tree: QuadTree,
  a: LonLat,
  b: LonLat,
  stop: () => boolean = () => false
): { share: number; entries: number } {
  const ua = tree.units(a);
  const ub = tree.units(b);
  const len = Math.hypot(ub[0] - ua[0], ub[1] - ua[1]);
  if (len === 0) {
    return { share: 0, entries: 0 };
  }
  const spans: [number, number][] = [];
  for (const n of tree.leaves((q) => inside(q, ua, ub) > 0, true, stop)) {
    if (!stop() && isNarrow(nar, n) && clip(n, ua, ub)) {
      spans.push([T0, T1]);
    }
  }
  spans.sort((p, q) => p[0] - q[0]);
  // Stretches meeting end to end are one passage.
  let entries = 0;
  let reached = -1;
  for (const [t0, t1] of spans) {
    // A stretch starting within JOIN_STEP of either end is the join's there (`entersAt`): a
    // waypoint that rounding puts just inside narrow water is entered once, at the join.
    if (t0 > reached + 1e-9 && t0 > JOIN_STEP && t0 < 1 - JOIN_STEP) {
      entries++;
    }
    reached = Math.max(reached, t1);
  }
  return { share: Math.min(1, covered(spans)), entries };
}

/**
 * Whether the route from `prev` through `at` on to `next` enters narrow water at `at`: the
 * square just after `at` along at–next is narrow, and the one just before it along prev–at is
 * not. With `narrowRuns`' entries past each leg's start, every passage the route enters counts
 * once, wherever its waypoints lie.
 */
export function entersAt(
  nar: Narrow,
  tree: QuadTree,
  prev: LonLat,
  at: LonLat,
  next: LonLat
): boolean {
  const [px, py] = tree.units(prev);
  const [ax, ay] = tree.units(at);
  const [nx, ny] = tree.units(next);
  const after = tree.leafAt(ax + (nx - ax) * JOIN_STEP, ay + (ny - ay) * JOIN_STEP);
  if (!after || !isNarrow(nar, after)) {
    return false;
  }
  // Just before `at` along prev–at: the point a share JOIN_STEP of that leg back from it.
  const before = tree.leafAt(ax + (px - ax) * JOIN_STEP, ay + (py - ay) * JOIN_STEP);
  return !before || !isNarrow(nar, before);
}

/**
 * What the route pays where two legs meet, metres: `entry` where it enters narrow water there
 * (`entersAt`). None without narrow water or an entry price.
 */
export function narrowJoins(
  nar: Narrow | undefined,
  tree: QuadTree
): ((prev: LonLat, at: LonLat, next: LonLat) => number) | undefined {
  return nar && nar.entry > 0
    ? (prev, at, next) => (entersAt(nar, tree, prev, at, next) ? nar.entry : 0)
    : undefined;
}

/**
 * The cost per metre narrow water adds to leg a–b, `length` metres long: its share at
 * `weight`, and each passage it enters at `entry` spread over the leg.
 */
export function narrowPerMetre(
  nar: Narrow,
  tree: QuadTree,
  a: LonLat,
  b: LonLat,
  length: number,
  stop: () => boolean = () => false
): number {
  const { share, entries } = narrowRuns(nar, tree, a, b, stop);
  return nar.weight * share + (length > 0 ? (nar.entry * entries) / length : 0);
}
