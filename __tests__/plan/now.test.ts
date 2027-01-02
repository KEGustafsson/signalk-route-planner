import type { Staged } from "../../src/plan/stages";
import { stages } from "../../src/plan/stages";
import { WORK_LIMIT } from "../../src/plan/search";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { lookedCloser } from "../../src/plan/closer";
import { nowStages } from "../../src/plan/now";

/**
 * The searches at the boat's own timing after a fallback route (plan §4.3, R3d): a fallback is
 * the last resort, so a strict search cut short answers with its reason, never the fallback.
 */

jest.mock("../../src/plan/stages", () => ({ stages: jest.fn() }));
// The fallback's route looked at closer: as it was found, unless a test says otherwise.
jest.mock("../../src/plan/closer", () => ({
  lookedCloser: jest.fn((_st: unknown, found: unknown) => Promise.resolve(found))
}));
// The check of a route at its own timing, as each test answers it.
const mockOwn = jest.fn();
// Some water the first search met could pass at another time.
jest.mock("../../src/plan/timing", () => {
  const actual =
    jest.requireActual<typeof import("../../src/plan/timing")>("../../src/plan/timing");
  return {
    ...actual,
    newMet: () => ({ ...actual.newMet(), waterBound: 1 }),
    passesAtOwnTiming: (...args: unknown[]): unknown => mockOwn(...args)
  };
});

const staged = stages as jest.MockedFunction<typeof stages>;
const looked = lookedCloser as jest.MockedFunction<typeof lookedCloser>;
const direct = { status: "fail", flags: [] } as unknown as Extract<Staged, { ok: true }>["direct"];
const fallbackRoute: Staged = {
  ok: true,
  parts: [
    {
      kind: "route",
      coordinates: [
        [22, 60],
        [22.05, 60]
      ],
      fallback: "no route passes the check"
    }
  ],
  direct,
  work: 1000,
  squares: 10
};
const strictRoute: Staged = {
  ok: true,
  parts: [
    {
      kind: "route",
      coordinates: [
        [22, 60],
        [22.05, 60]
      ]
    }
  ],
  direct,
  work: 500,
  squares: 5
};
const refused = (reason: string): Staged => ({
  ok: false,
  refusal: { ok: false, reason, direct, squares: 3, unverified: 0, work: 400 },
  direct,
  work: 400
});

const st = {
  api: { version: 1, provider: "stub" },
  opts: { ...DEFAULT_PLAN, maxWork: 1_000_000 },
  fallback: true
} as unknown as Parameters<typeof nowStages>[0];
const trip = {
  from: [22, 60] as [number, number],
  to: [22.05, 60] as [number, number],
  departure: 0,
  speed: 3
};
const HOUR = 3_600_000;

describe("after a fallback route, the searches at the boat's timing", () => {
  beforeEach(() => {
    staged.mockReset();
    looked.mockClear();
  });

  test("offer the route that passes at the boat's timing, holding then", async () => {
    staged.mockResolvedValueOnce(fallbackRoute).mockResolvedValueOnce(strictRoute);
    const r = await nowStages(st, trip, HOUR);
    expect(r).toMatchObject({ found: { ok: true }, holds: "now" });
    expect("parts" in r.found && r.found.parts[0]?.fallback).toBeUndefined();
    // The strict search ran with fallback off.
    expect(staged.mock.calls[1]?.[0]).toMatchObject({ fallback: false });
  });

  test("cut short by the work limit, answer with that reason, not the fallback", async () => {
    staged.mockResolvedValueOnce(fallbackRoute).mockResolvedValueOnce(refused(WORK_LIMIT));
    const r = await nowStages(st, trip, HOUR);
    expect("refusal" in r.found && r.found.refusal.reason).toBe(WORK_LIMIT);
    expect(looked).not.toHaveBeenCalled();
  });

  test("failing with an error, answer with the error", async () => {
    staged
      .mockResolvedValueOnce(fallbackRoute)
      .mockResolvedValueOnce({ ok: false, status: 503, error: "underkeel went away" });
    const r = await nowStages(st, trip, HOUR);
    expect(r.found).toMatchObject({ status: 503 });
  });

  test("finding no route, offer the fallback, holding only at its departure", async () => {
    staged.mockResolvedValue(refused("no route passes the check"));
    staged.mockResolvedValueOnce(fallbackRoute);
    const r = await nowStages(st, trip, HOUR);
    expect(r.holds).toBe("now");
    expect("parts" in r.found && r.found.parts[0]?.fallback).toBeDefined();
  });

  test("finding none, leave the closer look at the fallback's route what work is left", async () => {
    staged.mockResolvedValue(refused("no route passes the check"));
    staged.mockResolvedValueOnce(fallbackRoute);
    looked.mockResolvedValueOnce(strictRoute);
    const r = await nowStages(st, trip, HOUR);
    // After every other search, the strict one's work counted.
    expect(looked.mock.calls.map(([, found]) => found.work)).toEqual([1400]);
    // The way it finds passes at any time of the trip.
    expect(r).toMatchObject({ found: strictRoute, holds: "trip" });
  });

  test("do not run for a trip that may wait: its route is the gate's to time, as found", async () => {
    staged.mockResolvedValueOnce(fallbackRoute);
    const r = await nowStages(st, { ...trip, latestDeparture: HOUR }, HOUR);
    expect(r).toMatchObject({ found: fallbackRoute, holds: "now" });
    expect(staged).toHaveBeenCalledTimes(1);
    expect(looked).not.toHaveBeenCalled();
  });
});

describe("a route longer than its reach, checked at its own timing", () => {
  beforeEach(() => {
    staged.mockReset();
    mockOwn.mockReset();
  });

  // 22 km round, longer than the reach and the trip's (10.8 km at 3 m/s over the hour).
  const roundabout: Staged = {
    ...strictRoute,
    parts: [
      {
        kind: "route",
        coordinates: [
          [22, 60],
          [22.1, 60.1],
          [22.05, 60]
        ]
      }
    ]
  };
  const MAX = st.opts.maxWork;
  /** After the fallback, the round route unbounded and none bounded: 1 900 of the work. */
  const ladder = (): void => {
    staged
      .mockResolvedValueOnce(fallbackRoute)
      .mockResolvedValueOnce(roundabout)
      .mockResolvedValue(refused("no route passes the check"));
  };
  const checked = (passes: boolean, work: number) => ({
    ok: true,
    value: { passes, parts: roundabout.ok ? roundabout.parts : [], work }
  });
  const reasonOf = (found: Staged): string | undefined =>
    "refusal" in found ? found.refusal.reason : undefined;

  test.each([
    // Below the limit, the check's answer stands: a route that passes, or the fallback.
    ["passes within the work", checked(true, 1000), "route"],
    ["fails within the work", checked(false, 1000), "fallback"],
    // At the limit, the work limit: neither a route found on its last work nor the fallback.
    ["passes past the work", checked(true, MAX - 1900 + 10), WORK_LIMIT],
    ["is cut short by the work", checked(false, MAX - 1900), WORK_LIMIT]
  ])("that %s", async (_name, answer, outcome) => {
    ladder();
    mockOwn.mockResolvedValueOnce(answer);
    const r = await nowStages(st, trip, HOUR);
    expect(mockOwn).toHaveBeenCalledTimes(1);
    const found = r.found;
    const got =
      "parts" in found
        ? found.parts.some((p) => p.fallback !== undefined)
          ? "fallback"
          : "route"
        : reasonOf(found);
    expect(got).toBe(outcome);
  });
});
