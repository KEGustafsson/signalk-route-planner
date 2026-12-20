import type { LonLat } from "../foundation/geo";
import { EARTH_RADIUS, haversine } from "../foundation/geo";
import type { Session } from "../oracle/contract";
import type { QuadNode, QuadTree } from "../search/quadtree";
import { centre } from "../search/quadtree";
import type { PlanOptions } from "./options";
import { WORK_LIMIT } from "./reasons";
import type { Mode, Stuck } from "./search";

/**
 * Where a harbour stage may hand over (plan §4.1, harbour stage): free water near an end the
 * search could not join, chosen best first within the search's share of the work and the plan's
 * harbour allowance.
 */

/**
 * The work one plan's handover queries may still do (`PlanOptions.harbourShare`), shared by
 * every search of the plan, its retries at the boat's own timing included (decision,
 * 2026-12-20). Best first, a query classifies every square nearer than the water it finds: an end
 * with none within `harbourMetres` (a point on land) cost a whole 3 km disc of 10 m squares, about
 * 12 M work, swept again by each retry, and the plan answered the work limit in place of why the
 * end has no water. A lookup the allowance stops is cut short (`stuckWithin`), whatever it found
 * so far: every decision reads it as the work limit, so neither a fallback nor a handover ranked
 * on part of the water stands in for the lookup, and the reply states the end's own reason
 * (invariant 5).
 */
export class HarbourAllowance {
  constructor(private remaining: number) {}

  get left(): number {
    return this.remaining;
  }

  /** Takes `work` off what is left; anything but a positive count takes nothing. */
  spend(work: number): void {
    if (Number.isFinite(work) && work > 0) {
      this.remaining = Math.max(0, this.remaining - work);
    }
  }
}

/** A plan's harbour allowance: `harbourShare` of its `maxWork`. */
export const harbourAllowance = (opts: PlanOptions): HarbourAllowance =>
  new HarbourAllowance(Math.max(0, Math.min(1, opts.harbourShare)) * opts.maxWork);

/**
 * What stops a handover query: `exhausted`, the search's share of the work, which refuses the
 * plan at the work limit; `spent`, the harbour allowance, which cuts the lookup short
 * (`stuckWithin`).
 */
type Limits = { exhausted: () => boolean; spent?: () => boolean };

/**
 * Squares near `p`, within `harbourMetres`, that `mode` may enter, as their centres: where a
 * harbour stage from an end the corridor cannot reach may hand over. Of those not much farther
 * than the nearest, the ones most on the way come first, by the distance from `p` plus the
 * distance on to the other end, `other`, so the route does not double back from the nearest.
 */
function handovers(
  tree: QuadTree,
  p: LonLat,
  other: LonLat,
  opts: PlanOptions,
  mode: Mode & Limits
): LonLat[] | "work" {
  const [ux, uy] = tree.units(p);
  const within =
    (metres: number) =>
    (n: QuadNode): boolean => {
      const c = centre(n);
      return haversine(p, tree.lonLat(c[0], c[1])) <= metres;
    };
  // Best first, as `access`: only squares nearer than the candidates are classified, and
  // the query stops at the search's share of the work, the search with it, or at the harbour
  // allowance. Only usable handovers count, so one whose centre is out of range does not crowd
  // out a nearer one.
  const stop = (): boolean => mode.exhausted() || mode.spent?.() === true;
  const [first] = tree.nearest(
    ux,
    uy,
    reach(tree, p, opts.harbourMetres),
    (n) => mode.enter(n) && within(opts.harbourMetres)(n),
    1,
    stop
  );
  if (mode.exhausted()) {
    return "work";
  }
  if (!first) {
    return [];
  }
  const fc = centre(first);
  const metres = Math.min(opts.harbourMetres, nearby(haversine(p, tree.lonLat(fc[0], fc[1]))));
  // Of those not much farther than the nearest, the ones most on the way to `other` first:
  // the query orders squares by the way through them, so a handover on the way is ranked
  // before any cap on the candidates leaves it out.
  const found = tree.nearest(
    ux,
    uy,
    reach(tree, p, metres),
    (n) => mode.enter(n) && within(metres)(n),
    2 * HANDOVERS,
    stop,
    tree.units(other)
  );
  if (mode.exhausted()) {
    return "work";
  }
  // Cut short by the allowance, the list is not offered (`stuckWithin`).
  return found
    .map((n) => {
      const c = centre(n);
      const cl = tree.lonLat(c[0], c[1]);
      return { cl, on: haversine(p, cl) + haversine(cl, other) };
    })
    .sort((x, y) => x.on - y.on)
    .slice(0, HANDOVERS)
    .map((x) => x.cl);
}

