import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { PlanningApiV1, Reply, Session, SessionParams } from "../oracle/contract";
import { pull } from "../search/pull";
import { crossable } from "../search/fallback";
import type { PassRule } from "../search/passes";
import type { MarkedWay } from "./marked-lines";
import { markedFairway } from "./marked-lines";
import type { LineMemo } from "./line-base";
import type { WorkTally } from "./aborted";
import { settled } from "./narrows";
import type { PlanOptions } from "./options";
import type { ProofInput } from "./proof";
import { joined, prove } from "./proof";
import { credited, keptToLines } from "./attribution";
import type { Attribution } from "./attribution";
import { overBudget, routeRisk, strictFails } from "./risk";
import type { Part } from "./stages";

/**
 * The shorter route (plan §4.4, decision 2026-12-01): beside a route that passes, the way along
 * the charted lines that crosses a short stretch the check fails, when it is much shorter. A
 * harbour passage charted only as a 0–3 m depth area, between two parts of a swept fairway,
 * fails for any draft, and the route that passes goes round; the skipper sees both and decides.
 * It is never the plan's route and never ranked `ok`: its legs are the route check's, and those
 * that fail are marked `fail` with the check's flags (invariants 1, 2). It never crosses what
 * the fallback may not: land, water with no chart or a hard rule (invariant 4).
 */

/** Each failing metre on the way costs this many more along the lines. */
export const SHORTER_WEIGHT = 20;
/** The most of the way, metres, that may fail. */
export const SHORTER_MAX_FAIL = 300;
/** The least it must save, metres, and as a share of the passing route's length. */
export const SHORTER_GAIN = 1000;
export const SHORTER_GAIN_SHARE = 0.1;
/**
 * How much shorter than the straight line between the ends the proved length of a way may come
 * out: a share of the line, as a provider measuring on the ellipsoid gives less than the sphere
 * (under 0.5 %), and metres, as signalk-underkeel rounds each leg to the metre (0.5 m a leg).
 */
const STRAIGHT_SLACK_SHARE = 0.01;
const STRAIGHT_SLACK = 300;

/**
 * Whether a way between `from` and `to` can save enough beside a route `length` metres long: its
 * proved length must be at most the route's less the gain, and no way is shorter than the
 * straight line less the slack. Parainen–Nauvo's 23.9 km route lies within 1.2 km of its 22.7 km
 * line, so no way qualifies; the search for one took 2.7 s of a 7.6 s plan (planner-perf review,
 * 2026-12-07).
 */
export function mayBeShorter(from: LonLat, to: LonLat, length: number): boolean {
  const needed = length - Math.max(SHORTER_GAIN, SHORTER_GAIN_SHARE * length);
  const straight = haversine(from, to);
  return needed >= straight * (1 - STRAIGHT_SLACK_SHARE) - STRAIGHT_SLACK;
}

/** How far from the lines an end may lie, metres, as the fairway stage joins them. */
const LINE_REACH = 2000;

export interface Shorter {
  route: { type: "LineString"; coordinates: LonLat[] };
  length: number;
  /** How much shorter than the route that passes, metres. */
  saves: number;
  /** The length of its legs the check does not pass, metres. */
  failing: number;
  risk: number;
  status: "fail" | "unverified" | "marginal" | "ok";
  check: { legs: unknown[]; parts: unknown[] };
  /** The data the shorter route leans on (`attribution.ts`): its own, not the passing route's. */
  attributions: Attribution[];
}

/**
 * The marked way with each stretch between its failing legs pulled straight as the fairway stage
 * pulls its way (`search/pull.ts`, each new leg checked strictly): lines drawn from fairway areas
 * run in points a few metres apart. The failing legs stay as found; a stretch the work does not
 * let pull stays as it is.
 */
async function straightened(
  s: Session,
  m: MarkedWay,
  rule: PassRule,
  exhausted: () => boolean
): Promise<LonLat[]> {
  const check = settled(s, rule);
  const cuts = [...m.fails.flatMap((i) => [i, i + 1]), m.way.length - 1];
  const out: LonLat[] = [m.way[0] as LonLat];
  let from = 0;
  for (const to of cuts) {
    if (to > from) {
      const run = m.way.slice(from, to + 1);
      const failingLeg = m.fails.includes(from) && to === from + 1;
      const pulled =
        failingLeg || exhausted()
          ? run
          : await pull(run, check, { exhausted, pause: () => s.pause() }, rule);
      out.push(...(pulled === "work" ? run : pulled).slice(1));
    }
    from = to;
  }
  return out;
}

/**
 * The shorter route between the request's ends beside a passing route `length` metres long, or
 * none: no lines join them, the way along them is not short enough, fails over more than
 * SHORTER_MAX_FAIL, or crosses water the fallback may not; with the planning API work its search
 * did, on `opts.maxWork` at most.
 */
