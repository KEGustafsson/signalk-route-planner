import type { LonLat } from "../../src/foundation/geo";
import { earnedNarrows } from "../../src/plan/narrow-gain";
import { DEFAULT_PLAN } from "../../src/plan/options";
import type { Part, Stage } from "../../src/plan/stages";
import { OK_ONLY } from "../../src/search/passes";
import type { Chart } from "../helpers/synthetic-oracle";
import { at, legStatus, syntheticApi, xy } from "../helpers/synthetic-oracle";

/**
 * Narrow water earns its place on the drawn route (plan §4.1 step 14, decision 2026-12-02): a
 * narrows passage stays only when the way round it at the request's corridor, drawn tight, is
 * longer by `narrowEntry` or more; else the way round takes its place.
 */

const NEVER = new AbortController().signal;
const NOW = Date.parse("2026-12-02T07:00:00Z");

/** Two islands of radius 300 across x = 3000, a sound 60 m wide between them on y = 0. */
const CHART: Chart = {
  obstacles: [
    { x: 3000, y: 330, r: 300 },
    { x: 3000, y: -330, r: 300 }
  ]
};

const PARTS: Part[] = [
  { kind: "route", coordinates: [at(0, 0), at(2500, 0)], xteLimit: 30 },
  { kind: "narrows", coordinates: [at(2500, 0), at(3500, 0)], xteLimit: 0 },
  { kind: "route", coordinates: [at(3500, 0), at(6000, 0)], xteLimit: 30 }
];

const lengthOf = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((sum, p, i) => {
    const [ax, ay] = xy(c[i] as LonLat);
    const [bx, by] = xy(p);
    return sum + Math.hypot(bx - ax, by - ay);
  }, 0);

async function earned(narrowEntry: number) {
  const api = syntheticApi(CHART);
  const params = { departure: NOW, until: NOW + 3_600_000, speed: 3, xteLimit: 30 };
  const st: Stage = {
    api,
    params,
    signal: NEVER,
    opts: { ...DEFAULT_PLAN, narrowEntry, maxWork: 2_000_000 },
    rule: OK_ONLY,
    fallback: false
  };
  const r = await api.session(params, NEVER, (s) =>
    earnedNarrows(s, PARTS, {
      st,
      budget: 2_000_000,
      xteLimit: 30,
      tighten: (route) => Promise.resolve(route)
    })
  );
  if (!r.ok) {
    throw new Error("no session");
  }
  return r.value;
}

describe("narrow water earns its place", () => {
  test("a passage that saves less than its entry gives way to the route round it", async () => {
    const { parts, replaced } = await earned(5000);
    expect(replaced).toBe(1);
    // One route part from end to end, every leg at the request's corridor.
    expect(parts.map((p) => [p.kind, p.xteLimit])).toEqual([["route", 30]]);
    const c = (parts[0] as Part).coordinates;
    expect(c[0]).toEqual(at(0, 0));
    expect(c[c.length - 1]).toEqual(at(6000, 0));
    const legs = c.slice(1).map((b, i) => legStatus(CHART, c[i] as LonLat, b, 40));
    expect(legs.every((s) => s === "ok")).toBe(true);
    // Round the islands is longer than the sound, but by less than the entry.
    expect(lengthOf(c) - 6000).toBeGreaterThan(0);
    expect(lengthOf(c) - 6000).toBeLessThan(5000);
  });

  test("a passage that saves more than its entry stays", async () => {
    const { parts, replaced } = await earned(50);
    expect(replaced).toBe(0);
    expect(parts).toEqual(PARTS);
  });

  test("no entry price, as for a route kept to lines: every passage stays, nothing searched", async () => {
    const { parts, replaced } = await earned(0);
    expect(replaced).toBe(0);
    expect(parts).toEqual(PARTS);
  });
});
