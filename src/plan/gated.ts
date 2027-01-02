import type { PlanningApiV1, Reply } from "../oracle/contract";
import { failureOr, isFailure, notPlanned, refused } from "../oracle/replies";
import { unstated } from "../search/fallback";
import type { PassRule } from "../search/passes";
import { timeDeparture } from "./gate";
import { retimed } from "./now";
import type { PlanOptions } from "./options";
import type { Planned, PlanInput } from "./plan";
import type { CheckedLeg } from "./proof";
import { reasonOf, withWork } from "./risk";
import { WORK_LIMIT } from "./search";
import type { Staged } from "./stages";
import type { Met } from "./timing";
import { scheduleWithWaits } from "./waits";

/**
 * The tide gate's plans (plan §4.3): the route timed to a departure, waiting on the way, or
 * leaving now. `Planner` is `plan.ts`'s own search and proof, handed in.
 */

/** True when a reply offers a route that passes as planned, with no leg left to the tide. */
export const passesAsPlanned = (r: Reply): boolean =>
  r.status === 200 && (r.body as { fallback?: string }).fallback === undefined;

export interface Planner {
  planAt(
    api: PlanningApiV1,
    input: PlanInput,
    signal: AbortSignal,
    now: number,
    opts: PlanOptions,
    reuse?: readonly Met[]
  ): Promise<Planned>;
  proved(
    api: PlanningApiV1,
    input: PlanInput,
    signal: AbortSignal,
    p: { base: object; rule: PassRule; found: Extract<Staged, { ok: true }>; opts: PlanOptions }
  ): Promise<Reply>;
}

/** The request the gate plans for, and what it plans with. */
interface Gate {
  api: PlanningApiV1;
  input: PlanInput & { latestDeparture: number };
  signal: AbortSignal;
  now: number;
  opts: PlanOptions;
  first: Planned;
  planner: Planner;
  /** The verdicts the request's searches met so far, for the next to answer from. */
  known: Met[];
}

const metBy = (p: Planned): Met[] => (p.met ? [p.met] : []);

/** Whether the plan's route crosses what the chart does not state: no tide opens that. */
const crossesUnstated = (p: Planned): boolean =>
  (p.reply.body as { check?: { legs: CheckedLeg[] } }).check?.legs.some(unstated) === true;

/**
 * The route the gate times: the plan's, or the fallback's when none passed or the plan's crosses
 * what no tide opens, on the work left, with the work used so far; or the reply that says why
 * there is none (`note` names it).
 */
async function toTime(
  c: Gate,
  note: (reason: string, total: number, endReason?: unknown) => Reply
): Promise<{ candidate: Extract<Staged, { ok: true }>; used: number } | Reply> {
  const { first, opts } = c;
  if (first.found && !crossesUnstated(first)) {
    return { candidate: first.found, used: first.work };
  }
  // Cut short with a route in hand, it says so and never offers that route in its place.
  const cut = (total: number, endReason?: unknown): Reply =>
    first.found
      ? unfinished(first, WORK_LIMIT, total, undefined, endReason)
      : note(WORK_LIMIT, total, endReason);
  const left = opts.maxWork - first.work;
  if (left <= 0) {
    return cut(first.work);
  }
  // The fallback's search asks the first one's questions at its windows: answered from its verdicts.
  const again = await c.planner.planAt(
    c.api,
    { ...c.input, fallback: true },
    c.signal,
    c.now,
    { ...opts, maxWork: left, toTime: true },
    c.known
  );
  c.known.push(...metBy(again));
  const used = first.work + again.work;
  if (isFailure(again.reply)) {
    return again.reply;
  }
  if (!again.found) {
    const why = reasonOf(again.reply);
    const end = (again.reply.body as { endReason?: unknown } | null)?.endReason;
    return why === WORK_LIMIT ? cut(used, end) : note(`no route to time: ${why}`, used);
  }
  return { candidate: again.found, used };
}

/**
 * The tide gate (plan §4.3): the plan, or the fallback's route when none passes, timed to the
 * earliest departure up to `latestDeparture` at which the route check passes every leg. When
 * the timing finds no departure for that route, the plan leaving now (`leavingNow`).
 */
