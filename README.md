# Safe-Water Route Planner

A Signal K server plugin and Freeboard-SK extension that plans the shortest route through water
deep enough for the boat, between the start and destination of a route you draw. Every leg of a
plan is checked by [Under-Keel Awareness](https://github.com/KEGustafsson/signalk-underkeel)
(signalk-underkeel) the same way its `/route-check` checks a route: a corridor of the cross-track
limit plus half the boat's beam (with signalk-underkeel 0.7.0, plus its **Least position buffer**
setting instead), scored by P(UKC < 0) from the chart's survey quality, the water level forecast,
draft and waves. A plan reads no GNSS: position error is underkeel's look-ahead's, underway.

![The route planner panel in Freeboard-SK with a route planned from Gullkrona to Stenskär harbour](docs/images/route-planner.jpg)

_Gullkrona to Stenskär harbour in the Nauvo archipelago, planned through the narrow channels for a
0.9 m draft. Chart: Traficom S-57 WMS, CC BY 4.0; depths: Traficom INSPIRE WFS, not for
navigational purposes, so every leg is `unverified`._

**Advisory only.** A plan is a suggestion written into your route as an unsaved change. Check
every leg on an official chart before you sail it. The plugin never sends autopilot or steering
commands.

## Requirements

- Signal K server 2 with Freeboard-SK and its Plotter Extensions support.
- signalk-underkeel 0.7.0 or later, installed, enabled and with its chart index built; 0.19.0
  is the version released with this one. The planner uses its charts, water level and vessel;
  it builds no chart index of its own.

Without signalk-underkeel the plugin status reads "Waiting: signalk-underkeel 0.7.0 or later is
not running" and `/plan` answers 503 with that reason.

On Open Data Charts use signalk-underkeel 0.10.0 or later. It reads the seams between the
charts' tiles as water, reads their dredged and swept areas with a stated depth as dredged in any
country, and derives fairway centre lines from those areas where the charts carry none. With
earlier versions routes on Open Data Charts may find no way through narrow passages, or go round
them. With signalk-underkeel 0.12.0 or later and charts that carry the FTIA's register (Finland),
the planner follows the FTIA's own navigation lines on the charts, as on the Traficom WFS, and is
held to the charts' bridges, restricted areas and traffic lanes.

With signalk-underkeel 0.13.0 or later a plan takes the water level of the region it is planned
in, wherever the boat is: with FMI, the forecast across the region, the lowest for depth and the
highest for bridges. With an earlier one and FMI, a trip more than 30 km from the boat has no
water level and is planned at chart datum. From 0.13.0 a bridge whose clearance states no datum, as the
FTIA's bridge register on the Traficom WFS and Open Data Charts, is held to the water level
where one is known, in place of a fixed 2 m of rise: 0.12.0 routes a boat 4 m high round a 6 m
bridge.

Plans are fastest with signalk-underkeel 0.11.0 or later, which answers a planning session's
box and leg queries in about two thirds of the time of 0.10.0, with the same answers.

With signalk-underkeel 0.14.0 or later a plan's search runs in underkeel's request thread, not
on the Signal K server's own thread: the server keeps handling deltas and requests while a route
is planned. The request thread reads the water level as it stood when each of the plan's
sessions took its turn; on the server's thread a forecast fetched mid-plan reaches the rest of
the search. From the same level the plan is the same, except where the search reaches a chart
block not loaded yet (one compressed to over 256 kB): the server's thread reads no coverage
there until the block has loaded, and the request thread reads the block when it can. With an
earlier signalk-underkeel, or with its **Run route work in a thread of its own** cleared, the
search runs on the server's thread as before, as it does when underkeel's thread cannot take
the plan.

With signalk-underkeel 0.15.0 or later a plan's work, and so whether a plan near its work limit
is offered or refused at the limit, does not depend on the plans that ran before it, except
where a depth block's read failed (`docs/DEVELOPMENT-PLAN.md` §2.1); with an earlier one it can.
signalk-underkeel 0.15.0 refuses a planning window that is reversed or reaches outside its
session. This planner asks none; planner 0.7.0 did, so upgrade it together with
signalk-underkeel 0.15.0.

With signalk-underkeel 0.19.0 or later the lowest-risk route (below) can pass over an obstruction in
a dredged channel whose depth the chart does not give, that leg marked `unverified`; an earlier one
counts it as 0 m deep and fails the leg. Update this planner first: 0.9.0 and older take such water
for closed.

