import type { LonLat } from "../../src/foundation/geo";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import type { Session } from "../../src/oracle/contract";
import * as marked from "../../src/plan/marked-lines";
import { mayBeShorter, SHORTER_GAIN, SHORTER_MAX_FAIL, shorterRoute } from "../../src/plan/shorter";
import { OK_ONLY } from "../../src/search/passes";
import * as pulling from "../../src/search/pull";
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
  work: number;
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

  test("its search's work counts in the reply's work", async () => {
    const asked = await planned(chart({ shallow: 40 }));
    const not = await planned(chart({ shallow: 40 }), false);
    expect(asked.body.shorter).toBeDefined();
    expect(asked.body.work).toBeGreaterThan(not.body.work);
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

  test("is never offered from a search the work limit cut short, finding or straightening it", async () => {
    // The shorter route alone, beside a passing route 9 km long. The work its session reports
    // is the chart's, plus `extra`: the synthetic chart counts none for straightening, so work
    // spent there is added when the straightening first pulls.
    const api = syntheticApi(chart({ shallow: 40 }));
    const session = api.session.bind(api);
    let extra = 0;
    api.session = (params, signal, job) =>
      session(params, signal, (s) =>
        job(Object.assign(Object.create(s) as Session, { work: () => s.work() + extra }))
      );
    let found = 0;
    const realMarked = marked.markedFairway;
    const markedSpy = jest.spyOn(marked, "markedFairway").mockImplementation((s, ends, c) => {
      const m = realMarked(s, ends, c);
      found = s.work();
      return m;
    });
    let pullWork = 0;
    const realPull = pulling.pull;
    const pullSpy = jest.spyOn(pulling, "pull").mockImplementation((...args) => {
      extra = pullWork;
      return realPull(...args);
    });
    const offer = (maxWork: number) =>
      shorterRoute(
        api,
        {
          from: at(0, 0),
          to: at(6000, 0),
          length: 9000,
          params: { departure: NOW, until: NOW + 3_600_000, speed: 3, xteLimit: 30 },
          proof: { departure: NOW, speed: 3 },
          rule: OK_ONLY,
          opts: { ...DEFAULT_PLAN, maxWork }
        },
        NEVER
      ).then((r) => r.shorter);
    const MAX = 5_000_000;
    try {
      expect(await offer(MAX)).toBeDefined();
      expect(found).toBeGreaterThan(0);
      // Cut short while it finds the way along the lines: no offer.
      expect(await offer(Math.floor(found / 2))).toBeUndefined();
      // The way found, then the work spent while it is straightened: no offer.
      pullWork = MAX;
      extra = 0;
      expect(await offer(MAX)).toBeUndefined();
      expect(pullSpy).toHaveBeenCalled();
    } finally {
      markedSpy.mockRestore();
      pullSpy.mockRestore();
    }
  });

  test("is not offered where the way along the lines passes", async () => {
    // The sound open: the plan's own route takes it.
    expect((await planned(chart())).body.shorter).toBeUndefined();
  });

  test("is not looked for beside a route no way can be enough shorter than", async () => {
    // Through the open sound the route is the straight line: no way saves SHORTER_GAIN on it.
    const markedSpy = jest.spyOn(marked, "markedFairway");
    try {
      const asked = await planned(chart());
      const not = await planned(chart(), false);
      expect(markedSpy).not.toHaveBeenCalled();
      expect(asked.body.work).toBe(not.body.work);
    } finally {
      markedSpy.mockRestore();
    }
  });

  test("a way may save enough only where the route is longer than the straight line by the gain, less a slack", () => {
    const [a, b] = [at(0, 0), at(10_000, 0)];
    // The gain on a 12 km route is 1 200 m: 10 800 m is reachable from a 10 km line.
    expect(mayBeShorter(a, b, 12_000)).toBe(true);
    // On 10.5 km, 1 050 m: 9 450 m is below the line less 1 % and 300 m.
    expect(mayBeShorter(a, b, 10_500)).toBe(false);
    expect(mayBeShorter(a, b, 10_700)).toBe(true);
  });
});
