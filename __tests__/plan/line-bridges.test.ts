import type { LonLat } from "../../src/foundation/geo";
import { haversine } from "../../src/foundation/geo";
import fc from "fast-check";
import { bridges, crossingOf, nearestOn } from "../../src/plan/line-bridges";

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

describe("where two legs cross", () => {
  test("is the point inside both, and none for legs that touch at an end, run parallel or miss", () => {
    const x = crossingOf([22, 60], [22.02, 60], [22.01, 59.99], [22.01, 60.01]);
    expect(x?.[0]).toBeCloseTo(22.01, 9);
    expect(x?.[1]).toBeCloseTo(60, 9);
    // A T: one leg ends on the other.
    expect(crossingOf([22, 60], [22.02, 60], [22.01, 60], [22.01, 60.01])).toBeUndefined();
    expect(crossingOf([22, 60], [22.02, 60], [22, 60.001], [22.02, 60.001])).toBeUndefined();
    expect(crossingOf([22, 60], [22.02, 60], [22.03, 59.99], [22.03, 60.01])).toBeUndefined();
  });

  test("across the antimeridian, as the legs lie", () => {
    const x = crossingOf([179.999, 0], [-179.999, 0], [180, -0.001], [180, 0.001]);
    expect(x).toBeDefined();
    expect(Math.abs(Math.abs(x?.[0] as number) - 180)).toBeLessThan(1e-9);
    expect(x?.[1]).toBeCloseTo(0, 9);
  });

  test("lies on both legs, whichever leg comes first", () => {
    const point = fc.tuple(
      fc.double({ min: 21.9, max: 22.1, noNaN: true }),
      fc.double({ min: 59.95, max: 60.05, noNaN: true })
    );
    fc.assert(
      fc.property(point, point, point, point, (a, b, c, d) => {
        const x = crossingOf(a, b, c, d);
        const y = crossingOf(c, d, a, b);
        if (!x || !y) {
          return x === undefined && y === undefined;
        }
        return (
          haversine(x, nearestOn(x, a, b)) < 0.01 &&
          haversine(x, nearestOn(x, c, d)) < 0.01 &&
          haversine(x, y) < 0.01
        );
      }),
      { numRuns: 500 }
    );
  });
});
