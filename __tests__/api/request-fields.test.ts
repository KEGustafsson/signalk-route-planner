import type { PlanRequest } from "../../src/api/plan-request";
import { parsePlanRequest } from "../../src/api/plan-request";
import { DEFAULT_PLAN, requestOptions } from "../../src/plan/options";
import { inputOf } from "../../src/plugin-api";

/** A request's fields reach the plan (plan §5): none is validated and then dropped. */

describe("a request's fields reach the plan", () => {
  test("every PlanRequest field reaches PlanInput as it was given", () => {
    // Required: a field added to PlanRequest fails to compile here until it is given a value.
    const req: Required<PlanRequest> = {
      from: [22, 60],
      to: [22.1, 60],
      departure: 1_000,
      speed: 2.5,
      xteLimit: 20,
      probability: 0.02,
      draft: 1.8,
      airHeight: 14,
      accept: ["NOT_FOR_NAVIGATION"],
      fallback: true,
      latestDeparture: 2_000,
      waitEnRoute: true,
      waitPoints: [[22.05, 60]],
      riskWeight: 2,
      riskBudget: 0.5,
      alternatives: false,
      preferLines: true,
      boatRoutes: false,
      narrows: false,
      shorter: true
    };
    const input = inputOf(req, 0, 3, undefined) as unknown as Record<string, unknown>;
    const lost = Object.entries(req).filter(([k, v]) => input[k] !== v);
    expect(lost).toEqual([]);
  });

  test("boatRoutes: false reaches the plan's options", () => {
    const parsed = parsePlanRequest(
      { from: [22, 60], to: [22.1, 60], preferLines: true, boatRoutes: false },
      0
    );
    if (!parsed.ok) {
      throw new Error(parsed.errors.join("; "));
    }
    const own = requestOptions(DEFAULT_PLAN, inputOf(parsed.value, 0, 3, undefined));
    expect(own.boatRoutes).toBe(false);
  });
});
