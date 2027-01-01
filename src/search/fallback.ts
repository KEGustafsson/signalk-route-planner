import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { Verdict } from "../oracle/contract";
import type { PassRule } from "./passes";
import { DESCRIBES, passes } from "./passes";
import type { Priced, Shortcut } from "./pull";
import type { QuadNode, QuadTree } from "./quadtree";

/**
 * The fallback search (plan §4.1 step 8): when no route passes, the lowest
 * risk-weighted route through charted water. A square the check fails or cannot verify
 * may be crossed, at a cost per metre that grows with its P(UKC < 0), so the route
 * trades distance for risk; land, water with no chart and water the chart was never
 * asked about are never crossed, and neither is a square the check fails with a flag this
 * list does not know, so a hard rule underkeel reports later stays closed. The route check
 * still decides every leg's status, so the legs over such water come back `fail`, `marginal`
 * or `unverified`, marked as they are.
 */

/** Per-metre cost of crossing a square at P(UKC < 0) = 1. */
export const RISK_WEIGHT = 1000;
/** Per-metre cost of crossing a square the check cannot verify, on top of its risk. */
export const UNVERIFIED_WEIGHT = 100;

/**
 * The flags any plan may cross at a cost: they say how the depth was charted or how the
 * water level was taken, not that the water is closed. Any other flag closes the square:
 * `LAND`, `LAND_CROSSED` (a leg's own line over land), `NO_COVERAGE`, `BOX_TOO_LARGE` (never
 * queried), `TOO_LONG_FOR_ONE_LEG` (never checked) and any flag not listed here, such as an
 * entry-prohibited area (`ENTRY_PROHIBITED`), a traffic lane crossed the wrong way
 * (`TSS_WRONG_WAY`, AGENTS.md invariant 4), or a bridge or overhead cable too low for the boat
 * (`AIR_DRAFT`). What the chart does not state is for the lowest-risk route alone (`unstated`).
 */
const CROSSABLE = new Set([
  "UNASSESSED",
  "NOT_FOR_NAVIGATION",
  "WATER_LEVEL_FALLBACK",
  // Named by the route check and changing no status (`passes.ts`): swept or dredged water, a
  // leg held to a fairway gap's strip under a bridge, a traffic lane, which a leg is held to
  // when it crosses it, restricted areas that only ask for care, and a clearance passed on the
  // rise signalk-underkeel allows where it cannot relate it to the water level.
  ...DESCRIBES
]);

/** True when any plan may cross water with this verdict at a cost. */
export function crossable(v: Pick<Verdict, "flags">): boolean {
  return v.flags.every((f) => CROSSABLE.has(f));
}

/** Flags of water no chart or check answers for: nothing in it for a skipper to review. */
const UNANSWERED = new Set([
  "NO_COVERAGE",
  "BOX_TOO_LARGE",
  "TOO_LONG_FOR_ONE_LEG",
  "FLAGS_MISSING"
]);

/**
 * True for charted water with something in or over it that the chart does not state, such as a
 * bridge's clearance (`CLEARANCE_UNKNOWN`) or an obstruction's depth (`DEPTH_UNKNOWN`). The
 * status tells, not the flag's name: signalk-underkeel fails water its depth or a rule closes
 * and leaves `unverified` what it cannot tell, so a flag it adds later is crossed or closed as
 * it means it.
 */
export function unstated(v: Pick<Verdict, "flags" | "status">): boolean {
  return v.status === "unverified" && !crossable(v) && !v.flags.some((f) => UNANSWERED.has(f));
}

/**
 * True when the lowest-risk route may cross water with this verdict, for the skipper to review:
 * what any plan may cross at a cost, and what the chart does not state, which no tide opens, so
 * not when the route is for the tide gate to time. The route check keeps such a leg `unverified`.
 */
export function reviewable(v: Pick<Verdict, "flags" | "status">, rule: PassRule): boolean {
  return crossable(v) || (!rule.toTime && unstated(v));
}

/**
 * True when a berth leg may carry this verdict: it lies alongside the quay, so `LAND` is
 * expected, but any other flag `crossable` does not take (no chart, a hard rule) closes it.
 * So does `LAND_CROSSED`, signalk-underkeel's flag of a leg whose own line lies over land past
 * the land at its ends: a berth leg leaves its quay, it does not go through a breakwater.
 */
