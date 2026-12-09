import type {
  Bbox,
  PlanningApiV1,
  Prepared,
  PrepareResult,
  Survey
} from "../../src/oracle/contract";
import { canPrepare, PLANNING_API } from "../../src/oracle/contract";
import fc from "fast-check";
import { haversine } from "../../src/foundation/geo";
import {
  BUILDING,
  BUSY,
  COARSE_DRAFT,
  leavingAtLeast,
  MAX_BUILDS,
  onPrepared,
  PREPARE_MARGIN,
  Preparer,
  searchRegion,
  snugRegion,
  tripLimits,
  tripDraft,
  tripKey,
  tripRegion
} from "../../src/plan/prepare";
import { beatable, boxReleased, apiFor, narrowsWeight, pricedByLength } from "../../src/plugin-api";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { boxOf, surveyRegion } from "../../src/plan/corridor";
import type { Chart, Synthetic } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/** Charts for a trip past the chart box (plan §4.2, R2): signalk-underkeel's prepare. */

const NOW = Date.parse("2026-11-19T07:00:00Z");
const g = globalThis as unknown as Record<symbol, unknown>;

/** A provider with `prepare` resolving through `settle`; its index is `inner`'s. */
function preparing(
  inner: Synthetic,
  coverage = [21, 59, 23, 61] as [number, number, number, number]
) {
  const calls: { region: number[]; signal: AbortSignal }[] = [];
  let settle: (r: PrepareResult) => void = () => undefined;
  const prepared: Prepared = {
    coverage,
    session: (p, s, job) => inner.session(p, s, job),
    routeCheck: (b, s) => inner.routeCheck(b, s),
    release: () => undefined
  };
  const api: PlanningApiV1 = {
    ...inner,
    features: ["prepare"],
    prepare: (region, signal) => {
      calls.push({ region, signal });
      return new Promise((resolve) => {
        settle = resolve;
      });
    }
  };
  return {
    api,
    calls,
    prepared,
    settle: (r?: PrepareResult) => settle(r ?? { ok: true, value: prepared })
  };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("tripRegion", () => {
  test("the box of both ends grown by the margin on every side", () => {
    const [w, s, e, n] = tripRegion([22, 60], [22.5, 60.2]);
    const dLat = PREPARE_MARGIN / 111195;
    expect(s).toBeCloseTo(60 - dLat, 5);
    expect(n).toBeCloseTo(60.2 + dLat, 5);
    // Wider in longitude, by the cosine of the poleward edge.
    expect(22 - w).toBeCloseTo(dLat / Math.cos((n * Math.PI) / 180), 5);
    expect(e - 22.5).toBeCloseTo(22 - w, 9);
    expect(tripRegion([0, 84.9], [1, 84.99])[3]).toBe(85);
  });

  test("property: every region of a trip lies within ±180° and ±85°, the meridian's edge too", () => {
    // Taveuni, Fiji: 3 km from the meridian, its region ran to 180.0129° and was refused.
    expect(tripRegion([179.98, -16.8], [179.9, -16.85])[2]).toBe(180);
    const end = fc.tuple(
      fc.double({ min: -180, max: 180, noNaN: true }),
      fc.double({ min: -85, max: 85, noNaN: true })
    );
    const bad: unknown[] = [];
    fc.assert(
      fc.property(end, end, ([x0, y0], [x1, y1]) => {
        const from: [number, number] = [x0, y0];
        const to: [number, number] = [x1, y1];
        if (Math.abs(x0 - x1) > 180) {
          return;
        }
        for (const r of [tripRegion(from, to), snugRegion(from, to), searchRegion(from, to)]) {
          const [w, s, e, n] = r;
          if (!(w >= -180 && e <= 180 && s >= -85 && n <= 85 && w < e && s < n)) {
            bad.push([from, to, r]);
          }
        }
      }),
      { numRuns: 500 }
    );
    expect(bad).toEqual([]);
  });
});

const holds = (o: number[], i: number[]) =>
  (o[0] as number) <= (i[0] as number) &&
  (o[1] as number) <= (i[1] as number) &&
  (o[2] as number) >= (i[2] as number) &&
  (o[3] as number) >= (i[3] as number);

describe("searchRegion", () => {
  test("holds the trip's least region, and for a long trip the search's wider square", () => {
    const short = [at(0, 0), at(1000, 0)] as const;
    expect(holds(tripRegion(...short), searchRegion(...short))).toBe(true);
    const long = [at(0, 0), at(20_000, 0)] as const;
    const whole = searchRegion(...long);
    expect(holds(whole, tripRegion(...long))).toBe(true);
    // The search reaches d/2 + max(d/2, minMargin) from the midpoint: 20 km north and south.
    expect(holds(whole, tripRegion(at(10_000, 19_000), at(10_000, -19_000), 0))).toBe(true);
  });
});

describe("snugRegion", () => {
  test("holds the trip's least region, lies in the whole one, its edges on the grid", () => {
    const long = [at(0, 0), at(20_000, 4000)] as const;
    const snug = snugRegion(...long);
    expect(holds(snug, tripRegion(...long))).toBe(true);
    // A quarter of the trip's length past its ends.
    expect(holds(snug, tripRegion(...long, haversine(...long) / 4))).toBe(true);
    const whole = searchRegion(...long);
    const area = (b: number[]) =>
      ((b[2] as number) - (b[0] as number)) * ((b[3] as number) - (b[1] as number));
    expect(area(snug)).toBeLessThan(area(whole) * 0.6);
    for (const [v, step] of [
      [snug[0], 0.05],
      [snug[1], 0.025],
      [snug[2], 0.05],
      [snug[3], 0.025]
    ] as const) {
      expect(Math.abs(v / step - Math.round(v / step))).toBeLessThan(1e-6);
    }
  });

  test("the same region for a trip whose ends moved a little; the whole one for a short trip", () => {
    expect(snugRegion(at(100, 100), at(20_100, 4050))).toEqual(
      snugRegion(at(0, 0), at(20_000, 4000))
    );
    const short = [at(0, 0), at(1000, 0)] as const;
    expect(snugRegion(...short)).toEqual(searchRegion(...short));
  });
});

describe("leavingAtLeast", () => {
  test("no way that leaves the region is shorter", () => {
    const from = at(0, 0);
    const to = at(20_000, 4000);
    const region = snugRegion(from, to);
    const least = leavingAtLeast(from, to, region);
    expect(least).toBeGreaterThan(haversine(from, to));
    const outside = fc
      .tuple(
        fc.double({ min: -60_000, max: 80_000, noNaN: true }),
        fc.double({ min: -60_000, max: 60_000, noNaN: true })
      )
      .map(([x, y]) => at(x, y))
      .filter((p) => p[0] < region[0] || p[0] > region[2] || p[1] < region[1] || p[1] > region[3]);
    fc.assert(
      fc.property(outside, (p) => haversine(from, p) + haversine(p, to) >= least),
      { numRuns: 500 }
    );
  });

  test("an end outside the region: nothing is known of a way inside it", () => {
    expect(leavingAtLeast(at(0, 0), at(5000, 0), tripRegion(at(20_000, 0), at(30_000, 0)))).toBe(
      Infinity
    );
  });
});

describe("Preparer", () => {
  test("asks for the trip's snug region, then the least when that is too large to build", async () => {
    const asked: number[][] = [];
    const inner = syntheticApi({ obstacles: [] });
    const api: PlanningApiV1 = {
      ...inner,
      features: ["prepare"],
      prepare: (region) => {
        asked.push(region);
        return Promise.resolve(
          asked.length === 1
            ? { ok: false, status: 413, error: "too large" }
            : { ok: false, status: 503, error: "no cells" }
        );
      }
    };
    const from = at(0, 0);
    const to = at(20_000, 0);
    const r = await new Preparer(1000).forTrip(api, from, to, new AbortController().signal);
    expect(asked).toEqual([snugRegion(from, to), tripRegion(from, to)]);
    expect(r).toEqual({ status: 503, body: { errors: ["no cells"] } });
  });

  test("asked for the whole search region, asks for that", async () => {
    const asked: number[][] = [];
    const api: PlanningApiV1 = {
      ...syntheticApi({ obstacles: [] }),
      features: ["prepare"],
      prepare: (region) => {
        asked.push(region);
        return Promise.resolve({ ok: false, status: 503, error: "no cells" });
      }
    };
    const stop = new AbortController().signal;
    await new Preparer(1000).forTrip(api, at(0, 0), at(20_000, 0), stop, undefined, "whole");
    expect(asked).toEqual([searchRegion(at(0, 0), at(20_000, 0))]);
  });

  test("an index the provider holds that covers the trip's ends is used; with none, one is built", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    const asked: { region: number[]; held: boolean }[] = [];
    let holding = true;
    const api: PlanningApiV1 = {
      ...p.api,
      features: ["prepare", "held"],
      prepare: (region, _signal, _corridor, how) => {
        asked.push({ region, held: how?.held === true });
        if (how?.held) {
          return Promise.resolve(
            holding
              ? { ok: true as const, value: p.prepared }
              : { ok: false as const, status: 404, error: "none held" }
          );
        }
        return Promise.resolve({ ok: true as const, value: p.prepared });
      }
    };
    const stop = new AbortController().signal;
    const from = at(0, 0);
    const to = at(20_000, 0);
    expect("version" in (await new Preparer(1000).forTrip(api, from, to, stop))).toBe(true);
    expect(asked).toEqual([{ region: tripRegion(from, to), held: true }]);
    holding = false;
    asked.length = 0;
    expect("version" in (await new Preparer(1000).forTrip(api, from, to, stop))).toBe(true);
    expect(asked).toEqual([
      { region: tripRegion(from, to), held: true },
      { region: snugRegion(from, to), held: false }
    ]);
    // A larger region is asked for by a build: what is held was planned on already.
    asked.length = 0;
    await new Preparer(1000).forTrip(api, from, to, stop, undefined, "whole");
    expect(asked).toEqual([{ region: searchRegion(from, to), held: false }]);
  });

  test("a corridor used again is the latest kept: the next trip's drops the oldest unused", async () => {
    // CodeRabbit on PR #49 (2026-12-08): corridors A to H kept, A used again, I kept: B goes.
    const p = preparing(syntheticApi({ obstacles: [] }));
    const api: PlanningApiV1 = {
      ...p.api,
      features: ["prepare", "held"],
      // Only a corridor is held: the trip's own region is not.
      prepare: (_region, _signal, corridor, how) =>
        Promise.resolve(
          how?.held && corridor
            ? { ok: true as const, value: p.prepared }
            : { ok: false as const, status: 404, error: "none held" }
        )
    };
    const prep = new Preparer(1000);
    const own = prep as unknown as {
      corridors: Map<string, readonly Bbox[]>;
      keep(trip: string, parts: readonly Bbox[]): void;
    };
    const d = tripDraft(api);
    const trip = (k: number) => [at(k * 10_000, 0), at(k * 10_000 + 5000, 0)] as const;
    const keyOf = (k: number) => tripKey(...trip(k), d);
    const parts: Bbox[] = [[21, 59, 23, 61]];
    for (let k = 0; k < 8; k++) {
      own.keep(keyOf(k), parts);
    }
    const stop = new AbortController().signal;
    expect("version" in (await prep.forTrip(api, ...trip(0), stop))).toBe(true);
    own.keep(keyOf(8), parts);
    expect([own.corridors.has(keyOf(0)), own.corridors.has(keyOf(1))]).toEqual([true, false]);
    expect(own.corridors.size).toBe(8);
  });

  test("builds two indexes at most at once; a trip that needs a third is refused busy, building nothing", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    const prep = new Preparer(5);
    const stop = new AbortController().signal;
    const trip = (x: number) => prep.forTrip(p.api, at(x, 0), at(x + 5000, 0), stop);
    expect(await trip(0)).toBe(BUILDING);
    expect(await trip(200_000)).toBe(BUILDING);
    expect(await trip(400_000)).toBe(BUSY);
    expect(p.calls).toHaveLength(MAX_BUILDS);
    // A trip a build serves still joins it.
    expect(await trip(0)).toBe(BUILDING);
    expect(p.calls).toHaveLength(MAX_BUILDS);
  });

  test("a build no request has waited on or asked for in its idle time is aborted, and started again when asked", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    // Each request waits 150 ms for the build; one idle for 100 ms is given up.
    const prep = new Preparer(150, 100);
    const stop = new AbortController();
    const trip = () => prep.forTrip(p.api, at(0, 0), at(5000, 0), stop.signal);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    expect(await trip()).toBe(BUILDING);
    const built = p.calls[0]?.signal;
    // Waited on past the idle time, then asked for again within it: it runs on.
    for (let k = 0; k < 3; k++) {
      await pause(40);
      expect(await trip()).toBe(BUILDING);
    }
    expect({ calls: p.calls.length, aborted: built?.aborted }).toEqual({
      calls: 1,
      aborted: false
    });
    await pause(250);
    expect(built?.aborted).toBe(true);
    // Asked again: a build of its own, which the plugin stopping aborts.
    expect(await trip()).toBe(BUILDING);
    expect(p.calls).toHaveLength(2);
    stop.abort();
    expect(p.calls[1]?.signal.aborted).toBe(true);
  });

  test("a trip whose own build is in progress joins it, not the index held it was planned on", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    const asked: boolean[] = [];
    const api: PlanningApiV1 = {
      ...p.api,
      features: ["prepare", "held"],
      prepare: (region, signal, corridor, how) => {
        asked.push(how?.held === true);
        return how?.held
          ? Promise.resolve({ ok: true as const, value: p.prepared })
          : (p.api.prepare as NonNullable<PlanningApiV1["prepare"]>)(region, signal, corridor);
      }
    };
    const prep = new Preparer(5);
    const stop = new AbortController().signal;
    const from = at(0, 0);
    const to = at(20_000, 0);
    // The plan on the index held asked for the snug region: its build runs.
    expect(await prep.forTrip(api, from, to, stop, undefined, "snug")).toBe(BUILDING);
    asked.length = 0;
    // Asked again, the trip waits for that build: no index held is asked for and planned on.
    expect(await prep.forTrip(api, from, to, stop)).toBe(BUILDING);
    expect(asked).toEqual([]);
  });

  test("a trip whose own build fails, with no index held, is answered that failure, not a build again", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    let builds = 0;
    const api: PlanningApiV1 = {
      ...p.api,
      features: ["prepare", "held"],
      prepare: (region, signal, corridor, how) => {
        if (how?.held) {
          return Promise.resolve({ ok: false as const, status: 404, error: "none held" });
        }
        builds++;
        return (p.api.prepare as NonNullable<PlanningApiV1["prepare"]>)(region, signal, corridor);
      }
    };
    const prep = new Preparer(200);
    const stop = new AbortController().signal;
    const from = at(0, 0);
    const to = at(20_000, 0);
    const first = prep.forTrip(api, from, to, stop);
    await flush();
    const again = prep.forTrip(api, from, to, stop);
    await flush();
    p.settle({ ok: false, status: 500, error: "disk full" });
    expect(await first).toEqual({ status: 500, body: { errors: ["disk full"] } });
    expect(await again).toEqual({ status: 500, body: { errors: ["disk full"] } });
    expect(builds).toBe(1);
  });

  test("a provider without prepare is used as it is", async () => {
    const api = syntheticApi({ obstacles: [] });
    expect(canPrepare(api)).toBe(false);
    expect(
      await new Preparer(10).forTrip(api, at(0, 0), at(5000, 0), new AbortController().signal)
    ).toBe(api);
  });

  test("plans on the prepared index once it is built, the build carried on past a request that gave up", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    const prep = new Preparer(5);
    const stop = new AbortController().signal;
    const first = await prep.forTrip(p.api, at(0, 0), at(5000, 0), stop);
    expect(first).toBe(BUILDING);
    expect(p.calls).toHaveLength(1);
    // The build runs until the plugin stops, not the request.
    expect(p.calls[0]?.signal.aborted).toBe(false);
    // Asked again while it builds: the same build, not a second.
    const second = prep.forTrip(p.api, at(0, 0), at(5000, 0), stop);
    p.settle();
    const got = await second;
    expect(p.calls).toHaveLength(1);
    expect("version" in got && got.coverage()).toEqual([21, 59, 23, 61]);
  });

  test("a refusal is the reply: 413 when even the least region is too large", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    const prep = new Preparer(1000);
    const r = prep.forTrip(p.api, at(0, 0), at(5000, 0), new AbortController().signal);
    await flush();
    p.settle({ ok: false, status: 413, error: "too large" });
    await flush();
    p.settle({ ok: false, status: 413, error: "still too large" });
    expect(await r).toEqual({ status: 413, body: { errors: ["still too large"] } });
    expect(p.calls).toHaveLength(2);
  });

  /** A provider whose every `prepare` call is settled on its own. */
  function each() {
    const calls: { region: number[]; settle: (r: PrepareResult) => void }[] = [];
    const p = preparing(syntheticApi({ obstacles: [] }));
    const api: PlanningApiV1 = {
      ...p.api,
      prepare: (region) =>
        new Promise((resolve) => {
          calls.push({ region, settle: resolve });
        })
    };
    const ok = (): PrepareResult => ({ ok: true, value: p.prepared });
    return { api, calls, ok };
  }

  test("trips inside a build's region share it while others get their own, all kept", async () => {
    const e = each();
    const prep = new Preparer(1000);
    const stop = new AbortController().signal;
    const a = prep.forTrip(e.api, at(0, 0), at(20_000, 0), stop);
    // Inside the first trip's snug region, not its least region: the same build.
    const b = prep.forTrip(e.api, at(8000, 800), at(12_000, 800), stop);
    await flush();
    expect(
      holds(tripRegion(at(0, 0), at(20_000, 0)), tripRegion(at(8000, 800), at(12_000, 800)))
    ).toBe(false);
    expect(e.calls.map((c) => c.region)).toEqual([snugRegion(at(0, 0), at(20_000, 0))]);
    // Far past it: a second build, and the first is not lost.
    const c = prep.forTrip(e.api, at(0, 80_000), at(5000, 80_000), stop);
    await flush();
    expect(e.calls).toHaveLength(2);
    const d = prep.forTrip(e.api, at(1000, 1000), at(4000, 1000), stop);
    await flush();
    expect(e.calls).toHaveLength(2);
    e.calls[0]?.settle(e.ok());
    e.calls[1]?.settle(e.ok());
    for (const r of await Promise.all([a, b, c, d])) {
      expect("version" in r).toBe(true);
    }
  });

  test("a build narrowed by a 413 past a trip sharing it: the trip gets its own", async () => {
    const e = each();
    const prep = new Preparer(1000);
    const stop = new AbortController().signal;
    const a = prep.forTrip(e.api, at(0, 0), at(20_000, 0), stop);
    const b = prep.forTrip(e.api, at(8000, 800), at(12_000, 800), stop);
    await flush();
    e.calls[0]?.settle({ ok: false, status: 413, error: "too large" });
    await flush();
    // The first build turned to its own trip's least region; the second trip asks for its own.
    expect(e.calls.map((c) => c.region)).toEqual([
      snugRegion(at(0, 0), at(20_000, 0)),
      tripRegion(at(0, 0), at(20_000, 0)),
      snugRegion(at(8000, 800), at(12_000, 800))
    ]);
    // A trip inside the narrowed build's region still shares it.
    const c = prep.forTrip(e.api, at(1000, 0), at(4000, 0), stop);
    await flush();
    expect(e.calls).toHaveLength(3);
    e.calls[1]?.settle(e.ok());
    e.calls[2]?.settle(e.ok());
    for (const r of await Promise.all([a, b, c])) {
      expect("version" in r).toBe(true);
    }
  });

  test("a 413 for a longer trip's region it shared: the trip asks for its own", async () => {
    const e = each();
    const prep = new Preparer(1000);
    const stop = new AbortController().signal;
    const a = prep.forTrip(e.api, at(0, 0), at(20_000, 0), stop);
    // Inside the first trip's least region: it shares the build throughout.
    const b = prep.forTrip(e.api, at(1000, 0), at(4000, 0), stop);
    await flush();
    e.calls[0]?.settle({ ok: false, status: 413, error: "too large" });
    await flush();
    e.calls[1]?.settle({ ok: false, status: 413, error: "still too large" });
    await flush();
    expect(await a).toEqual({ status: 413, body: { errors: ["still too large"] } });
    // The shorter trip asks for its own regions; its least is built.
    expect(e.calls.map((c) => c.region).slice(2)).toEqual([searchRegion(at(1000, 0), at(4000, 0))]);
    e.calls[2]?.settle(e.ok());
    expect("version" in (await b)).toBe(true);
  });

  test("the prepared index serves the sessions and the route check", async () => {
    const inner = syntheticApi({ obstacles: [] });
    const p = preparing(inner);
    const on = onPrepared(p.api, p.prepared);
    const r = await on.session(
      { departure: NOW, until: NOW + 1000, speed: 3 },
      new AbortController().signal,
      async () => 7
    );
    expect(r).toEqual({ ok: true, value: 7 });
    expect(inner.sessions).toHaveLength(1);
    expect(on.defaults()).toEqual(inner.defaults());
  });

  test("a plan's fairway stages share a box's lines across sessions only over a prepared index", async () => {
    // CodeRabbit on PR #49 (2026-12-08): without a prepared index a plan's sessions may run on
    // different indexes, so each lists its own lines (`LineMemo`). A gap through a wall that
    // dries in the verdict window but not as the boat passes it: the search at the boat's own
    // timing runs in a session of its own, its fairway stage asking for the same box.
    const chart: Chart = {
      obstacles: [
        { x: 3000, y: 8300, r: 8000 },
        { x: 3000, y: -8300, r: 8000 }
      ],
      tidal: [{ x: 3000, y: 0, r: 400, needs: 7.5 }],
      tide: (t) => 10 - (t - NOW) / 1_000_000,
      lines: [
        {
          class: "NAVLINE",
          points: [
            [0, 0],
            [3000, 0],
            [6000, 0]
          ]
        }
      ]
    };
    /** The most a plan's line bases listed one box, over the provider's index or a prepared one. */
    async function listings(prepared: boolean): Promise<{ status: number; most: number }> {
      const inner = syntheticApi(chart, { features: ["objects"] });
      const boxes = new Map<string, number>();
      const session = inner.session.bind(inner);
      inner.session = (params, signal, job) =>
        session(params, signal, (s) =>
          job({
            ...s,
            objects: (sw, ne) => {
              // The fairway stages' listings, by their box: those a line base is made of.
              if (new Error().stack?.includes("line-base") === true) {
                boxes.set(`${sw} ${ne}`, (boxes.get(`${sw} ${ne}`) ?? 0) + 1);
              }
              return s.objects?.(sw, ne) ?? [];
            }
          })
        );
      const p = preparing(inner);
      const api = prepared
        ? onPrepared({ ...p.api, features: ["prepare", "objects"] }, p.prepared)
        : inner;
      const input = { from: at(0, 0), to: at(6000, 0), departure: NOW, speed: 3, xteLimit: 30 };
      const opts = { ...DEFAULT_PLAN, maxWork: 20_000_000 };
      const r = await plan(api, input, new AbortController().signal, NOW, opts);
      expect((r.body as { timing?: { holds?: string } }).timing?.holds).toBe("now");
      return { status: r.status, most: Math.max(...boxes.values()) };
    }
    expect(await listings(true)).toEqual({ status: 200, most: 1 });
    expect(await listings(false)).toEqual({ status: 200, most: 2 });
  });

  test("a corridor's sessions list the chart objects the provider's do", async () => {
    const inner = syntheticApi({
      obstacles: [],
      lines: [
        {
          class: "NAVLNE",
          points: [
            [0, 0],
            [1000, 0]
          ]
        }
      ]
    });
    const p = preparing(inner);
    const corridor = onPrepared(p.api, p.prepared, [[21, 59, 23, 61]]);
    const r = await corridor.session(
      { departure: NOW, until: NOW + 1000, speed: 3 },
      new AbortController().signal,
      async (s) => s.objects?.(at(-100, -100), at(1100, 100)).length
    );
    expect(r).toEqual({ ok: true, value: 1 });
  });
});

