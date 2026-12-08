import type { LonLat } from "../../src/foundation/geo";
import * as narrows from "../../src/plan/narrows";
import { DEFAULT_PLAN } from "../../src/plan/options";
import type { PlanOptions } from "../../src/plan/options";
import * as look from "../../src/plan/second-look";
import * as search from "../../src/plan/search";
import { NO_WAY, WORK_LIMIT } from "../../src/plan/search";
import type { Part, Stage, Staged } from "../../src/plan/stages";
import { stages } from "../../src/plan/stages";
import { OK_ONLY } from "../../src/search/passes";
import type { Chart, Circle, Synthetic } from "../helpers/synthetic-oracle";
import { at, legStatus, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * How the stages of one plan hand on to each other (`plan/stages.ts`, plan §4.1): the harbour
 * stage's handovers, the joint, the last resort, the second look, the work they share.
 * Scenarios of the planner-flow review, 2026-12-07.
 */

const NOW = Date.parse("2026-12-07T07:00:00Z");
const NEVER = new AbortController().signal;

function stage(chart: Chart, fallback: boolean, opts: Partial<PlanOptions> = {}): Stage {
  return {
    api: syntheticApi(chart),
    params: { departure: NOW, until: NOW + 3_600_000, speed: 3 },
    signal: new AbortController().signal,
    opts: { ...DEFAULT_PLAN, ...opts },
    rule: OK_ONLY,
    fallback
  };
}

/** A quay at (0, 0) under land just north of it. */
const QUAY: Circle = { x: 0, y: 52, r: 45 };

/** A shallow bar 240 m east of the quay, 1.4 km long north to south, open round both ends. */
const bar = (): Circle[] =>
  Array.from({ length: 36 }, (_, i) => ({ x: 240, y: -700 + i * 40, r: 30 }));

/** Whether every leg of `p` passes at its own corridor (xte + the 10 m buffer). */
const passes = (chart: Chart, p: Part): boolean =>
  p.coordinates
    .slice(1)
    .every(
      (b, i) => legStatus(chart, p.coordinates[i] as LonLat, b, (p.xteLimit ?? 30) + 10) === "ok"
    );

const partsOf = (r: Staged): Part[] => {
  if (!r.ok) {
    throw new Error("error" in r ? r.error : r.refusal.reason);
  }
  return r.parts;
};

afterEach(() => jest.restoreAllMocks());

describe("the harbour stage's handovers", () => {
  test("with the fallback asked for, a handover reached strictly stands before a fallback way to a nearer one", async () => {
    // The way round the bar's north end passes; a way straight across it to the nearest
    // handover is the fallback's.
    const chart: Chart = { obstacles: [QUAY], shallows: bar() };
    const strict = partsOf(await stages(stage(chart, false), at(6000, 0), at(0, 0)));
    const asked = partsOf(await stages(stage(chart, true), at(6000, 0), at(0, 0)));
    expect(asked.filter((p) => p.fallback !== undefined)).toEqual([]);
    expect(asked).toEqual(strict);
  });
});

describe("the joint of a fallback route with its harbour part", () => {
  test("a failing leg the harbour part takes over is marked fallback with it", async () => {
    // The quay inside a closed ring of shallows 420 m out: the way out must cross the ring.
    const ring = Array.from({ length: 66 }, (_, k) => ({
      x: 420 * Math.cos((k / 66) * 2 * Math.PI),
      y: 420 * Math.sin((k / 66) * 2 * Math.PI),
      r: 30
    }));
    const chart: Chart = { obstacles: [QUAY], shallows: ring };
    const parts = partsOf(await stages(stage(chart, true), at(5000, 300), at(0, 0)));
    // Every part with a failing leg says it is the fallback's.
    const unmarked = parts.filter((p) => p.fallback === undefined && !passes(chart, p));
    expect(unmarked).toEqual([]);
    expect(parts.some((p) => p.fallback !== undefined)).toBe(true);
  });
});

describe("the last resort", () => {
  const direct = { status: "fail" as const, risk: 0, flags: [] };
  const stuckAtEnd = {
    ok: true as const,
    value: {
      ok: false as const,
      reason: NO_WAY,
      direct,
      squares: 3,
      unverified: 0,
      work: 100,
      stuck: { end: [at(300, 0)] }
    }
  };
  const whole = {
    ok: true as const,
    value: { ok: true as const, coordinates: [at(0, 0), at(1000, 0)], direct, squares: 5, work: 50 }
  };

  test("after a harbour stage that ran out of work: the work limit, no fallback route", async () => {
    const main = jest
      .spyOn(narrows, "mainSearch")
      .mockResolvedValueOnce(stuckAtEnd)
      .mockResolvedValueOnce(whole);
    // The harbour stage's search stops at its share of the work, with work left over; a search
    // after it would find a way.
    const refused = { ok: false as const, reason: WORK_LIMIT, direct, squares: 1, unverified: 0 };
    jest
      .spyOn(search, "searchRoute")
      .mockResolvedValueOnce({ ...refused, work: 0 })
      .mockResolvedValueOnce({ ...whole.value, work: 0 });
    const r = await stages(stage({ obstacles: [] }, true), at(0, 0), at(1000, 0));
    expect(r.ok === false && "refusal" in r && r.refusal.reason).toBe(WORK_LIMIT);
    expect(main).toHaveBeenCalledTimes(1);
  });

  test("after a harbour stage with no way out: the whole trip at the request's corridor, no harbour stage", async () => {
    const main = jest.spyOn(narrows, "mainSearch").mockResolvedValueOnce(stuckAtEnd);
    // Land all round the handover: the harbour stage finds no way to it.
    const st = stage({ obstacles: [{ x: 300, y: 0, r: 200 }] }, true);
    const r = await stages(st, at(0, 0), at(1000, 0), 30);
    expect(r.ok).toBe(true);
    expect(main).toHaveBeenCalledTimes(1);
    // The last session the request's: the harbour corridor's (xte 0) cost the Miami Beach Marina
    // trial 35 M work against 6 M.
    expect((st.api as Synthetic).sessions.at(-1)).toEqual(st.params);
  });
});

describe("the second look", () => {
  test("is not run on a route priced by risk or by lines: its parts do not carry that price", async () => {
    const spy = jest.spyOn(look, "secondLook");
    const chart: Chart = { obstacles: [{ x: 1000, y: 0, r: 200 }] };
    for (const opts of [{ riskWeight: 1 }, { preferLines: true }]) {
      await stages(stage(chart, false, opts), at(0, 0), at(2000, 0));
    }
    expect(spy).not.toHaveBeenCalled();
    await stages(stage(chart, false), at(0, 0), at(2000, 0));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("a look that runs short of work leaves the route found: the plan is not refused for it", async () => {
    // An islet at 3 km, a wall 1 km before the destination: the look from the far end runs.
    const wall = Array.from({ length: 21 }, (_, i) => ({ x: 8000, y: -2500 + i * 250, r: 160 }));
    const land: Circle[] = [{ x: 3000, y: 0, r: 400 }, ...wall];
    const chart: Chart = { obstacles: land };
    const r = await stages(stage(chart, false, { maxWork: 1_200_000 }), at(0, 0), at(9000, 0));
    expect(r.ok).toBe(true);
    expect(r.ok && r.work).toBeLessThanOrEqual(1_200_000);
  });
});

describe("a search stuck at an end with the way along the lines in hand", () => {
  const direct = { status: "fail" as const, risk: 0, flags: [] };
  // The lines' way from (0, 0) to the quay at (1000, 0) bends 300 m north: 1166 m.
  const lines = {
    ok: true as const,
    coordinates: [at(0, 0), at(500, 300), at(1000, 0)],
    direct,
    squares: 2,
    work: 0
  };
  const stuck = {
    ok: true as const,
    value: {
      ok: false as const,
      reason: NO_WAY,
      direct,
      squares: 3,
      unverified: 0,
      work: 100,
      stuck: { end: [at(900, 0)] },
      lines
    }
  };
  const route = (c: LonLat[]) => ({
    ok: true as const,
    value: { ok: true as const, coordinates: c, direct, squares: 4, work: 100 }
  });

  test("the harbour stage runs, bounded by the lines' way, and its cheaper way stands", async () => {
    // Lines bending 1500 m north: 3162 m, dearer than the harbour way with its entry.
    const far = { ...lines, coordinates: [at(0, 0), at(500, 1500), at(1000, 0)] };
    const main = jest
      .spyOn(narrows, "mainSearch")
      .mockResolvedValueOnce({ ...stuck, value: { ...stuck.value, lines: far } })
      .mockResolvedValueOnce(route([at(0, 0), at(900, 0)]));
    const parts = partsOf(await stages(stage({ obstacles: [] }, false), at(0, 0), at(1000, 0)));
    expect(parts.some((p) => p.kind === "harbour")).toBe(true);
    const [, , opts] = main.mock.calls[1] ?? [];
    expect(opts?.lengthBound).toBeCloseTo(3162, -1);
  });

  test("a harbour way shorter but dearer by its entry into narrow water leaves the lines' way", async () => {
    // 1000 m with a harbour part entered at narrowEntry 300 m, against the lines' 1166 m in the
    // open (`choice.ts`, 2026-12-08); by length alone the harbour way stood.
    jest
      .spyOn(narrows, "mainSearch")
      .mockResolvedValueOnce(stuck)
      .mockResolvedValueOnce(route([at(0, 0), at(900, 0)]));
    const parts = partsOf(await stages(stage({ obstacles: [] }, false), at(0, 0), at(1000, 0)));
    expect(parts.map((p) => p.coordinates)).toEqual([lines.coordinates]);
  });

  test("the lines' way stands when the harbour stage's way is longer", async () => {
    jest
      .spyOn(narrows, "mainSearch")
      .mockResolvedValueOnce(stuck)
      .mockResolvedValueOnce(route([at(0, 0), at(450, 600), at(900, 0)]));
    const parts = partsOf(await stages(stage({ obstacles: [] }, false), at(0, 0), at(1000, 0)));
    expect(parts.map((p) => p.coordinates)).toEqual([lines.coordinates]);
  });

  test("the lines' way stands when the harbour stage finds no way out", async () => {
    jest.spyOn(narrows, "mainSearch").mockResolvedValueOnce(stuck);
    // Land all round the handover.
    const chart: Chart = { obstacles: [{ x: 900, y: 0, r: 60 }] };
    const parts = partsOf(await stages(stage(chart, false), at(0, 0), at(1000, 0)));
    expect(parts.map((p) => p.coordinates)).toEqual([lines.coordinates]);
  });
});

describe("a search bounded by a route in hand", () => {
  test("finding none shorter says so, and runs no fallback search", async () => {
    // A land wall across x = 2500, its one gap shallow: the way that passes runs round the wall,
    // far longer than the bound; the fallback's way across the gap is under it.
    const wall: Circle[] = Array.from({ length: 61 }, (_, i) => ({
      x: 2500,
      y: -6000 + i * 200,
      r: 110
    })).filter((c) => Math.abs(c.y) > 300);
    const chart: Chart = { obstacles: wall, shallows: [{ x: 2500, y: 0, r: 300 }] };
    const api = syntheticApi(chart);
    const opts = { ...DEFAULT_PLAN, lengthBound: 6000 };
    const r = await api.session({ departure: NOW, until: NOW + 3_600_000, speed: 3 }, NEVER, (s) =>
      search.searchRoute(s, at(0, 0), at(5000, 0), opts, OK_ONLY, true)
    );
    expect(r.ok && r.value.ok === false && r.value.reason).toBe(search.BOUNDED);
  });
});
