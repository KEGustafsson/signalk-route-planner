# Changelog

All notable changes to signalk-route-planner are documented here.

## [0.8.0] - 2026-12-09

### Compatibility

- Install 0.8.0 together with signalk-underkeel 0.15.0. signalk-underkeel 0.15.0 refuses a
  planning window outside its session, which planner 0.7.0 could ask for: with planner 0.7.0, a
  plan that may wait for the tide (`latestDeparture`) fails with "window must lie within the
  session's departure..until". Planner 0.8.0 asks no such window.
- With signalk-underkeel 0.14.0 or earlier, 0.8.0 plans as before, but a plan's work can depend
  on the plans that ran before it, so the same request near the work limit can be planned once
  and refused at the limit another time.

### Changed

- A plan stopped while it runs (the plugin stopped or restarted, the client gone) answers 503
  with why it stopped in `errors` and the work done, never a route nor a refusal; the panel
  shows "Not planned". 0.7.0 answered the plugin stopping 503 too, with the provider's error
  in place of why the plan stopped; the 422 a stopped plan answered between the two releases
  was never released.
- A plan signalk-underkeel fails is no longer shown as a refusal. underkeel's own 422 (no draft
  configured) answers 503 with its error, which the panel shows as "Not planned", where it
  showed "No route: no route found" and offered the lowest-risk route. A 422 now always means
  the planner looked at the trip and refused it. underkeel's other failures keep their status.
- A plan's work no longer depends on the second the request was made at: its time windows are
  whole minutes from its departure, not from the clock's minutes. With signalk-underkeel 0.15.0
  it no longer depends on the plans that ran before it in the server either: each plan is
  charged for the chart blocks it reads itself, whether or not underkeel kept or loaded them for
  an earlier plan. A request near the work limit is planned or refused the same way each time it
  is asked.
- A reply's `work` is the whole request's work: a trip planned again in a wider region states
  both plans' work, and the shorter route (`shorter: true`) runs on the work the plan left and
  is counted in it. Before, `work` stated the last plan's alone, and the shorter route ran on a
  second full budget the reply did not count.
- `POST /plan` and `POST /prepare` answer 415 to a body not sent as `application/json`: a web
  page could send one as `text/plain` across sites with no CORS preflight.
- `/plan` builds two chart indexes at most at once; a trip that needs a third is answered 503
  with `Retry-After: 30`. Before, requests for distinct trips each queued a build that ran until
  the plugin stopped. A trip whose own build runs waits for it instead of planning again on the
  index it had. A build no request has waited on or asked for in 90 s is stopped, and starts
  again when the trip is asked for.
- Waiting en route past 3 million leave times refuses with "the wait schedule reached its size
  limit", where it held the server for seconds and hundreds of megabytes. The schedule is built
  between turns of the event loop, and a plan stopped meanwhile stops building it.
- The work rate in `GET /status` counts only plans that ran alone: a plan that waited behind
  another in signalk-underkeel's queue made the machine look slower.
- One rule chooses between two ways a plan has in hand: a way that passes before a fallback,
  then the lower price by more than 1 m. A second look's stretch that passes now replaces one
  only a fallback found, though it is longer; the harbour stages' way is set against the way
  along the lines by the price of its narrow water, not its length alone; the lines' way and the
  search's, when within 2 % of each other, are both drawn and compared drawn. The test routes
  and the field trials plan as before.

### Fixed

- A route the boat can sail at its own timing is offered (`timing.holds: "now"`) where the plan
  was refused "also at the water the boat meets on the way": a route found longer than the
  reach it was searched at is checked leg by leg over the time the boat sails each leg, before
  the search runs again at a wider reach. A leg that fails whole is checked, and offered, in
  pieces of one length along it, at most 500 m, each over the time the boat sails it. The
  README now states the speeds such a route holds for as the check allows them: from 16.7 %
  slower to 20 % faster than the boat's speed, not "give or take 20 %".
