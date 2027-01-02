import fc from "fast-check";
import P = require("../../public/planner-shared.js");
import { stoppedReply, WorkTally } from "../../src/plan/aborted";
import { DESCRIBES } from "../../src/search/passes";

/** What the panel computes from a host route and a /plan reply. */

describe("panel model", () => {
  test("the ends of a route are its first and last points with positions", () => {
    expect(
      P.endsOf([{ position: [22, 60] }, { position: [22.1, 60.1] }, { position: [22.2, 60.2] }])
    ).toEqual({
      from: [22, 60],
      to: [22.2, 60.2]
    });
    expect(P.endsOf([{ position: [22, 60] }])).toBeNull();
    expect(P.endsOf(undefined)).toBeNull();
  });

  test("the plan keeps the names and waypoint links of the route's own ends", () => {
    const original = [
      { position: [22, 60], name: "Home", href: "/resources/waypoints/a" },
      { position: [22.1, 60.1], name: "old middle" },
      { position: [22.2, 60.2], name: "Harbour" }
    ];
    expect(
      P.planPoints(
        [
          [22, 60],
          [22.15, 60.05],
          [22.2, 60.2]
        ],
        original
      )
    ).toEqual([
      { position: [22, 60], name: "Home", href: "/resources/waypoints/a" },
      { position: [22.15, 60.05] },
      { position: [22.2, 60.2], name: "Harbour" }
    ]);
  });

  test("a route passable only at the boat's timing says so", () => {
    const body = {
      status: "ok",
      length: 1852,
      check: { legs: [{}] },
      timing: { departure: "2026-11-18T07:00:00.000Z", speed: 3, holds: "now" }
    };
    const text = P.summary(200, body).text;
    expect(text).toMatch(/Passable at your speed leaving now/);
    expect(text).toMatch(/plan again if you leave later/);
    expect(P.summary(200, { ...body, timing: { ...body.timing, holds: "trip" } }).text).not.toMatch(
      /leaving now/
    );
  });

  test("one line for each kind of reply", () => {
    expect(P.summary(200, { status: "ok", length: 5556, check: { legs: [{}, {}] } })).toEqual({
      kind: "ok",
      text: "Planned 3.0 nm in 2 legs: ok"
    });
    expect(P.summary(200, { status: "marginal", length: 1852, check: { legs: [{}] } }).text).toBe(
      "Planned 1.0 nm in 1 leg: marginal (see the legs below)"
    );
    expect(
      P.summary(200, {
        status: "fail",
        length: 1852,
        check: { legs: [{}] },
        fallback: "no route the check passes connects the points"
      }).text
    ).toBe(
      "Planned 1.0 nm in 1 leg: fail (see the legs below). No route passes the check: this is the lowest risk-weighted route, no route the check passes connects the points"
    );
    expect(
      P.summary(200, {
        status: "fail",
        underway: "ok",
        length: 3704,
        berths: [{ end: "start", leg: 0, length: 12 }],
        check: { legs: [{}, {}, {}] }
      }).text
    ).toBe(
      "Planned 2.0 nm in 3 legs: fail (see the legs below). Underway ok; a berth leg lies alongside the quay, inside the corridor: steer it by eye"
    );
    expect(
      P.summary(200, {
        status: "ok",
        length: 1852,
        check: { legs: [{}] },
        gate: { departure: "2026-11-18T13:15:00.000Z", waitMinutes: 375 }
      }).text
    ).toBe("Leave at 13:15 UTC, waiting 6 h 15 min for the tide. Planned 1.0 nm in 1 leg: ok");
    // Each wait on the way, after the departure's.
    expect(
      P.summary(200, {
        status: "ok",
        length: 1852,
        check: { legs: [{}, {}] },
        gate: {
          departure: "2026-11-18T08:45:00.000Z",
          waitMinutes: 105,
          waits: [{ at: [22.04248, 59.99793], arrive: "2026-11-18T09:11:31.728Z", minutes: 678 }]
        }
      }).text
    ).toBe(
      "Leave at 08:45 UTC, waiting 1 h 45 min for the tide; then wait 11 h 18 min from 09:11 UTC at 59.9979, 22.0425. Planned 1.0 nm in 2 legs: ok"
    );
    // A fallback reply whose wait found no departure says so, with its marked route.
    expect(
      P.summary(200, {
        status: "fail",
        length: 1852,
        check: { legs: [{}] },
        fallback: "no route passes",
        gate: { reason: "no departure up to 12:00 passes leg 2" }
      }).text
    ).toMatch(
      /^Waiting for the tide found no passing route: no departure up to 12:00 passes leg 2\. Planned/
    );
    expect(
      P.summary(422, {
        reason: "no route",
        gate: { reason: "no departure up to 12:00 passes leg 2" }
      }).text
    ).toBe("No route: no route; no departure up to 12:00 passes leg 2");
    expect(P.legLabel({ status: "fail", part: "harbour", berth: true })).toBe("fail (berth)");
    expect(P.legLabel({ status: "ok", part: "harbour" })).toBe("ok (harbour)");
    expect(P.legLabel({ status: "ok", part: "route" })).toBe("ok");
    expect(P.legLabel({ status: "ok", part: "narrows", xteLimit: 0 })).toBe("ok (narrow, xte 0 m)");
    expect(P.legLabel({ status: "ok", part: "narrows", flags: ["FAIRWAY_GAP"] })).toBe(
      "ok (under a bridge, on the fairway line)"
    );
    const narrow = P.summary(200, {
      status: "ok",
      length: 3704,
      check: { legs: [{ part: "route" }, { part: "narrows" }, { part: "narrows" }] }
    }).text;
    expect(narrow).toMatch(
      /2 legs pass water narrower than your corridor, checked at the harbour corridor$/
    );
    const swept = (flags: string[][]) =>
      P.summary(200, {
        status: "ok",
        length: 3704,
        check: { legs: flags.map((f) => ({ part: "narrows", flags: f })) }
      }).text;
    const line = "under a bridge on the fairway's line: keep to the line";
    const ends = (text: string) => new RegExp(`${text}$`);
    expect(swept([["FAIRWAY_GAP"], [], ["FAIRWAY_GAP"]])).toMatch(ends(`; 2 of them pass ${line}`));
    expect(swept([[], ["FAIRWAY_GAP"]])).toMatch(ends(`; 1 of them passes ${line}`));
    expect(swept([["FAIRWAY_GAP"], ["FAIRWAY_GAP"]])).toMatch(ends(`; all pass ${line}`));
    expect(swept([["FAIRWAY_GAP"]])).toMatch(
      ends(
        `1 leg passes water narrower than your corridor, checked at the harbour corridor; it passes ${line}`
      )
    );
    // A leg outside the narrows flagged FAIRWAY_GAP says nothing of the narrows.
    expect(
      P.summary(200, {
        status: "ok",
        length: 3704,
        check: { legs: [{ part: "route", flags: ["FAIRWAY_GAP"] }, { part: "narrows" }] }
      }).text
    ).not.toMatch(/bridge/);
    expect(P.summary(200, { status: "ok", length: 1852, check: { legs: [{}] } }).text).not.toMatch(
      /narrower/
    );
    expect(P.summary(422, { reason: "land, shoals or obstacles close every way" })).toEqual({
      kind: "fail",
      text: "No route: land, shoals or obstacles close every way"
    });
    expect(P.summary(503, { errors: ["building the chart box"] })).toEqual({
      kind: "unverified",
      text: "Not planned: building the chart box"
    });
    expect(P.summary(500, undefined).text).toBe("Not planned: the planner did not answer");
  });

  test("while the trip's chart index is built the panel waits as asked, and says so", () => {
    const building = { errors: ["building"], preparing: true };
    expect(P.preparingWait(503, building, "45")).toBe(45);
    expect(P.preparingWait(503, building, null)).toBe(30);
    expect(P.preparingWait(503, building, "9999")).toBe(300);
    expect(P.preparingWait(503, { errors: ["no index"] }, "30")).toBeNull();
    expect(P.preparingWait(200, building, "30")).toBeNull();
    expect(P.summary(503, building)).toEqual({
      kind: "muted",
      text: expect.stringMatching(/^Building the chart index for this trip's region/)
    });
    expect(P.MAX_PREPARING).toBeGreaterThan(0);
  });

  test("a route is written only when its points are as they were read", () => {
    const pts = [{ position: [22, 60] }, { position: [22.1, 60.1], name: "x" }];
    expect(P.samePoints(pts, [{ position: [22, 60] }, { position: [22.1, 60.1] }])).toBe(true);
    expect(P.samePoints(pts, [{ position: [22, 60] }, { position: [22.2, 60.1] }])).toBe(false);
    expect(P.samePoints(pts, [{ position: [22, 60] }])).toBe(false);
    expect(P.samePoints(pts, undefined)).toBe(false);
  });

  test("a single dragged waypoint is found; any other change is not one", () => {
    const pts = [{ position: [22, 60] }, { position: [22.1, 60.1] }, { position: [22.2, 60.2] }];
    const moved = [pts[0], { position: [22.12, 60.1] }, pts[2]];
    expect(P.movedPoint(pts, moved)).toBe(1);
    expect(P.movedPoint(pts, pts)).toBe(-1);
    expect(P.movedPoint(pts, [pts[0], pts[2]])).toBe(-1);
    expect(P.movedPoint(pts, [{ position: [21, 60] }, moved[1], pts[2]])).toBe(-1);
    expect(P.movedPoint(pts, undefined)).toBe(-1);
  });

  test("points a host hands back through its map projection are the same points", () => {
    // Freeboard returns a written route's points a few 1e-14 degrees off.
    const pts = [
      { position: [-80.125431, 25.760871] },
      { position: [-80.133, 25.7635] },
      { position: [-80.14331, 25.76565] }
    ];
    const back = [
      { position: [-80.125431, 25.76087100000001] },
      { position: [-80.13321906174217, 25.763889083919935] },
      { position: [-80.14331, 25.765650000000008] }
    ];
    expect(P.samePoints(pts, [pts[0], pts[1], back[2]])).toBe(true);
    expect(P.movedPoint(pts, back)).toBe(1);
  });

  test("the legs beside a dragged waypoint are spliced in, every other point kept", () => {
    const pts = [
      { position: [22, 60], name: "Home" },
      { position: [22.1, 60.1] },
      { position: [22.12, 60.1], name: "Moved" },
      { position: [22.3, 60.3], name: "Harbour" }
    ];
    const left: [number, number][] = [
      [22.1, 60.1],
      [22.11, 60.12],
      [22.12, 60.1]
    ];
    const right: [number, number][] = [
      [22.12, 60.1],
      [22.2, 60.15],
      [22.3, 60.3]
    ];
    expect(P.spliceLegs(pts, 2, left, right)).toEqual([
      pts[0],
      pts[1],
      { position: [22.11, 60.12] },
      pts[2],
      { position: [22.2, 60.15] },
      pts[3]
    ]);
    // An end point has a leg on one side only.
    expect(
      P.spliceLegs(
        pts,
        0,
        [],
        [
          [22, 60],
          [22.05, 60.02],
          [22.1, 60.1]
        ]
      )
    ).toEqual([pts[0], { position: [22.05, 60.02] }, pts[1], pts[2], pts[3]]);
  });

  test("a leg's flags in words", () => {
    expect(P.legNote({ flags: ["AIR_DRAFT", "SWEPT"] })).toBe(
      "a bridge or overhead cable too low for the mast; swept"
    );
    expect(P.legNote({ flags: ["SOMETHING_NEW"] })).toBe("SOMETHING_NEW");
    expect(P.legNote({})).toBe("");
  });

  test("why a leg has its status: what was scored at its worst point, then its flags", () => {
    const hazard = { class: "OBSTRN", valsou: 0 };
    expect(P.legWhy({ status: "fail", flags: ["DREDGED"], charted: 0, worst: { hazard } })).toBe(
      "obstruction, depth 0 m or not charted; dredged"
    );
    const rock = { hazard: { class: "UWTROC", valsou: null } };
    expect(P.legWhy({ status: "fail", flags: [], worst: rock })).toBe("rock, depth not charted");
    expect(
      P.legWhy({
        status: "marginal",
        flags: [],
        worst: { hazard: { class: "WRECKS", valsou: 2.1 } },
        explanation: { charted: 2.1, sigmaCharted: 0.5 }
      })
    ).toBe("wreck, 2.1 m ±1.0 m");
    // Lake Erie: 5 m would do for a draft of 2 m, but not in that survey.
    const fails = (charted: number | null, explanation: object, flags: string[] = []) =>
      P.legWhy({ status: "fail", flags, charted, explanation });
    expect(fails(5, { charted: 5, sigmaCharted: 2.25 })).toBe("charted depth 5.0 m ±4.5 m");
    // Detroit River: not the leg's own 6.4 m fails it, but the shallows beside it.
    const beside = { sigmaCharted: 0.52, chartPosition: { distance: 34 } };
    expect(fails(6.4, { charted: 1.8, ...beside }, ["DREDGED"])).toBe(
      "charted depth 1.8 m ±1.0 m, 34 m outside the corridor; dredged"
    );
    expect(fails(6.4, { charted: null, ...beside })).toBe("land, 34 m outside the corridor");
    expect(fails(null, { charted: null, sigmaCharted: 0.25 }, ["LAND"])).toBe("land");
    // Only the flags say why a leg is unverified; an ok leg needs no reason.
    expect(
      P.legWhy({ status: "unverified", flags: ["UNASSESSED"], charted: 6, worst: { hazard } })
    ).toBe("unassessed survey");
    expect(P.legWhy({ status: "ok", flags: [], charted: 6 })).toBe("");
  });

  test("the legs to check: those not ok, neighbours with one status and reason in one row", () => {
    const leg = (status: string, flags: string[] = [], charted?: number) => ({
      status,
      flags,
      explanation: { charted, sigmaCharted: 2.25 }
    });
    const legs = [
      leg("ok", ["DREDGED"]),
      leg("unverified", ["CLEARANCE_UNKNOWN"]),
      leg("unverified", ["CLEARANCE_UNKNOWN", "DREDGED"]),
      leg("ok"),
      leg("unverified", ["CLEARANCE_UNKNOWN"]),
      leg("unverified", ["UNASSESSED"]),
      leg("fail", ["UNASSESSED"]),
      leg("fail", [], 5)
    ];
    const rows = P.legsToCheck(legs) as { label: string; why: string; legs: object[] }[];
    expect(rows.map((r) => [r.label, r.why])).toEqual([
      // What only describes the water, dredged, does not part them; an ok leg between does.
      ["Legs 2–3", "a bridge or cable whose clearance is not known"],
      ["Leg 5", "a bridge or cable whose clearance is not known"],
      ["Leg 6", "unassessed survey"],
      ["Leg 7", "unassessed survey"],
      ["Leg 8", "charted depth 5.0 m ±4.5 m"]
    ]);
    expect(rows[0]?.legs).toEqual(legs.slice(1, 3));
    expect(P.legsToCheck([leg("ok")])).toEqual([]);
  });

  describe("a leg that fits only at the boat's own width", () => {
    const only = "fits only at the boat's own width";
    /** Its check at the corridor asked for, where `charted` metres make it fail at `risk`. */
    const at = (charted: number | null, risk: number, flags: string[] = []) => ({
      status: "fail",
      risk,
      flags: ["DREDGED", ...flags],
      explanation: { charted, sigmaCharted: 0.5 },
      worst: { position: [22.02, 60.01] }
    });
    const leg = (part: string, status: string, beside?: object, flags: string[] = []) => ({
      part,
      status,
      risk: 0,
      flags: ["DREDGED", ...flags],
      explanation: { charted: 0.4, sigmaCharted: 0.5 },
      from: [22, 60],
      to: [22.1, 60],
      ...(beside && { beside })
    });
    const rowsOf = (legs: object[]) =>
      (P.legsToCheck(legs) as { label: string; status: string; why: string }[]).map((r) => [
        r.label,
        r.status,
        r.why
      ]);

    test("is one to check, with what lies beside it, its passage in one row", () => {
      const legs = [
        leg("route", "ok"),
        leg("narrows", "ok", at(1.8, 0.6)),
        leg("narrows", "ok", at(0.9, 0.9)),
        leg("narrows", "fail", at(0.9, 0.9)),
        leg("harbour", "ok"),
        // What the check there says no more of than its own, or did not answer, is not told.
        leg("narrows", "ok", { ...at(3, 0), status: "ok" }),
        leg("route", "ok"),
        leg("narrows", "ok")
      ];
      expect(rowsOf(legs)).toEqual([
        // The riskier of the two.
        ["Legs 2–3", "ok", only + "; beside it: charted depth 0.9 m ±1.0 m"],
        ["Leg 4", "fail", "charted depth 0.4 m ±1.0 m"],
        ["Leg 6", "ok", only],
        ["Leg 8", "ok", only]
      ]);
    });

    test("shares a row that tells the worst of both: under the legs, and beside them", () => {
      const own = (charted: number, risk: number) => ({
        risk,
        explanation: { charted, sigmaCharted: 0.5 }
      });
      const legs = [
        { ...leg("narrows", "marginal", at(1.8, 0.6)), ...own(2.1, 0.04) },
        { ...leg("narrows", "marginal", at(0.9, 0.9)), ...own(3.5, 0.02) }
      ];
      const why = "; charted depth 2.1 m ±1.0 m; beside it: charted depth 0.9 m ±1.0 m";
      expect(rowsOf(legs)).toEqual([["Legs 1–2", "marginal", only + why]]);
      expect(rowsOf([...legs].reverse())).toEqual([["Legs 1–2", "marginal", only + why]]);
    });

    test("tells its own reason first, and beside it only what that does not say", () => {
      const data = ["NOT_FOR_NAVIGATION"];
      const both = leg("narrows", "unverified", at(null, 1, [...data, "LAND"]), data);
      expect(rowsOf([both])).toEqual([
        ["Leg 1", "unverified", only + "; depth data not for navigation; beside it: land"]
      ]);
      expect(P.legWhy(both)).toBe("dredged; depth data not for navigation; beside it: land");
      const marginal = leg("narrows", "marginal", at(0.1, 1));
      expect(P.legWhy(marginal)).toBe(
        "charted depth 0.4 m ±1.0 m; dredged; beside it: charted depth 0.1 m ±1.0 m"
      );
    });

    test("is marked on the chart where that lies", () => {
      const legs = [leg("narrows", "ok", at(1.8, 0.6))];
      const { features } = P.legFeatures(legs) as { features: { geometry: object }[] };
      expect(features.map((f) => f.geometry)).toEqual([
        {
          type: "LineString",
          coordinates: [
            [22, 60],
            [22.1, 60]
          ]
        },
        { type: "Point", coordinates: [22.02, 60.01] }
      ]);
      // North of the leg itself.
      expect((P.legBounds(legs, 0) as number[])[3]).toBeCloseTo(60.01, 9);
    });
  });

  test("the panel takes the same flags for descriptions as the search", () => {
    expect([...P.DESCRIBES].sort()).toEqual([...DESCRIBES].sort());
  });

  test("the picked legs' bounds hold their ends and worst points, with the margin", () => {
    const legs = [
      { status: "fail", from: [22, 60], to: [22.1, 60.05], worst: { position: [22.05, 59.99] } },
      { status: "ok", from: [22.1, 60.05], to: [22.2, 60.1] }
    ];
    const [w, s, e, n] = P.legBounds(legs, 250) as [number, number, number, number];
    expect((59.99 - s) * 111320).toBeCloseTo(250, 3);
    expect((n - 60.1) * 111320).toBeCloseTo(250, 3);
    expect((22 - w) * 111320 * Math.cos(Math.PI / 3)).toBeCloseTo(250, 3);
    expect(e).toBeGreaterThan(22.2);
  });

  test("the chart draws the picked legs, the worst point of a shallow one, and nothing without any", () => {
    const leg = { from: [22, 60], to: [22.1, 60.1], worst: { position: [22.05, 60.05] } };
    const kinds = (...statuses: string[]) =>
      (
        P.legFeatures(statuses.map((status) => ({ ...leg, status }))).features as {
          properties: { kind: string };
        }[]
      ).map((f) => f.properties.kind);
    expect(kinds("fail")).toEqual(["leg", "worst"]);
    expect(kinds("ok")).toEqual(["leg"]);
    // Its flags say why, such as a bridge: the worst depth would point at something else.
    expect(kinds("unverified")).toEqual(["leg"]);
    expect(kinds("marginal", "ok")).toEqual(["leg", "leg", "worst"]);
    expect(kinds()).toEqual([]);
  });

  test("the start is the boat's position when it is known", () => {
    const ends = { from: [22, 60] as [number, number], to: [22.2, 60.2] as [number, number] };
    expect(P.fromBoat(ends, { longitude: 21.9, latitude: 59.9 })).toEqual({
      from: [21.9, 59.9],
      to: [22.2, 60.2]
    });
    expect(P.fromBoat(ends, undefined)).toEqual(ends);
    expect(P.fromBoat(null, { longitude: 21.9, latitude: 59.9 })).toBeNull();
  });

  test("a boat position is known only with a finite longitude and latitude", () => {
    expect(P.hasPosition({ longitude: 21.9, latitude: 59.9 })).toBe(true);
    expect(P.hasPosition(undefined)).toBe(false);
    expect(P.hasPosition({ longitude: Number.NaN, latitude: 59.9 })).toBe(false);
    expect(P.hasPosition({ latitude: 59.9 })).toBe(false);
    expect(P.hasPosition({ longitude: null, latitude: null })).toBe(false);
    expect(P.hasPosition({ longitude: "21.9", latitude: "59.9" })).toBe(false);
  });

  test("the worst of check statuses, ok for none", () => {
    expect(P.worstStatus([])).toBe("ok");
    expect(P.worstStatus(["ok", "marginal"])).toBe("marginal");
    expect(P.worstStatus(["marginal", "unverified", "ok"])).toBe("unverified");
    expect(P.worstStatus(["fail", "unverified"])).toBe("fail");
    // A status this panel does not know is never read as passing.
    expect(P.worstStatus(["ok", "something new"])).toBe("something new");
    expect(P.worstStatus(["something new", "fail"])).toBe("fail");
    expect(P.worstStatus(["constructor"])).toBe("constructor");
    expect(P.worstStatus(["ok", "toString", "marginal"])).toBe("toString");
    expect(P.worstStatus(["something new", "marginal"])).toBe("something new");
  });

  test("the credits of several replies, each source once, in the order they come", () => {
    const ftia = { source: "ftia", text: "FTIA" };
    const traficom = { source: "traficom", text: "Traficom" };
    expect(P.credits([ftia], undefined, [traficom, ftia])).toEqual([ftia, traficom]);
    expect(P.credits(undefined, [], [{ source: "x" }])).toEqual([]);
  });

  test("a completed write is shown unless a write issued after it completed first", () => {
    const w = P.writes();
    const first = w.take();
    // A later plan that is refused, or has no boat position, takes no ticket.
    expect(w.done(first)).toBe(true);
    const second = w.take();
    const third = w.take();
    expect(w.done(third)).toBe(true);
    expect(w.done(second)).toBe(false);
  });

  test("a write that fails does not hide the earlier write that completed after it was issued", () => {
    const w = P.writes();
    const first = w.take();
    w.take(); // its route.replace fails, so it never reports done
    expect(w.done(first)).toBe(true);
  });
  test("the three risk levels sit around the route check's own, the high one at most 50 %", () => {
    expect(P.riskLevels(0.01)).toEqual({ low: 0.001, normal: 0.01, high: 0.05 });
    expect(P.riskLevels(0.2).high).toBe(0.5);
    fc.assert(
      fc.property(fc.double({ min: 1e-6, max: 0.5, noNaN: true }), (p) => {
        const l = P.riskLevels(p);
        return l.low < l.normal && l.normal <= l.high && l.high <= 0.5 && l.normal === p;
      })
    );
    expect([P.percent(0.01), P.percent(0.001), P.percent(0.05)]).toEqual([
      "1\u00a0%",
      "0.1\u00a0%",
      "5\u00a0%"
    ]);
  });

  test("route parameters send every typed value, blank fields the route check's own", () => {
    const d = { speed: 2.5, xteLimit: 30, probability: 0.01, draft: 0.9 };
    const same = P.routeParams(d, { xte: null, knots: null, draft: "", risk: "normal" });
    expect(same).toMatchObject({
      draft: 0.9,
      xte: 30,
      speed: 2.5,
      level: "normal",
      fields: {},
      errors: []
    });
    expect(P.paramsText(same)).toBe(
      "Draft 0.9 m · air height not known · XTE 30 m · 4.9 kn · normal risk, under 1\u00a0%"
    );
    // A value typed as the route check's setting is sent, so it holds if that setting changes.
    const typed = P.routeParams(d, { xte: "30", knots: (2.5 / P.KNOT).toString(), draft: "0.9" });
    expect(typed.fields).toEqual({ xteLimit: 30, speed: 2.5, draft: 0.9 });
    expect(typed.changed).toBe(false);
    expect(P.paramsText(typed)).toBe(P.paramsText(same));
    const own = P.routeParams(d, { xte: "10", knots: "6", draft: "1.2", risk: "low" });
    expect(own.fields).toEqual({ xteLimit: 10, speed: 6 * P.KNOT, draft: 1.2, probability: 0.001 });
    expect(own.errors).toEqual([]);
    expect(P.paramsText(own)).toBe(
      "Draft 1.2 m · air height not known · XTE 10 m · 6.0 kn · low risk, under 0.1\u00a0% (changed)"
    );
    const bad = P.routeParams(d, { xte: "-1", knots: "0", draft: "0", risk: "high" });
    expect(bad.errors).toHaveLength(3);
    // Without a draft from signalk-underkeel, none is shown and none is sent.
    const unknown = P.routeParams({ speed: 2.5, xteLimit: 30, probability: 0.01 }, {});
    expect(unknown.fields).toEqual({});
    expect(P.paramsText(unknown)).toBe(
      "air height not known · XTE 30 m · 4.9 kn · normal risk, under 1\u00a0%"
    );
    expect(bad.fields).toEqual({ probability: 0.05 });
    // An unknown level is the route check's own.
    expect(P.routeParams(d, { risk: "reckless" }).fields).toEqual({});
  });

  test("the air height is shown, sent when typed, and its absence is said", () => {
    const d = {
      speed: 2.5,
      xteLimit: 30,
      probability: 0.01,
      draft: 0.9,
      airHeight: 4,
      airMargin: 0.5
    };
    const own = P.routeParams(d, {});
    expect(own).toMatchObject({
      airHeight: 4,
      airMargin: 0.5,
      overhead: "checked",
      fields: {},
      changed: false
    });
    expect(P.paramsText(own)).toBe(
      "Draft 0.9 m · Air height 4 m · XTE 30 m · 4.9 kn · normal risk, under 1\u00a0%"
    );
    expect(P.overheadNote(own)).toContain("clears 4.5 m");
    expect(P.overheadNote(own)).toContain("air margin of 0.5 m");
    // Typed: sent, and the clearance follows it.
    const typed = P.routeParams(d, { air: "17,5" });
    expect(typed.fields).toEqual({ airHeight: 17.5 });
    expect(typed.changed).toBe(true);
    expect(P.paramsText(typed)).toContain("Air height 17.5 m");
    expect(P.overheadNote(typed)).toContain("clears 18 m");
    // Typed as signalk-underkeel's own: sent, and not a change.
    expect(P.routeParams(d, { air: "4" })).toMatchObject({
      fields: { airHeight: 4 },
      changed: false
    });
    // One out of range is no air height: it is not sent, and no clearance is stated for it.
    for (const bad of ["0", "0.05", "101", "tall", "-3"]) {
      const r = P.routeParams(d, { air: bad });
      expect(r.errors).toEqual(["the air height must be 0.1 to 100 m"]);
      expect(r.fields).toEqual({});
      expect(r).toMatchObject({ overhead: "refused", airMargin: 0.5 });
      expect(r.airHeight).toBeUndefined();
      expect(P.overheadNote(r)).toBe(
        "Not an air height a plan takes: the air height must be 0.1 to 100 m."
      );
    }
    // No air height anywhere, from a signalk-underkeel that states its margin: nothing overhead
    // is checked, and the row and the note say so.
    const none = P.routeParams({ speed: 2.5, xteLimit: 30, probability: 0.01, airMargin: 0.5 }, {});
    expect(none).toMatchObject({ overhead: "unchecked", fields: {} });
    expect(none.airHeight).toBeUndefined();
    expect(P.paramsText(none)).toBe(
      "no air height, bridges not checked · XTE 30 m · 4.9 kn · normal risk, under 1\u00a0%"
    );
    expect(P.overheadNote(none)).toContain("bridges and overhead cables are not checked");
    // One typed there is checked.
    const given = P.routeParams(
      { speed: 2.5, xteLimit: 30, probability: 0.01, airMargin: 0.5 },
      { air: "3" }
    );
    expect(given).toMatchObject({ overhead: "checked", fields: { airHeight: 3 } });
    // An earlier signalk-underkeel states neither: the panel claims nothing about bridges.
    const old = P.routeParams({ speed: 2.5, xteLimit: 30, probability: 0.01, draft: 0.9 }, {});
    expect(old.overhead).toBe("unknown");
    expect(P.paramsText(old)).toBe(
      "Draft 0.9 m · air height not known · XTE 30 m · 4.9 kn · normal risk, under 1\u00a0%"
    );
    // Under a result too: the route was planned with an air height the panel does not know.
    expect(P.plannedWith(old)).toContain("air height not known");
    expect(P.overheadNote(old)).toContain("is not known here");
    // The same before the route check's settings have loaded, or when they do not.
    const unloaded = P.routeParams(undefined, {});
    expect(unloaded.overhead).toBe("unknown");
    expect(P.overheadNote(unloaded)).toContain("the route check's settings did not load");
    // What a route was planned with, said under its result.
    // A value not typed was not sent, so the plan took signalk-underkeel's of that moment.
    const OWN =
      " A value not typed is signalk-underkeel's own at the time of the plan, shown as read just before it.";
    expect(P.plannedWith(typed)).toBe(
      "Planned with: Draft 0.9 m · Air height 17.5 m · XTE 30 m · 4.9 kn · normal risk, under 1\u00a0% (changed)." +
        OWN
    );
    expect(P.plannedWith(own, true)).toBe(
      "The legs beside the moved waypoint were planned with: Draft 0.9 m · Air height 4 m · XTE 30 m · 4.9 kn · normal risk, under 1\u00a0%." +
        OWN
    );
    // Every value typed and a risk level picked: nothing of the line is signalk-underkeel's.
    const all = P.routeParams(d, { draft: "1", air: "5", xte: "20", knots: "6", risk: "low" });
    expect(P.plannedWith(all)).toBe(
      "Planned with: Draft 1 m · Air height 5 m · XTE 20 m · 6.0 kn · low risk, under 0.1\u00a0% (changed)."
    );
    // With an air height typed there the margin is not known, and no clearance is named.
    const oldTyped = P.routeParams({ speed: 2.5, xteLimit: 30, probability: 0.01 }, { air: "4" });
    expect(oldTyped).toMatchObject({ overhead: "checked", fields: { airHeight: 4 } });
    expect(P.overheadNote(oldTyped)).not.toMatch(/clears \d/);
  });

  test("the route check's settings are those of the last read: a read that fails leaves none", async () => {
    const d = { speed: 2.5, xteLimit: 30, probability: 0.01, airHeight: 4, airMargin: 0.5 };
    const asked: string[] = [];
    const answering = (body: unknown) => (url: string) => {
      asked.push(url);
      return Promise.resolve({ json: () => Promise.resolve(body) });
    };
    expect(await P.readDefaults(answering({ state: "ready", defaults: d }))).toEqual(d);
    expect(asked).toEqual(["/plugins/signalk-route-planner/v1/status"]);
    // The planner off, an answer that is not JSON, no answer: none, never the ones read before.
    expect(await P.readDefaults(answering({ state: "off", reason: "no chart" }))).toBeUndefined();
    expect(await P.readDefaults(answering(null))).toBeUndefined();
    expect(
      await P.readDefaults(() => Promise.resolve({ json: () => Promise.reject(new Error("html")) }))
    ).toBeUndefined();
    expect(await P.readDefaults(() => Promise.reject(new Error("offline")))).toBeUndefined();
    // With none, a blank air height field claims no clearance.
    const none = P.routeParams(
      await P.readDefaults(() => Promise.reject(new Error("offline"))),
      {}
    );
    expect(none.overhead).toBe("unknown");
    expect(P.paramsText(none)).toBe("air height not known · normal risk");
  });

  test("of two reads of the settings the later one asked counts, whichever answers last", async () => {
    const d = { speed: 2.5, xteLimit: 30, probability: 0.01, airHeight: 4, airMargin: 0.5 };
    const answers: ((body: unknown) => void)[] = [];
    const fails: (() => void)[] = [];
    const reader = P.settingsReader(
      () =>
        new Promise((resolve, reject) => {
          answers.push((body) => resolve({ json: () => Promise.resolve(body) }));
          fails.push(() => reject(new Error("offline")));
        })
    );
    // The read as the page opens is slow; the read before a plan fails first.
    const opening = reader.read();
    const beforePlan = reader.read();
    (fails[1] as () => void)();
    expect(await beforePlan).toBeUndefined();
    // The slow answer does not put the settings back.
    (answers[0] as (body: unknown) => void)({ state: "ready", defaults: d });
    expect(await opening).toBeUndefined();
    // In order, each read's answer is the settings.
    const next = reader.read();
    (answers[2] as (body: unknown) => void)({ state: "ready", defaults: d });
    expect(await next).toEqual(d);
    const later = reader.read();
    (answers[3] as (body: unknown) => void)({ state: "ready", defaults: { ...d, airHeight: 8 } });
    expect(await later).toMatchObject({ airHeight: 8 });
  });

  test("a number typed with a decimal comma or point is read, anything else refused", () => {
    expect([P.decimal("7,5"), P.decimal(" 7.5 "), P.decimal("30"), P.decimal(",5")]).toEqual([
      7.5, 7.5, 30, 0.5
    ]);
    for (const bad of ["7,5,1", "7.5kn", "1e3", "abc", "7..5"]) {
      expect(P.decimal(bad)).toBeNaN();
    }
    const d = { speed: 2.5, xteLimit: 30, probability: 0.01, draft: 0.9 };
    expect(P.routeParams(d, { knots: "7,5", draft: "1,2" }).fields).toEqual({
      speed: 7.5 * P.KNOT,
      draft: 1.2
    });
    expect(P.routeParams(d, { knots: "7.5kn" }).errors).toEqual(["the speed must be 0.2 to 58 kn"]);
  });

  test("a low or high risk level without the route check's probability plans nothing", () => {
    const unloaded =
      "the route check's settings have not loaded, so the chosen risk level cannot be applied";
    for (const defaults of [undefined, { speed: 2.5, xteLimit: 30 }]) {
      for (const risk of ["low", "high"]) {
        const p = P.routeParams(defaults, { risk });
        expect(p.errors).toEqual([unloaded]);
        expect(p.fields).toEqual({});
      }
      expect(P.routeParams(defaults, { risk: "normal" }).errors).toEqual([]);
    }
  });

  test('a stopped plan reads as not planned: no "No route", no lowest-risk route offered', () => {
    // The planner's own stopped reply, as the plugin answers it (decided 2026-12-09).
    for (const why of ["plugin stopped", "plugin restarted", "client disconnected"]) {
      const stop = new AbortController();
      stop.abort(new Error(why));
      const tally = new WorkTally();
      tally.add(1_234);
      const r = stoppedReply(stop.signal, tally);
      const shown = P.summary(r.status, r.body);
      expect({ why, shown }).toEqual({
        why,
        shown: { kind: "unverified", text: `Not planned: ${why}` }
      });
      expect(shown.text).not.toMatch(/No route/);
      expect({ why, offered: P.offersFallback(r.status, { from: [0, 0] }) }).toEqual({
        why,
        offered: false
      });
    }
  });

  test("a refusal offers the lowest-risk route once, never for a request that had it", () => {
    expect(P.offersFallback(422, { from: [0, 0] })).toBe(true);
    expect(P.offersFallback(422, { fallback: true })).toBe(false);
    expect(P.offersFallback(200, {})).toBe(false);
    expect(P.offersFallback(503, {})).toBe(false);
  });
});

describe("a dragged waypoint's legs, timed as the route was planned (plan §4.5)", () => {
  const NOW = Date.parse("2026-12-07T07:00:00Z");
  const body = {
    timing: { departure: "2026-12-07T07:00:00.000Z", speed: 2 },
    gate: {
      departure: "2026-12-07T12:00:00.000Z",
      waits: [
        {
          at: [22.02, 60],
          arrive: "2026-12-07T12:10:00.000Z",
          leave: "2026-12-07T12:40:29.000Z",
          minutes: 30
        }
      ]
    }
  };
  // The wait as it is, not as its rounded minutes: 30 min 29 s.
  const WAIT = 30 * 60_000 + 29_000;
  // Points 0.01° of longitude apart at 60° N: 556 m each.
  const pts = [0, 1, 2, 3].map((k) => ({ position: [22 + k * 0.01, 60] }));

  test("a reply's timing: the gate's departure when it waits, its speed and its waits", () => {
    expect(P.timingOf(body)).toEqual({
      departure: Date.parse("2026-12-07T12:00:00.000Z"),
      speed: 2,
      waits: [{ at: [22.02, 60], ms: WAIT }]
    });
    // A wait given in minutes alone, as an older planner gave it.
    const minutes = { ...body, gate: { ...body.gate, waits: [{ at: [22.02, 60], minutes: 30 }] } };
    expect(P.timingOf(minutes)?.waits).toEqual([{ at: [22.02, 60], ms: 30 * 60_000 }]);
    expect(P.timingOf({ timing: { departure: "2026-12-07T07:00:00Z", speed: 2 } })).toEqual({
      departure: NOW,
      speed: 2,
      waits: []
    });
    expect(P.timingOf({})).toBeNull();
  });

  test("a point is reached at the departure, the sailing to it and the waits up to it", () => {
    const t = P.timingOf(body) as NonNullable<ReturnType<typeof P.timingOf>>;
    const leave = Date.parse("2026-12-07T12:00:00.000Z");
    const leg = (556.0 / 2) * 1000;
    expect(P.reachedAt(t, pts, 0, NOW)).toBe(leave);
    expect(P.reachedAt(t, pts, 1, NOW)).toBeCloseTo(leave + leg, -3);
    // The wait at point 2 is waited before its leg on.
    expect(P.reachedAt(t, pts, 2, NOW)).toBeCloseTo(leave + 2 * leg + WAIT, -3);
    // A departure past: from now.
    expect(P.reachedAt(t, pts, 0, leave + 1000)).toBe(leave + 1000);
  });
});

describe("a route kept when a larger region's index failed", () => {
  test("is said, with the failure", () => {
    const text = P.summary(200, {
      status: "ok",
      length: 1852,
      check: { legs: [{}] },
      region: { widened: false, reason: "planning box build failed: offline" }
    }).text;
    expect(text).toMatch(/building a larger one failed \(planning box build failed: offline\)/);
  });
});

describe("the shorter route's texts", () => {
  const s = { length: 24_076, saves: 9_002, failing: 101.6 };

  test("the offer says how much shorter it is and how much of it fails the check", () => {
    expect(P.shorterOffer(s)).toBe(
      "Show a route 4.9 nm shorter (13.0 nm): 102 m of it fails the route check"
    );
  });

  test("once written, it says the failing legs are marked and to check them", () => {
    const text = P.shorterWritten(s);
    expect(text).toContain("13.0 nm, 4.9 nm shorter");
    expect(text).toContain("102 m of it fails the route check (see the legs below)");
  });
});
