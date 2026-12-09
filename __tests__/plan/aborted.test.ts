import type { LonLat } from "../../src/foundation/geo";
import type { PlanningApiV1, Prepared } from "../../src/oracle/contract";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { onPrepared } from "../../src/plan/prepare";
import * as gate from "../../src/plan/gate";
import * as gated from "../../src/plan/gated";
import { planOffThread } from "../../src/plan/offloaded";
import type { Chart } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

const realPasses = gated.passesAsPlanned;

/**
 * A plan its signal aborts (`stop()`, the client gone) answers stopped, whatever it came to
 * (`plan.ts`, decided 2026-12-08): 503 with the abort's reason in `errors`, never a refusal, a
 * route nor a provider's answer to an aborted session (decided 2026-12-09). The provider here goes on answering as if nothing were aborted.
 */

const NOW = Date.parse("2026-11-18T07:00:00Z");
const HOUR = 3_600_000;

interface Body {
  reason?: string;
  errors?: string[];
  route?: { coordinates: LonLat[] };
  gate?: { reason?: string };
}

/** `a`, deaf to the plan's signal, which it aborts with "plugin stopped" after `after` sessions. */
function abortingAfter(a: PlanningApiV1, after: number, stop: AbortController): PlanningApiV1 {
  const deaf = new AbortController().signal;
  let sessions = 0;
  return {
    ...a,
    session: async (params, _signal, job) => {
      const r = await a.session(params, deaf, job);
      if (++sessions === after) {
        stop.abort(new Error("plugin stopped"));
      }
      return r;
    },
    routeCheck: (body) => a.routeCheck(body, deaf)
  };
}

async function stopped(
  api: PlanningApiV1,
  input: object,
  after: number,
  stop = new AbortController()
) {
  const r = await plan(
    abortingAfter(api, after, stop),
    { from: at(0, 0), to: at(6000, 0), departure: NOW, speed: 3, ...input },
    stop.signal,
    NOW,
    { ...DEFAULT_PLAN, maxWork: 3_000_000 }
  );
  const body = r.body as Body;
  const gate = body.gate?.reason;
  return {
    status: r.status,
    reason: body.reason,
    errors: body.errors,
    route: body.route,
    aborted: stop.signal.aborted,
    ...(gate !== undefined && { gate })
  };
}

const STOPPED = {
  status: 503,
  reason: undefined,
  errors: ["plugin stopped"],
  route: undefined,
  aborted: true
};
const TRIP = { from: at(0, 0), to: at(6000, 0), departure: NOW, speed: 3 };

