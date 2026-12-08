import { Heap } from "./heap";
import { IdMap, NumIdMap } from "./id-map";
import type { QuadNode, QuadTree } from "./quadtree";
import { centre } from "./quadtree";
import { Neighbours } from "./neighbours";

/**
 * A* over the free leaves of a quadtree (plan §4.1 step 3). A leaf is entered
 * through the midpoint of the edge it shares with the leaf before; its
 * position is its centre, except the start and goal leaves, whose positions are
 * the start and goal points. The cost is the length of that polyline and the
 * heuristic the straight line to the goal, which never overestimates it: every
 * leaf's weight per metre is at least 1.
 *
 * Lazy (plan §6, work budget): a neighbour not yet classified is queued at the
 * cost it would have at weight 1, and classified only when it comes off the queue.
 * A square that turns out free is queued again at its real cost; one that splits
 * hands its children to the expanded squares beside them. Squares the search never
 * reaches are never asked about.
 */

type XY = [number, number];

export interface SearchLimits {
  /**
   * Cost per metre in a leaf, Infinity where the search may not go; absent, free
   * leaves cost 1 and no other leaf is entered.
   */
  weight?(n: QuadNode): number;
  /**
   * A cost, units, of a step from leaf `from` into leaf `to` on top of their lengths: narrow
   * water's cost of entering it (`search/narrow.ts`). Absent, none.
   */
  step?(from: QuadNode, to: QuadNode): number;
  /** True once the search has used its work; it then stops. */
  exhausted(): boolean;
  /** Called every `every` expansions, so other work can run. */
  pause(): Promise<void>;
  every: number;
  /**
   * The heuristic's weight, at least 1: weighted A*, for far fewer squares classified in a maze
   * of islands. Unsteered, its path costs at most this many times the cheapest; a `heuristic`
   * may overestimate, so a steered search's path has no such bound. 1 when absent.
   */
  greed?: number;
  /**
   * The estimate of the way on from a point to the goal, units; absent, the straight line. A
   * steered search's (`guide.ts`) follows a coarse path: it orders the search, and may
   * overestimate, so it lifts `greed`'s bound on the path's cost.
   */
  heuristic?(p: XY): number;
  /**
   * A length, units, no path at or above which is wanted: a square whose length so far, along
   * its cheapest way in, and straight line on to the goal reach it is never queued. The order
   * stays by cost; with a route in hand that a path must be shorter than, the search spends no
   * work on squares no such path can cross.
   */
  bound?: number;
  /**
   * The bound the second pass, by length alone, keeps to, units; absent, `bound`. A mode's
   * preference earns its route slack over the route in hand, which `bound` allows; a way found
   * without the mode's costs has none, so it must be shorter than the route in hand itself.
   */
  byLength?: number;
}

/**
 * `bound`: no path, and the bound refused an arrival, so a path at or over it may exist;
 * `unreachable`: no path at all.
 */
export type SearchResult =
  | { found: true; points: XY[]; expanded: number }
  | { found: false; reason: "unreachable" | "bound" | "work"; expanded: number };

const dist = (a: XY, b: XY): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

interface State {
  tree: QuadTree;
  /** The start and goal leaves, whose positions are the start and goal points. */
  from: QuadNode;
  to: QuadNode;
  start: XY;
  weight: (n: QuadNode) => number;
  step: (from: QuadNode, to: QuadNode) => number;
  enter: (n: QuadNode) => boolean;
  goal: XY;
  greed: number;
  /** No square is queued whose lower bound on a path's length reaches this (`SearchLimits.bound`). */
  bound: number;
  /** Whether the bound has refused an arrival. */
  pruned: boolean;
  /** Each square's length along its cheapest way in, units. */
  len: NumIdMap;
  /**
   * The estimate from square `n` at its position (x, y), and a lower bound of it over a square
   * not yet classified.
   */
  h: (n: QuadNode, x: number, y: number) => number;
  hSquare: (n: QuadNode) => number;
  g: NumIdMap;
  /** Each square's cheapest way in: the square before it and the portal between them. */
  back: Back;
  closed: IdMap<QuadNode>;
  isClosed: (n: QuadNode) => boolean;
  open: Heap<QuadNode>;
  /** The priority each square was last queued at: an entry queued earlier is stale. */
  queued: NumIdMap;
  /** The neighbours of the square in hand (`QuadTree.neighboursInto`). */
  round: Neighbours;
}

