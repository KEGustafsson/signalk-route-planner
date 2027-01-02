import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { PlanningApiV1, Reply, SessionParams, Status, Verdict } from "../oracle/contract";
import { isFailure, notPlanned, refused } from "../oracle/replies";
import type { PassRule } from "../search/passes";
import { passes } from "../search/passes";
import type { PlanOptions } from "./options";
import { DEFAULT_PLAN, requestOptions } from "./options";
import type { CheckedLeg, Proof } from "./proof";
import { berthsOf, joined, prove } from "./proof";
import type { Part } from "./stages";
import type { Staged } from "./stages";
import { fallen } from "./choice";
import { lookedCloser } from "./closer";
import type { Holds } from "./now";
import { mayWait, nowStages } from "./now";
import type { Planner } from "./gated";
import { gated, leavingAtOnce, passesAsPlanned } from "./gated";
import { LineMemo } from "./line-base";
import type { HarbourAllowance } from "./handover";
import { harbourAllowance } from "./handover";
import { WORK_LIMIT } from "./search";
import { counting, unlessStopped, WorkTally } from "./aborted";
import { preparedOf } from "./prepare";
import { listing, overBudget, refusal, routeRisk, withWork } from "./risk";
import { missingFeature } from "./capabilities";
import { credited, keptToLines } from "./attribution";
import { withShorter } from "./shorter";
import type { Met } from "./timing";
import { timedApi } from "./timing";

/**
 * One plan (plan §4.1): the search in planning sessions (`stages.ts`), then the proof:
 * signalk-underkeel's route check of each part at its departure (`proof.ts`). The leg
 * statuses in the reply are the route check's (invariant 1).
 */

export interface PlanInput {
  from: LonLat;
  to: LonLat;
  departure: number;
  speed: number;
  xteLimit?: number;
  probability?: number;
  draft?: number;
  /** The boat's height above the waterline, metres: bridges and overhead cables are held to it. */
  airHeight?: number;
  /** Flags the search may plan through (`search/passes.ts`); the route stays `unverified`. */
  accept?: readonly string[];
  /** When no route passes, return the lowest risk-weighted route through charted water (`search/fallback.ts`). */
  fallback?: boolean;
  /**
   * The latest departure the boat may wait for, epoch ms: when the route passes only at some
   * states of the tide, the plan names the earliest departure up to this that passes (`gate.ts`).
   */
  latestDeparture?: number;
  /**
   * When no single departure up to `latestDeparture` passes, the boat may wait on the way, at
   * places along the route with room to swing (`waits.ts`), as long in all as it may wait to leave.
   */
  waitEnRoute?: boolean;
  /**
   * With `waitEnRoute`: where the boat would rather wait, each reached from the route within
   * `waitReach` (`wait-places.ts`); charted anchorages are such places too.
   */
  waitPoints?: LonLat[];
  /** Keep to leading lines, fairway lines and own tracks (`search/prefer.ts`). */
  preferLines?: boolean;
  /**
   * With `preferLines`, where the region has boating routes, keep to those, not to shipping
   * fairways alone (`laid-out.ts`); absent, the plugin's (on).
   */
  boatRoutes?: boolean;
  /**
   * Plan passages narrower than the corridor at the harbour corridor (`narrows.ts`); absent,
   * the plugin's (on).
   */
  narrows?: boolean;
  /** The risk cost's weight (`PlanOptions.riskWeight`); absent, the plugin's. */
  riskWeight?: number;
  /** The route is offered only while its risk, 1 − Π(1 − P) over its legs, is at most this. */
  riskBudget?: number;
  /** Plan the shortest, balanced and safest routes, and offer the first within the budget. */
  alternatives?: boolean;
  /** Beside a passing route, a much shorter one over a short failing stretch (`shorter.ts`). */
  shorter?: boolean;
}

const RANK: Record<Status, number> = { ok: 0, marginal: 1, unverified: 2, fail: 3 };

/** The worst leg status of a checked route. */
export function worstStatus(legs: readonly { status: Status }[]): Status {
  return legs.reduce<Status>((w, l) => (RANK[l.status] > RANK[w] ? l.status : w), "ok");
}

function directOf(v: Verdict): { status: Status; risk: number; flags: string[]; worst?: LonLat } {
  return { status: v.status, risk: v.risk, flags: v.flags, ...(v.worst && { worst: v.worst }) };
}