describe("/plan with prepare", () => {
  afterEach(() => {
    delete g[PLANNING_API];
  });

  test("503 with Retry-After while the trip's index builds, then the plan on it", async () => {
    const p = preparing(syntheticApi({ obstacles: [{ x: 2500, y: 0, r: 600 }] }));
    g[PLANNING_API] = p.api;
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
    const body = { from: at(0, 0), to: at(5000, 0) };
    const waiting = await api.plan(body, new AbortController().signal);
    expect(waiting).toMatchObject({
      status: 503,
      headers: { "Retry-After": "3" },
      body: { preparing: true }
    });
    p.settle();
    await flush();
    // Built: underkeel holds it, and prepare answers at once.
    const again = api.plan(body, new AbortController().signal);
    await flush();
    p.settle();
    const r = await again;
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "ok" });
  });

  test("stopped while the trip's index is prepared: 503 with why, not the provider's error", async () => {
    const inner = syntheticApi({ obstacles: [{ x: 2500, y: 0, r: 600 }] });
    const stop = new AbortController();
    const asked: AbortSignal[] = [];
    // The plugin stops during the build, and the provider answers the aborted build its error.
    g[PLANNING_API] = {
      ...inner,
      features: ["prepare"],
      prepare: (_region: unknown, signal: AbortSignal) => {
        asked.push(signal);
        stop.abort(new Error("plugin stopped"));
        return Promise.resolve({ ok: false, status: 503, error: "the build was aborted" });
      }
    } satisfies PlanningApiV1;
    const api = apiFor({ now: () => NOW }, () => stop.signal, new Preparer(5));
    const r = await api.plan({ from: at(0, 0), to: at(5000, 0) }, new AbortController().signal);
    expect(asked.length).toBeGreaterThan(0);
    expect(r).toEqual({ status: 503, body: { errors: ["plugin stopped"] } });
  });

  test("stopped while prepared, then an error thrown: 503 with why, not the error", async () => {
    const p = preparing(syntheticApi({ obstacles: [{ x: 2500, y: 0, r: 600 }] }));
    const stop = new AbortController();
    const defaults = p.api.defaults.bind(p.api);
    // Once the plugin stops, the provider throws where it is next asked.
    g[PLANNING_API] = {
      ...p.api,
      defaults: () => {
        if (stop.signal.aborted) {
          throw new Error("the provider broke");
        }
        return defaults();
      }
    } satisfies PlanningApiV1;
    const api = apiFor({ now: () => NOW }, () => stop.signal, new Preparer(1000));
    const asked = api.plan({ from: at(0, 0), to: at(5000, 0) }, new AbortController().signal);
    await flush();
    stop.abort(new Error("plugin stopped"));
    p.settle();
    expect(await asked).toEqual({ status: 503, body: { errors: ["plugin stopped"] } });
  });

  test("start and destination at one point build nothing: plan() answers 400", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    g[PLANNING_API] = p.api;
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
    const r = await api.plan({ from: at(0, 0), to: at(0, 0) }, new AbortController().signal);
    expect(r.status).toBe(400);
    expect(p.calls).toHaveLength(0);
  });

  test("a trip too long to plan builds nothing", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    g[PLANNING_API] = p.api;
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
    const r = await api.plan({ from: at(0, 0), to: at(70_000, 0) }, new AbortController().signal);
    expect(r.status).toBe(400);
    expect(p.calls).toHaveLength(0);
  });

  test("past maxDistance, a provider that surveys has the trip prepared, up to a corridor's reach", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    g[PLANNING_API] = {
      ...p.api,
      features: ["prepare", "survey", "corridor"],
      survey: () => Promise.resolve({ ok: false, status: 503, error: "none" })
    };
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
    const waiting = await api.plan(
      { from: at(0, 0), to: at(70_000, 0) },
      new AbortController().signal
    );
    expect(waiting).toMatchObject({ status: 503, body: { preparing: true } });
    expect(p.calls).toHaveLength(1);
    // Past a corridor's reach: refused, building nothing.
    const far = await api.plan(
      { from: at(0, 0), to: at(DEFAULT_PLAN.corridorDistance + 1000, 0) },
      new AbortController().signal
    );
    expect(far.status).toBe(400);
    expect(p.calls).toHaveLength(1);
  });

  test("on the prepared index, a provider that checks bridges plans an air height", async () => {
    for (const [features, status] of [
      [["prepare", "objects"], 200],
      [["prepare"], 503]
    ] as const) {
      const p = preparing(syntheticApi({ obstacles: [] }));
      g[PLANNING_API] = { ...p.api, features };
      const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
      const body = { from: at(0, 0), to: at(5000, 0), airHeight: 17 };
      await api.plan(body, new AbortController().signal);
      p.settle();
      await flush();
      const again = api.plan(body, new AbortController().signal);
      await flush();
      p.settle();
      const r = await again;
      expect([features, r.status]).toEqual([features, status]);
      if (status === 503) {
        expect(r.body).toMatchObject({ errors: [expect.stringMatching(/does not check bridges/)] });
      }
    }
  });

  test("the trip's index is prepared for the request's draft", async () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    g[PLANNING_API] = p.api;
    const drafts: (number | undefined)[] = [];
    class Spy extends Preparer {
      override forTrip(...args: Parameters<Preparer["forTrip"]>): ReturnType<Preparer["forTrip"]> {
        drafts.push(args[4]);
        return super.forTrip(...args);
      }
    }
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Spy(5));
    await api.plan({ from: at(0, 0), to: at(5000, 0), draft: 3.5 }, new AbortController().signal);
    await api.plan({ from: at(0, 0), to: at(5000, 0) }, new AbortController().signal);
    expect(drafts).toEqual([3.5, undefined]);
  });
});

