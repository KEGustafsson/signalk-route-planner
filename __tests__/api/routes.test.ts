import { EventEmitter } from "events";
import { PassThrough } from "stream";
import type { Request, RequestHandler, Response } from "express";
import { PLANNING_API } from "../../src/oracle/contract";
import { MAX_BODY_BYTES, readJsonBody, registerRoutes } from "../../src/api/routes";
import { WorkRate } from "../../src/plan/work-rate";
import { apiFor } from "../../src/plugin-api";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/** The REST routes with a fake router and a fake planning API (AGENTS.md Validation). */

const g = globalThis as unknown as Record<symbol, unknown>;
const NOW = Date.parse("2026-11-18T07:00:00Z");
const JSON_TYPE = { "content-type": "application/json" };

/** A streamed request sent as JSON. */
const streamed = (o?: ConstructorParameters<typeof PassThrough>[0]) =>
  Object.assign(new PassThrough(o), { headers: JSON_TYPE });

function fakeRouter() {
  const routes = new Map<string, RequestHandler>();
  const levels: string[] = [];
  const registrar = {
    get: (p: string, h: RequestHandler) => routes.set(`GET ${p}`, h),
    post: (p: string, h: RequestHandler) => routes.set(`POST ${p}`, h)
  };
  const router = {
    ...registrar,
    access: (level: string) => {
      levels.push(level);
      return registrar;
    }
  };
  const call = (method: string, path: string, body?: unknown, headers: object = JSON_TYPE) =>
    new Promise<{ code: number; body: unknown }>((resolve) => {
      const res = new EventEmitter() as unknown as Response & { code: number };
      Object.assign(res, {
        setHeader: () => undefined,
        status(code: number) {
          (res as { code: number }).code = code;
          return res;
        },
        json(b: unknown) {
          resolve({ code: (res as { code: number }).code ?? 200, body: b });
          return res;
        }
      });
      const req = { body, readableEnded: true, headers } as unknown as Request;
      const h = routes.get(`${method} ${path}`) as RequestHandler;
      void h(req, res, () => undefined);
    });
  return { router, call, levels };
}

