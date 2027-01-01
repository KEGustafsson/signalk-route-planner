// Route planner panel: plans between the ends of a visible route, or from the boat, and writes
// the plan back into it as an unsaved change; offers the lowest-risk route after a refusal, and
// plans again the legs beside a waypoint dragged on the planned route (plan §4.5).
import { connectExtension } from "./vendor/plotterext-bus/extension.js";

const P = globalThis.PLANNER;
const THEME = globalThis.PLANNER_THEME;
const client = await connectExtension();
// Not awaited: a host that offers night mode but never answers must not stall the panel.
void THEME.followHost(client, document);

const $ = (id) => document.getElementById(id);
const select = $("route");
const button = $("plan");
const result = $("result");
const checked = $("checked");
const plannedWith = $("plannedWith");
const creditsLine = $("credits");
const lowest = $("lowest");
const shorterButton = $("shorter");
/** The shorter route the last plan offered beside its own (`plan/shorter.ts`), to write on request. */
let offeredShorter;
const has = (c) => client.hasCapability(c);

/** The boat's last position from Signal K, when the host streams it. */
let boat;
/** The points the panel last wrote into a route: a drag of one of them is planned again. */
let written;
/**
 * The planning in progress: a plan or a drag's re-plan. Each takes the
 * next number and, once its replies are in, changes the route and the panel only while it is
 * still the latest, so a slow one never undoes what a later one did.
 */
let latestOp = 0;
/** The latest planning's abort: a later one aborts its requests (`nextOp`). */
let latestAbort = new AbortController();
/** The plan of a whole route running, its op; 0 for none. The Plan button stays off meanwhile. */
let planning = 0;

/**
 * The next planning's number and the signal its requests take. The one before is aborted: its
 * requests stop on the server too, which ran each superseded plan to its end (2026-12-07).
 */
function nextOp() {
  latestAbort.abort();
  latestAbort = new AbortController();
  return { op: ++latestOp, signal: latestAbort.signal };
}
/** The writes to the route: what the panel shows is the last written route's. */
const routeWrites = P.writes();

function show(kind, text) {
  result.className = kind;
  result.textContent = text;
}

/** The credits for the data the route on the chart leaned on; none hides the line. */
let shownCredits = [];
function showCredits(list) {
  shownCredits = list;
  creditsLine.textContent = list.map((a) => a.text).join(" · ");
  creditsLine.hidden = list.length === 0;
}

async function listRoutes() {
  const keep = select.value;
  const { routes } = await client.call("route.list");
  select.replaceChildren(
    ...routes.map((r) => {
      const o = document.createElement("option");
      o.value = r.routeId;
      o.textContent = r.name || r.routeId;
      return o;
    })
  );
  if (routes.some((r) => r.routeId === keep)) {
    select.value = keep;
  }
  // A plan running keeps the button off: a route shown or hidden meanwhile must not turn it on.
  if (!planning) {
    button.disabled = routes.length === 0;
  }
  if (routes.length === 0) {
    show("muted", "Draw a route from where you are to where you want to go, then plan it here.");
  }
}

/** Metres kept clear round the picked legs on the chart. */
const LEG_MARGIN = 250;

/** Draws `legs` on the chart, and nothing else; none clears it. */
async function highlight(legs) {
  if (has("overlays.data")) {
    await client.call("overlay.setData", {
      overlayId: "selectedleg",
      source: "leg",
      data: P.legFeatures(legs)
    });
  }
}
function clearHighlight() {
  highlight([]).catch((err) => console.warn("route planner selected leg", err));
}
// The chart keeps the leg drawn when the panel closes.
clearHighlight();

/** Shows the legs of `row`, drawn as `tr`, on the chart; a step it refuses is said after the why. */
async function pick(row, tr) {
  for (const other of checked.querySelectorAll("tr.picked")) {
    other.classList.remove("picked");
  }
  tr.classList.add("picked");
  // Asked together, so a later pick's calls always follow these: the last row picked stays drawn.
  const steps = await Promise.allSettled([
    client.call("map.fitBounds", { bounds: P.legBounds(row.legs, LEG_MARGIN) }),
    highlight(row.legs)
  ]);
  const refused = ["the chart did not move", "the leg was not drawn"].flatMap((what, i) => {
    const { status, reason } = steps[i];
    return status === "rejected" ? [`${what}: ${reason?.message ?? reason}`] : [];
  });
  tr.lastElementChild.textContent = [row.cells.at(-1)[0], ...refused].filter(Boolean).join("; ");
}

