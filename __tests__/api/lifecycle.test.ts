import { EventEmitter } from "events";
import type { Request, RequestHandler, Response } from "express";
import routePlanner = require("../../src/index");
import type { PlanningApiV1, PrepareResult } from "../../src/oracle/contract";
import { PLANNING_API } from "../../src/oracle/contract";
import { WorkRate } from "../../src/plan/work-rate";
import { apiFor } from "../../src/plugin-api";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * What aborts a plan (AGENTS.md: `stop()` aborts running plans): the plugin stopping or
 * restarting, the client going away; and the work rate, timed only on plans that ran alone.
 * The planner-api review, 2026-12-07, found none of it tested.
 */

const g = globalThis as unknown as Record<symbol, unknown>;
const NOW = Date.parse("2026-12-07T07:00:00Z");
const JSON_TYPE = { "content-type": "application/json" };
const flush = () => new Promise((r) => setImmediate(r));

/** A planning API whose sessions wait until their signal aborts; `signals` holds each one's. */
function waiting(): { api: PlanningApiV1; signals: AbortSignal[] } {
  const signals: AbortSignal[] = [];
  const api: PlanningApiV1 = {
    ...syntheticApi({ obstacles: [] }),
    session: (_params, signal) => {
      signals.push(signal);
      return new Promise((resolve) => {
        signal.addEventListener("abort", () =>
          resolve({ ok: false, status: 503, error: String((signal.reason as Error).message) })
        );
      });
    }
  };
  return { api, signals };
}

/** The plugin's routes on a fake router: `plan` posts a body, `close` the client leaving. */
function mounted() {
  const routes = new Map<string, RequestHandler>();
  const registrar = {
    get: (p: string, h: RequestHandler) => routes.set(`GET ${p}`, h),
    post: (p: string, h: RequestHandler) => routes.set(`POST ${p}`, h)
  };
  const app = {
    setPluginStatus: () => undefined,
    registerResourceProvider: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    use: () => undefined
  };
  const plugin = routePlanner(app as never);
  plugin.registerWithRouter?.({ ...registrar, access: () => registrar } as never);
  const plan = (body: unknown) => {
    const res = new EventEmitter() as unknown as Response & { code?: number };
    const answered = new Promise<{ code: number; body: unknown }>((resolve) => {
      Object.assign(res, {
        setHeader: () => undefined,
        status(code: number) {
          res.code = code;
          return res;
        },
        json(b: unknown) {
          resolve({ code: res.code ?? 200, body: b });
          return res;
        }
      });
    });
    const req = { body, readableEnded: true, headers: JSON_TYPE } as unknown as Request;
    void (routes.get("POST /v1/plan") as RequestHandler)(req, res, () => undefined);
    return { answered, close: () => (res as unknown as EventEmitter).emit("close") };
  };
  return { plugin, plan };
}

const TRIP = { from: at(0, 0), to: at(3000, 0) };

describe("a running plan is aborted", () => {
  afterEach(() => {
    delete g[PLANNING_API];
  });

  test("when the plugin stops: 503 with why, not a refusal, its session's signal aborted", async () => {
    const w = waiting();
    g[PLANNING_API] = w.api;
    const { plugin, plan } = mounted();
    plugin.start({}, () => undefined);
    const p = plan(TRIP);
    await flush();
    expect(w.signals).toHaveLength(1);
    plugin.stop();
    const r = await p.answered;
    // The stopped reply (decided 2026-12-08), not the provider's error for its aborted
    // session, and not a refusal the panel would show as "No route" (decided 2026-12-09).
    expect(r).toEqual({ code: 503, body: { errors: ["plugin stopped"] } });
    expect(w.signals[0]?.aborted).toBe(true);
  });

  test("when the plugin restarts, and the plan asked after it runs", async () => {
    const w = waiting();
    g[PLANNING_API] = w.api;
    const { plugin, plan } = mounted();
    plugin.start({}, () => undefined);
    const first = plan(TRIP);
    await flush();
    plugin.start({}, () => undefined);
    expect(await first.answered).toEqual({ code: 503, body: { errors: ["plugin restarted"] } });
    expect(w.signals[0]?.aborted).toBe(true);
    const second = plan(TRIP);
    await flush();
    expect(w.signals).toHaveLength(2);
    expect(w.signals[1]?.aborted).toBe(false);
    plugin.stop();
    await second.answered;
  });

  test("when the client goes away", async () => {
    const w = waiting();
    g[PLANNING_API] = w.api;
    const { plugin, plan } = mounted();
    plugin.start({}, () => undefined);
    const p = plan(TRIP);
    await flush();
    p.close();
    await p.answered;
    expect(w.signals[0]?.aborted).toBe(true);
    plugin.stop();
  });

  test("an index being built for a plan is aborted when the plugin stops", async () => {
    const inner = syntheticApi({ obstacles: [] });
    const signals: AbortSignal[] = [];
    g[PLANNING_API] = {
      ...inner,
      features: ["prepare"],
      prepare: (_region, signal) => {
        signals.push(signal);
        return new Promise<PrepareResult>(() => undefined);
      }
    } satisfies PlanningApiV1;
    const { plugin, plan } = mounted();
    plugin.start({}, () => undefined);
    void plan(TRIP).answered;
    await flush();
    expect(signals).toHaveLength(1);
    plugin.stop();
    expect(signals[0]?.aborted).toBe(true);
  });
});

describe("the work rate", () => {
  afterEach(() => {
    delete g[PLANNING_API];
  });

  test("counts a plan that ran alone, not two that ran at once", async () => {
    g[PLANNING_API] = syntheticApi({ obstacles: [{ x: 1500, y: 0, r: 300 }] });
    const rate = new WorkRate();
    const record = jest.spyOn(rate, "record");
    let t = NOW;
    const api = apiFor({ now: () => (t += 1000) }, () => new AbortController().signal, undefined, {
      rate
    });
    const never = new AbortController().signal;
    await api.plan(TRIP, never);
    expect(record).toHaveBeenCalledTimes(1);
    await Promise.all([api.plan(TRIP, never), api.plan(TRIP, never)]);
    expect(record).toHaveBeenCalledTimes(1);
  });
});
