import type { LonLat } from "../../src/foundation/geo";
import type { PlanningApiV1 } from "../../src/oracle/contract";
import { closer, lookedCloser } from "../../src/plan/closer";
import type { PlanOptions } from "../../src/plan/options";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import * as search from "../../src/plan/search";
import type { Part } from "../../src/plan/stages";
import * as band from "../../src/search/band";
import { OK_ONLY } from "../../src/search/passes";
import type { Chart, Circle } from "../helpers/synthetic-oracle";
import { at, syntheticApi, xy } from "../helpers/synthetic-oracle";

/**
 * Looking closer where the way is blocked (plan §4.1 step 8): a long trip's squares are coarse,
 * so each stretch of a lowest-risk route that does not pass is planned again as a trip of its own.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");

/** Circles of radius `r` with centres 50 m apart from (x0, y0) to (x1, y1). */
function row([x0, y0]: [number, number], [x1, y1]: [number, number], r: number): Circle[] {
  const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 50);
  return Array.from({ length: n + 1 }, (_, i) => ({
    x: x0 + ((x1 - x0) * i) / n,
    y: y0 + ((y1 - y0) * i) / n,
    r
  }));
}

/**
 * Land across x = 2500 but for a gap 600 m wide, a shoal bar in it: 60 m through south of y = 0,
 * 400 m through north of it, where a channel 50 m wide leads through when `channel`.
 */
function bar(channel: boolean): Chart {
  const land = [1, -1].flatMap((side) =>
    row([2500, side * 410], [2500, side * 6000], 110).filter((_, i) => i % 3 === 0)
  );
  const along = (y: number): Circle[] => row([2330, y], [2670, y], 40);
  return {
    obstacles: land,
    shallows: [
      ...row([2500, -310], [2500, 0], 40),
      ...[40, 85, 215, 260, 305].flatMap(along),
      ...(channel ? [] : along(150))
    ]
  };
}

interface Body {
  status: string;
  fallback?: string;
  work: number;
  route: { coordinates: LonLat[] };
  check: { legs: { status: string; part: string; length: number; risk: number }[] };
  gate?: { reason?: string; waitMinutes?: number };
  alternatives?: { status: string }[];
}

/** A trip of 5 km, on squares of 40 m. */
const TRIP = { from: at(0, 0), to: at(5000, 0), departure: NOW, speed: 3, xteLimit: 30 };
const LIMITS = { ...DEFAULT_PLAN, maxSideUnits: 256, maxWork: 20_000_000 };

/** TRIP over `chart` with a fallback, or as `input` and `limits` say otherwise. */
async function planned(chart: Chart, limits: Partial<PlanOptions> = {}, input: object = {}) {
  const features = chart.bridges && { features: ["objects"] };
  const asked = { ...TRIP, fallback: true, ...input };
  const r = await plan(syntheticApi(chart, features), asked, NEVER, NOW, { ...LIMITS, ...limits });
  return { r, body: r.body as Body };
}

/** Where the route crosses x = 2500, metres north. */
function crossing(route: LonLat[]): number {
  const i = route.findIndex((p) => xy(p)[0] > 2500);
  const [[ax, ay], [bx, by]] = [xy(route[i - 1] as LonLat), xy(route[i] as LonLat)];
  return ay + ((by - ay) * (2500 - ax)) / (bx - ax);
}

