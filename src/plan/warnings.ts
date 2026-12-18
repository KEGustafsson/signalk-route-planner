/**
 * The navigational warnings on a planned route (plan §4.6): signalk-underkeel's route check
 * lists them for each part it checks, from signalk-navwarnings when that plugin runs. A route is
 * checked part by part, so the route's warnings are those of every part, each once. They never
 * change a leg's status, which stays the route check's (invariant 1); a part whose check did not
 * list them leaves the whole route's warnings not checked, with the reason (invariant 5).
 */

/** A warning as the route check lists it; only `key` is read here, the rest is passed on. */
export interface RouteWarning {
  key: string;
  [field: string]: unknown;
}

/** A warning source serving the route's waters, as the route check lists it. */
export interface WarningSource {
  sourceId: string;
  state: string;
  [field: string]: unknown;
}

export type RouteWarnings =
  | {
      checked: true;
      warnings: RouteWarning[];
      sources: WarningSource[];
      notice: string;
      /** Set when no source serving the route's waters is current. */
      reason?: string;
    }
  | { checked: false; reason: string };

export const NOT_LISTED =
  "signalk-underkeel's route check did not list navigational warnings: it lists them from " +
  "the release after 0.16.0, while signalk-navwarnings runs in the same server";

export const NOT_CURRENT = "no warning source serving these waters is current";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Copies of the entries, so a later change to the reply's objects does not reach them. Holes in
 * the list are read as entries, which `every` alone would skip, and so refuse it.
 */
function records<T>(v: unknown, keyed: (r: Record<string, unknown>) => boolean): T[] | undefined {
  const list: unknown[] | undefined = Array.isArray(v) ? Array.from(v as unknown[]) : undefined;
  return list?.every((r) => isRecord(r) && keyed(r))
    ? list.map((r) => ({ ...(r as Record<string, unknown>) }) as T)
    : undefined;
}

type Checked = Extract<RouteWarnings, { checked: true }>;

/**
 * One part's warnings as its route check gave them, or why they cannot be used. Read when the
 * reply comes, it keeps each source's state as that reply gave it; reading it again changes
 * nothing.
 */
export function partWarnings(v: unknown): Checked | { checked: false; reason: string } {
  if (!isRecord(v) || typeof v.checked !== "boolean") {
    return { checked: false, reason: NOT_LISTED };
  }
  if (!v.checked) {
    return { checked: false, reason: typeof v.reason === "string" ? v.reason : NOT_LISTED };
  }
  const warnings = records<RouteWarning>(v.warnings, (r) => typeof r.key === "string");
  const sources = records<WarningSource>(
    v.sources,
    (r) => typeof r.sourceId === "string" && typeof r.state === "string"
  );
  if (!warnings || !sources) {
    return { checked: false, reason: `${NOT_LISTED}: its list could not be read` };
  }
  return {
    checked: true,
    warnings,
    sources,
    notice: typeof v.notice === "string" ? v.notice : ""
  };
}

/**
 * The route's warnings from its parts' route-check replies, in route order: each warning once,
 * each source once. A source one part saw as not current stays so for the route.
 */
export function routeWarnings(parts: readonly unknown[]): RouteWarnings {
  const read = parts.map(partWarnings);
  const unchecked = read.find((p) => !p.checked);
  if (unchecked && !unchecked.checked) {
    return unchecked;
  }
  const checked = read as Checked[];
  if (checked.length === 0) {
    return { checked: false, reason: NOT_LISTED };
  }
  const warnings = new Map<string, RouteWarning>();
  const sources = new Map<string, WarningSource>();
  for (const part of checked) {
    part.warnings.forEach((w) => warnings.has(w.key) || warnings.set(w.key, w));
    for (const s of part.sources) {
      const seen = sources.get(s.sourceId);
      if (!seen || (seen.state === "current" && s.state !== "current")) {
        sources.set(s.sourceId, s);
      }
    }
  }
  const served = [...sources.values()];
  return {
    checked: true,
    warnings: [...warnings.values()],
    sources: served,
    notice: checked.find((p) => p.notice !== "")?.notice ?? "",
    ...(served.some((s) => s.state === "current") ? {} : { reason: NOT_CURRENT })
  };
}