export function berthable(v: Pick<Verdict, "flags">): boolean {
  return v.flags.every((f) => f === "LAND" || CROSSABLE.has(f));
}

/**
 * The risk cost (plan §4.4): a route's cost per metre grows by `weight` · P / `threshold`, P
 * the square's P(UKC < 0) and `threshold` the request's accepted probability, so a route with
 * a weight keeps away from the margin. Weight 0 is the shortest route.
 */
export interface RiskCost {
  weight: number;
  threshold: number;
}

/** A leaf's added cost per metre under `cost`; 0 without one. */
export function riskCost(n: QuadNode, cost?: RiskCost): number {
  return cost ? (cost.weight * (n.verdict?.risk ?? 0)) / cost.threshold : 0;
}

/** Per-metre cost of a leaf in the fallback search; Infinity where it may not go. */
export function fallbackWeight(n: QuadNode, rule: PassRule, cost?: RiskCost): number {
  if (n.state === "free") {
    return 1 + riskCost(n, cost);
  }
  const v = n.verdict;
  if (
    (n.state !== "blocked" && n.state !== "unverified" && n.state !== "marginal") ||
    !v ||
    !reviewable(v, rule)
  ) {
    return Infinity;
  }
  return (
    1 +
    RISK_WEIGHT * v.risk +
    (v.status === "unverified" ? UNVERIFIED_WEIGHT : 0) +
    riskCost(n, cost)
  );
}

/**
 * Per-metre cost of a leaf in the strict search: free water 1; a smallest square the check
 * marks marginal, which a strict plan accepts, at the same risk cost as the fallback, so the
 * route crosses as little of it as it can, unless its flags close it (`crossable`); Infinity
 * elsewhere. Each with its risk cost under `cost`.
 */
export function strictWeight(n: QuadNode, cost?: RiskCost): number {
  if (n.state === "free") {
    return 1 + riskCost(n, cost);
  }
  return n.state === "marginal" && n.verdict && crossable(n.verdict)
    ? 1 + RISK_WEIGHT * n.verdict.risk + riskCost(n, cost)
    : Infinity;
}

/**
 * A shortcut that does not pass may replace path points i..j only when every piece of
 * the path between them already crosses a square the check does not pass, `allowed`
 * takes the shortcut's verdict (the fallback: only water it may cross, so never land,
 * uncharted water or a leg too long to check; the strict search: marginal), and it is no
 * riskier than the riskiest of those squares, and over what the chart does not state only where
 * one of them is: pulling straightens a risky stretch within itself and never draws passing
 * water into it, nor undoes a way round an obstruction of unknown depth.
 */
export function riskyShortcut(
  tree: QuadTree,
  path: readonly LonLat[],
  allowed: (v: Verdict) => boolean
): Shortcut {
  const crossed = path.slice(1).map((b, k) => {
    const a = path[k] as LonLat;
    const [ax, ay] = tree.units(a);
    const [bx, by] = tree.units(b);
    const leaf = tree.leafAt((ax + bx) / 2, (ay + by) / 2);
    // A search piece runs within one square, from its entry to its centre and on; a piece
    // that leaves it, such as a checked leg joining an end, passed its own check, so it is
    // not risky, and nor is a free square's piece, whatever its verdict's own risk.
    const inside = (x: number, y: number): boolean =>
      !!leaf &&
      x >= leaf.x - 1e-6 &&
      x <= leaf.x + leaf.size + 1e-6 &&
      y >= leaf.y - 1e-6 &&
      y <= leaf.y + leaf.size + 1e-6;
    return leaf?.state !== "free" && inside(ax, ay) && inside(bx, by) ? leaf?.verdict : undefined;
  });
  return (v, i, j) => {
    const span = crossed.slice(i, j).filter((s) => s !== undefined);
    return (
      allowed(v) &&
      span.length === j - i &&
      v.risk <= Math.max(...span.map((s) => s.risk)) &&
      (!unstated(v) || span.some(unstated))
    );
  };
}

