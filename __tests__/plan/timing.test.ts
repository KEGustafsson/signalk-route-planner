import fc from "fast-check";
import fs from "fs";
import path from "path";
import { plan } from "../../src/plan/plan";
import type { Session, Verdict, Window } from "../../src/oracle/contract";
import { DEFAULT_PLAN, TIMING_SLACK } from "../../src/plan/options";
import {
  arrivalWindow,
  newMet,
  reusable,
  speedRange,
  speedRangeText,
  timedSession,
  waterBound
} from "../../src/plan/timing";
import type { Chart } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * The route passable now (plan §4.3, R3d): with no waiting asked for, each square is asked about
 * the water of the time the boat can be there, so a bar the tide covers while the boat crosses
 * it is passed though it dries within the trip's verdict window.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");
const MIN = 60_000;

/** A wall across x = 2500, its one gap a bar at y = 1500 that needs 1 m of water. */
function barred(tide: (t: number) => number): Chart {
  const wall = Array.from({ length: 81 }, (_, i) => ({
    x: 2500,
    y: -8000 + i * 200,
    r: 110
  })).filter((c) => Math.abs(c.y - 1500) > 300);
  return { obstacles: wall, tidal: [{ x: 2500, y: 1500, r: 450, needs: 1 }], tide };
}

/** 1.2 m until `minutes` after NOW, dry after. */
const fallsAt =
  (minutes: number, rise = 0) =>
  (t: number): number =>
    (t < NOW + minutes * MIN ? 1.2 : 0) + rise;

interface Body {
  reason?: string;
  fallback?: string;
  timing?: { departure: string; speed: number; holds: string };
  check: { legs: { status: string }[] };
}

async function planned(chart: Chart, fallback?: boolean) {
  const r = await plan(
    syntheticApi(chart),
    {
      from: at(0, 0),
      to: at(5000, 0),
      departure: NOW,
      // Tide timing at the request's corridor alone: `narrows.test.ts` times narrows.
      narrows: false,
      speed: 3,
      ...(fallback !== undefined && { fallback })
    },
    NEVER,
    NOW
  );
  return { r, body: r.body as Body };
}

describe("the route passable now", () => {
  test("a bar the tide covers while the boat crosses it is passed, though it dries later in the window", async () => {
    // The boat reaches the bar about 16 minutes out; the window runs 83 minutes.
    const { r, body } = await planned(barred(fallsAt(40)));
    expect(r.status).toBe(200);
    expect(body.timing).toMatchObject({ departure: new Date(NOW).toISOString(), speed: 3 });
    expect(body.timing?.holds).toBe("now");
    expect(body.check.legs.every((l) => l.status === "ok")).toBe(true);
  });

  test("asked with fallback, the route passable at the boat's timing comes before a fallback", async () => {
    const { r, body } = await planned(barred(fallsAt(40)), true);
    expect(r.status).toBe(200);
    expect(body.fallback).toBeUndefined();
    expect(body.timing?.holds).toBe("now");
    expect(body.check.legs.every((l) => l.status === "ok")).toBe(true);
  });

  test("a fallback route, when none passes at any timing, does not hold for the trip", async () => {
    const { r, body } = await planned(barred(fallsAt(5)), true);
    expect(r.status).toBe(200);
    expect(body.fallback).toBeDefined();
    expect(body.timing?.holds).toBe("now");
  });

  test("a bar that dries before the boat gets there is refused, naming the boat's timing", async () => {
    const { r, body } = await planned(barred(fallsAt(10)));
    expect(r.status).toBe(422);
    expect(body.reason).toMatch(/at its speed from the departure/);
  });

  test("a bar dry at the departure but covered by the time the boat gets there is passed", async () => {
    const rising = (t: number): number => (t < NOW + 5 * MIN ? 0 : 1.2);
    const { r, body } = await planned(barred(rising));
    expect(r.status).toBe(200);
    // Held for the whole window: past the start the water only rises.
    expect(body.timing?.holds).toBe("trip");
  });

  test("a route that passes at any time in the window holds for the trip", async () => {
    const { r, body } = await planned(barred(() => 2));
    expect(r.status).toBe(200);
    expect(body.timing?.holds).toBe("trip");
  });

  test("more water never refuses what less water passes", async () => {
    const accepted: boolean[] = [];
    for (const rise of [0, 0.1, 0.3, 0.6, 1]) {
      accepted.push((await planned(barred(fallsAt(12, rise)))).r.status === 200);
    }
    // Once a level passes, every higher one does.
    const first = accepted.indexOf(true);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(accepted.slice(first).every(Boolean)).toBe(true);
  });
});

