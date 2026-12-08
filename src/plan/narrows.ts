import type { LonLat } from "../foundation/geo";
import type { SessionResult, Verdict } from "../oracle/contract";
import { crossable } from "../search/fallback";
import { strictMode } from "./modes";
import type { PlanOptions } from "./options";
import type { SearchOutcome } from "./search";
import { haversine } from "../foundation/geo";
import type { Session } from "../oracle/contract";
import { pull } from "../search/pull";
import type { PassRule } from "../search/passes";
import { passes } from "../search/passes";
import { bandAroundTurns, bandShortest } from "../search/band";
import { settledCheck } from "../search/field";
import { strictRule, tautWithin } from "../search/taut";
import { fairwayRoute, LINE_GRAPHS } from "./fairway";
import { LineMemo } from "./line-base";
import { BY_LENGTH, CHOICE_MARGIN, replaces, termsOf } from "./choice";
import { earnedNarrows } from "./narrow-gain";
import { joined } from "./proof";
import { checkLeg, searchRoute, tooLongForOneLeg, WORK_LIMIT } from "./search";
import type { Part, Stage } from "./stages";

/**
 * Narrows (plan §4.1 step 14): a sound or a fairway narrower than the request's corridor. The
 * main search runs strictly at the harbour corridor (`harbourXte`), and water only that
 * corridor passes, not the request's, costs `narrowWeight` more per metre
 * (`search/narrow.ts`): the route keeps the request's corridor wherever the way round costs
 * less, and crosses narrow water where it is the way. Its legs the request's corridor passes
 * are `route` parts at that corridor, the others `narrows` parts at the harbour corridor; each
 * part is proved at its own corridor (`proof.ts`).
 */

/** A main search's outcome; a route through narrows carries its parts. */
type Found = Extract<SearchOutcome, { ok: true }>;
/** `alongLines`: the way is the fairway stage's, along the charted lines (`credited`). */
export type MainFound = Found & { parts?: Part[]; alongLines?: true };
/**
 * A refusal only stuck at an end (`stuck`) with the way along the lines in hand carries that way,
 * drawn as a found route is (`lines`): the harbour stage decides whether a way through the
 * harbour is shorter (`stages.ts`).
 */
export type Main = MainFound | (Extract<SearchOutcome, { ok: false }> & { lines?: MainFound });

/** The request's corridor less the harbour corridor, metres. */
const wideMargin = (st: Stage, xteLimit: number | undefined): number =>
  (xteLimit ?? st.api.defaults().xteLimit) - st.opts.harbourXte;

/**
 * Whether narrows apply: on, the shortest route (a risk cost asks for room, which a narrow
 * corridor gives away), and the request's corridor wider than the harbour corridor.
 */
export function narrowsOn(st: Stage, xteLimit: number | undefined): boolean {
  return st.opts.narrows && st.opts.riskWeight === 0 && wideMargin(st, xteLimit) > 0;
}

/** Consecutive legs grouped by whether the request's corridor passes them, as parts. */
export function narrowParts(
  route: readonly LonLat[],
  wide: readonly boolean[],
  xteLimit: number | undefined,
  harbourXte: number,
  fallback?: string
): Part[] {
  const parts: Part[] = [];
  let k = 0;
  while (k < wide.length) {
    let j = k;
    while (j + 1 < wide.length && wide[j + 1] === wide[k]) {
      j++;
    }
    const coordinates = route.slice(k, j + 2);
    const part: Part = wide[k]
      ? { kind: "route", coordinates, ...(xteLimit !== undefined && { xteLimit }) }
      : { kind: "narrows", coordinates, xteLimit: harbourXte };
    parts.push(fallback === undefined ? part : { ...part, fallback });
    k = j + 1;
  }
  return parts;
}

/**
 * Each leg of `route` checked at the request's corridor, and the direct line there. A leg of a
 * fallback route that crosses water the fallback may cross holds there too: only what closes it
 * (land, no chart, a hard rule) keeps it to the harbour corridor.
 */
function atRequestCorridor(
  st: Stage,
  route: readonly LonLat[],
  ends: [LonLat, LonLat],
  fallback: boolean
): Promise<SessionResult<{ wide: boolean[]; direct: Verdict; work: number }>> {
  const joins = strictMode(st.rule).joins;
  const holds = (v: Verdict): boolean => joins(v) || (fallback && crossable(v));
  return st.api.session(st.params, st.signal, (s) => {
    const wide = route.slice(1).map((b, i) => holds(checkLeg(s, route[i] as LonLat, b)));
    return Promise.resolve({ wide, direct: checkLeg(s, ends[0], ends[1]), work: s.work() });
  });
}

