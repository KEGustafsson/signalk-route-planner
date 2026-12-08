import fc from "fast-check";
import type { LonLat } from "../../src/foundation/geo";
import type { ChartObject, Session } from "../../src/oracle/contract";
import type { LineGraph } from "../../src/plan/fairway";
import { Graph, LINE_GRAPHS, lineGraph, shortest } from "../../src/plan/fairway";
import { LineMemo } from "../../src/plan/line-base";
import { bridges } from "../../src/plan/line-bridges";
import * as old from "../helpers/line-graph-0.7";

/**
 * The line graph made once a box and looked up by grid (`fairway.ts`, `line-grid.ts`,
 * `line-bridges.ts`, 2026-12-07) gives what the planner's graph gave before it, held up to that
 * code (`helpers/line-graph-0.7.ts`): the same bridges, nodes in the same order, edges in the
 * same order with the same lengths, a leg check shared by the same links, and so the same way.
 */

const wrapped = (x: number): number => x - 360 * Math.round(x / 360);

/** Somewhere to put the lines: the Archipelago Sea, the antimeridian, near a pole. */
const ORIGINS: LonLat[] = [
  [22.3, 60.2],
  [179.99, -16.8],
  [-12.5, 78.9]
];

interface Drawn {
  lines: LonLat[][];
  ends: [LonLat, LonLat];
}

/** Metres east and north of the origin, to a millimetre, within `m` metres. */
const offset = (m: number): fc.Arbitrary<[number, number]> =>
  fc
    .tuple(
      fc.integer({ min: -m * 1000, max: m * 1000 }),
      fc.integer({ min: -m * 1000, max: m * 1000 })
    )
    .map(([x, y]) => [x / 1000, y / 1000]);

/**
 * Lines in a box about 4 km wide: fresh points, points shared with earlier lines, points on an
 * earlier leg or a few metres off it (Ts), points a bridge's length from an earlier point (dead
 * ends to bridge), points far out (legs too long to grid), and whole lines repeated. Ends at
 * random or on a point of the lines.
 */
const drawn: fc.Arbitrary<Drawn> = fc
  .record({
    origin: fc.constantFrom(...ORIGINS),
    steps: fc.array(
      fc.record({
        kind: fc.constantFrom("fresh", "fresh", "fresh", "shared", "tee", "gap", "far"),
        at: offset(2000),
        t: fc.integer({ min: 1, max: 99 }),
        off: fc.integer({ min: -6000, max: 6000 }),
        pick: fc.nat()
      }),
      { minLength: 4, maxLength: 60 }
    ),
    breaks: fc.array(fc.nat({ max: 59 }), { maxLength: 15 }),
    repeats: fc.array(fc.nat(), { maxLength: 3 }),
    ends: fc.tuple(offset(2500), offset(2500), fc.nat(), fc.boolean())
  })
  .map(({ origin, steps, breaks, repeats, ends }) => {
    const [x0, y0] = origin;
    const k = Math.cos((y0 * Math.PI) / 180);
    const point = ([x, y]: [number, number]): LonLat => [
      wrapped(x0 + x / 111_320 / k),
      y0 + y / 111_320
    ];
    const lines: LonLat[][] = [[]];
    const all: LonLat[] = [];
    const legs: [LonLat, LonLat][] = [];
    steps.forEach((s, i) => {
      const line = lines[lines.length - 1] as LonLat[];
      if (breaks.includes(i) && line.length >= 2) {
        lines.push([]);
      }
      const into = lines[lines.length - 1] as LonLat[];
      const earlier = all.length > 0 ? (all[s.pick % all.length] as LonLat) : undefined;
      const leg = legs.length > 0 ? legs[s.pick % legs.length] : undefined;
      let p: LonLat;
      if (s.kind === "shared" && earlier) {
        p = earlier;
      } else if (s.kind === "tee" && leg) {
        // A point on an earlier leg, or up to 6 m off it across.
        const [a, b] = leg;
        const t = s.t / 100;
        const dx = wrapped(b[0] - a[0]);
        const dy = b[1] - a[1];
        const len = Math.hypot(dx * k, dy) || 1;
        const n = s.off / 1000 / 111_320 / len;
        p = [wrapped(a[0] + dx * t - (dy * n) / k), a[1] + dy * t + dx * k * n];
      } else if (s.kind === "gap" && earlier) {
        // 50–450 m from an earlier point: a dead end a bridge may cross.
        const d = 50 + (s.pick % 400);
        p = [wrapped(earlier[0] + d / 111_320 / k), earlier[1] + (s.off / 6000) * (d / 111_320)];
      } else if (s.kind === "far") {
        p = point([s.at[0] * 6, s.at[1] * 6]);
      } else {
        p = point(s.at);
      }
      const last = into[into.length - 1];
      if (last) {
        legs.push([last, p]);
      }
      into.push(p);
      all.push(p);
    });
    const kept = lines.filter((l) => l.length >= 2);
    for (const r of repeats) {
      if (kept.length > 0) {
        kept.push(kept[r % kept.length] as LonLat[]);
      }
    }
    const [e0, e1, pick, onLine] = ends;
    const first = onLine && all.length > 0 ? (all[pick % all.length] as LonLat) : point(e0);
    return { lines: kept, ends: [first, point(e1)] as [LonLat, LonLat] };
  })
  .filter((d) => d.lines.length > 0);

