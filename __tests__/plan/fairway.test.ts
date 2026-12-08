import type { LonLat } from "../../src/foundation/geo";
import type { PlanningApiV1, Session, SessionParams } from "../../src/oracle/contract";
import { fairwayRoute } from "../../src/plan/fairway";
import { legsOf } from "../../src/plan/gate";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { OK_ONLY, passes } from "../../src/search/passes";
import type { Chart } from "../helpers/synthetic-oracle";
import { at, legStatus, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * The fairway stage (plan §4.1 step 15): a sound narrower than any square the search can free,
 * where a leg along its charted line passes, is taken along the line.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");

/** Land across x = 3000, its one gap a sound 26 m wide on y = 0, and the sea closed past it. */
function sound(lines = true): Chart {
  return {
    obstacles: [
      { x: 3000, y: 1513, r: 1500 },
      { x: 3000, y: -1513, r: 1500 },
      { x: 3000, y: 9000, r: 6600 },
      { x: 3000, y: -9000, r: 6600 }
    ],
    ...(lines && {
      lines: [
        {
          class: "NAVLINE",
          points: [
            [0, 0],
            [6000, 0]
          ] as [number, number][],
          designDraft: 2.1
        }
      ]
    })
  };
}

async function planned(chart: Chart, draft?: number) {
  return plan(
    syntheticApi(chart),
    {
      from: at(0, 0),
      to: at(6000, 0),
      departure: NOW,
      speed: 3,
      xteLimit: 30,
      ...(draft !== undefined && { draft })
    },
    NEVER,
    NOW,
    { ...DEFAULT_PLAN, maxWork: 5_000_000 }
  );
}

describe("the fairway stage", () => {
  test("a sound no square fits is passed along its charted line, each leg at its corridor", async () => {
    const chart = sound();
    // A 10 m square with the narrow corridor round it does not fit; a leg along the line does.
    expect(legStatus(chart, at(2900, 0), at(3100, 0), 10)).toBe("ok");
    const r = await planned(chart);
    expect(r.status).toBe(200);
    const body = r.body as {
      route: { coordinates: LonLat[] };
      check: { legs: { status: string; xteLimit?: number }[] };
    };
    const c = body.route.coordinates;
    expect(
      body.check.legs.every(
        (l, i) =>
          legStatus(chart, c[i] as LonLat, c[i + 1] as LonLat, (l.xteLimit ?? 30) + 10) === "ok"
      )
    ).toBe(true);
  });

  test("without the line, or with one laid out for less than the draft, there is no way", async () => {
    expect((await planned(sound(false))).status).toBe(422);
    expect((await planned(sound(), 2.5)).status).toBe(422);
  });
});

describe("lines meeting at a T", () => {
  test("a line that begins on another's leg joins it there", async () => {
    // A runs north–south past the start; B begins on A's leg, at no point of A, and runs east
    // through the sound to the destination.
    const chart: Chart = {
      ...sound(false),
      lines: [
        {
          class: "NAVLINE",
          points: [
            [0, -3000],
            [0, 3000]
          ],
          designDraft: 2.1
        },
        {
          class: "NAVLINE",
          points: [
            [0, 0],
            [6000, 0]
          ],
          designDraft: 2.1
        }
      ]
    };
    const r = await plan(
      syntheticApi(chart),
      { from: at(-300, 1000), to: at(6000, 0), departure: NOW, speed: 3, xteLimit: 30 },
      NEVER,
      NOW,
      { ...DEFAULT_PLAN, maxWork: 5_000_000 }
    );
    expect(r.status).toBe(200);
  });

  test("the stage's way turns at the T, on a leg of any length", () => {
    // A runs north–south through (22, 60), a point it does not have; B begins there. Only the
    // junction joins them: 0.6° of A meets over a hundred of the lookup's grid squares.
    for (const half of [0.02, 0.3]) {
      const a: LonLat[] = [
        [22, 60 - half],
        [22, 60 + half]
      ];
      const b: LonLat[] = [
        [22, 60],
        [22.02, 60]
      ];
      const session: Session = {
        halfWidth: 10,
        box: () => ({ status: "ok", risk: 0, flags: [] }),
        segment: () => ({ status: "ok", risk: 0, flags: [] }),
        objects: () =>
          [a, b].map((coordinates) => ({
            class: "NAVLINE",
            geometry: { type: "LineString" as const, coordinates }
          })),
        work: () => 0,
        pause: () => Promise.resolve()
      };
      const way = fairwayRoute(session, [[22, 59.99], b[1] as LonLat], {
        rule: OK_ONLY,
        reach: 1,
        exhausted: () => false
      });
      expect(way).toContainEqual([22, 60]);
    }
  });
});

describe("lines crossing at an X", () => {
  /** A session whose every box and leg passes, listing `lines` as navigation lines. */
  const open = (lines: LonLat[][]): Session => ({
    halfWidth: 10,
    box: () => ({ status: "ok", risk: 0, flags: [] }),
    segment: () => ({ status: "ok", risk: 0, flags: [] }),
    objects: () =>
      lines.map((coordinates) => ({
        class: "NAVLINE",
        geometry: { type: "LineString" as const, coordinates }
      })),
    work: () => 0,
    pause: () => Promise.resolve()
  });

  test("the stage's way turns where two lines cross at no point of either", () => {
    // A runs east through (22.01, 60), B north through it; neither has a point there.
    const a: LonLat[] = [
      [22, 60],
      [22.02, 60]
    ];
    const b: LonLat[] = [
      [22.01, 59.99],
      [22.01, 60.01]
    ];
    const way = fairwayRoute(open([a, b]), [a[0] as LonLat, b[1] as LonLat], {
      rule: OK_ONLY,
      reach: 1,
      exhausted: () => false
    });
    expect(way).toBeDefined();
    // Asked without crossings, as the main search first asks, the lines give no way.
    const plain = fairwayRoute(open([a, b]), [a[0] as LonLat, b[1] as LonLat], {
      rule: OK_ONLY,
      reach: 1,
      exhausted: () => false,
      crossed: false
    });
    expect(plain).toBeUndefined();
    const turn = (way as LonLat[])[1] as LonLat;
    expect(way).toHaveLength(3);
    expect(turn[0]).toBeCloseTo(22.01, 9);
    expect(turn[1]).toBeCloseTo(60, 9);
  });

  test("a long leg is crossed too, and lines that only pass near each other stay apart", () => {
    // A spans 0.6°, far more of the lookup's grid squares than a leg is gridded by.
    const a: LonLat[] = [
      [21.7, 60],
      [22.3, 60]
    ];
    const b: LonLat[] = [
      [22.01, 59.99],
      [22.01, 60.01]
    ];
    const ask = (lines: LonLat[][], to: LonLat) =>
      fairwayRoute(open(lines), [[21.7, 60], to], {
        rule: OK_ONLY,
        reach: 1,
        exhausted: () => false
      });
    expect(ask([a, b], [22.01, 60.01])).toBeDefined();
    // B moved 20 m north of A: no crossing, no T, so no way from A onto it.
    const apart: LonLat[] = [
      [22.01, 60.00018],
      [22.01, 60.01]
    ];
    expect(ask([a, apart], [22.01, 60.01])).toBeUndefined();
  });

  test("a plan reaches a sound whose line only crosses the line the start joins", async () => {
    // A runs north–south past the start; B crosses it at no point of either and runs east
    // through the sound to the destination. Without the crossing no way along the lines joins
    // them, and no square fits the sound.
    const chart: Chart = {
      ...sound(false),
      lines: [
        {
          class: "NAVLINE",
          points: [
            [0, -3000],
            [0, 3000]
          ],
          designDraft: 2.1
        },
        {
          class: "NAVLINE",
          points: [
            [-1000, 0],
            [6000, 0]
          ],
          designDraft: 2.1
        }
      ]
    };
    const r = await plan(
      syntheticApi(chart),
      { from: at(-300, 2500), to: at(6000, 0), departure: NOW, speed: 3, xteLimit: 30 },
      NEVER,
      NOW,
      { ...DEFAULT_PLAN, maxWork: 5_000_000 }
    );
    expect(r.status).toBe(200);
  });
});

describe("flags that describe the water", () => {
  test("do not keep an otherwise accepted unverified leg out", () => {
    const rule = { accept: ["NOT_FOR_NAVIGATION"], probability: 0.01 };
    const leg = (flags: string[]) => ({ status: "unverified" as const, risk: 0.001, flags });
    expect(passes(leg(["DREDGED", "NOT_FOR_NAVIGATION", "FAIRWAY_GAP"]), rule)).toBe(true);
    expect(passes(leg(["DREDGED"]), rule)).toBe(false);
    expect(passes(leg(["DREDGED", "UNASSESSED"]), rule)).toBe(false);
  });
});

describe("the way along the lines at the work limit", () => {
  // One line of 20 legs from a to b, every leg passing, each check one work unit.
  const points: LonLat[] = Array.from({ length: 21 }, (_, i) => [22 + i * 0.001, 60]);
  function lineSession(): { session: Session; checks: () => number } {
    let work = 0;
    const session: Session = {
      halfWidth: 10,
      box: () => ({ status: "ok", risk: 0, flags: [] }),
      segment: () => {
        work++;
        return { status: "ok", risk: 0, flags: [] };
      },
      objects: () => [{ class: "NAVLINE", geometry: { type: "LineString", coordinates: points } }],
      work: () => work,
      pause: () => Promise.resolve()
    };
    return { session, checks: () => work };
  }
  const ends: [LonLat, LonLat] = [points[0] as LonLat, points[20] as LonLat];

  test("checks no leg once the work is spent, and offers no way with legs unchecked", () => {
    const { session, checks } = lineSession();
    const way = fairwayRoute(session, ends, {
      rule: OK_ONLY,
      reach: 1,
      exhausted: () => checks() >= 5
    });
    expect([way, checks()]).toEqual([undefined, 5]);
  });

  test("within the work, is the way once every leg is checked", () => {
    const { session, checks } = lineSession();
    const way = fairwayRoute(session, ends, { rule: OK_ONLY, reach: 1, exhausted: () => false });
    expect([way?.length, checks()]).toEqual([21, 20]);
  });
});

describe("no pilotage", () => {
  // A provider that still offers the feature "pilotage" (signalk-underkeel before it went): the
  // planner never asks for it, so no GPS reading reaches a plan.
  const chart: Chart = {
    obstacles: [
      { x: 3000, y: 9000, r: 6600 },
      { x: 3000, y: -9000, r: 6600 }
    ],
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

  test("a plan asks no session or route check for it", async () => {
    const plain = syntheticApi(chart);
    const sessions: SessionParams[] = [];
    const checks: Record<string, unknown>[] = [];
    const api: PlanningApiV1 = {
      ...plain,
      features: ["objects", "pilotage"],
      session: (params, signal, job) => {
        sessions.push(params);
        return plain.session(params, signal, job);
      },
      routeCheck: (body, signal) => {
        checks.push(body as Record<string, unknown>);
        return plain.routeCheck(body, signal);
      }
    };
    const r = await plan(
      api,
      { from: at(0, 0), to: at(6000, 0), departure: NOW, speed: 3, xteLimit: 30 },
      NEVER,
      NOW,
      { ...DEFAULT_PLAN, maxWork: 5_000_000 }
    );
    expect(r.status).toBe(200);
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.every((s) => !("pilotage" in s))).toBe(true);
    expect(checks.every((c) => !("pilotage" in c))).toBe(true);
  });
});

describe("the stage's joins and rounds (planner-lines review, 2026-12-07)", () => {
  // A local plane at (21, 60), metres.
  const mLat = 111_320;
  const mLon = 111_320 * Math.cos((60 * Math.PI) / 180);
  const ll = (x: number, y: number): LonLat => [21 + x / mLon, 60 + y / mLat];
  const xyOf = (p: LonLat): [number, number] => [(p[0] - 21) * mLon, (p[1] - 60) * mLat];
  const ok = { status: "ok" as const, risk: 0, flags: [] };
  const fail = { status: "fail" as const, risk: 1, flags: ["SHOAL"] };
  const session = (lines: LonLat[][], fails: (p: LonLat, q: LonLat) => boolean): Session => ({
    halfWidth: 10,
    box: () => ok,
    segment: (p, q) => (fails(p, q) ? fail : ok),
    objects: () =>
      lines.map((coordinates) => ({
        class: "NAVLINE",
        geometry: { type: "LineString" as const, coordinates }
      })),
    work: () => 0,
    pause: () => Promise.resolve()
  });

  test("an end is joined to the nearest point of each line, so close points of one hide no other", () => {
    // Line A north–south 300 m east of the start, a point every 30 m; B 600 m west, meeting A at
    // its northern end. A wall at x = 150, y ±400 closes every join to A.
    const a: LonLat[] = [];
    for (let y = -600; y <= 3000; y += 30) {
      a.push(ll(300, y));
    }
    const b: LonLat[] = [ll(-600, -600), ll(-600, 3000), a[a.length - 1] as LonLat];
    const wall = (p: LonLat, q: LonLat): boolean => {
      const [x1, y1] = xyOf(p);
      const [x2, y2] = xyOf(q);
      if ((x1 - 150) * (x2 - 150) >= 0) {
        return false;
      }
      const y = y1 + ((150 - x1) / (x2 - x1)) * (y2 - y1);
      return y > -400 && y < 400;
    };
    for (const crossed of [false, true]) {
      const way = fairwayRoute(session([a, b], wall), [ll(0, 0), ll(300, 2400)], {
        rule: OK_ONLY,
        reach: 2000,
        exhausted: () => false,
        crossed
      });
      expect(way).toBeDefined();
    }
  });

  test("every failing leg of a round's way is closed: a line beside one that fails is found", () => {
    // Rail 1 on y = 0 fails from its second piece to its last but one; rail 2 beside it, a rung
    // every 100 m, passes whole. 58 failing pieces: past the 40 rounds that closed one each.
    const pieces = 60;
    const rail1: LonLat[] = [];
    const rail2: LonLat[] = [];
    const rungs: LonLat[][] = [];
    for (let i = 0; i <= pieces; i++) {
      rail1.push(ll(i * 100, 0));
      rail2.push(ll(i * 100, 40));
      if (i < pieces) {
        rail2.push(ll(i * 100 + 50, 55));
      }
      rungs.push([ll(i * 100, 0), ll(i * 100, 40)]);
    }
    const shoal = (p: LonLat, q: LonLat): boolean => {
      const [x1, y1] = xyOf(p);
      const [x2, y2] = xyOf(q);
      const along = Math.abs(y1) < 1 && Math.abs(y2) < 1;
      return along && Math.min(x1, x2) > 50 && Math.max(x1, x2) < pieces * 100 - 50;
    };
    const way = fairwayRoute(
      session([rail1, rail2, ...rungs], shoal),
      [ll(0, 0), ll(pieces * 100, 0)],
      { rule: OK_ONLY, reach: 1, exhausted: () => false, crossed: false }
    );
    expect(way).toBeDefined();
    const legs = (way as LonLat[]).slice(1).map((q, i) => [(way as LonLat[])[i] as LonLat, q]);
    expect(legs.some(([p, q]) => shoal(p as LonLat, q as LonLat))).toBe(false);
  });
});