describe("the draft a trip's corridor is found for", () => {
  test("the request's, else the vessel's the sessions take, else COARSE_DRAFT", () => {
    const vessel = (draft?: number): PlanningApiV1 => {
      const api = syntheticApi({ obstacles: [] });
      const d = api.defaults();
      return { ...api, defaults: () => ({ ...d, ...(draft !== undefined && { draft }) }) };
    };
    expect(tripDraft(vessel(0.9), 3.5)).toBe(3.5);
    expect(tripDraft(vessel(0.9))).toBe(0.9);
    expect(tripDraft(vessel())).toBe(COARSE_DRAFT);
  });
});

describe("tripLimits", () => {
  const surveys = (api: PlanningApiV1): PlanningApiV1 => ({
    ...api,
    features: ["prepare", "survey", "corridor"],
    survey: () => Promise.resolve({ ok: false as const, status: 503, error: "none" })
  });

  test("past maxDistance where the provider surveys: a corridor's limits, on a planning box too", () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    const region = onPrepared(p.api, p.prepared);
    const far = tripLimits(surveys(p.api), region, 87_800);
    expect(far.maxDistance).toBe(DEFAULT_PLAN.corridorDistance);
    expect(far.maxWork).toBeGreaterThan(DEFAULT_PLAN.maxWork);
    // Without a survey the trip keeps the chart box's reach, and plan() refuses it.
    expect(tripLimits(p.api, region, 87_800).maxDistance).toBe(DEFAULT_PLAN.maxDistance);
  });

  test("within maxDistance on a planning box: the chart box's limits; in a corridor: a corridor's", () => {
    const p = preparing(syntheticApi({ obstacles: [] }));
    const box = tripLimits(surveys(p.api), onPrepared(p.api, p.prepared), 40_000);
    expect(box.maxDistance).toBe(DEFAULT_PLAN.maxDistance);
    expect(box.maxWork).toBe(40 * DEFAULT_PLAN.workPerKm);
    const corridor = onPrepared(p.api, p.prepared, [[21, 59, 23, 61]]);
    expect(tripLimits(p.api, corridor, 40_000).maxWork).toBeGreaterThan(DEFAULT_PLAN.maxWork);
  });
});

