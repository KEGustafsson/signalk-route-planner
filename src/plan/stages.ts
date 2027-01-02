import type { LonLat } from "../foundation/geo";
import type { PlanningApiV1, SessionParams, SessionResult, Verdict } from "../oracle/contract";
import type { PassRule } from "../search/passes";
import type { HarbourAllowance } from "./handover";
import type { LineMemo } from "./line-base";
import { CHOICE_MARGIN, replaces, termsOf } from "./choice";
import { eased, easedAcross } from "./joint";
import { secondLook } from "./second-look";
import type { Main, MainFound } from "./narrows";
import { mainSearch } from "./narrows";
import { slack } from "./lines-way";
import type { PlanOptions } from "./options";
import { joined, same } from "./proof";
import { haversine } from "../foundation/geo";
import type { SearchOutcome } from "./search";
import { searchRoute, WORK_LIMIT } from "./search";

/**
 * The stages of one plan (plan §4.1, harbour stage). The main search runs at the request's
 * corridor. When it cannot join the start or the destination, because the end lies in a
 * harbour narrower than that corridor, a harbour stage plans that end out to free water at
 * the narrow `harbourXte` corridor, in a session of its own, and the main search runs again
 * between the handover points. The main search plans narrows (`narrows.ts`) at that corridor
 * too. Each part is proved at its own corridor (`proof.ts`).
 */

export interface Part {
  kind: "harbour" | "route" | "narrows";
  /**
   * A narrows part (`narrows.ts`) passes only at the harbour corridor, inside the route. For a
   * harbour part: the end it leaves from or arrives at.
   */
  end?: "start" | "end";
  coordinates: LonLat[];
  /** The cross-track limit the part was searched at and is proved at; absent: the default. */
  xteLimit?: number;
  /** Set when no route passed and the lowest risk-weighted one alone takes this part: why none did. */
  fallback?: string;
  /** The inner point of the part's berth leg, from or to the end point. */
  berth?: LonLat;
  /** Time the boat waits at the part's first point before it, ms: a wait en route (`waits.ts`). */
  wait?: number;
}

export type Staged =
  | {
      ok: true;
      parts: Part[];
      direct: Verdict;
      work: number;
      squares: number;
      /** Some of the route is the fairway stage's way along the charted lines (`credited`). */
      alongLines?: true;
    }
  | { ok: false; refusal: Extract<SearchOutcome, { ok: false }>; direct: Verdict; work: number }
  | { ok: false; status: number; error: string };

export interface Stage {
  api: PlanningApiV1;
  params: SessionParams;
  signal: AbortSignal;
  opts: PlanOptions;
  rule: PassRule;
  fallback: boolean;
  /** Work kept from the passes that draw a found route tighter (`Budget.reserve`); absent, none. */
  reserve?: number;
  /** The plan's line bases (`LineMemo`), shared by its fairway stages; absent, each its own. */
  lines?: LineMemo;
  /** The plan's harbour allowance, shared by its searches; absent, each search its own. */
  harbour?: HarbourAllowance;
}

/**
 * The work of one plan's stages (plan §4.1 step 18, decided 2026-12-07). The searches may spend
 * all of `maxWork` and refuse at it; the passes that draw a found route tighter stop `reserve`
 * short of it, which the optional passes after the route is found keep: the second look and the
 * shorter route (`shorter.ts`). An optional pass never refuses: one that runs out of work is
 * dropped, and the route it set out to improve stands, proved as every route is.
 */
export interface Budget {
  maxWork: number;
  reserve: number;
}

/** The plan's budget: `maxWork`, `optionalShare` of it kept for the optional passes. */
export const budgetOf = (opts: PlanOptions): Budget => ({
  maxWork: opts.maxWork,
  reserve: Math.max(0, Math.min(1, opts.optionalShare)) * opts.maxWork
});

