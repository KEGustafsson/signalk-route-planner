import type { LonLat } from "../foundation/geo";
import type { PlanOptions } from "./options";
import { DEFAULT_PLAN, limitsFor } from "./options";
import type {
  Bbox,
  PlanningApiV1,
  Prepared,
  PrepareResult,
  Reply,
  Session,
  Survey
} from "../oracle/contract";
import { canPeek, canPrepare, canSurvey } from "../oracle/contract";
import { rasterOf } from "../search/field";
import { boxOf, corridorsFor, mosaic, SURVEY_CELL, surveyRegion, surveyTiles } from "./corridor";
import { holds, searchRegion, snugRegion, tripRegion } from "./regions";

export {
  leavingAtLeast,
  PREPARE_MARGIN,
  searchRegion,
  SNUG_SHARE,
  snugRegion,
  tripRegion
} from "./regions";

/**
 * Charts for a trip past the chart box around the vessel (plan §4.2, R2): signalk-underkeel's
 * `prepare` gives an index for the trip's region, the chart box when it covers it, else a
 * planning box it builds. A build can take minutes on a Raspberry Pi, longer than a request
 * should be held, so `/plan` waits a little for it and otherwise answers 503 with Retry-After
 * while the build runs on; asked again, it plans on the built index.
 */

/** A request waits this long for the index before it is answered 503, ms. */
export const PREPARE_WAIT_MS = 20_000;
/**
 * Seconds the 503 asks the client to wait before it plans again. Short: the request asked
 * again waits `PREPARE_WAIT_MS` for the build itself, so the plan is answered within seconds of
 * the index being built, where a long pause here was added to every build that outlasted one wait.
 */
export const RETRY_AFTER_S = 3;

/**
 * Whether a trip `d` metres long is past `maxDistance` where `api`, the provider, can survey:
 * then it is prepared and planned with a corridor's limits, in a corridor or, where the machine
 * builds its region, in a planning box.
 */
export function longTrip(api: PlanningApiV1, d: number, opts: PlanOptions = DEFAULT_PLAN): boolean {
  return d > opts.maxDistance && canSurvey(api);
}

/**
 * The limits `/plan` gives a trip `d` metres long on `prepared`, the index for it from the
 * provider `api`: a corridor's for a long trip (`longTrip`) or one planned in a corridor.
 */
export function tripLimits(
  api: PlanningApiV1,
  prepared: PlanningApiV1,
  d: number,
  opts: PlanOptions = DEFAULT_PLAN
): PlanOptions {
  return limitsFor(opts, d, longTrip(api, d, opts) || inCorridor(prepared));
}

/**
 * The features a session has on any index, as the provider's own: holding legs to bridges and
 * listing the chart objects, the lines a route keeps to among them.
 */
const SESSION_FEATURES = new Set(["objects"]);

/** The planning APIs over a prepared index (`onPrepared`), each with its corridor if it has one. */
const PREPARED = new WeakMap<PlanningApiV1, { corridor?: readonly Bbox[] }>();

/** Whether `api` is over a corridor's index: its trip is planned with a corridor's limits. */
export function inCorridor(api: PlanningApiV1): boolean {
  return PREPARED.get(api)?.corridor !== undefined;
}

/**
 * What `onPrepared` was given besides the index when it made `api`; undefined for an API it did
 * not make. `plan/offloaded.ts` makes the same API of it in the provider's thread.
 */
export function preparedOf(api: PlanningApiV1): { corridor?: readonly Bbox[] } | undefined {
  return PREPARED.get(api);
}

/**
 * `api` with its session and route check over the prepared index `p`; its sessions carry
 * `corridor`, the boxes `p` was built in when they are a corridor's (`Session.within`).
 */
export function onPrepared(
  api: PlanningApiV1,
  p: Prepared,
  corridor?: readonly Bbox[]
): PlanningApiV1 {
  // Of the provider's features, those a session over the prepared index still serves.
  const features = api.features?.filter((f) => SESSION_FEATURES.has(f));
  const over: PlanningApiV1 = {
    version: 1,
    provider: api.provider,
    ...(features && { features }),
    unavailable: () => api.unavailable(),
    coverage: () => p.coverage,
    defaults: () => api.defaults(),
    session: (params, signal, job) =>
      p.session(
        params,
        signal,
        corridor === undefined ? job : (s) => job(withinCorridor(s, corridor))
      ),
    routeCheck: (body, signal) => p.routeCheck(body, signal),
    // The index's own: a job handed over plans on this index, not the provider's.
    ...(p.offload && { offload: (job, signal) => p.offload!(job, signal) })
  };
  PREPARED.set(over, corridor === undefined ? {} : { corridor });
  return over;
}

