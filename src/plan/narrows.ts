import type { LonLat } from "../foundation/geo";
import type { SessionResult, Verdict } from "../oracle/contract";
import { reviewable } from "../search/fallback";
import { closer } from "./closer";
import { strictMode } from "./modes";
import type { PlanOptions } from "./options";
import type { LegState, SearchOutcome } from "./search";
import type { Session } from "../oracle/contract";
import { pull } from "../search/pull";
import type { PassRule } from "../search/passes";
import { passes } from "../search/passes";
import { bandAroundTurns, bandShortest } from "../search/band";
import { strictRule, tautWithin } from "../search/taut";
import { BY_LENGTH, CHOICE_MARGIN, replaces, termsOf } from "./choice";
import { earnedNarrows } from "./narrow-gain";
import { joined } from "./proof";
import { checkLeg, searchRoute, WORK_LIMIT } from "./search";
import { fairwayCandidate, lengthOf, settled, slack } from "./lines-way";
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

/** How a leg is taken. */
interface Taken {
  /** At the request's corridor; else at the harbour corridor. */
  wide: boolean;
  /** By the fallback alone: an ordinary route would not take it. */
  crossing?: boolean;
}

/** Consecutive legs taken alike as parts, those a fallback alone takes marked with its reason. */
export function narrowParts(
  route: readonly LonLat[],
  legs: readonly Taken[],
  xteLimit: number | undefined,
  harbourXte: number,
  fallback?: string
): Part[] {
  const parts: Part[] = [];
  let k = 0;
  while (k < legs.length) {
    const { wide, crossing } = legs[k] as Taken;
    let j = k;
    while (legs[j + 1]?.wide === wide && legs[j + 1]?.crossing === crossing) {
      j++;
    }
    const coordinates = route.slice(k, j + 2);
    const part: Part = wide
      ? { kind: "route", coordinates, ...(xteLimit !== undefined && { xteLimit }) }
      : { kind: "narrows", coordinates, xteLimit: harbourXte };
    parts.push(crossing ? { ...part, fallback } : part);
    k = j + 1;
  }
  return parts;
}

/**
 * How the leg with verdict `v` at the request's corridor is taken: there where it passes, else at
 * the harbour corridor, a narrow passage. One of a fallback route (`state`) is such a passage too
 * where it is free at the harbour corridor and fails at the request's. Any other is the fallback's
 * alone: at the request's corridor where the fallback may cross it there, so that what the check
 * cannot verify beside it is named, else at the harbour's, as the way up to a block is.
 */
function taken(v: Verdict, rule: PassRule, state?: LegState): Taken {
  if (strictMode(rule).joins(v)) {
    return { wide: true };
  }
  if (state === undefined) {
    return { wide: false };
  }
  const wide = reviewable(v, rule) && (state === "blocked" || v.status !== "fail");
  return { wide, ...((wide || state !== "free") && { crossing: true }) };
}

/** How each leg of a route is taken, and the direct line's check at the request's corridor. */
interface AtRequest {
  legs: Taken[];
  direct: Verdict;
}

/**
 * Each leg of `route` checked at the request's corridor (`taken`), a fallback route's with its
 * `states`, and the direct line there. With a `cap`, no check starts once the session's work
 * reaches it, and the checks cut short are none (`checked` absent): the work they did is still
 * `work`.
 */