/** `alongLines` of `o`, for a result built from it. */
const lined = (o: { alongLines?: true }): { alongLines?: true } =>
  o.alongLines ? { alongLines: true } : {};

/**
 * The lines' way that may stand in place of a refusal for `reason`: none for want of work, which
 * answers the plan (invariant 5: a search that hit its work limit answers with the reason, never
 * a route), else `lines`. Every refusal the lines' way replaces in the stages goes through here.
 */
const linesInPlace = <T>(reason: string, lines: T | undefined): T | undefined =>
  reason === WORK_LIMIT ? undefined : lines;

/** The lines' way a refusal carries, marked as kept to the lines; none when it may not stand. */
const linesOf = (o: Refusal): MainFound | undefined => {
  const way = linesInPlace(o.reason, o.lines);
  return way && { ...way, alongLines: true };
};

type Refusal = Extract<Main, { ok: false }>;

/** The parts of a main search's route: its narrows and the rest, or one route part. */
export const mainParts = (o: MainFound, xteLimit?: number): Part[] =>
  o.parts ?? [routePart(o, xteLimit)];

const routePart = (o: Extract<SearchOutcome, { ok: true }>, xteLimit?: number): Part => ({
  kind: "route",
  coordinates: o.coordinates,
  ...(xteLimit !== undefined && { xteLimit }),
  ...(o.fallback !== undefined && { fallback: o.fallback })
});

/** Handovers a harbour stage tries, most on the way first. */
const MAX_HANDOVERS = 3;

type HarbourFound =
  | {
      found: Extract<SearchOutcome, { ok: true }>;
      handover: LonLat;
      work: number;
      squares: number;
    }
  | { refused: string; work: number; squares: number };

/**
 * The harbour stage at one end: a route from `point` to the first handover it reaches, every
 * handover tried strictly before any with the fallback, so a fallback way to the first never
 * stands where a passing way to the next exists.
 */
function harbourStage(
  st: Stage,
  end: "start" | "end",
  point: LonLat,
  candidates: LonLat[],
  budget: number
) {
  const opts = { ...st.opts, maxWork: budget };
  return st.api.session<HarbourFound>(
    { ...st.params, xteLimit: st.opts.harbourXte },
    st.signal,
    async (s) => {
      // Each handover in a small region of its own: it bounds what a fallback search crosses.
      const search = { ...opts, minMargin: opts.harbourMargin, harbourMetres: 0 };
      const tried = candidates.slice(0, MAX_HANDOVERS);
      // Why each handover's strict search found none: the fallback pass starts from it.
      const strict: string[] = [];
      let reason = "no handover";
      // Every handover tried counts its squares, the ones that found no way included.
      let squares = 0;
      for (const pass of st.fallback ? [false, true] : [false]) {
        for (const [k, h] of tried.entries()) {
          const [a, b]: [LonLat, LonLat] = end === "start" ? [point, h] : [h, point];
          const how = pass ? { after: strict[k] ?? reason } : false;
          const o = await searchRoute(s, a, b, search, st.rule, how, opts.berthMetres);
          squares += o.squares;
          if (o.ok) {
            return { found: o, handover: h, work: s.work(), squares };
          }
          strict[k] = pass ? (strict[k] ?? o.reason) : o.reason;
          reason = o.reason;
          if (o.reason === WORK_LIMIT) {
            return { refused: reason, work: s.work(), squares };
          }
        }
      }
      return { refused: reason, work: s.work(), squares };
    }
  );
}

function harbourPart(end: "start" | "end", o: Extract<SearchOutcome, { ok: true }>, xte: number) {
  const berth = end === "start" ? o.berths?.start : o.berths?.end;
  return {
    kind: "harbour" as const,
    end,
    coordinates: o.coordinates,
    xteLimit: xte,
    ...(o.fallback !== undefined && { fallback: o.fallback }),
    ...(berth && { berth })
  };
}

