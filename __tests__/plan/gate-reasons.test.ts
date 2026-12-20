import type { PlanningApiV1, Reply } from "../../src/oracle/contract";
import P = require("../../public/planner-shared.js");
import * as waitsModule from "../../src/plan/waits";
import { nowStages } from "../../src/plan/now";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { NO_WAY, WORK_LIMIT } from "../../src/plan/search";
import type { Staged } from "../../src/plan/stages";
import * as gateModule from "../../src/plan/gate";
import { WORK } from "../../src/plan/gate";
import { newMet } from "../../src/plan/timing";
import { scheduleWithWaits } from "../../src/plan/waits";
import { OK_ONLY } from "../../src/search/passes";
import type { Chart } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * The tide gate says why it timed nothing (plan §4.3, invariant 5): a search for the route to
 * time that is cut short or fails answers that, and timing that does not finish answers with
 * its reason alone, never a route, as waiting on the way does.
 */

jest.mock("../../src/plan/now", () => {
  const actual = jest.requireActual<typeof import("../../src/plan/now")>("../../src/plan/now");
  return { ...actual, nowStages: jest.fn() };
});

const staged = nowStages as jest.MockedFunction<typeof nowStages>;
const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");
const HOUR = 3_600_000;
const direct = { status: "fail", risk: 0.9, flags: [] } as const;
type Refusal = Extract<Staged, { refusal: unknown }>;
const refused = (reason: string, work = 400): Staged => ({
  ok: false,
  refusal: { ok: false, reason, direct: { ...direct, flags: [] }, squares: 3, unverified: 0, work },
  direct: { ...direct, flags: [] },
  work
});

/** A bar across the straight line that needs 1 m; the tide falls below it at once. */
const chart: Chart = {
  obstacles: [],
  tidal: [{ x: 2500, y: 0, r: 200, needs: 1 }],
  tide: () => 0
};
const input = {
  from: at(0, 0),
  to: at(5000, 0),
  departure: NOW,
  latestDeparture: NOW + 6 * HOUR,
  narrows: false,
  speed: 3
};
const MAX = 1_000_000;
const opts = { ...DEFAULT_PLAN, maxWork: MAX };

interface Body {
  reason?: string;
  gate?: { reason?: string };
  route?: unknown;
  errors?: string[];
}

describe("the gate names why it timed nothing", () => {
  beforeEach(() => staged.mockReset());

  test("the fallback's search for a route to time, cut short, answers the work limit with gate.reason", async () => {
    staged
      .mockResolvedValueOnce({ found: refused(NO_WAY), holds: "trip", met: newMet() })
      .mockResolvedValueOnce({ found: refused(WORK_LIMIT, 600), holds: "trip", met: newMet() });
    const r = await plan(syntheticApi(chart), input, NEVER, NOW, opts);
    expect(r.status).toBe(422);
    expect((r.body as Body).gate?.reason).toBe(WORK_LIMIT);
  });

  test("the fallback's search cut by the harbour allowance names the end it was cut at", async () => {
    // The first plan refused for its own reason; the gate's fallback plan, on what the request's
    // allowance left, was cut at the start.
    const end = "no water the route check passes within 500 m of the start (LAND)";
    const cut: Staged = {
      ok: false,
      refusal: { ...(refused(WORK_LIMIT, 600) as Refusal).refusal, endReason: end },
      direct: { ...direct, flags: [] },
      work: 600
    };
    staged
      .mockResolvedValueOnce({ found: refused(NO_WAY), holds: "trip", met: newMet() })
      .mockResolvedValueOnce({ found: cut, holds: "trip", met: newMet() });
    const r = await plan(syntheticApi(chart), input, NEVER, NOW, opts);
    const body = r.body as Body & { gate?: { endReason?: unknown } };
    expect(r.status).toBe(422);
    expect(body.reason).toBe(NO_WAY);
    expect(body.gate?.reason).toBe(end);
    expect(body.gate?.endReason).toBeUndefined();
  });

  test("the fallback's search failing answers the planning API's error", async () => {
    staged
      .mockResolvedValueOnce({ found: refused(NO_WAY), holds: "trip", met: newMet() })
      .mockResolvedValueOnce({
        found: { ok: false, status: 503, error: "gone" },
        holds: "trip",
        met: newMet()
      });
    const r = await plan(syntheticApi(chart), input, NEVER, NOW, opts);
    expect(r).toEqual({ status: 503, body: { errors: ["gone"] } });
  });

  test("with no work left for it, the work limit with gate.reason", async () => {
    staged.mockResolvedValueOnce({ found: refused(NO_WAY, MAX), holds: "trip", met: newMet() });
    const r = await plan(syntheticApi(chart), input, NEVER, NOW, opts);
    expect((r.body as Body).gate?.reason).toBe(WORK_LIMIT);
  });

  test("timing a fallback route that runs out of work answers with its reason, not the route", async () => {
    const route: Staged = {
      ok: true,
      parts: [{ kind: "route", coordinates: [at(0, 0), at(5000, 0)], fallback: NO_WAY }],
      direct: { ...direct, flags: [] },
      // The timing's budget: one query.
      work: MAX - 1,
      squares: 1
    };
    staged.mockResolvedValueOnce({ found: route, holds: "now", met: newMet() });
    const r = await plan(syntheticApi(chart), { ...input, fallback: true }, NEVER, NOW, opts);
    expect(r.status).toBe(422);
    const body = r.body as Body;
    expect(body.route).toBeUndefined();
    expect(body.reason).toBe(WORK);
    expect(body.gate?.reason).toBe(WORK);
  });
});

