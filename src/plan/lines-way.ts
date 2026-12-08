import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { Session, Verdict } from "../oracle/contract";
import { settledCheck } from "../search/field";
import type { PassRule } from "../search/passes";
import { pull } from "../search/pull";
import { strictRule, tautWithin } from "../search/taut";
import { fairwayRoute, LINE_GRAPHS } from "./fairway";
import { LineMemo } from "./line-base";
import { checkLeg, tooLongForOneLeg } from "./search";
import type { Stage } from "./stages";

/**
 * The way along the charted lines a main search starts from (`narrows.ts`), and how a strict
 * pass checks a leg.
 */

/**
 * With preference lines, the way along the lines replaces a strict route the search found only
 * when it is shorter by more than this share: within it the search's route stands, kept to
 * starboard of a two-way line as preference lines keep it, where the lines' own way runs on them.
 * Without them the shorter stands.
 */
const FAIRWAY_GAIN = 0.1;

/**
 * How far from the lines an end of the way along them may lie, metres: an end out of a harbour
 * or off a fairway is joined to the nearest points of the lines within it, each joining leg
 * checked as every other leg is, so one crossing land is not taken.
 */
const LINE_REACH = 2000;

/**
 * A leg's check for the strict passes here, which read no more of a verdict than whether
 * `rule` passes it: settled on the session's raster where that says (`search/field.ts`), else
 * the route check's. A leg too long to check as one is `checkLeg`'s, never the raster's.
 */
export function settled(s: Session, rule: PassRule): (p: LonLat, q: LonLat) => Verdict {
  const exact = (p: LonLat, q: LonLat): Verdict => checkLeg(s, p, q);
  const field = settledCheck(s, rule, exact);
  return (p, q) => (tooLongForOneLeg(s, p, q) ? exact(p, q) : field(p, q));
}

export const lengthOf = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((sum, p, i) => sum + haversine(c[i] as LonLat, p), 0);

/**
 * The way along the charted lines (`fairway.ts`), every leg passing, pulled straight and its
 * corners cut as far as the water lets it (`search/taut.ts`): a swept fairway narrower than the
 * search's squares. None when no lines join the ends, no way along them passes, or the work ran
 * out.
 */
export async function fairwayCandidate(
  s: Session,
  ends: [LonLat, LonLat],
  c: { st: Stage; maxWork: number }
): Promise<LonLat[] | undefined> {
  const exhausted = (): boolean => s.work() >= c.maxWork;
  const lines = c.st.lines ?? new LineMemo();
  // Each graph of the lines in turn (`LINE_GRAPHS`): the shortest way along the lines is not
  // always the shortest once drawn, since the band the route is refined in later (`refined`)
  // follows the way it is given, so a way an earlier graph gives stays as it was.
  let f: LonLat[] | undefined;
  for (const how of LINE_GRAPHS) {
    f = fairwayRoute(s, ends, {
      rule: c.st.rule,
      draft: c.st.opts.preferDraft,
      reach: Math.max(c.st.opts.accessMetres, LINE_REACH),
      exhausted,
      ...how,
      lines
    });
    if (f || exhausted()) {
      break;
    }
  }
  if (!f || exhausted()) {
    return undefined;
  }
  const check = settled(s, c.st.rule);
  const pulled = await pull(f, check, { exhausted, pause: () => s.pause() }, c.st.rule);
  // The lines turn where they meet: their corners cut, as far as the water lets the route.
  return pulled === "work"
    ? f
    : tautWithin(pulled, check, { session: s, maxWork: c.maxWork }, strictRule(c.st.rule));
}

/**
 * How much longer than the lines' way the search's may be and still stand: not at all, the
 * shorter stands, but with preference lines FAIRWAY_GAIN, so a route kept to starboard of a
 * two-way line stays where the lines' own way runs on it.
 */
export const slack = (st: Stage): number => (st.opts.preferLines ? 1 / (1 - FAIRWAY_GAIN) : 1);
