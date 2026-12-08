import type { LonLat } from "../../src/foundation/geo";
import type { Leg } from "../../src/plan/gate";
import { SLOT_MS, slotsOver } from "../../src/plan/gate";
import type { PassPlace } from "../../src/plan/wait-places";

/**
 * The wait schedule's table as signalk-route-planner kept it before the 2026-12-07 rewrite
 * (`waits.ts`, `leave-times.ts` at PR #48): every place adds its wait leaves, every leg keeps
 * its list. The property test holds the present table to it: the same departure and arrival.
 */

interface Leave {
  leave: number;
  arrive: number;
  from: number;
  departure: number;
}

export interface Input {
  departure: number;
  latest: number;
}

const PAST_BOUNDARY_MS = 1;

function leaveTimes(
  first: number,
  last: number,
  origin: number,
  ahead: readonly number[]
): number[] {
  const times = new Set<number>();
  for (const d of ahead) {
    for (let k = Math.floor((first + d - origin) / SLOT_MS) + 1; ; k++) {
      const on = origin + k * SLOT_MS - d;
      if (on > last) {
        break;
      }
      for (const t of d > 0 ? [on, on + PAST_BOUNDARY_MS] : [on]) {
        if (t > first && t <= last) {
          times.add(t);
        }
      }
    }
  }
  return [...times].sort((a, b) => a - b);
}

function waitsAfter(
  here: Leave[],
  last: number,
  origin: number,
  ahead: readonly number[],
  detour: number
): void {
  const direct = new Set(here.map((l) => l.leave));
  const back = detour > 0 ? here.map((l) => l.arrive + detour).filter((t) => t <= last) : [];
  const times = [
    ...new Set([...leaveTimes((here[0] as Leave).arrive + detour, last, origin, ahead), ...back])
  ]
    .filter((t) => !direct.has(t))
    .sort((a, b) => a - b);
  const n = here.length;
  let best: Leave | undefined;
  let next = 0;
  for (const t of times) {
    while (next < n && (here[next] as Leave).arrive + detour <= t) {
      const a = here[next] as Leave;
      if (!best || a.departure > best.departure) {
        best = a;
      }
      next++;
    }
    if (best) {
      here.push({ ...best, leave: t });
    }
  }
}

function open(origin: number, leg: Leg, t: number, w: readonly boolean[] | undefined): boolean {
  if (!w) {
    return true;
  }
  const d = leg.to - leg.from;
  return slotsOver(origin, t, t + d).every((k) => w[k] === true);
}

function leaves(
  g: Input,
  legs: readonly Leg[],
  places: readonly (PassPlace | undefined)[],
  gated: Map<number, boolean[]>,
  origin: number
): Leave[][] {
  const starts: Leave[] = [];
  for (let t = g.departure; t <= g.latest; t += SLOT_MS) {
    starts.push({ leave: t, arrive: g.departure, from: -1, departure: t });
  }
  const out: Leave[][] = [starts];
  for (let j = 1; j < legs.length; j++) {
    const here = arrivals(out[j - 1] as Leave[], legs[j - 1] as Leg, gated.get(j - 1), origin);
    const place = places[j];
    if (place && here.length > 0) {
      const ahead = offsets(legs, places, gated, j);
      waitsAfter(here, g.latest + (legs[j] as Leg).from, origin, ahead, place.detourMs);
    }
    out.push(here);
    if (here.length === 0) {
      break;
    }
  }
  return out;
}

function arrivals(
  before: readonly Leave[],
  leg: Leg,
  w: readonly boolean[] | undefined,
  origin: number
): Leave[] {
  const sailed = leg.to - leg.from;
  const byArrival = new Map<number, Leave>();
  before.forEach((l, i) => {
    if (!open(origin, leg, l.leave, w)) {
      return;
    }
    const arrive = l.leave + sailed;
    const seen = byArrival.get(arrive);
    if (!seen || l.departure > seen.departure) {
      byArrival.set(arrive, { leave: arrive, arrive, from: i, departure: l.departure });
    }
  });
  return [...byArrival.values()].sort((a, b) => a.arrive - b.arrive);
}

function offsets(
  legs: readonly Leg[],
  places: readonly (PassPlace | undefined)[],
  gated: ReadonlyMap<number, boolean[]>,
  j: number
): number[] {
  const out = new Set<number>([0]);
  const from = (legs[j] as Leg).from;
  for (let k = j; k < legs.length && (k === j || places[k] === undefined); k++) {
    if (gated.has(k)) {
      out.add((legs[k] as Leg).from - from);
    }
  }
  return [...out];
}

function earliest(
  table: readonly Leave[][],
  legs: readonly Leg[],
  gated: ReadonlyMap<number, boolean[]>,
  origin: number
): { i: number; arrive: number; departure: number } | undefined {
  const lastLeg = legs.length - 1;
  const end = legs[lastLeg] as Leg;
  if (table.length !== legs.length) {
    return undefined;
  }
  let best: { i: number; arrive: number; departure: number } | undefined;
  (table[lastLeg] as Leave[]).forEach((l, i) => {
    if (!open(origin, end, l.leave, gated.get(lastLeg))) {
      return;
    }
    const arrive = l.leave + (end.to - end.from);
    if (!best || arrive < best.arrive || (arrive === best.arrive && l.departure > best.departure)) {
      best = { i, arrive, departure: l.departure };
    }
  });
  return best;
}

/** A wait at the start of leg `j`, ms from arriving to leaving, detour included. */
export interface WaitAt0 {
  j: number;
  at: LonLat;
  arrive: number;
  leave: number;
}

/** The earliest arrival's departure and arrival, and the waits on the way; none when no time passes. */
export function schedule0(
  g: Input,
  legs: readonly Leg[],
  places: readonly (PassPlace | undefined)[],
  gated: Map<number, boolean[]>,
  origin: number
): { departure: number; arrive: number; waits: WaitAt0[]; entries: number } | undefined {
  const table = leaves(g, legs, places, gated, origin);
  const entries = table.reduce((n, l) => n + l.length, 0);
  const best = earliest(table, legs, gated, origin);
  if (!best) {
    return undefined;
  }
  const waits: WaitAt0[] = [];
  let k = best.i;
  for (let j = legs.length - 1; j > 0; j--) {
    const l = (table[j] as Leave[])[k] as Leave;
    const place = places[j];
    if (l.leave > l.arrive && place) {
      waits.unshift({ j, at: place.at, arrive: l.arrive, leave: l.leave });
    }
    k = l.from;
  }
  const departure = ((table[0] as Leave[])[k] as Leave).leave;
  return { departure, arrive: best.arrive, waits, entries };
}
