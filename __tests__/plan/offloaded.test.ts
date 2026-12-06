import type {
  Host,
  HostedJob,
  PlanningApiV1,
  Prepared,
  SessionResult
} from "../../src/oracle/contract";
import { canOffload } from "../../src/oracle/contract";
import type { OffloadedPlan } from "../../src/plan/offloaded";
import planHosted, { hostedModule, planOffThread } from "../../src/plan/offloaded";
import { DEFAULT_PLAN } from "../../src/plan/options";
import type { PlanInput } from "../../src/plan/plan";
import { plan } from "../../src/plan/plan";
import { inCorridor, onPrepared, preparedOf } from "../../src/plan/prepare";
import { boxReleased } from "../../src/plugin-api";
import type { Synthetic } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * A plan handed to signalk-underkeel's request thread (`plan/offloaded.ts`) is the plan run
 * here: the same function on the thread's API, its arguments and reply copied between threads.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");
const ISLAND = { obstacles: [{ x: 2500, y: 0, r: 600 }] };
const TRIP: PlanInput = { from: at(0, 0), to: at(5000, 0), departure: NOW, speed: 3, draft: 1.9 };
const MODULE = "/lib/plan/offloaded.js";

/** What only the server's thread serves: the thread's API lists none of them. */
const MAIN_ONLY = new Set(["prepare", "corridor", "survey", "held", "offload"]);

/**
 * `offload` as the provider serves it over `index`: the job's arguments and its value are
 * structured-cloned, and its function gets the index's sessions and route check with the
 * features the thread serves.
 */
function offloadOver(
  index: Pick<PlanningApiV1, "session" | "routeCheck">,
  base: PlanningApiV1,
  coverage: PlanningApiV1["coverage"],
  jobs: HostedJob[]
): NonNullable<PlanningApiV1["offload"]> {
  return async <T>(job: HostedJob, signal: AbortSignal): Promise<SessionResult<T>> => {
    jobs.push(job);
    const host: Host = {
      api: {
        version: 1,
        provider: base.provider,
        features: (base.features ?? []).filter((f) => !MAIN_ONLY.has(f)),
        unavailable: () => base.unavailable(),
        coverage,
        defaults: () => base.defaults(),
        session: (p, s, j) => index.session(p, s, j),
        routeCheck: (b, s) => index.routeCheck(b, s)
      },
      signal
    };
    const value = await planHosted(host, structuredClone(job.args) as OffloadedPlan);
    return { ok: true, value: structuredClone(value) as T };
  };
}

function provider(chart = ISLAND): { api: PlanningApiV1; inner: Synthetic; jobs: HostedJob[] } {
  const inner = syntheticApi(chart);
  const jobs: HostedJob[] = [];
  const api: PlanningApiV1 = { ...inner, features: ["objects", "prepare", "corridor", "offload"] };
  api.offload = offloadOver(inner, api, () => undefined, jobs);
  return { api, inner, jobs };
}

const args = (input: PlanInput = TRIP) => ({
  input,
  signal: NEVER,
  started: NOW,
  limits: DEFAULT_PLAN
});

