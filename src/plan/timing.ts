import type { LonLat } from "../foundation/geo";
import { haversine, wrapLon } from "../foundation/geo";
import { TupleMap } from "../foundation/tuple-map";
import type {
  PlanningApiV1,
  Session,
  SessionParams,
  SessionResult,
  Verdict,
  Window
} from "../oracle/contract";
import { berthable, crossable } from "../search/fallback";
import { rasterOf } from "../search/field";
import type { PassRule } from "../search/passes";
import type { Leg } from "./gate";
import { legsOf } from "./gate";
import { strictMode } from "./modes";
import type { Part } from "./stages";

/**
 * The route passable now (plan §4.3, R3d): the search asks about each square and leg at the
 * water of the time the boat can be there, not at the lowest water of the whole trip.
 *
 * On any route at most `reach` metres long, the boat is at a point p no earlier than it could
 * sail the straight line from the start to p, and no later than the latest departure plus the
 * route less the straight line from p to the destination: whatever the route, the rest of it is
 * at least that line. String pulling only shortens a route, so it keeps every point inside
 * those bounds. A square or leg is asked about the water over that window alone, which lies
 * within the trip's, so it passes wherever the trip-wide question passed it, and more often.
 * The bounds widen by `slack` to a boat as fast and as slow as `speedRange` allows.
 */
export interface Timing {
  from: LonLat;
  to: LonLat;
  /** The departure, and the latest one the request may wait for, epoch ms. */
  departure: number;
  latest: number;
  /** m/s. */
  speed: number;
  /** The longest route the windows hold for, metres. */
  reach: number;
  slack: number;
  /** The session's own window: no window asked for reaches past it. */
  whole: Window;
}

const MINUTE = 60_000;

/**
 * `t` to the minute on the grid from `origin`, down (`Math.floor`) or up (`Math.ceil`). The
 * windows of a plan are on the minute grid from its departure, as the gate's slots are on the
 * 15-minute grid from it (`gate.ts`): one the clock's minutes ruled reached before a departure
 * not on a whole minute, which signalk-underkeel 0.15.0 refuses, and gave a request other
 * windows, verdicts and work for the second it was made at, the water the same.
 */
const toMinute = (t: number, origin: number, round: (x: number) => number): number =>
  origin + round((t - origin) / MINUTE) * MINUTE;

/**
 * The fastest and the slowest a boat at `speed` may sail with `slack`: `speed` × (1 + `slack`)
 * and `speed` / (1 + `slack`), so a leg takes from 1 / (1 + `slack`) to (1 + `slack`) times its
 * time at `speed`. The range is not symmetric in speed: 0.2 allows 20 % faster, 16.7 % slower.
 */
export function speedRange(speed: number, slack: number): { fast: number; slow: number } {
  return { fast: speed * (1 + slack), slow: speed / (1 + slack) };
}

/** `speedRange` in words, as the README and the plan state it: "16.7 % slower to 20 % faster". */
export function speedRangeText(slack: number): string {
  const percent = (share: number): string => String(Number((100 * share).toFixed(1)));
  return `${percent(1 - 1 / (1 + slack))} % slower to ${percent(slack)} % faster`;
}

/** The point of the box sw–ne nearest `p`; a box across the antimeridian has none. */
function nearestIn(p: LonLat, sw: LonLat, ne: LonLat): LonLat | undefined {
  if (sw[0] > ne[0]) {
    return undefined;
  }
  return [Math.min(Math.max(p[0], sw[0]), ne[0]), Math.min(Math.max(p[1], sw[1]), ne[1])];
}

/**
 * The window the boat can be in the box sw–ne in, `margin` metres about it, on a route of at
 * most `t.reach`; the session's whole window when the box lies beyond that reach.
 */
export function arrivalWindow(t: Timing, sw: LonLat, ne: LonLat, margin: number): Window {
  const nearFrom = nearestIn(t.from, sw, ne);
  const nearTo = nearestIn(t.to, sw, ne);
  if (!nearFrom || !nearTo) {
    return t.whole;
  }
  const fromStart = Math.max(0, haversine(t.from, nearFrom) - margin);
  const toEnd = Math.max(0, haversine(t.to, nearTo) - margin);
  const { fast, slow } = speedRange(t.speed, t.slack);
  const start = t.departure + (fromStart / fast) * 1000;
  const end = t.latest + ((t.reach - toEnd) / slow) * 1000;
  if (end <= start) {
    // No route within the reach passes here: the trip's own question, as before.
    return t.whole;
  }
  const w = {
    start: Math.max(t.whole.start, toMinute(start, t.departure, Math.floor)),
    end: Math.min(t.whole.end, toMinute(end, t.departure, Math.ceil))
  };
  // Clamped to the session's window, a box the boat reaches only after it ends (a short trip at
  // a low speed) gave a reversed window, which signalk-underkeel refuses (2026-12-07): the
  // session's whole window, as for a box beyond the reach.
  if (!(Number.isFinite(w.start) && Number.isFinite(w.end) && w.start <= w.end)) {
    return t.whole;
  }
  return w;
}