/** The 200 reply: the route, its legs as the route check gave them, and how it was found. */
function offered(
  base: object,
  parts: readonly Part[],
  proof: Proof,
  found: { squares: number; work: number }
) {
  const legs = proof.legs;
  const berths = berthsOf(legs);
  const fallback = parts.find((p) => p.fallback !== undefined)?.fallback;
  return {
    ...base,
    route: { type: "LineString", coordinates: joined(parts) },
    length: legs.reduce((s, l) => s + l.length, 0),
    arrival: new Date(proof.arrival).toISOString(),
    risk: routeRisk(legs),
    status: worstStatus(legs),
    ...(berths.length > 0 && { underway: worstStatus(legs.filter((l) => !l.berth)), berths }),
    check: { ...proof.first, legs, parts: proof.parts },
    squares: found.squares,
    work: found.work,
    ...(fallback !== undefined && { fallback })
  };
}

/** One plan at `input.departure`, its verdicts holding for departures up to `latest`. */
export interface Planned {
  reply: Reply;
  base: object;
  rule: PassRule;
  found?: Extract<Staged, { ok: true }>;
  /** The planning API work its search did, offered or refused. */
  work: number;
  /** The options the search ran with: the request's own weights and lines on the plan's. */
  opts: PlanOptions;
  params?: SessionParams;
  /** The verdicts its first search met, for the request's later plans to answer from. */
  met?: Met;
}

/** How long a trip's verdicts hold from its latest departure, ms. */
const windowOf = (opts: PlanOptions, t: Pick<PlanInput, "from" | "to" | "speed">): number =>
  Math.ceil(
    Math.max(opts.minWindow, ((opts.windowFactor * haversine(t.from, t.to)) / t.speed) * 1000)
  );

async function planAt(
  api: PlanningApiV1,
  input: PlanInput,
  signal: AbortSignal,
  now: number,
  opts: PlanOptions,
  reuse: readonly Met[] = [],
  lines: LineMemo = new LineMemo(),
  shared?: HarbourAllowance
): Promise<Planned> {
  const window = windowOf(opts, input);
  const rule: PassRule = {
    accept: input.accept ?? [],
    probability: input.probability ?? api.defaults().probability,
    toTime: opts.toTime
  };
  const params = {
    departure: input.departure,
    // Every departure the boat may wait for, and the trip after the last of them.
    until: Math.max(input.departure, input.latestDeparture ?? input.departure) + window,
    speed: input.speed,
    xteLimit: input.xteLimit,
    probability: input.probability,
    draft: input.draft,
    ...(input.airHeight !== undefined && { airHeight: input.airHeight })
  };
  const own = requestOptions(opts, input);
  const { riskWeight } = own;
  // One harbour allowance for the plan, its retries at the boat's own timing and, given `shared`,
  // the request's other plans (the tide gate's) drawing on it too.
  const harbour = shared ?? harbourAllowance(own);
  const st = {
    api,
    params,
    signal,
    opts: own,
    rule,
    fallback: input.fallback === true,
    lines,
    harbour
  };
  const { found, holds, met } = await nowStages(st, input, window, reuse);
  if ("error" in found) {
    return {
      reply: notPlanned(found.status, [found.error]),
      base: {},
      rule,
      work: 0,
      opts: own
    };
  }
  const base = {
    plannedAt: new Date(now).toISOString(),
    // "now": the route passes only at the boat's own timing, leaving at the departure.
    timing: { departure: new Date(input.departure).toISOString(), speed: input.speed, holds },
    riskWeight,
    direct: directOf(found.direct),
    ...(input.accept?.length && { accepted: input.accept })
  };
  if (!found.ok) {
    const r = found.refusal;
    const body = {
      ...base,
      reason: r.reason,
      // Cut short by the harbour allowance: the end's reason, stated by `plan` alone (`stated`).
      ...(r.reason === WORK_LIMIT && r.endReason !== undefined && { endReason: r.endReason }),
      ...(r.unverified > 0 && { unverifiedSquares: r.unverified }),
      work: found.work
    };
    return { reply: refused(body), base, rule, work: found.work, opts: own, met };
  }
  const reply = await proved(api, input, signal, { base, rule, found, opts: own });
  return { reply, base, rule, found, work: found.work, opts: own, params, met };
}

