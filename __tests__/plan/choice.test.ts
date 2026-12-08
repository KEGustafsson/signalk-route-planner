import { BY_LENGTH, CHOICE_MARGIN, priceOf, replaces, termsOf } from "../../src/plan/choice";
import { DRAW_GAIN, rivalOf } from "../../src/plan/narrows";
import { DEFAULT_PLAN } from "../../src/plan/options";
import type { Part, Stage } from "../../src/plan/stages";
import { at } from "../helpers/synthetic-oracle";

/**
 * One rule for choosing between two ways a plan has in hand (`choice.ts`, plan §4.1, decision
 * 2026-12-08): a way that passes before a fallback, then the lower price by more than 1 m.
 */

const route = (x: number, fallback?: string): Part => ({
  kind: "route",
  coordinates: [at(0, 0), at(x / 2, 0), at(x, 0)],
  ...(fallback !== undefined && { fallback })
});
const narrows: Part = { kind: "narrows", xteLimit: 0, coordinates: [at(1_000, 0), at(1_400, 0)] };

describe("which of two ways stands", () => {
  test("a way that passes takes a fallback's place whatever their lengths, never the reverse", () => {
    expect(replaces({ parts: [route(9_000)] }, { parts: [route(1_000, "x")] }, BY_LENGTH, 1)).toBe(
      true
    );
    expect(replaces({ parts: [route(1_000, "x")] }, { parts: [route(9_000)] }, BY_LENGTH, 1)).toBe(
      false
    );
    // A way's own mark, where given, decides over its parts'.
    const marked = { parts: [route(1_000)], fallback: true };
    expect(replaces(marked, { parts: [route(9_000)] }, BY_LENGTH, 1)).toBe(false);
  });

  test("between two of a kind, only a way cheaper by more than the margin", () => {
    const held = { parts: [route(1_000)] };
    expect(replaces({ parts: [route(999.5)] }, held, BY_LENGTH, CHOICE_MARGIN)).toBe(false);
    expect(replaces({ parts: [route(998.5)] }, held, BY_LENGTH, CHOICE_MARGIN)).toBe(true);
    expect(replaces({ parts: [route(1_000)] }, held, BY_LENGTH, 0)).toBe(false);
  });

  test("a way's slack lets it stand that much longer", () => {
    const lines = { parts: [route(1_000)] };
    const off = { parts: [route(1_100)], slack: 1 / 0.9 };
    expect(replaces(lines, off, BY_LENGTH, 0)).toBe(false);
    expect(replaces({ parts: [route(980)] }, off, BY_LENGTH, 0)).toBe(true);
  });

  test("narrow water is priced at the shortest route's terms, length alone otherwise", () => {
    const t = termsOf(DEFAULT_PLAN);
    expect(t).toEqual({ narrow: DEFAULT_PLAN.narrowWeight, entry: DEFAULT_PLAN.narrowEntry });
    expect(termsOf({ ...DEFAULT_PLAN, preferLines: true })).toBe(BY_LENGTH);
    expect(termsOf({ ...DEFAULT_PLAN, riskWeight: 1 })).toBe(BY_LENGTH);
    // A way through 400 m of narrows pays its entry: 300 m more than 400 m of open water.
    const through = [route(1_000), narrows];
    const open: Part[] = [route(1_000), { ...narrows, kind: "route" }];
    expect(priceOf(through, t.narrow, t.entry) - priceOf(open, t.narrow, t.entry)).toBeCloseTo(
      300 + 400 * t.narrow,
      0
    );
    expect(replaces({ parts: open }, { parts: through }, t, 1)).toBe(true);
    expect(replaces({ parts: open }, { parts: through }, BY_LENGTH, 1)).toBe(false);
  });
});

describe("the way not chosen, drawn to compare (`rivalOf`)", () => {
  const st = { opts: DEFAULT_PLAN } as unknown as Stage;
  const direct = { status: "ok" as const, risk: 0, flags: [] };
  const search = (x: number, fallback?: string) => ({
    ok: true as const,
    coordinates: [at(0, 0), at(x / 2, 100), at(x, 0)],
    direct,
    squares: 1,
    work: 0,
    ...(fallback !== undefined && { fallback })
  });
  const lines = (x: number) => [at(0, 0), at(x / 2, -100), at(x, 0)];

  test("is the lines' way within DRAW_GAIN of the search's and under the stage's bound", () => {
    const o = search(10_000);
    const near = lines(10_000 * (1 + DRAW_GAIN / 2));
    expect(rivalOf(st, o, near, o, undefined)?.coordinates).toEqual(near);
    expect(rivalOf(st, o, lines(10_000 * (1 + 2 * DRAW_GAIN)), o, undefined)).toBeUndefined();
    expect(rivalOf(st, o, near, o, 10_000)).toBeUndefined();
  });

  test("is the search's way where the lines' way was chosen", () => {
    const o = search(10_050);
    const f = lines(10_000);
    const chosen = { ...o, coordinates: f, alongLines: true as const };
    expect(rivalOf(st, o, f, chosen, undefined)?.coordinates).toEqual(o.coordinates);
  });

  test("is none for a fallback search, with preference lines, or without the lines' way", () => {
    const o = search(10_000, "no way");
    const f = lines(10_050);
    expect(rivalOf(st, o, f, { ...o, coordinates: f }, undefined)).toBeUndefined();
    const prefer = { opts: { ...DEFAULT_PLAN, preferLines: true } } as unknown as Stage;
    expect(rivalOf(prefer, search(10_000), f, search(10_000), undefined)).toBeUndefined();
    expect(rivalOf(st, search(10_000), undefined, search(10_000), undefined)).toBeUndefined();
  });
});
