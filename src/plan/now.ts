import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import { fallen } from "./choice";
import { lookedCloser } from "./closer";
import type { Staged } from "./stages";
import { stages } from "./stages";
import { WORK_LIMIT } from "./search";
import { joined } from "./proof";
import type { Met } from "./timing";
import { newMet, passesAtOwnTiming, timedApi } from "./timing";
import type { SessionResult } from "../oracle/contract";

type Stage = Parameters<typeof stages>[0];

/** Whether the offered route holds as the boat may meet the water anywhere in the verdict window, or only at its own timing. */
export type Holds = "trip" | "now";

const lengthOf = (points: readonly LonLat[]): number =>
  points.slice(1).reduce((s, b, i) => s + haversine(points[i] as LonLat, b), 0);

const AT_ITS_TIMING = "also at the water the boat meets on the way at its speed from the departure";

interface Trip {
  from: LonLat;
  to: LonLat;
  departure: number;
  latestDeparture?: number;
  speed: number;
  xteLimit?: number;
}

/**
 * A strict search at `reach`; `bounded`, under the reach at the mode's costs, else the shortest
 * route up to the trip's reach (`tighter`).
 */
type Run = (reach: number, maxWork: number, bounded: boolean) => Promise<Staged>;
type Refused = Extract<Staged, { refusal: unknown }>;

/**
 * The stages (plan §4.1) asked about each square at the time the boat can be there
 * (`timing.ts`, plan §4.3 R3d). First at the trip's reach, the verdict window's: its route holds
 * however the boat keeps to its timing, and it passes wherever the trip-wide question did. When
 * it finds none, not for want of work, again at a reach near the straight distance: a route
 * found there is kept only when it is no longer than that reach, for which its windows hold, else
 * asked again at the length of the shortest route there, until a route fits its reach, the reach
 * is the trip's, or the work is spent (`tighter`). A tighter reach gives each square a window within the wider one's,
 * so a route the wider search finds passes in the tighter one too: refused there, none is
 * passable now. A request that may wait (`latestDeparture` after the departure) has the gate
 * time its route instead; one whose latest departure is its departure waits for nothing.
 *
 * `reuse` is what earlier searches of the same request met, answered from as `timing.ts`
 * `reusable` allows; the verdicts the first search met are returned as `met`, for later ones.
 */
export async function nowStages(
  st: Stage,
  input: Trip,
  window: number,
  reuse: readonly Met[] = []
): Promise<{ found: Staged; holds: Holds; met: Met }> {
  const timing = {
    from: input.from,
    to: input.to,
    departure: input.departure,
    latest: Math.max(input.departure, input.latestDeparture ?? input.departure),
    speed: input.speed,
    slack: st.opts.timingSlack
  };
  // Each search answers from what it and the searches before it met, and records what it meets:
  // its stages ask again what an earlier stage's session asked (a harbour stage's fallback pass
  // the strict one's squares).
  const known: Met[] = [...reuse];
  const tripReach = (window / 1000) * input.speed;
  const search = (
    met: Met,
    strict: boolean,
    reach: number,
    maxWork: number,
    bounded = false
  ): Promise<Staged> => {
    const api = timedApi(st.api, { ...timing, reach }, met, [met, ...known]);
    known.push(met);
    const bounds = bounded && { lengthBound: reach, plainBound: tripReach };
    return stages(
      // The searches at the boat's own timing look for a route that passes, never a fallback.
      { ...st, ...(strict && { fallback: false }), api, opts: { ...st.opts, maxWork, ...bounds } },
      input.from,
      input.to,
      input.xteLimit
    );
  };
  const strictRun: Run = (reach, maxWork, bounded) =>
    search(newMet(), true, reach, maxWork, bounded);
  const own: Own = (route, maxWork) =>
    passesAtOwnTiming(
      st.api,
      st.params,
      route.parts,
      {
        departure: input.departure,
        speed: input.speed,
        slack: st.opts.timingSlack,
        rule: st.rule,
        signal: st.signal
      },
      maxWork
    );
  const met = newMet();
  const first = await search(met, false, tripReach, st.opts.maxWork);
  const ladder = async (p: Promise<{ found: Staged; holds: Holds }>) => ({ ...(await p), met });
  if ("error" in first) {
    return { found: first, holds: "trip", met };
  }
  const fell = first.ok && fallen(first.parts);
  if (first.ok && !fell) {
    return { found: first, holds: "trip", met };
  }
  // A request that may wait for the tide has the gate time it (plan §4.3, R3a).
  if ((!first.ok && first.refusal.reason === WORK_LIMIT) || mayWait(input)) {
    return { found: first, holds: fell ? "now" : "trip", met };
  }
  // A fallback route holds nowhere in the window for certain: the last resort, after the
  // searches at the boat's own timing. It is asked about as the first search asked.
  const resort: Resort = async (route) => {
    const api = timedApi(st.api, { ...timing, reach: tripReach }, met, known);
    const found = await lookedCloser({ ...st, api }, route, input.xteLimit);
    return { found, holds: found.ok && !fallen(found.parts) ? "trip" : "now" };
  };
  // Asked again only when some water it met could pass at another time: land stays land.
  if (met.waterBound === 0) {
    return first.ok ? ladder(resort(first)) : { found: first, holds: "trip", met };
  }
  const d = haversine(input.from, input.to);
  const reach = Math.max(st.opts.nowReach * d, d + 2 * st.opts.accessMetres);
  const r = { reach, tripReach, maxWork: st.opts.maxWork, own };
  if (!first.ok) {
    return ladder(tighter(strictRun, first, r));
  }
  return ladder(afterFallback(strictRun, first, r, resort));
}

