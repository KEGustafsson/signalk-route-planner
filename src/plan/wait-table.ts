import type { LonLat } from "../foundation/geo";
import type { Leg } from "./gate";
import { SLOT_MS } from "./gate";
import type { Leave } from "./leave-times";
import { waitsAfter } from "./leave-times";
import type { PassPlace, PlaceKind } from "./wait-places";

/**
 * The wait schedule's table (`waits.ts`): per leg, the times the boat may leave its start, and
 * from them the earliest arrival with the departure that waits least at sea.
 */

export interface Wait {
  at: LonLat;
  place: PlaceKind;
  arrive: number;
  leave: number;
}

/** A wait at a point of the refined route: how long, and the place off the route it is at. */
export interface WaitAt {
  wait: number;
  via?: LonLat;
}

/**
 * The most leave times the table holds over all its legs, about 400 MB of heap. Every place
 * keeps its waits, so the table grows with the square of the route's places: a day's waiting
 * on a straight 120 km route with a place every 500 m holds 2.7 million, on 185 km 6.5
 * million (865 MB). Past this many the schedule stops with a reason rather than fill the heap
 * of a small computer.
 */
export const MAX_LEAVES = 3_000_000;

/** Why a schedule stopped at `MAX_LEAVES`. */
export const TABLE_FULL = "the wait schedule reached its size limit";

/** Whether `leg` is open from `t`: not gated, or every slot it is sailed in passes it. */
export function open(
  origin: number,
  leg: Leg,
  t: number,
  w: readonly boolean[] | undefined
): boolean {
  if (!w) {
    return true;
  }
  const to = t + (leg.to - leg.from);
  for (let k = Math.floor((t - origin) / SLOT_MS); origin + k * SLOT_MS < to; k++) {
    if (w[k] !== true) {
      return false;
    }
  }
  return true;
}

/**
 * The times the boat may leave each place: forced on from the place before where it may not
 * wait, else also each slot boundary after an arrival, up to the wait it has left. Of the
 * ways to one time, the one that left the start latest is kept: it waits least at sea.
 * Undefined past `how.most` leave times.
 */
async function leaves(
  g: { departure: number; latest: number },
  legs: readonly Leg[],
  places: readonly (PassPlace | undefined)[],
  gated: ReadonlyMap<number, boolean[]>,
  how: { pause: () => Promise<void>; most: number }
): Promise<Leave[][] | undefined> {
  const origin = g.departure;
  const starts: Leave[] = [];
  for (let t = g.departure; t <= g.latest; t += SLOT_MS) {
    starts.push({ leave: t, arrive: g.departure, from: -1, departure: t });
  }
  const out: Leave[][] = [starts];
  let held = starts.length;
  for (let j = 1; j < legs.length; j++) {
    const here = arrivals(out[j - 1] as Leave[], legs[j - 1] as Leg, gated.get(j - 1), origin);
    const place = places[j];
    if (place && here.length > 0) {
      // The boat waits at most `latest − departure` in all, detours counted as waiting, so it
      // is back on the route by then plus its sailing.
      const ahead = offsets(legs, places, gated, j);
      waitsAfter(here, g.latest + (legs[j] as Leg).from, origin, ahead, place.detourMs);
    }
    held += here.length;
    if (held > how.most) {
      return undefined;
    }
    out.push(here);
    if (here.length === 0) {
      break;
    }
    await how.pause();
  }
  return out;
}

/** The arrivals at the end of `leg` from the times it may be left at, earliest first. */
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

/**
 * The sailing times from place `j` to the start of each gated leg before the next place the
 * boat may wait at. A leg is opened as its start passes a slot boundary, so the earliest time
 * to leave `j` that opens them all brings one of them onto a boundary.
 */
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

/** The leave at the last place that arrives earliest, leaving the start latest among those. */
function earliest(
  table: readonly Leave[][],
  legs: readonly Leg[],
  gated: ReadonlyMap<number, boolean[]>,
  origin: number
): { i: number; arrive: number } | undefined {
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

export interface Timetable {
  departure: number;
  /** When the boat reaches the end of the last leg. */
  arrive: number;
  waits: Wait[];
  /** The waits by the refined route's point they are taken at. */
  waitAt: Map<number, WaitAt>;
  /** The leave times the table held. */
  entries: number;
}

/**
 * The earliest arrival over `legs` waiting at `places`, its departure and waits; undefined when
 * no time up to `g.latest` passes every gated leg, `TABLE_FULL` when the table grew past
 * `most` leave times. `pause` is awaited between legs: the table is built over many turns of
 * the event loop, not in one.
 */
export async function timetable(
  g: { departure: number; latest: number },
  legs: readonly Leg[],
  places: readonly (PassPlace | undefined)[],
  gated: ReadonlyMap<number, boolean[]>,
  pause: () => Promise<void>,
  most = MAX_LEAVES
): Promise<Timetable | typeof TABLE_FULL | undefined> {
  const table = await leaves(g, legs, places, gated, { pause, most });
  if (!table) {
    return TABLE_FULL;
  }
  const best = earliest(table, legs, gated, g.departure);
  const entries = table.reduce((n, l) => n + l.length, 0);
  return best && { ...traced(table, legs, places, best.i), arrive: best.arrive, entries };
}

/** Back from the leave `i` at the last place: the departure and the waits on the way. */
function traced(
  table: readonly Leave[][],
  legs: readonly Leg[],
  places: readonly (PassPlace | undefined)[],
  i: number
): { departure: number; waits: Wait[]; waitAt: Map<number, WaitAt> } {
  const waits: Wait[] = [];
  const waitAt = new Map<number, WaitAt>();
  let k = i;
  for (let j = legs.length - 1; j > 0; j--) {
    const l = (table[j] as Leave[])[k] as Leave;
    const place = places[j];
    if (l.leave > l.arrive && place) {
      const half = place.detourMs / 2;
      waits.unshift({
        at: place.at,
        place: place.kind,
        arrive: l.arrive + half,
        leave: l.leave - half
      });
      waitAt.set(j, {
        wait: l.leave - l.arrive - place.detourMs,
        ...(place.detourMs > 0 && { via: place.at })
      });
    }
    k = l.from;
  }
  return { departure: ((table[0] as Leave[])[k] as Leave).leave, waits, waitAt };
}
