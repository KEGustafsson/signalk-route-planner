import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import { WORK_LIMIT } from "./search";
import type { Part, Staged } from "./stages";

/**
 * A second look at a route's ends (plan §4.1). Each search lays its grid of squares by its own
 * trip, and a harbour stage hands over to the free water nearest the end on that grid. From
 * Parainen to Stenskär the destination's handover fell south-west of the sound by Korsskär,
 * which the main search's grid had closed, and the route went round by Spåharu sund, 1.9 km
 * longer than a plan of the last 3.3 km alone takes; moving the start 5 m opened the sound.
 * So where the route's last LOOK metres, as the crow flies, run more than DETOUR times that far,
 * that stretch is planned again as a trip of its own, with its own grid and handovers, and kept
 * when its price is lower; likewise the first LOOK metres. The proof checks the route as
 * always (invariant 1).
 */

/** How far from an end, straight, the stretch looked at again starts, metres. */
export const LOOK = 3000;
/** A stretch this many times longer than the straight line is looked at again. */
export const DETOUR = 1.25;

const lengthOf = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((s, b, i) => s + haversine(c[i] as LonLat, b), 0);

/**
 * A route's price as the search prices it: its length, narrow water at `narrow` more per
 * metre, and `entry` metres for each passage entered: a narrows part after a part that is not
 * one. Two narrows parts meeting, as a route cut inside a passage and spliced leaves them, are
 * one passage.
 */
export function priceOf(parts: readonly Part[], narrow: number, entry = 0): number {
  return parts.reduce(
    (s, p, k) =>
      s +
      lengthOf(p.coordinates) * (p.kind === "narrows" ? 1 + narrow : 1) +
      (p.kind === "narrows" && parts[k - 1]?.kind !== "narrows" ? entry : 0),
    0
  );
}

/** `parts` up to their point `at`, a vertex of theirs, and from it on. */
export function cutAt(parts: readonly Part[], at: LonLat): [Part[], Part[]] {
  for (let k = 0; k < parts.length; k++) {
    const c = (parts[k] as Part).coordinates;
    const i = c.findIndex((p) => p[0] === at[0] && p[1] === at[1]);
    if (i >= 0) {
      const head = [
        ...parts.slice(0, k),
        { ...(parts[k] as Part), coordinates: c.slice(0, i + 1) }
      ];
      const tail = [{ ...(parts[k] as Part), coordinates: c.slice(i) }, ...parts.slice(k + 1)];
      const long = (p: Part): boolean => p.coordinates.length > 1;
      return [head.filter(long), tail.filter(long)];
    }
  }
  return [[...parts], []];
}

/** Whether any part is a lowest risk-weighted one: water no route passes. */
const fallen = (parts: readonly Part[]): boolean => parts.some((p) => p.fallback !== undefined);

/**
 * `found` parts with their stretch from `at` to the end (`end` "end") or from their start to `at`
 * ("start") replaced by `again`, a plan of that stretch alone, when that is cheaper and crosses no water
 * that does not pass where the stretch it replaces crossed none.
 */
function spliced(
  found: readonly Part[],
  again: readonly Part[],
  at: LonLat,
  end: "start" | "end",
  narrow: number,
  entry = 0
): Part[] {
  const [head, tail] = cutAt(found, at);
  const old = end === "end" ? tail : head;
  if (fallen(again) && !fallen(old)) {
    return [...found];
  }
  // The whole routes compared: a cut inside a passage leaves its entry with the part that stays.
  const candidate = end === "end" ? [...head, ...again] : [...again, ...tail];
  if (priceOf(candidate, narrow, entry) >= priceOf(found, narrow, entry) - 1) {
    return [...found];
  }
  return candidate;
}

/**
 * The vertex of `path` the stretch at `end` is looked at again from: the last one, counted from
 * that end, at least LOOK metres from it straight. Undefined when there is none, or the stretch
 * runs no more than DETOUR times the straight line.
 */
export function lookFrom(path: readonly LonLat[], end: "start" | "end"): LonLat | undefined {
  const pts = end === "end" ? [...path].reverse() : [...path];
  const tip = pts[0] as LonLat;
  const i = pts.findIndex((p) => haversine(p, tip) >= LOOK);
  if (i <= 1) {
    return undefined;
  }
  const at = pts[i] as LonLat;
  return lengthOf(pts.slice(0, i + 1)) > DETOUR * haversine(at, tip) ? at : undefined;
}

/**
 * `found` after a second look at each end: `plan` plans a stretch of the route as a trip of its
 * own on the work left; the cheaper of the two ways stands. Every look's work counts, the ones
 * whose way is not taken included, and a look that runs out of work refuses the plan with the
 * work limit, as a plan that reaches its limit is (invariant 5).
 */
export async function secondLook(
  found: Staged,
  plan: (a: LonLat, b: LonLat, maxWork: number) => Promise<Staged>,
  c: { maxWork: number; narrow: number; entry?: number }
): Promise<Staged> {
  if (!found.ok) {
    return found;
  }
  let { parts, work, squares } = found;
  for (const end of ["end", "start"] as const) {
    const path = parts.flatMap((p) => p.coordinates);
    const at = lookFrom(path, end);
    const left = c.maxWork - work;
    if (!at || left <= 0) {
      continue;
    }
    const first = path[0] as LonLat;
    const last = path[path.length - 1] as LonLat;
    const again = await plan(end === "end" ? at : first, end === "end" ? last : at, left);
    if (!("work" in again)) {
      // The provider failed: answered as it answered, never with half a look.
      return again;
    }
    work += again.work;
    squares += again.ok ? again.squares : again.refusal.squares;
    // A look found its way and the work past the limit with it, as the checks after a search
    // may take it, or ran out: the plan reached its limit either way.
    if (work >= c.maxWork || (!again.ok && again.refusal.reason === WORK_LIMIT)) {
      const unverified = again.ok ? 0 : again.refusal.unverified;
      const refusal = { ok: false as const, reason: WORK_LIMIT, direct: found.direct, squares };
      return { ok: false, refusal: { ...refusal, unverified, work }, direct: found.direct, work };
    }
    if (again.ok) {
      parts = spliced(parts, again.parts, at, end, c.narrow, c.entry);
    }
  }
  return { ...found, parts, work, squares };
}