type Refused = Extract<SearchOutcome, { ok: false }>;
type Ends = Partial<Record<"start" | "end", { part: Part; handover: LonLat }>>;

/** The harbour stage at each end the main search could not join (`o.stuck`). */
async function harbours(
  st: Stage,
  o: Refused,
  stuck: NonNullable<Refused["stuck"]>,
  points: [LonLat, LonLat]
): Promise<{ ends: Ends; work: number; squares: number } | Exclude<Staged, { ok: true }>> {
  const [from, to] = points;
  let work = o.work;
  let squares = o.squares;
  const ends: Ends = {};
  for (const end of ["start", "end"] as const) {
    const candidates = stuck[end];
    if (!candidates) {
      continue;
    }
    // Every stage draws on the plan's one budget, `maxWork`.
    const h = await harbourStage(
      st,
      end,
      end === "start" ? from : to,
      candidates,
      st.opts.maxWork - work
    );
    if (!h.ok) {
      return h;
    }
    work += h.value.work;
    squares += h.value.squares;
    if ("refused" in h.value) {
      const what = end === "start" ? "start" : "destination";
      // Out of work, the plan says so as every stage does; no way out says where.
      const reason = /work limit/.test(h.value.refused)
        ? WORK_LIMIT
        : `${o.reason}; the harbour stage found no way out from the ${what} at xte ${st.opts.harbourXte} m: ${h.value.refused}`;
      return { ok: false, refusal: { ...o, reason, work, squares }, direct: o.direct, work };
    }
    ends[end] = {
      part: harbourPart(end, h.value.found, st.opts.harbourXte),
      handover: h.value.handover
    };
  }
  return { ends, work, squares };
}

/**
 * When a harbour stage finds no way out, not for want of work, and the request asked for
 * `fallback`: the whole route in fallback, its risky legs marked, on the work that is left, at
 * the request's corridor with no harbour stage; else the harbour refusal.
 */
async function lastResort(
  st: Stage,
  ends: [LonLat, LonLat],
  refused: Extract<Staged, { refusal: unknown }>,
  xteLimit?: number
): Promise<Staged> {
  const left = st.opts.maxWork - refused.work;
  if (left <= 0) {
    return { ...refused, refusal: { ...refused.refusal, reason: WORK_LIMIT } };
  }
  // At the request's corridor, not the harbour corridor the first search used: a fallback search
  // of the whole region at xte 0 queried every 10 m square, 35 M work against 6 M on the Miami
  // Beach Marina trial (2026-12-07).
  const opts = { ...st.opts, harbourMetres: 0, maxWork: left };
  const whole = await st.api.session(st.params, st.signal, (s) =>
    searchRoute(s, ends[0], ends[1], opts, st.rule, st.fallback)
  );
  if (!whole.ok) {
    return whole;
  }
  const o = whole.value;
  if (!o.ok) {
    // Its work counts, and so does its running out of it: the harbour refusal otherwise.
    const work = refused.work + o.work;
    const reason = o.reason === WORK_LIMIT ? WORK_LIMIT : refused.refusal.reason;
    const squares = refused.refusal.squares + o.squares;
    return { ...refused, refusal: { ...refused.refusal, reason, work, squares }, work };
  }
  return {
    ok: true,
    parts: mainParts(o, xteLimit),
    direct: refused.direct,
    work: refused.work + o.work,
    // Every stage's squares: the first search's, the harbour stages' and this one's.
    squares: refused.refusal.squares + o.squares
  };
}

/**
 * The route between `from` and `to` (`stagesOnce`), its ends looked at again
 * (`second-look.ts`).
 */
