import fc from "fast-check";
import type { LonLat } from "../../src/foundation/geo";
import { coveredShare, frameAt, grownBox } from "../../src/foundation/geo";
import type { Session, Verdict } from "../../src/oracle/contract";
import { aStar } from "../../src/search/astar";
import { strictWeight } from "../../src/search/fallback";
import type { QuadNode } from "../../src/search/quadtree";
import { QuadTree } from "../../src/search/quadtree";
import { Neighbours } from "../../src/search/neighbours";

/** The quadtree's adjacency, on a chart where only chosen unit squares are free. */

function treeWith(free: (x: number, y: number) => boolean, queries = { n: 0 }, maxLeaf = 8) {
  const holder: { tree?: QuadTree; boxes: number } = { boxes: 0 };
  const verdict = (ok: boolean): Verdict => ({
    status: ok ? "ok" : "fail",
    risk: ok ? 0 : 1,
    flags: []
  });
  const session: Session = {
    halfWidth: 0,
    box(sw, ne) {
      holder.boxes++;
      queries.n++;
      const t = holder.tree as QuadTree;
      const [x0, y0] = t.units(sw);
      const [x1, y1] = t.units(ne);
      const x = Math.round(x0);
      const y = Math.round(y0);
      return verdict(Math.round(x1 - x0) === 1 && Math.round(y1 - y0) === 1 && free(x, y));
    },
    segment: () => verdict(false),
    work: () => 0,
    pause: () => Promise.resolve()
  };
  const tree = new QuadTree(
    { frame: frameAt([22, 60]), x0: 0, y0: 0, unit: 10, side: 8, maxLeaf },
    session
  );
  holder.tree = tree;
  return Object.assign(tree, { boxesAsked: () => holder.boxes });
}

const limits = { exhausted: () => false, pause: () => Promise.resolve(), every: 64 };

