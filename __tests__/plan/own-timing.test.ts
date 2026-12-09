import fc from "fast-check";
import type { LonLat } from "../../src/foundation/geo";
import { haversine, wrapLon } from "../../src/foundation/geo";
import type { PlanningApiV1, Session, Verdict, Window } from "../../src/oracle/contract";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { WORK_LIMIT } from "../../src/plan/search";
import type { Part } from "../../src/plan/stages";
import { cutEvenly, OWN_PIECE, passesAtOwnTiming } from "../../src/plan/timing";
import { OK_ONLY } from "../../src/search/passes";
import type { Chart, Circle } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * A route the ladder of reaches finds longer than its reach is offered when every leg passes at
 * the boat's own timing along it (plan §4.3 R3d, decision 2026-12-08): from the distance sailed
 * to the leg's start at the fast speed to the distance to its end at the slow one.
 */

const NEVER = new AbortController().signal;
// Not on a whole minute, as a request's departure is: a window floored to the clock's minute began
// before it, which signalk-underkeel 0.15.0 and the synthetic oracle refuse.
const NOW = Date.parse("2026-11-18T07:00:00Z") + 12_345;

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

describe("a long leg cut into pieces", () => {
  const OK: Verdict = { status: "ok", risk: 0, flags: [] };
  const SHUT: Verdict = { status: "fail", risk: 1, flags: ["DEPTH"] };
  const SLACK = 0.2;

  /**
   * A planning API whose legs longer than a piece fail over any window and whose pieces pass,
   * each question asked kept with its window: every long leg is cut.
   */
  function asking() {
    const asked: { a: LonLat; b: LonLat; w: Window }[] = [];
    const session: Session = {
      halfWidth: 10,
      box: () => OK,
      segment: (a, b, w) => {
        asked.push({ a, b, w: w as Window });
        return haversine(a, b) > OWN_PIECE + 1 ? SHUT : OK;
      },
      work: () => 0,
      pause: () => Promise.resolve()
    };
    const api: PlanningApiV1 = {
      ...syntheticApi({ obstacles: [] }),
      session: async (_p, _s, job) => ({ ok: true, value: await job(session) })
    };
    return { api, asked };
  }

  /**
   * Every question asked of a leg the route is offered in holds the boat there: from when it can
   * reach the leg's start at the fast speed to when it ends the leg at the slow one, by the
   * distance along the route as it is offered.
   */
  async function holds(route: LonLat[], speed: number): Promise<boolean> {
    const { api, asked } = asking();
    const params = { departure: NOW, until: NOW + 1e10, speed };
    const how = { departure: NOW, speed, slack: SLACK, rule: OK_ONLY, signal: NEVER };
    const parts: Part[] = [{ kind: "route", coordinates: route }];
    const r = await passesAtOwnTiming(api, params, parts, how, 1e12);
    if (!r.ok || !r.value.passes) {
      return false;
    }
    const offered = (r.value.parts[0] as Part).coordinates as LonLat[];
    const along = [0];
    for (let i = 1; i < offered.length; i++) {
      along.push(
        (along[i - 1] as number) + haversine(offered[i - 1] as LonLat, offered[i] as LonLat)
      );
    }
    const same = (p: LonLat, q: LonLat) => p[0] === q[0] && p[1] === q[1];
    // Each leg offered was asked about, over a window that holds the boat on it.
    return offered.slice(1).every((b, i) => {
      const a = offered[i] as LonLat;
      const q = asked.find((x) => same(x.a, a) && same(x.b, b));
      const fast = NOW + ((along[i] as number) / (speed * (1 + SLACK))) * 1000;
      const slow = NOW + ((along[i + 1] as number) / (speed / (1 + SLACK))) * 1000;
      return q !== undefined && q.w.start <= fast && q.w.end >= slow;
    });
  }

  /** A leg `km` long at `bearing` degrees from east, from (lon, lat), then one 400 m north. */
  const diagonal = (lon: number, lat: number, bearing: number, km: number): LonLat[] => {
    const rad = (bearing * Math.PI) / 180;
    const dLat = ((km * 1000 * Math.sin(rad)) / 6_371_000) * (180 / Math.PI);
    const dLon =
      ((km * 1000 * Math.cos(rad)) / (6_371_000 * Math.cos((lat * Math.PI) / 180))) *
      (180 / Math.PI);
    const end: LonLat = [wrapLon(lon + dLon), lat + dLat];
    return [[lon, lat], end, [end[0], end[1] + 400 / 111_320]];
  };

  test("property: each piece, and each leg after them, is asked over the time the boat sails it", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: -179, max: 179, noNaN: true }),
        fc.double({ min: -70, max: 70, noNaN: true }),
        fc.double({ min: 0, max: 360, noNaN: true }),
        fc.double({ min: 2, max: 60, noNaN: true }),
        fc.double({ min: 0.5, max: 8, noNaN: true }),
        async (lon, lat, bearing, km, speed) => holds(diagonal(lon, lat, bearing, km), speed)
      ),
      {
        numRuns: 200
      }
    );
  }, 120_000);

  test("the leg CodeRabbit timed by fraction, its piece 92 of 111 sailed past its window", async () => {
    expect(
      await holds(
        [
          [22, 60],
          [22.6, 60.4],
          [22.6, 60.4036]
        ],
        3
      )
    ).toBe(true);
  });

  test("the pieces are of one length along the leg, at most a piece", () => {
    const { points } = cutEvenly([22, 60], [22.6, 60.4], 111);
    const lengths = points.slice(1).map((b, k) => haversine(points[k] as LonLat, b));
    expect(points).toHaveLength(112);
    expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThan(0.01);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(OWN_PIECE);
  });

  test("a leg after a cut one is asked until the boat ends it along the pieces", async () => {
    // The pieces are a little longer than the leg they are cut from. At this speed the next leg
    // ends at the slow speed 50 ms before a whole minute by the leg, after it by the pieces.
    const route: LonLat[] = [
      [22, 60],
      [22.6, 60.4],
      [22.6, 60.4036]
    ];
    const legs =
      haversine(route[0] as LonLat, route[1] as LonLat) +
      haversine(route[1] as LonLat, route[2] as LonLat);
    const minutes = Math.round((legs * (1 + SLACK)) / 3 / 60);
    const speed = (legs * (1 + SLACK) * 1000) / (minutes * 60_000 - 50);
    expect(await holds(route, speed)).toBe(true);
  });
});