/** Whether the trip may wait for the tide: a latest departure after its departure. */
export const mayWait = (t: { departure: number; latestDeparture?: number }): boolean =>
  t.latestDeparture !== undefined && t.latestDeparture > t.departure;

/** A fallback's route as it is offered, holding only at its departure while it is one. */
type Resort = (route: Found) => Promise<{ found: Staged; holds: Holds }>;

/**
 * After a fallback route, the strict searches at the boat's own timing: their route if they find
 * one, else the fallback (`resort`). A strict search cut short says why, never offers the
 * fallback in its place: a route at the boat's timing may have been past its work.
 */
async function afterFallback(
  run: Run,
  first: Found,
  r: Ladder,
  resort: Resort
): Promise<{ found: Staged; holds: Holds }> {
  const strict = await tighter(run, asRefused(first), r);
  const unfinished =
    "error" in strict.found ||
    ("refusal" in strict.found && strict.found.refusal.reason === WORK_LIMIT);
  if ("parts" in strict.found || unfinished) {
    return strict;
  }
  const work = "work" in strict.found ? strict.found.work : first.work;
  return resort({ ...first, work });
}

/** A fallback route as the refusal the strict searches start from: its work and squares. */
function asRefused(found: Extract<Staged, { ok: true }>): Refused {
  const { direct, work, squares } = found;
  return {
    ok: false,
    refusal: { ok: false, reason: "", direct, squares, unverified: 0, work },
    direct,
    work
  };
}

/**
 * The searches at reaches tighter than the trip's, after `first` found none. A route found at a
 * reach that is no longer than it fits. A longer one is not proof that none fits there: the mode's
 * costs (narrow water, lines, risk) and weighted A* may find a longer route before a shorter one
 * that passes (CodeRabbit on PR #48, 2026-12-08). So the reach is asked once more bounded by it
 * (`PlanOptions.lengthBound`): a route under it at the mode's costs, which fits; else, the bound
 * having refused every such way, A* orders by length alone up to the trip's reach (`plainBound`,
 * `SearchLimits.byLength`), and its route is the shortest that passes at this reach. A wider reach
 * only closes water (each window holds the narrower one's), so the shortest route at any reach
 * between this one and that length is no shorter: none fits there, and the next reach is that
 * length, or the first route's when it is shorter. The ladder ends on a route that fits, a reach
 * at the trip's (the first search's, which found none), a refusal, or the work spent (invariant
 * 3: more water never ends it sooner except by the work limit).
 *
 * Exact in the search's own measure of length, along its squares; a route is measured as drawn,
 * which is no longer. Where the harbour stages or the lines' way supply the route, it is the
 * shortest only among the ways they offer.
 */
async function tighter(
  run: Run,
  first: Refused,
  r: Ladder
): Promise<{ found: Staged; holds: Holds }> {
  let reach = r.reach;
  const t: Tally = { work: first.work, squares: first.refusal.squares, first };
  while (reach < r.tripReach) {
    const rung = await rungAt(run, reach, r, t);
    if ("done" in rung) {
      return rung.done;
    }
    reach = Math.min(r.tripReach, rung.next);
  }
  // Every route the tighter reaches found is longer than the trip's reach, where none passes.
  const reason = `${first.refusal.reason}, ${AT_ITS_TIMING}`;
  const { work, squares } = t;
  return {
    found: { ...first, refusal: { ...first.refusal, reason, work, squares }, work },
    holds: "trip"
  };
}

/** The work and squares the ladder has spent, from the first search's on. */
interface Tally {
  work: number;
  squares: number;
  first: Refused;
}

/**
 * Adds a step's work to the ladder's, every search's and every check's alike; the ladder's answer
 * once that reaches `maxWork`: the work limit, never a route (invariant 5). A check the limit cut
 * short reads as a leg that does not pass, and a route found on the last of the work was found by
 * a search that may have stopped short of a better one: neither is an answer (CodeRabbit on PR
 * #50, 2026-12-08).
 */
function spend(t: Tally, work: number, maxWork: number): Done | undefined {
  t.work += work;
  return t.work >= maxWork ? exhausted(t) : undefined;
}

