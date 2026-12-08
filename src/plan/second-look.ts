import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { SessionResult } from "../oracle/contract";
import { isBerth } from "./proof";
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

/** Whether a part is planned at the harbour corridor: a narrows or a harbour part. */
const atHarbourCorridor = (p: Part | undefined): boolean =>
  p?.kind === "narrows" || p?.kind === "harbour";

/** The length of a part's berth leg, metres; 0 when it has none. */
const berthLength = (p: Part): number =>
  p.coordinates
    .slice(1)
    .reduce((s, b, i) => s + (isBerth(p, i) ? haversine(p.coordinates[i] as LonLat, b) : 0), 0);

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
  found: Part[],
  again: readonly Part[],
  at: LonLat,
  end: "start" | "end",
  narrow: number,
  entry = 0
): Part[] {
  const [head, tail] = cutAt(found, at);
  const old = end === "end" ? tail : head;
  if (fallen(again) && !fallen(old)) {
    return found;
  }
  // The whole routes compared: a cut inside a passage leaves its entry with the part that stays.
  const candidate = end === "end" ? [...head, ...again] : [...again, ...tail];
  if (priceOf(candidate, narrow, entry) >= priceOf(found, narrow, entry) - 1) {
    return found;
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
  // The other end of the route is no stretch of it: looking from there plans the trip again.
  if (i <= 1 || i === pts.length - 1) {
    return undefined;
  }
  const at = pts[i] as LonLat;
  return lengthOf(pts.slice(0, i + 1)) > DETOUR * haversine(at, tip) ? at : undefined;
}

/** Whether the look's parts start (`end` "end") or end ("start") in a harbour part at the cut. */
const harbourAtCut = (again: readonly Part[], end: "start" | "end"): boolean =>
  (end === "end" ? again[0] : again[again.length - 1])?.kind === "harbour";

type Ease = (
  parts: Part[],
  at: LonLat,
  maxWork: number
) => Promise<SessionResult<{ parts: Part[]; work: number }>>;

/**
 * `parts` with a look's `again` spliced in at `at` when it costs less (`spliced`), drawn tight
 * across `at` by `ease` on at most `maxWork`; `taken` whether it was spliced in.
 */
async function splicedIn(
  parts: Part[],
  again: Part[],
  at: LonLat,
  how: { end: "start" | "end"; narrow: number; entry?: number; ease?: Ease; maxWork: number }
): Promise<SessionResult<{ parts: Part[]; work: number; taken: boolean }>> {
  const candidate = spliced(parts, again, at, how.end, how.narrow, how.entry);
  if (candidate === parts || !how.ease) {
    return { ok: true, value: { parts: candidate, work: 0, taken: candidate !== parts } };
  }
  const drawn = await how.ease(candidate, at, how.maxWork);
  return drawn.ok ? { ok: true, value: { ...drawn.value, taken: true } } : drawn;
}

/**
 * `found` after a second look at each end: `plan` plans a stretch of the route as a trip of its
 * own on the work left; the cheaper of the two ways stands, drawn tight across the joint by
 * `ease`. Every look's work counts, the ones whose way is not taken included. A look is optional
 * (`Budget` in `stages.ts`, decided 2026-12-07): one refused, out of work or not, is dropped and
 * the route stands; it refused the plan with the work limit before. A look whose way starts its
 * cut end in a harbour part is dropped too: its berth leg would lie mid-route.
 */
export async function secondLook(
  found: Staged,
  plan: (a: LonLat, b: LonLat, maxWork: number) => Promise<Staged>,
  c: { maxWork: number; narrow: number; entry?: number; ease?: Ease }
): Promise<Staged> {
  if (!found.ok) {
    return found;
  }
  let { parts, work, squares } = found;
  // Whether a stretch taken from a look along the lines, or the route, may keep to them.
  let alongLines = found.alongLines === true;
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
    if (!again.ok || harbourAtCut(again.parts, end)) {
      continue;
    }
    const maxWork = Math.max(0, c.maxWork - work);
    const s = await splicedIn(parts, again.parts, at, { ...c, end, maxWork });
    if (!s.ok) {
      return s;
    }
    work += s.value.work;
    parts = s.value.parts;
    alongLines ||= s.value.taken && again.alongLines === true;
  }
  return { ...found, parts, work, squares, ...(alongLines && { alongLines: true as const }) };
}
