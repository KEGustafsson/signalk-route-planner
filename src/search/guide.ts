import type { LonLat } from "../foundation/geo";
import { TupleMap } from "../foundation/tuple-map";
import type { Session, Verdict } from "../oracle/contract";
import { rasterOf } from "./field";

/**
 * A guide for the search (plan §6, steering): a coarse path from start to goal, and from it a
 * heuristic, the way to the goal along the path from the nearest point of it. A* ordered by it
 * goes along the likely way and round an island by the side the coarse path takes, instead of
 * flooding every bay the straight line points into. It only orders the search: every square is
 * still asked about and every leg checked, and a square far from the path can still be reached.
 */

type XY = [number, number];

export class Guide {
  /** The path's length from each vertex to the goal, units. */
  private readonly rest: number[];
  /** Each segment's start, its step and one over its length squared, for `to`. */
  private readonly seg: {
    ax: Float64Array;
    ay: Float64Array;
    dx: Float64Array;
    dy: Float64Array;
    inv: Float64Array;
  };

  /**
   * `cost` per metre of each segment of the path, 1 when absent: the fallback's guide counts the
   * risk it will likely have to cross on the way, so it does not first try every cheap way that
   * still leads to that crossing.
   */
  constructor(
    readonly path: readonly XY[],
    private readonly cost: readonly number[] = []
  ) {
    this.rest = new Array<number>(path.length).fill(0);
    const m = Math.max(0, path.length - 1);
    this.seg = {
      ax: new Float64Array(m),
      ay: new Float64Array(m),
      dx: new Float64Array(m),
      dy: new Float64Array(m),
      inv: new Float64Array(m)
    };
    for (let i = 0; i < m; i++) {
      const [a, b] = [path[i] as XY, path[i + 1] as XY];
      const [sx, sy] = [b[0] - a[0], b[1] - a[1]];
      const l2 = sx * sx + sy * sy;
      this.seg.ax[i] = a[0];
      this.seg.ay[i] = a[1];
      this.seg.dx[i] = sx;
      this.seg.dy[i] = sy;
      this.seg.inv[i] = l2 === 0 ? 0 : 1 / l2;
    }
    for (let i = path.length - 2; i >= 0; i--) {
      const [a, b] = [path[i] as XY, path[i + 1] as XY];
      this.rest[i] =
        (this.rest[i + 1] as number) + Math.hypot(b[0] - a[0], b[1] - a[1]) * (cost[i] ?? 1);
    }
  }

  /**
   * The way from `p` to the goal: to the nearest point of the path, then along it. Never less
   * than the straight line to the goal; it overestimates where the path winds, which only makes
   * the search keep nearer the path. It changes by at most twice the distance `p` moves, save
   * where the nearest point jumps between two arms of the path.
   */
  to(p: XY): number {
    const n = this.path.length;
    if (n === 1) {
      const q = this.path[0] as XY;
      return Math.hypot(p[0] - q[0], p[1] - q[1]);
    }
    const { ax, ay, dx, dy, inv } = this.seg;
    const [px, py] = p;
    let near = Infinity;
    let best = 0;
    let bt = 0;
    for (let i = 0; i + 1 < n; i++) {
      const ex = px - (ax[i] as number);
      const ey = py - (ay[i] as number);
      const sx = dx[i] as number;
      const sy = dy[i] as number;
      let t = (ex * sx + ey * sy) * (inv[i] as number);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const rx = ex - t * sx;
      const ry = ey - t * sy;
      const d2 = rx * rx + ry * ry;
      if (d2 < near) {
        near = d2;
        best = i;
        bt = t;
      }
    }
    const len = Math.sqrt((dx[best] as number) ** 2 + (dy[best] as number) ** 2);
    return (
      Math.sqrt(near) + (this.rest[best + 1] as number) + (1 - bt) * len * (this.cost[best] ?? 1)
    );
  }

  /** This guide from `start` along the path to `goal`: the squares the ends join may lie off it. */
  through(start: XY, goal: XY): Guide {
    return new Guide([start, ...this.path, goal], [1, ...this.cost, 1]);
  }
}

/**
 * `session` with its box verdicts kept: the coarse pass and the search ask about the same
 * squares, each once. A verdict is a function of the box and the window alone.
 */
export function memoBoxes(session: Session): Session {
  // Keyed by the box's corners and its window, or none.
  const seen = new TupleMap<Verdict>(7);
  const key = seen.key;
  const { objects } = session;
  return {
    halfWidth: session.halfWidth,
    box: (sw, ne, window) => {
      key[0] = sw[0];
      key[1] = sw[1];
      key[2] = ne[0];
      key[3] = ne[1];
      key[4] = window ? 1 : 0;
      key[5] = window ? window.start : 0;
      key[6] = window ? window.end : 0;
      let v = seen.get();
      if (v === undefined) {
        v = session.box(sw, ne, window);
        seen.set(v);
      }
      return v;
    },
    segment: (a, b, window) => session.segment(a, b, window),
    ...(objects && { objects: (sw: LonLat, ne: LonLat) => objects.call(session, sw, ne) }),
    ...rasterOf(session),
    work: () => session.work(),
    pause: () => session.pause(),
    ...(session.within && { within: session.within })
  };
}
