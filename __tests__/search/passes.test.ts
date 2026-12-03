import { ACCEPTABLE_FLAGS, LEVEL_UNKNOWN, OK_ONLY, passes } from "../../src/search/passes";

/** Which verdicts the search plans through (AGENTS.md invariant 2). */

const RULE = { accept: ["NOT_FOR_NAVIGATION"], probability: 0.01 };
const v = (status: "ok" | "marginal" | "fail" | "unverified", flags: string[], risk = 0) => ({
  status,
  flags,
  risk
});

describe("pass rule", () => {
  test("ok always passes; nothing else passes without an accepted flag", () => {
    expect(passes(v("ok", []), OK_ONLY)).toBe(true);
    expect(passes(v("unverified", ["NOT_FOR_NAVIGATION"]), OK_ONLY)).toBe(false);
    expect(passes(v("marginal", []), RULE)).toBe(false);
    expect(passes(v("fail", ["NOT_FOR_NAVIGATION"], 0.9), RULE)).toBe(false);
  });

  test("unverified passes only when every flag is accepted and the risk is below the threshold", () => {
    expect(passes(v("unverified", ["NOT_FOR_NAVIGATION"]), RULE)).toBe(true);
    expect(passes(v("unverified", ["NOT_FOR_NAVIGATION", "NO_COVERAGE"]), RULE)).toBe(false);
    expect(passes(v("unverified", ["UNASSESSED"]), RULE)).toBe(false);
    expect(passes(v("unverified", []), RULE)).toBe(false);
    expect(passes(v("unverified", ["NOT_FOR_NAVIGATION"], 0.01), RULE)).toBe(false);
  });

  test("water at an unknown level passes whatever a request accepts, on its risk at chart datum", () => {
    const NONE = { accept: [], probability: 0.01 };
    expect(LEVEL_UNKNOWN).toBe("WATER_LEVEL_FALLBACK");
    expect(passes(v("unverified", [LEVEL_UNKNOWN]), NONE)).toBe(true);
    expect(passes(v("unverified", [LEVEL_UNKNOWN, "DREDGED"], 0.009), NONE)).toBe(true);
    expect(passes(v("unverified", [LEVEL_UNKNOWN], 0.01), NONE)).toBe(false);
    expect(passes(v("fail", [LEVEL_UNKNOWN], 0.9), NONE)).toBe(false);
    expect(passes(v("unverified", [LEVEL_UNKNOWN]), OK_ONLY)).toBe(false);
  });

  test("an unknown level accepts no other flag with it", () => {
    const NONE = { accept: [], probability: 0.01 };
    expect(passes(v("unverified", [LEVEL_UNKNOWN, "NOT_FOR_NAVIGATION"]), NONE)).toBe(false);
    expect(passes(v("unverified", [LEVEL_UNKNOWN, "NOT_FOR_NAVIGATION"]), RULE)).toBe(true);
    for (const flag of ["NO_COVERAGE", "UNASSESSED", "CLEARANCE_UNKNOWN", "LAND"]) {
      expect(passes(v("unverified", [LEVEL_UNKNOWN, flag]), RULE)).toBe(false);
    }
  });

  test("a request may accept only data marked not for navigation", () => {
    expect(ACCEPTABLE_FLAGS).toEqual(["NOT_FOR_NAVIGATION"]);
  });
});