function atRequestCorridor(
  st: Stage,
  route: readonly LonLat[],
  ends: [LonLat, LonLat],
  states?: readonly LegState[],
  cap = Infinity
): Promise<SessionResult<{ checked?: AtRequest; work: number }>> {
  return st.api.session(st.params, st.signal, (s) => {
    const spent = (): boolean => s.work() >= cap;
    const legs: Taken[] = [];
    for (let i = 1; i < route.length && !spent(); i++) {
      const v = checkLeg(s, route[i - 1] as LonLat, route[i] as LonLat);
      legs.push(taken(v, st.rule, states?.[i - 1]));
    }
    if (legs.length < route.length - 1 || spent()) {
      return Promise.resolve({ work: s.work() });
    }
    const direct = checkLeg(s, ends[0], ends[1]);
    return Promise.resolve({ checked: { legs, direct }, work: s.work() });
  });
}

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
  const found = async (s: Session, by: PlanOptions, fallback: boolean): Promise<SearchOutcome> =>
    closer(s, await searchRoute(s, ends[0], ends[1], by, st.rule, fallback, 0, st.harbour), {
      opts: by,
      rule: st.rule
    });
  if (!narrowsOn(st, xteLimit)) {
    const by = { ...st.opts, ...opts };
    return st.api.session(st.params, st.signal, (s) => found(s, by, st.fallback));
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
    const by = { ...search, ...(bounded && { lengthBound: bound, plainBound: plain }) };
    const o = await found(s, by, st.fallback && !bounded);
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
 * The comparison is optional, a drawing pass, so it draws only on the work short of the reserve
 * (`Budget`) the first left, its checks at the request's corridor included: with none left, or
 * the checks cut short there, the first stands with the work done, and a found route is never
 * taken to the work limit by its rival (invariant 5 answers a search, not a pass that improves
 * its route). A provider's error still answers.
 */
export async function finishedRival(
  st: Stage,
  first: MainFound,
  rival: Found,
  c: { ends: [LonLat, LonLat]; xteLimit: number | undefined; budget: number }
): Promise<SessionResult<Main>> {
  const left = c.budget - (st.reserve ?? 0) - first.work;
  if (left <= 0) {
    return { ok: true, value: first };
  }
  const split = await atRequestCorridor(st, rival.coordinates, c.ends, undefined, left);
  if (!split.ok) {
    return split;
  }
  const work = first.work + split.value.work;
  const at = split.value.checked;
  if (!at) {
    return { ok: true, value: { ...first, work } };
  }
  const other = await withParts(
    st,
    { ...rival, direct: at.direct, work },
    at.legs,
    c.xteLimit,
    c.budget
  );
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
  const split = await atRequestCorridor(st, route, ends, n.ok ? n.states : undefined);
  if (!split.ok) {
    return split;
  }
  // Uncapped, every check is made.
  const { legs, direct } = split.value.checked as AtRequest;
  const work = n.work + split.value.work;
  if (!n.ok) {
    return { ok: true, value: { ...n, direct, work } };
  }
  return withParts(st, { ...n, direct, work }, legs, xteLimit, budget);
}

/**
 * The narrow search's route in its parts (`narrowParts`), its `route` parts pulled straight at the
 * request's corridor unless it keeps to lines. A strict route is refined besides, and its narrow
 * passages held to what they save. One `route` part is the route as it is, without parts.
 */
async function withParts(
  st: Stage,
  n: Found,
  legs: readonly Taken[],
  xteLimit: number | undefined,
  budget: number
): Promise<SessionResult<Main>> {
  const parts = narrowParts(n.coordinates, legs, xteLimit, st.opts.harbourXte, n.fallback);
  let final = parts;
  let work = n.work;
  // Drawing never takes the work kept for the optional passes after the route (`Budget`).
  const drawing = budget - (st.reserve ?? 0);
  // A route kept to lines keeps its price for them.
  const drawn = !st.opts.preferLines;
  const strict = n.fallback === undefined;
  if (drawn && parts.some((p) => p.coordinates.length > 2)) {
    const straight = await straightened(st, parts, Math.max(0, drawing - work), strict);
    if (!straight.ok) {
      return straight;
    }
    final = straight.value.parts;
    work += straight.value.work;
  }
  // Each passage then earns its place on the route drawn, or gives way to the way round it.
  if (drawn && strict && final.some((p) => p.kind === "narrows")) {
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
 * legs along the edge of narrow water, which a leg the request's corridor passes needs not; then,
 * with `refine`, every part refined in a band along it (`refined`), a `narrows` part at the
 * harbour corridor. A part's ends stay, where it meets the next. What a fallback crosses stays
 * too, as only a leg that passes takes another's place.
 */
async function straightened(
  st: Stage,
  parts: Part[],
  budget: number,
  refine: boolean
): Promise<SessionResult<{ parts: Part[]; work: number }>> {
  const wide = await st.api.session(st.params, st.signal, async (s) => ({
    parts: await shortenParts(s, parts, "route", { st, budget, refine }),
    work: s.work()
  }));
  const narrows = (p: Part): boolean => p.kind === "narrows" && p.coordinates.length > 2;
  if (!wide.ok || !refine || !wide.value.parts.some(narrows)) {
    return wide;
  }
  const narrow = await st.api.session(
    { ...st.params, xteLimit: st.opts.harbourXte },
    st.signal,
    async (s) => ({
      parts: await shortenParts(s, wide.value.parts, "narrows", {
        st,
        budget: budget - wide.value.work,
        refine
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
  c: { st: Stage; budget: number; refine: boolean }
): Promise<Part[]> {
  const { rule } = c.st;
  const { budget, refine } = c;
  const out: Part[] = [];
  for (const p of parts) {
    if (p.kind !== kind || p.coordinates.length <= 2) {
      out.push(p);
      continue;
    }
    const coordinates =
      kind === "route"
        ? await tightened(s, p.coordinates, { rule, budget, refine })
        : await refined(s, p.coordinates, { rule, maxWork: budget });
    out.push({ ...p, coordinates });
  }
  return out;
}

/**
 * A way at the session's corridor drawn as tight as a route part: pulled straight, its corners
 * cut (`search/taut.ts`), then, with `refine`, refined in a band along it (`refined`).
 */
async function tightened(
  s: Session,
  route: LonLat[],
  c: { rule: PassRule; budget: number; refine: boolean }
): Promise<LonLat[]> {
  const { rule } = c;
  const check = settled(s, rule);
  const limits = { exhausted: () => s.work() >= c.budget, pause: () => s.pause() };
  const pulled = await pull(route, check, limits, rule);
  const tight =
    pulled === "work"
      ? route
      : await tautWithin(pulled, check, { session: s, maxWork: c.budget }, strictRule(rule));
  return c.refine ? refined(s, tight, { rule, maxWork: c.budget }) : tight;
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
    const tighten = (route: LonLat[]): Promise<LonLat[]> =>
      tightened(s, route, { rule, budget, refine: true });
    const earned = await earnedNarrows(s, parts, { st, budget, xteLimit, tighten });
    const out =
      earned.replaced > 0
        ? await shortenParts(s, earned.parts, "route", { st, budget, refine: true })
        : earned.parts;
    return { parts: out, work: s.work() };
  });
}
