import type { LonLat } from "../../src/foundation/geo";
import * as handover from "../../src/plan/handover";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import type { Staged } from "../../src/plan/stages";
import type { Circle } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * The second look is optional (`stages.ts`): what it spends on handover lookups never comes off
 * the plan's harbour allowance, which the strict searches after it, the retry at the boat's own
 * timing among them, still need (CodeRabbit on PR #58).
 */

/** Set while the look plans: which lookups are the look's. */
const mockLooking = { on: false };

// The look, every time: the whole route planned again, its answer dropped.
jest.mock("../../src/plan/second-look", () => {
  const actual = jest.requireActual<typeof import("../../src/plan/second-look")>(
    "../../src/plan/second-look"
  );
  return {
    ...actual,
    secondLook: jest.fn(
      async (found: Staged, again: (a: LonLat, b: LonLat, maxWork: number) => Promise<Staged>) => {
        if ("parts" in found) {
          const first = found.parts[0]?.coordinates[0] as LonLat;
          const last = found.parts[found.parts.length - 1]?.coordinates.at(-1) as LonLat;
          mockLooking.on = true;
          try {
            await again(first, last, 1_000_000);
          } finally {
            mockLooking.on = false;
          }
        }
        return found;
      }
    )
  };
});

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");

/** A closed inlet 50 m wide along y = 0, open to the sea east of it (as in harbour.test.ts). */
function inlet(): Circle[] {
  const walls: Circle[] = [];
  for (let x = -60; x <= 600; x += 10) {
    walls.push({ x, y: 40, r: 15 }, { x, y: -40, r: 15 });
  }
  walls.push({ x: -60, y: 0, r: 40 });
  return walls;
}

test("the second look's handover lookups draw on an allowance of their own", async () => {
  const real = handover.stuckWithin;
  const charged: { look: boolean; allowance: handover.HarbourAllowance }[] = [];
  const spy = jest.spyOn(handover, "stuckWithin").mockImplementation((...args) => {
    charged.push({ look: mockLooking.on, allowance: args[6] });
    return real(...args);
  });
  // From inside the inlet, which the request's corridor cannot join: a harbour lookup.
  const r = await plan(
    syntheticApi({ obstacles: inlet() }),
    { from: at(20, 0), to: at(3000, 0), departure: NOW, speed: 3, xteLimit: 30 },
    NEVER,
    NOW,
    { ...DEFAULT_PLAN, narrows: false }
  );
  spy.mockRestore();
  expect(r.status).toBe(200);
  const plans = charged.filter((c) => !c.look).map((c) => c.allowance);
  const looks = charged.filter((c) => c.look).map((c) => c.allowance);
  expect(plans.length).toBeGreaterThan(0);
  expect(looks.length).toBeGreaterThan(0);
  for (const a of looks) {
    expect(plans).not.toContain(a);
  }
});