describe("REST routes", () => {
  afterEach(() => {
    delete g[PLANNING_API];
  });

  function mount(running: AbortSignal | undefined = new AbortController().signal) {
    const f = fakeRouter();
    registerRoutes(
      f.router,
      apiFor({ now: () => NOW }, () => running),
      () => undefined
    );
    return f;
  }

  test("routes are open to readonly users", () => {
    expect(mount().levels).toEqual(["readonly"]);
  });

  test("/prepare answers as the plan's handler does: 503 without signalk-underkeel, 400 for a body no plan takes", async () => {
    const f = mount();
    const off = await f.call("POST", "/v1/prepare", { from: at(0, 0), to: at(5000, 0) });
    expect(off).toMatchObject({
      code: 503,
      body: { errors: [expect.stringMatching(/signalk-underkeel/)] }
    });
    g[PLANNING_API] = syntheticApi({ obstacles: [] });
    expect((await f.call("POST", "/v1/prepare", { from: [0, 0] })).code).toBe(400);
    // A provider that prepares nothing has nothing to build: ready as it is.
    const ready = await f.call("POST", "/v1/prepare", { from: at(0, 0), to: at(5000, 0) });
    expect(ready).toEqual({ code: 200, body: { state: "ready" } });
  });

  test("without signalk-underkeel: status off and /plan 503, both with the reason", async () => {
    const f = mount();
    expect((await f.call("GET", "/v1/status")).body).toMatchObject({
      state: "off",
      reason: expect.stringMatching(/signalk-underkeel/)
    });
    const r = await f.call("POST", "/v1/plan", { from: at(0, 0), to: at(5000, 0) });
    expect(r.code).toBe(503);
    expect(JSON.stringify(r.body)).toMatch(/signalk-underkeel 0.7.0 or later is not running/);
  });

  test("an index not ready: /plan 503 with underkeel's reason", async () => {
    g[PLANNING_API] = syntheticApi(
      { obstacles: [] },
      { unavailable: () => "building the chart box" }
    );
    const r = await mount().call("POST", "/v1/plan", { from: at(0, 0), to: at(5000, 0) });
    expect(r).toEqual({ code: 503, body: { errors: ["building the chart box"] } });
  });

  test("a plan around an island, at underkeel's default speed", async () => {
    const api = syntheticApi({ obstacles: [{ x: 2500, y: 0, r: 600 }] });
    g[PLANNING_API] = api;
    const f = mount();
    expect((await f.call("GET", "/v1/status")).body).toEqual({
      state: "ready",
      provider: "synthetic",
      work: { budget: 1_200_000, plans: 0 },
      defaults: { speed: 3, xteLimit: 30, probability: 0.01 }
    });
    const r = await f.call("POST", "/v1/plan", { from: at(0, 0), to: at(5000, 0) });
    expect(r.code).toBe(200);
    expect(r.body).toMatchObject({ status: "ok", direct: { status: "fail" } });
    expect(api.sessions[0]).toMatchObject({ departure: NOW, speed: 3 });
  });

  test("each plan's work and time are recorded, and the status says what the budget takes", async () => {
    g[PLANNING_API] = syntheticApi({ obstacles: [{ x: 2500, y: 0, r: 600 }] });
    let t = NOW;
    const clock = { now: () => (t += 1000) };
    const seen: [unknown, number][] = [];
    class Spy extends WorkRate {
      override record(work: unknown, ms: number): void {
        seen.push([work, ms]);
        super.record(2_400_000, ms);
      }
    }
    let planned = 0;
    const f = fakeRouter();
    registerRoutes(
      f.router,
      apiFor(clock, () => new AbortController().signal, undefined, {
        rate: new Spy(),
        planned: () => planned++
      }),
      () => undefined
    );
    const r = await f.call("POST", "/v1/plan", { from: at(0, 0), to: at(5000, 0) });
    expect(r.code).toBe(200);
    const work = (r.body as { work?: unknown }).work;
    expect(typeof work === "number" && Number.isFinite(work) && work > 0).toBe(true);
    expect(seen).toEqual([[work, 1000]]);
    expect(planned).toBe(1);
    expect((await f.call("GET", "/v1/status")).body).toMatchObject({
      work: { budget: 1_200_000, plans: 1, unitsPerSecond: 2_400_000, budgetSeconds: 0.5 }
    });
  });

  test("the status states the draft signalk-underkeel plans with, when it states one", async () => {
    g[PLANNING_API] = syntheticApi(
      { obstacles: [] },
      {
        defaults: () => ({
          speed: 3,
          xteLimit: 30,
          probability: 0.01,
          planningBuffer: 10,
          draft: 0.9
        })
      }
    );
    expect((await mount().call("GET", "/v1/status")).body).toMatchObject({
      defaults: { speed: 3, xteLimit: 30, probability: 0.01, draft: 0.9 }
    });
  });

  test("the status states the air height and margin signalk-underkeel plans with, when it states them", async () => {
    const given = (extra: { airHeight?: number; airMargin?: number }, features = ["objects"]) =>
      syntheticApi(
        { obstacles: [] },
        {
          features,
          defaults: () => ({
            speed: 3,
            xteLimit: 30,
            probability: 0.01,
            planningBuffer: 10,
            ...extra
          })
        }
      );
    g[PLANNING_API] = given({ airHeight: 4, airMargin: 0.5 });
    expect((await mount().call("GET", "/v1/status")).body).toMatchObject({
      defaults: { speed: 3, xteLimit: 30, probability: 0.01, airHeight: 4, airMargin: 0.5 }
    });
    // The margin alone: no air height is known, and none is invented.
    g[PLANNING_API] = given({ airMargin: 0.5 });
    expect(
      ((await mount().call("GET", "/v1/status")).body as { defaults: unknown }).defaults
    ).toEqual({
      speed: 3,
      xteLimit: 30,
      probability: 0.01,
      airMargin: 0.5
    });
    // From a provider that gives the planner no bridges, neither: a plan there is held to none,
    // and the panel must not read an air height as one a bridge is checked against.
    g[PLANNING_API] = given({ airHeight: 4, airMargin: 0.5 }, ["raster"]);
    expect(
      ((await mount().call("GET", "/v1/status")).body as { defaults: unknown }).defaults
    ).toEqual({
      speed: 3,
      xteLimit: 30,
      probability: 0.01
    });
    // Not a number: left out.
    g[PLANNING_API] = given({ airHeight: Number.NaN, airMargin: Number.POSITIVE_INFINITY });
    expect(
      ((await mount().call("GET", "/v1/status")).body as { defaults: unknown }).defaults
    ).toEqual({
      speed: 3,
      xteLimit: 30,
      probability: 0.01
    });
  });

  test("the plugin's not-for-navigation setting is the accept of a request that names none", async () => {
    g[PLANNING_API] = syntheticApi({ obstacles: [] });
    const f = fakeRouter();
    registerRoutes(
      f.router,
      apiFor({ now: () => NOW }, () => new AbortController().signal, undefined, {
        accept: () => ["NOT_FOR_NAVIGATION"]
      }),
      () => undefined
    );
    const ends = { from: at(0, 0), to: at(5000, 0) };
    const set = await f.call("POST", "/v1/plan", ends);
    expect(set.code).toBe(200);
    expect(set.body).toMatchObject({ accepted: ["NOT_FOR_NAVIGATION"] });
    // A request's own list, even an empty one, keeps its place.
    const own = await f.call("POST", "/v1/plan", { ...ends, accept: [] });
    expect(own.code).toBe(200);
    expect(own.body).not.toHaveProperty("accepted");
  });

  test("a bad body is 400; a stopped plugin is 503", async () => {
    g[PLANNING_API] = syntheticApi({ obstacles: [] });
    expect((await mount().call("POST", "/v1/plan", { from: "x" })).code).toBe(400);
    const stopped = fakeRouter();
    registerRoutes(
      stopped.router,
      apiFor({ now: () => NOW }, () => undefined),
      () => undefined
    );
    expect(await stopped.call("POST", "/v1/plan", { from: at(0, 0), to: at(5000, 0) })).toEqual({
      code: 503,
      body: { errors: ["plugin not started"] }
    });
  });

  test("a body not sent as application/json is refused 415, unread, on both routes", async () => {
    g[PLANNING_API] = syntheticApi({ obstacles: [] });
    const f = mount();
    const trip = { from: at(0, 0), to: at(5000, 0) };
    for (const path of ["/v1/plan", "/v1/prepare"]) {
      for (const headers of [{}, { "content-type": "text/plain" }, { "content-type": "a/json" }]) {
        const r = await f.call("POST", path, trip, headers);
        expect({ path, headers, code: r.code }).toEqual({ path, headers, code: 415 });
      }
    }
    // A charset or another case of the type is JSON still.
    const typed = { "content-type": "Application/JSON; charset=utf-8" };
    expect((await f.call("POST", "/v1/prepare", trip, typed)).code).toBe(200);
    const req = Object.assign(new PassThrough(), { headers: { "content-type": "text/plain" } });
    req.write("{}");
    await expect(readJsonBody(req as unknown as Request)).rejects.toThrow(/application\/json/);
    // Not read: what the client wrote is still in the stream.
    expect(req.readableLength).toBe(2);
  });

  test("an oversize streamed body is refused without closing the socket", async () => {
    // autoDestroy off: the stream would destroy itself once drained, whatever the handler does.
    const req = streamed({ autoDestroy: false });
    const read = readJsonBody(req as unknown as Request);
    req.write(Buffer.alloc(MAX_BODY_BYTES + 1, 32));
    req.end(Buffer.from("{}"));
    await expect(read).rejects.toThrow("request body too large");
    expect(req.destroyed).toBe(false);
    req.destroy();
  });

  test("a streamed body within the cap is parsed", async () => {
    const req = streamed();
    const read = readJsonBody(req as unknown as Request);
    req.end(Buffer.from('{"a":1}'));
    await expect(read).resolves.toEqual({ a: 1 });
  });
});