/**
 * With preference lines, the way along the lines replaces a strict route the search found only
 * when it is shorter by more than this share: within it the search's route stands, kept to
 * starboard of a two-way line as preference lines keep it, where the lines' own way runs on them.
 * Without them the shorter stands.
 */
const FAIRWAY_GAIN = 0.1;

/**
 * How far from the lines an end of the way along them may lie, metres: an end out of a harbour
 * or off a fairway is joined to the nearest points of the lines within it, each joining leg
 * checked as every other leg is, so one crossing land is not taken.
 */
const LINE_REACH = 2000;

/**
 * A leg's check for the strict passes here, which read no more of a verdict than whether
 * `rule` passes it: settled on the session's raster where that says (`search/field.ts`), else
 * the route check's. A leg too long to check as one is `checkLeg`'s, never the raster's.
 */
export function settled(s: Session, rule: PassRule): (p: LonLat, q: LonLat) => Verdict {
  const exact = (p: LonLat, q: LonLat): Verdict => checkLeg(s, p, q);
  const field = settledCheck(s, rule, exact);
  return (p, q) => (tooLongForOneLeg(s, p, q) ? exact(p, q) : field(p, q));
}

const lengthOf = (c: readonly LonLat[]): number =>
  c.slice(1).reduce((sum, p, i) => sum + haversine(c[i] as LonLat, p), 0);

/**
 * The way along the charted lines (`fairway.ts`), every leg passing, pulled straight and its
 * corners cut as far as the water lets it (`search/taut.ts`): a swept fairway narrower than the
 * search's squares. None when no lines join the ends, no way along them passes, or the work ran
 * out.
 */
async function fairwayCandidate(
  s: Session,
  ends: [LonLat, LonLat],
  c: { st: Stage; maxWork: number }
): Promise<LonLat[] | undefined> {
  const exhausted = (): boolean => s.work() >= c.maxWork;
  const lines = c.st.lines ?? new LineMemo();
  // Each graph of the lines in turn (`LINE_GRAPHS`): the shortest way along the lines is not
  // always the shortest once drawn, since the band the route is refined in later (`refined`)
  // follows the way it is given, so a way an earlier graph gives stays as it was.
  let f: LonLat[] | undefined;
  for (const how of LINE_GRAPHS) {
    f = fairwayRoute(s, ends, {
      rule: c.st.rule,
      draft: c.st.opts.preferDraft,
      reach: Math.max(c.st.opts.accessMetres, LINE_REACH),
      exhausted,
      ...how,
      lines
    });
    if (f || exhausted()) {
      break;
    }
  }
  if (!f || exhausted()) {
    return undefined;
  }
  const check = settled(s, c.st.rule);
  const pulled = await pull(f, check, { exhausted, pause: () => s.pause() }, c.st.rule);
  // The lines turn where they meet: their corners cut, as far as the water lets the route.
  return pulled === "work"
    ? f
    : tautWithin(pulled, check, { session: s, maxWork: c.maxWork }, strictRule(c.st.rule));
}

/**
 * How much longer than the lines' way the search's may be and still stand: not at all, the
 * shorter stands, but with preference lines FAIRWAY_GAIN, so a route kept to starboard of a
 * two-way line stays where the lines' own way runs on it.
 */
export const slack = (st: Stage): number => (st.opts.preferLines ? 1 / (1 - FAIRWAY_GAIN) : 1);

/**
 * The search's outcome, or the way along the lines when that is in hand and the search found
 * none for a reason other than its work limit, only a fallback, or a way the lines' way replaces
 * (`choice.ts`: longer than it, over its `slack`, by more than CHOICE_MARGIN). A search cut short by the work limit refuses the plan (invariant 5).
 * A search stuck only at an end keeps its refusal with the lines' way beside it (`lines`): a
 * harbour stage may find a shorter way, and `stagesOnce` keeps the cheaper.
 */
function shorter(
  o: SearchOutcome,
  f: LonLat[] | undefined,
  c: { slack: number; work: number }
): SearchOutcome & { lines?: LonLat[]; alongLines?: true } {
  const work = c.work;
  if (f === undefined) {
    return { ...o, work };
  }
  const { direct, squares } = o;
  const lines = {
    ok: true as const,
    coordinates: f,
    direct,
    squares,
    work,
    alongLines: true as const
  };
  if (o.ok) {
    // Both raw: one part at the harbour corridor each, priced by length alone.
    const search = {
      parts: [{ kind: "route" as const, coordinates: o.coordinates }],
      slack: c.slack,
      fallback: o.fallback !== undefined
    };
    const along = { parts: [{ kind: "route" as const, coordinates: f }] };
    return replaces(along, search, BY_LENGTH, CHOICE_MARGIN) ? lines : { ...o, work };
  }
  if (o.reason === WORK_LIMIT) {
    return { ...o, work };
  }
  return o.stuck ? { ...o, work, lines: f } : lines;
}

