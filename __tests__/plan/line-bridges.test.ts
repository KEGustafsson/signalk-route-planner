import type { LonLat } from "../../src/foundation/geo";
import { haversine } from "../../src/foundation/geo";
import fc from "fast-check";
import type { Session } from "../../src/oracle/contract";
import { bridges, crossingOf, nearestOn } from "../../src/plan/line-bridges";
import { markedFairway } from "../../src/plan/marked-lines";
import { OK_ONLY } from "../../src/search/passes";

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

  /**
   * Whichever leg comes first, a crossing found lies on both legs and either way round finds
   * the same one, within 1 cm. Only where the legs touch at an end, within rounding, may one way
   * round find a crossing there and the other none: what it finds then lies within 1 mm of the
   * end, which `crossings` takes for a T (CI, macOS, 2026-12-08).
   */
  const agree = (a: LonLat, b: LonLat, c: LonLat, d: LonLat): boolean => {
    const x = crossingOf(a, b, c, d);
    const y = crossingOf(c, d, a, b);
    const onBoth = (p: LonLat): boolean =>
      haversine(p, nearestOn(p, a, b)) < 0.01 && haversine(p, nearestOn(p, c, d)) < 0.01;
    if (x && y) {
      return onBoth(x) && onBoth(y) && haversine(x, y) < 0.01;
    }
    const one = x ?? y;
    return (
      one === undefined || (onBoth(one) && [a, b, c, d].some((e) => haversine(e, one) < 0.001))
    );
  };
  const point = fc.tuple(
    fc.double({ min: 21.9, max: 22.1, noNaN: true }),
    fc.double({ min: 59.95, max: 60.05, noNaN: true })
  );

  test("lies on both legs, whichever leg comes first", () => {
    fc.assert(fc.property(point, point, point, point, agree), {
      numRuns: 500,
      // The second leg ends 1e-14° from the first's end: one way round found a crossing there.
      examples: [
        [
          [21.9, 59.95059967633817],
          [21.900000000000023, 59.95],
          [21.931548954220823, 59.95],
          [21.900000000000023, 59.95000000000001]
        ]
      ]
    });
  });

  test("and for legs along one another within rounding", () => {
    // c and d on the line through a and b, each nudged by up to 1e-9°, or d at b nudged.
    const tiny = fc.double({ min: -1e-9, max: 1e-9, noNaN: true });
    const along = fc.double({ min: -0.5, max: 1.5, noNaN: true });
    const legs = fc
      .tuple(point, point, along, along, fc.tuple(tiny, tiny, tiny, tiny), point, fc.boolean())
      .map(([a, b, s, t, [n1, n2, n3, n4], far, touch]): [LonLat, LonLat, LonLat, LonLat] => {
        const at = (f: number, nx: number, ny: number): LonLat => [
          a[0] + (b[0] - a[0]) * f + nx,
          a[1] + (b[1] - a[1]) * f + ny
        ];
        return touch ? [a, b, far, [b[0] + n3, b[1] + n4]] : [a, b, at(s, n1, n2), at(t, n3, n4)];
      });
    fc.assert(
      fc.property(legs, ([a, b, c, d]) => agree(a, b, c, d)),
      {
        numRuns: 500,
        // Legs along one another: either way round found a crossing, 248 m apart.
        examples: [
          [
            [
              [22.072945602402573, 59.954146705785895],
              [21.90000000000005, 59.95458684093854],
              [22.159418403603834, 59.95392663820957],
              [21.813527198798788, 59.95480690851486]
            ]
          ]
        ]
      }
    );
  });
});

describe("the marked way at lines that cross (plan §4.4, decision 2026-12-07)", () => {
  // A local plane at (21, 60), metres.
  const mLon = 111_320 * Math.cos((60 * Math.PI) / 180);
  const ll = (x: number, y: number): LonLat => [21 + x / mLon, 60 + y * M];
  const open = (lines: LonLat[][]): Session => ({
    halfWidth: 10,
    box: () => ({ status: "ok", risk: 0, flags: [] }),
    segment: () => ({ status: "ok", risk: 0, flags: [] }),
    objects: () =>
      lines.map((coordinates) => ({
        class: "NAVLINE",
        geometry: { type: "LineString" as const, coordinates }
      })),
    work: () => 0,
    pause: () => Promise.resolve()
  });
  const marked = (lines: LonLat[][]) =>
    markedFairway(open(lines), [ll(0, 0), ll(2000, 2000)], {
      rule: OK_ONLY,
      reach: 1,
      bridge: 300,
      weight: 20,
      exhausted: () => false
    });
  const lengthOf = (c: LonLat[]): number =>
    c.slice(1).reduce((sum, p, i) => sum + haversine(c[i] as LonLat, p), 0);
  // B runs from (500, -500) to (2000, 2000) and crosses A's first leg at (800, 0), a point of
  // neither line.
  const b: LonLat[] = [ll(500, -500), ll(2000, 2000)];

  test("does not turn where two lines cross while the lines give a way otherwise", () => {
    // A runs east then north to B's end: 4000 m along A; 3132 m turning onto B at the X.
    const a: LonLat[] = [ll(0, 0), ll(2000, 0), ll(2000, 2000)];
    const way = marked([a, b]);
    expect(lengthOf(way?.way ?? [])).toBeCloseTo(4000, -1);
  });

  test("turns where two lines cross where they give no way otherwise", () => {
    const a: LonLat[] = [ll(0, 0), ll(2000, 0)];
    const way = marked([a, b]);
    expect(lengthOf(way?.way ?? [])).toBeCloseTo(3132, -1);
  });
  test("a way the 0.7.0 graphs give stands; an end is joined to each line only where they give none", () => {
    // A runs north–south 50 m east of the start, a point every 20 m, then round by the east to
    // the destination: 8000 m. B, 150 m west, goes there in 4300 m. The start's four nearest legs
    // all lie on A, so 0.7.0's graphs join it to A alone (decision 2026-12-08: the way they give
    // is not always the longer once drawn; on Parainen–Nauvo it was 161 m shorter).
    const a: LonLat[] = [];
    for (let y = 200; y >= -2000; y -= 20) {
      a.push(ll(50, y));
    }
    a.push(ll(2000, -2000), ll(2000, 2000));
    const west: LonLat[] = [ll(-150, 0), ll(-150, 2000), ll(2000, 2000)];
    const asked = (lines: LonLat[][]) =>
      markedFairway(open(lines), [ll(0, 0), ll(2000, 2000)], {
        rule: OK_ONLY,
        reach: 400,
        bridge: 0,
        weight: 20,
        exhausted: () => false
      });
    expect(lengthOf(asked([a, west])?.way ?? [])).toBeGreaterThan(7500);
    // Without A's way to the destination, B is joined to and gives one.
    const joined = lengthOf(asked([a.slice(0, -2), west])?.way ?? []);
    expect(joined > 4000 && joined < 4500).toBe(true);
  });
});
