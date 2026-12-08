import fc from "fast-check";
import type { LonLat } from "../../src/foundation/geo";
import { haversine } from "../../src/foundation/geo";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { WORK_LIMIT } from "../../src/plan/search";
import type { Chart, Circle } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * Invariant 3 through `plan()` (plan §4.3, R3d): more water never refuses a route that less
 * water is offered. The searches at the boat's own timing step their reach up to the shortest
 * passing route's length (`now.ts`, `tighter`), so the ladder cannot end sooner at higher water.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");

interface Body {
  reason?: string;
  timing?: { holds: string };
  route?: { coordinates: LonLat[] };
  check?: { legs: { status: string }[] };
}

const lengthOf = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((s, b, i) => s + haversine(c[i] as LonLat, b), 0);

/**
 * The destination in an enclosure: a wall up x = `s`·7500 to y = `s`·7500 and one along
 * y = `s`·7500 from x = `s`·3000 east. Gap B1 in the first wall, on the short way; gap B2 in the
 * second, on the long way round its west end. Both are tidal; the tide falls 1 m per `fall` ms.
 */
function enclosure(
  high: number,
  g: { s: number; b1: number; b2: number; fall: number; r: number; b3?: number }
): Chart {
  const { s } = g;
  const wall: Circle[] = [];
  const step = 200 * s;
  const gap1 = 6700 * s;
  const gap2 = 13_500 * s;
  for (let y = -21_000 * s; y <= 7500 * s; y += step) {
    if (Math.abs(y - gap1) > 300 * s) {
      wall.push({ x: 7500 * s, y, r: 110 * s });
    }
  }
  for (let x = 3000 * s; x <= 28_400 * s; x += step) {
    if (Math.abs(x - gap2) > 300 * s) {
      wall.push({ x, y: 7500 * s, r: 110 * s });
    }
  }
  return {
    obstacles: wall,
    tidal: [
      { x: 7500 * s, y: gap1, r: g.r * s, needs: g.b1 },
      { x: gap2, y: 7500 * s, r: g.r * s, needs: g.b2 },
      // A third gap, farther along the second wall, where one is drawn: it is a wall there.
      ...(g.b3 === undefined ? [] : [{ x: 20_000 * s, y: 7500 * s, r: g.r * s, needs: g.b3 }])
    ],
    tide: (t) => high - (t - NOW) / g.fall
  };
}

/** The third gap's opening in the wall at x = 20 000·s, where its circle is drawn. */
function opened(chart: Chart, g: { s: number; b3?: number }): Chart {
  if (g.b3 === undefined) {
    return chart;
  }
  const x = 20_000 * g.s;
  return { ...chart, obstacles: chart.obstacles.filter((c) => Math.abs(c.x - x) > 300 * g.s) };
}

async function planned(chart: Chart, to: LonLat, maxWork: number) {
  const r = await plan(
    syntheticApi(chart),
    { from: at(0, 0), to, departure: NOW, narrows: false, speed: 3 },
    NEVER,
    NOW,
    { ...DEFAULT_PLAN, maxWork }
  );
  return { r, body: r.body as Body };
}