/** Handovers a harbour stage is offered, most on the way first. */
const HANDOVERS = 6;

/**
 * The query radius, units, that holds every square whose centre is within `metres` of `p`:
 * the frame measures east–west at its origin's latitude, which overstates distances
 * poleward of it, so the radius grows by that ratio at the most poleward latitude reached
 * (and a little more for the sphere against the plane).
 */
function reach(tree: QuadTree, p: LonLat, metres: number): number {
  const DEG = Math.PI / 180;
  const origin = tree.shape.frame.origin[1];
  const lat = Math.min(89, Math.abs(p[1]) + metres / (EARTH_RADIUS * DEG));
  const k = Math.max(1, Math.cos(origin * DEG) / Math.cos(lat * DEG));
  return (metres / tree.shape.unit) * k * 1.001;
}

/** Handovers not much farther than the nearest: a harbour stage costs about its region's area. */
const nearby = (nearest: number): number => Math.max(1.5 * nearest, nearest + 300);

/** The ends an attempt could not join, when it failed at one. */
export type FailedEnds = { start: boolean; end: boolean } | undefined;

/**
 * A handover lookup that did not finish, as the search's refusal: the work limit, and cut by
 * the allowance, the reason of the end it was cut at (`SearchOutcome.endReason`).
 */
export type Stop = { reason: string; endReason?: string };

export const isStop = (h: Stuck | Stop | undefined): h is Stop => h !== undefined && "reason" in h;

/**
 * `stuckEnds` for the ends `failed` could not join, on `allowance`: its queries stop once they
 * have done the work left in it, and the work they did is taken from it, whatever they found. A
 * query the allowance stopped before it finished, whatever it had found, cuts the lookup short:
 * the work limit, as at the search's own, so neither a fallback nor a harbour stage to handovers
 * ranked on part of the water may stand in for it; its `endReason` is why the end it was cut at
 * could not be joined, else `failed.reason`. A query that finished on the allowance's last work
 * is not cut: `spent` is asked only while it has water left to rank (CodeRabbit on PR #58).
 */
export function stuckWithin(
  tree: QuadTree,
  session: Session,
  ends: [LonLat, LonLat],
  failed: { reason: string; stuck?: { start?: string; end?: string } },
  opts: PlanOptions,
  mode: Mode & { exhausted: () => boolean },
  allowance: HarbourAllowance
): Stuck | Stop | undefined {
  const from = session.work();
  // Whether `spent` stopped a query: `QuadTree.nearest` asks it only before ranking more.
  let stopped = false;
  const spent = (): boolean => {
    stopped ||= session.work() - from >= allowance.left;
    return stopped;
  };
  // Each end on its own, as `stuckEnds` takes them, so a cut names the end it stopped at.
  const out: Stuck = {};
  let none = false;
  let answer: Stop | undefined;
  for (const end of ["start", "end"] as const) {
    const why = failed.stuck?.[end];
    if (why === undefined) {
      continue;
    }
    const one = stuckEnds(tree, ends, { start: end === "start", end: end === "end" }, opts, {
      ...mode,
      spent
    });
    answer =
      one === "work"
        ? { reason: WORK_LIMIT }
        : stopped
          ? { reason: WORK_LIMIT, endReason: why || failed.reason }
          : undefined;
    if (answer) {
      break;
    }
    none ||= one === undefined;
    if (one !== undefined && one !== "work") {
      out[end] = one[end];
    }
  }
  allowance.spend(session.work() - from);
  return answer ?? (none || failed.stuck === undefined ? undefined : out);
}

/** Handover candidates for each end a failed attempt could not join, when there are any. */
export function stuckEnds(
  tree: QuadTree,
  ends: [LonLat, LonLat],
  failed: FailedEnds,
  opts: PlanOptions,
  mode: Mode & Limits
): Stuck | "work" | undefined {
  if (!failed || opts.harbourMetres <= 0) {
    return undefined;
  }
  const start = failed.start ? handovers(tree, ends[0], ends[1], opts, mode) : [];
  const end = failed.end ? handovers(tree, ends[1], ends[0], opts, mode) : [];
  if (start === "work" || end === "work") {
    return "work";
  }
  // A harbour stage needs somewhere to hand over at every end the search could not join.
  if ((failed.start && start.length === 0) || (failed.end && end.length === 0)) {
    return undefined;
  }
  return { ...(failed.start && { start }), ...(failed.end && { end }) };
}