export async function stages(
  st: Stage,
  from: LonLat,
  to: LonLat,
  xteLimit?: number
): Promise<Staged> {
  const budget = budgetOf(st.opts);
  const found = await stagesOnce({ ...st, reserve: budget.reserve }, from, to, xteLimit);
  // The look compares by length and narrow water: a route priced by risk or by lines has a price
  // the parts do not carry, so it is not looked at again.
  if (st.opts.riskWeight > 0 || st.opts.preferLines) {
    return found;
  }
  // A look is itself optional: it keeps nothing back, and spends none of the plan's harbour
  // allowance, which the strict searches after it still need; each of its searches has one of its
  // own, on the look's work (CodeRabbit on PR #58).
  const { harbour: _plans, ...look } = st;
  return secondLook(
    found,
    (a, b, maxWork) =>
      stagesOnce({ ...look, reserve: 0, opts: { ...st.opts, maxWork } }, a, b, xteLimit),
    {
      maxWork: budget.maxWork,
      ...termsOf(st.opts),
      ease: (parts, at, maxWork) => easedAcross(st, parts, at, maxWork)
    }
  );
}

/**
 * The main search, then harbour stages for the ends it could not join, then the main again.
 * Where the main search had the lines' way in hand (`Main.lines`), the stages look only for a
 * shorter way, and the lines' way stands when they find none or refuse.
 */
async function stagesOnce(st: Stage, from: LonLat, to: LonLat, xteLimit?: number): Promise<Staged> {
  const run: Run = (a, b, opts) => mainSearch(st, [a, b], opts, xteLimit);
  const first = await run(from, to, {});
  if (!first.ok) {
    return first;
  }
  const o = first.value;
  if (o.ok) {
    return {
      ok: true,
      parts: mainParts(o, xteLimit),
      direct: o.direct,
      ...lined(o),
      work: o.work,
      squares: o.squares
    };
  }
  if (!o.stuck) {
    return { ok: false, refusal: o, direct: o.direct, work: o.work };
  }
  const { lines, ...refused } = o;
  const h = await harbours(st, refused, o.stuck, [from, to]);
  if ("error" in h) {
    return h;
  }
  const along = (work: number): Staged => ({
    ok: true,
    parts: mainParts(lines as MainFound, xteLimit),
    direct: o.direct,
    alongLines: true,
    work,
    squares: (lines as MainFound).squares
  });
  // The lines' way in place of a stage's refusal, never of one for want of work.
  const orAlong = (r: Extract<Staged, { refusal: unknown }>): Staged =>
    linesInPlace(r.refusal.reason, lines) ? along(r.work) : r;
  if (!("ends" in h)) {
    if (lines) {
      return orAlong(h);
    }
    // A harbour stage cut short may have missed a way out: the limit, never a fallback.
    const cut = h.refusal.reason === WORK_LIMIT;
    return st.fallback && !cut ? lastResort(st, [from, to], h, xteLimit) : h;
  }
  const bounds = lines && boundsOf(st, lines, xteLimit);
  const b = await between(st, refused, h, [from, to], xteLimit, run, bounds);
  if (!lines || "error" in b) {
    return b;
  }
  if (!b.ok) {
    return orAlong(b);
  }
  // The harbour's way takes the lines' way's place only when it passes and costs less, within
  // the slack the lines' way leaves a way off them (`choice.ts`).
  const harbour = { parts: b.parts, slack: slack(st) };
  const held = { parts: mainParts(lines, xteLimit) };
  return replaces(harbour, held, termsOf(st.opts), CHOICE_MARGIN) ? b : along(b.work);
}

/**
 * With the lines' way in hand, what a way with harbour parts stands against: `length`, the lines'
 * way's length times its slack, the longest that stands; `own`, its own length, which a way found
 * by length alone must be under (`SearchLimits.byLength`).
 */
interface Bounds {
  length: number;
  own: number;
}

function boundsOf(st: Stage, lines: MainFound, xteLimit: number | undefined): Bounds {
  const own = lengthOf(joined(mainParts(lines, xteLimit)));
  return { length: slack(st) * own, own };
}

