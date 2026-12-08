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
 * stopped in its last proof or in a build, the stopped reply's `work` is the work of the searches
 * that ended, each counted once. A new path is a new row of PATHS.
 */

const NOW = Date.parse("2026-12-08T07:00:00Z");
const HOUR = 3_600_000;
const STOPPED = "plugin stopped";
const OPTS = { ...DEFAULT_PLAN, maxWork: 5_000_000 };
const g = globalThis as unknown as Record<symbol, unknown>;

const workOf = (r: Reply): number => (r.body as { work: number }).work;

/** `a` with its route checks counted; the `at`-th aborts `stop` and fails, as if aborted. */
function checking(a: PlanningApiV1, stopAt?: { at: number; stop: AbortController }) {
  let n = 0;
  const api: PlanningApiV1 = {
    ...a,
    routeCheck: (body, signal) => {
      if (++n === stopAt?.at) {
        stopAt.stop.abort(new Error(STOPPED));
        return Promise.reject(new Error("the route check was aborted"));
      }
      return a.routeCheck(body, signal);
    }
  };
  return { api, checks: () => n };
}

/**
 * A path `run` on the planning API it is given. Not stopped, its reply's work is every search's
 * and the request's tally holds the same; stopped at its last route check, every search has
 * ended and the stopped reply answers that work.
 */
function atLastProof(
  chart: () => PlanningApiV1,
  run: (api: PlanningApiV1, signal: AbortSignal, tally: WorkTally) => Promise<Reply>
): Row {
  let checks = 0;
  return {
    async whole() {
      const c = checking(chart());
      const tally = new WorkTally();
      const r = await run(c.api, new AbortController().signal, tally);
      checks = c.checks();
      expect(r.status).toBe(200);
      expect(tally.work).toBe(workOf(r));
      return workOf(r);
    },
    stopped() {
      const stop = new AbortController();
      const c = checking(chart(), { at: checks, stop });
      return run(c.api, stop.signal, new WorkTally());
    }
  };
}

interface Row {
  /** The work of the searches that end before the path is stopped, from a run not stopped. */
  whole(): Promise<number>;
  /** The path stopped in its proof or a build. */
  stopped(): Promise<Reply>;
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
  chart: Chart,
  whole: Bbox,
  wide: (signal: AbortSignal) => Promise<{ ok: false; status: number; error: string }>
): PlanningApiV1 {
  const inner = syntheticApi(chart);
  return {
    ...inner,
    features: ["prepare"],
    prepare: (region, signal) => {
      if (region.every((v, i) => v === whole[i])) {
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

/** A route priced by its risk is planned again in the whole region; that build fails or stops. */
function widening(): Row {
  const from = at(0, 0);
  const to = at(20_000, 0);
  const whole = searchRegion(from, to);
  const trip = { from, to, riskWeight: 0.5 };
  const chart: Chart = { obstacles: [{ x: 10_000, y: 0, r: 600 }] };
  return {
    async whole() {
      // The whole region's build fails: the narrower route stands, its work the search's.
      g[PLANNING_API] = regional(chart, whole, () =>
        Promise.resolve({ ok: false, status: 503, error: "build failed" })
      );
      const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
      const r = await api.plan(trip, new AbortController().signal);
      expect(r.status).toBe(200);
      return workOf(r);
    },
    stopped() {
      const stop = new AbortController();
      // Stopped while the whole region builds, which goes on past the request's wait.
      g[PLANNING_API] = regional(chart, whole, () => {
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
  "the plan's search": atLastProof(() => syntheticApi(ISLAND), planned(TRIP)),
  "the shorter route beside it": atLastProof(
    () => syntheticApi(SOUND),
    planned({ ...TRIP, xteLimit: 30, shorter: true })
  ),
  "the alternatives": atLastProof(
    () => syntheticApi(ISLAND),
    planned({ ...TRIP, alternatives: true })
  ),
  "the tide gate's departure": atLastProof(() => syntheticApi(bars(3000)), planned(TIDAL)),
  // No departure crosses both bars in one high water: the boat waits between them.
  "the wait on the way": atLastProof(
    () => syntheticApi(bars(1500, 4500)),
    planned({ ...TIDAL, waitEnRoute: true })
  ),
  "a plan in the provider's thread": atLastProof(
    () => syntheticApi(ISLAND),
    (api, signal, tally) =>
      planOffThread(
        threaded(api),
        { input: TRIP, signal, started: NOW, limits: OPTS, tally },
        "/lib/plan/offloaded.js"
      )
  ),
  "a region widened": widening()
};

describe("a plan stopped answers the work of its searches that ended", () => {
  afterEach(() => {
    delete g[PLANNING_API];
  });

  test.each(Object.entries(PATHS))("on %s", async (_name, row) => {
    const work = await row.whole();
    expect(work).toBeGreaterThan(0);
    expect(await row.stopped()).toEqual({ status: 422, body: { reason: STOPPED, work } });
  });
});
