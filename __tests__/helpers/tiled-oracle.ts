import type { LonLat } from "../../src/foundation/geo";
import { haversine } from "../../src/foundation/geo";
import type { PlanningApiV1, Raster, Reply, Session, Verdict } from "../../src/oracle/contract";
import { RASTER } from "../../src/oracle/contract";
import type { Segment } from "../../src/search/field-geometry";
import { bowOf, cellsOf, segmentToSquare } from "../../src/search/field-geometry";

/**
 * A planning API over a chart of land tiles, for tests of the raster field: as
 * signalk-underkeel's index, the chart is its finest tiles, and a leg or a box fails where a
 * land tile lies within its corridor, a leg's widened by the gap between its rhumb line and its
 * great circle. With `raster`, its sessions serve the raster of those tiles; without, the same
 * verdicts and no raster, so a plan made either way can be compared.
 */

export const TILE_ZOOM = 20;
const N = 2 ** TILE_ZOOM;

/** The north-west tile of the test area, near 60° N 22° E. */
const [OX, OY] = cellsOf([22, 60], N).map(Math.floor) as [number, number];

/** The point at tile coordinates (x, y) from the test area's corner, y southward. */
export function tileAt(x: number, y: number): LonLat {
  const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (OY + y)) / N)));
  return [((OX + x) / N) * 360 - 180, (lat * 180) / Math.PI];
}

/** A tile's ground size at the test area, metres. */
export const TILE_M = haversine(tileAt(0, 0), tileAt(1, 0));

const LAND_BYTE = 2 | RASTER.RISKY | RASTER.STUCK;
const FAIL: Verdict = { status: "fail", risk: 0.9, flags: ["LAND"] };
const OK: Verdict = { status: "ok", risk: 0, flags: [] };

export interface Tiled extends PlanningApiV1 {
  /**
   * Legs and boxes asked of the chart, raster blocks read, and of those, with `kept`, the ones
   * a session before had painted.
   */
  asked: { legs: number; boxes: number; blocks: number; kept: number };
}

/** The tiles of a disc of `radius` tiles about tile (cx, cy). */
export function disc(cx: number, cy: number, radius: number): [number, number][] {
  const out: [number, number][] = [];
  for (let x = Math.floor(cx - radius); x <= cx + radius; x++) {
    for (let y = Math.floor(cy - radius); y <= cy + radius; y++) {
      if (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) <= radius) {
        out.push([x, y]);
      }
    }
  }
  return out;
}

/** A raster block's work painted, and read again where `kept` says it costs less. */
export const PAINT_WORK = 10;
export const KEPT_WORK = 1;

/**
 * With `kept`, blocks are kept for every session of the API, as signalk-underkeel keeps them per
 * index across plans. A block a session of the same scope (`PlanningApiV1.session`) read before
 * costs KEPT_WORK and one it did not PAINT_WORK, as underkeel charges them; without a scope a
 * block kept from any session before costs KEPT_WORK, as underkeel 0.14.0 and earlier charged it.
 */
