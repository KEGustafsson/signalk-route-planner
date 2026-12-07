import type { LonLat } from "../foundation/geo";
import { EARTH_RADIUS, frameAt, haversine, midpoint } from "../foundation/geo";
import type { Bbox } from "../oracle/contract";
import type { PlanOptions } from "./options";
import { DEFAULT_PLAN } from "./options";

/** The regions a trip's index is asked for in (plan §4.2, `prepare.ts`). */

/**
 * The least a trip's region reaches past start and destination, metres: the search's least
 * margin and a harbour stage around each end, with their corridors. Asked for when the whole
 * search region is too large to build.
 */
export const PREPARE_MARGIN = 3500;
/** A corridor's reach past the squares and legs the search asks about, metres. */
const CORRIDOR_REACH = 200;

const DEG = Math.PI / 180;

/**
 * The box of `points` grown by `margin` metres on every side, within ±85° and ±180°: past 180°
 * signalk-underkeel refuses a region, so a trip within the margin of the meridian was refused
 * 400 (2026-12-07). Past the clamped edge the chart reads no coverage: no leg there is `ok`.
 */
function around(points: readonly LonLat[], margin: number): Bbox {
  const lons = points.map((p) => p[0]);
  const lats = points.map((p) => p[1]);
  const dLat = margin / (EARTH_RADIUS * DEG);
  const s = Math.max(-85, Math.min(...lats) - dLat);
  const n = Math.min(85, Math.max(...lats) + dLat);
  const dLon = dLat / Math.cos(Math.max(Math.abs(s), Math.abs(n)) * DEG);
  return [Math.max(-180, Math.min(...lons) - dLon), s, Math.min(180, Math.max(...lons) + dLon), n];
}

const union = (a: Bbox, b: Bbox): Bbox => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[2], b[2]),
  Math.max(a[3], b[3])
];

/** The box of `from` and `to` grown by `margin` metres on every side, within ±85°. */
export function tripRegion(from: LonLat, to: LonLat, margin = PREPARE_MARGIN): Bbox {
  return around([from, to], margin);
}

/** A snug region reaches past the trip's ends by this share of its length, or PREPARE_MARGIN. */
export const SNUG_SHARE = 0.25;
/** A snug region's edges lie on this grid, degrees of latitude and of longitude. */
const SNAP_LAT = 0.025;
const SNAP_LON = 0.05;

/**
 * The region a trip is first prepared in: the box of its ends grown by a quarter of its length
 * (at least `tripRegion`'s margin), its edges moved out to a grid, and no part of it past the
 * whole search region's box. It is a third to a half of the whole region's area, so its index
 * is downloaded and built in that share of the time; on the grid, a trip whose ends moved a
 * little asks for the same region, which signalk-underkeel then holds already. A route found in
 * it stands when no route leaving it could be shorter (`leavingAtLeast`); otherwise the whole
 * region is prepared (`Preparer.forTrip`, `wide`).
 */
export function snugRegion(from: LonLat, to: LonLat, opts: PlanOptions = DEFAULT_PLAN): Bbox {
  const margin = Math.max(PREPARE_MARGIN, haversine(from, to) * SNUG_SHARE);
  const [w, s, e, n] = around([from, to], margin);
  const snapped: Bbox = [
    Math.floor(w / SNAP_LON) * SNAP_LON,
    Math.max(-85, Math.floor(s / SNAP_LAT) * SNAP_LAT),
    Math.ceil(e / SNAP_LON) * SNAP_LON,
    Math.min(85, Math.ceil(n / SNAP_LAT) * SNAP_LAT)
  ];
  // Never more than the whole region and the grid squares its edges lie in.
  const whole = searchRegion(from, to, opts);
  return holds(snapped, whole) ? whole : snapped;
}

/**
 * The least length, metres, of any way from `from` to `to` that leaves `region`: it touches an
 * edge, so it is at least the way from one end to that edge and on to the other, the shortest
 * of which reflects an end in the edge. Infinity when an end lies outside the region.
 */
export function leavingAtLeast(from: LonLat, to: LonLat, region: Bbox): number {
  const frame = frameAt(midpoint(from, to));
  const [ax, ay] = frame.toXY(from);
  const [bx, by] = frame.toXY(to);
  const [x0, y0] = frame.toXY([region[0], region[1]]);
  const [x1, y1] = frame.toXY([region[2], region[3]]);
  // The frame's east–west scale is the midpoint's: the edges are taken a little nearer.
  const west = x0 * EDGE_NEAR;
  const east = x1 * EDGE_NEAR;
  const south = y0 * EDGE_NEAR;
  const north = y1 * EDGE_NEAR;
  if (ax < west || ax > east || bx < west || bx > east) {
    return Infinity;
  }
  if (ay < south || ay > north || by < south || by > north) {
    return Infinity;
  }
  // Reflected in an edge's line; the foot may lie past the edge's ends, where the true least
  // is longer still, so the line's is a lower bound.
  const viaX = (x: number): number => Math.hypot(2 * x - ax - bx, ay - by);
  const viaY = (y: number): number => Math.hypot(ax - bx, 2 * y - ay - by);
  return Math.min(viaX(west), viaX(east), viaY(south), viaY(north));
}

/** The share of an edge's distance from the trip's middle counted, for the frame's scale. */
const EDGE_NEAR = 0.98;

/**
 * Every place the search may ask about: the square its region is cut from, half side
 * d/2 + max(d/2, minMargin) around the midpoint (`shapeFor`, `region.ts`), and a harbour stage's region around
 * each end, each with a corridor's reach.
 */
export function searchRegion(from: LonLat, to: LonLat, opts: PlanOptions = DEFAULT_PLAN): Bbox {
  const d = haversine(from, to);
  const half = d / 2 + Math.max(d / 2, opts.minMargin) + CORRIDOR_REACH;
  const harbour = opts.harbourMetres + opts.harbourMargin + CORRIDOR_REACH;
  return union(around([midpoint(from, to)], half), around([from, to], harbour));
}

/** Whether the box `o` holds the box `i`. */
export const holds = (o: Bbox, i: Bbox): boolean =>
  o[0] <= i[0] && o[1] <= i[1] && o[2] >= i[2] && o[3] >= i[3];
