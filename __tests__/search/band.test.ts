import fc from "fast-check";
import type { LonLat } from "../../src/foundation/geo";
import { haversine } from "../../src/foundation/geo";
import type { Verdict } from "../../src/oracle/contract";
import type { ThetaGraph } from "../../src/search/band";
import {
  aroundTurns,
  bandAroundTurns,
  bandShortest,
  pieces,
  thetaStar
} from "../../src/search/band";
import { OK_ONLY, passes } from "../../src/search/passes";
import type { TautRule } from "../../src/search/taut";
import { taut } from "../../src/search/taut";
import type { Chart } from "../helpers/synthetic-oracle";
import { at, legVerdict, xy } from "../helpers/synthetic-oracle";

/**
 * Band refinement (plan §4.1 step 16): a route the search led round the long side of an islet
 * is moved to the short side, every leg checked; the taut string cannot, keeping its way round.
 */

const R = 10;
const open = { exhausted: () => false, pause: () => Promise.resolve() };
const strict: TautRule = {
  cost: (v) => (passes(v, OK_ONLY) ? 1 : Infinity),
  rank: (v) => (passes(v, OK_ONLY) ? 0 : 3),
  cutCorners: true,
  passing: true
};
const length = (p: readonly LonLat[]): number =>
  p.slice(1).reduce((s, b, k) => s + haversine(p[k] as LonLat, b), 0);

/** An islet just north of the straight line, and a reef on it: the way south of the islet is short. */
const ISLET: Chart = {
  obstacles: [
    { x: 2000, y: 150, r: 200 },
    { x: 2000, y: -400, r: 150 }
  ]
};
/** Round the islet's north side, as a search led by its squares may leave it. */
const NORTH: LonLat[] = [at(0, 0), at(1600, 500), at(2400, 500), at(4000, 0)];