describe("quadtree adjacency", () => {
  test("a diagonal channel one square wide is crossed through the squares' shared corners", async () => {
    const tree = treeWith((x, y) => x === y);
    const from = tree.leafAt(0.5, 0.5);
    const to = tree.leafAt(7.5, 7.5);
    expect(from?.state).toBe("free");
    const r = await aStar(tree, from as never, [0.5, 0.5], to as never, [7.5, 7.5], limits);
    expect(r.found).toBe(true);
    // Through the corners (1,1) … (7,7), never off the diagonal.
    const points = r.found ? r.points : [];
    expect(points.every(([x, y]) => Math.abs(x - y) < 1e-9)).toBe(true);
  });

  test("squares that do not meet, even at a corner, are not joined", async () => {
    const tree = treeWith((x, y) => (x === 0 && y === 0) || (x === 2 && y === 2));
    const r = await aStar(
      tree,
      tree.leafAt(0.5, 0.5) as never,
      [0.5, 0.5],
      tree.leafAt(2.5, 2.5) as never,
      [2.5, 2.5],
      limits
    );
    expect(r.found).toBe(false);
  });

  test("an edge neighbour is not also a corner neighbour", () => {
    const tree = treeWith((x, y) => y === 0 && x < 3);
    const n = tree.leafAt(1.5, 0.5);
    const ids = tree.neighbours(n as never).map((m) => m.node.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(2);
  });

  test("an expansion stops classifying its neighbours at the work limit", async () => {
    // Only the start square and the far corner are free: the start's neighbours split down
    // to unit squares, many queries in one expansion.
    const queries = { n: 0 };
    const tree = treeWith((x, y) => (x === 0 && y === 0) || (x === 7 && y === 7), queries);
    const from = tree.leafAt(0.5, 0.5);
    const to = tree.leafAt(7.5, 7.5);
    const cap = queries.n + 1;
    const r = await aStar(tree, from as never, [0.5, 0.5], to as never, [7.5, 7.5], {
      ...limits,
      exhausted: () => queries.n >= cap
    });
    expect(r).toMatchObject({ found: false, reason: "work" });
    expect(queries.n).toBeLessThanOrEqual(cap);
  });
});

/**
 * The neighbours as they are defined: of the leaves touching `n`, in the order a walk from the
 * root finds them, those sharing its east, west, north and south edge, then the first at each
 * corner, north-east, north-west, south-east and south-west.
 */
function neighboursByDefinition(
  tree: QuadTree,
  n: QuadNode,
  enter: (m: QuadNode) => boolean
): { id: number; portal: [number, number] }[] {
  const x1 = n.x + n.size;
  const y1 = n.y + n.size;
  const ring = tree
    .leaves((m) => m.x <= x1 && n.x <= m.x + m.size && m.y <= y1 && n.y <= m.y + m.size, false)
    .filter((m) => m !== n && (m.state === "unknown" || enter(m)));
  const mid = (a0: number, a1: number, b0: number, b1: number): number =>
    (Math.max(a0, b0) + Math.min(a1, b1)) / 2;
  const overlap = (a0: number, a1: number, b0: number, b1: number): boolean =>
    Math.max(a0, b0) < Math.min(a1, b1);
  const sides: { id: number; portal: [number, number] }[][] = [[], [], [], []];
  const corners: ({ id: number; portal: [number, number] } | undefined)[] = [];
  for (const m of ring) {
    const mx1 = m.x + m.size;
    const my1 = m.y + m.size;
    if (overlap(n.y, y1, m.y, my1)) {
      if (m.x <= x1 && x1 < mx1) {
        sides[0]?.push({ id: m.id, portal: [x1, mid(n.y, y1, m.y, my1)] });
      }
      if (m.x < n.x && n.x <= mx1) {
        sides[1]?.push({ id: m.id, portal: [n.x, mid(n.y, y1, m.y, my1)] });
      }
    }
    if (overlap(n.x, x1, m.x, mx1)) {
      if (m.y <= y1 && y1 < my1) {
        sides[2]?.push({ id: m.id, portal: [mid(n.x, x1, m.x, mx1), y1] });
      }
      if (m.y < n.y && n.y <= my1) {
        sides[3]?.push({ id: m.id, portal: [mid(n.x, x1, m.x, mx1), n.y] });
      }
    }
    const east = m.x === x1;
    const north = m.y === y1;
    if ((east || mx1 === n.x) && (north || my1 === n.y)) {
      corners[(east ? 0 : 1) + (north ? 0 : 2)] ??= {
        id: m.id,
        portal: [east ? x1 : n.x, north ? y1 : n.y]
      };
    }
  }
  return [...sides.flat(), ...corners.filter((c) => c !== undefined)];
}

// A coordinate on a square's edge as often as inside one: the edge goes east or north.
const onOrIn = fc.oneof(fc.nat(8), fc.double({ min: 0, max: 8, noNaN: true }));

describe("the neighbour walk", () => {
  test("property: gives the neighbours their definition gives, in its order", () => {
    fc.assert(
      fc.property(
        fc.array(fc.boolean(), { minLength: 64, maxLength: 64 }),
        fc.array(fc.tuple(fc.nat(7), fc.nat(7)), { maxLength: 12 }),
        fc.boolean(),
        (cells, asked, classify) => {
          const tree = treeWith((x, y) => cells[y * 8 + x] === true);
          // Some squares are classified first, the rest stay as the walk finds them.
          for (const [x, y] of asked) {
            tree.leafAt(x + 0.5, y + 0.5);
          }
          const enter = (m: QuadNode): boolean => m.state === "free";
          return tree
            .leaves(() => true, false)
            .every((n) => {
              const got = tree
                .neighbours(n, enter, classify)
                .map((f) => ({ id: f.node.id, portal: f.portal }));
              return JSON.stringify(got) === JSON.stringify(neighboursByDefinition(tree, n, enter));
            });
        }
      )
    );
  });

  test("property: one walk round a split square gives each child the neighbours outside it a walk round the child gives", () => {
    fc.assert(
      fc.property(
        fc.array(fc.boolean(), { minLength: 64, maxLength: 64 }),
        fc.array(fc.tuple(fc.nat(7), fc.nat(7), fc.boolean()), { maxLength: 12 }),
        fc.tuple(fc.nat(7), fc.nat(7)),
        fc.constantFrom(1, 2, 8),
        fc.nat(),
        (cells, asked, [px, py], maxLeaf, seed) => {
          const free = (x: number, y: number): boolean => cells[y * 8 + x] === true;
          const [one, each] = [
            treeWith(free, { n: 0 }, maxLeaf),
            treeWith(free, { n: 0 }, maxLeaf)
          ];
          // Squares over the asked points split down to them, some classified, as A* leaves the
          // squares round one it takes off its queue: free, blocked or unknown (CodeRabbit on
          // PR #49, 2026-12-08: none were classified, so `closed` never met an expanded square).
          for (const t of [one, each]) {
            for (const [x, y, classify] of asked) {
              t.leaves(
                (n) => n.x <= x && x < n.x + n.size && n.y <= y && y < n.y + n.size,
                classify
              );
            }
          }
          // The square to split: the unknown leaf over (px, py), as A* takes one off its queue.
          const pick = (t: QuadTree): QuadNode | undefined =>
            t
              .leaves(
                (n) => n.x <= px && px < n.x + n.size && n.y <= py && py < n.y + n.size,
                false
              )
              .find((n) => n.state === "unknown" && n.size > 1);
          const [a, b] = [pick(one), pick(each)];
          if (!a || !b) {
            return true;
          }
          one.resolve(a);
          each.resolve(b);
          if (a.state !== "split") {
            return true;
          }
          // Expanded squares: some of the leaves outside the split one, by a seed.
          const closed = (m: QuadNode): boolean =>
            m.state !== "unknown" && (m.id * 7 + seed) % 3 !== 0;
          const inside = (n: QuadNode, m: QuadNode): boolean =>
            m.x >= n.x && m.x < n.x + n.size && m.y >= n.y && m.y < n.y + n.size;
          const got: string[] = [];
          const walked = one.childNeighbours(a, closed, new Neighbours(), (c, found) => {
            got.push(JSON.stringify([c.id, found.nodes.map((m) => m.id), found.px, found.py]));
          });
          const want = (b.children as QuadNode[]).map((c) => {
            const found = each.neighbours(c, closed, false).filter((f) => !inside(b, f.node));
            return JSON.stringify([
              c.id,
              found.map((f) => f.node.id),
              found.map((f) => f.portal[0]),
              found.map((f) => f.portal[1])
            ]);
          });
          const shape = (t: QuadTree): string =>
            JSON.stringify(
              t.leaves(() => true, false).map((n) => [n.id, n.x, n.y, n.size, n.state])
            );
          // Where it walks, the same lists, and the tree as the walks round each child left it.
          return (
            !walked || (JSON.stringify(got) === JSON.stringify(want) && shape(one) === shape(each))
          );
        }
      ),
      { numRuns: 300 }
    );
  });

  test("property: the leaf at a point is the one the walk over the leaves holding it finds", () => {
    fc.assert(
      fc.property(
        fc.array(fc.boolean(), { minLength: 64, maxLength: 64 }),
        fc.array(fc.tuple(onOrIn, onOrIn), {
          minLength: 1,
          maxLength: 20
        }),
        (cells, points) => {
          const free = (x: number, y: number): boolean => cells[y * 8 + x] === true;
          const direct = treeWith(free);
          const walked = treeWith(free);
          return points.every(([ux, uy]) => {
            const cx = Math.min(ux, 8 - 1e-9);
            const cy = Math.min(uy, 8 - 1e-9);
            const [byWalk] = walked.leaves(
              (n) => cx >= n.x && cx < n.x + n.size && cy >= n.y && cy < n.y + n.size
            );
            const leaf = direct.leafAt(ux, uy);
            return (
              leaf !== undefined &&
              byWalk !== undefined &&
              [leaf.x, leaf.y, leaf.size, leaf.state].join() ===
                [byWalk.x, byWalk.y, byWalk.size, byWalk.state].join() &&
              direct.boxesAsked() === walked.boxesAsked()
            );
          });
        }
      )
    );
  });
});

describe("a step cost into a square", () => {
  test("is paid into a square of weight 1 classified only once it is reached", async () => {
    // A wall down column 4 with gaps at rows 3 and 7. Stepping into the gap at row 3 costs 100
    // units: the way through the gap at row 7, about 8 units longer, is the cheaper.
    const tree = treeWith((x, y) => x !== 4 || y === 3 || y === 7);
    const r = await aStar(
      tree,
      tree.leafAt(0.5, 3.5) as never,
      [0.5, 3.5],
      tree.leafAt(7.5, 3.5) as never,
      [7.5, 3.5],
      { ...limits, step: (_from, to) => (to.x === 4 && to.y === 3 ? 100 : 0) }
    );
    expect(r.found).toBe(true);
    const points = r.found ? r.points : [];
    // Across column 4 at row 7, never at row 3.
    const across = points.filter(([x]) => x >= 4 && x <= 5);
    expect(across.length).toBeGreaterThan(0);
    expect(across.every(([, y]) => y >= 7)).toBe(true);
  });
});

describe("a length bound", () => {
  // A U-shaped channel: down column 0, along row 0, up column 7. Its way from (0.5, 7.5) to
  // (7.5, 7.5) is about 21 units; the straight line is 7.
  const u = (x: number, y: number): boolean => x === 0 || y === 0 || x === 7;
  const ends = (tree: QuadTree) =>
    [
      tree.leafAt(0.5, 7.5) as never,
      [0.5, 7.5],
      tree.leafAt(7.5, 7.5) as never,
      [7.5, 7.5]
    ] as const;

  test("finds the same way while the way is shorter than the bound", async () => {
    const free = treeWith(u);
    const [a, p, b, q] = ends(free);
    const unbound = await aStar(free, a, [...p], b, [...q], limits);
    const bound = treeWith(u);
    const [c, r, d, t] = ends(bound);
    const bounded = await aStar(bound, c, [...r], d, [...t], { ...limits, bound: 30 });
    expect(bounded.found && unbound.found && bounded.points).toEqual(
      unbound.found && unbound.points
    );
  });

  test("gives up, classifying fewer squares, when no way can be shorter than the bound", async () => {
    const queries = { n: 0 };
    const unbound = { n: 0 };
    const free = treeWith(u, unbound);
    const [a, p, b, q] = ends(free);
    expect((await aStar(free, a, [...p], b, [...q], limits)).found).toBe(true);
    // A way must be shorter than 15 units: the U, about 21, cannot be.
    const tree = treeWith(u, queries);
    const [c, r, d, t] = ends(tree);
    const bounded = await aStar(tree, c, [...r], d, [...t], { ...limits, bound: 15 });
    expect(bounded).toMatchObject({ found: false, reason: "bound" });
    expect(queries.n).toBeLessThan(unbound.n);
    // Below the straight line nothing at all is asked.
    const none = { n: 0 };
    const t2 = treeWith(u, none);
    const [e, s2, f, g] = ends(t2);
    const before = none.n;
    expect((await aStar(t2, e, [...s2], f, [...g], { ...limits, bound: 6 })).found).toBe(false);
    expect(none.n).toBe(before);
  });
});

describe("a length bound under weights", () => {
  // The review's door (planner-search, 2026-12-07): 64 × 64 free unit squares; a zone of weight
  // 3 open only round its top; a wall with one door both ways pass; a second wall forcing a
  // detour after it. The shortest way crosses the zone, the cheapest goes round it, and a
  // square past the door keeps the cheaper, longer arrival.
  const OK: Verdict = { status: "ok", risk: 0, flags: [] };
  const session: Session = {
    halfWidth: 5,
    box: () => OK,
    segment: () => OK,
    work: () => 0,
    pause: () => Promise.resolve()
  };
  const inZone = (n: QuadNode): boolean => n.x >= 10 && n.x < 20 && n.y < 43;
  const inWall = (n: QuadNode): boolean =>
    (n.x >= 44 && n.x < 46 && n.y >= 12) || (n.x >= 30 && n.x < 32 && n.y !== 32);
  const weightAt =
    (zone: number) =>
    (n: QuadNode): number =>
      n.state !== "free" || inWall(n) ? Infinity : inZone(n) ? zone : 1;
  const lengthOf = (p: [number, number][]): number =>
    p.slice(1).reduce((s, b, k) => {
      const a = p[k] as [number, number];
      return s + Math.hypot(b[0] - a[0], b[1] - a[1]);
    }, 0);
  const start: [number, number] = [2.5, 32.5];
  const goal: [number, number] = [61.5, 32.5];
  async function run(zone: number, bound?: number, greed = 1, byLength?: number) {
    const tree = new QuadTree(
      { frame: frameAt([22, 60]), x0: -320, y0: -320, unit: 10, side: 64, maxLeaf: 1 },
      session
    );
    return aStar(
      tree,
      tree.leafAt(...start) as QuadNode,
      [...start],
      tree.leafAt(...goal) as QuadNode,
      [...goal],
      {
        ...limits,
        greed,
        weight: weightAt(zone),
        ...(bound !== undefined && { bound }),
        ...(byLength !== undefined && { byLength })
      }
    );
  }

  test("finds the way shorter than the bound the cheaper arrival hid", async () => {
    const short = await run(1);
    const cheap = await run(3);
    if (!short.found || !cheap.found) {
      throw new Error("no way on the open chart");
    }
    const bound = (lengthOf(short.points) + lengthOf(cheap.points)) / 2;
    expect(lengthOf(cheap.points)).toBeGreaterThan(bound);
    for (const greed of [1, 1.05]) {
      const r = await run(3, bound, greed);
      expect(r.found).toBe(true);
      expect(r.found && lengthOf(r.points)).toBeLessThan(bound);
    }
  });

  test("with no way under the bound, says the bound refused it", async () => {
    expect(await run(3, 40)).toMatchObject({ found: false, reason: "bound" });
  });

  test("the way by length alone keeps to its own, tighter bound", async () => {
    // CodeRabbit on PR #48 (2026-12-08): the pass by length alone drops the mode's costs, so a
    // way it finds must beat the route in hand outright, not within the slack the mode earns.
    const short = await run(1);
    const cheap = await run(3);
    if (!short.found || !cheap.found) {
      throw new Error("no way on the open chart");
    }
    const length = lengthOf(short.points);
    const bound = (length + lengthOf(cheap.points)) / 2;
    expect(await run(3, bound, 1, 0.9 * length)).toMatchObject({ found: false, reason: "bound" });
    const under = await run(3, bound, 1, (length + bound) / 2);
    expect(under.found && lengthOf(under.points)).toBeLessThan((length + bound) / 2);
  });
});

describe("nearest free squares", () => {
  test("best first: the nearest accepted squares, without classifying the whole disc", () => {
    const tree = treeWith((x, y) => (x === 1 && y === 6) || (x === 5 && y === 5));
    const near = tree.nearest(0.5, 0.5, 8, (n) => n.state === "free", 1);
    expect(near.map((n) => [n.x, n.y])).toEqual([[1, 6]]);
    // Resolving every square of the 8 × 8 region asks 1 + 4 + 16 + 64 = 85 boxes.
    expect(tree.boxesAsked()).toBeLessThan(85);
    // Nothing within the radius: none, and nothing beyond it is asked about.
    const none = treeWith(() => false);
    expect(none.nearest(0.5, 0.5, 2, (n) => n.state === "free", 1)).toEqual([]);
    expect(none.boxesAsked()).toBeLessThan(85);
  });
});

describe("weighted A*", () => {
  test("with a heuristic weight the path still joins start and goal through free squares", async () => {
    const tree = treeWith((x, y) => x === 0 || y === 7 || x === 7);
    const from = tree.leafAt(0.5, 0.5);
    const to = tree.leafAt(7.5, 0.5);
    const r = await aStar(tree, from as never, [0.5, 0.5], to as never, [7.5, 0.5], {
      ...limits,
      greed: 1.5
    });
    expect(r.found).toBe(true);
    const points = r.found ? r.points : [];
    // Up the west side, along the top and down the east: from start to goal, and every
    // segment within one free strip (a strip is a rectangle, so a segment with both ends in
    // it stays in it), so none cuts across the blocked interior.
    const strips = [
      ([x]: number[]) => (x as number) <= 1,
      ([, y]: number[]) => (y as number) >= 7,
      ([x]: number[]) => (x as number) >= 7
    ];
    const inOne = points.slice(1).every((b, k) => {
      const a = points[k] as number[];
      return strips.some((s) => s(a) && s(b));
    });
    expect({ start: points[0], goal: points.at(-1), inOne }).toEqual({
      start: [0.5, 0.5],
      goal: [7.5, 0.5],
      inOne: true
    });
  });
});

/** A chart of unit squares, each `ok`, `marginal` (at risk `r`), or failing; larger boxes fail. */
function costedTree(kind: (x: number, y: number) => "ok" | "fail" | number) {
  const holder: { tree?: QuadTree } = {};
  const session: Session = {
    halfWidth: 0,
    box(sw, ne) {
      const t = holder.tree as QuadTree;
      const [x0, y0] = t.units(sw);
      const [x1, y1] = t.units(ne);
      if (Math.round(x1 - x0) !== 1 || Math.round(y1 - y0) !== 1) {
        return { status: "fail", risk: 1, flags: [] };
      }
      const k = kind(Math.round(x0), Math.round(y0));
      return k === "ok"
        ? { status: "ok", risk: 0, flags: [] }
        : k === "fail"
          ? { status: "fail", risk: 1, flags: [] }
          : { status: "marginal", risk: k, flags: [] };
    },
    segment: () => ({ status: "fail", risk: 1, flags: [] }),
    work: () => 0,
    pause: () => Promise.resolve()
  };
  const tree = new QuadTree(
    { frame: frameAt([22, 60]), x0: 0, y0: 0, unit: 10, side: 8, maxLeaf: 8 },
    session
  );
  holder.tree = tree;
  return tree;
}

/** A path's cost: each piece's length at the weight of the square it lies in. */
function pathCost(tree: QuadTree, points: [number, number][]): number {
  let cost = 0;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1] as [number, number];
    const [bx, by] = points[i] as [number, number];
    const leaf = tree.leafAt((ax + bx) / 2, (ay + by) / 2);
    cost += Math.hypot(bx - ax, by - ay) * strictWeight(leaf as never);
  }
  return cost;
}

