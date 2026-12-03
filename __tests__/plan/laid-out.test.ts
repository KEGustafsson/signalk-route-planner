import { parsePlanRequest } from "../../src/api/plan-request";
import { laidOutFor } from "../../src/plan/laid-out";
import type { ChartObject } from "../../src/oracle/contract";
import { forBoats, keptLines } from "../../src/plan/modes";
import { DEFAULT_PLAN, requestOptions } from "../../src/plan/options";

/**
 * Which lines a plan keeps to (plan §4.4, decision 2026-12-03): those laid out for the boat's
 * draft, and where the region has boating routes, those rather than shipping fairways alone.
 */

describe("a line laid out for the draft", () => {
  test("by its design draft, else by the depth it is swept to, else for any boat", () => {
    expect(laidOutFor({ designDraft: 2.4 }, 2)).toBe(true);
    expect(laidOutFor({ designDraft: 2.4 }, 2.5)).toBe(false);
    // The design draft decides where both are stated: a sweep's margin is not the boat's.
    expect(laidOutFor({ designDraft: 2.4, depth: 2.7 }, 2.5)).toBe(false);
    // No design draft (the FTIA's 0): the swept depth.
    expect(laidOutFor({ depth: 1.8 }, 1.5)).toBe(true);
    expect(laidOutFor({ depth: 1.8 }, 2)).toBe(false);
    expect(laidOutFor({}, 9)).toBe(true);
    expect(laidOutFor({ designDraft: 1 }, undefined)).toBe(true);
  });

  test("a deeper draft never keeps to a line a shallower one does not", () => {
    const lines = [{ designDraft: 2.4 }, { depth: 3 }, {}, { designDraft: 1.2, depth: 4 }];
    const kept = (draft: number) => lines.filter((l) => laidOutFor(l, draft)).length;
    const drafts = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 5];
    expect(drafts.map(kept)).toEqual([...drafts.map(kept)].sort((a, b) => b - a));
  });
});

describe("boating routes", () => {
  interface Line {
    id: string;
    boatRoute?: boolean;
  }
  const boat: Line = { boatRoute: true, id: "boat" };
  const ship: Line = { boatRoute: false, id: "ship" };
  const unclassed: Line = { id: "leading" };

  test("where the region has some, shipping fairways alone are not kept to", () => {
    expect(forBoats([boat, ship, unclassed], true).map((l) => l.id)).toEqual(["boat", "leading"]);
    // Asked not to, or with none in the region, every line stays.
    expect(forBoats([boat, ship, unclassed], false)).toHaveLength(3);
    expect(forBoats([ship, unclassed], true)).toHaveLength(2);
  });

  test("a deeper draft never keeps a shipping fairway a shallower one left out", () => {
    const line = (props: Partial<ChartObject>): ChartObject => ({
      class: "NAVLINE",
      geometry: {
        type: "LineString",
        coordinates: [
          [22, 60],
          [22.1, 60]
        ]
      },
      ...props
    });
    // A boating route laid out for 1 m beside a shipping fairway laid out for 4 m.
    const objects = [
      line({ boatRoute: true, designDraft: 1, name: "boat" }),
      line({ boatRoute: false, designDraft: 4, name: "ship" })
    ];
    const kept = (draft: number) =>
      keptLines(objects, { boatRoutes: true, preferDraft: draft }).map((o) => o.name);
    expect(kept(1)).toEqual(["boat"]);
    // Too deep for the boating route: no line, not the shipping fairway.
    expect(kept(2)).toEqual([]);
    expect(keptLines(objects, { boatRoutes: false, preferDraft: 2 }).map((o) => o.name)).toEqual([
      "ship"
    ]);
  });

  test("on unless the request says otherwise", () => {
    expect(DEFAULT_PLAN.boatRoutes).toBe(true);
    expect(requestOptions(DEFAULT_PLAN, { boatRoutes: false }).boatRoutes).toBe(false);
    const parsed = parsePlanRequest({ from: [22, 60], to: [22.1, 60], boatRoutes: false }, 0);
    expect(parsed).toEqual({
      ok: true,
      value: { from: [22, 60], to: [22.1, 60], boatRoutes: false }
    });
    expect(parsePlanRequest({ from: [22, 60], to: [22.1, 60], boatRoutes: "no" }, 0).ok).toBe(
      false
    );
  });
});
