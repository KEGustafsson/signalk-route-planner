import type { LonLat } from "../../src/foundation/geo";
import { cutAt, DETOUR, LOOK, lookFrom, priceOf, secondLook } from "../../src/plan/second-look";
import { WORK_LIMIT } from "../../src/plan/search";
import type { Part, Staged } from "../../src/plan/stages";
import { at } from "../helpers/synthetic-oracle";

/**
 * A second look at a route's ends (`plan/second-look.ts`): a stretch near an end that runs far
 * longer than the straight line is planned again as a trip of its own, and the cheaper stands.
 */

const DIRECT: Extract<Staged, { ok: true }>["direct"] = { status: "ok", risk: 0, flags: [] };

const found = (parts: Part[], work = 1000): Extract<Staged, { ok: true }> => ({
  ok: true,
  parts,
  direct: DIRECT,
  work,
  squares: 10
});

/** A route from 10 km east, straight in, then a detour round the north to the destination. */
const detour: Part[] = [
  {
    kind: "route",
    xteLimit: 30,
    coordinates: [at(10_000, 0), at(4_000, 0), at(2_000, 2_000), at(-500, 1_500), at(0, 0)]
  }
];
const straightIn: Part[] = [
  { kind: "route", xteLimit: 30, coordinates: [at(4_000, 0), at(1_000, 0)] },
  { kind: "narrows", xteLimit: 0, coordinates: [at(1_000, 0), at(0, 0)] }
];

