import type { LonLat } from "../../src/foundation/geo";
import { closer } from "../../src/plan/closer";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import * as search from "../../src/plan/search";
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
  route: { coordinates: LonLat[] };
  check: { legs: { status: string; part: string; length: number }[] };
}

/** The trip over `chart` on squares of 40 m, or of the finest, 10 m. */
async function planned(chart: Chart, maxSideUnits = 256) {
  const opts = { ...DEFAULT_PLAN, maxSideUnits, maxWork: 20_000_000 };
  const r = await plan(
    syntheticApi(chart),
    { from: at(0, 0), to: at(5000, 0), departure: NOW, speed: 3, xteLimit: 30, fallback: true },
    NEVER,
    NOW,
    opts
  );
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
    const { r, body } = await planned(bar(true), DEFAULT_PLAN.maxSideUnits);
    expect(r.status).toBe(200);
    expect(looks()).toBe(0);
    expect(body.fallback).toBeUndefined();
    await planned(bar(false), DEFAULT_PLAN.maxSideUnits);
    expect(looks()).toBe(1);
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
});