/** `s` that says its index lies within `corridor`'s boxes. */
const withinCorridor = (s: Session, corridor: readonly Bbox[]): Session => ({
  halfWidth: s.halfWidth,
  box: (sw, ne, window) => s.box(sw, ne, window),
  segment: (a, b, window) => s.segment(a, b, window),
  ...(s.objects && { objects: s.objects.bind(s) }),
  ...rasterOf(s),
  work: () => s.work(),
  pause: () => s.pause(),
  within: corridor
});

/** The 503 while the trip's index is built. */
export const BUILDING: Reply = {
  status: 503,
  headers: { "Retry-After": String(RETRY_AFTER_S) },
  body: {
    errors: [
      "signalk-underkeel is building the chart index for this trip's region, past the chart box around the vessel; plan again shortly"
    ],
    preparing: true
  }
};

const sleep = (ms: number): Promise<"waiting"> =>
  new Promise((resolve) => setTimeout(() => resolve("waiting"), ms).unref?.());

/**
 * A build asked of the provider: the region it is building now, undefined for a corridor, the
 * trip it is for, its result, and `narrowed`, settled when a 413 turned it to a smaller region
 * (each time a fresh one).
 */
interface Build {
  region: Bbox | undefined;
  readonly trip: string;
  result: Promise<Prepping>;
  narrowed: Promise<"narrowed">;
  /** Requests waiting on it now, and when one last asked for it (`IDLE_BUILD_MS`). */
  waiting: number;
  asked: number;
  readonly cancel: AbortController;
}

type Preparing = PlanningApiV1 & Required<Pick<PlanningApiV1, "prepare">>;

/** A build's result, with the corridor's boxes when it was built for one. */
type Prepping = PrepareResult & { corridor?: readonly Bbox[] };

/** The draft the corridor is found for when neither the request nor the vessel gives one, metres. */
export const COARSE_DRAFT = 2;

/**
 * The draft a trip's corridor is found for: the request's, else the vessel's that the planning
 * sessions take (`defaults().draft`), else COARSE_DRAFT. The vessel's was skipped for 2 m, so a
 * 0.9 m boat's corridor kept out of water 0.9–2 m deep its sessions pass (2026-12-07).
 */
export const tripDraft = (api: PlanningApiV1, draft?: number): number =>
  draft ?? api.defaults().draft ?? COARSE_DRAFT;

/** A trip's identity for its corridor: the ends and the draft the corridor is found for. */
export const tripKey = (from: LonLat, to: LonLat, draft: number): string =>
  `${from.join(",")} ${to.join(",")} ${draft}`;

/** Whether `build` serves the trip `trip` with least region `least`. */
const serves = (build: Build, least: Bbox, trip: string): boolean =>
  build.region === undefined ? build.trip === trip : holds(build.region, least);

/**
 * A corridor for the trip on signalk-underkeel's depth survey (`corridor.ts`), when it serves
 * one: undefined when it does not, or the survey fails or joins the ends by none.
 */
async function corridor(
  api: Preparing,
  from: LonLat,
  to: LonLat,
  draft: number,
  stop: AbortSignal
): Promise<Bbox[][] | undefined> {
  if (!canSurvey(api)) {
    return undefined;
  }
  const s = await surveyAlong(api, from, to, stop);
  return s && corridorsFor(s, from, to, draft);
}

/** A long trip's survey is cut into at most this many pieces along its line. */
const MAX_SURVEY_TILES = 8;

/**
 * The depth survey along the trip: of its whole region, or when signalk-underkeel refuses that
 * as too large (413), of the trip cut into more pieces along its line in turn (`surveyTiles`),
 * each surveyed alone and joined into one grid (`mosaic`). Undefined when a survey fails.
 */