/** The route check of `found` at `input.departure`, and the reply it makes. */
async function proved(
  api: PlanningApiV1,
  input: PlanInput,
  signal: AbortSignal,
  p: { base: object; rule: PassRule; found: Extract<Staged, { ok: true }>; opts: PlanOptions }
): Promise<Reply> {
  const { base, rule, found } = p;
  const proof = await prove(api, input, found.parts, signal);
  if (!("legs" in proof)) {
    return proof;
  }
  const why = refusal(proof, found.parts, rule) ?? overBudget(proof.legs, input.riskBudget);
  if (why) {
    return refused({
      ...base,
      reason: why,
      check: { ...proof.first, legs: proof.legs, parts: proof.parts },
      work: found.work
    });
  }
  const body = offered(base, found.parts, proof, found);
  // A route along the fairway stage's lines may keep to the FTIA's though the request did not
  // prefer lines: its lines are listed and credited where it does (`credited`).
  const opts = found.alongLines ? keptToLines(p.opts) : p.opts;
  return { status: 200, body: await credited(api, input, signal, body, opts) };
}

/**
 * `reply`, what the plan `p` came to, with its lowest-risk route looked at closer (`closer.ts`)
 * where it answers with that route: the last step, on the work the others left. What it finds is
 * proved too, and takes the route's place only when it is offered, within the request's risk
 * budget. An optional pass (`oracle/replies.ts`): it refuses nothing.
 */
async function lastLook(
  api: PlanningApiV1,
  input: PlanInput,
  signal: AbortSignal,
  p: Planned,
  reply: Reply
): Promise<Reply> {
  const { found, params, rule, opts } = p;
  const body = reply.body as { check?: unknown; gate?: object; work: number };
  // Answered with another route, or none: the legs are not `p`'s.
  const own = body.check === (p.reply.body as { check?: unknown }).check;
  if (!found || !params || !fallen(found.parts) || !own) {
    return reply;
  }
  // Each leg at the water the boat meets on it, leaving at the departure, as the search asked.
  const { from, to, departure, speed } = input;
  const reach = (windowOf(opts, input) / 1000) * speed;
  const timing = { from, to, departure, latest: departure, speed, reach, slack: opts.timingSlack };
  const timed = timedApi(api, timing, p.met, p.met && [p.met]);
  const st = { api: timed, params, signal, opts, rule, fallback: true };
  const looked = await lookedCloser(st, { ...found, work: body.work }, input.xteLimit);
  if (looked.parts === found.parts) {
    return withWork(reply, looked.work);
  }
  const holds: Holds = fallen(looked.parts) ? "now" : "trip";
  const base = { ...p.base, timing: { ...(p.base as { timing: object }).timing, holds } };
  const closer = await proved(api, input, signal, { base, rule, found: looked, opts });
  if (closer.status !== 200) {
    return withWork(reply, looked.work);
  }
  const gate = passesAsPlanned(closer) ? leavingAtOnce(departure) : body.gate;
  return { status: 200, body: { ...(closer.body as object), ...(body.gate && { gate }) } };
}

/**
 * The plan of `input`. Once `signal` is aborted, whatever it came to, a route, a provider's
 * answer to an aborted session or an error thrown included, it answers stopped with the abort's
 * reason (`stoppedReply`, decided 2026-12-08): a plan `stop()` ends never returns a route.
 * `tally` is the request's (`WorkTally`): each planning session the plan runs adds its work
 * to it as it ends (`counting`).
 */
export function plan(
  api: PlanningApiV1,
  input: PlanInput,
  signal: AbortSignal,
  now: number,
  opts: PlanOptions = DEFAULT_PLAN,
  tally: WorkTally = new WorkTally()
): Promise<Reply> {
  const counted = counting(api, tally);
  return unlessStopped(signal, tally, () => planOf(counted, input, signal, now, opts)).then(stated);
}

/**
 * `r` as the plan answers it: a work-limit refusal that the harbour allowance cut short states the
 * end's reason (`endReason`) in its place, in the reply, its gate and each alternative. Only here, once every step is done: the tide gate and
 * the ladder read the reply's reason as the work limit (CodeRabbit on PR #58).
 */