/**
 * The bounds the search between the handovers keeps to, in one place so that the mode's bound and
 * the bound by length alone cannot part: the stage's own (a tighter reach's, `now.ts`) and the
 * lines' way's, each less the harbour parts' `harbours` metres. They bound the whole route; a
 * way between that keeps to them only alone could miss a reach by the harbour parts while a
 * shorter way fits (CodeRabbit on PR #48, 2026-12-08).
 */
function innerBounds(
  opts: Pick<PlanOptions, "lengthBound" | "plainBound">,
  bounds: Bounds | undefined,
  harbours: number
): Pick<PlanOptions, "lengthBound" | "plainBound"> {
  const search = Math.min(opts.lengthBound ?? Infinity, bounds?.length ?? Infinity);
  const plain = Math.min(opts.plainBound ?? opts.lengthBound ?? Infinity, bounds?.own ?? Infinity);
  const less = (bound: number): number => Math.max(0, bound - harbours);
  return {
    ...(Number.isFinite(search) && { lengthBound: less(search) }),
    ...(Number.isFinite(plain) && { plainBound: less(plain) })
  };
}

type Run = (a: LonLat, b: LonLat, opts: Partial<PlanOptions>) => Promise<SessionResult<Main>>;

const lengthOf = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((sum, p, i) => sum + haversine(c[i] as LonLat, p), 0);

/** After the harbour stages: the main search between their handovers, within the one budget. */
async function between(
  st: Stage,
  o: Refused,
  h: { ends: Ends; work: number; squares: number },
  points: [LonLat, LonLat],
  xteLimit: number | undefined,
  run: Run,
  bounds?: Bounds
): Promise<Staged> {
  const [from, to] = points;
  let work = h.work;
  const limit = (): Staged => ({
    ok: false,
    refusal: { ...o, reason: WORK_LIMIT, work },
    direct: o.direct,
    work
  });
  if (work >= st.opts.maxWork) {
    return limit();
  }
  const a = h.ends.start?.handover ?? from;
  const b = h.ends.end?.handover ?? to;
  const harbourParts = (route: Part[]): Part[] => [
    ...(h.ends.start ? [h.ends.start.part] : []),
    ...route,
    ...(h.ends.end ? [h.ends.end.part] : [])
  ];
  // Both ends hand over at the same point: the harbour parts meet there, with no route between.
  if (h.ends.start && h.ends.end && same(a, b)) {
    return { ok: true, parts: harbourParts([]), direct: o.direct, work, squares: h.squares };
  }
  const harbours = harbourParts([]).reduce((sum, p) => sum + lengthOf(p.coordinates), 0);
  const inner = await run(a, b, {
    maxWork: st.opts.maxWork - work,
    ...innerBounds(st.opts, bounds, harbours)
  });
  if (!inner.ok) {
    return inner;
  }
  work += inner.value.work;
  // Stuck at a handover with the lines' way in hand, that way between: as the main search's
  // stands when a harbour stage refuses (`stagesOnce`), proved with the rest (invariant 1).
  const v = inner.value;
  const found = v.ok ? v : linesOf(v);
  if (!found) {
    return { ok: false, refusal: { ...(v as Refusal), work }, direct: o.direct, work };
  }
  // Every stage draws on the one budget: the plan answers with the limit once it is spent.
  if (work >= st.opts.maxWork) {
    return limit();
  }
  // The harbour parts and the route between them meet at the handovers: eased there, a drawing
  // pass, on the work short of the reserve (`Budget`), refusing nothing.
  const drawing = Math.max(0, st.opts.maxWork - (st.reserve ?? 0) - work);
  const easedParts = await eased(st, harbourParts(mainParts(found, xteLimit)), drawing);
  if (!easedParts.ok) {
    return easedParts;
  }
  work += easedParts.value.work;
  const { parts } = easedParts.value;
  return {
    ok: true,
    parts,
    direct: o.direct,
    ...lined(found),
    work,
    squares: h.squares + inner.value.squares
  };
}