async function surveyAlong(
  api: Required<Pick<PlanningApiV1, "survey">>,
  from: LonLat,
  to: LonLat,
  stop: AbortSignal
): Promise<Survey | undefined> {
  const whole = await api.survey(surveyRegion(from, to), SURVEY_CELL, stop);
  if (whole.ok || whole.status !== 413) {
    return whole.ok ? whole.value : undefined;
  }
  for (let n = 2; n <= MAX_SURVEY_TILES; n++) {
    const grids: Survey[] = [];
    for (const region of surveyTiles(from, to, n)) {
      const r = await api.survey(region, SURVEY_CELL, stop);
      if (!r.ok) {
        if (r.status !== 413) {
          return undefined;
        }
        break;
      }
      grids.push(r.value);
    }
    if (grids.length === n) {
      return mosaic(grids);
    }
  }
  return undefined;
}

/**
 * The index for `first`, the whole search region; when that is too large to build on the
 * machine (413), for the trip's least region; and when that is too, for a corridor on the
 * depth survey, narrower in turn (`CORRIDOR_WIDTHS`) while it is too. `narrow` is told each region it turns to, undefined for the corridor: past the
 * region the chart reads no coverage, `unverified`, and the search keeps to the water it can
 * check.
 */
async function prepareTrip(
  api: Preparing,
  trip: { from: LonLat; to: LonLat; draft: number; first: Bbox; least: Bbox },
  stop: AbortSignal,
  narrow: (to: Bbox | undefined) => void
): Promise<Prepping> {
  const { first, least } = trip;
  let r = await api.prepare(first, stop);
  if (!r.ok && r.status === 413 && first !== least) {
    narrow(least);
    r = await api.prepare(least, stop);
  }
  if (r.ok || r.status !== 413) {
    return r;
  }
  const corridors = await corridor(api, trip.from, trip.to, trip.draft, stop);
  if (!corridors) {
    return r;
  }
  narrow(undefined);
  // Narrower in turn while the machine refuses a corridor as too large to build.
  for (const parts of corridors) {
    r = await api.prepare(boxOf(parts), stop, parts);
    if (r.ok) {
      return { ...r, corridor: parts };
    }
    if (r.status !== 413) {
      return r;
    }
  }
  return r;
}

/**
 * The planning API over an index the provider holds already that covers `least`, the trip's own
 * ends; undefined when it holds none, or does not say (feature "held"). What is held serves:
 * no build is asked for a region a little to one side of it. The plan made on it is planned
 * again in a larger region when a route leaving it could be shorter.
 */
async function heldFor(
  api: Preparing,
  least: Bbox,
  stop: AbortSignal
): Promise<PlanningApiV1 | undefined> {
  if (!canPeek(api)) {
    return undefined;
  }
  const held = await api.prepare(least, stop, undefined, { held: true });
  return held.ok ? onPrepared(api, held.value) : undefined;
}

/**
 * Index builds at once, at most: the one signalk-underkeel runs and one waiting its turn. Each
 * runs past the request that asked for it; unbounded, `/plan` requests for distinct trips
 * queued a build each, every one releasing the box a plan was using (2026-12-07).
 */
export const MAX_BUILDS = 2;

/**
 * A build no request has waited on or asked for in this long is aborted, ms (2026-12-07): it ran
 * until the plugin stopped, holding back every build after it. The panel asks again every 23 s
 * or less while it plans; a build given up on starts again at the next request.
 */
export const IDLE_BUILD_MS = 90_000;

/** The answer to a trip whose index would be a build past MAX_BUILDS. */
export const BUSY: Reply = {
  status: 503,
  headers: { "Retry-After": "30" },
  body: {
    errors: [
      "signalk-underkeel is building the chart index for other trips; plan again when it is done"
    ]
  }
};

/** How much of a trip's search region an index is asked to cover (`Preparer.forTrip`). */
export type Reach = "held" | "snug" | "whole";

/** Trips whose corridor a `Preparer` remembers, at most: the latest asked for. */
export const KEPT_CORRIDORS = 8;

/** The trips' indexes being built, each carried on past the request that asked for it. */
export class Preparer {
  private readonly builds = new Set<Build>();
  /**
   * Per trip (`tripKey`), the corridor its last build gave. The next request for the trip asks
   * the provider for it as held before building: refused a region again, the build would only
   * survey the trip and find the same corridor, which the provider holds (2026-12-07).
   */
  private readonly corridors = new Map<string, readonly Bbox[]>();