describe("a plan handed to the provider's thread", () => {
  test("is the plan run here", async () => {
    for (const input of [TRIP, { ...TRIP, alternatives: true }, { ...TRIP, to: at(0, 0) }]) {
      const here = await plan(provider().api, input, NEVER, NOW, DEFAULT_PLAN);
      const p = provider();
      const there = await planOffThread(p.api, args(input), MODULE);
      expect(there).toEqual(here);
      expect(p.jobs).toEqual([
        { module: MODULE, args: { input, started: NOW, limits: DEFAULT_PLAN } }
      ]);
    }
    const ok = await planOffThread(provider().api, args(), MODULE);
    expect(ok.status).toBe(200);
  });

  test("over a prepared index plans on that index, within its corridor", async () => {
    const p = provider({ obstacles: [] });
    // A corridor that leaves the straight line: north 3 km, east, and south again.
    const corridor: [number, number, number, number][] = [
      [...at(-800, -800), ...at(800, 3800)] as [number, number, number, number],
      [...at(-800, 2200), ...at(5800, 3800)] as [number, number, number, number],
      [...at(4200, -800), ...at(5800, 3800)] as [number, number, number, number]
    ];
    const jobs: HostedJob[] = [];
    const coverage: [number, number, number, number] = [21, 59, 23, 61];
    const prepared: Prepared = {
      coverage,
      session: (params, s, job) => p.inner.session(params, s, job),
      routeCheck: (b, s) => p.inner.routeCheck(b, s),
      release: () => undefined
    };
    prepared.offload = offloadOver(prepared, p.api, () => coverage, jobs);
    const on = onPrepared(p.api, prepared, corridor);
    expect(preparedOf(on)).toEqual({ corridor });
    expect(inCorridor(on)).toBe(true);
    const here = await plan(on, TRIP, NEVER, NOW, DEFAULT_PLAN);
    const there = await planOffThread(on, args(), MODULE);
    expect(there).toEqual(here);
    // The index's own offload took it, not the provider's, and it was told of the corridor.
    expect(p.jobs).toEqual([]);
    expect((jobs[0]?.args as OffloadedPlan).prepared).toEqual({ corridor });
    // The corridor reached the thread's sessions: its search region is the corridor's, so the
    // plan is not the one the provider's own index gives.
    const open = await plan(p.api, TRIP, NEVER, NOW, DEFAULT_PLAN);
    const work = (r: { body: unknown }): number => (r.body as { work: number }).work;
    expect(work(there)).not.toBe(work(open));
  });

  test("over a prepared index released since is refused by that index, and plans on no other", async () => {
    const p = provider();
    const jobs: HostedJob[] = [];
    const coverage: [number, number, number, number] = [21, 59, 23, 61];
    const asked = { released: 0, provider: 0 };
    const session = p.inner.session.bind(p.inner);
    p.inner.session = (params, s, job) => {
      asked.provider++;
      return session(params, s, job);
    };
    // As underkeel refuses a session on a planning box released since it was prepared.
    const prepared: Prepared = {
      coverage,
      session: () => {
        asked.released++;
        return Promise.resolve({
          ok: false as const,
          status: 503,
          error: "the planning box was released; prepare it again"
        });
      },
      routeCheck: (b, s) => p.inner.routeCheck(b, s),
      release: () => undefined
    };
    prepared.offload = offloadOver(prepared, p.api, () => coverage, jobs);
    const on = onPrepared(p.api, prepared, [coverage]);
    const here = await plan(on, TRIP, NEVER, NOW, DEFAULT_PLAN);
    const there = await planOffThread(on, args(), MODULE);
    // The refusal `/plan` prepares again on, from the thread as from here.
    expect(boxReleased(there)).toBe(true);
    expect(there).toEqual(here);
    // The thread's sessions were the released index's own: the provider's index in use, which
    // the corridor was not made for, was asked nothing.
    expect(jobs).toHaveLength(1);
    expect(p.jobs).toEqual([]);
    expect(asked).toEqual({ released: 2, provider: 0 });
  });

  test("over a prepared index with no corridor is told so, and has its coverage", async () => {
    const p = provider();
    const jobs: HostedJob[] = [];
    const coverage: [number, number, number, number] = [21, 59, 23, 61];
    const seen: unknown[] = [];
    const prepared: Prepared = {
      coverage,
      session: (params, s, job) => p.inner.session(params, s, job),
      routeCheck: (b, s) => p.inner.routeCheck(b, s),
      release: () => undefined,
      offload: (job, signal) => {
        seen.push((job.args as OffloadedPlan).prepared);
        return offloadOver(p.inner, p.api, () => coverage, jobs)(job, signal);
      }
    };
    const on = onPrepared(p.api, prepared);
    expect(inCorridor(on)).toBe(false);
    expect(await planOffThread(on, args(), MODULE)).toEqual(
      await plan(on, TRIP, NEVER, NOW, DEFAULT_PLAN)
    );
    expect(seen).toEqual([{}]);
    // A prepared index of a provider that hands nothing over has no offload of its own.
    const plain = onPrepared(p.api, { ...prepared, offload: undefined });
    expect(canOffload(plain)).toBe(false);
  });

  test("runs here when the thread does not take it, and with no compiled module to require", async () => {
    const here = await plan(provider().api, TRIP, NEVER, NOW, DEFAULT_PLAN);
    const p = provider();
    let asked = 0;
    p.api.offload = () => {
      asked++;
      return Promise.resolve({ ok: false, status: 501, error: "no request thread" });
    };
    expect(await planOffThread(p.api, args(), MODULE)).toEqual(here);
    expect(asked).toBe(1);
    // Run from src/ there is no offloaded.js beside the module: nothing is handed over.
    expect(hostedModule()).toBeUndefined();
    expect(await planOffThread(p.api, args())).toEqual(here);
    expect(asked).toBe(1);
    // A provider without the feature is planned on here.
    const old = syntheticApi(ISLAND);
    expect(canOffload(old)).toBe(false);
    expect(await planOffThread(old, args(), MODULE)).toEqual(here);
  });

  test("lost or aborted there answers 503 and is not run again here", async () => {
    const p = provider();
    p.api.offload = () =>
      Promise.resolve({ ok: false, status: 503, error: "the request thread stopped; try again" });
    expect(await planOffThread(p.api, args(), MODULE)).toEqual({
      status: 503,
      body: { errors: ["the request thread stopped; try again"] },
      headers: { "Retry-After": "2" }
    });
    expect(p.inner.sessions).toEqual([]);
  });

  test("that threw there throws here", async () => {
    const p = provider();
    p.api.offload = () => Promise.resolve({ ok: false, status: 500, error: "the search broke" });
    await expect(planOffThread(p.api, args(), MODULE)).rejects.toThrow("the search broke");
  });
});
