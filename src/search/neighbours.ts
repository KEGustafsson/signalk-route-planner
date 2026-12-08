import type { QuadNode } from "./quadtree";

/**
 * Leaves round a square, each with the point it is entered through, as three lists side by
 * side: filled again for each square, so a search makes no object a neighbour.
 */
export class Neighbours {
  readonly nodes: QuadNode[] = [];
  readonly px: number[] = [];
  readonly py: number[] = [];

  get length(): number {
    return this.nodes.length;
  }

  push(m: QuadNode, x: number, y: number): void {
    this.nodes.push(m);
    this.px.push(x);
    this.py.push(y);
  }

  /** The corners' list holds one square a corner: north-east, north-west, south-east, south-west. */
  setCorner(k: number, m: QuadNode, x: number, y: number): void {
    while (this.nodes.length <= k) {
      this.nodes.push(NO_NODE);
      this.px.push(0);
      this.py.push(0);
    }
    if (this.nodes[k] === NO_NODE) {
      this.nodes[k] = m;
      this.px[k] = x;
      this.py[k] = y;
    }
  }

  append(from: Neighbours): void {
    for (let i = 0; i < from.nodes.length; i++) {
      const m = from.nodes[i] as QuadNode;
      if (m !== NO_NODE) {
        this.push(m, from.px[i] as number, from.py[i] as number);
      }
    }
  }

  clear(): void {
    this.nodes.length = 0;
    this.px.length = 0;
    this.py.length = 0;
  }
}

/** An empty corner of `Neighbours.setCorner`. */
const NO_NODE: QuadNode = {
  id: -1,
  x: 0,
  y: 0,
  size: 0,
  state: "split",
  children: undefined,
  verdict: undefined
};

const EAST = 0;
const WEST = 1;
const NORTH = 2;
const SOUTH = 3;

/**
 * Leaf `m` added east or west of `n` when it shares part of that edge, entered at the middle of
 * the shared part; false when it lies wholly above or below `n`.
 */
export function beside(n: QuadNode, m: QuadNode, sides: Neighbours[]): boolean {
  const lo = Math.max(n.y, m.y);
  const hi = Math.min(n.y + n.size, m.y + m.size);
  if (!(lo < hi)) {
    return false;
  }
  const x1 = n.x + n.size;
  if (m.x <= x1 && x1 < m.x + m.size) {
    (sides[EAST] as Neighbours).push(m, x1, (lo + hi) / 2);
  }
  if (m.x < n.x && n.x <= m.x + m.size) {
    (sides[WEST] as Neighbours).push(m, n.x, (lo + hi) / 2);
  }
  return true;
}

/** As `beside`, north or south of `n`; false when `m` lies wholly east or west of it. */
export function above(n: QuadNode, m: QuadNode, sides: Neighbours[]): boolean {
  const lo = Math.max(n.x, m.x);
  const hi = Math.min(n.x + n.size, m.x + m.size);
  if (!(lo < hi)) {
    return false;
  }
  const y1 = n.y + n.size;
  if (m.y <= y1 && y1 < m.y + m.size) {
    (sides[NORTH] as Neighbours).push(m, (lo + hi) / 2, y1);
  }
  if (m.y < n.y && n.y <= m.y + m.size) {
    (sides[SOUTH] as Neighbours).push(m, (lo + hi) / 2, n.y);
  }
  return true;
}

/**
 * Leaf `m` kept at the corner of `n` it meets alone, its own, and is entered through, when it is
 * the first found there. A diagonal channel one square wide is a chain of such squares; a path
 * through the corner lies in the two squares, so every point within the corridor half-width of
 * it lies in one of the two footprints their box verdicts cover.
 */
export function atCorner(n: QuadNode, m: QuadNode, corners: Neighbours): void {
  const x1 = n.x + n.size;
  const y1 = n.y + n.size;
  const east = m.x === x1;
  const north = m.y === y1;
  if (!(east || m.x + m.size === n.x) || !(north || m.y + m.size === n.y)) {
    return;
  }
  // North-east, north-west, south-east, south-west.
  const k = (north ? 0 : 2) + (east ? 0 : 1);
  corners.setCorner(k, m, east ? x1 : n.x, north ? y1 : n.y);
}
