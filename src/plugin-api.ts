import type { PlanRequest } from "./api/plan-request";
import { parsePlanRequest } from "./api/plan-request";
import type { ApiProvider } from "./api/routes";
import { publicReason } from "./foundation/public-text";
import type { Bbox, PlanningApiV1, Reply } from "./oracle/contract";
import { planningApi } from "./oracle/contract";
import { isRefusal } from "./oracle/replies";
import { haversine } from "./foundation/geo";
import type { PlanOptions } from "./plan/options";
import { DEFAULT_PLAN, limitsFor, requestOptions } from "./plan/options";
import { planOffThread } from "./plan/offloaded";
import { statingWork, unlessStopped, WorkTally } from "./plan/aborted";
import type { PlanInput } from "./plan/plan";
import type { Reach } from "./plan/prepare";
import {
  inCorridor,
  leavingAtLeast,
  longTrip,
  Preparer,
  searchRegion,
  tripLimits
} from "./plan/prepare";
import { warmed } from "./plan/warm";
import { WorkRate } from "./plan/work-rate";

/** The REST handlers bound to the planning API signalk-underkeel publishes (plan §5). */

export interface Clock {
  now(): number;
}

export const SYSTEM_CLOCK: Clock = { now: () => Date.now() };

/** Why `/plan` cannot run now, or the planning API to run it on. */
export function ready(): PlanningApiV1 | string {
  const api = planningApi();
  if (typeof api === "string") {
    return api;
  }
  return api.unavailable() ?? api;
}

/** What the plugin gives `/plan` besides the planning API: its settings, and where to measure. */
export interface PlanHooks {
  /** The plan options the plugin's settings give, the work budget among them. */
  limits?: () => PlanOptions;
  /** Where each plan's work and time is recorded (`plan/work-rate.ts`). */
  rate?: WorkRate;
  /** After a plan has been recorded. */
  planned?: () => void;
  /** Told why a plan is planned again in a larger region: for the plugin's debug log. */
  note?: (message: string) => void;
  /**
   * The flags a plan accepts when its request names none: the plugin's setting for depth data
   * marked not for navigation. A request's own `accept`, even an empty one, is kept.
   */
  accept?: () => string[];
}

/** `GET /status`'s `defaults`: the route-check settings a plan takes unless its request sets them. */
export interface PlanDefaults {
  /** m/s */
  speed: number;
  /** m */
  xteLimit: number;
  /** The accepted P(UKC < 0) of a leg. */
  probability: number;
  /** m: the vessel's draft, as signalk-underkeel takes it, while it states one. */
  draft?: number;
  /**
   * m above the waterline: the vessel's air height, as signalk-underkeel takes it, while it
   * states one and gives the planner its bridges (feature `objects`).
   */
  airHeight?: number;
  /**
   * m: the room signalk-underkeel keeps above the air height under a bridge or an overhead
   * cable, from one that states it (0.14.0 and later) and gives the planner its bridges. With it and
   * no `airHeight`, a plan whose request gives no air height is checked against no bridge or
   * cable.
   */
  airMargin?: number;
}

/** `GET /status`'s `work`: the budget a plan gets at least, and the plans that measured the rate. */
export interface WorkStatus {
  budget: number;
  plans: number;
  /** Work units a second here, once a plan has been measured. */
  unitsPerSecond?: number;
  /** What the budget takes here, seconds, once a plan has been measured. */
  budgetSeconds?: number;
}

/** The work budget a plan gets at least, and what it takes here once a plan has been measured. */
export function workStatus(opts: PlanOptions, rate: WorkRate): WorkStatus {
  const perSecond = rate.unitsPerSecond();
  return {
    budget: opts.maxWork,
    plans: rate.plans,
    ...(perSecond !== undefined && {
      unitsPerSecond: Math.round(perSecond),
      budgetSeconds: Math.round((opts.maxWork / perSecond) * 10) / 10
    })
  };
}

/** Underkeel's refusal of a session on a planning box it has released since preparing it. */
const RELEASED = "the planning box was released; prepare it again";