/** Each square's way in, by id: the square before it and the portal's coordinates. */
interface Back {
  prev: IdMap<QuadNode>;
  x: NumIdMap;
  y: NumIdMap;
}

/** A leaf's weight, 1 while it is not classified: a lower bound, so the queue order holds. */
const weightOf = (st: State, n: QuadNode): number => (n.state === "unknown" ? 1 : st.weight(n));

/** A leaf's position: its centre, or the start or goal point in their leaves. */
const posX = (st: State, n: QuadNode): number =>
  n === st.from ? st.start[0] : n === st.to ? st.goal[0] : n.x + n.size / 2;
const posY = (st: State, n: QuadNode): number =>
  n === st.from ? st.start[1] : n === st.to ? st.goal[1] : n.y + n.size / 2;

/** Distance from point (px, py) to the square of `n`: 0 inside it. */
function toSquare(n: QuadNode, px: number, py: number): number {
  const dx = Math.max(n.x - px, 0, px - (n.x + n.size));
  const dy = Math.max(n.y - py, 0, py - (n.y + n.size));
  return Math.hypot(dx, dy);
}

/**
 * Queues `m`, a square not yet classified and larger than a unit, reached from `n` (cost `gn`,
 * length `ln`), `near` from `n` to its nearest point, at a lower bound for every square in it.
 */
function queueUnknown(
  st: State,
  n: QuadNode,
  m: QuadNode,
  from: { gn: number; ln: number; near: number }
): void {
  if (from.ln + from.near + toSquare(m, st.goal[0], st.goal[1]) >= st.bound) {
    st.pruned = true;
    return;
  }
  // The centre's cost and the square's key are separate: the key is the lowest bound any
  // predecessor gives, so a later one with a cheaper centre but a higher bound keeps it.
  const f = from.gn + from.near * weightOf(st, n) + st.greed * st.hSquare(m);
  if (f < orInfinity(st.queued.get(m.id))) {
    st.queued.set(m.id, f);
    st.open.push(m, f);
  }
}

/**
 * Queues `m`, reached from `n` through `portal`, when that is cheaper than what it has. A
 * square not yet classified and larger than a unit may split, and a child of it can be
 * cheaper than its centre: it is queued at a lower bound for every square in it (the cost to
 * `n`, on to the square's nearest point, and the heuristic from the square's nearest point to
 * the goal), and at its own cost once classified.
 */
function relax(st: State, n: QuadNode, m: QuadNode, px: number, py: number): void {
  if (st.closed.has(m.id)) {
    return;
  }
  const gn = st.g.get(n.id);
  const held = st.len.get(n.id);
  const ln = Number.isNaN(held) ? 0 : held;
  const nx = posX(st, n);
  const ny = posY(st, n);
  const mx = posX(st, m);
  const my = posY(st, m);
  const toPortal = Math.hypot(nx - px, ny - py);
  const onward = Math.hypot(px - mx, py - my);
  const gm =
    gn +
    toPortal * weightOf(st, n) +
    onward * weightOf(st, m) +
    (m.state === "unknown" ? 0 : st.step(n, m));
  const lm = ln + toPortal + onward;
  const better = gm < orInfinity(st.g.get(m.id));
  if (better) {
    st.g.set(m.id, gm);
    st.len.set(m.id, lm);
    st.back.prev.set(m.id, n);
    st.back.x.set(m.id, px);
    st.back.y.set(m.id, py);
  }
  if (m.state === "unknown" && m.size > 1) {
    queueUnknown(st, n, m, { gn, ln, near: toSquare(m, nx, ny) });
    return;
  }
  if (!better) {
    return;
  }
  if (lm + Math.hypot(mx - st.goal[0], my - st.goal[1]) < st.bound) {
    const f = gm + st.greed * st.h(m, mx, my);
    st.queued.set(m.id, f);
    st.open.push(m, f);
  } else {
    st.pruned = true;
  }
}

/**
 * Classifies a queued square. A free one is queued again at its real cost (true when it
 * may be expanded now); one that splits passes its children to the expanded squares
 * beside them; one that may not be entered is dropped.
 */