const objectsOf = (lines: LonLat[][]): ChartObject[] =>
  lines.map((coordinates) => ({ class: "NAVLINE", geometry: { type: "LineString", coordinates } }));

const legsOf = (lines: LonLat[][]): { legs: [LonLat, LonLat][]; lineOf: number[] } => {
  const legs: [LonLat, LonLat][] = [];
  const lineOf: number[] = [];
  lines.forEach((c, line) => {
    for (let i = 1; i < c.length; i++) {
      legs.push([c[i - 1] as LonLat, c[i] as LonLat]);
      lineOf.push(line);
    }
  });
  return { legs, lineOf };
};

/**
 * Where graph `g` differs from 0.7.0's `o`: nodes, edges, lengths, shared checks; "" when none.
 * `pairs` is filled with each 0.7.0 edge key's pair in `g`.
 */
function differences(o: old.Graph, g: Graph, pairs: Map<string, number>): string {
  if (o.points.length !== g.points.length) {
    return `nodes ${o.points.length} against ${g.points.length}`;
  }
  for (let n = 0; n < o.points.length; n++) {
    const p = o.points[n] as LonLat;
    const q = g.points[n] as LonLat;
    if (p[0] !== q[0] || p[1] !== q[1]) {
      return `node ${n} at ${String(p)} against ${String(q)}`;
    }
    const oe = o.edges[n] as old.Edge[];
    const ge = g.edges[n] as number[];
    if (oe.length !== ge.length) {
      return `node ${n} has ${oe.length} edges against ${ge.length}`;
    }
    for (let k = 0; k < oe.length; k++) {
      const a = oe[k] as old.Edge;
      const e = ge[k] as number;
      if (a.to !== g.to[e] || a.length !== g.length[e]) {
        return `node ${n} edge ${k}: ${a.to} ${a.length} against ${g.to[e]} ${g.length[e]}`;
      }
      const pair = pairs.get(a.key);
      if (pair === undefined) {
        pairs.set(a.key, g.pair[e] as number);
      } else if (pair !== g.pair[e]) {
        return `edge ${a.key} is two pairs`;
      }
    }
  }
  if (new Set(pairs.values()).size !== pairs.size || pairs.size !== g.pairs) {
    return `${pairs.size} keys against ${g.pairs} pairs`;
  }
  return "";
}

/** Each graph `how` of the drawn lines, made by both, and the way between the ends with legs closed. */
function compared(
  d: Drawn,
  how: LineGraph,
  bridge: number,
  c: { memo: LineMemo; session: Session; closing: number }
): string {
  const reach = 2000;
  const o = old.graphOf(legsOf(d.lines), d.ends, reach, bridge, how);
  const g = lineGraph(c.session, d.ends, undefined, reach, bridge, how, c.memo);
  if (!g) {
    return "no graph";
  }
  const pairs = new Map<string, number>();
  const diff = differences(o, g, pairs);
  if (diff !== "") {
    return diff;
  }
  // Every `closing`-th pair closed, as a check that failed closes it: the same pairs in both,
  // by the correspondence `differences` found.
  const closedKeys = new Set<string>();
  const closedPairs = new Set<number>();
  o.edges.flat().forEach((e, i) => {
    if (c.closing > 0 && i % c.closing === 0) {
      closedKeys.add(e.key);
      closedPairs.add(pairs.get(e.key) as number);
    }
  });
  const [from, to] = [o.node(d.ends[0]), o.node(d.ends[1])];
  const was = old.shortest(o, from, to, (k) => (closedKeys.has(k) ? Infinity : 1));
  const now = shortest(g, g.node(d.ends[0]), g.node(d.ends[1]), (p) =>
    closedPairs.has(p) ? Infinity : 1
  );
  return JSON.stringify(was) === JSON.stringify(now)
    ? ""
    : `way ${String(was)} against ${String(now)}`;
}

