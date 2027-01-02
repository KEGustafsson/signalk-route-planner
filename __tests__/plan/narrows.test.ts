import fc from "fast-check";
import { parsePlanRequest } from "../../src/api/plan-request";
import type { LonLat } from "../../src/foundation/geo";
import { haversine } from "../../src/foundation/geo";
import type { PlanningApiV1, Reply } from "../../src/oracle/contract";
import { narrowParts } from "../../src/plan/narrows";
import type { PlanInput } from "../../src/plan/plan";
import { plan } from "../../src/plan/plan";
import { DEFAULT_PLAN } from "../../src/plan/options";
import * as search from "../../src/plan/search";
import { WORK_LIMIT } from "../../src/plan/search";
import type { Chart, Circle } from "../helpers/synthetic-oracle";
import { at, legStatus, syntheticApi, xy } from "../helpers/synthetic-oracle";

/**
 * Narrows (plan §4.1 step 14): the main search runs at the harbour corridor, and water only
 * that corridor passes costs `narrowWeight` more per metre, unless it lies on a charted line. A
 * sound narrower than the request's corridor is crossed where the way round costs more; its
 * legs are in `narrows` parts proved at the harbour corridor, the rest at the request's.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");
const FROM = at(0, 0);
const TO = at(6000, 0);

/** Two islands of radius `r` across x = 3000, a sound 60 m wide between them on y = 0. */
function sound(r: number): Chart {
  return {
    obstacles: [
      { x: 3000, y: r + 30, r },
      { x: 3000, y: -(r + 30), r }
    ]
  };
}

/** Land across `x` past the region's edges, its one gap `half` metres each side of y = 0. */
const wall = (x: number, half: number): Circle[] =>
  [1, -1].flatMap((side) =>
    Array.from({ length: 30 }, (_, i) => ({ x, y: side * (half + 110 + i * 200), r: 110 }))
  );

/** A shoal all across that gap at x = 3500, thinnest on y = 0: crossed clear of the land. */
const bar: Circle[] = Array.from({ length: 13 }, (_, i) => ({
  x: 3500,
  y: (i - 6) * 55,
  r: i === 6 ? 35 : 60
}));

/**
 * Each leg's status beside what the chart gives it at the harbour corridor, the buffer 10 m: a
 * leg that fails where that passes it was held to a corridor it need not be.
 */
const atHarbourCorridor = (chart: Chart, body: Body): string[] =>
  body.check.legs.map((l, i) => {
    const [a, b] = body.route.coordinates.slice(i, i + 2) as [LonLat, LonLat];
    return `${l.status}/${legStatus(chart, a, b, 10)}`;
  });

interface Body {
  reason?: string;
  length: number;
  route: { coordinates: LonLat[] };
  check: {
    legs: {
      status: string;
      part: string;
      length: number;
      xteLimit?: number;
      flags: string[];
      beside?: { status: string; flags: string[] };
    }[];
    parts: { part: string; xteLimit?: number; legs: [number, number] }[];
  };
}

async function planned(chart: Chart, over: Partial<PlanInput> = {}, opts = DEFAULT_PLAN) {
  const api = syntheticApi(chart);
  const r = await plan(
    api,
    { from: FROM, to: TO, departure: NOW, speed: 3, xteLimit: 30, ...over },
    NEVER,
    NOW,
    opts
  );
  return { r, body: r.body as Body, api };
}

/** Whether every leg passes the chart's own check at its part's corridor, the buffer 10 m. */
function eachAtItsCorridor(chart: Chart, body: Body, xte = 30): boolean {
  const c = body.route.coordinates;
  return body.check.legs.every(
    (l, i) =>
      legStatus(chart, c[i] as LonLat, c[i + 1] as LonLat, (l.xteLimit ?? xte) + 10) === "ok"
  );
}

/** Whether the route crosses x = 3000 within `d` metres of y = 0: through the sound. */
function throughSound(route: LonLat[], d = 30): boolean {
  return route.slice(1).some((b, i) => {
    const [ax, ay] = xy(route[i] as LonLat);
    const [bx, by] = xy(b);
    if ((ax - 3000) * (bx - 3000) > 0) {
      return false;
    }
    const t = ax === bx ? 0 : (3000 - ax) / (bx - ax);
    return Math.abs(ay + t * (by - ay)) < d;
  });
}