describe("lazy A* with marginal squares", () => {
  test("a marginal square is not entered when its flags close it", () => {
    const leaf = (flags: string[]) =>
      ({ state: "marginal", verdict: { status: "marginal", risk: 0.01, flags } }) as never;
    expect(strictWeight(leaf([]))).toBeCloseTo(11);
    expect(strictWeight(leaf(["LAND"]))).toBe(Infinity);
    expect(strictWeight(leaf(["ENTRY_PROHIBITED"]))).toBe(Infinity);
  });

  test("property: lazy classification finds as cheap a path as a fully classified tree", async () => {
    const cell = fc.oneof(
      fc.constant("ok" as const),
      fc.constant("fail" as const),
      fc.double({ min: 0.001, max: 0.01, noNaN: true })
    );
    await fc.assert(
      fc.asyncProperty(fc.array(cell, { minLength: 64, maxLength: 64 }), async (cells) => {
        const kind = (x: number, y: number): "ok" | "fail" | number =>
          (x === 0 && y === 0) || (x === 7 && y === 7) ? "ok" : (cells[y * 8 + x] as never);
        const run = async (tree: QuadTree) => {
          const from = tree.leafAt(0.5, 0.5);
          const to = tree.leafAt(7.5, 7.5);
          const r = await aStar(tree, from as never, [0.5, 0.5], to as never, [7.5, 7.5], {
            ...limits,
            weight: strictWeight
          });
          return r.found ? pathCost(tree, r.points) : Infinity;
        };
        const eager = costedTree(kind);
        eager.leaves(() => true);
        const full = await run(eager);
        const lazy = await run(costedTree(kind));
        return lazy <= full * (1 + 1e-9) + 1e-9;
      }),
      { numRuns: 200 }
    );
  });
});