/**
 * A strict route made shorter on grids along it (`search/band.ts`), each way pulled and drawn
 * tight: first a band along the whole route, which finds the way round an islet the search's
 * squares led it past, then a fine grid round its turns, which finds a gap narrower than the
 * band's grid. Each is kept only when it is shorter and every leg passes in `s`, at its corridor;
 * each runs on half the work left, the route as it was when that runs out.
 */
async function refined(
  s: Session,
  route: LonLat[],
  c: { rule: PassRule; maxWork: number }
): Promise<LonLat[]> {
  const { rule } = c;
  const check = settled(s, rule);
  let best = route;
  for (const search of [bandShortest, bandAroundTurns]) {
    if (best.length < 3) {
      break;
    }
    const stop = s.work() + (c.maxWork - s.work()) / 2;
    const exhausted = (): boolean => s.work() >= stop;
    const band = await search(best, check, { exhausted, pause: () => s.pause() }, rule);
    if (!band) {
      break;
    }
    const limits = { exhausted: () => s.work() >= c.maxWork, pause: () => s.pause() };
    const pulled = await pull(band, check, limits, rule);
    const tight =
      pulled === "work"
        ? band
        : await tautWithin(pulled, check, { session: s, maxWork: c.maxWork }, strictRule(rule));
    // Kept only when it is shorter and the route check itself passes every leg of it.
    const holds = (): boolean =>
      tight.slice(1).every((q, i) => passes(checkLeg(s, tight[i] as LonLat, q), rule));
    if (lengthOf(tight) < lengthOf(best) && holds()) {
      best = tight;
    }
  }
  return best;
}

/**
 * The main search from `a` to `b`, with narrows where they apply; `opts` over the stage's, its
 * `maxWork` the work this search may do in all. It runs at the harbour corridor, with the
 * fallback when one is asked for: every square and leg the request's corridor passes, the
 * narrow one passes too, so a search there has nothing to add. An end the harbour corridor
 * cannot join goes to its harbour stage from the free water the search names near it
 * (`stuck`); a refusal is the request corridor's direct line with the narrow search's reason.
 */
export async function mainSearch(
  st: Stage,
  ends: [LonLat, LonLat],
  opts: Partial<PlanOptions>,
  xteLimit: number | undefined
): Promise<SessionResult<Main>> {
  if (!narrowsOn(st, xteLimit)) {
    return st.api.session(st.params, st.signal, (s) =>
      searchRoute(s, ends[0], ends[1], { ...st.opts, ...opts }, st.rule, st.fallback)
    );
  }
  const budget = opts.maxWork ?? st.opts.maxWork;
  const search = { ...st.opts, ...opts, wideMargin: wideMargin(st, xteLimit) };
  const params = { ...st.params, xteLimit: st.opts.harbourXte };
  // The way along the lines first, then the search, in one session at the harbour corridor:
  // with the lines' way in hand, or a stage's bound, the search looks only for a way that could
  // stand against it, no longer than its length times its slack, and for no fallback, which the
  // lines' way, strict, would stand against.
  const narrow = await st.api.session(params, st.signal, async (s) => {
    const f = await fairwayCandidate(s, ends, { st, maxWork: budget });
    const bound = Math.min(search.lengthBound ?? Infinity, f ? slack(st) * lengthOf(f) : Infinity);
    const bounded = Number.isFinite(bound);
    // A way found by length alone, without the preference that earns the slack, must be shorter
    // than the lines' way itself (`SearchLimits.byLength`).
    const plain = Math.min(
      search.plainBound ?? search.lengthBound ?? Infinity,
      f ? lengthOf(f) : Infinity
    );
    const o = await searchRoute(
      s,
      ends[0],
      ends[1],
      { ...search, ...(bounded && { lengthBound: bound, plainBound: plain }) },
      st.rule,
      st.fallback && !bounded
    );
    const chosen = shorter(o, f, { slack: slack(st), work: s.work() });
    return { ...chosen, rival: rivalOf(st, o, f, chosen, search.lengthBound) };
  });
  if (!narrow.ok) {
    return narrow;
  }
  const { lines, rival, ...n } = narrow.value;
  if (n.ok || !lines) {
    const first = await finished(st, n, ends, xteLimit, budget);
    return rival && first.ok && first.value.ok
      ? finishedRival(st, first.value, rival, { ends, xteLimit, budget })
      : first;
  }
  // Stuck at an end with the lines' way in hand: that way drawn as a found route is, beside the
  // refusal, for the harbour stage to beat.
  const way = {
    ok: true as const,
    coordinates: lines,
    direct: n.direct,
    squares: n.squares,
    alongLines: true as const
  };
  const drawn = await finished(st, { ...way, work: n.work }, ends, xteLimit, budget);
  if (!drawn.ok || !drawn.value.ok) {
    return drawn;
  }
  const d = drawn.value;
  return { ok: true, value: { ...n, direct: d.direct, work: d.work, lines: d } };
}