describe("narrows", () => {
  test("a sound narrower than the corridor is planned through at the harbour corridor", async () => {
    const chart = sound(1500);
    const { r, body, api } = await planned(chart);
    expect(r.status).toBe(200);
    expect(throughSound(body.route.coordinates)).toBe(true);
    expect(body.length).toBeLessThan(6300);
    // The sound's legs in a narrows part at xte 0, open water at the request's 30 m.
    const parts = body.check.parts.map((p) => [p.part, p.xteLimit]);
    expect(parts).toContainEqual(["narrows", 0]);
    expect(parts.every(([p, x]) => (p === "narrows" ? x === 0 : x === 30))).toBe(true);
    expect(eachAtItsCorridor(chart, body)).toBe(true);
    expect(body.check.legs.every((l) => l.status === "ok")).toBe(true);
    // The search at the harbour corridor, its legs checked at the request's corridor, then the
    // way round the sound looked for there, which is not within the sound's entry.
    expect(api.sessions.map((s) => s.xteLimit)).toEqual([0, 30, 30]);
    // The request's corridor does not pass the sound.
    expect(legStatus(chart, at(2900, 0), at(3100, 0), 40)).toBe("fail");
  });

  describe("what keeps a narrow leg out of the request's corridor", () => {
    test("is told by the route check there, and changes nothing else", async () => {
      // Round an islet in open water, then through the sound.
      const islet = { x: 800, y: 0, r: 150 };
      const { r, body } = await planned({ obstacles: [islet, ...sound(1500).obstacles] });
      expect(r.status).toBe(200);
      const told = body.check.legs.map((l) => [
        l.part,
        l.status,
        l.beside?.status,
        l.beside?.flags
      ]);
      expect(told).toContainEqual(["narrows", "ok", "fail", ["LAND"]]);
      expect(told).toContainEqual(["route", "ok", undefined, undefined]);
      expect(
        told.every(([part, , beside]) => (part === "narrows") === (beside !== undefined))
      ).toBe(true);
    });

    const trip = { from: FROM, to: TO, departure: NOW, speed: 3, xteLimit: 30 };
    /** The sound, its one leg checked at the harbour corridor and then answered so at the request's. */
    const answering = (answer: () => Promise<Reply>): PlanningApiV1 => {
      const api = syntheticApi(sound(1500));
      const { routeCheck } = api;
      return {
        ...api,
        routeCheck: (b, signal) =>
          (b as { xteLimit: number }).xteLimit === 30 ? answer() : routeCheck(b, signal)
      };
    };

    test.each([
      ["is refused", () => Promise.resolve({ status: 503, body: { errors: ["busy"] } })],
      ["fails", () => Promise.reject(new Error("underkeel went away"))]
    ])("is left untold when that check %s: the route is the same", async (_how, answer) => {
      const through = (await planned(sound(1500))).body;
      const r = await plan(answering(answer), trip, NEVER, NOW, DEFAULT_PLAN);
      expect(r.status).toBe(200);
      const body = r.body as Body;
      expect(body.route).toEqual(through.route);
      expect(body.check.legs).toEqual(through.check.legs.map(({ beside: _, ...l }) => l));
    });

    test("is no reason to offer a route once the plan is aborted there", async () => {
      const stop = new AbortController();
      const api = answering(() => {
        stop.abort(new Error("the client has gone"));
        return Promise.reject(new Error("aborted"));
      });
      const r = await plan(api, trip, stop.signal, NOW, DEFAULT_PLAN);
      expect(r).toMatchObject({ status: 503, body: { errors: ["the client has gone"] } });
    });
  });

  test("with narrows off the route keeps to the request's corridor, the long way round", async () => {
    const chart = sound(1500);
    const { r, body } = await planned(chart, { narrows: false });
    expect(r.status).toBe(200);
    expect(throughSound(body.route.coordinates)).toBe(false);
    expect(body.length).toBeGreaterThan(8000);
    expect(body.check.parts.map((p) => p.part)).toEqual(["route"]);
    expect(eachAtItsCorridor(chart, body)).toBe(true);
  });

  test("narrow water's cost decides between the sound and the way round", async () => {
    // Small islands: round them is about 3 % longer than through the sound.
    const chart = sound(300);
    const dear = await planned(chart, {}, { ...DEFAULT_PLAN, narrowWeight: 10 });
    expect(dear.r.status).toBe(200);
    expect(throughSound(dear.body.route.coordinates)).toBe(false);
    expect(dear.body.check.parts.every((p) => p.part === "route" && p.xteLimit === 30)).toBe(true);
    const cheap = await planned(chart, {}, { ...DEFAULT_PLAN, narrowWeight: 0.01 });
    expect(cheap.r.status).toBe(200);
    expect(throughSound(cheap.body.route.coordinates)).toBe(true);
    expect(cheap.body.length).toBeLessThan(dear.body.length);
    expect(eachAtItsCorridor(chart, cheap.body)).toBe(true);
  });

  test("narrow water on a charted line costs nothing more: the fairway through the sound", async () => {
    const line = {
      class: "NAVLINE",
      points: [
        [0, 0],
        [6000, 0]
      ] as [number, number][]
    };
    const chart: Chart = { ...sound(300), lines: [line] };
    const opts = { ...DEFAULT_PLAN, narrowWeight: 10 };
    const { r, body } = await planned(chart, {}, opts);
    expect(r.status).toBe(200);
    expect(throughSound(body.route.coordinates)).toBe(true);
    expect(body.check.parts.map((p) => [p.part, p.xteLimit])).toContainEqual(["narrows", 0]);
    expect(eachAtItsCorridor(chart, body)).toBe(true);
    // A line laid out for less than the draft is no fairway for this boat.
    const shallow: Chart = { ...sound(300), lines: [{ ...line, designDraft: 1 }] };
    const deep = await planned(shallow, { draft: 1.8 }, opts);
    expect(throughSound(deep.body.route.coordinates)).toBe(false);
  });

  test("open water: the direct line, as without narrows", async () => {
    const { r, body, api } = await planned({ obstacles: [{ x: 3000, y: 2000, r: 400 }] });
    expect(r.status).toBe(200);
    expect(body.route.coordinates).toEqual([FROM, TO]);
    expect(body.check.parts.map((p) => [p.part, p.xteLimit])).toEqual([["route", 30]]);
    // The request's corridor passes the narrow search's one leg: no wide search.
    expect(api.sessions.map((s) => s.xteLimit)).toEqual([0, 30]);
  });

  test("the shortest route takes a sound that saves more than entering it costs", async () => {
    // Two islands 1500 m round with a 60 m sound between them: the way round is over 1 km longer.
    const chart = sound(1500);
    const shortest = await planned(chart);
    expect(shortest.r.status).toBe(200);
    expect(throughSound(shortest.body.route.coordinates)).toBe(true);
    expect(shortest.body.check.parts.some((p) => p.part === "narrows")).toBe(true);
    expect(eachAtItsCorridor(chart, shortest.body)).toBe(true);
  });

  test("a passage taken on its length gives way to the way round when it does not save its entry", async () => {
    // The sound between islands 300 m round, a line through it: the way along the line is the
    // shortest and is taken as the search's route, but the way round keeping the request's
    // corridor is longer by less than an entry of 2 km, so it replaces the passage.
    const chart: Chart = {
      ...sound(300),
      lines: [
        {
          class: "NAVLINE",
          points: [
            [0, 0],
            [6000, 0]
          ]
        }
      ]
    };
    const dear = await planned(chart, {}, { ...DEFAULT_PLAN, narrowEntry: 2000 });
    expect(dear.r.status).toBe(200);
    const c = dear.body.route.coordinates;
    expect(c[0]).toEqual(FROM);
    expect(c[c.length - 1]).toEqual(TO);
    expect(throughSound(c)).toBe(false);
    expect(dear.body.check.parts.every((p) => p.part === "route" && p.xteLimit === 30)).toBe(true);
    expect(eachAtItsCorridor(chart, dear.body)).toBe(true);
    expect(dear.body.check.legs.every((l) => l.status === "ok")).toBe(true);
    // With an entry the way round does not cost, the passage stays.
    const cheap = await planned(chart, {}, { ...DEFAULT_PLAN, narrowEntry: 50 });
    expect(throughSound(cheap.body.route.coordinates)).toBe(true);
    expect(cheap.body.length).toBeLessThan(dear.body.length);
  });

  test("round an island every leg keeps the request's corridor, pulled straight at it", async () => {
    const chart = { obstacles: [{ x: 3000, y: 0, r: 400 }] };
    const { r, body, api } = await planned(chart);
    expect(r.status).toBe(200);
    expect(body.check.parts.map((p) => [p.part, p.xteLimit])).toEqual([["route", 30]]);
    // The search, its legs checked, then its route part pulled straight at the request's corridor.
    expect(api.sessions.map((s) => s.xteLimit)).toEqual([0, 30, 30]);
    expect(eachAtItsCorridor(chart, body)).toBe(true);
    // The same at the request's corridor alone, within a few metres.
    const wide = await planned(chart, { narrows: false });
    expect(Math.abs(body.length - wide.body.length)).toBeLessThan(0.02 * wide.body.length);
  });

  test("a risk weight, or a corridor no wider than the harbour's, plans without narrows", async () => {
    const chart = sound(1500);
    const weighted = await planned(chart, { riskWeight: 2 });
    expect(weighted.r.status).toBe(200);
    expect(throughSound(weighted.body.route.coordinates)).toBe(false);
    expect(weighted.api.sessions.every((s) => s.xteLimit === 30)).toBe(true);
    const narrow = await planned(chart, { xteLimit: 0 });
    expect(narrow.r.status).toBe(200);
    expect(narrow.body.check.parts.map((p) => [p.part, p.xteLimit])).toEqual([["route", 0]]);
    expect(narrow.api.sessions.every((s) => s.xteLimit === 0)).toBe(true);
  });

  test("with no way at the harbour corridor, no search runs at the request's: it has none either", async () => {
    const closed: Chart = {
      obstacles: [
        { x: 3000, y: 0, r: 2500 },
        { x: 3000, y: 9000, r: 6600 },
        { x: 3000, y: -9000, r: 6600 }
      ]
    };
    const roomy = { ...DEFAULT_PLAN, maxWork: 20_000_000 };
    const { r, body, api } = await planned(closed, {}, roomy);
    expect(r.status).toBe(422);
    expect(body.reason).toMatch(/no route the check passes connects the points/);
    // The narrow search, then the direct line at the request's corridor for the reply.
    expect(api.sessions.map((s) => s.xteLimit)).toEqual([0, 30]);
    // Asked with a fallback, the narrow search crosses what the fallback may, never land.
    const fallback = await planned(closed, { fallback: true }, roomy);
    expect(fallback.r.status).toBe(422);
    expect(fallback.api.sessions.map((s) => s.xteLimit)).toEqual([0, 30]);
  });

  describe("in a lowest-risk route, over a bar across x = 3500", () => {
    const lowestRisk = async (chart: Chart): Promise<Body> => {
      const over = { to: at(5000, 0), fallback: true };
      const { r, body } = await planned(chart, over, { ...DEFAULT_PLAN, maxWork: 20_000_000 });
      expect(r.status).toBe(200);
      return body;
    };

    test("only what fails at the harbour corridor too is marked failing", async () => {
      // Shoals leave 60 m of water at x = 1500, where the request's corridor is 80 m wide.
      const shoals = [1, -1].map((side) => ({ x: 1500, y: side * 180, r: 150 }));
      const obstacles = [...wall(1500, 300), ...wall(3500, 300)];
      const chart = { obstacles, shallows: [...shoals, ...bar] };
      const body = await lowestRisk(chart);
      expect(body.check.legs[0]).toMatchObject({ status: "ok", part: "narrows", xteLimit: 0 });
      // The bar is crossed in one straight leg.
      expect(atHarbourCorridor(chart, body).filter((s) => s === "fail/fail")).toHaveLength(1);
      expect(atHarbourCorridor(chart, body)).not.toContain("fail/ok");
    });

    test("what the check cannot verify beside a leg stays marked, at the request's corridor", async () => {
      // 70 m of water each side of it: a leg there keeps off it and off the land by 10 m, not 40.
      const beside = { x: 1500, y: 0, r: 130, flag: "DEPTH_UNKNOWN" };
      const obstacles = [...wall(1500, 200), ...wall(3500, 300)];
      const { check } = await lowestRisk({ obstacles, shallows: bar, unverified: [beside] });
      const by = check.legs.filter((l) => l.flags.includes(beside.flag));
      expect(by.length).toBeGreaterThan(0);
      expect(by.every((l) => l.status === "unverified" && l.part === "route")).toBe(true);
    });
  });

  test("a narrow search that reaches the work limit refuses the plan, never offers a route", async () => {
    const chart = sound(1500);
    const full = await planned(chart);
    const used = (full.body as unknown as { work: number }).work;
    for (const share of [0.3, 0.6, 0.9]) {
      const tight = await planned(
        chart,
        {},
        { ...DEFAULT_PLAN, maxWork: Math.floor(used * share) }
      );
      const reason = (tight.body as { reason?: string }).reason ?? "";
      expect(tight.r.status === 200 || reason.includes(WORK_LIMIT)).toBe(true);
      if (tight.r.status === 200) {
        expect(eachAtItsCorridor(chart, tight.body)).toBe(true);
      }
    }
  });

  test("a search that reaches the work limit refuses the plan, the way along the lines in hand", async () => {
    const line = {
      class: "NAVLINE",
      points: [
        [0, 0],
        [6000, 0]
      ] as [number, number][]
    };
    const chart: Chart = { ...sound(300), lines: [line] };
    const opts = { ...DEFAULT_PLAN, narrowWeight: 10 };
    // The way along the line stands where the search finds no way.
    const noWay = jest.spyOn(search, "searchRoute").mockImplementation((s, a, b) =>
      Promise.resolve({
        ok: false,
        reason: search.NO_WAY,
        direct: search.checkLeg(s, a, b),
        squares: 0,
        unverified: 0,
        work: s.work()
      })
    );
    try {
      expect((await planned(chart, {}, opts)).r.status).toBe(200);
      noWay.mockImplementation((s, a, b) =>
        Promise.resolve({
          ok: false,
          reason: WORK_LIMIT,
          direct: search.checkLeg(s, a, b),
          squares: 0,
          unverified: 0,
          work: s.work()
        })
      );
      const { r, body } = await planned(chart, {}, opts);
      expect(r.status).toBe(422);
      expect(body.reason).toContain(WORK_LIMIT);
    } finally {
      noWay.mockRestore();
    }
  });

  test("with lines preferred, a way found by length alone must be shorter than the lines' way", async () => {
    // CodeRabbit on PR #48 (2026-12-08): the lines' way earns the search its slack, the price
    // of keeping to lines; the pass by length alone has no such price, so its bound is the lines'
    // way's own length, never the slack over it.
    const line = {
      class: "NAVLINE",
      points: [
        [0, 0],
        [3000, 0],
        [6000, 0]
      ] as [number, number][]
    };
    const chart: Chart = { ...sound(300), lines: [line] };
    const real = search.searchRoute;
    const asked: { lengthBound?: number; plainBound?: number }[] = [];
    const spy = jest.spyOn(search, "searchRoute").mockImplementation((s, a, b, opts, ...rest) => {
      asked.push({
        ...(opts.lengthBound !== undefined && { lengthBound: opts.lengthBound }),
        ...(opts.plainBound !== undefined && { plainBound: opts.plainBound })
      });
      return real(s, a, b, opts, ...rest);
    });
    try {
      const { r } = await planned(chart, { preferLines: true });
      expect(r.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const bounded = asked.filter((o) => o.lengthBound !== undefined);
    expect(bounded.length).toBeGreaterThan(0);
    // The lines' way runs 6000 m: the slack bound is 6000 / 0.9, the plain one 6000.
    expect(bounded[0]?.lengthBound).toBeCloseTo(6000 / 0.9, 0);
    expect(bounded[0]?.plainBound).toBeCloseTo(6000, 0);
    expect(bounded.every((o) => (o.plainBound ?? Infinity) <= (o.lengthBound as number))).toBe(
      true
    );
  });

  test("a sound the tide opens is timed by the gate, its legs still at the harbour corridor", async () => {
    const HOUR = 3_600_000;
    // The sound the only way through, its bar needing 1 m of water: below it for six hours.
    const chart: Chart = {
      obstacles: [
        ...sound(1500).obstacles,
        { x: 3000, y: 9000, r: 6600 },
        { x: 3000, y: -9000, r: 6600 }
      ],
      tidal: [{ x: 3000, y: 0, r: 40, needs: 1 }],
      tide: (t) => 1 - 1.2 * Math.sin((2 * Math.PI * (t - NOW)) / (12 * HOUR))
    };
    const opts = { ...DEFAULT_PLAN, maxWork: 6_000_000 };
    const { r, body } = await planned(chart, { latestDeparture: NOW + 12 * HOUR }, opts);
    expect(r.status).toBe(200);
    expect(throughSound(body.route.coordinates)).toBe(true);
    expect(body.check.parts.map((p) => [p.part, p.xteLimit])).toContainEqual(["narrows", 0]);
    const gate = (body as unknown as { gate?: { departure?: string } }).gate;
    expect(Date.parse(gate?.departure ?? "")).toBeGreaterThan(NOW + 5 * HOUR);
  });

  test("legs group into parts by the corridor that passes them", () => {
    const p = (x: number): LonLat => [x, 0];
    const route = [p(0), p(1), p(2), p(3), p(4), p(5)];
    const taken = (...wide: boolean[]) => wide.map((w) => ({ wide: w }));
    expect(narrowParts(route, taken(true, false, false, true, true), 30, 0)).toEqual([
      { kind: "route", coordinates: [p(0), p(1)], xteLimit: 30 },
      { kind: "narrows", coordinates: [p(1), p(2), p(3)], xteLimit: 0 },
      { kind: "route", coordinates: [p(3), p(4), p(5)], xteLimit: 30 }
    ]);
    // The request's default corridor stays unnamed, as for a route part without narrows.
    expect(narrowParts(route.slice(0, 2), taken(false), undefined, 0)).toEqual([
      { kind: "narrows", coordinates: [p(0), p(1)], xteLimit: 0 }
    ]);
    // Of a fallback route only what it alone takes carries its reason.
    const fell = [{ wide: true }, { wide: true, crossing: true }, { wide: false }];
    expect(narrowParts(route.slice(0, 4), fell, 30, 0, "none passed")).toEqual([
      { kind: "route", coordinates: [p(0), p(1)], xteLimit: 30 },
      { kind: "route", coordinates: [p(1), p(2)], xteLimit: 30, fallback: "none passed" },
      { kind: "narrows", coordinates: [p(2), p(3)], xteLimit: 0 }
    ]);
  });

  test("narrows is true or false in a request", () => {
    const base = { from: [22, 60], to: [22.1, 60.1] };
    expect(parsePlanRequest({ ...base, narrows: "yes" }, NOW).ok).toBe(false);
    expect(parsePlanRequest({ ...base, narrows: false }, NOW)).toMatchObject({
      ok: true,
      value: { narrows: false }
    });
  });
});

const circle = fc.record({
  x: fc.integer({ min: 500, max: 5500 }),
  y: fc.integer({ min: -2500, max: 2500 }),
  r: fc.integer({ min: 50, max: 700 })
});

/** Circles that leave start and goal in open water; gaps between them make narrows. */
const charts = fc.array(circle, { minLength: 2, maxLength: 10 }).map((cs) => ({
  obstacles: cs.filter(
    (k: Circle) => Math.hypot(k.x, k.y) > k.r + 600 && Math.hypot(k.x - 6000, k.y) > k.r + 600
  )
}));

const lengthOf = (c: LonLat[]): number =>
  c.slice(1).reduce((s, p, i) => s + haversine(c[i] as LonLat, p), 0);

describe("narrows properties", () => {
  test("no leg of a lowest-risk route fails that passes at the harbour corridor", async () => {
    const opts = { ...DEFAULT_PLAN, maxWork: 20_000_000 };
    const over = { to: at(5000, 0), fallback: true };
    let offered = 0;
    await fc.assert(
      fc.asyncProperty(charts, async ({ obstacles }) => {
        // The islands as shoals before the bar, clear of it.
        const shoals = obstacles.filter((c) => c.x + c.r < 3200);
        const chart = { obstacles: wall(3500, 300), shallows: [...shoals, ...bar] };
        const { r, body } = await planned(chart, over, opts);
        offered += r.status === 200 ? 1 : 0;
        return r.status !== 200 || !atHarbourCorridor(chart, body).includes("fail/ok");
      }),
      { numRuns: 15 }
    );
    expect(offered).toBeGreaterThan(7);
  }, 60_000);

  test("every leg of an offered route passes the chart's check at its own part's corridor", async () => {
    await fc.assert(
      fc.asyncProperty(charts, async (chart) => {
        const { r, body } = await planned(chart);
        return r.status !== 200 || eachAtItsCorridor(chart, body);
      }),
      { numRuns: 25 }
    );
  });

  test("a deeper draft's route passes the shallower chart, which is refused only for work", async () => {
    await fc.assert(
      fc.asyncProperty(charts, fc.integer({ min: 0, max: 150 }), async (chart, grow) => {
        const deep: Chart = { obstacles: chart.obstacles.map((c) => ({ ...c, r: c.r + grow })) };
        const d = await planned(deep);
        if (d.r.status !== 200) {
          return true;
        }
        const shallow = await planned(chart);
        const reason = (shallow.body as { reason?: string }).reason ?? "";
        return (
          eachAtItsCorridor(chart, d.body) &&
          (shallow.r.status === 200 || reason.includes(WORK_LIMIT)) &&
          lengthOf(d.body.route.coordinates) > 0
        );
      }),
      { numRuns: 25 }
    );
    // 25 charts, each planned twice: past Jest's default 5 s when the suite runs in parallel.
  }, 60_000);
});
