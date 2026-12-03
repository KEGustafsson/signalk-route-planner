import type { ChartObject } from "../oracle/contract";

/**
 * Whether a line is laid out for a boat of `draft` (plan §4.4, decision 2026-12-03): its design
 * draft takes it, or, where it states none, the depth it is swept to does; a line stating neither,
 * or a request with no draft, takes any boat. It only chooses the lines a plan keeps to or
 * follows: every leg along one is still proved by the route check, so a deeper draft never keeps
 * to a line a shallower one would not (invariant 3).
 */
export function laidOutFor(o: Pick<ChartObject, "designDraft" | "depth">, draft?: number): boolean {
  if (draft === undefined) {
    return true;
  }
  if (o.designDraft !== undefined) {
    return o.designDraft >= draft;
  }
  return o.depth === undefined || o.depth >= draft;
}