describe("the line graph made once a box", () => {
  test("bridges the same dead ends to the same points as 0.7.0", () => {
    fc.assert(
      fc.property(drawn, fc.constantFrom(50, 300, 900), fc.boolean(), (d, bridge, perLine) => {
        const { legs, lineOf } = legsOf(d.lines);
        const lines = perLine ? lineOf : undefined;
        expect(JSON.stringify(bridges(legs, bridge, lines))).toBe(
          JSON.stringify(old.bridges(legs, bridge, lines))
        );
      }),
      { numRuns: 200 }
    );
  });

  test("gives 0.7.0's graph and way for every graph asked, one memo a box", () => {
    fc.assert(
      fc.property(
        drawn,
        fc.constantFrom(0, 300),
        fc.constantFrom(0, 2, 3, 5),
        (d, bridge, closing) => {
          const memo = new LineMemo();
          // One session, as a fairway stage's graphs are asked in one: it lists the box once.
          let listed = 0;
          const session = {
            objects: () => {
              listed++;
              return objectsOf(d.lines);
            }
          } as unknown as Session;
          // Each graph asked in turn of one memo, then the first again, as the stages ask them.
          const asked = [...LINE_GRAPHS, LINE_GRAPHS[0] as LineGraph];
          const found = asked
            .map((how) => compared(d, how, bridge, { memo, session, closing }))
            .join("");
          expect(found).toBe("");
          expect(listed).toBe(1);
        }
      ),
      { numRuns: 200 }
    );
  });
});

describe("the line bases a plan shares", () => {
  // CodeRabbit on PR #49 (2026-12-08): a plan not over a prepared index may run its sessions on
  // different indexes; a base listed on one is never given to a session on another.
  const SW: LonLat = [22.2, 60.1];
  const NE: LonLat = [22.4, 60.3];
  const shortcut: LonLat[] = [
    [22.25, 60.2],
    [22.35, 60.2]
  ];
  const listing = (lines: LonLat[][]) => {
    const s = { listed: 0, session: {} as Session };
    s.session = {
      objects: () => {
        s.listed++;
        return objectsOf(lines);
      }
    } as unknown as Session;
    return s;
  };

  test("unpinned, each session lists its own index's lines once, its graphs sharing them", () => {
    const memo = new LineMemo();
    const older = listing([]);
    const newer = listing([shortcut]);
    expect(memo.of(older.session, SW, NE, 2).legs).toHaveLength(0);
    expect(memo.of(older.session, SW, NE, 2).legs).toHaveLength(0);
    expect(memo.of(newer.session, SW, NE, 2).legs).toHaveLength(1);
    expect([older.listed, newer.listed]).toEqual([1, 1]);
  });

  test("pinned to one prepared index, the plan's sessions share each box's base", () => {
    const memo = new LineMemo(true);
    const first = listing([shortcut]);
    const second = listing([shortcut]);
    const base = memo.of(first.session, SW, NE, 2);
    expect(memo.of(second.session, SW, NE, 2)).toBe(base);
    expect([first.listed, second.listed]).toEqual([1, 0]);
  });
});

describe("links at junctions many legs meet", () => {
  /** A graph whose edges' far nodes count their reads: the work of finding a link's pair. */
  function counted(): { g: Graph; read: () => number } {
    const g = new Graph();
    let read = 0;
    const to = new Proxy(g.to, {
      get(t, k, r) {
        if (typeof k === "string" && /^\d+$/.test(k)) {
          read++;
        }
        return Reflect.get(t, k, r) as unknown;
      }
    });
    Object.defineProperty(g, "to", { value: to });
    return { g, read: () => read };
  }

  test("each new leg from a junction is linked without looking through the junction's legs", () => {
    // CodeRabbit on PR #49 (2026-12-08): 1 000 spokes from one point looked at 499 500 edges.
    const { g, read } = counted();
    const hub = g.node([22, 60]);
    const spokes = Array.from({ length: 1000 }, (_, i) => g.node([22 + (i + 1) * 1e-4, 60.01]));
    spokes.forEach((s) => g.link(hub, s));
    expect(read()).toBeLessThan(5000);
    // Linked again, each spoke keeps its pair, found from either end.
    const again = spokes.map((s) => {
      g.link(s, hub);
      return g.pair.at(-1);
    });
    expect(again).toEqual(spokes.map((_, i) => i));
    expect(g.pairs).toBe(1000);
  });

  test("two junctions with many legs each are linked again and again without looking through them", () => {
    // CodeRabbit on PR #49 (2026-12-08): 1 000 links each of A–X and B–Y, then 1 000 of A–B.
    const { g, read } = counted();
    const [a, x, b, y] = [
      g.node([22, 60]),
      g.node([22.1, 60]),
      g.node([22, 60.1]),
      g.node([22.1, 60.1])
    ];
    for (let k = 0; k < 1000; k++) {
      g.link(a, x);
      g.link(b, y);
    }
    for (let k = 0; k < 1000; k++) {
      g.link(a, b);
    }
    expect(read()).toBeLessThan(5000);
    // Every link between the same two points shares one pair, the edges in the order linked.
    expect(g.pairs).toBe(3);
    expect([g.pairOf(x, a), g.pairOf(y, b), g.pairOf(b, a), g.pairOf(x, y)]).toEqual([0, 1, 2, -1]);
    expect(g.edges[a]?.slice(0, 3).map((e) => g.to[e])).toEqual([x, x, x]);
    expect(g.edges[a]?.at(-1)).toBe(g.to.length - 2);
  });
});
