import type { Bbox, Host, PlanningApiV1, Prepared, Reply } from "../../src/oracle/contract";
import { PLANNING_API } from "../../src/oracle/contract";
import { WorkTally } from "../../src/plan/aborted";
import type { OffloadedPlan } from "../../src/plan/offloaded";
import planHosted, { planOffThread } from "../../src/plan/offloaded";
import { DEFAULT_PLAN } from "../../src/plan/options";
import type { PlanInput } from "../../src/plan/plan";
import { plan } from "../../src/plan/plan";
import { Preparer, searchRegion, tripRegion } from "../../src/plan/prepare";
import { apiFor } from "../../src/plugin-api";
import type { Chart } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * The work a stopped plan answers (`WorkTally`, decided 2026-12-08): on every path a plan takes,
 * stopped in its last proof, a session or a build, the stopped reply's `work` is the work of the
 * sessions that ended, each counted once. Not stopped, the reply's own `work` is the same sum, as
 * the provider counted it and as the request's tally did. A new path is a new row of PATHS.
 */

const NOW = Date.parse("2026-12-08T07:00:00Z");
const HOUR = 3_600_000;
const STOPPED = "plugin stopped";
const OPTS = { ...DEFAULT_PLAN, maxWork: 5_000_000 };
const g = globalThis as unknown as Record<symbol, unknown>;

const workOf = (r: Reply): number => (r.body as { work: number }).work;
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

/** Where a run is stopped: at its `n`-th route check or session, which then fails. */
interface StopAt {
  at: "check" | "session";
  n: number;
  stop: AbortController;
}

/**
 * `a` as the provider counts it: each session's work as its job ends, by the order the sessions
 * were asked, and the route checks asked. Stopped at a check or session (`StopAt`), that one
 * aborts the plan and fails as an aborted one does: no job run, no work.
 */
function watched(a: PlanningApiV1, stopAt?: StopAt) {
  const works: number[] = [];
  let sessions = 0;
  let checks = 0;
  const stopping = (at: StopAt["at"], n: number): boolean => {
    if (stopAt?.at !== at || stopAt.n !== n) {
      return false;
    }
    stopAt.stop.abort(new Error(STOPPED));
    return true;
  };
  const api: PlanningApiV1 = {
    ...a,
    session: (params, signal, job) => {
      const i = sessions++;
      if (stopping("session", i + 1)) {
        return Promise.resolve({ ok: false, status: 503, error: "the session was aborted" });
      }
      return a.session(params, signal, async (s) => {
        try {
          return await job(s);
        } finally {
          works[i] = s.work();
        }
      });
    },
    routeCheck: (body, signal) =>
      stopping("check", ++checks)
        ? Promise.reject(new Error("the route check was aborted"))
        : a.routeCheck(body, signal)
  };
  return { api, works, sessions: () => sessions, checks: () => checks };
}

interface Row {
  /** The work of the sessions that end before the path is stopped, from a run not stopped. */
  whole(): Promise<number>;
  /** The path stopped in its last proof, its last session or a build. */
  stopped(): Promise<Reply>;
}

/**
 * A path `run` on the planning API it is given, `status` its reply not stopped. Stopped at its
 * last route check, every session has ended; at its last session (`at: "session"`), every one
 * before it.
 */
function path(
  chart: () => PlanningApiV1,
  run: (api: PlanningApiV1, signal: AbortSignal, tally: WorkTally) => Promise<Reply>,
  o: { status: number; at?: StopAt["at"] } = { status: 200 }
): Row {
  const at = o.at ?? "check";
  let n = 0;
  return {
    async whole() {
      const w = watched(chart());
      const tally = new WorkTally();
      const r = await run(w.api, new AbortController().signal, tally);
      expect(r.status).toBe(o.status);
      // The reply's work, the provider's and the request's tally: one sum, nothing twice.
      expect([workOf(r), tally.work]).toEqual([sum(w.works), sum(w.works)]);
      n = at === "check" ? w.checks() : w.sessions();
      expect(n).toBeGreaterThan(at === "check" ? 0 : 1);
      return at === "check" ? workOf(r) : sum(w.works.slice(0, n - 1));
    },
    stopped() {
      const stop = new AbortController();
      const w = watched(chart(), { at, n, stop });
      return run(w.api, stop.signal, new WorkTally());
    }
  };
}

