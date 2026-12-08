import fc from "fast-check";
import type { Leg } from "../../src/plan/gate";
import { SLOT_MS } from "../../src/plan/gate";
import type { PassPlace } from "../../src/plan/wait-places";
import { TABLE_FULL, timetable } from "../../src/plan/wait-table";
import { schedule0 } from "../helpers/wait-table-0.7";

/**
 * The wait schedule's table (`wait-table.ts`), built a leg at a time with a pause between legs
 * and a cap on its size, held to the table as it was (`helpers/wait-table-0.7.ts`): the same
 * departure, arrival and waits, from a table of the same size.
 */

const NOW = Date.parse("2026-12-08T06:00:00Z");
const MINUTE = 60_000;
const none = (): Promise<void> => Promise.resolve();

interface Case {
  legs: Leg[];
  places: (PassPlace | undefined)[];
  gated: Map<number, boolean[]>;
  latest: number;
}

/** Legs of these sailing times, from the start. */
function legsOf(times: readonly number[]): Leg[] {
  const legs: Leg[] = [];
  let t = 0;
  for (const dt of times) {
    legs.push({ a: [0, 0], b: [0, 0], from: t, to: t + dt });
    t += dt;
  }
  return legs;
}

/** Sailing times in whole minutes, so legs meet slot boundaries and ties are many, or in ms. */
const sailing = fc.oneof(
  fc.integer({ min: 1, max: 40 }).map((m) => m * MINUTE),
  fc.double({ min: 1_000, max: 40 * MINUTE, noNaN: true })
);

const route = (): PassPlace => ({ at: [0, 0], kind: "route", detourMs: 0 });
const anchorage = (m: number): PassPlace => ({
  at: [0, 0],
  kind: "anchorage",
  detourMs: m * MINUTE
});

const place: fc.Arbitrary<PassPlace | undefined> = fc.oneof(
  fc.constant(undefined),
  fc.constant(route()),
  fc.integer({ min: 1, max: 50 }).map(anchorage)
);

const cases: fc.Arbitrary<Case> = fc
  .record({
    times: fc.array(sailing, { minLength: 2, maxLength: 14 }),
    places: fc.array(place, { minLength: 14, maxLength: 14 }),
    gates: fc.array(fc.option(fc.array(fc.boolean(), { minLength: 40, maxLength: 40 })), {
      minLength: 14,
      maxLength: 14
    }),
    wait: fc.integer({ min: 0, max: 16 })
  })
  .map(({ times, places, gates, wait }) => {
    const legs = legsOf(times);
    const gated = new Map<number, boolean[]>();
    gates.slice(0, legs.length).forEach((w, j) => {
      if (w) {
        gated.set(j, w);
      }
    });
    return { legs, places: places.slice(0, legs.length), gated, latest: NOW + wait * SLOT_MS };
  });

describe("the wait schedule's table", () => {
  test("property: arrives, departs and waits as the table did, from as many leave times", async () => {
    let waited = 0;
    await fc.assert(
      fc.asyncProperty(cases, async (c) => {
        const g = { departure: NOW, latest: c.latest };
        const was = schedule0(g, c.legs, c.places, c.gated, NOW);
        const is = await timetable(g, c.legs, c.places, c.gated, none);
        if (is === TABLE_FULL || was === undefined || is === undefined) {
          return was === is;
        }
        waited += Number(was.waits.length > 0);
        const waits = [...is.waitAt.keys()]
          .reverse()
          .map((j, i) => [j, is.waits[i]?.arrive, is.waits[i]?.leave]);
        // The old trace gives the wait's times with its detour; the new one less half of it each way.
        const before = was.waits.map((w) => {
          const half = (c.places[w.j] as PassPlace).detourMs / 2;
          return [w.j, w.arrive + half, w.leave - half];
        });
        return (
          is.departure === was.departure &&
          is.arrive === was.arrive &&
          is.entries === was.entries &&
          JSON.stringify(waits) === JSON.stringify(before)
        );
      }),
      { numRuns: 400 }
    );
    // Schedules that wait on the way are among the cases.
    expect(waited).toBeGreaterThan(40);
  });

  test("a wait as long as a detour, before a place on the route, still opens a gate no later place can wait for", async () => {
    // Leg 6 opens for the slot from 45 minutes only. Each place's anchorage lies a detour away;
    // the boat reaches leg 6 at 38 minutes, too late to go to the anchorage before it and back
    // by 45. Going to the first two anchorages and straight back puts it there at 45 minutes.
    const legs = legsOf([1_000, 60_000, 1_000, 60_000, 2_160_000, 1_000, 1_000]);
    const places = [
      anchorage(1),
      anchorage(6),
      route(),
      anchorage(1),
      anchorage(8),
      undefined,
      anchorage(8)
    ];
    const gated = new Map([[6, Array.from({ length: 40 }, (_, k) => k === 3)]]);
    const g = { departure: NOW, latest: NOW + 2 * SLOT_MS };
    const is = await timetable(g, legs, places, gated, none);
    const was = schedule0(g, legs, places, gated, NOW);
    expect(is !== TABLE_FULL && is?.arrive).toBe(was?.arrive);
    expect(was?.arrive).toBeLessThan(NOW + 46 * MINUTE);
  });

  test("is built a leg at a time, pausing between legs, and stops with a reason past its size", async () => {
    const legs = legsOf(Array.from({ length: 8 }, () => 5 * MINUTE));
    const places = legs.map(route);
    const gated = new Map([[7, Array.from({ length: 40 }, (_, k) => k >= 8)]]);
    const g = { departure: NOW, latest: NOW + 16 * SLOT_MS };
    let pauses = 0;
    const is = await timetable(g, legs, places, gated, () => {
      pauses++;
      return Promise.resolve();
    });
    expect(is !== TABLE_FULL && is !== undefined && pauses).toBe(legs.length - 1);
    const entries = is !== TABLE_FULL ? (is?.entries ?? 0) : 0;
    expect(await timetable(g, legs, places, gated, none, entries)).not.toBe(TABLE_FULL);
    expect(await timetable(g, legs, places, gated, none, entries - 1)).toBe(TABLE_FULL);
  });
});