export async function gated(
  api: PlanningApiV1,
  input: PlanInput & { latestDeparture: number },
  signal: AbortSignal,
  now: number,
  opts: PlanOptions,
  first: Planned,
  planner: Planner
): Promise<Reply> {
  const c: Gate = { api, input, signal, now, opts, first, planner, known: metBy(first) };
  // Held over the whole verdict window only when the strict search found it all.
  const sure = first.found?.parts.every((p) => p.fallback === undefined) === true;
  // A cut's end reason goes with the gate's work limit, for `plan` to state (`stated` in plan.ts).
  const note = (reason: string, total: number, endReason?: unknown, r = first.reply): Reply =>
    withWork(
      { ...r, body: { ...(r.body as object), gate: { reason, ...cutOf(reason, endReason) } } },
      total
    );
  const t = await toTime(c, note);
  if (!("candidate" in t)) {
    return t;
  }
  const { candidate } = t;
  // One budget for the whole request: the first search, the fallback's, and the timing.
  const g = { ...input, latest: input.latestDeparture };
  const budget = Math.max(0, opts.maxWork - t.used);
  const timed = await timeDeparture(api, g, candidate.parts, { rule: first.rule, signal, budget });
  const used = t.used + timed.work;
  const leaveNow = (reason: string, total: number): Promise<Reply> =>
    leavingNow(c, { used: total, note: (why, r) => note(why, total, undefined, r) }, reason);
  if (!timed.ok) {
    if (timed.stopped === true) {
      return unfinished(first, timed.reason, used, timed.status);
    }
    if (input.waitEnRoute !== true) {
      return leaveNow(timed.reason, used);
    }
    const w = { opts, first, candidate, used, note, leaveNow, sure, proved: planner.proved };
    return enRoute(api, input, signal, w);
  }
  // Timed, the parts are held to the strict rule: no leg is left to the fallback.
  const parts = candidate.parts.map(({ fallback: _, ...p }) => p);
  const found = { ...candidate, parts };
  const at = { ...input, departure: timed.departure };
  const r = await planner.proved(api, at, signal, {
    ...retimed(first, timed.departure, sure),
    found
  });
  const leave = new Date(timed.departure).toISOString();
  // Refused at that departure, the first plan stands with why; a failure is answered as it is.
  if (r.status !== 200) {
    return failureOr(r, used, () => note(`leaving at ${leave}, ${reasonOf(r)}`, used));
  }
  const requested = new Date(input.departure).toISOString();
  const waitMinutes = Math.round((timed.departure - input.departure) / 60_000);
  return {
    status: 200,
    // Every search and the timing, each counted once.
    body: {
      ...(r.body as object),
      work: used,
      departure: leave,
      gate: { requested, departure: leave, waitMinutes, legs: timed.gated }
    }
  };
}

/**
 * Timing that did not finish, for its work limit or the planning API's error: answered with its
 * reason alone, never a route, whether it timed one departure or waits on the way. The work
 * limit refuses the trip; the planning API's error (`status`) answers it not planned, as an
 * error in the search does (`notPlanned`), never as a refusal.
 */
function unfinished(
  first: Planned,
  reason: string,
  work: number,
  status?: number,
  endReason?: unknown
): Reply {
  // A cut's end reason goes with the work limit, for `plan` to state (`stated` in plan.ts).
  const end = cutOf(reason, endReason);
  return status === undefined
    ? refused({ ...first.base, reason, ...end, gate: { reason, ...end }, work })
    : notPlanned(status, [reason], work);
}

/** The cut's end reason beside a work limit, when the plan that answered it carried one. */
const cutOf = (reason: string, endReason: unknown): { endReason?: string } =>
  reason === WORK_LIMIT && typeof endReason === "string" ? { endReason } : {};

/**
 * When the gate's timing found no departure for its route, which is the fallback's when no
 * route passed over the whole verdict window: the plan leaving now at the boat's own timing
 * (`now.ts`), on the work left, offered with no wait when it passes as planned. Leaving now is
 * the earliest departure the gate looks for, and that plan is the one the request without a
 * latest departure gets. Else the gate's reason; leaving now cut short by the work limit, or
 * failed by the planning API, answers that alone.
 */