const TRIP: PlanInput = { from: at(0, 0), to: at(6000, 0), departure: NOW, speed: 3 };
const ISLAND: Chart = { obstacles: [{ x: 3000, y: 0, r: 400 }] };

/** Land across x = 3000 with a shallow sound on a line: a shorter route beside the one round. */
const SOUND: Chart = {
  obstacles: [
    { x: 3000, y: 1513, r: 1500 },
    { x: 3000, y: -1513, r: 1500 }
  ],
  shallows: [{ x: 3000, y: 0, r: 40 }],
  lines: [
    {
      class: "NAVLINE",
      points: [
        [0, 0],
        [6000, 0]
      ],
      designDraft: 2.1
    }
  ]
};

/** Bars across the way at `xs`, each crossed only near high water, two hours on and after. */
const bars = (...xs: number[]): Chart => ({
  obstacles: xs.flatMap((x) => [
    { x, y: 8300, r: 8000 },
    { x, y: -8300, r: 8000 }
  ]),
  tidal: xs.map((x) => ({ x, y: 0, r: 450, needs: 1.17 })),
  tide: (t) => 1.2 * Math.cos((2 * Math.PI * (t - NOW - 2 * HOUR)) / (12 * HOUR))
});
/** Timed by the tide, at its latest a day on. */
const TIDAL: PlanInput = { ...TRIP, speed: 1.5, narrows: false, latestDeparture: NOW + 24 * HOUR };

/** `inner` handing its plans to a request thread that runs them as the provider does. */
function threaded(inner: PlanningApiV1): PlanningApiV1 {
  return {
    ...inner,
    features: ["offload"],
    offload: async <T>(job: { args: unknown }, signal: AbortSignal) => {
      const host: Host = { api: { ...inner, features: [] }, signal };
      const value = await planHosted(host, structuredClone(job.args) as OffloadedPlan);
      return { ok: true as const, value: structuredClone(value) as T };
    }
  };
}

/** A provider that prepares each region asked; the whole search region's build `whole` answers. */
function regional(
  inner: PlanningApiV1,
  whole: Bbox,
  wide?: (signal: AbortSignal) => Promise<{ ok: false; status: number; error: string }>,
  asked: Bbox[] = []
): PlanningApiV1 {
  return {
    ...inner,
    features: ["prepare"],
    prepare: (region, signal) => {
      asked.push(region);
      if (wide && region.every((v, i) => v === whole[i])) {
        return wide(signal);
      }
      const [w, s, e, n] = tripRegion([region[0], region[1]], [region[2], region[3]], 2000);
      return Promise.resolve({
        ok: true as const,
        value: {
          coverage: [w, s, e, n] as Bbox,
          session: (p, sig, job) => inner.session(p, sig, job),
          routeCheck: (b, sig) => inner.routeCheck(b, sig),
          release: () => undefined
        } satisfies Prepared
      });
    }
  };
}

/** A route priced by its risk, planned again in the whole region: a trip that widens. */
const WIDE = {
  trip: { from: at(0, 0), to: at(20_000, 0), riskWeight: 0.5 },
  whole: searchRegion(at(0, 0), at(20_000, 0)),
  chart: { obstacles: [{ x: 10_000, y: 0, r: 600 }] } as Chart
};

/**
 * The trip planned in its snug region and again in the whole one: its reply states both plans'
 * work, as the provider counted it. Stopped at its last route check, both plans' sessions ended.
 */