function classify(st: State, n: QuadNode): boolean {
  st.tree.resolve(n);
  if (n.state === "split") {
    st.g.delete(n.id);
    // Each child from the expanded squares beside it, one walk round `n` for the four where
    // that walk classifies nothing, else a walk round each.
    const fromClosed = (c: QuadNode, found: Neighbours): void => {
      for (let i = 0; i < found.length; i++) {
        const m = found.nodes[i] as QuadNode;
        if (st.closed.has(m.id)) {
          relax(st, m, c, found.px[i] as number, found.py[i] as number);
        }
      }
    };
    if (!st.tree.childNeighbours(n, st.isClosed, st.round, fromClosed)) {
      for (const c of n.children as QuadNode[]) {
        st.tree.neighboursInto(c, st.isClosed, false, st.round);
        fromClosed(c, st.round);
      }
    }
    return false;
  }
  if (!st.enter(n)) {
    st.closed.set(n.id, n);
    return false;
  }
  const prev = st.back.prev.get(n.id);
  if (prev && (st.weight(n) !== 1 || n.size > 1 || st.step(prev, n) > 0)) {
    // Queued at weight 1, at a lower bound, or without the step into it (`relax` leaves a
    // square's step out until it is known): queue it again at its own cost, from
    // whichever expanded square beside it is the cheapest way in (the portal sets the
    // length inside it).
    st.g.delete(n.id);
    relax(st, prev, n, st.back.x.get(n.id), st.back.y.get(n.id));
    const round = st.round;
    st.tree.neighboursInto(n, st.isClosed, false, round);
    for (let i = 0; i < round.length; i++) {
      const m = round.nodes[i] as QuadNode;
      if (st.closed.has(m.id)) {
        relax(st, m, n, round.px[i] as number, round.py[i] as number);
      }
    }
    return false;
  }
  return true;
}

/** Each square `enter` takes beside `n`, just expanded, reached from it. */
function expand(st: State, n: QuadNode, enter: (m: QuadNode) => boolean): void {
  const round = st.round;
  st.tree.neighboursInto(n, enter, false, round);
  for (let i = 0; i < round.length; i++) {
    relax(st, n, round.nodes[i] as QuadNode, round.px[i] as number, round.py[i] as number);
  }
}

/** No path: the bound refused an arrival, or no way joins the ends at all. */
const noPath = (st: State, expanded: number): SearchResult => ({
  found: false,
  reason: st.pruned ? "bound" : "unreachable",
  expanded
});

/**
 * The path from `start` (a point in leaf `from`) to `goal` (a point in leaf
 * `to`), both free, as unit-coordinate points: start, edge midpoints and
 * leaf centres, goal.
 *
 * With a `bound`, a square keeps one arrival, the cheapest, and the bound is tested on its
 * length: under weights, a step or a weighted heuristic a dearer but shorter arrival is dropped,
 * so a way under the bound can be missed. When the bound refused an arrival and no path was
 * found, a second pass orders by length alone (weight 1 on every square the first may enter, no
 * step, greed 1, no heuristic) over the squares already classified, where the bound prunes
 * exactly; its path is the shortest under the bound, not the cheapest. That pass keeps to
 * `byLength` when given: it drops the mode's soft costs (a preference, narrow water, risk), so
 * its way must beat the route in hand by length alone.
 */
export async function aStar(
  tree: QuadTree,
  from: QuadNode,
  start: XY,
  to: QuadNode,
  goal: XY,
  limits: SearchLimits
): Promise<SearchResult> {
  const first = await searchOnce(tree, from, start, to, goal, limits);
  const plain =
    limits.weight === undefined &&
    limits.step === undefined &&
    (limits.greed ?? 1) <= 1 &&
    limits.heuristic === undefined;
  if (first.found || first.reason !== "bound" || plain) {
    return first;
  }
  const { weight } = weighing(limits);
  const byLength: SearchLimits = {
    exhausted: limits.exhausted,
    pause: limits.pause,
    every: limits.every,
    weight: (n) => (Number.isFinite(weight(n)) ? 1 : Infinity),
    greed: 1,
    ...(limits.bound !== undefined && { bound: limits.byLength ?? limits.bound })
  };
  const again = await searchOnce(tree, from, start, to, goal, byLength);
  return { ...again, expanded: first.expanded + again.expanded };
}