describe("arrival windows", () => {
  const timing = {
    from: at(0, 0),
    to: at(5000, 0),
    departure: NOW,
    latest: NOW,
    speed: 2,
    reach: 6000,
    slack: 0,
    whole: { start: NOW, end: NOW + 120 * MIN }
  };

  test("a square is asked about from the straight line to it until the reach less the line beyond", () => {
    const w = arrivalWindow(timing, at(2000, -10), at(2000, 10), 0);
    // 2000 m out at 2 m/s: 1000 s; at most (6000 − 3000) m by then: 1500 s.
    expect(w.start).toBeLessThanOrEqual(NOW + 1000_000);
    expect(w.start).toBeGreaterThan(NOW + 1000_000 - MIN);
    expect(w.end).toBeGreaterThanOrEqual(NOW + 1500_000);
    expect(w.end).toBeLessThanOrEqual(NOW + 1500_000 + MIN);
  });

  test("a latest departure and a slack widen the window, within the session's", () => {
    const wide = arrivalWindow(
      { ...timing, latest: NOW + 30 * MIN, slack: 0.2 },
      at(2000, -10),
      at(2000, 10),
      0
    );
    const tight = arrivalWindow(timing, at(2000, -10), at(2000, 10), 0);
    expect(wide.start).toBeLessThanOrEqual(tight.start);
    expect(wide.end).toBeGreaterThan(tight.end + 30 * MIN);
    expect(wide.end).toBeLessThanOrEqual(timing.whole.end);
  });

  test("a square past the reach is asked about the whole window, as before", () => {
    const w = arrivalWindow(timing, at(2500, 3000), at(2600, 3100), 0);
    expect(w).toEqual(timing.whole);
  });
  test("a square the boat reaches only after the session's window ends: the whole window, never a reversed one", () => {
    // 600 m out at 0.3 m/s: 2000 s, past a session window of 10 minutes.
    const short = {
      ...timing,
      to: at(650, 0),
      speed: 0.3,
      reach: 700,
      whole: { start: NOW, end: NOW + 10 * MIN }
    };
    expect(arrivalWindow(short, at(600, -10), at(600, 10), 0)).toEqual(short.whole);
  });

  test("property: every window is finite, in order and within the session's", () => {
    const bad: unknown[] = [];
    fc.assert(
      fc.property(
        fc.integer({ min: 10, max: 20_000 }),
        fc.double({ min: 0.05, max: 15, noNaN: true }),
        fc.double({ min: 0, max: 0.5, noNaN: true }),
        fc.integer({ min: 1, max: 24 * 60 }),
        fc.tuple(fc.integer({ min: -2000, max: 22_000 }), fc.integer({ min: -2000, max: 2000 })),
        (trip, speed, slack, minutes, [x, y]) => {
          const t = {
            ...timing,
            to: at(trip, 0),
            speed,
            slack,
            reach: trip * 1.2,
            whole: { start: NOW, end: NOW + minutes * MIN }
          };
          const w = arrivalWindow(t, at(x, y), at(x + 10, y + 10), 0);
          const ok =
            Number.isFinite(w.start) &&
            Number.isFinite(w.end) &&
            w.start <= w.end &&
            w.start >= t.whole.start &&
            w.end <= t.whole.end;
          if (!ok) {
            bad.push([trip, speed, slack, minutes, x, y, w]);
          }
        }
      ),
      { numRuns: 1000 }
    );
    expect(bad).toEqual([]);
  });
});