describe("band refinement", () => {
  test("a route north of an islet is moved south of it, shorter, every leg passing", async () => {
    const check = (a: LonLat, b: LonLat): Verdict => legVerdict(ISLET, a, b, R);
    expect(NORTH.slice(1).every((b, k) => passes(check(NORTH[k] as LonLat, b), OK_ONLY))).toBe(
      true
    );
    const tight = await taut(NORTH, check, open, strict);
    const band = await bandShortest(NORTH, check, open, OK_ONLY);
    expect(band).toBeDefined();
    // Drawn tight after, as the planner does.
    const b = await taut(band as LonLat[], check, open, strict);
    expect(b.slice(1).every((q, k) => passes(check(b[k] as LonLat, q), OK_ONLY))).toBe(true);
    expect(b[0]).toEqual(NORTH[0]);
    expect(b[b.length - 1]).toEqual(NORTH[NORTH.length - 1]);
    // Between the islet (y −50 at its south) and the reef (y −250 at its north).
    const mid = b.map(xy).filter(([x]) => Math.abs(x - 2000) < 150);
    expect(mid.length === 0 || mid.every(([, y]) => y < -50 && y > -250)).toBe(true);
    // The taut string keeps the north side, about 4076 m; the band's way south about 4002 m.
    expect(length(b)).toBeLessThan(length(tight) - 50);
  });

  test("with its work spent, it answers none", async () => {
    let n = 0;
    const check = (a: LonLat, b: LonLat): Verdict => {
      n++;
      return legVerdict(ISLET, a, b, R);
    };
    const spent = { exhausted: () => n > 20, pause: () => Promise.resolve() };
    expect(await bandShortest(NORTH, check, spent, OK_ONLY)).toBeUndefined();
  });

  test("a route its band cannot shorten comes back no longer, its ends kept", async () => {
    // Open water: the straight line, a bent route's way, is what the grid finds near it.
    const check = (a: LonLat, b: LonLat): Verdict => legVerdict({ obstacles: [] }, a, b, R);
    const bent: LonLat[] = [at(0, 0), at(1000, 300), at(3000, 0)];
    const b = (await bandShortest(bent, check, open, OK_ONLY)) as LonLat[];
    expect(length(b)).toBeLessThanOrEqual(length(bent));
    expect(b[0]).toEqual(bent[0]);
    expect(b[b.length - 1]).toEqual(bent[2]);
  });

  test("pieces cover the route, each joined to the next where it was cut", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(fc.integer({ min: -5000, max: 5000 }), fc.integer({ min: -5000, max: 5000 })),
          {
            minLength: 2,
            maxLength: 8
          }
        ),
        fc.integer({ min: 500, max: 6000 }),
        fc.boolean(),
        (pts, window, half) => {
          const route = pts.map(([x, y]) => at(x, y));
          const ps = pieces(route, window, half ? window / 2 : 0);
          const lastPiece = ps[ps.length - 1] ?? [];
          const joins = ps.slice(1).every((p, k) => {
            const prev = ps[k] as LonLat[];
            return haversine(prev[prev.length - 1] as LonLat, p[0] as LonLat) < 1e-6;
          });
          const total = ps.reduce((s, p) => s + length(p), 0);
          const longest = Math.max(...ps.map(length));
          return (
            joins &&
            Math.abs(total - length(route)) <= 1e-3 * length(route) + 1e-6 &&
            longest <= window * 1.001 &&
            ps[0]?.[0] === route[0] &&
            lastPiece[lastPiece.length - 1] === route[route.length - 1]
          );
        }
      )
    );
  });

  test("round its turns, a fine grid takes a gap between two islets the route went round", async () => {
    // Two islets with a gap between them, 25 m of the hull's track; the route round the north.
    const chart: Chart = {
      obstacles: [
        { x: 2000, y: -310, r: 300 },
        { x: 2000, y: 335, r: 300 }
      ]
    };
    const check = (a: LonLat, b: LonLat): Verdict => legVerdict(chart, a, b, R);
    const round: LonLat[] = [at(0, 12), at(1500, 700), at(2500, 700), at(4000, 12)];
    expect(round.slice(1).every((q, k) => passes(check(round[k] as LonLat, q), OK_ONLY))).toBe(
      true
    );
    const fine = await bandAroundTurns(round, check, open, OK_ONLY, {
      step: 30,
      width: 800,
      reach: 1500
    });
    const b = await taut(fine as LonLat[], check, open, strict);
    expect(b.slice(1).every((q, k) => passes(check(b[k] as LonLat, q), OK_ONLY))).toBe(true);
    expect(b[0]).toEqual(round[0]);
    expect(b[b.length - 1]).toEqual(round[3]);
    // Through the gap: about 4000 m, where the way round is over 4500.
    expect(length(b)).toBeLessThan(4100);
  });

  test("turns run together over 40 km are searched a window at a time", async () => {
    // A zigzag turning every 600 m: its stretches round the turns join into one.
    const zigzag = Array.from({ length: 68 }, (_, k) => at(k * 600, k % 2 === 0 ? 0 : 40));
    let longest = 0;
    const check = (a: LonLat, b: LonLat): Verdict => {
      longest = Math.max(longest, haversine(a, b));
      return { status: "ok", risk: 0, flags: [] };
    };
    const fine = await bandAroundTurns(zigzag, check, open, OK_ONLY);
    expect(fine?.[0]).toEqual(zigzag[0]);
    expect(fine?.at(-1)).toEqual(zigzag.at(-1));
    // No leg reaches past its window, 8 km of route and the band's width round it.
    expect(longest).toBeGreaterThan(5000);
    expect(longest).toBeLessThan(8600);
  });

  test("the stretches round turns and the straight legs between cover the route, alternating", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(fc.integer({ min: -5000, max: 5000 }), fc.integer({ min: -5000, max: 5000 })),
          { minLength: 2, maxLength: 8 }
        ),
        fc.integer({ min: 50, max: 3000 }),
        (pts, reach) => {
          const route = pts.map(([x, y]) => at(x, y));
          const ps = aroundTurns(route, reach);
          const total = ps.reduce((sum, p) => sum + length(p.piece), 0);
          const alternate = ps.slice(1).every((p, k) => p.turn !== ps[k]?.turn);
          const joins = ps.slice(1).every((p, k) => {
            const prev = ps[k]?.piece ?? [];
            return haversine(prev[prev.length - 1] as LonLat, p.piece[0] as LonLat) < 1e-6;
          });
          // A route with no turn is one straight piece.
          const none = route.length > 2 || (ps.length === 1 && ps[0]?.turn === false);
          return (
            alternate &&
            joins &&
            none &&
            Math.abs(total - length(route)) <= 1e-3 * length(route) + 1e-6
          );
        }
      )
    );
  });
});