/** Whether `reply` is underkeel's refusal of a released planning box. */
export function boxReleased(reply: Reply): boolean {
  const errors = (reply.body as { errors?: unknown } | null)?.errors;
  return reply.status === 503 && Array.isArray(errors) && errors.includes(RELEASED);
}

/** A plan's reply in a few words, for the plugin's debug log. */
function outcome(reply: Reply): string {
  const body = reply.body as { length?: unknown; reason?: unknown; errors?: unknown } | null;
  // A refusal says why in `reason`, a reply not planned in `errors` (`oracle/replies.ts`).
  return reply.status === 200
    ? `a route of ${String(body?.length)} m`
    : `${String(reply.status)}, ${String(body?.reason ?? body?.errors)}`;
}

const within = (o: Bbox, i: Bbox): boolean =>
  o[0] <= i[0] && o[1] <= i[1] && o[2] >= i[2] && o[3] >= i[3];

/** Whether the index `now` covers ground the index `before` does not. */
function larger(now: Bbox | undefined, before: Bbox | undefined): boolean {
  return before !== undefined && (now === undefined || !within(before, now));
}

/**
 * Whether a plan made on an index covering `coverage` may be beaten in the whole search region:
 * the index does not hold that region, and the plan is a refusal for want of a way, or a route
 * priced no lower than the least any way leaving the covered region is long (`leavingAtLeast`).
 * With `byLength` false, the search priced its ways by more than their length and narrow
 * water, so any route may be; `narrowWeight` is what each metre of narrows adds to the price.
 */
export function beatable(
  reply: Reply,
  req: PlanRequest,
  coverage: Bbox | undefined,
  byLength = true,
  narrowWeight = 0,
  narrowEntry = 0
): boolean {
  const judged = judgedIn(coverage);
  if (judged === undefined || within(judged, searchRegion(req.from, req.to))) {
    return false;
  }
  const body = reply.body as {
    length?: unknown;
    reason?: unknown;
    fallback?: unknown;
    check?: unknown;
  } | null;
  if (isRefusal(reply)) {
    // No way through: the way may lie past the region. Any other refusal holds there too.
    return typeof body?.reason === "string" && body.reason.includes(NO_ROUTE_CONNECTS);
  }
  if (reply.status !== 200 || typeof body?.length !== "number") {
    return false;
  }
  // A route's price is at least its length, so a leaving way's length bounds only a price
  // that is length alone: a priced route, a fallback's among them, may lose to a longer way.
  if (!byLength || body.fallback !== undefined) {
    return true;
  }
  return (
    body.length +
      narrowWeight * narrowsLength(body.length, body.check) +
      narrowEntry * narrowsParts(body.check) >=
    leavingAtLeast(req.from, req.to, judged)
  );
}

/**
 * Metres of the route's narrows legs, the water its price counts `narrowWeight` more on; the
 * whole route when the reply does not say which legs those are.
 */
function narrowsLength(length: number, check: unknown): number {
  const legs = (check as { legs?: unknown } | undefined)?.legs;
  if (!Array.isArray(legs)) {
    return length;
  }
  return (legs as { part?: unknown; length?: unknown }[]).reduce(
    (s, l) => s + (l.part === "narrows" && typeof l.length === "number" ? l.length : 0),
    0
  );
}

/**
 * Whether a plan of `req` prices its ways by their length alone: no risk weight, no preference
 * lines, no alternatives at other risk weights.
 */
export function pricedByLength(opts: PlanOptions, req: PlanRequest): boolean {
  const own = requestOptions(opts, req);
  const lines = own.preferLines && own.preferWeight > 0;
  return own.riskWeight === 0 && !lines && req.alternatives !== true;
}

/** What a metre of narrow water adds to the price of a plan of `req` (`plan/narrows.ts`). */
export function narrowsWeight(opts: PlanOptions, req: PlanRequest): number {
  const own = requestOptions(opts, req);
  return own.narrows ? Math.max(own.narrowWeight, 0) : 0;
}

/** What entering a narrow passage adds to the price of a plan of `req`, metres. */
export function narrowsEntry(opts: PlanOptions, req: PlanRequest): number {
  const own = requestOptions(opts, req);
  return own.narrows ? Math.max(own.narrowEntry, 0) : 0;
}