describe("a corridor's squares", () => {
  /** Open water everywhere; the session's index lies within `within` alone. */
  function corridorTree(within: [number, number, number, number][] | undefined) {
    const asked: [LonLat, LonLat][] = [];
    const ok: Verdict = { status: "ok", risk: 0, flags: [] };
    const session: Session = {
      halfWidth: 5,
      box(sw, ne) {
        asked.push([sw, ne]);
        return ok;
      },
      segment: () => ok,
      work: () => 0,
      pause: () => Promise.resolve(),
      ...(within && { within })
    };
    const tree = new QuadTree(
      { frame: frameAt([22, 60]), x0: 0, y0: 0, unit: 10, side: 64, maxLeaf: 64 },
      session
    );
    return { tree, asked, session };
  }

  /** An L: a strip along the south edge, then one north along x 32–48, edge to edge. */
  function band(tree: QuadTree): [number, number, number, number][] {
    const box = (
      x0: number,
      y0: number,
      x1: number,
      y1: number
    ): [number, number, number, number] => {
      const sw = tree.lonLat(x0, y0);
      const ne = tree.lonLat(x1, y1);
      return [sw[0], sw[1], ne[0], ne[1]];
    };
    return [box(0, 0, 48, 16), box(32, 16, 48, 64)];
  }

  test("no box reaching past the corridor is asked; the search keeps inside it", async () => {
    const probe = corridorTree(undefined);
    const within = band(probe.tree);
    const { tree, asked, session } = corridorTree(within);
    const from = tree.leafAt(2, 4);
    const to = tree.leafAt(40, 60);
    expect(from?.state).toBe("free");
    expect(to?.state).toBe("free");
    const r = await aStar(tree, from as never, [2, 4], to as never, [40, 60], limits);
    expect(r.found).toBe(true);
    expect(asked.length).toBeGreaterThan(0);
    for (const [sw, ne] of asked) {
      expect(coveredShare(grownBox(sw, ne, session.halfWidth), within)).toBeGreaterThan(1 - 1e-9);
    }
    // Every point of the path lies inside the corridor's boxes.
    const inside = (p: [number, number]) => {
      const q = tree.lonLat(p[0], p[1]);
      return within.some((b) => q[0] >= b[0] && q[0] <= b[2] && q[1] >= b[1] && q[1] <= b[3]);
    };
    expect(r.found && r.points.every(inside)).toBe(true);
    expect(tree.unverified).toBeGreaterThan(0);
  });

  test("a square past the corridor is unverified for no coverage, unasked", () => {
    const probe = corridorTree(undefined);
    const { tree, asked } = corridorTree(band(probe.tree));
    const far = tree.leafAt(8, 56);
    expect(far?.state).toBe("unverified");
    expect(far?.verdict?.flags).toEqual(["NO_COVERAGE"]);
    expect(asked).toHaveLength(0);
  });
});

describe("coveredShare", () => {
  test("by area, over boxes that meet edge to edge", () => {
    const box = [0, 0, 2, 2] as const;
    expect(coveredShare(box, [])).toBe(0);
    expect(coveredShare(box, [[0, 0, 1, 2]])).toBeCloseTo(0.5);
    expect(
      coveredShare(box, [
        [-1, -1, 1, 3],
        [1, -1, 3, 3]
      ])
    ).toBeCloseTo(1);
    expect(coveredShare(box, [[5, 5, 6, 6]])).toBe(0);
  });
});
