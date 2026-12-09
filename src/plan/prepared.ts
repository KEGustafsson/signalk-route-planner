import type { Bbox, PlanningApiV1, Prepared, Session } from "../oracle/contract";
import { rasterOf } from "../search/field";

/**
 * The planning APIs over a prepared index (plan §4.2, R2), which `prepare.ts` makes of the
 * indexes signalk-underkeel prepares: what each was made over, kept beside it.
 */

/**
 * The features a session has on any index, as the provider's own: holding legs to bridges and
 * listing the chart objects, the lines a route keeps to among them.
 */
const SESSION_FEATURES = new Set(["objects"]);

/** The planning APIs over a prepared index (`onPrepared`), each with its corridor if it has one. */
const PREPARED = new WeakMap<PlanningApiV1, { corridor?: readonly Bbox[] }>();

/** Whether `api` is over a corridor's index: its trip is planned with a corridor's limits. */
export function inCorridor(api: PlanningApiV1): boolean {
  return PREPARED.get(api)?.corridor !== undefined;
}

/**
 * What `onPrepared` was given besides the index when it made `api`; undefined for an API it did
 * not make. `plan/offloaded.ts` makes the same API of it in the provider's thread.
 */
export function preparedOf(api: PlanningApiV1): { corridor?: readonly Bbox[] } | undefined {
  return PREPARED.get(api);
}

/**
 * `api` with its session and route check over the prepared index `p`; its sessions carry
 * `corridor`, the boxes `p` was built in when they are a corridor's (`Session.within`).
 */
export function onPrepared(
  api: PlanningApiV1,
  p: Prepared,
  corridor?: readonly Bbox[]
): PlanningApiV1 {
  // Of the provider's features, those a session over the prepared index still serves.
  const features = api.features?.filter((f) => SESSION_FEATURES.has(f));
  const over: PlanningApiV1 = {
    version: 1,
    provider: api.provider,
    ...(features && { features }),
    unavailable: () => api.unavailable(),
    coverage: () => p.coverage,
    defaults: () => api.defaults(),
    session: (params, signal, job, scope) =>
      p.session(
        params,
        signal,
        corridor === undefined ? job : (s) => job(withinCorridor(s, corridor)),
        scope
      ),
    routeCheck: (body, signal) => p.routeCheck(body, signal),
    // The index's own: a job handed over plans on this index, not the provider's.
    ...(p.offload && { offload: (job, signal) => p.offload!(job, signal) })
  };
  PREPARED.set(over, corridor === undefined ? {} : { corridor });
  return over;
}

/**
 * `api` with its sessions' jobs run through `around`, the same index: over a prepared one, still
 * known as prepared, with its corridor (`preparedOf`). With `scope`, each session is given it in
 * place of the caller's (`PlanningApiV1.session`).
 */
export function aroundSessions(
  api: PlanningApiV1,
  around: <T>(job: (s: Session) => Promise<T>) => (s: Session) => Promise<T>,
  scope?: object
): PlanningApiV1 {
  const over: PlanningApiV1 = {
    ...api,
    session: (params, signal, job, given) =>
      api.session(params, signal, around(job), scope ?? given)
  };
  const prepared = PREPARED.get(api);
  if (prepared) {
    PREPARED.set(over, prepared);
  }
  return over;
}

/** `s` that says its index lies within `corridor`'s boxes. */
const withinCorridor = (s: Session, corridor: readonly Bbox[]): Session => ({
  halfWidth: s.halfWidth,
  box: (sw, ne, window) => s.box(sw, ne, window),
  segment: (a, b, window) => s.segment(a, b, window),
  ...(s.objects && { objects: s.objects.bind(s) }),
  ...rasterOf(s),
  work: () => s.work(),
  pause: () => s.pause(),
  within: corridor
});