/**
 * How much shorter drawing makes a way, at most, as a share of its raw length: the 100 m band
 * and the fine band took Parainen–Nauvo's 21.8 km narrows part 1.3 % shorter, Helsinki's 8.6 km
 * route 1.3 %. A raw way longer than the other by more than this is not drawn to compare.
 */
export const DRAW_GAIN = 0.02;

/**
 * The raw way `shorter` did not choose, when both are strict, the route is drawn (no preference
 * lines), and it is no longer than the chosen by DRAW_GAIN, nor than the stage's bound: drawn,
 * it may be the shorter (`finishedRival`).
 */
export function rivalOf(
  st: Stage,
  o: SearchOutcome,
  f: LonLat[] | undefined,
  chosen: SearchOutcome & { alongLines?: true },
  bound: number | undefined
): Found | undefined {
  if (!o.ok || o.fallback !== undefined || !f || !chosen.ok || st.opts.preferLines) {
    return undefined;
  }
  const lineWay = { ...o, coordinates: f, alongLines: true as const };
  const rival = chosen.alongLines ? o : lineWay;
  const length = lengthOf(rival.coordinates);
  const near = length <= (1 + DRAW_GAIN) * lengthOf(chosen.coordinates);
  return near && length < (bound ?? Infinity) ? rival : undefined;
}

/** A drawn way's parts: its own, or one route part. */
const partsOf = (m: MainFound): Part[] =>
  m.parts ?? [{ kind: "route", coordinates: m.coordinates }];

/**
 * The drawn way `first` against `rival` drawn on the work left: the rival only when it takes the
 * first's place (`choice.ts`, the plan's price, by CHOICE_MARGIN). Both drawings' work counts.
 */
async function finishedRival(
  st: Stage,
  first: MainFound,
  rival: Found,
  c: { ends: [LonLat, LonLat]; xteLimit: number | undefined; budget: number }
): Promise<SessionResult<Main>> {
  const other = await finished(st, { ...rival, work: first.work }, c.ends, c.xteLimit, c.budget);
  if (!other.ok || !other.value.ok) {
    return other.ok ? { ok: true, value: { ...first, work: other.value.work } } : other;
  }
  const drawn = other.value;
  const t = termsOf(st.opts);
  const takes = replaces({ parts: partsOf(drawn) }, { parts: partsOf(first) }, t, CHOICE_MARGIN);
  return { ok: true, value: takes ? drawn : { ...first, work: drawn.work } };
}

/**
 * The search's outcome at the request's corridor: a route split into its parts there
 * (`withParts`), a refusal with the request corridor's direct line.
 */
async function finished(
  st: Stage,
  n: SearchOutcome,
  ends: [LonLat, LonLat],
  xteLimit: number | undefined,
  budget: number
): Promise<SessionResult<Main>> {
  const route = n.ok ? n.coordinates : ends;
  const split = await atRequestCorridor(st, route, ends, n.ok && n.fallback !== undefined);
  if (!split.ok) {
    return split;
  }
  const { direct } = split.value;
  const work = n.work + split.value.work;
  if (!n.ok) {
    return { ok: true, value: { ...n, direct, work } };
  }
  return withParts(st, { ...n, direct, work }, split.value.wide, xteLimit, budget);
}

/**
 * The narrow search's route in its parts (`narrowParts`), a strict route's `route` parts pulled
 * straight at the request's corridor unless it keeps to lines; one `route` part is the route as
 * it is, without parts.
 */
