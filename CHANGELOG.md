# Changelog

All notable changes to signalk-route-planner are documented here.

## [0.10.0] - 2027-01-02

### Compatibility

- 0.10.0 runs with signalk-underkeel 0.15.0 to 0.19.0. Update it before signalk-underkeel 0.19.0,
  which marks an obstruction of unknown depth in a dredged channel `DEPTH_UNKNOWN`: 0.9.0 and older
  take a flag they do not know for closed water, and plan no route over it.

### Added

- **Legs to check**, a short list above the panel's leg table: only the legs that are not `ok`,
  neighbouring legs with the same reason in one row (asked for by jrehm, #62). The lowest-risk
  route from Lake St. Clair to western Lake Erie has 38 legs and 5 such rows.
- Click a leg in the panel's table, or a row of that list, to see it on the chart: the chart zooms
  to it and draws it, with a mark at the worst point of a leg that fails or is marginal. The Why
  column names the rock, wreck or obstruction there, or else the charted depth, with how far off
  its survey may be and how far outside the leg's corridor it lies when it does (by jrehm, #62).

### Changed

- The lowest-risk route (`fallback: true`) may cross what the chart does not state: pass under a
  bridge whose clearance is not charted (`CLEARANCE_UNKNOWN`), or over an obstruction in a dredged
  channel whose depth is not charted (`DEPTH_UNKNOWN`, signalk-underkeel 0.19.0 or later). The leg
  stays `unverified` with the reason. Before, such a trip was refused; with the chart fixes of
  0.19.0, Lake St. Clair to western Lake Erie now gives a 90.0 km route, 30 of its 38 legs `ok`.
  A bridge charted too low, land, water with no chart and a hard rule stay closed, and a plan that
  passes, a berth leg, the shorter route and the wait for the tide are as before (idea and bridge
  tests by jrehm, #62).

### Fixed

- The lowest-risk route is checked as any other route wherever it passes, and looked at closer
  where it is blocked (found and tested by jrehm, #62):
  - A leg that passes only at the harbour corridor is a narrow passage, checked there. It was held
    to the request's corridor and reported as `fail`, so that accepting more risk could give a
    failing leg. From Lake St. Clair to western Lake Erie at a cross-track limit of 30 m, 1 leg
    fails, where 8 did.
  - A stretch no leg passes is planned again as a short trip of its own, on finer squares. On long
    trips the route could cross what lies beside a channel narrower than the squares.
  - That is the last step of a plan, and the route found before it stands unless the new one is
    offered too. So `gate.reason` counts the legs no tide opens, where it numbered them: the route
    shown may be another than the one timed.
  - It takes little more work: about 6 % on four trips of 90 to 99 km down the Detroit River, and
    none on 75 km up to Port Huron. A route that passes takes no more.
- **Legs to check** also lists the legs that fit only at the boat's own width, with what keeps them
  out of your corridor: each is checked there too, and the chart marks the place (asked for by jrehm,
  #62). A plan's reply gives it as the leg's `beside`.
- A leg's reason says "depth not charted" where signalk-underkeel gives a hazard no depth, and names
  a sounding as one.

## [0.9.0] - 2026-12-20

### Compatibility

- 0.9.0 runs with signalk-underkeel 0.15.0 to 0.17.0. The navigational warnings below need
  signalk-underkeel 0.17.0 or later, whose route check lists them; with 0.16.0 or earlier,
  `check.navWarnings` is `{ checked: false, reason }` and the plan is otherwise the same.

### Added

- A plan lists the navigational warnings that signalk-underkeel's route check lists for each part
  of the route (from signalk-navwarnings in the same server): `check.navWarnings` holds each
  warning once, in route order, with the warning sources serving the route's waters and their
  state, and each leg keeps the keys of its own. They do not change the route or any status. When
  a part's check did not list them, `check.navWarnings` is `{ checked: false, reason }` (plan
  §4.6).

### Fixed

- A start or destination with no water the route check passes nearby, such as a point on land, is
  refused for its own reason ("no water the route check passes within 500 m of the start") instead
  of "the search reached its work limit". The search for water to hand over to near such an end
  classified every 10 m square within `harbourMetres` (3 km), about 12 M work on Open Data Charts
  in the Turku archipelago, and the retry at the boat's own timing did it again. The searches for
  water near the ends of one request now share an allowance of a quarter of its work budget
  (`harbourShare`, not a plugin setting); the tide gate's plans draw on it, the optional second
  look has its own. A search the allowance stops counts as the work limit in every decision, so no
  lowest-risk route or retry stands in for it, and the reply names the end it stopped at, as do
  the tide gate's reason and each alternative listed. On a 12 M budget, a start on land took 3.7 M
  work and 3.7 s against 9.6 M and 12.2 s; routes whose ends join plan as before.

## [0.8.0] - 2026-12-09

### Compatibility

- Install 0.8.0 together with signalk-underkeel 0.15.0, which refuses a planning window that is
  reversed or reaches outside its session. Planner 0.7.0 asked both: with signalk-underkeel 0.15.0,
  its tide timing (`latestDeparture`) can fail with "window must lie within the session's
  departure..until", and a short trip at a low speed with "window must be finite epoch ms, end not
  before start". Planner 0.7.0 also gives signalk-underkeel 0.15.0 no per-plan scope, so it is
  charged each raster block's painting on every read and reaches the work limit sooner. Planner
  0.8.0 asks neither window and gives the scope.
- 0.8.0 also runs with signalk-underkeel 0.7.0 to 0.14.0, but there a plan's work can depend on the
  plans that ran before it, so the same request near the work limit can be planned once and refused
  at the limit another time.

### Changed

- A plan stopped while it runs (the plugin stopped or restarted, the client gone) answers 503 with
  why it stopped in `errors` and the work counted (README, REST API), never a route nor a refusal;
  the panel shows "Not planned". 0.7.0 answered whatever the stopped plan came to, the provider's
  error for its aborted session among them.
- A plan signalk-underkeel fails is no longer answered as a refusal. underkeel's own 422 (no draft
  configured) answers 503 with its error, which the panel shows as "Not planned", where it showed
  "No route: no route found" and offered the lowest-risk route. underkeel's other failures keep
  their status. A 422 now means only that the planner looked at the trip and refused it.
- A plan's time windows are on whole minutes from its departure, where they were on the clock's
  minutes: there, a plan's windows, verdicts and work went with the second of the minute its
  departure fell on.
- With signalk-underkeel 0.15.0 a plan's work no longer depends on the plans that ran before it in
  the server: each plan is charged for each chart block it reads as if no earlier plan had kept or
  loaded the block (plan §2.1). The exception is a depth block whose read failed: signalk-underkeel
  reads its stand-ins there.
- Where a reply states `work`, it is the whole request's: a trip planned again in a wider region,
  or after its planning box was released, states both plans' work, and the shorter route
  (`shorter: true`) runs on the work the plan left and is counted in it. The exception is a plan
  stopped in signalk-underkeel's request thread: the work done there can be left out (the stopped
  plan above). Before, `work` stated the last plan's alone, and the shorter route ran on a second
  full budget the reply did not count.
- `POST /plan` and `POST /prepare` answer 415 to a body not sent as `application/json`: a web page
  could send one as `text/plain` across sites with no CORS preflight.
- `/plan` builds two chart indexes at most at once; a trip that needs a third is answered 503 with
  `Retry-After: 30`. Before, requests for distinct trips each queued a build that ran until the
  plugin stopped. A trip whose own build runs waits for it instead of planning again on the index it
  had. A build no request has waited on or asked for in 90 s is stopped, and starts again when the
  trip is asked for.
- Waiting en route on a trip whose wait schedule passes its size limit is refused with "the wait
  schedule reached its size limit", where it held the server for seconds and hundreds of megabytes.
  The schedule is built a leg at a time with a turn of the event loop between legs, and a plan
  stopped meanwhile stops building it at the next turn.
- The work rate in `GET /status` counts only plans that ran while no other plan did: a plan that
  waited behind another in signalk-underkeel's queue made the machine look slower.
- One rule chooses between two ways a plan has in hand: a way that passes stands before a fallback,
  and otherwise a way takes the other's place only when it is cheaper by more than a set margin, a
  way kept to the charted lines allowed a slack. A second look's stretch that passes now replaces
  one only a fallback found, though it is longer, and the harbour stages' way is priced as the
  plan's other ways are. Without preference lines, two ways close in length are both drawn tight
  before they are compared, where the plan has the work left. On the stored routes and the field
  trials the rule gave the routes and the work the three rules it replaced gave.

### Fixed

- A route the boat can sail at its own timing is offered (`timing.holds: "now"`) where the plan was
  refused "also at the water the boat meets on the way": a route found at a reach and longer than it
  is checked leg by leg over the time the boat sails each leg before the search widens the reach,
  and a long leg that fails whole, other than a berth leg, is checked in pieces, each over the time
  the boat sails it, and offered so when they pass. Such a route holds over the range of speeds the
  README gives.
- The searches at the boat's own timing refused a plan at higher water where the same trip at lower
  water was offered a route: they stopped after two reaches and answered the first search's refusal.
  They now widen the reach step by step until a route passes, a search finds none, the reach covers
  the whole verdict window or the work is spent, and a longer route found first no longer widens the
  reach past where a shorter one fits.
- When the tide gate finds no departure for its route, the plan leaving now, the one the request
  without a wait gets, runs on the work left and is offered with `gate.waitMinutes: 0` when it
  passes; 0.7.0 answered the first plan's refusal or fallback route. Leaving now cut short by the
  work limit answers the work limit, never a route. A `latestDeparture` equal to the departure is
  planned as no wait. Timing that does not finish answers with no route: the work limit, or the wait
  schedule's size limit, refuses the trip and names it in `gate.reason`, and a planning API error
  answers as any plan signalk-underkeel fails does (above).
- A second look at a route's ends no longer refuses the plan: a look that runs out of work or finds
  no way is dropped and the route stands, and the passes that draw a route tighter leave work for
  the second look and the shorter route. A look from the trip's other end, or on a route priced by
  risk or lines, is not run; one whose way meets its cut in a harbour part is dropped.
- A tide-gate route, or one waiting on the way, whose route check signalk-underkeel fails answers
  underkeel's error. Before, the first plan's reply stood in its place with "the route check does
  not pass the route": its fallback route, or its refusal with the lowest-risk route offered again.
- A route already proved is offered when building a larger region's chart index fails other than as
  too large, with `region: { widened: false, reason }`, which the panel shows, its file paths
  hidden; the failure replaced the route.
- A harbour stage that reaches the work limit refuses the plan with the work limit; with
  `fallback: true` it was answered with a whole-trip fallback route.
- A search stuck at an end with the way along the charted lines in hand runs the harbour stage,
  where 0.7.0 took the lines' way without it: the harbour stage's way stands when it passes and the
  one rule (Changed, above) prefers it.
- With `fallback: true` (the panel's lowest-risk route), the harbour stage tries each of its
  handovers to a harbour end without the fallback before any with it, so ways that pass are tried
  before any across a shoal. A harbour part that takes over legs of a fallback part is marked as
  a fallback too, so the plan offers the fallback route asked for instead of refusing it for a
  failing leg.
- A request's `boatRoutes: false` reaches the plan: with `preferLines`, the route keeps to every
  line laid out for the draft, as documented. 0.7.0 validated the field and dropped it, so it kept
  to the boating routes wherever the region had them.
- Waiting places and the detours to them are judged at the request's cross-track limit, not at
  signalk-underkeel's default.
- The corridor of a long trip is found for the vessel's draft when the request gives none, as the
  plan's sessions are; 0.7.0 took 2 m.
- A plan no longer asks the planning API about a reversed time window: a short trip at a low speed
  asked about a box the boat reaches only after the session's window ends (Compatibility, above).
- The way along the charted lines:
  - no longer stops, beside a line that fails on many legs, before it reaches a line that
    passes, as 0.7.0 could;
  - when joining an end to its nearest lines gives no way, joins it to further lines near it as
    well, so a line beyond the nearest one can give the way; where the nearest give a way, the end
    is joined as in 0.7.0;
  - no longer joins two lines that run along one another at a point that moved by hundreds of
    metres with the order the chart listed them in;
  - for the shorter route, turns where two lines cross only where the lines give no way otherwise,
    as the plan's own way does; 0.7.0 turned at every crossing there.
- A search for a way shorter than a route in hand that finds none because the bound turned its
  arrivals away searches again by length alone, where its weights could hide a shorter way. With
  preference lines, a way so found replaces the way along the lines only when it is shorter
  outright, not by the slack a way kept to the lines is allowed. A search that finds no shorter way
  says so instead of searching for a fallback.
- The band refinement no longer returns a way that does not start at the route's start.
- A route along the charted lines that the plan took without `preferLines` credits the FTIA's lines
  it keeps to in `attributions`.
- A trip whose chart index region would reach past the 180° meridian has it clipped there instead
  of being refused by signalk-underkeel; a trip across the meridian is refused (400) with that
  reason. A trip whose search region crosses the meridian is still refused, with the planner's
  reason.
- The panel aborts a plan that a later plan or a dragged waypoint took over, and its "building the
  chart index" line no longer writes over the later result; showing or hiding a route no longer
  turns the Plan button on mid-plan.
- The legs beside a dragged waypoint are checked for when the boat sails them under the plan on the
  chart, its departure and waits, not for leaving now. A drag that the host or the planner does not
  answer, or a route moved again meanwhile, says so instead of "Planning…".

### Performance

- Plans take less of the server's time and memory, with the same routes: the charted lines are
  prepared once per search session, or once per plan over a prepared chart index, and the search and
  the pricing of legs do less for each square. Measured during development on a Jetson (median of 3,
  other load present; plan §6), GK Port–Stenskär took 11.3 s where it took 15.7 s without these
  changes, Parainen–Nauvo 4.1 s where it took 6.7 s.
- The shorter route is not looked for beside a route that lies so near the straight line between
  its ends that no way could save enough.
- Drawing a route tight repeats less work. On the stored routes a reply's `work` fell by at most
  2.1 %, the routes the same.
- A request's later searches (the tide gate's fallback search, a harbour stage's fallback pass and
  the gate's plan leaving now) reuse the verdicts its earlier ones met at the same time window
  instead of asking the planning API again.
- A trip planned in a corridor is not prepared again after its plan, and a request for one of the
  trips whose corridor the planner remembers (README) asks signalk-underkeel for that corridor, as
  held, before surveying and building again, also when its build finished after the request that
  started it was answered 503.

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