const boundsOf = (a: LonLat, b: LonLat): [LonLat, LonLat] => [
  [Math.min(a[0], b[0]), Math.min(a[1], b[1])],
  [Math.max(a[0], b[0]), Math.max(a[1], b[1])]
];

/**
 * Whether the water at another time could change `v`: water the check does not pass, or passes
 * only at some risk, for its depth alone (or a bridge's clearance), with no flag a water level
 * leaves as it is, such as land, no chart or a closed area.
 */
export const waterBound = (v: Verdict): boolean =>
  (v.status !== "ok" || v.risk > 0) &&
  crossable({ flags: v.flags.filter((f) => f !== "AIR_DRAFT") });

/**
 * What timed sessions met: how many verdicts another time's water could change, and each
 * question's verdict and the window it was asked at, by the question (a box or a leg, the
 * corridor's half-width and its two points). A later search of the same request answers from it
 * (`reusable`): its sessions differ only in their corridor, which the key holds, and their whole
 * window, which reaches a verdict only as the window it was asked at.
 */
export interface Met {
  waterBound: number;
  known: TupleMap<Asked>;
}

interface Asked {
  v: Verdict;
  w: Window;
}

export const newMet = (): Met => ({ waterBound: 0, known: new TupleMap(6) });

/**
 * Whether a verdict met at `a.w` answers the same question at `w`: at the same window it is the
 * same verdict; within it, a verdict no water changes holds (water that passed over a window
 * passes over any part of it, and land stays land).
 */
export const reusable = (a: Asked, w: Window): boolean =>
  (a.w.start === w.start && a.w.end === w.end) ||
  (a.w.start <= w.start && w.end <= a.w.end && !waterBound(a.v));

const BOX = 0;
const LEG = 1;

/** The question's key, set in `known`. */
function ask(known: TupleMap<Asked>, kind: number, r: number, a: LonLat, b: LonLat): void {
  const key = known.key;
  key[0] = kind;
  key[1] = r;
  key[2] = a[0];
  key[3] = a[1];
  key[4] = b[0];
  key[5] = b[1];
}

/**
 * `s` asking each box and leg it is not given a window for at its arrival window under `t`,
 * recording in `met` what it was told or reused, and answering from `reuse` a question one of
 * them holds a `reusable` verdict for.
 */
export function timedSession(
  s: Session,
  t: Timing,
  met?: Met,
  reuse: readonly Met[] = []
): Session {
  const r = s.halfWidth;
  const asked = (kind: number, a: LonLat, b: LonLat, w: Window, fresh: () => Verdict): Verdict => {
    let v: Verdict | undefined;
    for (const m of reuse) {
      ask(m.known, kind, r, a, b);
      const held = m.known.get();
      if (held && reusable(held, w)) {
        v = held.v;
        break;
      }
    }
    v ??= fresh();
    if (met) {
      ask(met.known, kind, r, a, b);
      met.known.set({ v, w });
      if (waterBound(v)) {
        met.waterBound++;
      }
    }
    return v;
  };
  const legWindow = (a: LonLat, b: LonLat): Window => arrivalWindow(t, ...boundsOf(a, b), r);
  return {
    halfWidth: r,
    box: (sw, ne, window) => {
      if (window) {
        return s.box(sw, ne, window);
      }
      const w = arrivalWindow(t, sw, ne, r);
      return asked(BOX, sw, ne, w, () => s.box(sw, ne, w));
    },
    segment: (a, b, window) => {
      if (window) {
        return s.segment(a, b, window);
      }
      const w = legWindow(a, b);
      return asked(LEG, a, b, w, () => s.segment(a, b, w));
    },
    ...(s.objects && { objects: s.objects.bind(s) }),
    // The raster is the session's own, over its whole window: a cell that passes there passes
    // over any arrival window within it.
    ...rasterOf(s),
    work: () => s.work(),
    pause: () => s.pause(),
    ...(s.within && { within: s.within })
  };
}

