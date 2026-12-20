import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { Session } from "../oracle/contract";
import { searchRoute } from "./search";
import type { Part, Stage } from "./stages";

/**
 * Narrow water earns its place on the drawn route (plan §4.1 step 14, decision 2026-12-02).
 * The main search prices a passage narrower than the request's corridor at `narrowEntry`
 * metres, but it prices it on its squares, and a square's length is not the route's: beside a
 * shore the search may take narrow water for metres the route drawn tight does not save. So the
 * choice is made again on the drawn route, by the same rule: each `narrows` part, drawn tight
 * at the harbour corridor, against the way round it between its own two ends at the request's
 * corridor, searched and drawn tight the same way. The passage stays when the way round is
 * longer by `narrowEntry` or more, else the way round takes its place.
 *
 * The search for the way round is bounded by the passage's length plus `narrowEntry`: a way
 * round longer than that on the search's squares is longer drawn tight too, or not shorter by
 * enough to matter, and is not looked at. A way round not found within that, or for the work
 * left, leaves the passage as it is: it is proved at the harbour corridor (invariants 1 and 2),
 * only narrower than asked. A route kept to lines prices no entry, and keeps its passages.
 */

const lengthOf = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((sum, p, i) => sum + haversine(c[i] as LonLat, p), 0);

/** Consecutive `route` parts joined into one, at the request's corridor. */
function joinedRoutes(parts: readonly Part[]): Part[] {
  const out: Part[] = [];
  for (const p of parts) {
    const last = out[out.length - 1];
    if (last?.kind === "route" && p.kind === "route") {
      out[out.length - 1] = {
        ...last,
        coordinates: [...last.coordinates, ...p.coordinates.slice(1)]
      };
    } else {
      out.push(p);
    }
  }
  return out;
}

/**
 * The way round narrows part `p` at the request's corridor, drawn tight, when it is shorter than
 * the passage plus `margin`; none otherwise.
 */
async function wayRound(
  s: Session,
  p: Part,
  c: { st: Stage; budget: number; margin: number; tighten: (route: LonLat[]) => Promise<LonLat[]> }
): Promise<LonLat[] | undefined> {
  const a = p.coordinates[0] as LonLat;
  const b = p.coordinates[p.coordinates.length - 1] as LonLat;
  const passage = lengthOf(p.coordinates);
  // By length alone as by the mode's costs, the way round must be shorter than this.
  const bound = passage + c.margin;
  // No handover lookup: a refusal here is dropped, the free water it names with it.
  const opts = {
    ...c.st.opts,
    maxWork: c.budget,
    lengthBound: bound,
    plainBound: bound,
    harbourMetres: 0
  };
  const o = await searchRoute(s, a, b, opts, c.st.rule, false);
  if (!o.ok || o.fallback !== undefined || s.work() >= c.budget) {
    return undefined;
  }
  const round = await c.tighten([a, ...o.coordinates.slice(1, -1), b]);
  return lengthOf(round) - passage < c.margin ? round : undefined;
}

/**
 * The parts with each narrows passage that does not save `narrowEntry` replaced by the way round
 * it, in session `s` at the request's corridor, and how many were replaced. `tighten` draws a
 * way at that corridor as tight as a route part is drawn.
 */
export async function earnedNarrows(
  s: Session,
  parts: readonly Part[],
  c: {
    st: Stage;
    budget: number;
    xteLimit: number | undefined;
    tighten: (route: LonLat[]) => Promise<LonLat[]>;
  }
): Promise<{ parts: Part[]; replaced: number }> {
  const margin = Math.max(c.st.opts.narrowEntry, 0);
  if (margin === 0) {
    return { parts: [...parts], replaced: 0 };
  }
  const out: Part[] = [];
  let replaced = 0;
  for (const p of parts) {
    const round =
      p.kind === "narrows" && p.fallback === undefined && s.work() < c.budget
        ? await wayRound(s, p, { ...c, margin })
        : undefined;
    if (round) {
      replaced++;
      out.push({
        kind: "route",
        coordinates: round,
        ...(c.xteLimit !== undefined && { xteLimit: c.xteLimit })
      });
    } else {
      out.push(p);
    }
  }
  return { parts: replaced > 0 ? joinedRoutes(out) : out, replaced };
}
