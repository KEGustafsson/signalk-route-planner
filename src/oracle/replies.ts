import type { Reply } from "./contract";

/**
 * What kind of answer a plan's reply is (decided 2026-12-09). 422 means one thing only: the
 * planner looked at the trip and refused it, with the reason (`refused`). The panel shows a 422
 * as "No route" and offers the lowest-risk route in its place, so a reply for anything else (the
 * plan stopped, the planning API unavailable or not ready, the provider's own error) must never
 * be one: it answers `notPlanned`, a 5xx with `errors`, which the panel shows as "Not planned".
 * This module is the only place the status 422 is written: ESLint refuses the literal anywhere
 * else in `src/` (`eslint.config.js`), so a new reply cannot be a refusal by accident.
 */
const REFUSED = 422;

/** A refusal's body: why the trip was refused, and the plan's other fields. */
export type RefusalBody = { reason: string } & Record<string, unknown>;

/** The planner looked at the trip and found no route to offer: 422 with `body.reason`. */
export function refused(body: RefusalBody): Reply {
  return { status: REFUSED, body };
}

/** Whether `r` is the planner's refusal of the trip. */
export const isRefusal = (r: Reply): boolean => r.status === REFUSED;

/**
 * A plan the planner did not finish looking at: `errors` say why, `work` the work done when
 * there was any. `status` is the provider's or the planner's own 4xx or 5xx, kept as it is (a
 * provider's 400, 413, 500 or 503 reaches REST so), with one exception: a provider's 422 (a
 * session without a draft, in signalk-underkeel) is no refusal of the trip and answers 503. The
 * panel shows every status but 200 and 422 alike, "Not planned" with `errors`.
 */
export function notPlanned(status: number, errors: string[], work = 0): Reply {
  return {
    status: status === REFUSED ? 503 : status,
    body: { errors, ...(work > 0 && { work }) }
  };
}

/**
 * A provider's reply passed on as a plan's (a route check's that is not 200): its status kept,
 * a 400, 413, 500 or 503 as it came, but never a refusal: its 422 answers 503 (`notPlanned`).
 */
export const passedOn = (r: Reply): Reply => (isRefusal(r) ? { ...r, status: 503 } : r);