- A plan at higher water is no longer refused where the same trip at lower water is offered a
  route. The searches at the boat's own timing stopped after two reaches and answered "land,
  shoals or obstacles close every way"; they now step the reach up to the length of the
  shortest route that passes at it until a route fits, the reach is the whole verdict window's,
  or the work is spent. A route the search's costs (narrow water, lines, risk) found first,
  longer than a shorter one, no longer steps the reach past where the shorter one fits.
- Allowing a wait for the tide no longer turns an offered route into a refusal. When the gate
  finds no departure for its route, the plan leaving now is offered with `gate.waitMinutes: 0`
  when it passes; when it runs out of work it answers the work limit, never a route. A
  `latestDeparture` equal to the departure is planned as no wait. Timing that does not finish
  answers with its reason and never a route: the work limit refuses the trip with the reason in
  `reason` and `gate.reason`, and a planning API error answers the provider's status with its
  message in `errors`.
- A second look at a route's ends no longer refuses the plan: a look that runs out of work or
  finds no way is dropped and the route stands. The passes that draw a route tighter keep 15 %
  of the work for the second look and the shorter route. A look from the trip's other end, one
  cut in a harbour part, and one on a route priced by risk or lines are not run; harbour and
  narrows parts are priced alike; a spliced route is drawn tight across the splice.
- A tide-gate route, or one waiting on the way, whose route check signalk-underkeel fails
  answers underkeel's error. Before, the first plan's reply stood in its place with "the route
  check does not pass the route": its fallback route, or its refusal with the lowest-risk route
  offered again.
- A route found near the work limit is no longer refused at the limit for comparing it with the
  way along the lines: the comparison draws only on the work the route left short of the
  reserve, and without enough the route stands.
- A route already proved is offered when building a larger region's chart index fails, with
  `region: { widened: false, reason }`, which the panel shows, and the reason names no server
  path; the failure replaced the route.
- A trip whose own chart index build fails, with no index held to plan on, is answered that
  failure; it was answered `preparing: true`, and the panel asked again and again.
- A harbour stage, or a search between harbour stages, that reaches the work limit refuses the
  plan with the work limit; it was answered with a whole-trip fallback route or the way along
  the lines.
- A trip that starts near the charted lines and ends at a quay the search cannot join runs the
  harbour stage: its way stands when it passes and is shorter than the way along the lines. The
  search between the harbour stages keeps to the reach less the harbour parts, so at a
  tide-timed reach it finds the way that fits with them, not one that fits only alone. Stuck at
  a handover beside the way along the lines, it takes that way instead of refusing the plan.
  With the lines' way in hand no fallback search runs.
