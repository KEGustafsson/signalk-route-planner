import fc from "fast-check";
import type { LonLat } from "../../src/foundation/geo";
import { haversine } from "../../src/foundation/geo";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { WORK_LIMIT } from "../../src/plan/search";
import type { Part } from "../../src/plan/stages";
import { OWN_PIECE, passesAtOwnTiming } from "../../src/plan/timing";
import { OK_ONLY } from "../../src/search/passes";
import type { Chart, Circle } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * A route the ladder of reaches finds longer than its reach is offered when every leg passes at
 * the boat's own timing along it (plan §4.3 R3d, decision 2026-12-08): from the distance sailed
 * to the leg's start at the fast speed to the distance to its end at the slow one.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");

interface Body {
  reason?: string;
  timing?: { holds: string };
  route?: { coordinates: LonLat[] };
  check?: { legs: { status: string }[] };
}

/**
 * A wall up x = 7500 with a tidal gap at y = 0 that dries `dries` seconds after the departure,
 * and a wall up x = 9000 open only at y = 7000: through the gap the route turns north to that
 * opening, about 23.9 km to (15 000, 0). The tide falls 1 m per 1000 s from `high`.
 */
function detour(dries: number, high = 10): Chart {
  const wall: Circle[] = [];
  for (let y = -30_000; y <= 30_000; y += 200) {
    if (Math.abs(y) > 300) {
      wall.push({ x: 7500, y, r: 110 });
    }
    if (Math.abs(y - 7000) > 300) {
      wall.push({ x: 9000, y, r: 110 });
    }
  }
  return {
    obstacles: wall,
    tidal: [{ x: 7500, y: 0, r: 450, needs: 10 - dries / 1000 }],
    tide: (t) => high - (t - NOW) / 1_000_000
  };
}

async function planned(chart: Chart) {
  const r = await plan(
    syntheticApi(chart),
    { from: at(0, 0), to: at(15_000, 0), departure: NOW, narrows: false, speed: 3 },
    NEVER,
    NOW,
    { ...DEFAULT_PLAN, maxWork: 30_000_000 }
  );
  return { r, body: r.body as Body };
}

const lengthOf = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((s, b, i) => s + haversine(c[i] as LonLat, b), 0);

describe("a route passable at its own timing", () => {
  // A route of the found length may be at the gap until about 6 550 s, after it has dried at
  // 6 200 s, and the next reach, that length, finds it closed. The boat leaves the gap's
  // pieces of leg by about 3 300 s.
  test("is offered, holding now, where the reach of its own length is closed", async () => {
    const { r, body } = await planned(detour(6200));
    expect(r.status).toBe(200);
    expect(body.timing?.holds).toBe("now");
    expect(body.check?.legs.every((l) => l.status === "ok")).toBe(true);
    expect(lengthOf(body.route?.coordinates ?? [])).toBeGreaterThan(23_000);
  });

  test("is refused at its timing when the gap dries before the boat can reach it", async () => {
    const { r, body } = await planned(detour(2500));
    expect(r.status).toBe(422);
    expect(body.reason).toMatch(/at its speed from the departure/);
  });

  // Found by the property below with whole legs checked: at 0.31 m more water the search's
  // route had a 6.4 km leg from the gap, whose window ran to 5 620 s, past the gap's drying at
  // 5 030 s, and the plan was refused where the lower water was offered.
  test("more water is offered the route less water is, with a long leg from the gap", async () => {
    const low = await planned(detour(5030));
    expect(low.r.status).toBe(200);
    const high = await planned(detour(5030, 10.31));
    expect(high.r.status).toBe(200);
    expect(high.body.timing?.holds).toBe("now");
  });

  test("property: higher water never refuses what lower water is offered", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 4000, max: 8000 }),
        fc.integer({ min: 10, max: 300 }),
        async (dries, cm) => {
          const low = await planned(detour(dries));
          if (low.r.status !== 200) {
            return true;
          }
          const high = await planned(detour(dries, 10 + cm / 100));
          return high.r.status === 200 || high.body.reason === WORK_LIMIT;
        }
      ),
      { numRuns: 12 }
    );
  }, 300_000);
});

describe("passesAtOwnTiming", () => {
  // The gap alone, no walls: the second leg starts in it.
  const gap = (dries: number): Chart => ({ ...detour(dries), obstacles: [] });
  const legs: Part[] = [{ kind: "route", coordinates: [at(0, 0), at(7500, 0), at(9000, 7000)] }];
  const params = { departure: NOW, until: NOW + 15_000_000, speed: 3 };
  const how = { departure: NOW, speed: 3, slack: 0.2, rule: OK_ONLY, signal: NEVER };

  test("asks a leg that fails whole again in pieces, each over its own window", async () => {
    // Whole, the leg from the gap is sailed until about 5 860 s; its first two pieces, which
    // reach the gap, until about 3 190 s and 3 380 s.
    const pass = await passesAtOwnTiming(syntheticApi(gap(3500)), params, legs, how, 1e9);
    expect(pass.ok && pass.value.passes).toBe(true);
    const shut = await passesAtOwnTiming(syntheticApi(gap(3200)), params, legs, how, 1e9);
    expect(shut.ok && shut.value.passes).toBe(false);
    // Offered in those pieces, so the proof asks each over a window within its own.
    const c = pass.ok ? ((pass.value.parts[0] as Part).coordinates as LonLat[]) : [];
    expect(c.length).toBe(2 + Math.ceil(haversine(at(7500, 0), at(9000, 7000)) / OWN_PIECE));
    const whole = await passesAtOwnTiming(syntheticApi(gap(6000)), params, legs, how, 1e9);
    expect(whole.ok && whole.value.parts[0]?.coordinates.length).toBe(3);
  });

  test("does not pass a leg past the verdict window, nor any once the work is spent", async () => {
    const short = { ...params, until: NOW + 4_000_000 };
    const past = await passesAtOwnTiming(syntheticApi(gap(9000)), short, legs, how, 1e9);
    expect(past.ok && past.value.passes).toBe(false);
    const spent = await passesAtOwnTiming(syntheticApi(gap(9000)), params, legs, how, 0);
    expect(spent.ok && spent.value.passes).toBe(false);
  });
});