function widened(): Row {
  const { trip, whole, chart } = WIDE;
  let n = 0;
  return {
    async whole() {
      const w = watched(syntheticApi(chart));
      const asked: Bbox[] = [];
      g[PLANNING_API] = regional(w.api, whole, undefined, asked);
      const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
      const r = await api.plan(trip, new AbortController().signal);
      expect(r.status).toBe(200);
      // Planned in the whole region after the snug one: more than one plan's sessions.
      expect(asked).toContainEqual(whole);
      expect(workOf(r)).toBe(sum(w.works));
      n = w.checks();
      return workOf(r);
    },
    stopped() {
      const stop = new AbortController();
      const w = watched(syntheticApi(chart), { at: "check", n, stop });
      g[PLANNING_API] = regional(w.api, whole);
      const api = apiFor({ now: () => NOW }, () => stop.signal, new Preparer(5));
      return api.plan(trip, new AbortController().signal);
    }
  };
}

/** The trip planned in its snug region; the whole region's build fails, or runs on stopped. */
function widening(): Row {
  const { trip, whole, chart } = WIDE;
  return {
    async whole() {
      // The whole region's build fails: the narrower route stands, its work its sessions'.
      const w = watched(syntheticApi(chart));
      g[PLANNING_API] = regional(w.api, whole, () =>
        Promise.resolve({ ok: false, status: 503, error: "build failed" })
      );
      const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
      const r = await api.plan(trip, new AbortController().signal);
      expect(r.status).toBe(200);
      expect(workOf(r)).toBe(sum(w.works));
      return workOf(r);
    },
    stopped() {
      const stop = new AbortController();
      // Stopped while the whole region builds, which goes on past the request's wait.
      g[PLANNING_API] = regional(syntheticApi(chart), whole, () => {
        stop.abort(new Error(STOPPED));
        return new Promise(() => undefined);
      });
      const api = apiFor({ now: () => NOW }, () => stop.signal, new Preparer(5));
      return api.plan(trip, new AbortController().signal);
    }
  };
}

const planned =
  (input: PlanInput) =>
  (api: PlanningApiV1, signal: AbortSignal, tally: WorkTally): Promise<Reply> =>
    plan(api, input, signal, NOW, OPTS, tally);

const PATHS: Record<string, Row> = {
  "the plan's search": path(() => syntheticApi(ISLAND), planned(TRIP)),
  "the shorter route beside it": path(
    () => syntheticApi(SOUND),
    planned({ ...TRIP, xteLimit: 30, shorter: true })
  ),
  "the alternatives": path(() => syntheticApi(ISLAND), planned({ ...TRIP, alternatives: true })),
  // A bar the tide never clears: the first search finds none, and the tighter reaches are asked.
  "the tighter searches after the first": path(
    () => syntheticApi({ ...bars(3000), tidal: [{ x: 3000, y: 0, r: 450, needs: 1.25 }] }),
    planned({ ...TRIP, speed: 1.5, narrows: false }),
    { status: 422, at: "session" }
  ),
  "the tide gate's departure": path(() => syntheticApi(bars(3000)), planned(TIDAL)),
  // No departure crosses both bars in one high water: the boat waits between them.
  "the wait on the way": path(
    () => syntheticApi(bars(1500, 4500)),
    planned({ ...TIDAL, waitEnRoute: true })
  ),
  "a plan in the provider's thread": path(
    () => syntheticApi(ISLAND),
    (api, signal, tally) =>
      planOffThread(
        threaded(api),
        { input: TRIP, signal, started: NOW, limits: OPTS, tally },
        "/lib/plan/offloaded.js"
      )
  ),
  "a region widened": widened(),
  "a wider build that runs on": widening()
};

describe("a plan stopped answers the work of its sessions that ended", () => {
  afterEach(() => {
    delete g[PLANNING_API];
  });

  test.each(Object.entries(PATHS))("on %s", async (_name, row) => {
    const work = await row.whole();
    expect(work).toBeGreaterThan(0);
    expect(await row.stopped()).toEqual({ status: 503, body: { errors: [STOPPED], work } });
  });
});