describe("a plan its signal aborts", () => {
  test("answers stopped, not the route the provider still gave it", async () => {
    const api = syntheticApi({ obstacles: [{ x: 3000, y: 0, r: 400 }] });
    // The provider's own plan, not aborted, is a route.
    expect((await stopped(api, {}, Infinity)).status).toBe(200);
    expect(await stopped(api, {}, 1)).toEqual(STOPPED);
  });

  test("on the way to planning leaving now, after the gate found no departure", async () => {
    // Two bars no single departure crosses in one high water (`waits.test.ts`).
    const shores = (x: number) => [
      { x, y: 8300, r: 8000 },
      { x, y: -8300, r: 8000 }
    ];
    const chart: Chart = {
      obstacles: [...shores(1500), ...shores(4500)],
      tidal: [
        { x: 1500, y: 0, r: 450, needs: 1.17 },
        { x: 4500, y: 0, r: 450, needs: 1.17 }
      ],
      tide: (t) => 1.2 * Math.cos((2 * Math.PI * (t - NOW - 2 * HOUR)) / (12 * HOUR))
    };
    const input = { latestDeparture: NOW + 24 * HOUR, narrows: false, speed: 1.5 };
    const api = syntheticApi(chart);
    const whole = await stopped(api, input, Infinity);
    expect(whole.status).toBe(422);
    expect(whole.gate).toMatch(/no departure up to/);
    // Aborted once the gate found no departure: the plan leaving now runs on, deaf to it.
    const stop = new AbortController();
    const real = gate.timeDeparture;
    let left = 0;
    const timed = jest.spyOn(gate, "timeDeparture").mockImplementation(async (...args) => {
      const t = await real(...args);
      stop.abort(new Error("plugin stopped"));
      return t;
    });
    const leaving = jest.spyOn(gated, "passesAsPlanned").mockImplementation((reply) => {
      left += stop.signal.aborted ? 1 : 0;
      return realPasses(reply);
    });
    try {
      expect(await stopped(api, input, Infinity, stop)).toEqual(STOPPED);
    } finally {
      timed.mockRestore();
      leaving.mockRestore();
    }
    // The plan leaving now was looked at after the abort.
    expect(left).toBeGreaterThan(0);
  });

  test("over a prepared index", async () => {
    const inner = syntheticApi({ obstacles: [{ x: 3000, y: 0, r: 400 }] });
    const prepared: Prepared = {
      coverage: undefined,
      session: (p, s, job) => inner.session(p, s, job),
      routeCheck: (b, s) => inner.routeCheck(b, s),
      release: () => undefined
    };
    const api = onPrepared({ ...inner, features: ["prepare"] }, prepared);
    expect((await stopped(api, {}, Infinity)).status).toBe(200);
    expect(await stopped(api, {}, 1)).toEqual(STOPPED);
  });

  test("in its proof, with the work of its search, the check failing either way", async () => {
    const inner = syntheticApi({ obstacles: [{ x: 3000, y: 0, r: 400 }] });
    // The route check aborts the plan, then fails: thrown, or a provider's reply with no work.
    const failing = (
      stop: AbortController | undefined,
      how: "throws" | "answers"
    ): PlanningApiV1 => ({
      ...inner,
      routeCheck: () => {
        stop?.abort(new Error("plugin stopped"));
        return how === "throws"
          ? Promise.reject(new Error("the provider broke"))
          : Promise.resolve({ status: 503, body: { errors: ["the request was aborted"] } });
      }
    });
    const running = new AbortController().signal;
    const searched = await plan(inner, TRIP, running, NOW, DEFAULT_PLAN);
    const work = (searched.body as { work: number }).work;
    expect(work).toBeGreaterThan(0);
    // Not aborted, each failure is the plan's as before.
    await expect(
      plan(failing(undefined, "throws"), TRIP, running, NOW, DEFAULT_PLAN)
    ).rejects.toThrow("the provider broke");
    expect(await plan(failing(undefined, "answers"), TRIP, running, NOW, DEFAULT_PLAN)).toEqual({
      status: 503,
      body: { errors: ["the request was aborted"] }
    });
    for (const how of ["throws", "answers"] as const) {
      const stop = new AbortController();
      const r = await plan(failing(stop, how), TRIP, stop.signal, NOW, DEFAULT_PLAN);
      expect(r).toEqual({ status: 503, body: { errors: ["plugin stopped"], work } });
    }
  });

  test("handed to the provider's thread", async () => {
    const inner = syntheticApi({ obstacles: [{ x: 3000, y: 0, r: 400 }] });
    const route = await plan(inner, TRIP, new AbortController().signal, NOW, DEFAULT_PLAN);
    expect(route.status).toBe(200);
    // The thread answers the route, or its own error for an aborted request, as `stop` aborts.
    const thread = (answer: "route" | "error", stop?: AbortController): PlanningApiV1 => ({
      ...inner,
      features: [...(inner.features ?? []), "offload"],
      offload: <T>() => {
        stop?.abort(new Error("plugin stopped"));
        return Promise.resolve(
          answer === "route"
            ? { ok: true as const, value: route as T }
            : { ok: false as const, status: 503, error: "the request was aborted" }
        );
      }
    });
    const off = (api: PlanningApiV1, signal: AbortSignal) =>
      planOffThread(api, { input: TRIP, signal, started: NOW, limits: DEFAULT_PLAN }, "/x.js");
    const running = new AbortController().signal;
    expect(await off(thread("route"), running)).toEqual(route);
    expect((await off(thread("error"), running)).status).toBe(503);
    const work = (route.body as { work: number }).work;
    for (const answer of ["route", "error"] as const) {
      const stop = new AbortController();
      const r = await off(thread(answer, stop), stop.signal);
      expect(r).toEqual({
        status: 503,
        body: { errors: ["plugin stopped"], ...(answer === "route" && { work }) }
      });
    }
  });
});