- With `fallback: true` (the panel's lowest-risk route), a harbour end is reached by a way that
  passes before any way across a shoal: every handover is tried before any with the fallback. A
  fallback route's legs that a harbour part takes over are marked with it, so the plan offers
  the fallback route asked for instead of refusing it for a failing leg.
- A request's `boatRoutes: false` keeps to every line laid out for the draft, as documented; it
  was validated and then dropped, so every plan kept to the boating routes.
- Waiting places and the detours to them are judged at the request's cross-track limit, not at
  signalk-underkeel's default.
- The corridor of a long trip is found for the vessel's draft when the request gives none, as
  the plan's sessions are, not for 2 m.
- A plan no longer asks the planning API about a reversed time window: a short trip at a low
  speed asked about a box the boat reaches only after the session's window ends.
  signalk-underkeel 0.15.0 refuses such a question.
- The way along the charted lines:
  - closes every failing leg of a way each round, with no limit of 40 rounds, so beside a line
    that fails on many legs a line that passes is found;
  - where the lines joined at an end's four nearest points give no way, joins the end to the
    nearest point of each line near it too, four lines at most: the four nearest points could
    all lie on one line and hide a line beyond it that passes. A way the nearest points give
    stays as 0.7.0 drew it;
  - no longer joins two lines that run along one another at a point rounding chose, which
    differed by hundreds of metres with the order the chart listed them in;
  - for the shorter route, joins two lines where they cross only where the lines give no way
    otherwise, as the plan's own way does; 0.7.0 turned at every crossing there;
  - in a plan not over a prepared chart index, is listed again in each search session, so the
    shorter route sees the lines of the index it runs on, not an older one's.
- A search bounded by a route in hand no longer misses a shorter way that its cheapest arrivals
  hid under weights or a step: it searches again by length alone. With preference lines, a way
  so found replaces the way along the lines only when it is shorter outright, never within the
  10 % a way kept to the lines is allowed. A bounded search that finds no shorter way says so
  instead of searching for a fallback.
- The band refinement no longer returns a route through a point its search had settled as
  unreachable.
- A route along the charted lines that the plan took without `preferLines` credits the FTIA's
  lines it keeps to in `attributions`.
- A trip within a few kilometres of the 180° meridian has its chart index region clipped there
  instead of being refused by signalk-underkeel; a trip across the meridian is refused with that
  reason. A trip whose search region reaches the meridian is still refused, with the planner's
  reason.
- The panel aborts a plan that a later plan or a dragged waypoint took over, and its "building
  the chart index" line no longer writes over the later result; showing or hiding a route no
  longer turns the Plan button on mid-plan.
- The legs beside a dragged waypoint are checked for when the boat sails them under the plan on
  the chart, its departure and waits, not for leaving now. A drag that the host or the planner
  does not answer, or a route moved again meanwhile, says so instead of "Planning…".

### Performance

- Plans take less of the server's time, with the same routes: a plan lists and cuts each
  region's charted lines once, builds each graph of them from that and looks their legs up by a
  grid; A\* and the pricing of a leg do less for each square; a raster block takes 128 kB
  instead of 197 kB. GK Port–Stenskär takes 11.3 s against 15.7 s, Parainen–Nauvo 4.1 s against
  6.7 s.
- The shorter route is not looked for beside a route that lies so near the straight line between
  its ends that no way could save enough.
- Drawing a route tight no longer prices a leg its check closes, nor a leg twice, and stops
  pricing narrow water at the plan's work limit. A reply's `work` falls by up to 2 %; the routes
  are the same.
- A plan no longer asks the planning API a question it already asked at the same time window:
  the tide gate's fallback search, a harbour stage's fallback pass and the gate's plan leaving
  now answer from what the request's earlier searches met, so a tide-gated plan that falls back
  to leaving now stays within its work.
- A trip planned in a corridor is not prepared again after its plan, and a request for the same
  trip asks signalk-underkeel for the corridor it holds before surveying and building again,
  also when the corridor's build ended after the request that started it was answered 503.

## [0.7.0] - 2026-12-07

### Added

- The panel's route parameters show the air height a plan is held to under bridges and overhead
  cables, and take one for the plan: **Air height** beside the draft, blank for
  signalk-underkeel's (its Air height setting, else Signal K `design.airHeight`). Under the
  field the panel gives the clearance a bridge or a cable must have, the air height plus
  signalk-underkeel's air margin. An air height typed is sent as the request's `airHeight` for
  each plan and each re-plan of a dragged waypoint until the panel is closed, and is not kept
  in the browser; one outside 0.1 to 100 m is refused under the field, with no clearance named.
  `GET /status` `defaults` gives `airHeight` and `airMargin` where signalk-underkeel states
  them and gives the planner its bridges (Planning API feature `objects`), which takes
  signalk-underkeel 0.14.0 or later. What the panel says with the field left blank follows them:
  with the margin and no air height, the closed row and the field say that bridges and
  overhead cables are not checked; with neither (an earlier signalk-underkeel, or settings
  that did not load), the closed row and the field say that the air height a plan is held to
  is not known.
- The panel reads the route check's settings again before each plan and each re-plan of a
  dragged waypoint, so a blank field shows what that plan takes; a read that fails leaves the
  panel with none, not with the ones read before, and a read that ends after a later one
  changes nothing. Under a result it says what the route on the chart was planned with
  ("Planned with: Draft … · Air height … · …"), which
  stays as it was when the fields are changed afterwards. A value not typed is not sent, so the
  plan takes signalk-underkeel's own at that moment; the line shows it as read just before the
  plan and says so.

### Changed

- With signalk-underkeel 0.14.0 or later (its Planning API feature `offload`), a plan's search
  runs in underkeel's request thread and not on the Signal K server's thread: the server keeps
  handling deltas and requests while a route is planned, and the search no longer takes turns
  with other plugins' work. The request thread reads the water level as it stood when each of
  the plan's sessions took its turn. From the same level the plan is the one the server's
  thread would give, with one exception: where the search reaches a chart block not loaded
  yet (one compressed to over 256 kB), the server's thread reads no coverage until the block
  has loaded, and the request thread reads the block when it can. Reading the request, the
  rate limit, the preparation of the region and the admission of each session stay on the
  server's thread, where a busy server still delays them. With an earlier signalk-underkeel,
  or its thread turned off, plans run as in 0.6.0. If the thread dies mid-plan the request
  answers 503 with `Retry-After`.

### Fixed

- Where the charted lines give no way otherwise, the way along them joins two lines where their
  legs cross at no point of either, as it joins them at a shared point or where one ends on the
  other. A route could not turn there from one leading line onto the next, so a sound only the
  second line passes was left out: GK Port to Stenskär went round Grötö, 9.72 nm, where
  Gullkrona to Stenskär took the Korsskär line; it now takes it too, 9.25 nm. A way the lines
  gave before stays as it was.

## [0.6.0] - 2026-12-04

### Changed

- A route is planned where no water level is known, at chart datum: each such leg is
  `unverified` with `WATER_LEVEL_FALLBACK` ("no current water level" in the panel). Before, the
  trip was refused and its lowest-risk route ran to the work limit. With signalk-underkeel
  0.13.0 or later a plan takes the water level of its own region, so a trip far from the boat
  (HEL, at Helsinki, from a boat at Pargas) is planned at Helsinki's forecast.

## [0.5.0] - 2026-12-03

### Added

- With `preferLines`, where the region has boating routes (the FTIA's VL4–VL6), the route keeps to
  those and not to lines of shipping fairways alone, which stay open water; `boatRoutes: false`
  keeps to every line. Needs signalk-underkeel 0.12.0, which states each line's route.
- A trip planned in a corridor keeps its coarse route to the FTIA's fairways laid out for the
  draft where they are not much longer (signalk-underkeel 0.12.0's survey carries them).

### Fixed

- A navigation line that states no design draft is laid out for the boat when the depth it is
  swept to takes the draft, rather than for none: with signalk-underkeel 0.12.0, which no longer
  reads the FTIA's 0 as a design draft, such lines are followed again.

## [0.4.0] - 2026-12-03

### Changed

- A plan is faster, for the same route, check and work. The search keys its box and leg memos by
  their numbers where it made a text key for each, classifies a raster block's cells once per
  pass rule, finds a square's neighbours in one walk and builds the fairway line graph with fewer
  text keys. A square of the search keeps one object shape from the start. With
  signalk-underkeel 0.11.0, the six plans of three routes in the Turku
  archipelago (Parainen–Nauvo, Parainen–GK Port and GK Port–Stenskär, shortest and fairway)
  take 22.5 s on a Jetson Orin where they took 38.0 s, and every reply is the same but for its
  time stamp.

## [0.3.0] - 2026-12-02

### Changed

- The shortest route prices narrow water (narrower than the request's corridor) by a cost of
  entering it, 300 m once per passage, and 5 % per metre, where each metre cost double before. A
  narrow passage that saves real distance is taken: into Stenskär the route went 858 m round
  the swept fairway, longer than the fairway route. A shore is still not hugged for a few metres.
  The fairway route keeps its pricing. With signalk-underkeel 0.10.0, routes now plan alike on the
  Traficom WFS with the FTIA's lines and on Open Data Charts alone.
- Each narrow passage of the shortest route is checked once the route is drawn. The way round
  it, keeping the request's corridor, is searched within the passage's length plus the entry
  cost (300 m). When a way round is found within that bound and the work left and it is less
  than the entry cost longer, it replaces the passage. When none is found, the passage stays:
  it is proved at the harbour corridor either way.
- A passage's entry is counted once wherever the route's waypoints fall on its boundary, and
  whatever each metre of narrow water costs, 0 included.

### Added

- The shorter route: a plan asked with `shorter: true` (the panel does) lists, beside a route that
  passes, a much shorter way along the charted lines over a short stretch the route check fails,
  its failing legs marked `fail` by the check: at least 1 km and 10 % shorter, failing over at most
  300 m, never over land, uncharted water or a hard rule. The panel shows a button for it and
  writes it only when picked. Parainen–Nauvo passes round the south, 17.86 nm; past Sattmark it is
  13.6 nm with 98 m of Parainen harbour charted only as 0–3 m.

## [0.2.0] - 2026-11-30

### Added

- Open Data Charts trial, `npm run trial:odc` (`scripts/trials/odc-e2e.js`): a Signal K server
  with signalk-charts-provider-simple, signalk-underkeel and the planner, nothing stubbed. Charts
  Provider downloads the Turku archipelago unit `z9-287-147`, signalk-underkeel reads it with no
  ENC and the Traficom WFS off, and the planner plans 15 km down the Airisto strait, past the box
  around the vessel, in a planning box. It checks that the route is 7.5–10 nm, that the route
  check read the Open Data Charts cell `OD1ODC01` alone, that every leg is flagged
  `NOT_FOR_NAVIGATION` and none is `ok`, and that Traficom is credited. A failed chart build
  fails the run at once. It is not part of `npm test`; `docs/trials.md` gives what it needs.

## [0.1.0] - 2026-11-25

### Added

- `POST /plan`: the shortest route through water signalk-underkeel's route check passes, between
  a start and a destination up to 60 km apart. The straight line is tried first; otherwise a
  quadtree of the region classified through signalk-underkeel's planning API v1, A\* through its
  free squares and string pulling. The final route is checked by signalk-underkeel's route
  check, and its leg statuses are the plan's; without `fallback`, a route the check does not pass
  at the departure is refused with the check's legs.
- A Freeboard-SK panel, opened from the map toolbar, that plans between the ends of a visible
  route and writes the plan into it as an unsaved change.
- `GET /status`, and a plugin status that names what the planner waits for.
- `accept: ["NOT_FOR_NAVIGATION"]`: plan on depth data marked not for navigation, such as the
  Traficom WFS; every such leg stays `unverified`.
- `fallback: true`: when no route passes, the lowest risk-weighted route through charted water, never over
  land, with its risky legs marked `fail`, `marginal` or `unverified` by the route check.
- The `/plan` API takes both.
- Harbour stage: an end in a harbour narrower than the corridor is planned out to open water at
  the harbour corridor (no cross-track limit, half the beam), each part proved at its own corridor; a point alongside a quay leaves by a
  berth leg, marked in the reply and the panel.
- No leg goes through land. With signalk-underkeel 0.8.0, land narrower than a chart tile is
  land in the Traficom WFS depths (a breakwater at Pargas read as water charted 0 m, and the
  lowest-risk route left the harbour through it), and a leg whose own line crosses land is
  flagged `LAND_CROSSED`: a berth leg may touch its quay (`LAND`) and is never taken through a
  breakwater to the water behind it. The panel's leg table reads "crosses land".
- A lowest-risk route is no longer refused for a leg under a bridge held to the fairway gap's
  strip (`FAIRWAY_GAP`): the strict rule passed such a leg and the fallback's list of flags it
  may cross left it out, so a harbour at Pargas to Nauvo was refused with "1 of the 40 planned
  legs cross water no route may cross". The list now takes every flag the strict rule reads as
  describing the water.
- Narrows: the main search runs at the harbour corridor, and water narrower than the request's
  corridor costs twice as much per metre unless it lies on a charted fairway line, so a route
  takes a sound or a fairway where the way round costs more and keeps the request's corridor
  elsewhere. Legs the request's corridor does not pass are `narrows` parts proved at the harbour
  corridor and named in the panel (`narrows: false` turns it off). Nauvo to
  Kaldö through Killingholms sund at xte 30 m: 3.1 nm, where the plan was refused at the work
  limit; Turku to Nauvo through the Seili fairway, 17.8 nm.
- Fairway stage: the narrow search also follows the charted navigation lines, as a graph checked
  leg by leg, through a swept fairway narrower than its squares. Fallböle to Sattmarkssundet:
  1.5 nm along the fairway, where no route passed. Flags that describe the water (`DREDGED`,
  `FAIRWAY_GAP`, …) no longer keep an accepted `unverified` leg out.
- Corners of long legs are cut: the fairway stage's chain of lines and a route's straightened
  parts no longer keep the L where two lines meet (Pargas to Nagu 13.25 nm, where it was 13.96).
- The fairway stage runs before the search, and the search looks only for a way shorter than
  the lines' (with preference lines, within 10 %): far less work where the lines' way is near
  the shortest (Pargas to Nagu 1.5 M against 10 M, Turku to Nauvo 4.3 M against 11.9 M). An end
  is joined to the lines within 2 km, so a fallback from a harbour stage keeps its lines' way.
- Band refinement: each part of a shortest route is searched again on a 100 m grid in a band 1 km
  either side of it, at the part's own corridor, every leg checked, so a route the search led
  round the long side of an islet takes the short side; then a 30 m grid round each turn, where
  the route touches land, takes gaps narrower than the first grid. Pargas to Nagu 12.85 nm, south
  of Torrgrund, where it was 13.09 north of it.
- No pilotage: the planner asks signalk-underkeel for none, so no GNSS reading, live or past,
  reaches a plan; underkeel's corridor is the cross-track limit and half the beam. A leg held to a
  fairway's line under a bridge is flagged `FAIRWAY_GAP`, and the panel names it "under a bridge,
  on the fairway line".
- A plan whose planning box signalk-underkeel released before its session ran is prepared and
  planned again, once, rather than answering 503.
- The raster field: with a signalk-underkeel serving `raster` (0.8.0), a leg or square is settled
  on the chart's own tiles where they say whether the rule passes it, and asked of the route
  check only where they do not; the route check still proves every leg of the route offered.
  Parainen to Nauvo guest harbour: the same 24 338 m route for 0.81 M work units where it took
  5.23 M, 1 072 legs asked of the chart where it asked 15 246; in the running server on a Jetson
  Orin 3.4 to 3.8 s where it took 34.8 s.
- A trip's index is asked for its snug region first, the ends and a quarter of the trip's length
  around them on a grid, a third to a half of the search region: built in that share of the
  time. A route no way leaving the region could be cheaper than stands (its price its length and
  the narrows weight on its narrows legs); any other, a route priced by more than that (a risk
  weight, preference lines, alternatives, a fallback) and a
  refusal for want of a way are planned again in the whole search region. When the machine
  refuses the larger region's build (413), the smaller region's answer is kept, so that route
  had no search past the smaller region. Before any build, an
  index signalk-underkeel holds already that covers the trip's ends is planned on (its `held`).
- The plugin's debug log says when a plan is planned again in a larger region, and what the
  plan in the smaller one came to.
- The joint between a harbour stage and the route is eased: the route no longer turns at the
  handover point whichever way the two parts came (out of Parainen's marina, 180 m toward the
  bridge and back). The harbour part is drawn tight with the route's first 500 m past the
  handover, at the harbour corridor, and takes that stretch over. Parainen's marina to Pargas
  Port 15 872 m where it was 16 094 m.
- While an index builds, `/plan`'s 503 asks the panel back in 3 s, not 30: the request asked
  again waits for the build itself, so the plan follows the build by seconds.
- The fairway stage finds where lines meet by a grid of their legs, not every point against every
  leg (1.4 s of a 13.9 s plan with 919 lines in the region), and band refinement's search keeps
  its points by number.
- Less work per plan (field trials: Turku 18.4 M → 4.8 M work units, Miami Beach Marina 39 M →
  1.5 M): ends and harbour handovers join the nearest squares best first, A\* classifies a square
  only when it reaches it and weights its heuristic by 1.25, the strict search crosses marginal
  water at a cost, and an end the search cannot join goes to its harbour stage before any
  whole-route fallback.
- Tide gates: with `latestDeparture`, a route that passes only at some states of the tide is
  offered leaving at the earliest departure up to then that the route check passes, with the
  wait; the planner asks the planning API about each gated leg over 15-minute windows.
- Waiting en route: with `waitEnRoute` too, when no single departure passes, the plan waits for
  the water on the way, at places along the route the planning API passes with room to swing at
  anchor at the trip's lowest water, at most as long in all as the boat may wait to leave. The
  route is split where it waits, each piece proved from when the boat leaves for it, and the
  reply lists the waits (`gate.waits`); the panel's wait for the tide always allows it.
- The route passable now: with no waiting asked for, each square and leg is asked about at the water
  of the times the boat can be there, not at the lowest water of the whole verdict window. The
  first search allows the boat any timing within the verdict window, so its route holds however
  the boat keeps to it. When it finds none and the tide could change that, it searches again at a
  reach near the straight distance, where each square's window is the boat's own timing from the
  departure, widened by `timingSlack`; a route found there holds only leaving at the departure.
  The proof then checks each leg at the time the boat reaches it. Route replies and refusals name
  the timing they hold for (`timing`); error replies carry none.
- Waiting places: a wait is at the user's `waitPoints` or a charted anchorage (`ACHARE`, not one
  where anchoring is prohibited or restricted) when one serves, on the route or within
  `waitReach` (1 nm) of it by a detour out and back the planning API passes at the trip's lowest
  water; else at the route's own places. Each wait names its `place`.
- Risk: every offered route states its `risk`, 1 − Π(1 − P) over its legs. `riskWeight` adds a
  cost per metre of α · P / threshold, so the route keeps away from the margin, and `riskBudget`
  refuses a route whose risk is over it. `alternatives: true` plans the shortest, balanced and
  safest routes, each proved, and offers the first within the budget with the others listed.
- Air height: `airHeight` keeps the route off bridges and overhead cables the mast does not
  clear at high water, as signalk-underkeel 0.8.0 checks them, and it keeps out of entry-prohibited
  areas and traffic lanes sailed the wrong way. An older signalk-underkeel is refused an air
  height.
- Preference lines, with `preferLines`: leading lines, recommended tracks, fairway navigation
  lines laid out for the boat's draft and the boat's own tracks that signalk-underkeel lists are
  kept to where that costs little more distance, to starboard of a two-way line (COLREG rule 9).
- Panel: start from the boat's position; each leg's flags in words; a dragged waypoint's
  legs planned again, also in Freeboard, which hands a route's points back a few 1e-14 degrees off
  through its map projection; keeping to fairway lines and own tracks as the Route using fairways choice. The manifest offers
  `routePlan` in the `navigationSafety` services, and `npm run trial:panel` runs the panel in
  Chromium on the field trials' charts.
- Planning past the chart box: when signalk-underkeel serves `prepare`, `/plan` asks it for an
  index of the trip's snug region, then the whole search region when the plan may be beaten
  past it (above), or of the trip's least region (both ends with the search's least margin and
  a harbour stage around them) when the region asked for is too large to build: the chart box
  around the vessel when it covers the region, else a planning box underkeel builds. While the
  build runs past a short wait, `/plan` answers 503 with `preparing: true` and `Retry-After`.
  The panel plans again while the build continues, then asks to plan again later if it is still
  unfinished, and does not write a plan over a route edited while it waited.
- Corridors for trips too long for any planning box: with signalk-underkeel's `survey` and
  `corridor`, a coarse route on its depth survey of the trip's region, a band along it built as
  the planning box. A corridor's trip may be up to 100 nm, its search given work in proportion to
  its length; the search asks about no square that reaches past the corridor's boxes and searches
  the square around them. `npm run trial:r2` plans Turku to Utö, 50 nm, within a 2 GB memory
  limit, and `--profile` shows where its work goes.
- Steering: between joined ends, a coarse pass over the same region's larger squares, sharing
  their box verdicts, finds the way that likely leads through, and the search reaches the
  squares along it first. It changes only the order of the search, never a square's verdict or
  the route check. Field trials: Turku to Nauvo 7.0 M → 5.4 M work units for one pass, the Bayside
  fallback 25.7 M → 19.7 M, kept to water the coarse pass found free. Not used with preference lines, a
  risk cost or in a corridor.
- A depth survey underkeel refuses as too large is asked for in up to eight overlapping pieces
  along the trip and joined, so a long diagonal trip still gets its corridor.
- Work budget: the plugin's **Work budget per plan** setting is the work a plan may do at least,
  and a longer trip in the chart box is given more in proportion to its distance, as a
  corridor's is. The plugin times the plans it runs and says in its status and `GET /status`
  what the budget takes on this machine; that only reports, and no plan depends on it.
- Taut routes: a planned route is drawn tight round what stops it, turning at the corners of
  islands and shoals rather than at the search's square centres, and A\* runs again at a finer
  greed to find a shorter channel its first pass took for a longer one: steered, without the
  guide that may have led it there, on at most half the work left. Turku to Utö on the
  Traficom WFS: 53.19 nm in 79 legs before, 52.53 nm in 50 after, now shorter than the route kept
  to the FTIA lines. A change never makes a leg riskier or draws in more failing water.
- Attributions: an offered route lists the open data it leaned on (`attributions`), the FTIA's
  navigation lines it kept to and Traficom's WFS depths it crossed, and the panel shows the
  credit under the plan.
- Panel: three choices, from what changes from trip to trip. Start at the boat or the route's
  first point; the shortest route or the route using fairways; the wait for the tide, which may also wait on the way. A row shows the draft signalk-underkeel plans with
  (Signal K's `design.draft` unless set there) and the route check's cross-track limit, speed and
  accepted risk, and changes them for the plan (risk low, normal or
  high: a tenth, once or five times the route check's). After a refusal a button plans the
  lowest-risk route, its risky legs marked. Sounds narrower than the corridor and the re-plan of
  a dragged waypoint are always on. Depth data marked not for navigation is the plugin setting
  **Plan on depth data marked not for navigation**. `GET /status` gives the route check's
  settings (`defaults`). The panel keeps its choices in the browser. It no longer offers the
  shortest, balanced and safest routes, nor draws them on the map: in the archipelago they were
  refused where the shortest passed, and kept close to it where offered; `alternatives` stays in
  the REST API.
- Field trials, `npm run trial`: Turku to Nauvo on the Traficom WFS and Miami from sea on NOAA
  ENC cells, each checked against its recorded expectation.
- `POST /prepare` starts the index of a trip's region ahead of its plan and answers at once
  (`ready`, `preparing` or `none`); the panel asks it when a route or a start is picked, so
  signalk-underkeel builds the index while the route's options are chosen. With Plan pressed
  10 s after the pick, the first plan of a 13 nm trip's region came 14 s after the press where
  it takes 25 s from the press alone. Nothing is asked for as the panel opens, for a trip
  planned in a corridor, or while another index is built.
- The App Store lists signalk-underkeel as required (`signalk.requires` in `package.json`): its
  install with dependencies installs it too. signalk-charts-provider-simple and Freeboard-SK are
  listed as recommended (`signalk.recommends`). Its App Store icon (`signalk.appIcon`) is the route
  keeping to a deep channel through chart depth bands (`public/icon.svg`).

### Fixed

- The easing of a harbour stage's joint reached no further than the one part beside the
  handover. From Parainen to Stenskär a narrows part 12 m long lay there, so only those 12 m
  were eased: the route ran 350 m past the harbour's way in to the handover and back. The
  harbour part now takes over the route's first 500 m past the handover across as many parts as
  they reach, at the start and at the destination. That trip: 18 019 m where it was 18 940 m.
- A route no longer goes the long way round near an end because of where the search's squares
  fell. Parainen to Stenskär went round by Spåharu sund, 1.9 km longer than the way past
  Korsskär a plan of its last 3.3 km takes. Where a route's last or first 3 km (straight) run
  more than 1.25 times the straight line, that stretch is planned again on its own and the
  cheaper is kept: that trip is 17 190 m where it was 18 939 m.
- A destination clicked on land a few tens of metres in from the shore is reached: its berth leg
  may run 40 m past where it leaves the land. After signalk-underkeel drew the Traficom shore at
  5 m, a destination 30–40 m inside Stenskär's shore was refused as having no water within 500 m.

- A route drawn tight could keep a point twice where a turn moved onto its neighbour: a leg of
  no length in the check, one more leg than the route has.