describe("lazy Theta* on the band", () => {
  /** A graph of `pos` with neighbours `nb`, the legs listed in `pass` passing, the last node the goal. */
  const graph = (pos: [number, number][], nb: number[][], pass: [number, number][]): ThetaGraph => {
    const ok = new Set(pass.map(([a, b]) => `${Math.min(a, b)}-${Math.max(a, b)}`));
    return {
      size: pos.length,
      samples: pos,
      pos: (i) => pos[i] as [number, number],
      neighbours: (i) => nb[i] as number[],
      leg: (u, v) => ok.has(`${Math.min(u, v)}-${Math.max(u, v)}`)
    };
  };
  /** Whether `path` starts at the start and every leg of it passes. */
  const sound = (g: ThetaGraph, path: number[] | "work" | undefined): boolean =>
    path === undefined ||
    (path !== "work" &&
      path[0] === 0 &&
      path.slice(1).every((v, k) => g.leg(path[k] as number, v)));

  test("a point reset for want of a passing leg is not closed by its stale heap entry", async () => {
    // Found by search over small graphs (review planner-search, 2026-12-07): the goal is reached
    // twice, reset when no leg to it passes, then taken by its older entry with no parent.
    const g = graph(
      [
        [0, 0],
        [1, -1],
        [1, 1],
        [4, 1],
        [0, 2],
        [5, 0]
      ],
      [
        [1, 2, 4, 5],
        [0, 2, 3, 4, 5],
        [0, 1, 3],
        [1, 2, 5],
        [0, 1],
        [0, 1, 3]
      ],
      [
        [0, 2],
        [0, 3],
        [0, 4],
        [1, 2],
        [1, 3],
        [2, 4]
      ]
    );
    expect(await thetaStar(g, open)).toBeUndefined();
  });

  test("property: every path starts at the start and every leg of it passes", async () => {
    const graphs = fc
      .integer({ min: 5, max: 7 })
      .chain((n) =>
        fc.record({
          inner: fc.array(
            fc.tuple(fc.integer({ min: 0, max: 4 }), fc.integer({ min: -2, max: 2 })),
            {
              minLength: n - 2,
              maxLength: n - 2
            }
          ),
          edges: fc.array(fc.boolean(), { minLength: n * n, maxLength: n * n }),
          legs: fc.array(fc.boolean(), { minLength: n * n, maxLength: n * n })
        })
      )
      .map(({ inner, edges, legs }) => {
        const pos: [number, number][] = [[0, 0], ...inner, [5, 0]];
        const n = pos.length;
        const nb: number[][] = pos.map(() => []);
        const pass: [number, number][] = [];
        for (let a = 0; a < n; a++) {
          for (let b = a + 1; b < n; b++) {
            if (edges[a * n + b] === true) {
              (nb[a] as number[]).push(b);
              (nb[b] as number[]).push(a);
            }
            if (legs[a * n + b] === true) {
              pass.push([a, b]);
            }
          }
        }
        return graph(pos, nb, pass);
      });
    await fc.assert(
      fc.asyncProperty(graphs, async (g) => sound(g, await thetaStar(g, open))),
      { numRuns: 2000 }
    );
  });
});