  constructor(
    private readonly waitMs = PREPARE_WAIT_MS,
    private readonly idleMs = IDLE_BUILD_MS
  ) {}

  /** Whether an index is being built for some trip. */
  get busy(): boolean {
    return this.builds.size > 0;
  }

  /** Whether an index being built serves the trip `from`–`to`: a request for it joins that build. */
  building(from: LonLat, to: LonLat, draft = COARSE_DRAFT): boolean {
    const least = tripRegion(from, to);
    const trip = tripKey(from, to, draft);
    return [...this.builds].some((b) => serves(b, least, trip));
  }

  /** Whether this trip's own build, not a corridor's, is in progress. */
  private ownBuild(trip: string): boolean {
    return [...this.builds].some((b) => b.trip === trip && b.region !== undefined);
  }

  /**
   * A build that serves the trip, else a new one for it: for its snug region, or with `reach`
   * "whole" for the whole search region; none when MAX_BUILDS are running.
   */
  private buildFor(
    api: Preparing,
    [from, to]: [LonLat, LonLat],
    draft: number,
    stop: AbortSignal,
    reach: Reach
  ): Build | undefined {
    const least = tripRegion(from, to);
    const trip = tripKey(from, to, draft);
    const whole = searchRegion(from, to);
    const snug = snugRegion(from, to);
    // A build for the region asked for: one in progress for a smaller one does not serve it.
    const need = reach === "whole" ? whole : reach === "snug" ? snug : least;
    for (const b of this.builds) {
      const given = b.cancel.signal.aborted;
      if (!given && serves(b, need, trip) && (reach === "held" || b.region !== undefined)) {
        return b;
      }
    }
    if (this.builds.size >= MAX_BUILDS) {
      return undefined;
    }
    const first = holds(least, whole) ? least : reach === "whole" ? whole : snug;
    let settle: () => void = () => undefined;
    const fresh = (): Promise<"narrowed"> =>
      new Promise((resolve) => {
        settle = () => resolve("narrowed");
      });
    const narrow = (region: Bbox | undefined): void => {
      build.region = region;
      const was = settle;
      build.narrowed = fresh();
      was();
    };
    const cancel = new AbortController();
    const signal = AbortSignal.any([stop, cancel.signal]);
    const build: Build = {
      region: first,
      trip,
      narrowed: fresh(),
      waiting: 0,
      asked: Date.now(),
      cancel,
      result: prepareTrip(api, { from, to, draft, first, least }, signal, narrow)
        .catch((err: Error): Prepping => ({ ok: false, status: 503, error: err.message }))
        .then((r) => {
          this.builds.delete(build);
          return r;
        })
    };
    this.builds.add(build);
    this.watch(build);
    return build;
  }

  /** Aborts `build` once no request has waited on or asked for it in `idleMs`. */
  private watch(build: Build): void {
    const check = (): void => {
      if (!this.builds.has(build)) {
        return;
      }
      const quiet = Date.now() - build.asked;
      if (build.waiting === 0 && quiet >= this.idleMs) {
        const s = Math.round(this.idleMs / 1000);
        build.cancel.abort(new Error(`no plan asked for the chart index build in ${s} s`));
        return;
      }
      const next = build.waiting > 0 ? this.idleMs : this.idleMs - quiet;
      setTimeout(check, next).unref?.();
    };
    setTimeout(check, this.idleMs).unref?.();
  }

  /** The build's result or its narrowing, or "waiting" past `waited`, counted as asked for. */
  private async waitOn(
    build: Build,
    waited: Promise<"waiting">,
    keeps: () => boolean
  ): Promise<Prepping | "narrowed" | "waiting"> {
    build.waiting++;
    build.asked = Date.now();
    try {
      let r = await Promise.race([build.result, build.narrowed, waited]);
      while (r === "narrowed" && keeps()) {
        r = await Promise.race([build.result, build.narrowed, waited]);
      }
      return r;
    } finally {
      build.waiting--;
      build.asked = Date.now();
    }
  }

