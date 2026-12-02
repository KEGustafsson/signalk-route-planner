import fc from "fast-check";
import type { LonLat } from "../../src/foundation/geo";
import type { Narrow } from "../../src/search/narrow";
import { entersAt, inside, narrowJoins, narrowRuns, narrowShare } from "../../src/search/narrow";
import { costShortcut } from "../../src/search/fallback";
import type { QuadNode, QuadTree } from "../../src/search/quadtree";

/** The length of a leg inside a square (`search/narrow.ts`), by which a shortcut is priced. */

const square = { x: 0, y: 0, size: 10 };

describe("a leg's length inside a square", () => {
  test("through, along an edge's line inside, and past it", () => {
    expect(inside(square, [-5, 5], [15, 5])).toBeCloseTo(10);
    expect(inside(square, [2, 2], [8, 8])).toBeCloseTo(Math.hypot(6, 6));
    expect(inside(square, [-5, -5], [15, 15])).toBeCloseTo(Math.hypot(10, 10));
    expect(inside(square, [-5, 12], [15, 12])).toBe(0);
    expect(inside(square, [5, 5], [5, 5])).toBe(0);
  });

  test("the parts in four squares that tile a larger one add up to the leg", () => {
    const quads = [
      { x: 0, y: 0, size: 5 },
      { x: 5, y: 0, size: 5 },
      { x: 0, y: 5, size: 5 },
      { x: 5, y: 5, size: 5 }
    ];
    const point = fc.tuple(
      fc.double({ min: 0, max: 10, noNaN: true }),
      fc.double({ min: 0, max: 10, noNaN: true })
    );
    fc.assert(
      fc.property(point, point, (a, b) => {
        const sum = quads.reduce((s, q) => s + inside(q, a, b), 0);
        return Math.abs(sum - Math.hypot(b[0] - a[0], b[1] - a[1])) < 1e-6;
      })
    );
  });
});

describe("a leg's share in narrow water", () => {
  // Two narrow squares west of x = 10, two wide ones east of it, meeting along y = 10.
  const leaves: QuadNode[] = [
    { id: 1, x: 0, y: 0, size: 10, state: "free" },
    { id: 2, x: 0, y: 10, size: 10, state: "free" },
    { id: 3, x: 10, y: 0, size: 10, state: "free" },
    { id: 4, x: 10, y: 10, size: 10, state: "free" }
  ];
  const tree = {
    units: (p: LonLat): [number, number] => [p[0], p[1]],
    leaves: (touches: (n: QuadNode) => boolean) => leaves.filter(touches),
    leafAt: (x: number, y: number) =>
      leaves.find((n) => x >= n.x && x < n.x + n.size && y >= n.y && y < n.y + n.size)
  } as unknown as QuadTree;
  const nar: Narrow = {
    weight: 1,
    entry: 300,
    entryUnits: 300,
    margin: 20,
    wide: (n) => n.x >= 10,
    fairway: () => false
  };

  test("a leg along the edge two narrow squares share counts that stretch once", () => {
    expect(narrowShare(nar, tree, [0, 10], [20, 10])).toBeCloseTo(0.5);
  });

  test("a leg enters a narrow stretch once, and not one it starts in", () => {
    // Wide x 10..20, narrow x 0..10: from the wide side in, one passage entered.
    expect(narrowRuns(nar, tree, [20, 10], [0, 10]).entries).toBe(1);
    expect(narrowRuns(nar, tree, [0, 10], [20, 10]).entries).toBe(0);
  });

  test("a passage is entered whatever each metre of it costs, 0 included", () => {
    const free: Narrow = { ...nar, weight: 0 };
    expect(narrowRuns(free, tree, [20, 10], [0, 10]).entries).toBe(1);
    expect(narrowShare(free, tree, [20, 10], [0, 10])).toBeCloseTo(0.5);
    expect(narrowJoins(free, tree)?.([20, 10], [10, 10], [0, 10])).toBe(300);
  });

  test("a passage is entered once wherever a waypoint falls on its boundary", () => {
    // Straight in, as one leg and split at the boundary x = 10.
    const one = narrowRuns(nar, tree, [20, 10], [0, 10]).entries;
    const split =
      narrowRuns(nar, tree, [20, 10], [10, 10]).entries +
      (entersAt(nar, tree, [20, 10], [10, 10], [0, 10]) ? 1 : 0) +
      narrowRuns(nar, tree, [10, 10], [0, 10]).entries;
    expect(split).toBe(one);
    // A turn inside narrow water, or on its boundary coming from it, enters nothing.
    expect(entersAt(nar, tree, [0, 5], [5, 5], [2, 8])).toBe(false);
    expect(entersAt(nar, tree, [5, 5], [10, 5], [5, 8])).toBe(false);
    // Out into wide water and back: entered again.
    expect(entersAt(nar, tree, [15, 5], [10, 5], [5, 8])).toBe(true);
  });

  test("a waypoint rounding puts just inside narrow water enters it once, at the join", () => {
    // Over the boundary x = 10 by 1e-12: the incoming leg's sliver is the join's.
    const w: LonLat = [10 - 1e-12, 10];
    const sliver =
      narrowRuns(nar, tree, [20, 10], w).entries +
      (entersAt(nar, tree, [20, 10], w, [0, 10]) ? 1 : 0) +
      narrowRuns(nar, tree, w, [0, 10]).entries;
    expect(sliver).toBe(1);
    // 0.01 inside: the incoming leg enters it, the join does not.
    const inside: LonLat = [9.99, 10];
    expect(narrowRuns(nar, tree, [20, 10], inside).entries).toBe(1);
    expect(entersAt(nar, tree, [20, 10], inside, [0, 10])).toBe(false);
  });

  test("pulling prices a shortcut's start from the route's last kept waypoint", () => {
    // Points: wide (15,5), narrow (5,5), the boundary (10,5), narrow (5,15). From (10,5) on to
    // (5,15) the route enters narrow water when it came from (15,5), not when it came from (5,5).
    const path: LonLat[] = [
      [15, 5],
      [5, 5],
      [10, 5],
      [5, 15]
    ];
    const priced = costShortcut(
      { ...tree, leafAt: tree.leafAt, units: tree.units } as unknown as QuadTree,
      path,
      () => 1,
      () => 1,
      undefined,
      narrowJoins(nar, tree)
    );
    const v = { status: "ok" as const, risk: 0, flags: [] };
    const fromPath = priced.score(v, 2, 3);
    const fromKept = priced.score(v, 2, 3, path[0]);
    expect(fromKept - fromPath).toBeCloseTo(300, 6);
  });

  test("no square is priced once the work is spent", () => {
    // Each wide-water query is one unit of work, and the limit is one.
    let queries = 0;
    const counted: Narrow = {
      ...nar,
      wide: (n) => {
        queries++;
        return nar.wide(n);
      }
    };
    narrowShare(counted, tree, [0, 10], [20, 10], () => queries >= 1);
    expect(queries).toBe(1);
  });

  test("a leg across the squares, and one of no length, as before", () => {
    expect(narrowShare(nar, tree, [0, 5], [20, 5])).toBeCloseTo(0.5);
    expect(narrowShare(nar, tree, [0, 5], [10, 15])).toBeCloseTo(1);
    expect(narrowShare(nar, tree, [5, 5], [5, 5])).toBe(0);
  });
});
