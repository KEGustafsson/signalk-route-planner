import type { LonLat } from "../../src/foundation/geo";
import { haversine } from "../../src/foundation/geo";
import { bridges, nearestOn } from "../../src/plan/line-bridges";

/**
 * Where lines' dead ends are bridged to other lines (`line-bridges.ts`): within the bridge
 * length, wherever on the globe the lines lie, across the antimeridian too.
 */

const M = 1 / 111_320;

describe("line bridges", () => {
  test("a dead end is bridged to a line across a gap shorter than the bridge", () => {
    const legs: [LonLat, LonLat][] = [
      [
        [22.2, 60.2],
        [22.2 + 1000 * 2 * M, 60.2]
      ],
      [
        [22.2 + 1100 * 2 * M, 60.2],
        [22.2 + 2000 * 2 * M, 60.2]
      ]
    ];
    const found = bridges(legs, 300);
    const end = (legs[0] as [LonLat, LonLat])[1];
    const east = found.find((b) => b.e === end);
    expect(east?.near.map((n) => n.i)).toContain(1);
  });

  test("a line across the antimeridian is found from a dead end on either side of it", () => {
    // A dead end at -179.9999 and a line about 33 m west, on the far side of 180.
    const e: LonLat = [-179.9999, 0];
    const legs: [LonLat, LonLat][] = [
      [[-179.99, 0], e],
      [
        [179.9998, -0.01],
        [179.9998, 0.01]
      ]
    ];
    const [a, b] = legs[1] as [LonLat, LonLat];
    const at = nearestOn(e, a, b);
    expect(haversine(e, at)).toBeLessThan(40);
    expect(at[0]).toBeCloseTo(179.9998, 9);
    const found = bridges(legs, 300).find((b) => b.e === e);
    expect(found?.near.map((n) => n.i)).toContain(1);
    // And a leg that itself crosses the antimeridian, seen from its far side.
    const across: [LonLat, LonLat][] = [
      [
        [-179.99, 0.001],
        [-179.9999, 0.001]
      ],
      [
        [179.9995, 0],
        [-179.9995, 0]
      ]
    ];
    const end = (across[0] as [LonLat, LonLat])[1];
    const reached = bridges(across, 300).find((b) => b.e === end);
    expect(reached?.near.map((n) => n.i)).toContain(1);
    expect(haversine(end, reached?.near[0]?.at as LonLat)).toBeLessThan(150);
  });
});