/** How many narrows parts, passages entered, the route's check lists. */
function narrowsParts(check: unknown): number {
  const parts = (check as { parts?: unknown } | undefined)?.parts;
  return Array.isArray(parts)
    ? parts.filter((p) => (p as { part?: unknown }).part === "narrows").length
    : 0;
}

const pricing = (opts: PlanOptions, req: PlanRequest) => ({
  byLength: pricedByLength(opts, req),
  narrowWeight: narrowsWeight(opts, req),
  narrowEntry: narrowsEntry(opts, req)
});

/** The band inside a prepared index's box where it reads no coverage, metres, at most. */
const EDGE_BAND_M = 2000;

/**
 * The ground an index covering `coverage` judges on the charts: its box less the band inside
 * the edge where it reads no coverage (signalk-underkeel builds a region grown by its chart
 * reach, under 2 km). Undefined for an index with no box, which judges everywhere it has charts.
 */
function judgedIn(coverage: Bbox | undefined): Bbox | undefined {
  return coverage && shrunk(coverage, EDGE_BAND_M);
}

/** What the search's refusals for want of a way both say (`NO_WAY`, `UNVERIFIED_WAY`). */
const NO_ROUTE_CONNECTS = "no route the check passes connects the points";

/** `b` less `m` metres on every side; undefined when nothing is left. */
function shrunk(b: Bbox, m: number): Bbox | undefined {
  const dLat = m / 111_195;
  const dLon =
    dLat / Math.max(Math.cos((Math.max(Math.abs(b[1]), Math.abs(b[3])) * Math.PI) / 180), 1e-6);
  const out: Bbox = [b[0] + dLon, b[1] + dLat, b[2] - dLon, b[3] - dLat];
  return out[0] < out[2] && out[1] < out[3] ? out : undefined;
}

/**
 * The answer when a wider region's index is not to be had (`next`): still building (503 with
 * `preparing` and Retry-After) is that; a region too large for the machine (413) leaves the
 * smaller region's answer standing. Any other failure leaves a route already proved standing
 * too, with `region` naming the failure (plan §4.2, decision 2026-12-07); a refusal there is the
 * failure's. A 503 for a failed download replaced a route whose legs had passed.
 */
function narrower(reply: Reply, next: Reply): Reply {
  if (next.status === 413) {
    return reply;
  }
  const failed = next.body as { preparing?: boolean; errors?: unknown[] } | null;
  if (reply.status !== 200 || failed?.preparing === true) {
    return next;
  }
  const raw = typeof failed?.errors?.[0] === "string" ? failed.errors[0] : `${next.status}`;
  // On a 200, which `publicBody` leaves as it is: kept to what a client may read, as a 5xx's
  // errors are, its paths and nested failures for the server log (`note`).
  const reason = publicReason(raw);
  return { ...reply, body: { ...(reply.body as object), region: { widened: false, reason } } };
}

/**
 * The plan on `api`, an index for a part of the trip's search region, and while that plan may
 * be beaten past the part (`beatable`): a refusal there for want of a way, or a route one
 * leaving it could be shorter than, planned again in the trip's snug region, then the whole
 * search region, once `wider` has each prepared. An index that holds the snug region already
 * is given again for it, at once, and the whole region is next.
 */
async function widened(
  api: PlanningApiV1,
  req: PlanRequest,
  planOn: (on: PlanningApiV1) => Promise<Reply>,
  wider: (reach: Reach) => Promise<PlanningApiV1 | Reply>,
  pricing: { byLength: boolean; narrowWeight: number; narrowEntry: number },
  note: (message: string) => void = () => undefined
): Promise<Reply> {
  let on = api;
  let reply = await planOn(on);
  for (const reach of ["snug", "whole"] as const) {
    // A corridor is built once the snug and least regions were refused as too large: a wider
    // region would be refused too, and its preparation gives the same corridor again.
    if (
      inCorridor(on) ||
      !beatable(
        reply,
        req,
        on.coverage(),
        pricing.byLength,
        pricing.narrowWeight,
        pricing.narrowEntry
      )
    ) {
      break;
    }
    note(
      `planned in ${JSON.stringify(on.coverage())}: ${outcome(reply)}; asking for the ${reach} region`
    );
    const next = await wider(reach);
    if (!("version" in next)) {
      note(`the ${reach} region is not to be had: ${next.status} ${JSON.stringify(next.body)}`);
      return narrower(reply, next);
    }
    if (larger(next.coverage(), on.coverage())) {
      on = next;
      reply = await planOn(on);
    }
  }
  return reply;
}

