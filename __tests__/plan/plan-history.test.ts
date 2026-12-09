import fc from "fast-check";
import type { PlanningApiV1 } from "../../src/oracle/contract";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { plan } from "../../src/plan/plan";
import { onPrepared } from "../../src/plan/prepared";
import { disc, KEPT_WORK, PAINT_WORK, tileAt, tiledApi } from "../helpers/tiled-oracle";

/**
 * A plan's route and work do not depend on the plans before it in the process (decision,
 * 2026-12-09). signalk-underkeel keeps the raster blocks it painted for an index across plans;
 * a kept block cost less work, so the second of two plans on one index did less work than the
 * same plan alone, and where its work limit fell moved with it. Each plan now gives every one
 * of its sessions one scope of its own (`counting`, plan/aborted.ts), and the provider charges a
 * block by what that scope read. The tiled oracle keeps blocks across plans and charges them as
 * underkeel does, by the scope where a session gives one.
 */

const NOW = Date.parse("2026-11-19T07:00:00Z");
const NEVER = new AbortController().signal;
const FROM = tileAt(20.5, 120.5);
const TO = tileAt(260.5, 130.5);
const OPTS = { ...DEFAULT_PLAN, maxWork: 20_000_000 };

interface Trip {
  xteLimit: number;
  narrows: boolean;
  wait: boolean;
  alternatives: boolean;
  /** Planned over an API made by `onPrepared`, as a plan on a prepared index is. */
  prepared: boolean;
}

const tripArb: fc.Arbitrary<Trip> = fc.record({
  xteLimit: fc.constantFrom(10, 30),
  narrows: fc.boolean(),
  wait: fc.boolean(),
  alternatives: fc.boolean(),
  prepared: fc.boolean()
});

function planned(api: PlanningApiV1, t: Trip) {
  const on = t.prepared
    ? onPrepared(api, {
        coverage: undefined,
        session: (params, signal, job, scope) => api.session(params, signal, job, scope),
        routeCheck: (body, signal) => api.routeCheck(body, signal),
        release: () => undefined
      })
    : api;
  return plan(
    on,
    {
      from: FROM,
      to: TO,
      departure: NOW,
      speed: 3,
      xteLimit: t.xteLimit,
      narrows: t.narrows,
      ...(t.wait && { latestDeparture: NOW + 2 * 3_600_000 }),
      ...(t.alternatives && { alternatives: true })
    },
    NEVER,
    NOW,
    OPTS
  );
}

describe("a plan after others on one provider", () => {
  test("is the plan on a provider nothing was asked of: the same route and work (property)", async () => {
    const island = fc.tuple(
      fc.integer({ min: 50, max: 230 }),
      fc.integer({ min: 60, max: 190 }),
      fc.integer({ min: 2, max: 24 })
    );
    let served = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(island, { minLength: 1, maxLength: 5 }),
        fc.array(tripArb, { minLength: 1, maxLength: 2 }),
        tripArb,
        async (islands, before, trip) => {
          const land = islands.flatMap(([x, y, r]) => disc(x, y, r));
          const shared = tiledApi(land, true, true);
          for (const t of before) {
            await planned(shared, t);
          }
          const kept = shared.asked.kept;
          const after = await planned(shared, trip);
          const fresh = tiledApi(land, true, true);
          const alone = await planned(fresh, trip);
          expect(after).toEqual(alone);
          // The plan read blocks the plans before it had left kept, not only its own.
          served += shared.asked.kept - kept > fresh.asked.kept ? 1 : 0;
        }
      ),
      {
        numRuns: 10,
        examples: [
          // An island across the straight line: every plan reads the blocks round it.
          [
            [[140, 125, 28]],
            [{ xteLimit: 30, narrows: true, wait: false, alternatives: false, prepared: false }],
            { xteLimit: 10, narrows: false, wait: true, alternatives: false, prepared: true }
          ]
        ]
      }
    );
    // Where the straight line is clear a plan reads no block; the island's plans do.
    expect(served).toBeGreaterThan(0);
  });

  test("one plan's sessions share its scope: a block read again in the plan costs the kept work", async () => {
    const api = tiledApi(disc(140, 125, 28), true, true);
    const scopes = new Set<object | undefined>();
    const works: number[] = [];
    const watched: PlanningApiV1 = {
      ...api,
      session: (params, signal, job, scope) => {
        scopes.add(scope);
        return api.session(
          params,
          signal,
          (s) => {
            const raster = s.raster?.bind(s);
            return job(
              raster
                ? {
                    ...s,
                    halfWidth: s.halfWidth,
                    rasterZoom: s.rasterZoom,
                    raster: (x0, y0, cols, rows) => {
                      const before = s.work();
                      const r = raster(x0, y0, cols, rows);
                      works.push(s.work() - before);
                      return r;
                    },
                    work: () => s.work(),
                    pause: () => s.pause()
                  }
                : s
            );
          },
          scope
        );
      }
    };
    const t: Trip = {
      xteLimit: 30,
      narrows: true,
      wait: false,
      alternatives: true,
      prepared: false
    };
    await planned(watched, t);
    const first = [...scopes];
    expect(first).toHaveLength(1);
    expect(first[0]).toBeInstanceOf(Object);
    expect(works).toContain(KEPT_WORK);
    expect(works).toContain(PAINT_WORK);
    scopes.clear();
    await planned(watched, t);
    // The next plan has a scope of its own.
    expect([...scopes]).toHaveLength(1);
    expect([...scopes][0]).not.toBe(first[0]);
  });
});
