import type { PlanningApiV1, Reply } from "../oracle/contract";
import { notPlanned } from "../oracle/replies";
import { aroundSessions } from "./prepared";

/** Why an aborted plan stopped: the abort's own message, as an aborted session answers it. */
export const abortedBy = (reason: unknown): string =>
  reason instanceof Error ? reason.message : String(reason ?? "aborted");

/**
 * The planning API work of one request's searches, the request's own (decided 2026-12-08): the
 * plugin's `plan()` makes it and hands it down. It is counted where the work is done, not by the
 * searches' callers: each planning session adds its work when its job ends (`counting`), before
 * any proof of what it found, whichever stage, ladder, gate, wait or alternative ran it. A plan
 * run in the provider's thread adds the work its reply states when the reply comes back. Four
 * reviews in a row found a caller that dropped a search's work while callers added it. A plan's
 * reply not stopped states the same sum as its `work`; the plugin's states the tally itself
 * (`statingWork`), and a stopped one answers it (`stoppedReply`).
 */
export class WorkTally {
  private sum = 0;

  /** Adds the work a search ended with; anything but a positive count adds nothing. */
  add(work: unknown): void {
    if (typeof work === "number" && Number.isFinite(work) && work > 0) {
      this.sum += work;
    }
  }

  get work(): number {
    return this.sum;
  }
}

/**
 * `api` with each session's work added to `tally` when its job ends, however it ends, and each
 * session given one scope of this plan's own (`PlanningApiV1.session`): a raster block one of its
 * sessions read is charged a query's fixed work when another reads it, never less for a block an
 * earlier plan in the process read (decision, 2026-12-09). A route check is not a session and
 * adds nothing; a session the provider refuses ran no job and did no work. Over a prepared index
 * it is still that index (`aroundSessions`).
 */
export function counting(api: PlanningApiV1, tally: WorkTally): PlanningApiV1 {
  const scope = {};
  return aroundSessions(
    api,
    (job) => async (s) => {
      try {
        return await job(s);
      } finally {
        tally.add(s.work());
      }
    },
    scope
  );
}

/** The `work` a reply states, if it states one. */
export const workOf = (r: Reply): unknown => (r.body as { work?: unknown } | null)?.work;

/**
 * `r`, where it states its work, stating the request's (`tally`): a request that planned more
 * than once (a region widened, a box released under it) did each plan's work, where `r` states
 * its last plan's alone (CodeRabbit on PR #49, 2026-12-08). A reply that states no work (a
 * refusal before any plan, a provider's error) is as it is.
 */
export function statingWork(r: Reply, tally: WorkTally): Reply {
  return typeof workOf(r) === "number"
    ? { ...r, body: { ...(r.body as object), work: tally.work } }
    : r;
}

/**
 * The reply of a plan whose signal was aborted (`stop()`, the client gone), whatever it came to:
 * not planned (`notPlanned`), 503 with the abort's reason in `errors` and the work of the
 * request's searches that ended (`tally`), absent when none did; never a route nor a provider's
 * answer to an aborted session (AGENTS.md lifecycle rule; invariant 5; decided 2026-12-08).
 * Never a refusal (decided 2026-12-09): the planner stopped, it did not refuse the trip, and the
 * panel shows a 422 as "No route" and offers the lowest-risk route in its place. One exception
 * to the work: a plan in the provider's thread that the provider answers 503 for the aborted
 * request brings back no reply, so its searches' work is not known here and is not counted.
 */
export function stoppedReply(signal: AbortSignal, tally: WorkTally): Reply {
  return notPlanned(503, [abortedBy(signal.reason)], tally.work);
}

/**
 * What `run` came to, or once `signal` is aborted, whatever it came to, a route, a provider's
 * answer to an aborted session or an error thrown included, the stopped reply. An error thrown
 * while `signal` is not aborted is thrown again.
 */
export async function unlessStopped(
  signal: AbortSignal,
  tally: WorkTally,
  run: () => Promise<Reply>
): Promise<Reply> {
  let reply: Reply;
  try {
    reply = await run();
  } catch (err) {
    if (signal.aborted) {
      return stoppedReply(signal, tally);
    }
    throw err;
  }
  return signal.aborted ? stoppedReply(signal, tally) : reply;
}