/** Fills `table` with `rows`, each its cells, text and class, and the legs a click shows. */
function fill(table, rows) {
  table.querySelector("tbody").replaceChildren(
    ...rows.map((row) => {
      const tr = document.createElement("tr");
      for (const [text, cls] of row.cells) {
        const td = document.createElement("td");
        td.textContent = text;
        if (cls) {
          td.className = cls;
        }
        tr.append(td);
      }
      tr.tabIndex = 0;
      tr.title = "Show on the chart";
      tr.addEventListener("click", () => void pick(row, tr));
      tr.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          void pick(row, tr);
        }
      });
      return tr;
    })
  );
  table.hidden = rows.length === 0;
}

/** Shows `legs`: the ones to check in a short list, then every one in the leg table. */
function showLegs(legs) {
  clearHighlight();
  fill(
    $("toCheck"),
    P.legsToCheck(legs).map((r) => ({
      legs: r.legs,
      cells: [
        [r.label, ""],
        [r.status, r.status],
        [r.why, "muted"]
      ]
    }))
  );
  fill(
    $("legs"),
    legs.map((l, i) => ({
      legs: [l],
      cells: [
        [String(i + 1), ""],
        [P.nm(l.length), ""],
        [P.legLabel(l), l.status],
        [(l.risk * 100).toFixed(2) + " %", ""],
        [P.legWhy(l), "muted"]
      ]
    }))
  );
  checked.hidden = false;
}

/**
 * The departure and the latest departure, `hours` after it, as request fields, both from one
 * reading of the clock so the wait never exceeds the server's limit, and `waitEnRoute` when
 * the boat may wait on the way too; none for 0.
 */
function latest(hours, enRoute) {
  if (!(hours > 0)) {
    return {};
  }
  const now = Date.now();
  return {
    departure: new Date(now).toISOString(),
    latestDeparture: new Date(now + hours * 3_600_000).toISOString(),
    ...(enRoute && { waitEnRoute: true })
  };
}

/**
 * The options the panel's controls set, for a plan between `ends`: the route asked for, the
 * route parameters `params` (`paramsNow`, as validated before the plan's first wait), and the
 * wait for the tide with waiting on the way; `fallback` for the lowest-risk route.
 */
function requestFor(ends, params, fallback = false) {
  return {
    ...ends,
    ...(fallback ? { fallback: true } : { shorter: true }),
    ...($("lines").checked && { preferLines: true }),
    ...params.fields,
    ...latest(Number($("wait").value), true)
  };
}

/**
 * POST /plan for the planning `op`, asked again while signalk-underkeel builds the trip's chart
 * index. Once a later planning took over it stops, its request aborted by `signal`, and shows
 * nothing: its "building" line wrote over the later plan's result.
 */