describe("verdicts a later search of the request answers from", () => {
  const timing = {
    from: at(0, 0),
    to: at(5000, 0),
    departure: NOW,
    latest: NOW + 6 * 60 * MIN,
    speed: 2,
    reach: 6000,
    slack: 0,
    whole: { start: NOW, end: NOW + 8 * 60 * MIN }
  };
  const dry: Verdict = { status: "fail", risk: 1, flags: [] };
  const deep: Verdict = { status: "ok", risk: 0, flags: [] };
  /** A session that answers `v` and lists the windows it was asked at. */
  function asking(v: Verdict): { s: Session; asked: Window[] } {
    const asked: Window[] = [];
    const s = {
      halfWidth: 20,
      box: (_sw: unknown, _ne: unknown, w: Window) => (asked.push(w), v),
      segment: (_a: unknown, _b: unknown, w: Window) => (asked.push(w), v),
      work: () => asked.length,
      pause: () => Promise.resolve()
    } as unknown as Session;
    return { s, asked };
  }
  const sw = at(2000, -10);
  const ne = at(2000, 10);

  test("at the same windows, every verdict is the one met: water that fails is not asked again", () => {
    const { s, asked } = asking(dry);
    const met = newMet();
    timedSession(s, timing, met).box(sw, ne);
    expect(timedSession(s, timing, undefined, [met]).box(sw, ne)).toEqual(dry);
    expect(asked).toHaveLength(1);
  });

  test("at an earlier latest departure, water that passed is not asked again, water that failed is", () => {
    const leaving = { ...timing, latest: NOW };
    for (const [v, asks] of [
      [deep, 1],
      [dry, 2]
    ] as const) {
      const { s, asked } = asking(v);
      const met = newMet();
      timedSession(s, timing, met).segment(sw, ne);
      timedSession(s, leaving, undefined, [met]).segment(sw, ne);
      expect({ v: v.status, asks: asked.length }).toEqual({ v: v.status, asks });
    }
  });

  test("property: a verdict answers a window only when it was met at that window, or within it and no water changes it", () => {
    const verdict = fc.record({
      status: fc.constantFrom("ok", "marginal", "fail", "unverified") as fc.Arbitrary<
        Verdict["status"]
      >,
      risk: fc.constantFrom(0, 0.3, 1),
      flags: fc.subarray(["UNASSESSED", "LAND", "AIR_DRAFT", "NO_COVERAGE"])
    });
    const window = fc
      .tuple(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }))
      .map(([a, b]) => ({ start: NOW + Math.min(a, b) * MIN, end: NOW + Math.max(a, b) * MIN }));
    const bad: unknown[] = [];
    fc.assert(
      fc.property(verdict, window, window, (v, was, w) => {
        const same = was.start === w.start && was.end === w.end;
        const within = was.start <= w.start && w.end <= was.end;
        if (reusable({ v, w: was }, w) !== (same || (within && !waterBound(v)))) {
          bad.push([v, was, w]);
        }
      }),
      { numRuns: 2000 }
    );
    expect(bad).toEqual([]);
  });
});

describe("the speeds the boat's own timing allows (`speedRange`)", () => {
  const words = (file: string): string =>
    fs.readFileSync(path.join(__dirname, "..", "..", file), "utf8").replace(/\s+/g, " ");

  test("are the speed times and over 1 + the slack, a leg's time within that factor", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.1, max: 20, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 1, max: 1e5, noNaN: true }),
        (speed, slack, metres) => {
          const { fast, slow } = speedRange(speed, slack);
          const at = metres / speed;
          const close = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-9 * b;
          return close(metres / fast, at / (1 + slack)) && close(metres / slow, at * (1 + slack));
        }
      )
    );
    const { fast, slow } = speedRange(3, TIMING_SLACK);
    expect([fast, slow].map((v) => Number(v.toFixed(12)))).toEqual([3.6, 2.5]);
  });

  test("are stated in the README and the plan as the code allows them", () => {
    expect(DEFAULT_PLAN.timingSlack).toBe(TIMING_SLACK);
    const stated = speedRangeText(DEFAULT_PLAN.timingSlack);
    expect(stated).toBe("16.7 % slower to 20 % faster");
    expect(speedRangeText(0.25)).toBe("20 % slower to 25 % faster");
    for (const file of ["README.md", "docs/DEVELOPMENT-PLAN.md"]) {
      expect({ file, states: words(file).includes(stated) }).toEqual({ file, states: true });
    }
    expect(words("README.md")).not.toMatch(/give or take 20 %/);
  });
});