/** The longest piece of a leg `passesAtOwnTiming` checks on its own, metres. */
export const OWN_PIECE = 500;

/** The point a fraction `f` of the way from a to b as the leg is drawn: lon and lat in proportion. */
const pointAlong = (a: LonLat, b: LonLat, f: number): LonLat => [
  wrapLon(a[0] + wrapLon(b[0] - a[0]) * f),
  a[1] + (b[1] - a[1]) * f
];

/** Steps of the drawn leg `cutEvenly` measures it in, per piece. */
const MEASURE_STEPS = 8;

/**
 * The leg a–b as drawn, cut into `n` pieces of one length along it: their n + 1 points, and the
 * distance along the pieces to each point, metres. Equal steps of longitude and latitude are not
 * equal distances: the east–west part of a degree shrinks toward the pole, so on a diagonal leg
 * pieces cut at equal fractions differ in length and the late ones were sailed past the windows
 * timed by fraction (CodeRabbit on PR #50, 2026-12-08). The distances are the pieces' own, as
 * the route of them is measured, so a window timed from them holds the boat on them.
 */
export function cutEvenly(a: LonLat, b: LonLat, n: number): { points: LonLat[]; along: number[] } {
  const m = Math.max(1, n) * MEASURE_STEPS;
  const measured = [0];
  for (let j = 1; j <= m; j++) {
    const step = haversine(pointAlong(a, b, (j - 1) / m), pointAlong(a, b, j / m));
    measured.push((measured[j - 1] as number) + step);
  }
  const total = measured[m] as number;
  const points: LonLat[] = [a];
  let j = 0;
  for (let k = 1; k < n; k++) {
    const target = (total * k) / n;
    while (j < m - 1 && (measured[j + 1] as number) < target) {
      j++;
    }
    const lo = measured[j] as number;
    const span = (measured[j + 1] as number) - lo;
    points.push(pointAlong(a, b, (j + (span > 0 ? (target - lo) / span : 0)) / m));
  }
  points.push(b);
  const along = [0];
  for (let k = 1; k < points.length; k++) {
    along.push((along[k - 1] as number) + haversine(points[k - 1] as LonLat, points[k] as LonLat));
  }
  return { points, along };
}

/** How many pieces of at most OWN_PIECE metres along it `passesAtOwnTiming` cuts the leg a–b in. */
const piecesFor = (a: LonLat, b: LonLat): number => {
  const drawn = cutEvenly(a, b, 1).along[1] as number;
  return Math.ceil(drawn / OWN_PIECE);
};

/**
 * Per leg, its pieces should it be cut (none for a berth leg or a short one), and how much later
 * than by the legs alone the boat ends it, at most, were every leg before it cut (`ms` the time
 * a distance takes): the pieces of a cut leg are a little longer than the leg.
 */
function cutsOf(
  legs: readonly Leg[],
  ms: (metres: number) => number
): { cuts: (ReturnType<typeof cutEvenly> | undefined)[]; later: number[] } {
  const cuts = legs.map((l) => {
    const n = piecesFor(l.a, l.b);
    return l.berth === true || n < 2 ? undefined : cutEvenly(l.a, l.b, n);
  });
  const later: number[] = [];
  let ahead = 0;
  cuts.forEach((cut, i) => {
    later.push(ahead);
    const leg = legs[i] as Leg;
    const along = cut ? ms(cut.along[cut.along.length - 1] as number) : 0;
    ahead += Math.max(0, along - (leg.to - leg.from));
  });
  return { cuts, later };
}

/**
 * Whether every leg of `parts` passes over the window the boat sails it in on this route, leaving
 * at `c.departure` (plan §4.3 R3d, decision 2026-12-08): from the distance sailed to the leg's
 * start at `c.speed` × (1 + `c.slack`) to the distance to its end at `c.speed` / (1 + `c.slack`),
 * to the minute, held as the proof holds it (`refusal`): strictly, a berth leg to `berthable`.
 * A leg that fails over its whole window is asked again in pieces of at most OWN_PIECE metres
 * (`cutEvenly`), each over its own, timed by the distance along the pieces to its ends, and passes
 * when every piece does: a long leg's window reaches from a bar at its start to the time the boat
 * ends the leg. The parts are returned with those pieces as legs, so the proof checks each leg
 * over a window within the one it passed at. A cut leg is sailed along its pieces, which may be a
 * little longer than the leg: each leg's window ends as late as every leg before it, cut, makes
 * the boat, so it holds whichever were. A window past the
 * session's end does not pass, nor does any leg once the work reaches `maxWork`, which the
 * ladder answers as its work limit, not as a leg that fails (`now.ts`). One session
 * per corridor, `params` with the part's `xteLimit`.
 */
