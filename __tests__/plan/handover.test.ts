import type { LonLat } from "../../src/foundation/geo";
import { frameAt } from "../../src/foundation/geo";
import type { Session, Verdict } from "../../src/oracle/contract";
import { HarbourAllowance, stuckEnds, stuckWithin } from "../../src/plan/handover";
import { DEFAULT_PLAN } from "../../src/plan/options";
import type { QuadNode } from "../../src/search/quadtree";
import { QuadTree } from "../../src/search/quadtree";

/** Harbour handovers, on a chart of 10 m unit squares where only chosen squares are free. */

function treeWith(free: (x: number, y: number) => boolean, side = 64): QuadTree {
  return countedTree(free, side).tree;
}

/** `treeWith`, its session counting one work per box asked. */
function countedTree(
  free: (x: number, y: number) => boolean,
  side = 64
): { tree: QuadTree; session: Session } {
  let work = 0;
  const holder: { tree?: QuadTree } = {};
  const verdict = (ok: boolean): Verdict => ({ status: ok ? "ok" : "fail", risk: 0, flags: [] });
  const session: Session = {
    halfWidth: 0,
    box(sw, ne) {
      work++;
      const t = holder.tree as QuadTree;
      const [x0, y0] = t.units(sw);
      const [x1, y1] = t.units(ne);
      const unit = Math.round(x1 - x0) === 1 && Math.round(y1 - y0) === 1;
      return verdict(unit && free(Math.round(x0), Math.round(y0)));
    },
    segment: () => verdict(false),
    work: () => work,
    pause: () => Promise.resolve()
  };
  const tree = new QuadTree(
    { frame: frameAt([22, 60]), x0: 0, y0: 0, unit: 10, side, maxLeaf: side },
    session
  );
  holder.tree = tree;
  return { tree, session };
}

const STRICT = { enter: (n: QuadNode) => n.state === "free", joins: () => true };

describe("harbour handovers", () => {
  test("a handover on the way is offered first, though more than 24 squares lie nearer", () => {
    // 26 free squares in a row just behind the end, and one beyond them toward the other end.
    const tree = treeWith((x, y) => (y === 8 && x >= 20 && x <= 45) || (x === 32 && y === 23));
    const p = tree.lonLat(32.5, 10.5);
    const other = tree.lonLat(32.5, 1000);
    const stuck = stuckEnds(
      tree,
      [p, other],
      { start: true, end: false },
      { ...DEFAULT_PLAN, harbourMetres: 500 },
      { enter: (n) => n.state === "free", joins: () => true, exhausted: () => false }
    );
    const first = stuck !== "work" && stuck?.start?.[0];
    const [ux, uy] = tree.units(first as LonLat);
    expect([Math.round(ux * 2) / 2, Math.round(uy * 2) / 2]).toEqual([32.5, 23.5]);
  });
});

/**
 * The harbour allowance (`HarbourAllowance`): an end on land, with no water within
 * `harbourMetres`, once had every 10 m square of the disc classified, 12 M work on Open Data
 * Charts, and again at each retry at the boat's own timing (2026-12-20).
 */