describe("/plan on a planning box released under it", () => {
  afterEach(() => {
    delete g[PLANNING_API];
  });

  /** A provider whose first `fail` sessions find the planning box released. */
  function releasing(fail: number) {
    const inner = syntheticApi({ obstacles: [{ x: 2500, y: 0, r: 600 }] });
    let sessions = 0;
    const api: PlanningApiV1 = {
      ...inner,
      session: (params, signal, job) =>
        ++sessions <= fail
          ? Promise.resolve({
              ok: false as const,
              status: 503,
              error: "the planning box was released; prepare it again"
            })
          : inner.session(params, signal, job)
    };
    return { api, count: () => sessions };
  }

  test("is prepared and planned again, once, on the index prepared the second time", async () => {
    const inner = syntheticApi({ obstacles: [{ x: 2500, y: 0, r: 600 }] });
    // Each preparation gives a handle of its own; the first is released before its session.
    const handles: { sessions: number; checks: number }[] = [];
    const api: PlanningApiV1 = {
      ...inner,
      features: ["prepare"],
      prepare: () => {
        const h = { sessions: 0, checks: 0 };
        handles.push(h);
        const released = handles.length === 1;
        const prepared: Prepared = {
          coverage: [21, 59, 23, 61],
          session: (params, signal, job) => {
            h.sessions++;
            return released
              ? Promise.resolve({
                  ok: false as const,
                  status: 503,
                  error: "the planning box was released; prepare it again"
                })
              : inner.session(params, signal, job);
          },
          routeCheck: (body, signal) => {
            h.checks++;
            return inner.routeCheck(body, signal);
          },
          release: () => undefined
        };
        return Promise.resolve({ ok: true as const, value: prepared });
      }
    };
    g[PLANNING_API] = api;
    const plugin = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
    const r = await plugin.plan({ from: at(0, 0), to: at(5000, 0) }, new AbortController().signal);
    expect(r.status).toBe(200);
    expect(handles).toHaveLength(2);
    expect(handles[0]).toEqual({ sessions: 1, checks: 0 });
    expect(handles[1]?.sessions).toBeGreaterThan(0);
    expect(handles[1]?.checks).toBeGreaterThan(0);
  });

  test("released again, the refusal is the answer: never a route", async () => {
    const p = releasing(1000);
    g[PLANNING_API] = p.api;
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(5));
    const r = await api.plan({ from: at(0, 0), to: at(5000, 0) }, new AbortController().signal);
    expect(r.status).toBe(503);
    expect(boxReleased(r)).toBe(true);
    expect(p.count()).toBe(2);
  });
});