export async function passesAtOwnTiming(
  api: PlanningApiV1,
  params: SessionParams,
  parts: readonly Part[],
  c: { departure: number; speed: number; slack: number; rule: PassRule; signal: AbortSignal },
  maxWork: number
): Promise<SessionResult<{ passes: boolean; parts: Part[]; work: number }>> {
  // A time at `c.speed` over `scale` is the fastest boat's, times `scale` the slowest's
  // (`speedRange`).
  const scale = 1 + c.slack;
  const legs = legsOf(parts, c.speed);
  const joins = strictMode(c.rule).joins;
  // Per leg, the pieces it is offered in: 1, whole.
  const pieces = legs.map(() => 1);
  const ms = (metres: number): number => (metres / c.speed) * 1000;
  const { cuts, later } = cutsOf(legs, ms);
  const window = (from: number, to: number): Window => ({
    start: toMinute(c.departure + from / scale, c.departure, Math.floor),
    end: toMinute(c.departure + to * scale, c.departure, Math.ceil)
  });
  let work = 0;
  for (const xte of new Set(legs.map((l) => l.xteLimit))) {
    const own = { ...params, ...(xte !== undefined && { xteLimit: xte }) };
    let spent = 0;
    const r = await api.session(own, c.signal, (s) => {
      try {
        const passes = (a: LonLat, b: LonLat, w: Window, berth: boolean): boolean => {
          if (work + s.work() >= maxWork || w.end > params.until) {
            return false;
          }
          const v = s.segment(a, b, w);
          return berth ? berthable(v) : joins(v);
        };
        const through = legs.every((leg, i) => {
          if (leg.xteLimit !== xte) {
            return true;
          }
          const ahead = later[i] as number;
          if (passes(leg.a, leg.b, window(leg.from, leg.to + ahead), leg.berth === true)) {
            return true;
          }
          const cut = cuts[i];
          if (!cut) {
            return false;
          }
          const { points, along } = cut;
          pieces[i] = points.length - 1;
          for (let k = 0; k + 1 < points.length; k++) {
            const w = window(
              leg.from + ms(along[k] as number),
              leg.from + ms(along[k + 1] as number) + ahead
            );
            if (!passes(points[k] as LonLat, points[k + 1] as LonLat, w, false)) {
              return false;
            }
          }
          return true;
        });
        return Promise.resolve(through);
      } finally {
        spent = s.work();
      }
    });
    work += spent;
    if (!r.ok) {
      return r;
    }
    if (!r.value) {
      return { ok: true, value: { passes: false, parts: [...parts], work } };
    }
  }
  return { ok: true, value: { passes: true, parts: inPieces(parts, pieces), work } };
}

/** `parts` with leg i (counted over all parts) cut into `pieces[i]` legs (`cutEvenly`). */
function inPieces(parts: readonly Part[], pieces: readonly number[]): Part[] {
  let i = 0;
  return parts.map((p) => {
    const c = p.coordinates;
    const coordinates: LonLat[] = [c[0] as LonLat];
    for (let j = 1; j < c.length; j++) {
      const [a, b] = [c[j - 1] as LonLat, c[j] as LonLat];
      const n = pieces[i++] ?? 1;
      coordinates.push(...cutEvenly(a, b, n).points.slice(1));
    }
    return { ...p, coordinates };
  });
}

/** `api` whose sessions are timed by `t` (with the session's own window as its whole). */
export function timedApi(
  api: PlanningApiV1,
  t: Omit<Timing, "whole">,
  met?: Met,
  reuse: readonly Met[] = []
): PlanningApiV1 {
  return {
    version: 1,
    provider: api.provider,
    ...(api.features && { features: api.features }),
    unavailable: () => api.unavailable(),
    coverage: () => api.coverage(),
    defaults: () => api.defaults(),
    session: (params, signal, job, scope) =>
      api.session(
        params,
        signal,
        (s) =>
          job(
            timedSession(
              s,
              { ...t, whole: { start: params.departure, end: params.until } },
              met,
              reuse
            )
          ),
        scope
      ),
    routeCheck: (body, signal) => api.routeCheck(body, signal)
  };
}
