import type { Reply } from "../oracle/contract";

/** Why an aborted plan stopped: the abort's own message, as an aborted session answers it. */
export const abortedBy = (reason: unknown): string =>
  reason instanceof Error ? reason.message : String(reason ?? "aborted");

/**
 * The planning API work of one request's searches, the request's own (decided 2026-12-08): the
 * plugin's `plan()` makes it and hands it down. Each search adds its work once, when it ends and
 * before its proof: the plan's search (`planAt`) and the fallback's and leaving now's in the
 * gate, the gate's timing and wait schedule, the shorter route's, each alternative's, each plan
 * of a widened region, and a plan run in the provider's thread when its reply comes back. A
 * reply not stopped keeps its own `work`; the tally answers only for a stopped one.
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

/** The `work` a reply states, if it states one. */
export const workOf = (r: Reply): unknown => (r.body as { work?: unknown } | null)?.work;

/**
 * The reply of a plan whose signal was aborted (`stop()`, the client gone), whatever it came to:
 * 422 with the abort's reason and the work of the request's searches that ended (`tally`),
 * absent when none did; never a route nor a provider's answer to an aborted session (AGENTS.md
 * lifecycle rule; invariant 5; decided 2026-12-08). One exception: a plan in the provider's
 * thread that the provider answers 503 for the aborted request brings back no reply, so its
 * searches' work is not known here and is not counted.
 */
export function stoppedReply(signal: AbortSignal, tally: WorkTally): Reply {
  const { work } = tally;
  return {
    status: 422,
    body: { reason: abortedBy(signal.reason), ...(work > 0 && { work }) }
  };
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
