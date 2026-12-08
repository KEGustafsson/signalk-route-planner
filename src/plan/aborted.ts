import type { Reply } from "../oracle/contract";

/** Why an aborted plan stopped: the abort's own message, as an aborted session answers it. */
export const abortedBy = (reason: unknown): string =>
  reason instanceof Error ? reason.message : String(reason ?? "aborted");

/**
 * The reply of a plan whose signal was aborted (`stop()`, the client gone), whatever it came to:
 * 422 with the abort's reason and the work the plan had done, never a route nor a provider's
 * answer to an aborted session (AGENTS.md lifecycle rule; invariant 5; decided 2026-12-08).
 * `came` is undefined when the plan threw or the provider's thread answered no reply. Its work
 * is the plan's own count; where it has none, `done` is the work of the searches the plan
 * finished, so a plan stopped in its proof still answers its search's work.
 */
export function stoppedReply(signal: AbortSignal, came?: Reply, done = 0): Reply {
  const own = (came?.body as { work?: unknown } | null | undefined)?.work;
  const work = typeof own === "number" ? own : done > 0 ? done : undefined;
  return {
    status: 422,
    body: { reason: abortedBy(signal.reason), ...(work !== undefined && { work }) }
  };
}