/** The request's fields `inputOf` sets itself: the ends, and those with a default here. */
type SetHere = "from" | "to" | "departure" | "speed" | "accept";

/**
 * Every other field of a request, passed to the plan as it is. A field added to `PlanRequest`
 * and not listed here, or listed and not a `PlanInput` field, is a compile error, so no request
 * field is validated and then dropped (`boatRoutes` was, to 0.7.0).
 */
const PASSED: {
  [K in Exclude<keyof PlanRequest, SetHere>]: K extends keyof PlanInput ? true : never;
} = {
  xteLimit: true,
  probability: true,
  draft: true,
  airHeight: true,
  fallback: true,
  latestDeparture: true,
  waitEnRoute: true,
  waitPoints: true,
  riskWeight: true,
  riskBudget: true,
  alternatives: true,
  preferLines: true,
  boatRoutes: true,
  narrows: true,
  shorter: true
};

/** The plan's input from a request, leaving at `started` unless it names a departure. */
export function inputOf(
  req: PlanRequest,
  started: number,
  speed: number,
  accept: string[] | undefined
): PlanInput {
  const input: PlanInput = {
    from: req.from,
    to: req.to,
    departure: req.departure ?? started,
    speed: req.speed ?? speed,
    accept: req.accept ?? accept
  };
  for (const key of Object.keys(PASSED) as (keyof typeof PASSED)[]) {
    if (req[key] !== undefined) {
      Object.assign(input, { [key]: req[key] });
    }
  }
  return input;
}

/** A request taken up: its trip as parsed, the planning API to plan it on, the plugin's stop. */
interface Admitted {
  req: PlanRequest;
  found: PlanningApiV1;
  stop: AbortSignal;
}

/** `body` as a plan request on a planning API that is ready, or the refusal of either. */
function admitted(
  clock: Clock,
  running: () => AbortSignal | undefined,
  body: unknown
): Admitted | Reply {
  const stop = running();
  if (!stop) {
    return { status: 503, body: { errors: ["plugin not started"] } };
  }
  const parsed = parsePlanRequest(body, clock.now());
  if (!parsed.ok) {
    return { status: 400, body: { errors: parsed.errors } };
  }
  const found = ready();
  if (typeof found === "string") {
    return { status: 503, body: { errors: [found] } };
  }
  return { req: parsed.value, found, stop };
}

/** The planning API's defaults as `GET /status` states them. */
function defaultsOf(api: PlanningApiV1): PlanDefaults {
  const d = api.defaults();
  // A provider that gives the planner no bridges (`objects`) holds no plan to them, whatever
  // air height it has: neither value is stated, so nothing reads as checked (invariant 5).
  const overhead = (api.features ?? []).includes("objects");
  return {
    speed: d.speed,
    xteLimit: d.xteLimit,
    probability: d.probability,
    ...(d.draft !== undefined && Number.isFinite(d.draft) && { draft: d.draft }),
    ...(overhead &&
      d.airHeight !== undefined &&
      Number.isFinite(d.airHeight) && { airHeight: d.airHeight }),
    ...(overhead &&
      d.airMargin !== undefined &&
      Number.isFinite(d.airMargin) && { airMargin: d.airMargin })
  };
}

/**
 * The plans running. A plan that ran beside another waited its turn in signalk-underkeel's queue,
 * so its time is not its work's, and the work rate does not count it (2026-12-07).
 */
class Running {
  private readonly plans = new Set<{ overlapped: boolean }>();

  /** `run`'s value, and whether no other plan ran while it did. */
  async timed<T>(run: () => Promise<T>): Promise<{ value: T; alone: boolean }> {
    const own = { overlapped: this.plans.size > 0 };
    for (const other of this.plans) {
      other.overlapped = true;
    }
    this.plans.add(own);
    try {
      const value = await run();
      return { value, alone: !own.overlapped };
    } finally {
      this.plans.delete(own);
    }
  }
}