async function withParts(
  st: Stage,
  n: Found,
  wide: boolean[],
  xteLimit: number | undefined,
  budget: number
): Promise<SessionResult<Main>> {
  const parts = narrowParts(n.coordinates, wide, xteLimit, st.opts.harbourXte, n.fallback);
  let final = parts;
  let work = n.work;
  // Drawing never takes the work kept for the optional passes after the route (`Budget`).
  const drawing = budget - (st.reserve ?? 0);
  // A fallback route keeps its own pulling, and a route kept to lines its price for them.
  const drawn = n.fallback === undefined && !st.opts.preferLines;
  if (drawn && parts.some((p) => p.coordinates.length > 2)) {
    const straight = await straightened(st, parts, Math.max(0, drawing - work));
    if (!straight.ok) {
      return straight;
    }
    final = straight.value.parts;
    work += straight.value.work;
  }
  // Each passage then earns its place on the route drawn, or gives way to the way round it.
  if (drawn && final.some((p) => p.kind === "narrows")) {
    const earned = await earnedParts(st, final, xteLimit, Math.max(0, drawing - work));
    if (!earned.ok) {
      return earned;
    }
    final = earned.value.parts;
    work += earned.value.work;
  }
  const value = { ...n, coordinates: joined(final), work };
  const one = final.length === 1 && final[0]?.kind === "route";
  return { ok: true, value: one ? value : { ...value, parts: final } };
}

/**
 * Each part drawn as short as its own corridor lets it: a `route` part pulled straight at the
 * request's corridor (`search/pull.ts`), since priced by squares the search's route keeps short
 * legs along the edge of narrow water, which a leg the request's corridor passes needs not; then
 * every part refined in a band along it (`refined`), a `narrows` part at the harbour corridor. A
 * part's ends stay, where it meets the next.
 */
async function straightened(
  st: Stage,
  parts: Part[],
  budget: number
): Promise<SessionResult<{ parts: Part[]; work: number }>> {
  const wide = await st.api.session(st.params, st.signal, async (s) => ({
    parts: await shortenParts(s, parts, "route", { st, budget }),
    work: s.work()
  }));
  if (!wide.ok || !wide.value.parts.some((p) => p.kind === "narrows" && p.coordinates.length > 2)) {
    return wide;
  }
  const narrow = await st.api.session(
    { ...st.params, xteLimit: st.opts.harbourXte },
    st.signal,
    async (s) => ({
      parts: await shortenParts(s, wide.value.parts, "narrows", {
        st,
        budget: budget - wide.value.work
      }),
      work: s.work()
    })
  );
  return narrow.ok
    ? { ok: true, value: { parts: narrow.value.parts, work: wide.value.work + narrow.value.work } }
    : narrow;
}

/** The parts of `kind`, each shortened in `s`, at their corridor; the others as they are. */
async function shortenParts(
  s: Session,
  parts: Part[],
  kind: Part["kind"],
  c: { st: Stage; budget: number }
): Promise<Part[]> {
  const { rule } = c.st;
  const out: Part[] = [];
  for (const p of parts) {
    if (p.kind !== kind || p.coordinates.length <= 2) {
      out.push(p);
      continue;
    }
    const coordinates =
      kind === "route"
        ? await tightened(s, p.coordinates, { rule, budget: c.budget })
        : await refined(s, p.coordinates, { rule, maxWork: c.budget });
    out.push({ ...p, coordinates });
  }
  return out;
}

/**
 * A way at the session's corridor drawn as tight as a route part: pulled straight, its corners
 * cut (`search/taut.ts`), then refined in a band along it (`refined`).
 */
async function tightened(
  s: Session,
  route: LonLat[],
  c: { rule: PassRule; budget: number }
): Promise<LonLat[]> {
  const { rule } = c;
  const check = settled(s, rule);
  const limits = { exhausted: () => s.work() >= c.budget, pause: () => s.pause() };
  const pulled = await pull(route, check, limits, rule);
  const tight =
    pulled === "work"
      ? route
      : await tautWithin(pulled, check, { session: s, maxWork: c.budget }, strictRule(rule));
  return refined(s, tight, { rule, maxWork: c.budget });
}

/**
 * The drawn route's parts with each narrows passage that does not save `narrowEntry` over the
 * way round it at the request's corridor replaced by that way (`narrow-gain.ts`), the route
 * parts it joins drawn tight again.
 */
function earnedParts(
  st: Stage,
  parts: Part[],
  xteLimit: number | undefined,
  budget: number
): Promise<SessionResult<{ parts: Part[]; work: number }>> {
  return st.api.session(st.params, st.signal, async (s) => {
    const rule = st.rule;
    const tighten = (route: LonLat[]): Promise<LonLat[]> => tightened(s, route, { rule, budget });
    const earned = await earnedNarrows(s, parts, { st, budget, xteLimit, tighten });
    const out =
      earned.replaced > 0
        ? await shortenParts(s, earned.parts, "route", { st, budget })
        : earned.parts;
    return { parts: out, work: s.work() };
  });
}
