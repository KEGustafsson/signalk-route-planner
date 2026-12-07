import type { PlanningApiV1, Session, Window } from "../../src/oracle/contract";
import { nowStages } from "../../src/plan/now";
import { DEFAULT_PLAN } from "../../src/plan/options";
import { OK_ONLY } from "../../src/search/passes";
import type { Chart, Circle } from "../helpers/synthetic-oracle";
import { at, syntheticApi } from "../helpers/synthetic-oracle";

/**
 * One request asks each question once (`timing.ts` `reusable`, plan §4.3): a box or leg one of
 * its searches asked at a window is answered from that verdict when a later search of the same
 * request, in the same session or another, asks it at that window again. Here a harbour stage's
 * fallback pass after its strict one, and the gate's fallback search after the first search.
 */

const NOW = Date.parse("2026-12-07T07:00:00Z");
const NEVER = new AbortController().signal;
const HOUR = 3_600_000;

/** `api` counting the questions asked again at a window they were asked at before. */
function counting(api: PlanningApiV1): { api: PlanningApiV1; repeats: () => number } {
  const seen = new Set<string>();
  let repeats = 0;
  const asked = (key: string): void => {
    if (seen.has(key)) {
      repeats++;
    }
    seen.add(key);
  };
  const keyOf = (kind: string, s: Session, a: unknown, b: unknown, w?: Window) =>
    JSON.stringify([kind, s.halfWidth, a, b, w?.start, w?.end]);
  const counted: PlanningApiV1 = {
    ...api,
    unavailable: () => api.unavailable(),
    coverage: () => api.coverage(),
    defaults: () => api.defaults(),
    routeCheck: (body, signal) => api.routeCheck(body, signal),
    session: (params, signal, job) =>
      api.session(params, signal, (s) =>
        job(
          new Proxy(s, {
            get(t, k) {
              if (k === "box" || k === "segment") {
                return (a: unknown, b: unknown, w?: Window) => {
                  asked(keyOf(k, t, a, b, w));
                  return k === "box"
                    ? t.box(a as never, b as never, w)
                    : t.segment(a as never, b as never, w);
                };
              }
              const v: unknown = Reflect.get(t, k);
              return typeof v === "function" ? (v as () => unknown).bind(t) : v;
            }
          })
        )
      )
  };
  return { api: counted, repeats: () => repeats };
}

/** A quay at (0, 0) inside a closed ring of shallows 420 m out: the way out crosses the ring. */
const QUAY: Circle = { x: 0, y: 52, r: 45 };
const ring = Array.from({ length: 66 }, (_, k) => ({
  x: 420 * Math.cos((k / 66) * 2 * Math.PI),
  y: 420 * Math.sin((k / 66) * 2 * Math.PI),
  r: 30
}));
const chart: Chart = { obstacles: [QUAY], shallows: ring };
const trip = { from: at(5000, 300), to: at(0, 0), departure: NOW, speed: 3 };

function stage(api: PlanningApiV1, fallback: boolean) {
  return {
    api,
    params: { departure: NOW, until: NOW + HOUR, speed: 3 },
    signal: NEVER,
    opts: DEFAULT_PLAN,
    rule: OK_ONLY,
    fallback
  };
}

describe("one request asks each question once", () => {
  test("a plan's harbour stage, strict then with the fallback, asks no square twice", async () => {
    const c = counting(syntheticApi(chart));
    const r = await nowStages(stage(c.api, true), trip, HOUR);
    expect(r.found.ok).toBe(true);
    expect(c.repeats()).toBe(0);
  });

  test("the gate's fallback search asks nothing the first search asked", async () => {
    const c = counting(syntheticApi(chart));
    const waits = { ...trip, latestDeparture: NOW + HOUR / 2 };
    const first = await nowStages(stage(c.api, false), waits, HOUR);
    expect(first.found.ok).toBe(false);
    const again = await nowStages(stage(c.api, true), waits, HOUR, [first.met]);
    expect(again.found.ok).toBe(true);
    expect(c.repeats()).toBe(0);
  });
});