With a signalk-underkeel that serves planning boxes (it lists `prepare` in its planning API's
`features`), a trip past its chart box around the vessel is planned on a planning box it builds
for the trip's region, from the same charts, behind the chart box. The first plan of a new region
waits for that build, which can take minutes on a Raspberry Pi: the panel says so and plans again
by itself while the build runs. The region built first is the trip's ends and a quarter of its
length around them; a route no way leaving that region could beat stands, and any other is
planned again in the search's whole region. signalk-underkeel 0.8.0 keeps the index it built on
disk, so a later plan in the same region, also after a restart, is made in seconds. Without
`prepare` the planner plans on the chart box alone, and legs past it come back `unverified`.

A trip too long for any planning box the machine builds is planned in a corridor, when
signalk-underkeel 0.8.0 or later also serves `survey` and `corridor` (with its Traficom WFS depth
source). The planner finds a coarse route on underkeel's depth survey of the trip's region, and
underkeel builds a planning box of a band a few kilometres wide along it. Past the band the chart
reads no coverage. With signalk-underkeel 0.12.0 or later the survey carries the FTIA's fairway
network, and the coarse route keeps to the fairways laid out for the boat's draft where they are
not much longer. The survey and the band are downloaded first, which takes minutes. A trip
planned in a corridor may be up to 100 nm long, and its search may take longer, in proportion to
the trip: about half a minute on a Raspberry Pi 4 for 50 nm. The planner remembers the corridor
of each of the last eight trips, and plans the trip asked for again on it while
signalk-underkeel still holds it, without surveying again.

## Use

1. In Freeboard, draw a route from where you are to where you want to go. Two points are enough.
2. Open **Route planner** from the map toolbar and pick the route. Choose where to start (the
   boat's position or the route's first point), the route (**Shortest route** or **Route using
   fairways**) and whether to wait for the tide, then press
   **Plan through safe water**.
3. The route's points are replaced by the plan as an unsaved change, with each leg's status and
   P(UKC < 0) in the panel. The route's first and last points keep their names. Save the route,
   or undo the change, in Freeboard's route editor.