/**
 * Per-metre cost of a leg with verdict `v`, as the search would price water with that verdict:
 * passing water at its risk cost; the strict search's marginal water, or the fallback's
 * reviewable water, at the fallback's risk weight too; Infinity where neither may go.
 */
export function verdictWeight(
  v: Verdict,
  rule: PassRule,
  how: { fallback: boolean; cost?: RiskCost }
): number {
  const extra = how.cost ? (how.cost.weight * v.risk) / how.cost.threshold : 0;
  if (passes(v, rule)) {
    return 1 + extra;
  }
  const may = how.fallback ? reviewable(v, rule) : v.status === "marginal" && crossable(v);
  if (!may) {
    return Infinity;
  }
  return 1 + RISK_WEIGHT * v.risk + (v.status === "unverified" ? UNVERIFIED_WEIGHT : 0) + extra;
}

/**
 * With a risk cost or preference lines, a shortcut may replace path points i..j only when,
 * priced at its own verdict (`verdictWeight`; a leg's risk is its worst point, so the price is pessimistic), it
 * costs no more than the path between them at its squares' weights, and of those the one whose
 * cost with the path's on to its end is lowest: pulling straightens the route the search found
 * without undoing what it paid to keep from the margin. A piece whose
 * square the search's weight does not price, such as a checked leg joining an end, is priced
 * as free water at its square's risk. `joins` prices what the route pays where two legs meet
 * (narrow water entered there, `search/narrow.ts` `entersAt`), on the path and the shortcut
 * alike.
 */
export function costShortcut(
  tree: QuadTree,
  path: readonly LonLat[],
  weight: (n: QuadNode) => number,
  priced: (v: Verdict, a: LonLat, b: LonLat) => number,
  cost?: RiskCost,
  joins?: (prev: LonLat, at: LonLat, next: LonLat) => number
): Priced {
  const join = joins ?? (() => 0);
  // What the path pays at its waypoint k, where its legs k-1 and k meet.
  const at = (k: number): number =>
    k >= 1 && k + 1 < path.length
      ? join(path[k - 1] as LonLat, path[k] as LonLat, path[k + 1] as LonLat)
      : 0;
  const sums = [0];
  path.slice(1).forEach((b, k) => {
    const a = path[k] as LonLat;
    const [ax, ay] = tree.units(a);
    const [bx, by] = tree.units(b);
    const leaf = tree.leafAt((ax + bx) / 2, (ay + by) / 2);
    const w = leaf ? weight(leaf) : Infinity;
    const per = Number.isFinite(w) ? w : 1 + (leaf ? riskCost(leaf, cost) : 0);
    sums.push((sums[k] as number) + haversine(a, b) * per + at(k));
  });
  const total = sums[sums.length - 1] as number;
  // Pulling asks `accept` and then `score` of the same shortcut: priced once.
  let last: { v: Verdict; i: number; j: number; from?: LonLat; price: number } | undefined;
  /**
   * The shortcut path[i]–path[j] with its joins: at path[i], from `from`, the route's last kept
   * waypoint before it (the path's own when pulling keeps it); at path[j], on along the path.
   */
  const own = (v: Verdict, i: number, j: number, from?: LonLat): number => {
    if (last?.v === v && last.i === i && last.j === j && last.from === from) {
      return last.price;
    }
    const a = path[i] as LonLat;
    const b = path[j] as LonLat;
    const after = path[j + 1];
    const atJoins = (from ? join(from, a, b) : 0) + (after ? join(a, b, after) : 0);
    const price = haversine(a, b) * priced(v, a, b) + atJoins;
    last = { v, i, j, ...(from && { from }), price };
    return price;
  };
  // The path between the same two points, joins at both included as the shortcut's are.
  const between = (i: number, j: number, from?: LonLat): number =>
    (sums[j] as number) -
    (sums[i] as number) -
    at(i) +
    (from ? join(from, path[i] as LonLat, path[i + 1] as LonLat) : 0) +
    at(j);
  return {
    accept: (v, i, j, from) => {
      const before = from ?? path[i - 1];
      return own(v, i, j, before) <= between(i, j, before) + 1e-6;
    },
    score: (v, i, j, from) => {
      const before = from ?? path[i - 1];
      return own(v, i, j, before) + total - (sums[j] as number) - at(j);
    }
  };
}