describe("the plan leaving now, cut short or failed, answers that alone", () => {
  beforeEach(() => staged.mockReset());
  const fallen: Staged = {
    ok: true,
    parts: [{ kind: "route", coordinates: [at(0, 0), at(5000, 0)], fallback: NO_WAY }],
    direct: { ...direct, flags: [] },
    work: 400,
    squares: 1
  };

  test("at the work limit: the reason, never the first plan's fallback route", async () => {
    // Asked with fallback, the first plan offers the fallback route; the bar never opens, so the
    // timing finds no departure and the plan leaving now runs, and runs out of work.
    staged
      .mockResolvedValueOnce({ found: fallen, holds: "now", met: newMet() })
      .mockResolvedValueOnce({ found: refused(WORK_LIMIT, 600), holds: "trip", met: newMet() });
    const r = await plan(syntheticApi(chart), { ...input, fallback: true }, NEVER, NOW, opts);
    const body = r.body as Body;
    expect({ status: r.status, route: body.route, reason: body.reason }).toEqual({
      status: 422,
      route: undefined,
      reason: WORK_LIMIT
    });
    expect(body.gate?.reason).toBe(WORK_LIMIT);
  });

  test("cut short by the harbour allowance: never the first plan's fallback route", async () => {
    // As at the work limit, the plan leaving now refused for want of work; here its handover
    // lookup was cut by the harbour allowance, and the refusal carries the end's own reason.
    const cut: Staged = {
      ok: false,
      refusal: {
        ok: false,
        reason: WORK_LIMIT,
        endReason: "no water the route check passes within 500 m of the start (LAND)",
        direct: { ...direct, flags: [] },
        squares: 3,
        unverified: 0,
        work: 600
      },
      direct: { ...direct, flags: [] },
      work: 600
    };
    staged
      .mockResolvedValueOnce({ found: fallen, holds: "now", met: newMet() })
      .mockResolvedValueOnce({ found: cut, holds: "trip", met: newMet() });
    const r = await plan(syntheticApi(chart), { ...input, fallback: true }, NEVER, NOW, opts);
    const body = r.body as Body & { endReason?: unknown };
    expect({ status: r.status, route: body.route }).toEqual({ status: 422, route: undefined });
    // The gate decides on the work limit; the reply and its gate state the end's reason.
    const end = "no water the route check passes within 500 m of the start (LAND)";
    expect(body.reason).toBe(end);
    expect(body.gate?.reason).toBe(end);
    expect(body.endReason).toBeUndefined();
  });

  test("with no work left for it: the work limit, never the fallback route", async () => {
    // The timing finds no departure on the last of the work.
    const timed = jest
      .spyOn(gateModule, "timeDeparture")
      .mockResolvedValueOnce({ ok: false, reason: "no departure", work: MAX - fallen.work });
    staged.mockResolvedValueOnce({ found: fallen, holds: "now", met: newMet() });
    const r = await plan(syntheticApi(chart), { ...input, fallback: true }, NEVER, NOW, opts);
    timed.mockRestore();
    const body = r.body as Body;
    expect({ status: r.status, route: body.route, reason: body.reason }).toEqual({
      status: 422,
      route: undefined,
      reason: WORK_LIMIT
    });
    expect(staged).toHaveBeenCalledTimes(1);
  });

  test("failed by the planning API: its error", async () => {
    staged
      .mockResolvedValueOnce({ found: fallen, holds: "now", met: newMet() })
      .mockResolvedValueOnce({
        found: { ok: false, status: 503, error: "gone" },
        holds: "trip",
        met: newMet()
      });
    const r = await plan(syntheticApi(chart), { ...input, fallback: true }, NEVER, NOW, opts);
    expect(r).toEqual({ status: 503, body: { errors: ["gone"] } });
  });
});