async function leavingNow(
  c: Gate,
  w: { used: number; note: (reason: string, r?: Reply) => Reply },
  reason: string
): Promise<Reply> {
  const left = c.opts.maxWork - w.used;
  // Leaving now unsearched for want of work, or cut short, says so and never offers the first
  // plan's route in its place (invariant 5): a route passable now may have been past the work.
  if (left <= 0) {
    return unfinished(c.first, WORK_LIMIT, w.used);
  }
  const { latestDeparture: _, waitEnRoute: _w, waitPoints: _p, ...leaving } = c.input;
  // Leaving now asks each question at a window within the first search's (an earlier latest
  // departure): answered from the verdicts that hold there (`timing.ts` `reusable`).
  const p = await c.planner.planAt(
    c.api,
    leaving,
    c.signal,
    c.now,
    { ...c.opts, maxWork: left },
    c.known
  );
  const work = w.used + p.work;
  if (isFailure(p.reply)) {
    return p.reply;
  }
  if (reasonOf(p.reply) === WORK_LIMIT) {
    const end = (p.reply.body as { endReason?: unknown } | null)?.endReason;
    return unfinished(c.first, WORK_LIMIT, work, undefined, end);
  }
  if (!passesAsPlanned(p.reply)) {
    // A fallback's route leaving now is looked at closer (`closer.ts`), the first plan's is not.
    return withWork(w.note(reason, p.reply.status === 200 ? p.reply : undefined), work);
  }
  const at = new Date(c.input.departure).toISOString();
  return {
    status: 200,
    body: {
      ...(p.reply.body as object),
      work,
      gate: { requested: at, departure: at, waitMinutes: 0, legs: [] }
    }
  };
}

/** When no single departure passes: the plan that waits for the water on the way, if any. */
async function enRoute(
  api: PlanningApiV1,
  input: PlanInput & { latestDeparture: number },
  signal: AbortSignal,
  w: {
    opts: PlanOptions;
    first: Planned;
    candidate: Extract<Staged, { ok: true }>;
    used: number;
    note: (reason: string, used: number) => Reply;
    /** When the schedule finds no departure: the plan leaving now, or the reason. */
    leaveNow: (reason: string, used: number) => Promise<Reply>;
    /** Whether the search over the whole verdict window found the route. */
    sure: boolean;
    proved: Planner["proved"];
  }
): Promise<Reply> {
  const { opts, first, candidate } = w;
  const g = {
    ...input,
    latest: input.latestDeparture,
    swing: opts.waitSwing,
    spacing: opts.waitSpacing,
    reach: opts.waitReach
  };
  const budget = Math.max(0, opts.maxWork - w.used);
  const s = await scheduleWithWaits(api, g, candidate.parts, { rule: first.rule, signal, budget });
  const used = w.used + s.work;
  if (!s.ok && s.stopped === true) {
    return unfinished(first, s.reason, used, s.status);
  }
  if (!s.ok) {
    return w.leaveNow(s.reason, used);
  }
  return waited(api, input, signal, {
    first,
    candidate,
    used,
    scheduled: s,
    sure: w.sure,
    note: (r) => w.note(r, used),
    proved: w.proved
  });
}

/** The plan that waits on the way: its parts proved, each from when the boat leaves for it. */
async function waited(
  api: PlanningApiV1,
  input: PlanInput,
  signal: AbortSignal,
  w: {
    first: Planned;
    candidate: Extract<Staged, { ok: true }>;
    used: number;
    scheduled: Extract<Awaited<ReturnType<typeof scheduleWithWaits>>, { ok: true }>;
    sure: boolean;
    note: (reason: string) => Reply;
    proved: Planner["proved"];
  }
): Promise<Reply> {
  const { first, candidate, scheduled: s } = w;
  const parts = s.parts.map(({ fallback: _, ...p }) => p);
  const found = { ...candidate, parts };
  const at = { ...input, departure: s.departure };
  const r = await w.proved(api, at, signal, { ...retimed(first, s.departure, w.sure), found });
  const iso = (t: number): string => new Date(t).toISOString();
  if (r.status !== 200) {
    return failureOr(r, w.used, () =>
      w.note(`leaving at ${iso(s.departure)} with its waits, ${reasonOf(r)}`)
    );
  }
  const waits = s.waits.map((x) => ({
    at: x.at,
    place: x.place,
    arrive: iso(x.arrive),
    leave: iso(x.leave),
    minutes: Math.round((x.leave - x.arrive) / 60_000)
  }));
  return {
    status: 200,
    body: {
      ...(r.body as object),
      work: w.used,
      departure: iso(s.departure),
      gate: {
        requested: iso(input.departure),
        departure: iso(s.departure),
        waitMinutes: Math.round((s.departure - input.departure) / 60_000),
        legs: s.gated,
        waits
      }
    }
  };
}