  /**
   * The planning API over an index for the trip `from`–`to`; `api` itself when it serves no
   * `prepare`; BUILDING while the index is still being built after `waitMs`; the provider's
   * refusal as a reply. A build whose region holds the trip's least region is shared; one that
   * turned past the trip to a smaller region is not, and the trip gets its own, as it does when
   * another trip's region it shared is refused as too large (413). A corridor serves its own
   * trip alone. The build runs past the request, until `stop` (the plugin stopping) or no
   * request has asked for it in `idleMs` (`IDLE_BUILD_MS`).
   *
   * By `reach`: "held", an index the provider holds already when it covers the trip's own
   * ends, else one built for the trip's snug region (`snugRegion`), a part of the search region
   * that takes a part of the time to build; "snug", one that covers the snug region; "whole",
   * the whole search region. A plan asks for the next when the route it found may be beaten by
   * one leaving the region it was planned in.
   */
  async forTrip(
    api: PlanningApiV1,
    from: LonLat,
    to: LonLat,
    stop: AbortSignal,
    draft?: number,
    reach: Reach = "held"
  ): Promise<PlanningApiV1 | Reply> {
    if (!canPrepare(api)) {
      return api;
    }
    const d = tripDraft(api, draft);
    // The trip's own build in progress is joined: the index held was planned on already, and
    // each retry planned the whole trip on it again before waiting (2026-12-07). Refused or
    // failed, the trip is planned on the index held, as before the build; with none held, the
    // answer is that failure, not the same build started again.
    if (reach === "held" && this.ownBuild(tripKey(from, to, d))) {
      const joined = await this.built(api, [from, to], stop, d, reach);
      if ("version" in joined || joined === BUILDING) {
        return joined;
      }
      return (await heldFor(api, tripRegion(from, to), stop)) ?? joined;
    }
    const held =
      reach === "held"
        ? ((await heldFor(api, tripRegion(from, to), stop)) ??
          (await this.heldCorridor(api, tripKey(from, to, d), stop)))
        : undefined;
    return held ?? this.built(api, [from, to], stop, d, reach);
  }

  /** The planning API over the corridor the trip's last build gave, if the provider holds it. */
  private async heldCorridor(
    api: Preparing,
    trip: string,
    stop: AbortSignal
  ): Promise<PlanningApiV1 | undefined> {
    const parts = this.corridors.get(trip);
    if (!parts || !canPeek(api)) {
      return undefined;
    }
    const r = await api.prepare(boxOf(parts), stop, parts, { held: true });
    if (!r.ok) {
      this.corridors.delete(trip);
      return undefined;
    }
    // Used again, the trip is the latest asked for: the next trip kept drops another first.
    this.keep(trip, parts);
    return onPrepared(api, r.value, parts);
  }

  /** Remembers the corridor `parts` the trip's build gave, the oldest trip's dropped past KEPT_CORRIDORS. */
  private keep(trip: string, parts: readonly Bbox[]): void {
    this.corridors.delete(trip);
    this.corridors.set(trip, parts);
    for (const old of this.corridors.keys()) {
      if (this.corridors.size <= KEPT_CORRIDORS) {
        break;
      }
      this.corridors.delete(old);
    }
  }

  /** `forTrip` by a build: one that serves the trip, waited for `waitMs`. */
  private async built(
    api: Preparing,
    [from, to]: [LonLat, LonLat],
    stop: AbortSignal,
    draft: number,
    reach: Reach
  ): Promise<PlanningApiV1 | Reply> {
    const least = tripRegion(from, to);
    const trip = tripKey(from, to, draft);
    const waited = sleep(this.waitMs);
    for (;;) {
      const build = this.buildFor(api, [from, to], draft, stop, reach);
      if (!build) {
        return BUSY;
      }
      const r = await this.waitOn(build, waited, () => serves(build, least, trip));
      if (r === "narrowed" || (r !== "waiting" && !serves(build, least, trip))) {
        continue;
      }
      if (r === "waiting") {
        return BUILDING;
      }
      // A 413 for another trip's region it shared is no answer for this trip's own: asked again.
      if (!r.ok && r.status === 413 && build.trip !== trip) {
        continue;
      }
      if (!r.ok) {
        return { status: r.status, body: { errors: [r.error] } };
      }
      if (r.corridor) {
        this.keep(trip, r.corridor);
      }
      return onPrepared(api, r.value, r.corridor);
    }
  }
}