/** The ladder's answer when its work is spent. */
const exhausted = (t: Tally): Done => ({
  done: { found: limited(t.first, t.work, t.squares), holds: "trip" }
});

type Done = { done: { found: Staged; holds: Holds } };
type Found = Extract<Staged, { ok: true }>;

/**
 * Whether a route passes at its own timing (`passesAtOwnTiming`), on at most `maxWork`; the
 * planning API's error as it came.
 */
type Own = (
  route: Found,
  maxWork: number
) => Promise<SessionResult<{ passes: boolean; parts: Found["parts"]; work: number }>>;

/** The ladder's reaches, its budget, and the check of a route at its own timing. */
interface Ladder {
  reach: number;
  tripReach: number;
  maxWork: number;
  own: Own;
}

/**
 * One reach: the ladder's answer, or the next reach to ask. A route longer than the reach is
 * offered when every leg passes at its own timing, the shortest found at this reach first
 * (decision, 2026-12-08): no later reach finds a shorter one.
 */
async function rungAt(
  run: Run,
  reach: number,
  r: Ladder,
  t: Tally
): Promise<Done | { next: number }> {
  const fits = (route: Found): Done => ({
    done: { found: { ...route, work: t.work, squares: t.squares }, holds: "now" }
  });
  const a = await asked(run, reach, r.maxWork, false, t);
  if ("done" in a) {
    return a;
  }
  if ("refused" in a) {
    return refusal(a.refused, t);
  }
  if (a.length <= reach) {
    return fits(a.route);
  }
  const b = await asked(run, reach, r.maxWork, true, t);
  if ("done" in b) {
    return b;
  }
  // Refused bounded, not for want of work: the unbounded search's route is the shortest here.
  const shortest = "refused" in b || a.length <= b.length ? a : b;
  if (shortest.length <= reach) {
    return fits(shortest.route);
  }
  const own = await ownTiming(r, shortest.route, t);
  if (own === undefined) {
    return { next: shortest.length };
  }
  return "done" in own ? own : fits(own);
}

/**
 * `route` checked at its own timing: as the proof is to check it when it passes, undefined when
 * it does not, or the ladder's answer for an error.
 */
async function ownTiming(r: Ladder, route: Found, t: Tally): Promise<Found | Done | undefined> {
  const left = r.maxWork - t.work;
  if (left <= 0) {
    return exhausted(t);
  }
  const checked = await r.own(route, left);
  if (!checked.ok) {
    return { done: { found: checked, holds: "trip" } };
  }
  const over = spend(t, checked.value.work, r.maxWork);
  if (over) {
    return over;
  }
  return checked.value.passes ? { ...route, parts: checked.value.parts } : undefined;
}

/**
 * The strict search at `reach`, `bounded` by it or not: its route and length, its refusal, or
 * the ladder's answer for an error or the work spent.
 */
async function asked(
  run: Run,
  reach: number,
  maxWork: number,
  bounded: boolean,
  t: Tally
): Promise<Done | { route: Found; length: number } | { refused: Refused }> {
  const left = maxWork - t.work;
  if (left <= 0) {
    return exhausted(t);
  }
  const again = await run(reach, left, bounded);
  if ("error" in again) {
    return { done: { found: again, holds: "trip" } };
  }
  t.squares += again.ok ? again.squares : again.refusal.squares;
  const over = spend(t, again.work, maxWork);
  // A search's own work-limit refusal says it with its own refusal.
  if (!again.ok && again.refusal.reason === WORK_LIMIT) {
    return refusal(again, t);
  }
  if (over) {
    return over;
  }
  return again.ok ? { route: again, length: lengthOf(joined(again.parts)) } : { refused: again };
}

/** A strict search's refusal as the ladder's answer: the work limit, or why, at its timing. */
function refusal(again: Refused, t: Tally): Done {
  const reason =
    again.refusal.reason === WORK_LIMIT ? WORK_LIMIT : `${again.refusal.reason}, ${AT_ITS_TIMING}`;
  const { work, squares } = t;
  return {
    done: {
      found: { ...again, refusal: { ...again.refusal, reason, work, squares }, work },
      holds: "trip"
    }
  };
}

function limited(r: Refused, work: number, squares: number): Staged {
  return { ...r, refusal: { ...r.refusal, reason: WORK_LIMIT, work, squares }, work };
}

/**
 * `first` with its reply's timing at `departure`, the one the route is proved for. A route the
 * search over the whole verdict window did not find holds only leaving then.
 */
export function retimed<T extends { base: object }>(first: T, departure: number, sure: boolean): T {
  const base = first.base as { timing?: object };
  if (base.timing === undefined) {
    return first;
  }
  const holds: Holds = "now";
  const timing = {
    ...base.timing,
    departure: new Date(departure).toISOString(),
    ...(!sure && { holds })
  };
  return { ...first, base: { ...base, timing } };
}
