import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { PlanningApiV1, Reply, Status } from "../oracle/contract";
import { passedOn } from "../oracle/replies";
import type { Part } from "./stages";
import { partWarnings, routeWarnings } from "./warnings";

/**
 * The proof (plan §4.1 step 5): signalk-underkeel's route check of each part of the route,
 * at the part's own corridor and from the time the boat reaches it. Leg statuses are the
 * route check's (invariant 1); the planner only numbers the legs through and names their part.
 */

export interface ProofInput {
  departure: number;
  speed: number;
  /** The request's corridor; absent, the route check's own. */
  xteLimit?: number;
  probability?: number;
  draft?: number;
  airHeight?: number;
}

/** Stands in for the flags of a leg that is not `ok` but came without any: closed water. */
export const FLAGS_MISSING = "FLAGS_MISSING";

/** What the route check says of a leg at a corridor the leg is not proved at. */
export interface Beside {
  status: Status;
  risk: number;
  flags: string[];
  worst?: unknown;
  explanation?: unknown;
}

export interface CheckedLeg {
  index: number;
  status: Status;
  length: number;
  risk: number;
  flags: string[];
  /** The part the leg belongs to, and the corridor it was checked at. */
  part: "harbour" | "route" | "narrows";
  xteLimit?: number;
  /** True for a berth leg: alongside a quay or pier, inside even the harbour corridor. */
  berth?: true;
  /** Of a `narrows` leg: what keeps it out of the request's corridor (`besideOf`). */
  beside?: Beside;
  /** Keys of the navigational warnings the route check lists on the leg, when it lists them. */
  navWarnings?: string[];
}

export interface Proof {
  legs: CheckedLeg[];
  parts: {
    part: "harbour" | "route" | "narrows";
    end?: "start" | "end";
    xteLimit?: number;
    legs: [number, number];
  }[];
  /**
   * The route check's own reply for the first part, without its legs (e.g. `checkedAt`), and
   * `navWarnings`, the warnings of every part (`warnings.ts`).
   */
  first: Record<string, unknown>;
  /** When the boat reaches the end, epoch ms: the departure, the waits and the sailing time. */
  arrival: number;
}

/** The same point: within 1e-9° (0.1 mm), well under any chart's precision. */
export const same = (a: LonLat | undefined, b: LonLat | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  Math.abs(a[0] - b[0]) < 1e-9 &&
  Math.abs(a[1] - b[1]) < 1e-9;

const pathLength = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((s, p, i) => s + haversine(c[i] as LonLat, p), 0);

/** Whether leg i of `part` is its berth leg: from the end point to the berth point, or back. */
/** True when leg `i` of `part` is its berth leg, from or to the end point. */
export function isBerth(part: Part, i: number): boolean {
  const c = part.coordinates;
  return part.end === "start"
    ? i === 0 && same(c[1], part.berth)
    : i === c.length - 2 && same(c[i], part.berth);
}

function checkBody(input: ProofInput, part: Part, departure: number): unknown {
  return {
    route: { type: "LineString", coordinates: part.coordinates },
    departure: new Date(departure).toISOString(),
    speed: input.speed,
    ...(part.xteLimit !== undefined && { xteLimit: part.xteLimit }),
    ...(input.probability !== undefined && { probability: input.probability }),
    ...((input.draft !== undefined || input.airHeight !== undefined) && {
      vessel: {
        ...(input.draft !== undefined && { draft: input.draft }),
        ...(input.airHeight !== undefined && { airHeight: input.airHeight })
      }
    })
  };
}

/**
 * What lies beside each leg of a narrow passage, for the skipper to read. The check that proves
 * the passage looks at the harbour corridor alone, and what keeps it out of the request's lies
 * past that, so the same legs are checked there too. It changes no status, and a check that is
 * refused or fails leaves the legs without (an abort is `unlessStopped`'s to answer).
 */
async function besideOf(
  api: PlanningApiV1,
  input: ProofInput,
  part: Part,
  departure: number,
  signal: AbortSignal
): Promise<Beside[]> {
  if (part.kind !== "narrows") {
    return [];
  }
  const wide = { ...part, xteLimit: input.xteLimit };
  const r = await api.routeCheck(checkBody(input, wide, departure), signal).catch(() => undefined);
  const legs = r?.status === 200 ? (r.body as { legs: Beside[] }).legs : [];
  return legs.map(({ status, risk, flags = [], worst, explanation }) => ({
    status,
    risk,
    flags,
    worst,
    explanation
  }));
}

/** Each part's route check in order, or the first reply that is not 200. */
export async function prove(
  api: PlanningApiV1,
  input: ProofInput,
  parts: readonly Part[],
  signal: AbortSignal
): Promise<Proof | Reply> {
  const legs: CheckedLeg[] = [];
  const spans: Proof["parts"] = [];
  let first: Record<string, unknown> | undefined;
  const warned: unknown[] = [];
  let at = input.departure;
  for (const part of parts) {
    at += part.wait ?? 0;
    const r = await api.routeCheck(checkBody(input, part, at), signal);
    if (r.status !== 200) {
      return passedOn(r);
    }
    const { legs: own, ...rest } = r.body as {
      legs: Omit<CheckedLeg, "part">[];
      navWarnings?: unknown;
    };
    first ??= rest;
    warned.push(partWarnings(rest.navWarnings));
    const from = legs.length;
    const beside = await besideOf(api, input, part, at, signal);
    own.forEach((l, i) => {
      legs.push({
        ...l,
        // Every flag rule reads the flags. An `ok` leg sent without them has none; any other
        // leg without them has restrictions the reply does not name, so it is never crossable.
        flags: l.flags ?? (l.status === "ok" ? [] : [FLAGS_MISSING]),
        index: legs.length,
        part: part.kind,
        ...(part.xteLimit !== undefined && { xteLimit: part.xteLimit }),
        ...(isBerth(part, i) && { berth: true as const }),
        ...(beside[i] && { beside: beside[i] })
      });
    });
    spans.push({
      part: part.kind,
      ...(part.end && { end: part.end }),
      ...(part.xteLimit !== undefined && { xteLimit: part.xteLimit }),
      legs: [from, legs.length - 1]
    });
    at += (pathLength(part.coordinates) / input.speed) * 1000;
  }
  return {
    legs,
    parts: spans,
    first: { ...first, navWarnings: routeWarnings(warned) },
    arrival: at
  };
}

/** The parts' coordinates as one line, each handover point once. */
export function joined(parts: readonly Part[]): LonLat[] {
  const out: LonLat[] = [];
  for (const p of parts) {
    for (const c of p.coordinates) {
      if (!same(out[out.length - 1], c)) {
        out.push(c);
      }
    }
  }
  return out;
}

/** The berth legs of a proved route, as the reply lists them: at which end, and how long. */
export function berthsOf(
  legs: readonly CheckedLeg[]
): { end: "start" | "end"; leg: number; length: number }[] {
  return legs
    .filter((l) => l.berth)
    .map((l) => ({ end: l.index === 0 ? "start" : "end", leg: l.index, length: l.length }));
}