async function searchOnce(
  tree: QuadTree,
  from: QuadNode,
  start: XY,
  to: QuadNode,
  goal: XY,
  limits: SearchLimits
): Promise<SearchResult> {
  const { weight, enter, step } = weighing(limits);
  const { h, hSquare } = estimates(limits, goal);
  const closed = new IdMap<QuadNode>();
  const st: State = {
    tree,
    from,
    to,
    start,
    weight,
    step,
    enter,
    goal,
    greed: Math.max(1, limits.greed ?? 1),
    bound: limits.bound ?? Infinity,
    pruned: false,
    len: new NumIdMap([[from.id, 0]]),
    h,
    hSquare,
    g: new NumIdMap([[from.id, 0]]),
    back: { prev: new IdMap(), x: new NumIdMap(), y: new NumIdMap() },
    closed,
    isClosed: (q) => closed.has(q.id),
    open: new Heap<QuadNode>(),
    queued: new NumIdMap([[from.id, h(from, start[0], start[1])]]),
    round: new Neighbours()
  };
  if (dist(start, goal) >= st.bound) {
    return { found: false, reason: "bound", expanded: 0 };
  }
  st.open.push(from, h(from, start[0], start[1]));
  let expanded = 0;
  while (st.open.size > 0) {
    const key = st.open.peekKey();
    const n = st.open.pop();
    // A square queued again at another priority is expanded at that one, not this.
    if (st.closed.has(n.id) || n.state === "split" || st.queued.get(n.id) !== key) {
      continue;
    }
    if (n.state === "unknown" && !classify(st, n)) {
      if (limits.exhausted()) {
        return { found: false, reason: "work", expanded };
      }
      continue;
    }
    if (n === to) {
      const pos = (q: QuadNode): XY => (q === from ? start : q === to ? goal : centre(q));
      return { found: true, points: walkBack(n, from, st.back, pos), expanded };
    }
    st.closed.set(n.id, n);
    expanded++;
    if (expanded % limits.every === 0) {
      await limits.pause();
    }
    if (limits.exhausted()) {
      return { found: false, reason: "work", expanded };
    }
    expand(st, n, enter);
  }
  return noPath(st, expanded);
}

/**
 * The estimate on to `goal`: the straight line, or the limits' heuristic, never below the
 * straight line. A square's bound is its nearest point's straight line, or the heuristic at its
 * centre less twice its half diagonal, whichever is more.
 */
function estimates(
  limits: SearchLimits,
  goal: XY
): {
  h: (n: QuadNode, x: number, y: number) => number;
  hSquare: (n: QuadNode) => number;
} {
  const guide = limits.heuristic;
  const [gx, gy] = goal;
  if (!guide) {
    return {
      h: (_n, x, y) => Math.hypot(x - gx, y - gy),
      hSquare: (n) => toSquare(n, gx, gy)
    };
  }
  // A square's position never moves within a search, so its estimate is told once: a guide's
  // walks the coarse path, and A* asks it on every cheaper way into a square.
  const at = new NumIdMap();
  const h = (n: QuadNode, x: number, y: number): number => {
    let v = at.get(n.id);
    if (Number.isNaN(v)) {
      v = Math.max(Math.hypot(x - gx, y - gy), guide([x, y]));
      at.set(n.id, v);
    }
    return v;
  };
  const seen = new NumIdMap();
  const hSquare = (n: QuadNode): number => {
    let v = seen.get(n.id);
    if (Number.isNaN(v)) {
      v = Math.max(toSquare(n, gx, gy), guide(centre(n)) - Math.SQRT2 * n.size);
      seen.set(n.id, v);
    }
    return v;
  };
  return { h, hSquare };
}

/** The per-metre weight of a leaf, whether it may be entered at all, and a step's own cost. */
function weighing(limits: SearchLimits): {
  weight: (n: QuadNode) => number;
  enter: (n: QuadNode) => boolean;
  step: (from: QuadNode, to: QuadNode) => number;
} {
  const of = limits.weight ?? ((n: QuadNode) => (n.state === "free" ? 1 : Infinity));
  // A classified leaf's weight does not change: told once, as each relaxation asks it again.
  const kept = new IdMap<number>();
  const weight = (n: QuadNode): number => {
    if (n.state === "unknown" || n.state === "split") {
      return of(n);
    }
    let w = kept.get(n.id);
    if (w === undefined) {
      w = of(n);
      kept.set(n.id, w);
    }
    return w;
  };
  return { weight, enter: (n) => Number.isFinite(weight(n)), step: limits.step ?? (() => 0) };
}

function walkBack(end: QuadNode, from: QuadNode, back: Back, pos: (n: QuadNode) => XY): XY[] {
  const points: XY[] = [pos(end)];
  let n = end;
  while (n !== from) {
    points.push([back.x.get(n.id), back.y.get(n.id)]);
    n = back.prev.get(n.id) as QuadNode;
    points.push(pos(n));
  }
  return points.reverse();
}

/** `v`, or Infinity for NaN, a `NumIdMap`'s missing entry. */
const orInfinity = (v: number): number => (Number.isNaN(v) ? Infinity : v);
