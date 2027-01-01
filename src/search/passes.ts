import type { Verdict } from "../oracle/contract";

/**
 * Which verdicts the search may plan through (plan §4.1). `ok` always. Also an `unverified`
 * verdict whose every flag is listed in `accept`, or is `LEVEL_UNKNOWN`, and whose risk is
 * below `probability`: water the chart scores as passable but the route check cannot verify
 * for a listed reason, such as data marked not for navigation, or because no water level is
 * known there. The route check still decides each leg's status, so a route through such water
 * comes back `unverified`, never `ok` (AGENTS.md invariant 2).
 */
export interface PassRule {
  accept: readonly string[];
  probability: number;
  /**
   * The route is for the tide gate to time (`plan/gated.ts`): its fallback crosses only water
   * a tide may open, not what the chart does not state (`unstated` in `fallback.ts`).
   */
  toTime?: boolean;
}

/** Flags a request may accept: the source is not for navigation, the water is charted. */
export const ACCEPTABLE_FLAGS = ["NOT_FOR_NAVIGATION"] as const;

export const OK_ONLY: PassRule = { accept: [], probability: 0 };

/**
 * Flags that describe the water and never leave a verdict unverified: an `ok` verdict carries
 * them too. An `unverified` one passes on its other flags alone (signalk-underkeel's swept or
 * dredged fairway in a cell not for navigation reads `DREDGED`, `NOT_FOR_NAVIGATION`).
 */
export const DESCRIBES: ReadonlySet<string> = new Set([
  "SWEPT",
  "DREDGED",
  "LIVECHART_ADJUSTED",
  "FAIRWAY_GAP",
  "TRAFFIC_LANE",
  "CLEARANCE_RISE_ASSUMED",
  "ENTRY_RESTRICTED",
  "AREA_TO_BE_AVOIDED"
]);

/**
 * The flag of a verdict taken at chart datum because no water level is known where it lies
 * (signalk-underkeel's fallback, σ 0.3 m). The search plans through it whatever a request
 * accepts (decision, 2026-12-03): a route can be planned anywhere, at the area's water level
 * where there is one and at chart datum where there is none. The route check marks each such leg
 * `unverified` with this flag, so the route says that its water level is not known.
 */
export const LEVEL_UNKNOWN = "WATER_LEVEL_FALLBACK";

export function passes(v: Verdict, rule: PassRule): boolean {
  if (v.status === "ok") {
    return true;
  }
  const causes = v.flags.filter((f) => !DESCRIBES.has(f));
  return (
    v.status === "unverified" &&
    causes.length > 0 &&
    causes.every((f) => f === LEVEL_UNKNOWN || rule.accept.includes(f)) &&
    v.risk < rule.probability
  );
}