describe("a prepared index's session features", () => {
  test("objects are served over it; prepare, survey, corridor and pilotage are not", () => {
    const api = {
      ...syntheticApi({ obstacles: [] }),
      features: ["prepare", "survey", "corridor", "objects", "pilotage"]
    };
    const prepared: Prepared = {
      coverage: [21, 59, 23, 61],
      session: api.session.bind(api),
      routeCheck: api.routeCheck.bind(api),
      release: () => undefined
    };
    expect(onPrepared(api, prepared).features).toEqual(["objects"]);
  });
});

describe("/plan in a part of the search region", () => {
  afterEach(() => {
    delete g[PLANNING_API];
  });

  /** A provider that prepares an index for each region asked, covering it and 2 km past it. */
  function regional(chart: Parameters<typeof syntheticApi>[0]) {
    const inner = syntheticApi(chart);
    const asked: number[][] = [];
    const api: PlanningApiV1 = {
      ...inner,
      features: ["prepare"],
      prepare: (region) => {
        asked.push(region);
        const [w, s, e, n] = tripRegion([region[0], region[1]], [region[2], region[3]], 2000);
        return Promise.resolve({
          ok: true as const,
          value: {
            coverage: [w, s, e, n] as [number, number, number, number],
            session: (p, sig, job) => inner.session(p, sig, job),
            routeCheck: (b, sig) => inner.routeCheck(b, sig),
            release: () => undefined
          } satisfies Prepared
        });
      }
    };
    return { api, asked, inner };
  }

  test("a route no way leaving the snug region could beat is planned there alone", async () => {
    const p = regional({ obstacles: [{ x: 10_000, y: 0, r: 600 }] });
    g[PLANNING_API] = p.api;
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(1000));
    const from = at(0, 0);
    const to = at(20_000, 0);
    const r = await api.plan({ from, to }, new AbortController().signal);
    expect(r.status).toBe(200);
    expect(p.asked).toEqual([snugRegion(from, to)]);
  });

  test("a route priced by its risk is planned again in the whole region, however short", async () => {
    const p = regional({ obstacles: [{ x: 10_000, y: 0, r: 600 }] });
    g[PLANNING_API] = p.api;
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(1000));
    const from = at(0, 0);
    const to = at(20_000, 0);
    const r = await api.plan({ from, to, riskWeight: 0.5 }, new AbortController().signal);
    expect(r.status).toBe(200);
    expect(p.asked).toEqual([snugRegion(from, to), snugRegion(from, to), searchRegion(from, to)]);
  });

  test("a wider region whose build fails leaves the route proved standing, the failure named", async () => {
    const p = regional({ obstacles: [{ x: 10_000, y: 0, r: 600 }] });
    const from = at(0, 0);
    const to = at(20_000, 0);
    const whole = searchRegion(from, to);
    const prepare = p.api.prepare as NonNullable<PlanningApiV1["prepare"]>;
    const failing: PlanningApiV1 = {
      ...p.api,
      prepare: (region, signal, corridor, how) =>
        region.every((v, i) => v === whole[i])
          ? Promise.resolve({
              ok: false as const,
              status: 503,
              error: "planning box build failed: EACCES: open '/srv/charts/x/box.fgb'"
            })
          : prepare(region, signal, corridor, how)
    };
    g[PLANNING_API] = failing;
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(1000));
    const r = await api.plan({ from, to, riskWeight: 0.5 }, new AbortController().signal);
    expect(r.status).toBe(200);
    // Named as a client may read it: no path, the nested failure left to the server log.
    expect(r.body).toMatchObject({
      region: { widened: false, reason: "planning box build failed (see the server log)" }
    });
    expect(JSON.stringify(r.body)).not.toMatch(/srv\/charts|EACCES/);
  });

  test("stopped while a wider region is built after a route: 503 with why, not that route", async () => {
    const p = regional({ obstacles: [{ x: 10_000, y: 0, r: 600 }] });
    const from = at(0, 0);
    const to = at(20_000, 0);
    const whole = searchRegion(from, to);
    const prepare = p.api.prepare as NonNullable<PlanningApiV1["prepare"]>;
    const client = new AbortController();
    // The client leaves while the whole region is built, and the build fails.
    g[PLANNING_API] = {
      ...p.api,
      prepare: (region, signal, corridor, how) => {
        if (!region.every((v, i) => v === whole[i])) {
          return prepare(region, signal, corridor, how);
        }
        client.abort(new Error("client disconnected"));
        return Promise.resolve({ ok: false as const, status: 503, error: "build failed" });
      }
    } satisfies PlanningApiV1;
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(1000));
    const trip = { from, to, riskWeight: 0.5 };
    // Not stopped, the narrower route stands (above); stopped, the plan answers why, with the
    // work of the narrower plan.
    const r = await api.plan(trip, client.signal);
    expect(client.signal.aborted).toBe(true);
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ errors: ["client disconnected"], work: expect.any(Number) });
    expect((r.body as { work: number }).work).toBeGreaterThan(0);
  });

  test("a route in a corridor is not planned again: a wider region would only give the corridor again", async () => {
    const inner = syntheticApi({ obstacles: [{ x: 10_000, y: 0, r: 600 }] });
    const from = at(0, 0);
    const to = at(20_000, 0);
    // Every region refused as too large; the corridor on a survey of deep water built.
    const asked: { region: Bbox; corridor?: readonly Bbox[] }[] = [];
    let surveys = 0;
    const bbox = surveyRegion(from, to);
    const cols = Math.ceil(haversine([bbox[0], bbox[1]], [bbox[2], bbox[1]]) / 100);
    const rows = Math.ceil(haversine([bbox[0], bbox[1]], [bbox[0], bbox[3]]) / 100);
    const survey: Survey = {
      bbox,
      cols,
      rows,
      cellMetres: 100,
      depth: new Float32Array(cols * rows).fill(8)
    };
    const api: PlanningApiV1 = {
      ...inner,
      features: ["prepare", "corridor", "survey"],
      prepare: (region, _signal, corridor) => {
        asked.push({ region, ...(corridor && { corridor }) });
        return Promise.resolve<PrepareResult>(
          corridor
            ? {
                ok: true,
                value: {
                  coverage: boxOf(corridor),
                  session: (q, sig, job) => inner.session(q, sig, job),
                  routeCheck: (b, sig) => inner.routeCheck(b, sig),
                  release: () => undefined
                }
              }
            : { ok: false, status: 413, error: "too large" }
        );
      },
      survey: () => {
        surveys++;
        return Promise.resolve({ ok: true as const, value: survey });
      }
    };
    g[PLANNING_API] = api;
    const plans = apiFor(
      { now: () => NOW },
      () => new AbortController().signal,
      new Preparer(1000)
    );
    // Priced by its risk, the route could be beaten past an index short of the search region.
    const r = await plans.plan({ from, to, riskWeight: 0.5 }, new AbortController().signal);
    expect(r.status).toBe(200);
    expect(asked.map((a) => a.corridor !== undefined)).toEqual([false, false, true]);
    expect(surveys).toBe(1);
  });

  test("a route one leaving the snug region could beat is planned again in the whole region", async () => {
    // A wall across the trip, 9 km to each side: the way round it is longer than a way that
    // leaves the snug region need be.
    const wall = Array.from({ length: 37 }, (_, k) => ({
      x: 10_000,
      y: -9000 + k * 500,
      r: 400
    }));
    const p = regional({ obstacles: wall });
    g[PLANNING_API] = p.api;
    const api = apiFor({ now: () => NOW }, () => new AbortController().signal, new Preparer(1000));
    const from = at(0, 0);
    const to = at(20_000, 0);
    const r = await api.plan({ from, to }, new AbortController().signal);
    expect(r.status).toBe(200);
    expect((r.body as { length: number }).length).toBeGreaterThan(
      leavingAtLeast(from, to, snugRegion(from, to))
    );
    // The snug region is asked for again on the way up: a provider holding it gives it at once.
    expect(p.asked).toEqual([snugRegion(from, to), snugRegion(from, to), searchRegion(from, to)]);
    // Two plans ran: one in each region.
    expect(p.inner.sessions.length).toBeGreaterThan(1);
  });

  test("beatable: only an index short of the search region, a refusal for want of a way or a long route", () => {
    const from = at(0, 0);
    const to = at(20_000, 0);
    const req = { from, to };
    const snug = tripRegion(
      [snugRegion(from, to)[0], snugRegion(from, to)[1]],
      [snugRegion(from, to)[2], snugRegion(from, to)[3]],
      2000
    );
    const whole = [20, 58, 24, 62] as [number, number, number, number];
    const route = (length: number) => ({ status: 200, body: { length } });
    expect(beatable(route(21_000), req, snug)).toBe(false);
    expect(beatable(route(60_000), req, snug)).toBe(true);
    expect(beatable(route(60_000), req, whole)).toBe(false);
    expect(beatable(route(60_000), req, undefined)).toBe(false);
    const refused = (reason: string) => ({ status: 422, body: { reason } });
    expect(
      beatable(
        refused(
          "no route the check passes connects the points: land, shoals or obstacles close every way"
        ),
        req,
        snug
      )
    ).toBe(true);
    expect(
      beatable(refused("no water the route check passes within 500 m of the start"), req, snug)
    ).toBe(false);
    expect(beatable({ status: 503, body: { errors: ["x"] } }, req, snug)).toBe(false);
  });

  test("beatable: a route priced by more than its length may lose to a longer way leaving the region", () => {
    const from = at(0, 0);
    const to = at(20_000, 0);
    const req = { from, to };
    const snug = snugRegion(from, to);
    const short = { status: 200, body: { length: 21_000 } };
    expect(beatable(short, req, snug)).toBe(false);
    expect(beatable(short, req, snug, false)).toBe(true);
    const fallback = { status: 200, body: { length: 21_000, fallback: "the tide" } };
    expect(beatable(fallback, req, snug)).toBe(true);
    // The whole search region settles it either way.
    expect(beatable(short, req, [20, 58, 24, 62], false)).toBe(false);
    // Narrow water adds its weight to the price of the metres it holds.
    const narrowed = {
      status: 200,
      body: { length: 21_000, check: { legs: [{ part: "narrows", length: 21_000 }] } }
    };
    expect(beatable(narrowed, req, snug, true, 0)).toBe(false);
    expect(beatable(narrowed, req, snug, true, 2)).toBe(true);
    const wide = {
      status: 200,
      body: { length: 21_000, check: { legs: [{ part: "route", length: 21_000 }] } }
    };
    expect(beatable(wide, req, snug, true, 2)).toBe(false);
    // A reply that does not say which legs are narrows is priced as if all were.
    expect(beatable(short, req, snug, true, 2)).toBe(true);
    expect(narrowsWeight(DEFAULT_PLAN, req)).toBe(DEFAULT_PLAN.narrowWeight);
    expect(narrowsWeight(DEFAULT_PLAN, { ...req, narrows: false })).toBe(0);
    expect(pricedByLength(DEFAULT_PLAN, req)).toBe(true);
    expect(pricedByLength(DEFAULT_PLAN, { ...req, riskWeight: 0.5 })).toBe(false);
    expect(pricedByLength({ ...DEFAULT_PLAN, riskWeight: 0.5 }, req)).toBe(false);
    expect(pricedByLength(DEFAULT_PLAN, { ...req, preferLines: true })).toBe(false);
    expect(
      pricedByLength({ ...DEFAULT_PLAN, preferWeight: 0 }, { ...req, preferLines: true })
    ).toBe(true);
    expect(pricedByLength(DEFAULT_PLAN, { ...req, alternatives: true })).toBe(false);
  });
});