describe("the provider's own 422 is no refusal of the trip (decided 2026-12-09)", () => {
  beforeEach(() => staged.mockReset());
  // signalk-underkeel answers a session 422 when no draft is configured: the planner did not
  // get to look at the trip, so the plan answers 503 with the error, which the panel shows as
  // "Not planned", never as "No route" with the lowest-risk route offered.
  const DRAFTLESS = "vessel draft not configured";
  const draftless = (): PlanningApiV1 => ({
    ...syntheticApi(chart),
    session: () => Promise.resolve({ ok: false as const, status: 422, error: DRAFTLESS })
  });
  const { latestDeparture: _, ...leavingNow } = input;
  const route: Staged = {
    ok: true,
    parts: [{ kind: "route", coordinates: [at(0, 0), at(5000, 0)], fallback: NO_WAY }],
    direct: { ...direct, flags: [] },
    work: 400,
    squares: 1
  };

  test("in the search", async () => {
    staged.mockResolvedValueOnce({
      found: { ok: false, status: 422, error: DRAFTLESS },
      holds: "trip",
      met: newMet()
    });
    const r = await plan(draftless(), leavingNow, NEVER, NOW, opts);
    expect(r).toEqual({ status: 503, body: { errors: [DRAFTLESS] } });
  });

  test("in the route check", async () => {
    staged.mockResolvedValueOnce({
      found: { ...route, parts: [{ ...route.parts[0]!, fallback: undefined }] },
      holds: "trip",
      met: newMet()
    });
    const api: PlanningApiV1 = {
      ...syntheticApi(chart),
      routeCheck: () => Promise.resolve({ status: 422, body: { errors: [DRAFTLESS] } })
    };
    const r = await plan(api, leavingNow, NEVER, NOW, opts);
    expect(r).toEqual({ status: 503, body: { errors: [DRAFTLESS] } });
  });

  test("in the tide gate's timing", async () => {
    staged.mockResolvedValueOnce({ found: route, holds: "now", met: newMet() });
    const r = await plan(draftless(), { ...input, fallback: true }, NEVER, NOW, opts);
    expect(r).toEqual({ status: 503, body: { errors: [DRAFTLESS], work: route.work } });
  });

  test("in the wait on the way", async () => {
    const timed = jest
      .spyOn(gateModule, "timeDeparture")
      .mockResolvedValueOnce({ ok: false, reason: "no departure", work: 10 });
    staged.mockResolvedValueOnce({ found: route, holds: "now", met: newMet() });
    const r = await plan(
      draftless(),
      { ...input, fallback: true, waitEnRoute: true },
      NEVER,
      NOW,
      opts
    );
    timed.mockRestore();
    expect(r).toEqual({ status: 503, body: { errors: [DRAFTLESS], work: route.work + 10 } });
  });
});