describe("harbour allowance", () => {
  // All land: 256 × 256 squares of 10 m, the end in the middle, the disc 1 km across.
  const LAND = () => false;
  const ends = (tree: QuadTree): [LonLat, LonLat] => [
    tree.lonLat(128.5, 128.5),
    tree.lonLat(128.5, 250)
  ];
  const opts = { ...DEFAULT_PLAN, harbourMetres: 500 };
  const START = { start: true, end: false };
  const exhausted = () => false;

  test("an end with no water stops at the allowance, cut short, and offers no handover", () => {
    const { tree, session } = countedTree(LAND, 256);
    const allowance = new HarbourAllowance(2000);
    const found = stuckWithin(
      tree,
      session,
      ends(tree),
      START,
      opts,
      { ...STRICT, exhausted },
      allowance
    );
    // Cut, not finished: a fallback may not stand in for a handover it did not look for.
    expect(found).toBe("cut");
    // Stopped within one box of the allowance, where the whole disc is about 7 900 squares.
    expect(session.work()).toBeGreaterThanOrEqual(2000);
    expect(session.work()).toBeLessThanOrEqual(2001);
    expect(allowance.left).toBe(0);
  });

  test("the same disc swept whole without an allowance finds none, for scale", () => {
    const { tree, session } = countedTree(LAND, 256);
    expect(stuckEnds(tree, ends(tree), START, opts, { ...STRICT, exhausted })).toBeUndefined();
    expect(session.work()).toBeGreaterThan(7000);
  });

  test("a spent allowance makes a later search's handover query do no work", () => {
    const allowance = new HarbourAllowance(2000);
    const a = countedTree(LAND, 256);
    stuckWithin(a.tree, a.session, ends(a.tree), START, opts, { ...STRICT, exhausted }, allowance);
    // A second search of the same plan, in a session of its own, as a retry at another timing.
    const b = countedTree(LAND, 256);
    const found = stuckWithin(
      b.tree,
      b.session,
      ends(b.tree),
      START,
      opts,
      { ...STRICT, exhausted },
      allowance
    );
    expect(found).toBe("cut");
    expect(b.session.work()).toBe(0);
  });

  test("the search's own work limit still answers work, not no handover", () => {
    const { tree, session } = countedTree(LAND, 256);
    const limit = { ...STRICT, exhausted: () => session.work() >= 500 };
    const found = stuckWithin(
      tree,
      session,
      ends(tree),
      START,
      opts,
      limit,
      new HarbourAllowance(2000)
    );
    expect(found).toBe("work");
  });

  test("water within the allowance is offered as before, and its work is taken from it", () => {
    // Free water in a band 200 m north of the end.
    const free = (x: number, y: number) => y >= 148 && y <= 150;
    const plain = countedTree(free, 256);
    const before = stuckEnds(plain.tree, ends(plain.tree), START, opts, { ...STRICT, exhausted });
    const { tree, session } = countedTree(free, 256);
    const allowance = new HarbourAllowance(1_000_000);
    const found = stuckWithin(
      tree,
      session,
      ends(tree),
      START,
      opts,
      { ...STRICT, exhausted },
      allowance
    );
    expect(found).toEqual(before);
    expect(typeof found === "object" && found.start?.length).toBeGreaterThan(0);
    expect(allowance.left).toBe(1_000_000 - session.work());
  });

  test("an allowance spent between its two queries cuts the lookup short, the nearest not offered", () => {
    const free = (x: number, y: number) => y >= 148 && y <= 150;
    const { tree, session } = countedTree(free, 256);
    // Exactly the work the first query does to find the nearest water: none left for the second,
    // which would rank the water about as near; a harbour stage to the nearest alone could fall
    // back where a handover past it passes (CodeRabbit on PR #58).
    const nearestOnly = new HarbourAllowance(firstQueryWork(free));
    const found = stuckWithin(
      tree,
      session,
      ends(tree),
      START,
      opts,
      { ...STRICT, exhausted },
      nearestOnly
    );
    expect(found).toBe("cut");
  });
});

describe("harbour allowance at its last work", () => {
  test("a lookup that finishes on the allowance's last work is not cut", () => {
    const free = (x: number, y: number) => y >= 148 && y <= 150;
    const opts = { ...DEFAULT_PLAN, harbourMetres: 500 };
    const START = { start: true, end: false };
    const ends = (tree: QuadTree): [LonLat, LonLat] => [
      tree.lonLat(128.5, 128.5),
      tree.lonLat(128.5, 250)
    ];
    const whole = countedTree(free, 256);
    const before = stuckEnds(whole.tree, ends(whole.tree), START, opts, {
      ...STRICT,
      exhausted: () => false
    });
    // Exactly the work the whole lookup does: it finishes as the allowance runs out.
    const { tree, session } = countedTree(free, 256);
    const allowance = new HarbourAllowance(whole.session.work());
    const found = stuckWithin(
      tree,
      session,
      ends(tree),
      START,
      opts,
      { ...STRICT, exhausted: () => false },
      allowance
    );
    expect(found).toEqual(before);
    expect(allowance.left).toBe(0);
  });
});

/** The work `handovers`' first query does to find the nearest water, on a fresh tree. */
function firstQueryWork(free: (x: number, y: number) => boolean): number {
  const { tree, session } = countedTree(free, 256);
  const [ux, uy] = tree.units(tree.lonLat(128.5, 128.5));
  tree.nearest(ux, uy, 1e9, (n) => n.state === "free", 1);
  return session.work();
}