export function tiledApi(land: readonly [number, number][], raster: boolean, kept = false): Tiled {
  const painted = new Set<string>();
  const scopes = new WeakMap<object, Set<string>>();
  /** The work of reading block `b` in a session of `scope`. */
  const charge = (b: string, scope: object | undefined): number => {
    if (!kept) {
      return PAINT_WORK;
    }
    const before = painted.has(b);
    painted.add(b);
    api.asked.kept += before ? 1 : 0;
    if (scope === undefined) {
      return before ? KEPT_WORK : PAINT_WORK;
    }
    const read = scopes.get(scope) ?? new Set<string>();
    scopes.set(scope, read);
    if (read.has(b)) {
      return KEPT_WORK;
    }
    read.add(b);
    return PAINT_WORK;
  };
  const key = (x: number, y: number): number => y * 65_536 + x;
  const set = new Set(land.map(([x, y]) => key(x, y)));
  const cells = (p: LonLat): [number, number] => {
    const [x, y] = cellsOf(p, N);
    return [x - OX, y - OY];
  };
  // As signalk-underkeel: the corridor half-width is the cross-track limit plus a 10 m buffer.
  const widthFor = (xteLimit: number | undefined): number =>
    xteLimit !== undefined ? xteLimit + 10 : 40;
  /** Whether a land tile lies within `r` tiles of segment `s`. */
  const near = (s: Segment, r: number): boolean =>
    land.some(([x, y]) => {
      const out =
        x + 1 < Math.min(s[0], s[2]) - r ||
        x > Math.max(s[0], s[2]) + r ||
        y + 1 < Math.min(s[1], s[3]) - r ||
        y > Math.max(s[1], s[3]) + r;
      return !out && segmentToSquare(s, x, y) < r;
    });
  // As signalk-underkeel's `legCorridors`: a leg's corridor is widened by its bow.
  const leg = (a: LonLat, b: LonLat, r: number): Verdict =>
    near([...cells(a), ...cells(b)], (r + bowOf(a, b)) / TILE_M) ? FAIL : OK;
  const api: Tiled = {
    version: 1,
    provider: "tiled",
    asked: { legs: 0, boxes: 0, blocks: 0, kept: 0 },
    unavailable: () => undefined,
    coverage: () => undefined,
    defaults: () => ({ speed: 3, xteLimit: 30, probability: 0.01, planningBuffer: 10 }),
    async session(params, signal, job, scope) {
      const r = widthFor(params.xteLimit);
      let work = 0;
      const session: Session = {
        halfWidth: r,
        box(sw, ne) {
          work += 100;
          api.asked.boxes++;
          const [x0, y1] = cells(sw);
          const [x1, y0] = cells(ne);
          const g = r / TILE_M;
          const hit = land.some(
            ([x, y]) => x + 1 > x0 - g && x < x1 + g && y + 1 > y0 - g && y < y1 + g
          );
          return hit ? FAIL : OK;
        },
        segment(a, b) {
          work += 100;
          api.asked.legs++;
          return leg(a, b, r);
        },
        work: () => work,
        pause: () =>
          new Promise((resolve, reject) =>
            setImmediate(() => (signal.aborted ? reject(signal.reason) : resolve()))
          ),
        ...(raster && {
          rasterZoom: TILE_ZOOM,
          raster(x0: number, y0: number, cols: number, rows: number): Raster {
            api.asked.blocks++;
            work += charge(`${x0}|${y0}|${cols}|${rows}`, scope);
            const bytes = new Uint8Array(cols * rows);
            const flags = new Uint8Array(cols * rows);
            for (let j = 0; j < rows; j++) {
              for (let i = 0; i < cols; i++) {
                if (set.has(key(x0 + i - OX, y0 + j - OY))) {
                  bytes[j * cols + i] = LAND_BYTE;
                  flags[j * cols + i] = 1;
                }
              }
            }
            return {
              z: TILE_ZOOM,
              x0,
              y0,
              cols,
              rows,
              cells: bytes,
              flags,
              flagSets: [[], ["LAND"]],
              reach: 0
            };
          }
        })
      };
      return { ok: true, value: await job(session) };
    },
    routeCheck(body) {
      const req = body as { route: { coordinates: LonLat[] }; xteLimit?: number };
      const c = req.route.coordinates;
      const legs = c.slice(1).map((b, i) => {
        const v = leg(c[i] as LonLat, b, widthFor(req.xteLimit));
        return {
          index: i,
          status: v.status,
          risk: v.risk,
          flags: v.flags,
          length: Math.round(haversine(c[i] as LonLat, b))
        };
      });
      const reply: Reply = { status: 200, body: { checkedAt: "t", legs } };
      return Promise.resolve(reply);
    }
  };
  return api;
}