describe("a second look at a route's ends", () => {
  test("looks from the last point LOOK metres out, and only where the stretch is a detour", () => {
    const path = detour[0]?.coordinates as LonLat[];
    expect(lookFrom(path, "end")).toEqual(at(4_000, 0));
    // The start's first 4 km run straight.
    expect(lookFrom(path, "start")).toBeUndefined();
    // A stretch no more than DETOUR times the straight line is not looked at.
    const near: LonLat[] = [
      at(10_000, 0),
      at(LOOK, 0),
      at(LOOK / 2, (LOOK * DETOUR) / 4),
      at(0, 0)
    ];
    expect(lookFrom(near, "end")).toBeUndefined();
  });

  test("splices in a cheaper plan of the stretch, from the point it was looked at from", async () => {
    const asked: [LonLat, LonLat][] = [];
    const out = await secondLook(
      found(detour),
      (a, b) => {
        asked.push([a, b]);
        return Promise.resolve(found(straightIn, 500));
      },
      { maxWork: 1_000_000, narrow: 1 }
    );
    expect(asked).toEqual([[at(4_000, 0), at(0, 0)]]);
    if (!out.ok) {
      throw new Error("refused");
    }
    expect(out.parts.map((p) => p.kind)).toEqual(["route", "route", "narrows"]);
    expect(out.parts[0]?.coordinates).toEqual([at(10_000, 0), at(4_000, 0)]);
    expect(out.work).toBe(1500);
    expect(priceOf(out.parts, 1)).toBeLessThan(priceOf(detour, 1));
  });

  test("compares the whole routes where the look starts inside a passage, its entry kept once", async () => {
    // A passage from 8 km out, the look from 4 km inside it. The way round its last stretch,
    // 7.45 km at no narrow price, is cheaper than that stretch with an entry (7.6 km), but the
    // passage's first 4 km stay, and their entry with them: the whole route costs more.
    const inPassage: Part[] = [
      { kind: "route", xteLimit: 30, coordinates: [at(20_000, 0), at(8_000, 0)] },
      {
        kind: "narrows",
        xteLimit: 0,
        coordinates: [at(8_000, 0), at(4_000, 0), at(2_000, 2_000), at(-500, 1_500), at(0, 0)]
      }
    ];
    const round: Part[] = [
      { kind: "route", xteLimit: 30, coordinates: [at(4_000, 0), at(2_000, 3_143), at(0, 0)] }
    ];
    const out = await secondLook(found(inPassage), () => Promise.resolve(found(round, 10)), {
      maxWork: 1_000_000,
      narrow: 0.05,
      entry: 300
    });
    if (!out.ok) {
      throw new Error("refused");
    }
    expect(out.parts).toEqual(inPassage);
  });

  test("two narrows parts meeting are one passage, its entry priced once", () => {
    const one: Part[] = [
      { kind: "narrows", xteLimit: 0, coordinates: [at(0, 0), at(1_000, 0)] },
      { kind: "narrows", xteLimit: 0, coordinates: [at(1_000, 0), at(2_000, 0)] }
    ];
    expect(priceOf(one, 0, 300)).toBeCloseTo(2_000 + 300, 0);
    const two: Part[] = [
      one[0] as Part,
      { kind: "route", xteLimit: 30, coordinates: [at(1_000, 0), at(1_500, 0)] },
      { kind: "narrows", xteLimit: 0, coordinates: [at(1_500, 0), at(2_000, 0)] }
    ];
    expect(priceOf(two, 0, 300)).toBeCloseTo(2_000 + 600, 0);
  });

  test("keeps the route where the stretch planned alone costs more, narrow water priced in", async () => {
    // 4 km straight, all of it narrow: 8 km at weight 1, against the detour's 6.7 km.
    const narrow: Part[] = [
      { kind: "narrows", xteLimit: 0, coordinates: [at(4_000, 0), at(0, 0)] }
    ];
    const out = await secondLook(found(detour), () => Promise.resolve(found(narrow)), {
      maxWork: 1_000_000,
      narrow: 1
    });
    // The route stands; the look's work and squares count.
    expect(out).toEqual({ ...found(detour, 2_000), squares: 20 });
  });

  test("never trades a stretch that passes for one only a fallback finds", async () => {
    const risky: Part[] = [
      { kind: "route", xteLimit: 30, fallback: "no way", coordinates: [at(4_000, 0), at(0, 0)] }
    ];
    const out = await secondLook(found(detour), () => Promise.resolve(found(risky)), {
      maxWork: 1_000_000,
      narrow: 1
    });
    // The route stands; the look's work and squares count.
    expect(out).toEqual({ ...found(detour, 2_000), squares: 20 });
  });

  test("takes a stretch that passes for one only a fallback found, though it is longer", async () => {
    // One rule for every choice (`choice.ts`, 2026-12-08): a way that passes before a fallback.
    const fell: Part[] = [{ ...(detour[0] as Part), fallback: "no way" }];
    const longer: Part[] = [
      { kind: "route", xteLimit: 30, coordinates: [at(4_000, 0), at(2_000, -4_000), at(0, 0)] }
    ];
    const out = await secondLook(found(fell), () => Promise.resolve(found(longer)), {
      maxWork: 1_000_000,
      narrow: 1
    });
    if (!out.ok) {
      throw new Error("refused");
    }
    // The head keeps its mark; the stretch looked at is the look's, which passes.
    expect(out.parts.map((p) => p.fallback)).toEqual(["no way", undefined]);
    expect(out.parts[1]?.coordinates).toEqual(longer[0]?.coordinates);
    expect(priceOf(out.parts, 1)).toBeGreaterThan(priceOf(fell, 1));
  });

  test("a refusal keeps the route; a provider's failure is the answer; no work left, no look", async () => {
    const refused = await secondLook(
      found(detour),
      () =>
        Promise.resolve({
          ok: false as const,
          refusal: {
            ok: false as const,
            reason: "no way",
            direct: DIRECT,
            squares: 0,
            unverified: 0,
            work: 9
          },
          direct: DIRECT,
          work: 9
        }),
      { maxWork: 1_000_000, narrow: 1 }
    );
    // The route stands, and the look's work counts.
    expect(refused).toEqual(found(detour, 1009));
    const failed = await secondLook(
      found(detour),
      () => Promise.resolve({ ok: false as const, status: 503, error: "building" }),
      { maxWork: 1_000_000, narrow: 1 }
    );
    expect(failed).toEqual({ ok: false, status: 503, error: "building" });
    let asked = 0;
    await secondLook(
      found(detour, 1_000_000),
      () => {
        asked++;
        return Promise.resolve(found(straightIn));
      },
      { maxWork: 1_000_000, narrow: 1 }
    );
    expect(asked).toBe(0);
  });

  test("every look's work counts, a way not taken included, and the next gets what is left", async () => {
    // Detours at both ends: 10 km between, the last 4 km round the north, the first 4 km round
    // the south.
    const both: Part[] = [
      {
        kind: "route",
        xteLimit: 30,
        coordinates: [
          at(14_000, 0),
          at(13_000, -2_000),
          at(10_500, -1_500),
          at(10_000, 0),
          at(4_000, 0),
          at(2_000, 2_000),
          at(-500, 1_500),
          at(0, 0)
        ]
      }
    ];
    const budgets: number[] = [];
    const out = await secondLook(
      found(both, 1_000),
      (a, b, maxWork) => {
        budgets.push(maxWork);
        // Each way costs more than the stretch it would replace, so neither is taken.
        const long: Part[] = [
          { kind: "narrows", xteLimit: 0, coordinates: [a, at(7_000, 9_000), b] }
        ];
        return Promise.resolve(found(long, 900));
      },
      { maxWork: 4_000, narrow: 1 }
    );
    expect(budgets).toEqual([3_000, 2_100]);
    if (!out.ok) {
      throw new Error("refused");
    }
    expect(out.parts).toEqual(both);
    expect(out.work).toBe(2_800);
    expect(out.squares).toBe(30);
  });

  test("a look that runs out of work is dropped: the route it set out to improve stands", async () => {
    const out = await secondLook(
      found(detour, 1_000),
      () =>
        Promise.resolve({
          ok: false as const,
          refusal: {
            ok: false as const,
            reason: WORK_LIMIT,
            direct: DIRECT,
            squares: 4,
            unverified: 0,
            work: 500
          },
          direct: DIRECT,
          work: 500
        }),
      { maxWork: 1_500, narrow: 1 }
    );
    // The route as found, the look's work and squares counted.
    expect(out).toEqual({ ...found(detour, 1_500), squares: 14 });
  });

  test("a look that finds its way with the work past the limit is taken: the limit bounds its search", async () => {
    // The checks after a search may take its work past what it was given.
    const out = await secondLook(
      found(detour, 1_000),
      () => Promise.resolve(found(straightIn, 600)),
      { maxWork: 1_500, narrow: 1 }
    );
    expect(out).toMatchObject({ ok: true, work: 1_600, squares: 20 });
    expect(out.ok && out.parts.map((p) => p.kind)).toEqual(["route", "route", "narrows"]);
  });

  test("never looks from the route's other end: that would plan the whole trip again", () => {
    // The review's path (planner-flow, 2026-12-07): every inner vertex is under LOOK from an end.
    const path = [at(0, 0), at(800, 1_500), at(2_400, 1_500), at(3_200, 0)];
    expect(lookFrom(path, "end")).toBeUndefined();
    expect(lookFrom(path, "start")).toBeUndefined();
  });

  test("drops a look whose way starts at the cut in a harbour part: no berth leg mid-route", async () => {
    const harboured: Part[] = [
      {
        kind: "harbour",
        end: "start",
        xteLimit: 0,
        berth: at(3_970, 0),
        coordinates: [at(4_000, 0), at(3_970, 0), at(3_000, 0)]
      },
      { kind: "route", xteLimit: 30, coordinates: [at(3_000, 0), at(0, 0)] }
    ];
    const out = await secondLook(found(detour), () => Promise.resolve(found(harboured, 10)), {
      maxWork: 1_000_000,
      narrow: 0
    });
    expect(out.ok && out.parts).toEqual(detour);
  });

  test("prices a harbour part as a narrows part, its berth leg at its length", () => {
    const narrows: Part[] = [
      { kind: "narrows", xteLimit: 0, coordinates: [at(0, 0), at(1_000, 0)] }
    ];
    const harbour: Part[] = [
      { kind: "harbour", end: "start", xteLimit: 0, coordinates: [at(0, 0), at(1_000, 0)] }
    ];
    expect(priceOf(harbour, 0.05, 300)).toBeCloseTo(priceOf(narrows, 0.05, 300), 6);
    const berthed: Part[] = [
      {
        kind: "harbour",
        end: "start",
        xteLimit: 0,
        berth: at(40, 0),
        coordinates: [at(0, 0), at(40, 0), at(1_000, 0)]
      }
    ];
    expect(priceOf(berthed, 0.05, 300)).toBeCloseTo(40 + 960 * 1.05 + 300, 0);
  });

  test("draws the route tight across the point a stretch was spliced in at", async () => {
    const eased: LonLat[] = [];
    const out = await secondLook(found(detour), () => Promise.resolve(found(straightIn, 500)), {
      maxWork: 1_000_000,
      narrow: 1,
      ease: (parts, at, maxWork) => {
        eased.push(at);
        expect(maxWork).toBe(1_000_000 - 1_500);
        return Promise.resolve({ ok: true, value: { parts: parts.slice(1), work: 7 } });
      }
    });
    expect(eased).toEqual([at(4_000, 0)]);
    expect(out).toMatchObject({ ok: true, work: 1_507 });
    expect(out.ok && out.parts.map((p) => p.kind)).toEqual(["route", "narrows"]);
  });

  test("cuts parts at a vertex of theirs", () => {
    const parts: Part[] = [
      { kind: "route", coordinates: [at(0, 0), at(100, 0), at(200, 0)] },
      { kind: "narrows", coordinates: [at(200, 0), at(300, 0)] }
    ];
    expect(cutAt(parts, at(100, 0))).toEqual([
      [{ kind: "route", coordinates: [at(0, 0), at(100, 0)] }],
      [
        { kind: "route", coordinates: [at(100, 0), at(200, 0)] },
        { kind: "narrows", coordinates: [at(200, 0), at(300, 0)] }
      ]
    ]);
    expect(cutAt(parts, at(200, 0))).toEqual([
      [{ kind: "route", coordinates: [at(0, 0), at(100, 0), at(200, 0)] }],
      [{ kind: "narrows", coordinates: [at(200, 0), at(300, 0)] }]
    ]);
  });
});
