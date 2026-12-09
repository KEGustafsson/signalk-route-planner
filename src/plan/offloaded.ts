import fs from "fs";
import path from "path";
import type { Bbox, Host, PlanningApiV1, Reply } from "../oracle/contract";
import { canOffload } from "../oracle/contract";
import { stoppedReply, WorkTally, workOf } from "./aborted";
import type { PlanOptions } from "./options";
import type { PlanInput } from "./plan";
import { plan } from "./plan";
import { onPrepared, preparedOf } from "./prepare";

/**
 * A plan run in signalk-underkeel's request thread (plan §6, its feature "offload"). A plan's
 * searches block the thread they run on between their pauses; on the server's thread that is
 * every delta and every other request. Handed over, the whole of `plan` runs in the provider's
 * thread: the search, the squares it classifies, the rasters it reads, with no copy between
 * threads until the reply. The provider still admits and queues each session on the server's
 * thread and proves each offered leg with its own route check (invariant 1).
 *
 * The index is prepared, and the trip's limits chosen, before the plan is handed over: the
 * thread's API prepares nothing.
 */

/** What `planHosted` is given: `plan`'s arguments, and how the API it was called on was made. */
export interface OffloadedPlan {
  input: PlanInput;
  started: number;
  limits: PlanOptions;
  /** Set when the API is over a prepared index (`onPrepared`), with its corridor if it has one. */
  prepared?: { corridor?: readonly Bbox[] };
}

/**
 * The hosted function: `plan` on the thread's API, made over a prepared index as it was here.
 * A plan over a prepared index is handed to that index's own `offload` (`onPrepared`), so
 * `host.api` is the index the corridor was prepared with: its coverage, and its sessions, which
 * the provider refuses once the index is released or no longer holds the region. The corridor is
 * never joined to an index that does not hold its region.
 */
export default function planHosted(host: Host, a: OffloadedPlan): Promise<Reply> {
  const { api, signal } = host;
  const on = a.prepared
    ? onPrepared(
        api,
        {
          coverage: api.coverage(),
          session: (params, s, job, scope) => api.session(params, s, job, scope),
          routeCheck: (body, s) => api.routeCheck(body, s),
          release: () => undefined
        },
        a.prepared.corridor
      )
    : api;
  return plan(on, a.input, signal, a.started, a.limits);
}

/** This module compiled: the provider's thread requires it. Absent when run from `src/`. */
const COMPILED = path.join(__dirname, "offloaded.js");
let compiled: boolean | undefined;

/** Where the hosted function is to be required from; undefined when there is no such file. */
export function hostedModule(): string | undefined {
  compiled ??= fs.existsSync(COMPILED);
  return compiled ? COMPILED : undefined;
}

/**
 * `plan`, in the provider's request thread where it has one, else here. A plan the thread did
 * not take (501) runs here; one it lost, or that was aborted there, is answered 503 and not
 * run again. Once `signal` is aborted, whatever the thread answered is the stopped reply, as
 * `plan`'s is (`stoppedReply`, decided 2026-12-08). `tally` is the request's (`WorkTally`): a
 * plan run here adds its searches' work to it, one run there the work its reply states. A reply
 * the provider does not bring back (its 503 for an aborted request) states none.
 */
export async function planOffThread(
  on: PlanningApiV1,
  args: {
    input: PlanInput;
    signal: AbortSignal;
    started: number;
    limits: PlanOptions;
    tally?: WorkTally;
  },
  module: string | undefined = hostedModule()
): Promise<Reply> {
  const { input, signal, started, limits } = args;
  const tally = args.tally ?? new WorkTally();
  if (module !== undefined && canOffload(on)) {
    const prepared = preparedOf(on);
    const job: OffloadedPlan = { input, started, limits, ...(prepared && { prepared }) };
    const r = await on.offload<Reply>({ module, args: job }, signal);
    if (r.ok) {
      // Its searches ended there, the work its reply states theirs: a stopped one's included.
      tally.add(workOf(r.value));
    }
    if (signal.aborted) {
      return stoppedReply(signal, tally);
    }
    if (r.ok) {
      return r.value;
    }
    if (r.status === 500) {
      // The plan threw there: it throws here, as a plan run here would.
      throw new Error(r.error);
    }
    if (r.status !== 501) {
      return { status: 503, body: { errors: [r.error] }, headers: { "Retry-After": "2" } };
    }
  }
  return plan(on, input, signal, started, limits, tally);
}
