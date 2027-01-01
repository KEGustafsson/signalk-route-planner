import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { Session } from "../oracle/contract";
import type { PassRule } from "../search/passes";
import { crossingRule } from "../search/taut";
import { strictMode } from "./modes";
import type { PlanOptions } from "./options";
import { same } from "./proof";
import { shapeFor } from "./region";
import type { LegState, SearchOutcome } from "./search";
import { checkLeg, searchRoute } from "./search";

/**
 * Looking closer where the way is blocked (plan §4.1 step 8). A trip's squares grow with its
 * length, and a channel narrower than they are is closed to the search: its fallback crosses what
 * lies beside. So each stretch of a fallback route that does not pass is taken as a trip of its
 * own. Where that one's squares are finer it is planned again, and the cheaper of the two ways
 * stands; the legs to and from it end there, so that what blocks it marks no more of the route.
 */

/** How much of the passing route each side of a blocked stretch belongs to it, metres. */
const REACH = 250;

/** Whether a leg passes, asked the way the route runs. */
type Passes = (a: LonLat, b: LonLat) => boolean;

/**
 * Where the stretch blocked at vertex `k` starts (`step` -1) or ends (1): the nearest point along
 * `route` with REACH metres of it that pass up to the block, or the route's end, and the vertex
 * past that point. Two blocks closer to each other than that are one stretch.
 */
function clearOf(route: readonly LonLat[], k: number, step: 1 | -1, passes: Passes) {
  let left = REACH;
  let i = k;
  for (let b = route[i + step]; b !== undefined; b = route[i + step]) {
    const a = route[i] as LonLat;
    i += step;
    const length = haversine(a, b);
    if (!(step === 1 ? passes(a, b) : passes(b, a))) {
      left = REACH;
    } else if (length > left) {
      const t = left / length;
      return { at: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] as LonLat, past: i };
    } else {
      left -= length;
    }
  }
  return { at: route[i] as LonLat, past: i + step };
}

/**
 * `o`, the outcome of the search in `s`, as it is unless a fallback's: then with what blocks it
 * looked at closer, and no fallback's any more when the way so found passes.
 */
export async function closer(
  s: Session,
  o: SearchOutcome,
  { opts, rule }: { opts: PlanOptions; rule: PassRule }
): Promise<SearchOutcome> {
  if (!o.ok || o.fallback === undefined) {
    return o;
  }
  const { joins } = strictMode(rule);
  const passes: Passes = (a, b) => joins(checkLeg(s, a, b));
  const price = (way: readonly LonLat[]): number =>
    way.slice(1).reduce((sum, b, i) => {
      const a = way[i] as LonLat;
      return sum + haversine(a, b) * crossingRule(rule).cost(checkLeg(s, a, b), a, b);
    }, 0);
  const unit = (a: LonLat, b: LonLat, by: PlanOptions): number => {
    const shape = shapeFor(a, b, s.halfWidth, by, s.within);
    return typeof shape === "string" ? Infinity : shape.unit;
  };
  // A small region, as a harbour stage's, no handover to look for, and narrow water as good as any.
  const small = { minMargin: opts.harbourMargin, harbourMetres: 0, wideMargin: 0, searchShare: 1 };
  const near = { ...opts, ...small };
  const coarse = unit(o.coordinates[0] as LonLat, o.coordinates.at(-1) as LonLat, opts);
  /** The vertices of the stretches still blocked. */
  const inside = new Set<LonLat>();
  let route = o.coordinates;
  let squares = o.squares;
  // From the end back: a stretch replaced moves no vertex before it.
  for (let end = route.length - 1; end > 0; end--) {
    if (passes(route[end - 1] as LonLat, route[end] as LonLat)) {
      continue;
    }
    const from = clearOf(route, end, -1, passes);
    const to = clearOf(route, end, 1, passes);
    let stretch = [from.at, ...route.slice(from.past + 1, to.past), to.at];
    if (unit(from.at, to.at, near) < coarse) {
      // Half the work left, so that it never takes the plan to its limit.
      const maxWork = (s.work() + opts.maxWork) / 2;
      const again = await searchRoute(s, from.at, to.at, { ...near, maxWork }, rule, true);
      squares += again.squares;
      stretch = again.ok && price(again.coordinates) < price(stretch) ? again.coordinates : stretch;
    }
    if (!stretch.slice(1).every((b, i) => passes(stretch[i] as LonLat, b))) {
      stretch.forEach((p) => inside.add(p));
    }
    // Its ends may be vertices already.
    route = [...route.slice(0, from.past + 1), ...stretch, ...route.slice(to.past)].filter(
      (p, i, all) => !same(p, all[i - 1])
    );
    end = from.past + 1;
  }
  const { fallback, ...way } = { ...o, coordinates: route, squares };
  const states = route.slice(1).map((b, i): LegState => {
    const a = route[i] as LonLat;
    return passes(a, b) ? (inside.has(a) && inside.has(b) ? "beside" : "free") : "blocked";
  });
  return { ...way, work: s.work(), ...(inside.size > 0 && { fallback, states }) };
}