A wait for the tide leaves at
the earliest time every leg passes, and when no departure does, may also wait at an anchorage on
the way. The row under it shows the draft and the air height (signalk-underkeel's, which are
Signal K's `design.draft` and `design.airHeight` unless set there) and the route check's
cross-track limit, speed and accepted
risk; **Change** sets them for the plan, the risk as low, normal or high (a tenth, once or five times
signalk-underkeel's setting). Under the air height field the panel gives the clearance a bridge
or an overhead cable must have, the air height and signalk-underkeel's air margin together, and
with no air height set it says that bridges and overhead cables are not checked. A draft or an
air height typed in the panel holds for the plans asked until the panel is closed. Under a
result the panel says which of these values the route on the chart was planned with. Drag a waypoint of the planned route and the legs on either side of
it are planned again. The panel keeps its choices in the browser. Freeboard finds the planner as
the `routePlan` service of its `navigationSafety` services.

To plan on depth data marked not for navigation, such as the Traficom WFS, turn on **Plan on
depth data marked not for navigation** in the plugin's settings; every leg on it stays
`unverified`.

When no route passes the check, the panel says why: land or shoals close every way, the only way
through is water the check cannot verify (no chart coverage or an unassessed survey), the start
or destination is not in water the check passes, or the search reached its work limit. The panel then offers **Show the lowest-risk route, risky
legs marked**: the lowest risk-weighted route through charted water, never over land, its risky
legs marked by the route check. It may also pass where the chart leaves something out, under a
bridge without a charted clearance or over an obstruction without a charted depth, with that leg
marked `unverified` and the reason in the table: check it yourself. It never passes under a bridge
charted too low for the boat. On a long trip, where the search works in coarse squares, each stretch
it cannot pass is planned once more as a short trip of its own before the route is shown.

Under the result, **Legs to check** lists only the legs that are not `ok` or that fit only at the
boat's own width, neighbouring legs with the same reason in one row, and the table below it every
leg. Click a row in either to zoom the chart to it. In a Freeboard that takes data overlays its
legs are also drawn on the chart, with a mark at the worst point of a leg that fails or is
`marginal`, or beside one that fits only at the boat's own width. The reason given for such a leg
is the land, rock, wreck or obstruction at that point, or the charted depth there, with ± two
standard deviations of its survey: 5 m in a poor survey can fail a draft of 2 m. Shallows close
beside the leg's corridor can fail it too; the reason then gives how far outside they lie.

![The last leg to Stenskär picked in the list of legs to check: the chart is zoomed to it and draws it, with a mark at its worst point, and the list says that the depth charted there is 0 m](docs/images/route-planner-leg.jpg)

A start or destination clicked on land, with no water the check passes nearby, is refused for that
end ("no water the route check passes within 500 m of the start"), not for the work limit. A quay
in a depth area charted only as 0–3 m, as at many guest harbours, is read at its shallow bound,
0 m, so a route to it is offered only as the lowest-risk route, the leg to the quay marked `fail`:
steer it by eye.

## How a plan is made

1. The straight line between start and destination is checked first; when it passes, it is the
   plan.
2. Otherwise the region around the two points is divided into squares, coarse in open water and
   finer near land and shoals. A square is free water when every point in it, with the corridor
   around it, passes the check over the whole trip's time window.
3. A\* finds the shortest path through free squares, and string pulling straightens it into as
   few legs as pass the check. A fine grid in a band along that route is then searched again, so
   a route the squares led round the long side of an islet takes the short side. With
   signalk-underkeel 0.8.0 most of these legs and squares are settled on its raster of the
   chart's own tiles instead of asked one by one: the same answers, for a sixth of the work on
   the 13 nm trip measured.
4. signalk-underkeel's route check checks the final route at its departure, each leg at its own
   arrival time. The statuses you see are that check's.

When signalk-underkeel's route check lists navigational warnings (signalk-underkeel 0.17.0 or
later, from
[signalk-navwarnings](https://github.com/KEGustafsson/signalk-navwarnings) in the same server),
the plan's `check.navWarnings` lists those of every part of the route, each once, with the warning
sources serving the route's waters and their state, and each leg names the keys of its own. They
do not change the route or any status. When any part's check did not list them, `check.navWarnings`
is `{ "checked": false, "reason": "…" }`. No warning listed is not clear water.

A sound or fairway narrower than the corridor (the route check's cross-track limit plus half the
beam) is planned through at the harbour corridor, no cross-track limit: the hull on its line, half
its beam each side. The search runs at that corridor, and water only it passes costs 5 % more per
metre, and 300 m for each passage entered (on **Route using fairways** 100 % more per metre, and
nothing for entering), unless it lies on a charted fairway line laid out for the boat's draft: the
route keeps your corridor where the way round costs less and follows the fairway through a sound
where it does not. The legs your corridor does not pass are checked at the harbour corridor
(`xteLimit: 0`) and named in the panel: keep to the fairway there. Each tells what keeps it out of
your corridor (`beside`, what the route check says of the leg there). A request with
`narrows: false` turns this off.

`docs/DEVELOPMENT-PLAN.md` describes the design and each milestone (R1–R5).

## REST API

Base `/plugins/signalk-route-planner/v1`, open to logged-in readonly users. `POST` bodies are
JSON sent as `application/json`; any other type is answered 415.

| Route           | Answer                                                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /status`   | `{ state: "ready", provider, work, defaults }` or `{ state: "off", reason }`                                                                                      |
| `POST /plan`    | 200 with the planned `route`, its `length`, `status` and the route check; 422 with a `reason` when the trip is refused; 503 with `errors` when it was not planned |
| `POST /prepare` | 200 or 202 with `state`: the chart index of the trip's region, asked for ahead of its plan                                                                        |

A `/plan` body carries `from` and `to` as `[lon, lat]`, and optionally `departure` (ISO 8601),
`speed` (m/s), `xteLimit` (m), `probability` and `draft` (m); unset options take
signalk-underkeel's route-check settings. `accept: ["NOT_FOR_NAVIGATION"]` plans on depth data
marked not for navigation (its legs stay `unverified`); without `accept`, the plugin setting
**Plan on depth data marked not for navigation** decides. Where no water level is known the
route is planned at chart datum, and its legs are `unverified` with `WATER_LEVEL_FALLBACK`.
`fallback: true` returns, when no
route passes, the lowest risk-weighted route through charted water with its risky legs marked. Start and destination may be at most 60 km apart, or 100 nm where signalk-underkeel serves
its depth survey: such a trip is planned in a corridor, or in a planning box where the machine
builds its whole region, with a corridor's work budget either way.

Where a reply states `work`, it is the work of the whole request: a trip planned again in a wider
region counts both plans, and the shorter route (`shorter: true`, below) counts in it. A plan
stopped in signalk-underkeel's request thread is the exception (below).

A plan stopped while it runs (the plugin stopped or restarted, the client gone) answers 503 with
why it stopped in `errors` and the `work` counted until then, never a route; the panel shows it as
"Not planned". `work` is left out when none was counted. signalk-underkeel can answer a plan
stopped in its request thread 503 without the plan's reply: the work done there is then not
counted, and `work` is short of the work done, or left out. A plan signalk-underkeel fails answers
underkeel's status with its error in `errors`, but underkeel's 422 (no draft configured) as 503: a
422 is only ever the planner's refusal of the trip.

`defaults` gives the settings a plan takes unless the request sets them: `speed` (m/s),
`xteLimit` (m) and `probability` from the route check, and the boat's `draft` (m) while
signalk-underkeel states one. With signalk-underkeel 0.14.0 or later it also gives `airMargin`
(m), the room kept above the air height under a bridge or an overhead cable, and the boat's
`airHeight` (m) while signalk-underkeel states one; `airMargin` without `airHeight` means a
plan whose request gives no `airHeight` is checked against no bridge or cable. Neither is given
for a provider that does not give the planner its bridges (feature `objects`). `work` gives the plan's work budget and, once a plan of at least 100 000 work units has run, the
work units a second this machine does and what the budget takes here (`unitsPerSecond`,
`budgetSeconds`). The plugin's
setting **Work budget per plan** sets the budget a plan has at least; a longer trip is given more,
in proportion to its distance. A trip in a busy harbour that is refused at the work limit plans
with a larger budget, at the time the status says it takes.

An offered route lists the open data it leaned on in `attributions`, with the credit to show
beside it, and the panel shows it under the plan: the Finnish Transport Infrastructure Agency's
navigation lines when the route kept to them, Traficom's WFS depths when a leg crossed them. A
route that used neither lists none.

While signalk-underkeel builds the chart index for a trip's region, `/plan` answers 503 with
`preparing: true` and a `Retry-After` header; ask again then. `POST /prepare` with the same body
starts that build without planning and answers at once (`state`: `ready`, `preparing`, or `none`
for a trip no index is built ahead for, as while another trip's is built); the panel asks it when you pick a route or a start, so
the index is built while you choose the route's options. A region too large to build on the
machine is 413 with underkeel's reason. Two indexes are built at most at once: a trip that needs
a third is answered 503 with `Retry-After` and no `preparing`. A build no request has waited on
or asked for in 90 s is stopped, and starts again when the trip is asked for. When a route is
planned on the index at hand and building a larger region's fails, the route is offered, with
`region: { widened: false, reason }` unless the region was too large for the machine.

A fairway narrower than the search can resolve is followed along its charted navigation line.
Under a bridge, where the fairway's swept areas leave a gap, a leg on the line is held to the
line's guaranteed depth, flagged `FAIRWAY_GAP`; the panel names it "under a bridge, on the fairway
line". Underway, signalk-underkeel warns when the live fix is wider than the swept water left past
the hull on the leg the boat is on.

`shorter: true` asks, beside a route that passes, for a much shorter way along the charted lines
over a short stretch the route check fails (a gap of up to 300 m between two lines' ends is
crossed too), such as a harbour passage charted only as 0–3 m
between two swept parts of a fairway: the reply lists it as `shorter` (its route, `length`,
`saves`, `failing` metres and legs, the failing ones `fail`) when it saves at least 1 km and 10 %
and fails over at most 300 m of water the fallback may cross. The panel offers it with a button
and writes it only when you pick it. It is never the plan's route. It is looked for on the work
the plan left, and its work counts in the reply's `work`; it is not looked for beside a route
that lies so near the straight line between its ends that no way could save enough.

`narrows: false` keeps every leg but a harbour stage's to the request's corridor; by default a
passage narrower than it is planned at the harbour corridor (above), in parts the reply marks
(`check.parts[].part: "narrows"`, `xteLimit: 0`).

An end in a harbour narrower than the corridor (a guest harbour in a river, a marina) is planned
out to open water in a harbour stage at the harbour corridor. The planner looks for that water up to
3 km from the end (`harbourMetres`), on at most a quarter of the request's work budget
(`harbourShare`); an end it finds none for within that is refused for its own reason. A point
alongside a quay leaves by a short berth leg the reply marks (`berths`, and `underway` for the status of every other leg). A
berth leg may touch its quay (the route check's `LAND`); a leg whose own line crosses land
(`LAND_CROSSED`, signalk-underkeel 0.8.0) is no berth leg and no leg of any route, so a boat
behind a breakwater is routed round it or refused with the reason.

The plan is the route passable now: each stretch is checked at the water the boat meets there,
leaving at the departure at its speed, so a bar the tide covers while you cross it is used though
it dries later. When the route holds only for that timing, the reply says so
(`timing.holds: "now"`) and the panel says to plan again if you leave later: every leg passes
as the boat sails it along this route from the departure, at any speed from 16.7 % slower to
20 % faster than its own (the speed divided by 1.2 to the speed times 1.2).

With `latestDeparture` (ISO 8601, at most 24 h after the departure), a route that passes only at
some states of the tide is offered leaving at the earliest departure up to then at which the route
check passes every leg as the boat reaches it (`departure`, `gate`). The panel offers it as "wait
for the tide, at most". When the gate finds no departure for its route, the plan leaving now is
offered with `gate.waitMinutes: 0` if it passes. Timing cut short by the work limit is refused (422)
and names the limit in `gate.reason`; timing cut short by a planning API error answers as any plan
signalk-underkeel fails does (above). Neither gives a route. With `waitEnRoute` as well, when no
single departure passes, the boat may wait on the way, in water with room to swing at anchor, as
long in all as it may wait to leave (`gate.waits`): for two bars too far apart to cross in one high
water. It waits at a charted anchorage, or at one of up to ten `waitPoints` of your own, when one of
them serves: on the route, or within a nautical mile of it by a detour out and back, which counts as
waiting. Each wait names its `place` (`user`, `anchorage` or `route`). A long route with a long wait
can hold too many times to weigh on a small computer: past 3 million the plan is refused with "the
wait schedule reached its size limit" (a day's waiting on 120 km of open water holds 2.7 million).

`airHeight` (m above the waterline; unset, signalk-underkeel's Air height or Signal K
`design.airHeight`) keeps the route off bridges and overhead cables the mast does not clear by
signalk-underkeel's air margin (its **Air margin** setting from 0.13.0, 0.5 m unless set and in
earlier versions) at the highest water of the trip. signalk-underkeel holds every leg to them and to its hard
rules, entry-prohibited areas and traffic lanes sailed the wrong way, and the planner never trades
them for distance; a signalk-underkeel too old to check bridges is refused an air height.

With `preferLines: true`, where signalk-underkeel lists lines in the region (leading lines
`NAVLNE`, recommended tracks `RECTRC`, fairway navigation lines laid out for the boat's draft and
the boat's own tracks), the route keeps to them when that costs less than about 15 % more
distance, to starboard of a two-way line. It is off by default: it costs work, and the field
trials have yet to show it makes routes better. A line is laid out for the boat when its design
draft takes the draft or, where it states none, the depth it is swept to does. Where the region
has boating routes (the FTIA's VL4–VL6), the route keeps to those and not to shipping fairways
alone, as a small craft keeps out of the way of ships in a narrow channel; `boatRoutes: false`
keeps to every line. The swept depths and the boating routes are stated by signalk-underkeel
0.12.0 or later; an earlier one reads the FTIA's design draft of 0 as 0 m, so a line with none
stated is left out at any draft, and boating routes are not told from shipping fairways.

Every offered route states its `risk`: the chance that some leg has UKC < 0, its legs taken as
independent. `riskWeight` (0 to 100, default 0, the shortest route) adds a cost per metre in
proportion to the water's P(UKC < 0) over the accepted probability, so the route keeps away from
the margin at some length. `riskBudget` refuses a route whose risk is over it. `alternatives:
true` plans the shortest, balanced and safest routes, each proved on its own, offers the first
within the budget (`chosen`) and lists each with its length and risk, or why it is refused; one
that bought no less risk for its length is marked `dominatedBy`.

## Documentation map

| Document                    | Contents                                          |
| --------------------------- | ------------------------------------------------- |
| `docs/DEVELOPMENT-PLAN.md`  | design, safety invariants, algorithms, milestones |
| `docs/release-checklist.md` | the checks to run before a release                |
| `docs/trials.md`            | field trials on Turku, Miami and Open Data Charts |
| `AGENTS.md`                 | how to work in this repository                    |

## Licence

EUPL-1.2, as signalk-underkeel.