export function apiFor(
  clock: Clock,
  running: () => AbortSignal | undefined,
  preparer = new Preparer(),
  hooks: PlanHooks = {}
): ApiProvider {
  const base = hooks.limits ?? (() => DEFAULT_PLAN);
  const rate = hooks.rate ?? new WorkRate();
  const plans = new Running();
  /** The trip's index prepared, then the plan on it. */
  const planOnce = async (
    found: PlanningApiV1,
    req: PlanRequest,
    stop: AbortSignal,
    client: AbortSignal,
    tally: WorkTally
  ): Promise<Reply> => {
    // A trip plan() refuses (too long, or no distance at all) builds no index.
    const dist = haversine(req.from, req.to);
    // Past maxDistance a trip is planned only where underkeel can survey: in a corridor, or in a
    // planning box where the machine builds its region.
    const opts = base();
    const reach = limitsFor(opts, dist, longTrip(found, dist, opts)).maxDistance;
    const near = dist >= 1 && dist <= reach;
    // The corridor, if one is needed, is found for the request's draft, else the vessel's.
    const api = near ? await preparer.forTrip(found, req.from, req.to, stop, req.draft) : found;
    if (!("version" in api)) {
      return api;
    }
    const planOn = async (on: PlanningApiV1): Promise<Reply> => {
      const limits = tripLimits(found, on, dist, opts);
      const d = on.defaults();
      // Timed for the rate alone: the budget is in work units, so the plan is the same anywhere.
      const started = clock.now();
      // In signalk-underkeel's request thread where it has one (`plan/offloaded.ts`).
      const { value: reply, alone } = await plans.timed(() =>
        planOffThread(on, {
          input: inputOf(req, started, d.speed, hooks.accept?.()),
          signal: AbortSignal.any([client, stop]),
          started,
          limits,
          tally
        })
      );
      if (alone) {
        rate.record((reply.body as { work?: unknown } | null)?.work, clock.now() - started);
      }
      hooks.planned?.();
      return reply;
    };
    const wider = (reach: Reach): Promise<PlanningApiV1 | Reply> =>
      preparer.forTrip(found, req.from, req.to, stop, req.draft, reach);
    return near ? widened(api, req, planOn, wider, pricing(opts, req), hooks.note) : planOn(api);
  };
  return {
    status: () => {
      const api = ready();
      if (typeof api === "string") {
        return { state: "off", reason: publicReason(api) };
      }
      const defaults = defaultsOf(api);
      return { state: "ready", provider: api.provider, work: workStatus(base(), rate), defaults };
    },
    async plan(body: unknown, client: AbortSignal): Promise<Reply> {
      const a = admitted(clock, running, body);
      if ("status" in a) {
        return a;
      }
      // Every reply of a plan passes here: once the plan is stopped (the plugin stopped or
      // restarted, the client gone), whatever it came to is answered stopped, a route kept
      // after a wider build failed or a provider's error for an aborted build included
      // (`stoppedReply`, decided 2026-12-08). `plan()` and the provider's thread hold the same
      // rule for their own replies; this holds it for the preparing and widening around them.
      const signal = AbortSignal.any([client, a.stop]);
      // The request's work, each of its plans' sessions added as they end: what its reply
      // states, stopped or not, whichever plans it ran.
      const tally = new WorkTally();
      return await unlessStopped(signal, tally, async () => {
        // A planning box underkeel releases between preparing it and a session on it (a build
        // for another trip, or the box around the vessel, replaced it) is prepared again, once.
        const first = await planOnce(a.found, a.req, a.stop, client, tally);
        const reply =
          !signal.aborted && boxReleased(first)
            ? await planOnce(a.found, a.req, a.stop, client, tally)
            : first;
        return statingWork(reply, tally);
      });
    },
    prepare(body: unknown): Promise<Reply> {
      const a = admitted(clock, running, body);
      return "status" in a ? Promise.resolve(a) : warmed(a.found, a.req, a.stop, preparer, base());
    }
  };
}