async function planRequest(request, op, signal) {
  let res;
  let body;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${P.API}/plan`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal
    });
    body = await res.json().catch(() => ({}));
    const wait = P.preparingWait(res.status, body, res.headers.get("Retry-After"));
    if (wait === null || attempt >= P.MAX_PREPARING || op !== latestOp) {
      return { status: res.status, body };
    }
    const s = P.summary(res.status, body);
    show(s.kind, s.text);
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    if (op !== latestOp) {
      return { status: res.status, body };
    }
  }
}

/**
 * Writes `coordinates` into the route, unless it changed since `route` was read or a later
 * planning (`op`) took over. The points it wrote when they stand on the chart, else false.
 * `written` takes the points and the plan's `timing` at once: a drag reads one version of both.
 */
async function write(routeId, route, coordinates, op, timing) {
  // Planning can wait minutes for the chart index: a route edited meanwhile is not overwritten.
  const now = await client.call("route.get", { routeId });
  if (op !== latestOp) {
    return false;
  }
  if (!P.samePoints(route.points, now && now.points)) {
    show("unverified", "Not written: the route changed while it was planned. Plan it again.");
    return false;
  }
  const points = P.planPoints(coordinates, route.points);
  // Set first: the host's event for this write must not read as a drag of the old points.
  written = { routeId, points, timing };
  const ticket = routeWrites.take();
  await client.call("route.replace", { routeId, points });
  // Shown unless a later write completed meanwhile; a later write that fails, or a plan that
  // writes nothing, leaves this route, and what is shown for it, on the chart.
  return routeWrites.done(ticket) ? points : false;
}

/** The ends a plan of `route` runs between: from the boat when that start is picked. */
function endsOf(route) {
  return $("boat").checked ? P.fromBoat(P.endsOf(route.points), boat) : P.endsOf(route.points);
}

/** A route or start picked here is asked for ahead once the pick has stood this long, ms. */
const PREPARE_AFTER_MS = 800;
let prepareTimer;

/**
 * Asks the planner to prepare the chart index for the picked route's region ahead of its plan
 * (`POST /prepare`). The first plan of a region waits for signalk-underkeel to download and
 * build that index; asked for at the pick, it is built while the options are chosen. Only after
 * a pick made here, never as the panel opens: the build downloads the region's depths. An older
 * planner has no `/prepare`; the plan then asks for the index as before. The answer is not read:
 * the plan that follows waits for the build, or asks for it, either way.
 */
function prepareAhead() {
  clearTimeout(prepareTimer);
  prepareTimer = setTimeout(() => {
    void askAhead().catch((err) => console.warn("route planner prepare", err));
  }, PREPARE_AFTER_MS);
}

let askedAhead = 0;

async function askAhead() {
  const asked = ++askedAhead;
  const routeId = select.value;
  const params = paramsNow();
  // A plan in progress asks for its index itself.
  if (!routeId || button.disabled || params.errors.length > 0) {
    return;
  }
  if ($("boat").checked && !P.hasPosition(boat)) {
    return;
  }
  const ends = endsOf(await client.call("route.get", { routeId }));
  // A pick made while the route was read is asked for by its own timer.
  if (!ends || asked !== askedAhead) {
    return;
  }
  await fetch(`${P.API}/prepare`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(requestFor(ends, params))
  });
}

async function planSelected(fallback = false) {
  const routeId = select.value;
  if (!routeId) {
    return;
  }
  // Reserved before the settings are read: a waypoint dragged meanwhile takes over, as it does
  // during the plan.
  const { op, signal } = nextOp();
  planning = op;
  button.disabled = true;
  try {
    // The route check's settings as they are now: a blank field takes them, and the plan is
    // shown with the ones it was asked with.
    await loadDefaults();
    if (op !== latestOp) {
      return;
    }
    const params = paramsNow();
    if (params.errors.length > 0) {
      show("fail", "Not planned: " + params.errors.join("; ") + ".");
      return;
    }
    lowest.hidden = true;
    shorterButton.hidden = true;
    offeredShorter = undefined;
    checked.hidden = true;
    plannedWith.hidden = true;
    // The credits stay with the route on the chart until a plan replaces it.
    show("muted", "Planning…");
    if ($("boat").checked && !P.hasPosition(boat)) {
      show(
        "fail",
        "Not planned: no boat position has come from Signal K. Pick Start: Route's first point to plan from it."
      );
      return;
    }
    const route = await client.call("route.get", { routeId });
    const ends = endsOf(route);
    if (!ends) {
      show("fail", "The route needs a start and a destination point.");
      return;
    }
    const request = requestFor(ends, params, fallback);
    const { status, body } = await planRequest(request, op, signal);
    if (op !== latestOp) {
      return;
    }
    lowest.hidden = !P.offersFallback(status, request);
    if (P.preparingWait(status, body, null) !== null) {
      show("unverified", "Not planned: the chart index for this trip's region is still being built; plan again later.");
      return;
    }
    const s = P.summary(status, body);
    show(s.kind, s.text);
    // A drag's legs are checked for when the boat sails them, by this plan's timing.
    const timing = status === 200 ? P.timingOf(body) : undefined;
    const wrote = status === 200 && (await write(routeId, route, body.route.coordinates, op, timing));
    if (wrote) {
      showLegs(body.check.legs);
      showCredits(P.credits(body.attributions));
      showPlannedWith(params, false);
      // Not after a drag took over while it was written: the offer was for the route before it.
      if (body.shorter && op === latestOp) {
        // The points as the plan wrote them: a route edited since is not overwritten by it.
        offeredShorter = { routeId, shorter: body.shorter, points: wrote, timing };
        shorterButton.textContent = P.shorterOffer(body.shorter);
        shorterButton.hidden = false;
      }
    }
  } catch (err) {
    if (op === latestOp) {
      show("unverified", "Not planned: the chart host or the planner did not answer.");
    }
    console.warn("route planner", err);
  } finally {
    // A plan asked after this one keeps the button off until it ends itself.
    if (planning === op) {
      planning = 0;
      button.disabled = select.options.length === 0;
    }
  }
}

/**
 * The route parameters the route on the chart was planned with, under its result: the fields
 * above say what the next plan takes, and may have changed since.
 */
function showPlannedWith(params, legs) {
  plannedWith.textContent = P.plannedWith(params, legs);
  plannedWith.hidden = false;
}

/**
 * A waypoint dragged on the route the panel wrote: the legs on either side of it planned again
 * and spliced in, with their own checks. A drag that cannot be planned stays as the user left
 * it, with the reason. Only those legs are checked, so the panel never calls the whole route
 * passed: it asks for a plan of the whole route.
 */
async function replanDrag(routeId) {
  // One version of the route written: its points and its timing together.
  const base = written;
  if (!base || base.routeId !== routeId) {
    return;
  }
  const timing = base.timing;
  const now = await client.call("route.get", { routeId });
  // A plan wrote the route meanwhile: this drag's points and timing are another version's.
  if (written !== base) {
    return;
  }
  const i = P.movedPoint(base.points, now && now.points);
  if (i < 0) {
    return;
  }
  const { op, signal } = nextOp();
  const pts = now.points;
  // What was shown was for the route before the drag, and so was the shorter route offered.
  checked.hidden = true;
  plannedWith.hidden = true;
  lowest.hidden = true;
  shorterButton.hidden = true;
  offeredShorter = undefined;
  // The moved waypoint stays as the user left it, with the reason; the next drag is planned
  // from it, at the whole route's timing.
  const unplanned = (reason) => {
    written = { routeId, points: pts, timing };
    show("unverified", "The moved waypoint stays as you left it, the legs beside it unchecked: " + reason);
  };
  try {
    await plannedLegs({ routeId, pts, i, timing, op, signal }, unplanned);
  } catch (err) {
    // A host or a planner that did not answer: said, never left at "Planning…".
    if (op === latestOp) {
      unplanned("the chart host or the planner did not answer.");
    }
    console.warn("route planner re-plan", err);
  }
}

/**
 * The legs either side of the waypoint `d.i` of `d.pts` planned again and spliced into the
 * route (`replanDrag`). Each leg is checked at the time the boat sails it (plan §4.5): from
 * when it reaches the leg's first point under the whole route's timing (`d.timing`, from the
 * plan written; none, leaving now), without waiting for the tide: a drag that would need a wait
 * is refused, never written with the wait left unsaid.
 */
async function plannedLegs(d, unplanned) {
  const { routeId, pts, i, op, signal } = d;
  const leg = async (a, b, departure) => {
    const ends = { from: pts[a].position, to: pts[b].position };
    // The legs either side of a drag: a shorter route is offered only for the whole route.
    const request = {
      ...requestFor(ends, params),
      shorter: false,
      departure,
      latestDeparture: undefined,
      waitEnRoute: undefined
    };
    const { status, body } = await planRequest(request, op, signal);
    if (status !== 200) {
      return P.summary(status, body).text;
    }
    return {
      coordinates: body.route.coordinates,
      status: body.status,
      legs: body.check.legs,
      arrival: body.arrival,
      attributions: body.attributions
    };
  };
  const none = { coordinates: [], status: "ok", legs: [], attributions: [] };
  // A parameter out of range plans nothing, as for the whole route. Both legs are asked with
  // these parameters, as validated here, whatever the controls change to while they plan. The
  // route check's settings are read again first, as for a plan of the whole route.
  await loadDefaults();
  if (op !== latestOp) {
    return;
  }
  const params = paramsNow();
  if (params.errors.length > 0) {
    unplanned(params.errors.join("; ") + ".");
    return;
  }
  show("muted", "Planning the legs beside the moved waypoint…");
  const at = (k) => (d.timing ? new Date(P.reachedAt(d.timing, pts, k, Date.now())).toISOString() : undefined);
  const left = i > 0 ? await leg(i - 1, i, at(i - 1)) : none;
  const right =
    i === pts.length - 1 || typeof left === "string"
      ? none
      : left.arrival === undefined && i > 0
        ? "the planner did not say when the boat reaches the moved waypoint."
        : await leg(i, i + 1, i > 0 ? left.arrival : at(0));
  if (op !== latestOp) {
    return;
  }
  const failed = [left, right].find((l) => typeof l === "string");
  if (failed) {
    unplanned(failed);
    return;
  }
  const points = P.spliceLegs(pts, i, left.coordinates, right.coordinates);
  const again = await client.call("route.get", { routeId });
  if (op !== latestOp) {
    return;
  }
  if (!P.samePoints(pts, again && again.points)) {
    // Moved again while its legs were planned: said, and the next drag is planned from it.
    written = { routeId, points: (again && again.points) || pts, timing: d.timing };
    show("unverified", "Not written: the route changed while its legs were planned. Plan the whole route.");
    return;
  }
  written = { routeId, points, timing: d.timing };
  const ticket = routeWrites.take();
  await client.call("route.replace", { routeId, points });
  if (!routeWrites.done(ticket)) {
    return;
  }
  const status = P.worstStatus([left.status, right.status]);
  showLegs([...left.legs, ...right.legs]);
  showPlannedWith(params, true);
  // The rest of the route still leans on what it did: the new legs' credits add to its own.
  showCredits(P.credits(shownCredits, left.attributions, right.attributions));
  show(
    status === "ok" ? "muted" : status,
    "Planned the legs beside the moved waypoint again: they are " +
      status +
      (status === "ok" ? "" : " (see the legs below)") +
      ". The rest of the route is not checked again: plan the whole route to check it all."
  );
}

/** The route check's settings (`GET /status`): the parameters a plan takes unless changed here. */
let defaults;
const RISK = { low: "riskLow", normal: "riskNormal", high: "riskHigh" };

/** The route parameters as the panel's fields set them now (`routeParams`). */
function paramsNow() {
  const risk = Object.keys(RISK).find((k) => $(RISK[k]).checked) ?? "normal";
  return P.routeParams(defaults, {
    draft: $("draft").value,
    air: $("air").value,
    xte: $("xte").value,
    knots: $("knots").value,
    risk
  });
}

/** The closed row's line, the fields' hints and the risk levels' meaning, from the fields now. */
function showParams() {
  const p = paramsNow();
  $("paramsText").textContent = p.errors.length > 0 ? p.errors.join("; ") : P.paramsText(p);
  $("paramsText").className = p.errors.length > 0 ? "fail" : "";
  // Said without the route check's settings too: what holds a plan to bridges is then not known.
  $("airNote").textContent = P.overheadNote(p);
  $("airNote").className = { unchecked: "unverified", refused: "fail" }[p.overhead] ?? "";
  $("draft").placeholder = !defaults || defaults.draft === undefined ? "" : String(defaults.draft);
  $("air").placeholder = !defaults || defaults.airHeight === undefined ? "" : String(defaults.airHeight);
  if (defaults) {
    $("xte").placeholder = String(defaults.xteLimit);
    $("knots").placeholder = (defaults.speed / P.KNOT).toFixed(1);
    const l = P.riskLevels(defaults.probability);
    $("riskNote").textContent =
      "A leg passes under the level, is marginal from it and fails from five times it. Low: " +
      P.percent(l.low) +
      ", normal (the route check's): " +
      P.percent(l.normal) +
      ", high: " +
      P.percent(l.high) +
      "; blank fields take signalk-underkeel's settings, the draft and the air height Signal K's design.draft and design.airHeight unless set there. A draft or an air height typed here holds until the panel is closed.";
  }
}

/** The wait's note, shown while a wait is picked. */
function showTide() {
  $("waitNote").hidden = Number($("wait").value) === 0;
}

/**
 * The controls whose choice the panel keeps in this browser, so it opens as the last plan was
 * asked for. A browser that keeps nothing opens on the defaults.
 */
const KEPT = ["boat", "first", "shortest", "lines", "wait", "xte", "knots", ...Object.values(RISK)];
const STORE = "signalk-route-planner.panel.v2";

function restoreChoices() {
  let kept;
  try {
    kept = JSON.parse(localStorage.getItem(STORE) || "{}") || {};
  } catch {
    return;
  }
  for (const id of KEPT) {
    const el = $(id);
    const v = kept[id];
    if (el.type === "radio" || el.type === "checkbox") {
      if (typeof v === "boolean") {
        el.checked = v;
      }
    } else if (typeof v === "string" && (el.tagName !== "SELECT" || [...el.options].some((o) => o.value === v))) {
      el.value = v;
    }
  }
  // A choice kept from an earlier panel that no longer offers it: the shortest route.
  if (!$("shortest").checked && !$("lines").checked) {
    $("shortest").checked = true;
  }
}

function keepChoices() {
  const kept = {};
  for (const id of KEPT) {
    const el = $(id);
    kept[id] = el.type === "radio" || el.type === "checkbox" ? el.checked : el.value;
  }
  try {
    localStorage.setItem(STORE, JSON.stringify(kept));
  } catch {
    // Nothing kept: the panel opens on its defaults next time.
  }
}

/**
 * Reads the route check's settings again. A read that fails leaves none: the fields then claim
 * nothing the next plan may not take (`readDefaults`).
 */
const settings = P.settingsReader((url, init) => fetch(url, init));

async function loadDefaults() {
  defaults = await settings.read();
  showParams();
}

button.addEventListener("click", () => void planSelected());
for (const picked of [select, $("boat"), $("first")]) {
  picked.addEventListener("change", prepareAhead);
}
lowest.addEventListener("click", () => void planSelected(true));
shorterButton.addEventListener("click", () => void useShorter());

/** Writes the shorter route the last plan offered, its failing legs marked (`plan/shorter.ts`). */
async function useShorter() {
  const offer = offeredShorter;
  if (!offer) {
    return;
  }
  const { op } = nextOp();
  shorterButton.hidden = true;
  offeredShorter = undefined;
  try {
    // Checked against the points the plan wrote: an edit since then is not overwritten.
    const route = { points: offer.points };
    if (await write(offer.routeId, route, offer.shorter.route.coordinates, op, offer.timing)) {
      showLegs(offer.shorter.check.legs);
      showCredits(P.credits(offer.shorter.attributions));
      show("fail", P.shorterWritten(offer.shorter));
    }
  } catch (err) {
    if (op === latestOp) {
      show("unverified", "Not written: the chart host did not answer. Plan the route again.");
    }
    console.warn("route planner", err);
  }
}
$("paramsToggle").addEventListener("click", () => {
  const open = $("paramsBody").hidden;
  $("paramsBody").hidden = !open;
  $("paramsToggle").textContent = open ? "Done" : "Change";
  $("paramsToggle").setAttribute("aria-expanded", String(open));
});
$("paramsReset").addEventListener("click", () => {
  $("draft").value = "";
  $("air").value = "";
  $("xte").value = "";
  $("knots").value = "";
  $("riskNormal").checked = true;
  showParams();
  keepChoices();
});
restoreChoices();
showTide();
showParams();
// The draft and the air height are not kept: one typed for a trip must not plan the next unseen.
for (const id of [...KEPT, "draft", "air"]) {
  $(id).addEventListener("input", () => {
    showTide();
    showParams();
    keepChoices();
  });
  $(id).addEventListener("change", () => {
    showTide();
    showParams();
    keepChoices();
  });
}
void loadDefaults();
await client.subscribe(["route.visible", "route.hidden"], () => void listRoutes());
if (has("routes")) {
  await client.subscribe(["route.**"], (name, params) => {
    if (name !== "route.hidden" && params && params.routeId) {
      void replanDrag(params.routeId).catch((err) => console.warn("route planner re-plan", err));
    }
  });
}
if (has("signalk.stream")) {
  await client.signalk.subscribe(["navigation.position"], (ev) => {
    boat = ev.value;
  });
}
await listRoutes();