export async function shorterRoute(
  api: PlanningApiV1,
  c: {
    from: LonLat;
    to: LonLat;
    length: number;
    params: SessionParams;
    proof: ProofInput;
    rule: PassRule;
    opts: PlanOptions;
    riskBudget?: number;
    /** The plan's line bases (`LineMemo`). */
    lines?: LineMemo;
    /** The request's work (`WorkTally`): the search adds its own before its proof. */
    tally?: WorkTally;
  },
  signal: AbortSignal
): Promise<{ shorter?: Shorter; work: number }> {
  const params = { ...c.params, xteLimit: c.opts.harbourXte };
  // The session's work, taken when its job ends however it ends.
  let work = 0;
  const found = await api.session(params, signal, async (s) => {
    try {
      return await markedWay(s, c);
    } finally {
      work = s.work();
    }
  });
  c.tally?.add(work);
  if (!found.ok || !found.value || found.value.failing === 0) {
    return { work };
  }
  const shorter = await provedShorter(api, c, found.value, signal);
  return { ...(shorter && { shorter }), work };
}

/** The marked way between the ends, straightened; none when it is not found within the work. */
async function markedWay(
  s: Session,
  c: Parameters<typeof shorterRoute>[1]
): Promise<MarkedWay | undefined> {
  const { opts, rule } = c;
  const exhausted = (): boolean => s.work() >= opts.maxWork;
  const m = markedFairway(s, [c.from, c.to], {
    rule,
    ...(opts.preferDraft !== undefined && { draft: opts.preferDraft }),
    reach: Math.max(opts.accessMetres, LINE_REACH),
    // A gap between two lines' ends is crossed only as far as the way may fail.
    bridge: SHORTER_MAX_FAIL,
    weight: SHORTER_WEIGHT,
    exhausted,
    ...(c.lines && { lines: c.lines })
  });
  if (!m || exhausted()) {
    return undefined;
  }
  const way = await straightened(s, m, rule, exhausted);
  // A search cut short by the work limit offers nothing (invariant 5): the offer is optional.
  return exhausted() ? undefined : { ...m, way };
}

/** The marked way proved by the route check: the shorter route, or none when it does not qualify. */
async function provedShorter(
  api: PlanningApiV1,
  c: Parameters<typeof shorterRoute>[1],
  m: MarkedWay,
  signal: AbortSignal
): Promise<Shorter | undefined> {
  const { opts, rule } = c;
  const parts: Part[] = [{ kind: "narrows", coordinates: m.way, xteLimit: opts.harbourXte }];
  const proof = await prove(api, c.proof, parts, signal);
  if (!("legs" in proof)) {
    return undefined;
  }
  const legs = proof.legs;
  const length = legs.reduce((s, l) => s + l.length, 0);
  // Failing as the strict search and the plan's refusal count it (`strictFails`).
  const failing = legs.filter((l) => strictFails(l, rule)).reduce((s, l) => s + l.length, 0);
  const saves = c.length - length;
  const enough = saves >= Math.max(SHORTER_GAIN, SHORTER_GAIN_SHARE * c.length);
  if (!enough || failing === 0 || failing > SHORTER_MAX_FAIL || !legs.every(crossable)) {
    return undefined;
  }
  // Over the request's risk budget it is refused as any route is (`overBudget`).
  if (overBudget(legs, c.riskBudget) !== undefined) {
    return undefined;
  }
  const order = ["ok", "marginal", "unverified", "fail"] as const;
  const status = order[Math.max(...legs.map((l) => order.indexOf(l.status)))] ?? "fail";
  const route = { type: "LineString" as const, coordinates: joined(parts) };
  // It runs along the charted lines, so the lines it keeps to are credited as such.
  const lined = keptToLines(opts);
  const { attributions } = await credited(api, c.proof, signal, { route, check: { legs } }, lined);
  return {
    route,
    length,
    saves,
    failing,
    risk: routeRisk(legs),
    status,
    check: { legs, parts: proof.parts },
    attributions
  };
}

/**
 * A passing plan's reply with the shorter route beside it, when there is one. `first` is the
 * passing plan: its reply, pass rule, options and session parameters.
 */
export async function withShorter(
  api: PlanningApiV1,
  input: { from: LonLat; to: LonLat; riskBudget?: number } & ProofInput,
  signal: AbortSignal,
  first: { reply: Reply; rule: PassRule; opts: PlanOptions; params?: SessionParams; work: number },
  lines?: LineMemo,
  tally?: WorkTally
): Promise<Reply> {
  const body = first.reply.body as { length: number; fallback?: string; work?: number };
  // Only beside a route that passes as planned: a fallback's or a refusal has none. It runs on
  // the work the plan left (`Budget`), and its work counts in the reply's.
  const left = first.opts.maxWork - first.work;
  if (first.reply.status !== 200 || body.fallback !== undefined || !first.params || left <= 0) {
    return first.reply;
  }
  // A way that cannot save enough is not looked for: it would be dropped after its proof.
  if (!mayBeShorter(input.from, input.to, body.length)) {
    return { ...first.reply, body: { ...body, work: body.work ?? first.work } };
  }
  const { shorter, work } = await shorterRoute(
    api,
    {
      from: input.from,
      to: input.to,
      length: body.length,
      params: first.params,
      proof: input,
      rule: first.rule,
      opts: { ...first.opts, maxWork: left },
      ...(input.riskBudget !== undefined && { riskBudget: input.riskBudget }),
      ...(lines && { lines }),
      ...(tally && { tally })
    },
    signal
  );
  const counted = { ...body, work: (body.work ?? first.work) + work };
  return { ...first.reply, body: shorter ? { ...counted, shorter } : counted };
}
