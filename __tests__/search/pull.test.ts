import type { LonLat } from "../../src/foundation/geo";
import type { Verdict } from "../../src/oracle/contract";
import { pull } from "../../src/search/pull";

/** String pulling stops at its work limit and says so (plan §4.1, bounded work). */

const OK: Verdict = { status: "ok", risk: 0, flags: [] };
const FAIL: Verdict = { status: "fail", risk: 0.9, flags: [] };
const points: LonLat[] = Array.from({ length: 9 }, (_, i) => [i / 1000, 0]);

describe("string pulling", () => {
  test("a work limit reached between candidates stops it with no further checks", async () => {
    let checks = 0;
    const r = await pull(
      points,
      () => {
        checks++;
        return FAIL;
      },
      { exhausted: () => checks >= 2, pause: () => Promise.resolve() }
    );
    expect(r).toBe("work");
    expect(checks).toBe(2);
  });

  test("within its work, the first passing candidate is the next waypoint", async () => {
    const r = await pull(points, (_a, b) => (b[0] <= 0.0045 ? OK : FAIL), {
      exhausted: () => false,
      pause: () => Promise.resolve()
    });
    expect(r).toEqual([points[0], points[4], points[5], points[6], points[7], points[8]]);
  });

  test("pulled by cost, the cheapest candidate is the next waypoint, not the farthest", async () => {
    const tried: number[] = [];
    // Every candidate is acceptable; the one to point 4 is cheapest.
    const r = await pull(
      points,
      (_a, b) => {
        tried.push(Math.round(b[0] * 1000));
        return OK;
      },
      { exhausted: () => false, pause: () => Promise.resolve() },
      undefined,
      undefined,
      { accept: () => true, score: (_v, _i, j) => Math.abs(j - 4) }
    );
    // From point 0 it tries 8, 4 and 2, and keeps 4; from 4, 8 is the end.
    expect(tried.slice(0, 3)).toEqual([8, 4, 2]);
    expect(r?.[1]).toEqual(points[4]);
    expect(r?.[r.length - 1]).toEqual(points[8]);
  });

  test("pulled by cost, a candidate it does not accept is never taken", async () => {
    const r = await pull(
      points,
      () => OK,
      { exhausted: () => false, pause: () => Promise.resolve() },
      undefined,
      undefined,
      { accept: () => false, score: () => 0 }
    );
    expect(r).toEqual(points);
  });
});

describe("string pulling by cost, shortcut after shortcut", () => {
  test("prices each from the route's last kept waypoint, not the path's it dropped", async () => {
    const five: LonLat[] = Array.from({ length: 5 }, (_, i) => [i / 1000, 0]);
    const asked: { i: number; from: LonLat | undefined }[] = [];
    // 0→2 and then 2→4 are the only shortcuts taken.
    const takes = (i: number, j: number): boolean => (i === 0 && j === 2) || (i === 2 && j === 4);
    const r = await pull(
      five,
      () => OK,
      { exhausted: () => false, pause: () => Promise.resolve() },
      undefined,
      undefined,
      {
        accept: (_v, i, j, from) => {
          asked.push({ i, from });
          return takes(i, j);
        },
        score: () => 0
      }
    );
    expect(r).toEqual([five[0], five[2], five[4]]);
    // From point 2 the route comes from point 0, which it kept; point 1 it dropped.
    expect(asked.filter((a) => a.i === 2).every((a) => a.from === five[0])).toBe(true);
    expect(asked.filter((a) => a.i === 0).every((a) => a.from === undefined)).toBe(true);
  });
});