describe("looking closer where the way is blocked", () => {
  const searches = jest.spyOn(search, "searchRoute");
  beforeEach(() => searches.mockClear());
  afterAll(() => searches.mockRestore());
  /** The searches that may cross what does not pass: the trip's own, and each closer look. */
  const looks = () => searches.mock.calls.filter((c) => c[5] !== false).length - 1;
  const failing = (body: Body) => body.check.legs.filter((l) => l.status === "fail");

  test("a channel narrower than the squares is found, and the route passes", async () => {
    const { r, body } = await planned(bar(true));
    expect(r.status).toBe(200);
    expect(looks()).toBe(1);
    expect(Math.abs(crossing(body.route.coordinates) - 150)).toBeLessThan(15);
    expect(body.check.legs.every((l) => l.status === "ok")).toBe(true);
    // No leg is left to the fallback: a route like any other.
    expect(body.fallback).toBeUndefined();
  });

  test("a way that passes now is not drawn again over its whole length", async () => {
    const fine = jest.spyOn(band, "bandShortest");
    const { body } = await planned(bar(true));
    expect(body.fallback).toBeUndefined();
    expect(fine).not.toHaveBeenCalled();
    fine.mockRestore();
  });

  test("a bar with no way through is crossed where it is thin, and only there marked", async () => {
    const { r, body } = await planned(bar(false));
    expect(r.status).toBe(200);
    expect(looks()).toBe(1);
    expect(body.fallback).toMatch(/no route the check passes connects the points/);
    expect(crossing(body.route.coordinates)).toBeLessThan(0);
    expect(failing(body).length).toBeGreaterThan(0);
    expect(failing(body).reduce((m, l) => m + l.length, 0)).toBeLessThan(250);
  });

  test("nothing is looked at again on the finest squares", async () => {
    const { maxSideUnits } = DEFAULT_PLAN;
    const { r, body } = await planned(bar(true), { maxSideUnits });
    expect(r.status).toBe(200);
    expect(looks()).toBe(0);
    expect(body.fallback).toBeUndefined();
    await planned(bar(false), { maxSideUnits });
    expect(looks()).toBe(1);
  });

  test("the looks share the work the other searches leave, so none is refused for them", async () => {
    // Bars right across the trip: each look proves that no channel leads through one.
    const shallows = [1000, 3000, 5000, 7000, 9000].flatMap((x) =>
      row([x, -11000], [x, 11000], 75)
    );
    const trip = { to: at(10000, 0) };
    const whole = await planned({ obstacles: [], shallows }, { maxSideUnits: 128 }, trip);
    searches.mockClear();
    const maxWork = 0.7 * whole.body.work;
    const { r, body } = await planned(
      { obstacles: [], shallows },
      { maxSideUnits: 128, maxWork },
      trip
    );
    expect(r.status).toBe(200);
    // To the limit, but for the last few checks.
    expect(body.work).toBeLessThan(1.01 * maxWork);
    expect(looks()).toBe(5);
    // The looks come after every strict search, each on half of what the one before it left.
    const strict = searches.mock.calls.map((c) => c[5] === false);
    expect(strict.lastIndexOf(true)).toBe(strict.length - 6);
    const limits = searches.mock.calls.slice(-5).map((c) => c[3].maxWork);
    expect(limits).toEqual([...new Set(limits)].sort((a, b) => a - b));
    expect(failing(body).length).toBe(5);
  });

  test("the way round stays where the request's risk cost makes it the cheaper", async () => {
    // From one side of a bar to the other: 1.7 km round it, past what the look's region holds,
    // in water the check cannot verify, or 120 m over it.
    const chart = { obstacles: [], notForNavigation: true, shallows: row([0, -750], [0, 750], 50) };
    const trip = { from: at(-100, 0), to: at(100, 0), xteLimit: 0 };
    const risk = { riskWeight: 10, riskBudget: 0.1 };
    const { r, body } = await planned(chart, { harbourMetres: 0 }, { ...trip, ...risk });
    expect(r.status).toBe(200);
    expect(looks()).toBe(1);
    expect(failing(body)).toEqual([]);
  });

  test("what no water level opens is looked at too: a bridge of unknown clearance", async () => {
    const { shallows: bridges, obstacles } = bar(true);
    const { r, body } = await planned({ obstacles, bridges }, {}, { airHeight: 17 });
    expect(r.status).toBe(200);
    expect(looks()).toBe(1);
    expect(body.fallback).toBeUndefined();
  });

  test("a leg is asked at the water the boat meets on it, as in every search", async () => {
    // A bar near the start dries after 75 minutes, before the time the whole plan reckons with.
    const early = row([500, -6000], [500, 6000], 40).map((c) => ({ ...c, needs: 1 }));
    const tide = (t: number): number => (t < NOW + 75 * 60_000 ? 2 : 0);
    const { r, body } = await planned({ ...bar(false), tidal: early, tide });
    expect(r.status).toBe(200);
    expect(body.fallback).toBeDefined();
    expect(looks()).toBe(1);
  });

  describe("what it finds takes the route's place only when it is offered too", () => {
    test("one within the risk budget stands where its way found closer is past it", async () => {
      // Each leg counts on its own in a route's risk, 0.005 at least here: the 250 m to each side
      // of a bar are two more of them.
      const chart: Chart = {
        obstacles: [],
        shallows: row([1000, -7000], [1000, 7000], 40),
        risky: [{ x: 1000, y: 0, r: 50_000, risk: 0.005 }]
      };
      const trip = { to: at(2000, 0), narrows: false };
      const risks = async (riskBudget?: number) => {
        const { r, body } = await planned(chart, {}, { ...trip, riskBudget });
        expect(r.status).toBe(200);
        return body.check.legs.map((l) => l.risk);
      };
      expect(await risks()).toEqual([0.005, 0.005, 0.9, 0.005, 0.005]);
      expect(await risks(0.9015)).toEqual([0.005, 0.9, 0.005]);
    });

    test("one past the risk budget gives way to a way found closer within it", async () => {
      const { r, body } = await planned(bar(true), {}, { riskBudget: 0.1 });
      expect(r.status).toBe(200);
      expect(body.fallback).toBeUndefined();
    });

    test.each([0, 1])(
      "the answer stands, as proved, when the provider fails %i sessions later",
      async (later) => {
        const api = syntheticApi(bar(true));
        const { session, routeCheck } = api;
        let left = Infinity;
        let work = 0;
        const failing: PlanningApiV1 = {
          ...api,
          routeCheck: (...a) => {
            left = Math.min(left, later);
            return routeCheck(...a);
          },
          session: (params, signal, job) =>
            left-- > 0
              ? session(params, signal, async (s) => {
                  const done = await job(s);
                  work += s.work();
                  return done;
                })
              : Promise.resolve({ ok: false, status: 503, error: "underkeel went away" })
        };
        const r = await plan(failing, { ...TRIP, fallback: true }, NEVER, NOW, LIMITS);
        expect(r.status).toBe(200);
        expect((r.body as Body).fallback).toBeDefined();
        // The work of what was dropped with it included.
        expect((r.body as Body).work).toBe(work);
      }
    );
  });

  test("each of the alternatives is looked at closer: the shortest finds the channel", async () => {
    const { r, body } = await planned(bar(true), {}, { alternatives: true });
    expect(r.status).toBe(200);
    expect(looks()).toBeGreaterThan(1);
    // With a risk weight a route keeps the request's corridor, which the channel has no room for.
    expect(body.alternatives?.map((a) => a.status)).toEqual(["ok", "fail", "fail"]);
    expect(body.fallback).toBeUndefined();
  });

  test("a trip that may wait is offered it with no route to time: no tide opens the bridge", async () => {
    // A bridge of unknown clearance right across, then the bar with its channel.
    const chart = { ...bar(true), bridges: row([1000, -7000], [1000, 7000], 60) };
    const wait = { airHeight: 17, latestDeparture: NOW + 2 * 3_600_000 };
    const { r, body } = await planned(chart, {}, wait);
    expect(r.status).toBe(200);
    expect(body.gate?.reason).toMatch(/no route to time/);
    expect(body.fallback).toBeDefined();
    expect(failing(body)).toEqual([]);
  });

  test("a trip that may wait gets it leaving now, when no departure passes", async () => {
    const wait = { latestDeparture: NOW + 2 * 3_600_000 };
    const through = (await planned(bar(true), {}, wait)).body;
    expect(through.gate).toMatchObject({ waitMinutes: 0 });
    expect(through.check.legs.every((l) => l.status === "ok")).toBe(true);
    const over = (await planned(bar(false), {}, wait)).body;
    expect(over.gate?.reason).toMatch(/no departure up to/);
    expect(over.fallback).toBeDefined();
    expect(failing(over).reduce((m, l) => m + l.length, 0)).toBeLessThan(250);
  });

  /** `way` over `chart`, a fallback's route found on squares of `unit`, looked at closer. */
  async function looked(
    chart: Chart,
    way: [number, number][],
    c: { work?: number; side?: number }
  ) {
    const params = { departure: NOW, until: NOW + 3_600_000, speed: 3, xteLimit: 0 };
    const r = await syntheticApi(chart).session(params, NEVER, async (s) => {
      const coordinates = way.map(([x, y]) => at(x, y));
      const direct = s.segment(at(0, 0), at(5000, 0));
      const o = { ok: true as const, coordinates, direct, squares: 0, work: 0, fallback: "none" };
      const maxWork = s.work() + (c.work ?? 0);
      const opts = { ...DEFAULT_PLAN, maxSideUnits: c.side ?? 256, maxWork };
      return closer(s, o, { opts, rule: OK_ONLY });
    });
    if (!r.ok || !r.value.ok) {
      throw new Error("no route");
    }
    const { coordinates, fallback, states } = r.value;
    return { way: coordinates.map((p) => xy(p).map(Math.round)), fallback, states };
  }
  const OVER: [number, number][] = [
    [0, -100],
    [2400, -100],
    [2600, -100],
    [5000, -100]
  ];

  test("with no work left for a look, the route stands, what blocks it cut out", async () => {
    const r = await looked(bar(true), OVER, {});
    expect(r.fallback).toBe("none");
    expect(r.states).toEqual(["free", "beside", "blocked", "beside", "free"]);
    // 250 m to each side of the bar.
    expect(r.way.map(([x]) => x)).toEqual([0, 2150, 2400, 2600, 2850, 5000]);
  });

  test("a way that passes is no fallback's any more", async () => {
    const r = await looked(bar(true), OVER, { work: 5_000_000 });
    expect(r.fallback).toBeUndefined();
    expect(r.states).toBeUndefined();
  });

  test("two bars closer to each other than that are one stretch", async () => {
    const thin = (x: number) => row([x, -600], [x, 600], 40);
    const over = [0, 2440, 2560, 2640, 2760, 5000].map((x): [number, number] => [x, 0]);
    const r = await looked({ obstacles: [], shallows: [...thin(2500), ...thin(2700)] }, over, {});
    expect(r.way.map(([x]) => x)).toEqual([0, 2190, 2440, 2560, 2640, 2760, 3010, 5000]);
    expect(r.states).toEqual(["free", "beside", "blocked", "beside", "blocked", "beside", "free"]);
  });

  test("a way found closer is taken only where it is cheaper", async () => {
    const found = (y: number) => {
      const coordinates = [at(2150, -100), at(2300, y), at(2700, y), at(2850, -100)];
      const direct = { status: "fail" as const, risk: 0.9, flags: [] };
      searches.mockResolvedValueOnce({ ok: true, coordinates, direct, squares: 1, work: 1 });
      return looked(bar(true), OVER, { work: 1_000_000 });
    };
    // Through the channel, and 400 m over the broad part of the bar.
    expect((await found(150)).way).toContainEqual([2300, 150]);
    expect((await found(60)).way).not.toContainEqual([2300, 60]);
  });

  describe("of a route in its parts", () => {
    const st = (api: PlanningApiV1) => ({
      api,
      params: { departure: NOW, until: NOW + 3_600_000, speed: 3, xteLimit: 30 },
      signal: NEVER,
      opts: { ...DEFAULT_PLAN, maxSideUnits: 256, maxWork: 5_000_000 },
      rule: OK_ONLY,
      fallback: true
    });
    const harbour = (end: "start" | "end", x0: number, x1: number): Part => ({
      kind: "harbour",
      end,
      coordinates: [at(x0, -100), at(x1, -100)],
      xteLimit: 0
    });
    const way: Part = { kind: "route", coordinates: OVER.map(([x, y]) => at(x, y)), xteLimit: 30 };
    const direct = { status: "fail" as const, risk: 0.9, flags: [] };
    const found = (parts: Part[]) => ({ ok: true as const, parts, direct, work: 7, squares: 3 });
    const [out, into] = [harbour("start", -300, 0), harbour("end", 5000, 5300)];

    test("the harbour parts stay as they are", async () => {
      const all = found([out, { ...way, fallback: "none" }, into]);
      const r = await lookedCloser(st(syntheticApi(bar(true))), all, 30);
      expect([r.parts[0], r.parts.at(-1)]).toEqual([out, into]);
      expect(r.parts.some((p) => p.fallback !== undefined)).toBe(false);
      // Each part starts where the one before it ends.
      const starts = r.parts.slice(1).map((p) => p.coordinates[0]);
      expect(starts).toEqual(r.parts.slice(0, -1).map((p) => p.coordinates.at(-1)));
      expect(r.work).toBeGreaterThan(7);
      expect(r.squares).toBeGreaterThan(3);
    });

    test("one that only a harbour part crosses is not looked at", async () => {
      const all = found([{ ...out, fallback: "none" }, way, into]);
      expect(await lookedCloser(st(syntheticApi(bar(true))), all, 30)).toBe(all);
      expect(searches).not.toHaveBeenCalled();
    });

    test("with the provider failing, they are as they were", async () => {
      const gone = { ok: false as const, status: 503, error: "underkeel went away" };
      const api = { ...syntheticApi(bar(true)), session: () => Promise.resolve(gone) };
      const all = found([{ ...way, fallback: "none" }]);
      expect(await lookedCloser(st(api), all, 30)).toBe(all);
    });
  });
});
