import type { LonLat } from "../foundation/geo";

/**
 * A box's line legs by grid square, for the lookups of the line graph (`fairway.ts`,
 * `line-bridges.ts`): a point or a small box is held against the legs of the squares it meets,
 * not every leg of the box.
 */

/** Side of the grid squares, degrees. */
const GRID_DEG = 0.01;
/** A leg whose box meets more grid squares than this is held apart, against every lookup. */
const GRID_SQUARES_AT_MOST = 64;
/** A lookup meeting more squares than this takes every leg: near a pole a few metres span many. */
const LOOKUP_SQUARES_AT_MOST = 4096;

/** No legs: a grid square none lies in. */
const NO_LEGS: readonly number[] = [];

const square = (v: number): number => Math.floor(v / GRID_DEG);
/** A square's column and row as one number: a row is within ±9 000 of the equator's. */
const at = (x: number, y: number): number => x * 32_768 + y;

export class LegGrid {
  /** Each leg's box padded by `pad` metres: west, south, east, north, four numbers a leg. */
  readonly boxes: Float64Array;
  /** Each leg's first and last grid column and row. */
  readonly col0: Int32Array;
  readonly row0: Int32Array;
  readonly col1: Int32Array;
  readonly row1: Int32Array;
  /** The legs too long to grid, in order, and whether each leg is one. */
  readonly long: number[] = [];
  readonly isLong: Uint8Array;
  private readonly cells = new Map<number, number[]>();
  /** The lookup that last took each leg (`around`), so a leg is listed once a lookup. */
  private readonly taken: Int32Array;
  private lookups = 0;

  constructor(
    readonly legs: readonly (readonly [LonLat, LonLat])[],
    pad: number
  ) {
    const n = legs.length;
    this.boxes = new Float64Array(4 * n);
    this.col0 = new Int32Array(n);
    this.row0 = new Int32Array(n);
    this.col1 = new Int32Array(n);
    this.row1 = new Int32Array(n);
    this.isLong = new Uint8Array(n);
    this.taken = new Int32Array(n);
    const dLat = pad / 111_320;
    for (let j = 0; j < n; j++) {
      this.place(j, dLat);
    }
  }

  /** Leg `j`'s box, `dLat` degrees of latitude padded, and the squares it is listed in. */
  private place(j: number, dLat: number): void {
    const [a, b] = this.legs[j] as [LonLat, LonLat];
    const k = dLat / Math.max(Math.cos((a[1] * Math.PI) / 180), 1e-6);
    const box = [
      Math.min(a[0], b[0]) - k,
      Math.min(a[1], b[1]) - dLat,
      Math.max(a[0], b[0]) + k,
      Math.max(a[1], b[1]) + dLat
    ] as const;
    this.boxes.set(box, 4 * j);
    const [x0, y0, x1, y1] = box.map(square) as [number, number, number, number];
    this.col0[j] = x0;
    this.row0[j] = y0;
    this.col1[j] = x1;
    this.row1[j] = y1;
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > GRID_SQUARES_AT_MOST) {
      this.long.push(j);
      this.isLong[j] = 1;
      return;
    }
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const held = this.cells.get(at(x, y));
        if (held) {
          held.push(j);
        } else {
          this.cells.set(at(x, y), [j]);
        }
      }
    }
  }

  /** The gridded legs of square (x, y), in order. */
  legsAt(x: number, y: number): readonly number[] {
    return this.cells.get(at(x, y)) ?? NO_LEGS;
  }

  /** The gridded legs of the square holding point `p`, in order. */
  legsOf(p: LonLat): readonly number[] {
    return this.legsAt(square(p[0]), square(p[1]));
  }

  /**
   * Every leg whose box may meet the box w–e, s–n or that box a turn east or west, and every
   * long leg, in order, each once: a superset of the legs a test of bounds within it passes,
   * one square wider on each side so a bound rounded the other way is not lost.
   */
  around(w: number, s: number, e: number, n: number): number[] {
    const count = this.legs.length;
    const y0 = square(s) - 1;
    const y1 = square(n) + 1;
    const cols = square(e) - square(w) + 3;
    if (!(cols * (y1 - y0 + 1) <= LOOKUP_SQUARES_AT_MOST)) {
      return Array.from({ length: count }, (_, j) => j);
    }
    const stamp = ++this.lookups;
    const out: number[] = [];
    const take = (j: number): void => {
      if (this.taken[j] !== stamp) {
        this.taken[j] = stamp;
        out.push(j);
      }
    };
    for (const turn of [-360, 0, 360]) {
      for (let x = square(w + turn) - 1; x <= square(e + turn) + 1; x++) {
        for (let y = y0; y <= y1; y++) {
          for (const j of this.legsAt(x, y)) {
            take(j);
          }
        }
      }
    }
    for (const j of this.long) {
      take(j);
    }
    return out.sort((p, q) => p - q);
  }
}

/**
 * Each distinct point of a box's lines as a number, by its text to 1e-7 degrees (about 1 cm),
 * as the line graph tells points apart: the points objects carry and the text of others.
 */
export class PointKeys {
  readonly ids = new Map<string, number>();
  private readonly byPoint = new Map<LonLat, number>();

  get size(): number {
    return this.ids.size;
  }

  /** The number of `p`. */
  of(p: LonLat): number {
    let id = this.byPoint.get(p);
    if (id === undefined) {
      const key = keyOf(p);
      id = this.ids.get(key);
      if (id === undefined) {
        id = this.ids.size;
        this.ids.set(key, id);
      }
      this.byPoint.set(p, id);
    }
    return id;
  }
}

/** A point's text to 1e-7 degrees: two points with the same text are one node. */
export const keyOf = (p: LonLat): string => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