function stated(r: Reply): Reply {
  const body = r.body as { alternatives?: unknown; gate?: unknown } | null;
  if (body === null || typeof body !== "object") {
    return r;
  }
  return {
    ...r,
    body: {
      ...statedReason(body),
      ...(Array.isArray(body.alternatives) && {
        alternatives: body.alternatives.map(statedReason)
      }),
      ...(body.gate !== undefined && { gate: statedReason(body.gate) })
    }
  };
}

/** `o` with its work-limit `reason` the cut's `endReason`, and no `endReason` left. */
function statedReason(o: unknown): object {
  if (typeof o !== "object" || o === null || !("endReason" in o)) {
    return o as object;
  }
  const { endReason, ...rest } = o as { reason?: unknown; endReason?: unknown };
  const cut = rest.reason === WORK_LIMIT && typeof endReason === "string";
  return cut ? { ...rest, reason: endReason } : rest;
}

async function planOf(
  api: PlanningApiV1,
  input: PlanInput,
  signal: AbortSignal,
  now: number,
  opts: PlanOptions
): Promise<Reply> {
  const d = haversine(input.from, input.to);
  if (d > opts.maxDistance) {
    return {
      status: 400,
      body: { errors: [`from and to are ${Math.round(d)} m apart; at most ${opts.maxDistance} m`] }
    };
  }
  if (d < 1) {
    return { status: 400, body: { errors: ["from and to are the same point"] } };
  }
  const missing = missingFeature(api, input);
  if (missing) {
    return missing;
  }
  // The lines' bases of this plan's boxes, made once an index (`LineMemo`), dropped when it
  // ends: shared by all its sessions only when they are on one prepared index.
  const lines = new LineMemo(preparedOf(api) !== undefined);
  if (input.alternatives === true) {
    return alternatives(api, input, signal, now, opts, lines);
  }
  // One harbour allowance for the request: the tide gate's plans do not restart a lookup the
  // first plan's allowance cut short (CodeRabbit on PR #58).
  const harbour = harbourAllowance(requestOptions(opts, input));
  const first = await planAt(api, input, signal, now, opts, [], lines, harbour);
  const latest = input.latestDeparture;
  // A first plan the provider failed is answered as it is: the gate's answers fall back to the
  // first plan's reply, which must be a route or a refusal (`failureOr`).
  if (isFailure(first.reply)) {
    return first.reply;
  }
  if (latest === undefined || !mayWait(input) || passesAsPlanned(first.reply)) {
    const reply =
      input.shorter === true ? await withShorter(api, input, signal, first, lines) : first.reply;
    return lastLook(api, input, signal, first, reply);
  }
  const planner: Planner = {
    planAt: (a, i, s, n, o, reuse) => planAt(a, i, s, n, o, reuse, lines, harbour),
    proved
  };
  const waiting = { ...input, latestDeparture: latest };
  const reply = await gated(api, waiting, signal, now, opts, first, planner);
  return lastLook(api, input, signal, first, reply);
}

/**
 * The alternatives (plan §4.4): the plan at the shortest, balanced and safest risk weights,
 * each searched and proved on its own. The reply is the first offered within the risk
 * budget, `chosen`, and lists each with its length and risk, or why it is refused. Each is
 * one plan, at the plan's own work limit.
 */
async function alternatives(
  api: PlanningApiV1,
  input: PlanInput,
  signal: AbortSignal,
  now: number,
  opts: PlanOptions,
  lines: LineMemo
): Promise<Reply> {
  const weights: [string, number][] = [
    ["shortest", 0],
    ["balanced", opts.balancedRisk],
    ["safest", opts.safestRisk]
  ];
  const tried: { name: string; reply: Reply }[] = [];
  const listed: object[] = [];
  let work = 0;
  for (const [name, riskWeight] of weights) {
    const p = await planAt(api, { ...input, riskWeight }, signal, now, opts, [], lines);
    if (isFailure(p.reply)) {
      return p.reply;
    }
    const reply = await lastLook(api, input, signal, p, p.reply);
    work += (reply.body as { work: number }).work;
    tried.push({ name, reply });
    listed.push(listing(name, riskWeight, reply, tried));
  }
  const chosen = tried.find((t) => t.reply.status === 200) ?? (tried[0] as (typeof tried)[0]);
  const body = chosen.reply.body as object;
  return {
    status: chosen.reply.status,
    body: {
      ...body,
      work,
      ...(chosen.reply.status === 200 && { chosen: chosen.name }),
      alternatives: listed
    }
  };
}
