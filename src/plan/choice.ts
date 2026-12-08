import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import { isBerth } from "./proof";
import type { Part } from "./stages";

/**
 * How a plan chooses between two ways it has in hand (plan §4.1, decision 2026-12-08): one
 * price for a route's parts and one rule for which of two stands. Every choice between
 * candidates is made here: the search's way against the lines' way (`narrows.ts`), the harbour
 * stages' way against the lines' way (`stages.ts`), and a second look's stretch against the
 * route's (`second-look.ts`).
 */

const lengthOf = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((s, b, i) => s + haversine(c[i] as LonLat, b), 0);

/** Whether a part is planned at the harbour corridor: a narrows or a harbour part. */
const atHarbourCorridor = (p: Part | undefined): boolean =>
  p?.kind === "narrows" || p?.kind === "harbour";

/** The length of a part's berth leg, metres; 0 when it has none. */
const berthLength = (p: Part): number =>
  p.coordinates
    .slice(1)
    .reduce((s, b, i) => s + (isBerth(p, i) ? haversine(p.coordinates[i] as LonLat, b) : 0), 0);

/** The price's terms: narrow water's extra per metre, and the price of entering it, metres. */
export interface Terms {
  narrow: number;
  entry: number;
}

/**
 * A route's price as the search prices it: its length, water at the harbour corridor at `narrow`
 * more per metre, and `entry` metres for each stretch at the harbour corridor entered: a narrows
 * or harbour part after a part that is neither. A harbour part is priced as a narrows part is
 * (2026-12-07): whether an end is stuck depends on the grid, and the same last stretch was 300 m
 * cheaper when the look's grid sent it to a harbour stage. A berth leg is priced at its length
 * alone. Two such parts meeting, as a route cut inside a passage and spliced leaves them, are one
 * passage.
 */
export function priceOf(parts: readonly Part[], narrow: number, entry = 0): number {
  return parts.reduce((s, p, k) => {
    if (!atHarbourCorridor(p)) {
      return s + lengthOf(p.coordinates);
    }
    const berth = berthLength(p);
    const entered = atHarbourCorridor(parts[k - 1]) ? 0 : entry;
    return s + (lengthOf(p.coordinates) - berth) * (1 + narrow) + berth + entered;
  }, 0);
}

/** Whether any part is a lowest risk-weighted one: water no route passes. */
export const fallen = (parts: readonly Part[]): boolean =>
  parts.some((p) => p.fallback !== undefined);

/**
 * A way in hand: its parts; the share by which its price may exceed another's and still stand
 * (`slack`, at least 1; a way kept to lines earns `FAIRWAY_GAIN`'s, `narrows.ts`); and whether
 * it crosses water no route passes (`fallback`; absent, whether a part is a fallback's).
 */
export interface Way {
  parts: readonly Part[];
  slack?: number;
  fallback?: boolean;
}

/** Terms that price a way by its length alone. */
export const BY_LENGTH: Terms = { narrow: 0, entry: 0 };

/** How much cheaper a way must be to take another's place, metres. */
export const CHOICE_MARGIN = 1;

/**
 * The terms a plan's ways are priced on: its narrow water's for the shortest route with narrows,
 * else length alone (a route kept to lines or priced by risk carries a price its parts do not).
 */
export const termsOf = (o: {
  narrows: boolean;
  narrowWeight: number;
  narrowEntry: number;
  preferLines: boolean;
  riskWeight: number;
}): Terms =>
  o.narrows && !o.preferLines && o.riskWeight === 0
    ? { narrow: Math.max(o.narrowWeight, 0), entry: Math.max(o.narrowEntry, 0) }
    : BY_LENGTH;

/** A way's price set against another's: its own over its slack. */
const weighed = (w: Way, t: Terms): number => priceOf(w.parts, t.narrow, t.entry) / (w.slack ?? 1);

/**
 * Whether `challenger` takes the place of `held`: a way that passes before any fallback; between
 * two of a kind, the challenger only when its price, over its slack, is lower than the held
 * way's by more than `margin` metres. A tie keeps the way in hand.
 */
export function replaces(challenger: Way, held: Way, t: Terms, margin: number): boolean {
  const c = challenger.fallback ?? fallen(challenger.parts);
  const h = held.fallback ?? fallen(held.parts);
  if (c !== h) {
    return h;
  }
  return weighed(challenger, t) < weighed(held, t) - margin;
}
