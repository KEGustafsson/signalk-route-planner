import type { LonLat } from "../../src/foundation/geo";
import type { PlanningApiV1, Reply } from "../../src/oracle/contract";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { NOT_CURRENT, NOT_LISTED, partWarnings, routeWarnings } from "../../src/plan/warnings";
import type { Circle } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * The navigational warnings on a planned route (plan §4.6): signalk-underkeel's route check lists
 * them for each part, and the plan lists those of every part.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-11-18T07:00:00Z");
const NOTICE = "Not a substitute for the official broadcast.";

const current = (sourceId: string) => ({ sourceId, name: sourceId, state: "current" });
const w = (key: string) => ({ key, authority: "Traficom", text: { en: key } });

function checked(warnings: object[], sources: object[] = [current("traficom")]) {
  return { checked: true, warnings, sources, notice: NOTICE };
}

describe("a route's warnings from its parts' route checks", () => {
  test("each warning and each source once, in route order", () => {
    expect(
      routeWarnings([
        checked([w("A"), w("B")]),
        checked([w("B"), w("C")], [current("traficom"), current("niord-dk")])
      ])
    ).toEqual({
      checked: true,
      warnings: [w("A"), w("B"), w("C")],
      sources: [current("traficom"), current("niord-dk")],
      notice: NOTICE
    });
  });

  test("a source one part saw as not current stays so, and none current is said", () => {
    const stale = { ...current("traficom"), state: "stale", reason: "no read for 7 h" };
    expect(routeWarnings([checked([]), checked([], [stale])])).toEqual({
      checked: true,
      warnings: [],
      sources: [stale],
      notice: NOTICE,
      reason: NOT_CURRENT
    });
    expect(routeWarnings([checked([], [stale]), checked([])])).toMatchObject({
      sources: [stale],
      reason: NOT_CURRENT
    });
  });

  test("a part read as its reply comes keeps the state that reply gave", () => {
    const source: Record<string, unknown> = { ...current("traficom"), state: "stale" };
    const first = partWarnings(checked([], [source]));
    source.state = "current";
    expect(routeWarnings([first, checked([], [source])])).toMatchObject({
      sources: [{ sourceId: "traficom", state: "stale" }],
      reason: NOT_CURRENT
    });
    expect(partWarnings(first)).toEqual(first);
  });

  test("one part not checked leaves the route not checked, with its reason", () => {
    const off = { checked: false, reason: "signalk-navwarnings is not running in this server" };
    expect(routeWarnings([checked([w("A")]), off])).toEqual(off);
  });

  test.each([
    ["no part", [], NOT_LISTED],
    ["a check that lists none", [checked([w("A")]), undefined], NOT_LISTED],
    ["an unchecked part without a reason", [{ checked: false }], NOT_LISTED],
    [
      "a warning without a key",
      [checked([{ authority: "x" }])],
      `${NOT_LISTED}: its list could not be read`
    ],
    [
      "a source without a state",
      [checked([], [{ sourceId: "x" }])],
      `${NOT_LISTED}: its list could not be read`
    ],
    [
      "a list of sources with a hole",
      [checked([], Object.assign(new Array<object>(3), { 0: current("a"), 2: current("b") }))],
      `${NOT_LISTED}: its list could not be read`
    ],
    [
      "a list of warnings with a hole",
      [checked(new Array<object>(2).fill(w("A"), 0, 1))],
      `${NOT_LISTED}: its list could not be read`
    ]
  ])("%s leaves the warnings not checked", (_name, parts, reason) => {
    expect(routeWarnings(parts)).toEqual({ checked: false, reason });
  });
});

/** A closed inlet 50 m wide along y = 0, open to the sea east of x = 600 (as harbour.test.ts). */
function inlet(): Circle[] {
  const walls: Circle[] = [];
  for (let x = -60; x <= 600; x += 10) {
    walls.push({ x, y: 40, r: 15 }, { x, y: -40, r: 15 });
  }
  walls.push({ x: -60, y: 0, r: 40 });
  return walls;
}

interface Body {
  status: string;
  route: { coordinates: LonLat[] };
  check: {
    legs: { status: string; navWarnings?: string[] }[];
    parts: { part: string; legs: [number, number] }[];
    navWarnings: unknown;
  };
}

/**
 * The synthetic route check, each reply listing a warning of its own call on each leg. With one
 * key per call, a route that kept only its first part's warnings would miss the others here.
 */
function warned(base: PlanningApiV1): PlanningApiV1 {
  let call = 0;
  return {
    ...base,
    async routeCheck(body, signal): Promise<Reply> {
      const r = await base.routeCheck(body, signal);
      const key = `W${call++}`;
      const b = r.body as { legs: object[] };
      return {
        ...r,
        body: {
          ...b,
          legs: b.legs.map((l) => ({ ...l, navWarnings: [key] })),
          navWarnings: checked([w(key)])
        }
      };
    }
  };
}

describe("a planned route's warnings", () => {
  const request = { from: at(20, 0), to: at(3000, 0), departure: NOW, speed: 3, xteLimit: 30 };
  const opts = { ...DEFAULT_PLAN, narrows: false };

  test("are those of every part, and leave the route and each leg's status as checked", async () => {
    const plain = (await plan(syntheticApi({ obstacles: inlet() }), request, NEVER, NOW, opts))
      .body as Body;
    const api = warned(syntheticApi({ obstacles: inlet() }));
    const body = (await plan(api, request, NEVER, NOW, opts)).body as Body;
    expect(body.check.parts.map((p) => p.part)).toEqual(["harbour", "route"]);
    const keys = body.check.parts.map((p) => body.check.legs[p.legs[0]]?.navWarnings?.[0]);
    expect(keys).toEqual([expect.stringMatching(/^W\d+$/), expect.stringMatching(/^W\d+$/)]);
    expect(keys[0]).not.toEqual(keys[1]);
    expect(body.check.navWarnings).toEqual({
      checked: true,
      warnings: keys.map((k) => w(k as string)),
      sources: [current("traficom")],
      notice: NOTICE
    });
    expect([body.status, body.route, body.check.legs.map((l) => l.status)]).toEqual([
      plain.status,
      plain.route,
      plain.check.legs.map((l) => l.status)
    ]);
  });

  test("say they were not checked when the route check does not list them", async () => {
    const body = (await plan(syntheticApi({ obstacles: inlet() }), request, NEVER, NOW, opts))
      .body as Body;
    expect(body.check.navWarnings).toEqual({ checked: false, reason: NOT_LISTED });
  });
});
