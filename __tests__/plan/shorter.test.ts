import type { LonLat } from "../../src/foundation/geo";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { SHORTER_GAIN, SHORTER_MAX_FAIL } from "../../src/plan/shorter";
import type { Chart } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * The shorter route (plan §4.4, decision 2026-12-01): beside a route that passes, the way along
 * the lines over a short stretch the check fails, its legs marked, when it is much shorter.
 * Land across x = 3000, its one gap a sound 26 m wide on y = 0 with a line through it; the sea
 * open round the land's ends, so a route that passes goes round.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-12-01T07:00:00Z");

function chart(across?: { shallow?: number; land?: number }): Chart {
  return {
    obstacles: [
      { x: 3000, y: 1513, r: 1500 },
      { x: 3000, y: -1513, r: 1500 },
      ...(across?.land !== undefined ? [{ x: 3000, y: 0, r: across.land }] : [])
    ],
    ...(across?.shallow !== undefined && { shallows: [{ x: 3000, y: 0, r: across.shallow }] }),
    lines: [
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
}

interface Leg {
  status: string;
  flags: string[];
  length: number;
}
interface Body {
  route: { coordinates: LonLat[] };
  length: number;
  check: { legs: Leg[] };
  shorter?: {
    route: { coordinates: LonLat[] };
    length: number;
    saves: number;
    failing: number;
    status: string;
    check: { legs: Leg[] };
    risk: number;
    attributions: unknown[];
  };
}

async function planned(c: Chart, shorter = true, riskBudget?: number) {
  const r = await plan(
    syntheticApi(c),
    {
      from: at(0, 0),
      to: at(6000, 0),
      departure: NOW,
      speed: 3,
      xteLimit: 30,
      shorter,
      ...(riskBudget !== undefined && { riskBudget })
    },
    NEVER,
    NOW,
    { ...DEFAULT_PLAN, maxWork: 5_000_000 }
  );
  return { status: r.status, body: r.body as Body };
}

describe("the shorter route", () => {
  test("is offered beside the route round the land, through the shallow sound, its failing legs marked", async () => {
    const { status, body } = await planned(chart({ shallow: 40 }));
    expect(status).toBe(200);
    // The plan's own route still passes every leg: it goes round.
    expect(body.check.legs.some((l) => l.status === "fail")).toBe(false);
    const s = body.shorter;
    expect(s).toBeDefined();
    if (!s) {
      return;
    }
    expect(s.saves).toBeGreaterThanOrEqual(SHORTER_GAIN);
    expect(s.length).toBeCloseTo(body.length - s.saves, 0);
    expect(s.status).toBe("fail");
    expect(s.failing).toBeGreaterThan(0);
    expect(s.failing).toBeLessThanOrEqual(SHORTER_MAX_FAIL);
    // The legs that fail are the route check's, over the shallows alone: never land.
    const failing = s.check.legs.filter((l) => l.status === "fail");
    expect(failing.length).toBeGreaterThan(0);
    expect(failing.every((l) => !l.flags.includes("LAND"))).toBe(true);
    expect(failing.reduce((sum, l) => sum + l.length, 0)).toBeCloseTo(s.failing, 6);
  });

  test("does not change the plan's own route", async () => {
    const asked = await planned(chart({ shallow: 40 }));
    const not = await planned(chart({ shallow: 40 }), false);
    expect(not.body.shorter).toBeUndefined();
    expect(asked.body.route.coordinates).toEqual(not.body.route.coordinates);
  });

  test("is never offered over land, nor over more failing water than it may cross", async () => {
    expect((await planned(chart({ land: 40 }))).body.shorter).toBeUndefined();
    expect((await planned(chart({ shallow: 400 }))).body.shorter).toBeUndefined();
  });

  test("crosses a gap between two lines' ends, as lines drawn from fairway areas leave one", async () => {
    // The line stops 60 m short of the sound on each side, as the areas round a harbour passage do.
    const gapped: Chart = {
      ...chart({ shallow: 40 }),
      lines: [
        {
          class: "NAVLINE",
          points: [
            [0, 0],
            [2940, 0]
          ],
          designDraft: 2.1
        },
        {
          class: "NAVLINE",
          points: [
            [3060, 0],
            [6000, 0]
          ],
          designDraft: 2.1
        }
      ]
    };
    const s = (await planned(gapped)).body.shorter;
    expect(s).toBeDefined();
    expect(s?.status).toBe("fail");
    expect(s?.failing).toBeLessThanOrEqual(SHORTER_MAX_FAIL);
  });

  test("carries its own credits and is refused over the request's risk budget", async () => {
    const offered = (await planned(chart({ shallow: 40 }))).body.shorter;
    expect(Array.isArray(offered?.attributions)).toBe(true);
    const risk = offered?.risk ?? 0;
    expect(risk).toBeGreaterThan(0);
    // A budget below its risk: the plan's own route, which passes, stands alone.
    const tight = await planned(chart({ shallow: 40 }), true, risk / 2);
    expect(tight.status).toBe(200);
    expect(tight.body.shorter).toBeUndefined();
  });

  test("is not offered where the way along the lines passes", async () => {
    // The sound open: the plan's own route takes it.
    expect((await planned(chart())).body.shorter).toBeUndefined();
  });
});