describe("more water never refuses what less water is offered, through plan()", () => {
  // The review's chart (2026-12-07): at 14 m the ladder stopped after two reaches and answered
  // with the first search's "close every way"; 1 m lower it found the long way round.
  const report = { s: 1, b1: 9.75, b2: 1, fall: 1_000_000, r: 450 };

  test("the review's chart: higher water is offered a route as lower water is", async () => {
    const to = at(15_000, 0);
    const low = await planned(enclosure(13, report), to, 50_000_000);
    expect(low.r.status).toBe(200);
    const high = await planned(enclosure(14, report), to, 50_000_000);
    expect(high.r.status).toBe(200);
    expect(high.body.timing?.holds).toBe("now");
    expect(high.body.check?.legs.every((l) => l.status === "ok")).toBe(true);
    // No longer than the route the lower water was offered: more water opens, never closes.
    const len = (b: Body) => lengthOf(b.route?.coordinates ?? []);
    expect(len(high.body)).toBeLessThanOrEqual(len(low.body) + 1);
  });

  test("property: a route offered at one tide is offered at every higher one, or the work ran out", async () => {
    // Each gap by the time after the departure it dries at the lower tide, seconds, about the
    // review's chart (B1 4250 s, B2 13 000 s): within the verdict window (15 000 s), so the
    // trip-wide search finds none and the ladder of reaches runs.
    const gates = fc.record({
      s: fc.constant(1),
      dries1: fc.integer({ min: 2500, max: 5000 }),
      dries2: fc.integer({ min: 9000, max: 14_000 }),
      dries3: fc.option(fc.integer({ min: 1000, max: 14_500 }), { nil: undefined }),
      fall: fc.constantFrom(800_000, 1_000_000, 1_250_000),
      r: fc.integer({ min: 380, max: 480 })
    });
    await fc.assert(
      fc.asyncProperty(
        gates,
        fc.integer({ min: 10, max: 14 }),
        fc.integer({ min: 20, max: 150 }),
        async (gs, h, cm) => {
          const needs = (dries: number): number => h - (dries * 1000) / gs.fall;
          const g = {
            ...gs,
            b1: needs(gs.dries1),
            b2: needs(gs.dries2),
            ...(gs.dries3 !== undefined && { b3: needs(gs.dries3) })
          };
          const to = at(15_000 * g.s, 0);
          const low = await planned(opened(enclosure(h, g), g), to, 20_000_000);
          if (low.r.status !== 200) {
            return true;
          }
          const high = await planned(opened(enclosure(h + cm / 100, g), g), to, 20_000_000);
          return high.r.status === 200 || high.body.reason === WORK_LIMIT;
        }
      ),
      { numRuns: 15 }
    );
  }, 300_000);
});

describe("a weighted search's first route longer than a shorter one that passes", () => {
  // CodeRabbit on PR #48 (2026-12-08): a wall across x = 2000 with two tidal gaps, the short way
  // through the first at y = 0 across water at P(UKC < 0) 0.008, the long way through the second
  // at y = 1900. With a risk cost the search's first route is the long one, longer than the
  // tighter reach; at that route's length both gaps have dried. The short way fits the reach.
  function walled(dries: { short: number; long: number }): Chart {
    const wall: Circle[] = [];
    for (let y = -15_000; y <= 15_000; y += 200) {
      if (Math.abs(y) > 300 && Math.abs(y - 1900) > 300) {
        wall.push({ x: 2000, y, r: 110 });
      }
    }
    return {
      obstacles: wall,
      risky: [{ x: 2000, y: 0, r: 700, risk: 0.008 }],
      // Each gap dries that many seconds after the departure: the tide falls 1 m per 1000 s.
      tidal: [
        { x: 2000, y: 0, r: 400, needs: 10 - dries.short / 1000 },
        { x: 2000, y: 1900, r: 400, needs: 10 - dries.long / 1000 }
      ],
      tide: (t) => 10 - (t - NOW) / 1_000_000
    };
  }

  async function weighted(chart: Chart) {
    const r = await plan(
      syntheticApi(chart),
      { from: at(0, 0), to: at(4000, 0), departure: NOW, speed: 3, riskWeight: 3 },
      NEVER,
      NOW,
      { ...DEFAULT_PLAN, maxWork: 20_000_000 }
    );
    return { r, body: r.body as Body };
  }

  test("the short way is offered, though the long way the search found first has dried", async () => {
    const { r, body } = await weighted(walled({ short: 1400, long: 1000 }));
    expect(r.status).toBe(200);
    expect(body.timing?.holds).toBe("now");
    expect(body.check?.legs.every((l) => l.status === "ok")).toBe(true);
    expect(lengthOf(body.route?.coordinates ?? [])).toBeLessThan(4500);
  });

  test("property: more water at the long way's gap never refuses what less is offered", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1350, max: 1550 }),
        fc.integer({ min: 800, max: 1200 }),
        fc.integer({ min: 20, max: 300 }),
        async (short, long, later) => {
          const low = await weighted(walled({ short, long }));
          if (low.r.status !== 200) {
            return true;
          }
          const high = await weighted(walled({ short, long: long + later }));
          return high.r.status === 200 || high.body.reason === WORK_LIMIT;
        }
      ),
      { numRuns: 20 }
    );
  }, 300_000);
});