describe("the gate's route failing its final check by the provider's error (decided 2026-12-09)", () => {
  beforeEach(() => staged.mockReset());
  // The bar opens two hours on: the gate times the route to then, or the wait schedule does.
  const opening: Chart = {
    obstacles: [],
    tidal: [{ x: 2500, y: 0, r: 200, needs: 1 }],
    tide: (t) => (t >= NOW + 2 * HOUR ? 2 : 0)
  };
  const marked: Staged = {
    ok: true,
    parts: [{ kind: "route", coordinates: [at(0, 0), at(5000, 0)], fallback: NO_WAY }],
    direct: { ...direct, flags: [] },
    work: 400,
    squares: 1
  };
  /** The provider: its route checks as the chart has them, but the `failAt`th answers `fail`. */
  const checking = (fail?: Reply, failAt = 2) => {
    const api = syntheticApi(opening);
    let checks = 0;
    return {
      ...api,
      routeCheck: (body: unknown, signal: AbortSignal) =>
        ++checks === failAt && fail ? Promise.resolve(fail) : api.routeCheck(body, signal)
    } satisfies PlanningApiV1;
  };
  /** The first plan: the fallback's route offered, or a refusal and then the fallback's search. */
  const first = (kind: "route" | "refusal") => {
    if (kind === "route") {
      staged.mockResolvedValueOnce({ found: marked, holds: "now", met: newMet() });
    } else {
      staged
        .mockResolvedValueOnce({ found: refused(NO_WAY), holds: "trip", met: newMet() })
        .mockResolvedValueOnce({ found: marked, holds: "now", met: newMet() });
    }
    return { ...input, fallback: kind === "route" };
  };
  /** The wait on the way, its schedule as given: the gate finds no single departure. */
  const waiting = () => {
    const timed = jest
      .spyOn(gateModule, "timeDeparture")
      .mockResolvedValueOnce({ ok: false, reason: "no departure", work: 10 });
    const scheduled = jest.spyOn(waitsModule, "scheduleWithWaits").mockResolvedValueOnce({
      ok: true,
      departure: NOW + 2 * HOUR,
      waits: [],
      parts: marked.parts,
      gated: [0],
      work: 20
    });
    return () => {
      timed.mockRestore();
      scheduled.mockRestore();
    };
  };

  test.each([
    ["timed", "route"],
    ["timed", "refusal"],
    ["waiting", "route"],
    ["waiting", "refusal"]
  ] as const)("%s, after a first %s: reached, the timed route is offered", async (how, kind) => {
    const restore = how === "waiting" ? waiting() : () => undefined;
    const asked = first(kind);
    const r = await plan(
      checking(),
      { ...asked, waitEnRoute: how === "waiting" },
      NEVER,
      NOW,
      opts
    );
    restore();
    expect({ status: r.status, departure: (r.body as { departure?: string }).departure }).toEqual({
      status: 200,
      departure: new Date(NOW + 2 * HOUR).toISOString()
    });
  });

  test.each([
    ["timed", "route", 422],
    ["timed", "route", 503],
    ["timed", "refusal", 422],
    ["timed", "refusal", 503],
    ["waiting", "route", 422],
    ["waiting", "refusal", 503]
  ] as const)(
    "%s, after a first %s, the provider answering %d: its error, never the first plan's reply",
    async (how, kind, status) => {
      const restore = how === "waiting" ? waiting() : () => undefined;
      const asked = first(kind);
      const failed = { status, body: { errors: ["vessel draft not configured"] } };
      // The first route check is the first plan's own, or the fallback's; the second, the timed
      // route's.
      const r = await plan(
        checking(failed),
        { ...asked, waitEnRoute: how === "waiting" },
        NEVER,
        NOW,
        opts
      );
      restore();
      const body = r.body as Body & { work?: number };
      expect({ status: r.status, errors: body.errors, route: body.route }).toEqual({
        status: 503,
        errors: ["vessel draft not configured"],
        route: undefined
      });
      expect(body.work).toBeGreaterThan(0);
      expect(P.offersFallback(r.status, asked)).toBe(false);
    }
  );

  test("a first plan the provider failed is answered as it is, never timed", async () => {
    staged.mockResolvedValueOnce({
      found: { ok: false, status: 503, error: "gone" },
      holds: "trip",
      met: newMet()
    });
    const r = await plan(syntheticApi(chart), input, NEVER, NOW, opts);
    expect(r).toEqual({ status: 503, body: { errors: ["gone"] } });
    expect(staged).toHaveBeenCalledTimes(1);
  });
});

describe("the gate's later searches answer from the earlier ones' verdicts", () => {
  beforeEach(() => staged.mockReset());

  test("the fallback's from the first's, leaving now from both", async () => {
    const [first, fallback, leaving] = [newMet(), newMet(), newMet()];
    const route: Staged = {
      ok: true,
      parts: [{ kind: "route", coordinates: [at(0, 0), at(5000, 0)], fallback: NO_WAY }],
      direct: { ...direct, flags: [] },
      work: 400,
      squares: 1
    };
    staged
      .mockResolvedValueOnce({ found: refused(NO_WAY), holds: "trip", met: first })
      .mockResolvedValueOnce({ found: route, holds: "now", met: fallback })
      .mockResolvedValueOnce({ found: refused(NO_WAY), holds: "trip", met: leaving });
    // The bar never opens: the timing finds no departure, and the plan leaving now runs.
    await plan(syntheticApi(chart), input, NEVER, NOW, opts);
    const reused = staged.mock.calls.map((c) => c[3]);
    expect(reused).toHaveLength(3);
    expect(reused[0]).toEqual([]);
    expect(reused[1]?.[0]).toBe(first);
    expect(reused[2]?.[0]).toBe(first);
    expect(reused[2]?.[1]).toBe(fallback);
  });
});

describe("waiting places", () => {
  test("are judged at the request's corridor", async () => {
    const api = syntheticApi({ obstacles: [] });
    await scheduleWithWaits(
      api,
      {
        departure: NOW,
        latest: NOW + HOUR,
        speed: 3,
        swing: 60,
        spacing: 500,
        reach: 1852,
        xteLimit: 12
      },
      [{ kind: "route", coordinates: [at(0, 0), at(2000, 0)], xteLimit: 12 }],
      { rule: OK_ONLY, signal: NEVER, budget: MAX }
    );
    expect(api.sessions.map((p) => p.xteLimit)).toEqual([12, 12]);
  });
});
