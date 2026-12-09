# Field trials

`npm test` runs the search on a synthetic chart. The field trials run it on real chart data, in
two areas with different data and different harbours, and the Open Data Charts trial below runs
it through a Signal K server with the plugins it works with. They show what a change does on water that
exists.

```sh
npm run build                     # this package's lib/
(cd ../signalk-underkeel && npm run build)
npm run trial                     # every case
npm run trial -- miami            # one area, or one case by name
```

The trials need network. They download the Traficom WFS and NOAA ENC cells once into
`data/trials/` (git-ignored), and they need a built signalk-underkeel 0.8.0 or later checkout
next to this one, or at `UNDERKEEL_DIR`. Each case writes its reply to
`data/trials/<case>.json` and its legs with their statuses to `data/trials/<case>.geojson`. The
run exits 1 when a result does not meet the expectation in `scripts/trials/trials.json`.

Every case is planned for a 1.8 m draft, at 3 m/s, unless it sets its own, and by default with
the water at chart datum (σ 0.2 m), so the results do not depend on the tide or the day; a case
may model a tide instead (`miami-meloy-channel-tide`). The harness gives the planning API the
window's highest water as well as its lowest, as the plugin does. The work limit is raised, so a trial tells
whether the search finds a route apart from whether it does so within the Raspberry Pi budget
(`docs/DEVELOPMENT-PLAN.md` §6).

Each case also caps its work (`workAtMost`), in underkeel work units. The cap catches a change
that makes the search do more work than it did; it does not hold a case to the plan's normal
budget (`DEFAULT_PLAN.maxWork` in `src/plan/options.ts`, `docs/DEVELOPMENT-PLAN.md` §6), which
the raised limit lifts. `npm run trial -- --profile` shows where the work went.

Run the trials for every change to the search or the plan. When a change moves a result for a
good reason, update the expectation and the table below in the same pull request.

## Turku guest harbour → Nauvo guest harbour (Finland)

Data: the Traficom INSPIRE WFS (`DepthArea_A`, `Sounding_P`) through signalk-underkeel's WFS
client. It is not for navigation, so every leg is at best `unverified`. It carries no survey
quality, so each case assumes a CATZOC.

| Case                      | Assumed CATZOC | Result (2026-11-22)                                                  | Work (before: steered, unsteered) |
| ------------------------- | -------------- | -------------------------------------------------------------------- | --------------------------------: |
| `turku-guest-harbours-b`  | B              | 19.9 nm, 31 legs: harbour stage, route with a narrows, harbour stage |             13.8 M (9.8 M, 9.6 M) |
| `turku-guest-harbours-a1` | A1             | 19.1 nm, 32 legs: harbour stage, route with a narrows, harbour stage |             10.8 M (9.5 M, 9.2 M) |

- Narrows (plan §4.1 step 14, 2026-11-22): the main search runs at the harbour corridor with
  narrow water off the fairway lines priced, so both routes cross one stretch the 10 m xte
  corridor does not pass in a `narrows` part, 0.6 nm shorter at A1 than before. The search at the
  harbour corridor is fine and asks about smaller squares: B took 13.8 M work against 9.8 M, A1
  10.8 M against 9.5 M, and B with lines 14.5 M against 10.8 M.
- The work in brackets is from 2026-11-21, before narrows; it has not been re-run unsteered since.
- Hull corridor, corner cutting and the bounded search (2026-11-22, later): a corridor is the
  xte limit and half the beam, no position buffer, so the stretch that needed a `narrows` part
  passes at the 10 m xte limit itself. B: 19.8 nm in 28 legs, harbour stage, route, harbour stage,
  12.4 M work; A1: 19.0 nm in 34 legs, 9.7 M; B with lines 19.9 nm, 12.9 M.
- Band refinement (plan §4.1 step 16, 2026-11-23; its grids are in `src/search/band.ts`): B:
  19.77 nm in 54 legs, 14.8 M work; A1: 18.97 nm in 49 legs, 12.3 M. Each case's work cap is its
  `workAtMost` in `scripts/trials/trials.json`.

- The raster field (plan §4.1 step 17, 2026-11-23): the same routes, leg for leg, as the code
  before it gave in the same run (B 19.77 nm in 54 legs, B with lines 19.91 nm in 38, A1 18.97 nm
  in 49), for 6.27 M, 5.46 M and 5.24 M work against 14.80 M, 12.94 M and 12.33 M. What is left
  is the fallback's: its searches weigh each verdict's risk and flags, which the field does not
  give, and ask the chart for every leg.

- Eased joints (plan §4.1 step 12, 2026-11-24): the harbour stages no longer turn at their
  handovers. B 19.73 nm in 55 legs, B with lines 19.86 nm in 38, A1 18.97 nm in 49, for about
  10 000 work more each.

- Work (unsteered) is the same case with steering off (`steerShare: 0`), as planned before the
  search was steered along a coarse path (`src/plan/steer.ts`).
- Both routes are fallback routes (the Aura river, below). Since R3d the planner first searches
  strictly at the boat's own timing before it offers one, which adds about 1.2 M work.
- With the work to spare, the finer pass after the steered one searches again without the guide
  (plan §4.1 step 3), so steered and unsteered plans come out alike. Steered alone, the first
  pass took 5.4 M and 5.4 M, and the A1 route was 21.3 nm: its guide keeps the fallback to water
  the coarse pass found free. Either way the route part is `unverified` and the harbour-stage legs
  in the Aura river `fail`.
- The Aura river is one 0–10 m depth area in the WFS, so its harbour-stage legs come back
  `fail`, at a charted 0 m. The river is deep enough on the chart; the WFS does not say so.
- The Nauvo end reaches the guest harbour through its harbour stage, `unverified`.

## Nauvo → Kaldö through Killingholms sund (Finland)

`nauvo-killingholm-narrows`, on the Turku WFS cell, plans from the basin off Nauvo guest harbour
(21.91646 E, 60.19741 N) east to the fairway off Kaldö (22.00774 E, 60.21079 N) for a 0.9 m
draft at the route check's default xte of 30 m, at the plugin's default 1.2 M work budget. The
FTIA's navigation line through the sound is laid out for 4.3 m, and the WFS land is 19.7 m from
it at 21.926 E.

| Run                         | Result                                                     |   Work |
| --------------------------- | ---------------------------------------------------------- | -----: |
| narrows (2026-11-22)        | 3.2 nm, 10 legs through the sound: route and narrows parts | 1.19 M |
| before narrows, 12 M budget | refused at the work limit                                  | 11.2 M |
| before narrows, xte 10 m    | 5.4 nm round Svartholm to the north                        |  1.8 M |

With the raster field (2026-11-23) the case takes 0.43 M work and comes out 3.096 nm in 8
legs, 6 m shorter than the 3.099 nm in 6 legs the code before it gave in the same run for
1.14 M: at that budget its band refinement ran out of work.

## Parainen → Nauvo guest harbour (Finland)

`parainen-nauvo` plans from the water off Parainen to Nauvo guest harbour, with the draft,
speed, corridor, CATZOC and index build its entry in `scripts/trials/trials.json` sets: the trip
the raster field was measured on, as a plan on the plugin's own Traficom WFS cell makes it. Its
index is built as the plugin builds one (`edge`: tiles across a swept area's edge two zooms finer
than the leaf zoom); at the leaf zoom alone the swept fairway out of Parainen does not pass and
the trip is refused.

| Run (2026-11-23)        | Result                                                    |   Work | Time (Jetson Orin) |
| ----------------------- | --------------------------------------------------------- | -----: | -----------------: |
| before the raster field | 13.14 nm, 26 legs: narrows, route, narrows, harbour stage | 4.99 M |             13.5 s |
| with it                 | the same reply                                            | 0.71 M |              3.4 s |

On signalk-underkeel with the shore of the Traficom WFS cell drawn at the edge zoom (pyramid
version 13, 2026-11-24) the same reply takes 0.90 M: its index holds more tiles along every
shore. The case's cap is its `workAtMost` in `scripts/trials/trials.json`.

## Miami from sea (Florida)

Data: NOAA ENC cells `US4FL2AI`, `US5MIACC` and `US5MIACB`, official and public domain. The
start is at sea off South Pointe, 25.760871 N, 80.125431 W.

| Case                        | Result (2026-11-22)                                                     | Work (before: steered, unsteered) |
| --------------------------- | ----------------------------------------------------------------------- | --------------------------------: |
| `miami-fisher-island-basin` | 1.02 nm, 6 legs through Government Cut, one narrows leg at the basin    |             0.69 M (2.5 M, 2.5 M) |
| `miami-bayside`             | 3.66 nm, route then harbour stage; unassessed water in it is marked     |           23.4 M (26.0 M, 25.8 M) |
| `miami-beach-marina`        | refused: Meloy Channel is dredged to 1.7 m (2025), shallower than 1.8 m |              2.7 M (2.9 M, 2.9 M) |

- Hull corridor (2026-11-22, later): Fisher Island basin, 1.02 nm in 4 legs, all at the xte
  limit with the hull's half-beam, no `narrows` part, 0.44 M work; Bayside 3.63 nm, 22.5 M.
  Beach Marina is refused for the same reason in 5.5 M: with the narrower corridor more of the
  water near the marina is free, and proving no way through it asks about more squares.
- With narrows the main search names the free water near an end it cannot join, so an end in a
  marina goes to its harbour stage without a second search at the request's corridor: Bayside and
  Beach Marina take less work than before.
- The raster field (2026-11-23): every Miami case answers as the code before it did in the same
  run. Fisher Island basin 1.02 nm in 5 legs for 0.55 M work against 0.65 M (2.2 s against
  2.4 s), Bayside 3.63 nm for 18.8 M against 22.5 M (62 s against 69 s), Beach Marina refused
  for 5.3 M against 5.5 M (18.4 s against 17.9 s). The gain is small here: these charts carry
  survey quality, so a verdict counts tiles out to the chart's position reach, and a leg is
  settled on the raster only where every cell that far from it passes, or where the reach is
  too wide to scan, only where land lies in its corridor; Bayside's work is its fallback's.

- Bayside's route is the fallback's, at risk 0.99 steered or not. Most of its work is the strict
  searches R3d runs first at the boat's own timing; the steered first pass alone took 19.7 M. The short Fisher Island and
  Beach Marina trips share a leaf or finish before steering pays, so their work is unchanged.

A refusal over water another time's tide could open asks again at the boat's own timing
(plan §4.3, R3d): `miami-beach-marina` does, for about 0.5 M of its work, and is refused there
too.

`miami-meloy-channel-tide` plans into Meloy Channel with a modelled tide (0.0–0.7 m above
MLLW) and up to 12 h to wait. The gate finds the route's last leg touches a 0 m band at the bank,
which no state of the water level clears, and refuses naming that leg: the gate does not trade a
wait for a leg the tide cannot open.

A case's work is the same in a run of every case as alone (2026-12-09). The Miami cases share
one index, and signalk-underkeel keeps the raster blocks a plan painted for the plans after it:
a kept block cost less work, so `miami-fisher-island-basin` did 611 742 work units after
`miami-fisher-island-alternatives` and 653 708 alone, `miami-bayside` 20 920 552 and
20 962 518, `miami-beach-marina` 5 332 911 and 5 374 877. Each plan now gives its sessions a
scope of its own, which underkeel charges the blocks to, and every case does its alone figure
in the full run. `miami-meloy-channel-tide`, whose tide is modelled from its departure, did
3 818 941, 3 818 949 or 3 818 957 from one run to the next: its arrival windows were on the
clock's minutes, so its work went with the second of the minute it departed at (3 818 747 or
3 818 755 once the gate no longer asked a slot past its session's end, plan §4.3 step 8). On
minutes from the departure it does 3 818 747 at any second.

`turku-guest-harbours-b-lines` plans Turku to Nauvo with `preferLines` on the WFS cell with the
FTIA's navigation lines (474 of them in the area): in the same run as the table above
(2026-11-22), 20.0 nm in 51 legs, keeping to the lines, against 19.9 nm in 31 legs without them
(`turku-guest-harbours-b`), for 14.5 M work units against 13.8 M. A search with lines is not
steered: the guide would drown their discount.

Drawing routes tight (plan §4.1 steps 3 and 4) took the Turku cases from 37 and 40 legs to 32
and 30, 20.2 nm to 19.8 nm and 21.3 nm to 19.7 nm, and the harbour stages' failing legs from 10
and 11 to 7, for about 4 M more work units each: about 0.3 M for the tightening, the rest for
A\* run again at the finer greed without the guide.

`miami-fisher-island-alternatives` plans the same trip with `alternatives` (R4). The shortest
route is 1894 m at risk 0.032; the balanced one (α = 2) 1903 m at 0.026, every leg `ok`. The safest
(α = 10) comes out 1900 m at 0.050 with a marginal leg: in Government Cut the squares' box
verdicts all read marginal, coarser than a leg's corridor, so the larger weight finds no safer
line, and the reply marks it `dominatedBy: "shortest"` rather than offering it as safer. The three
plans took 7.9 M work units together.

- Miami Beach Marina is a pier field. The harbour corridor touches a pier almost
  everywhere in its basin, and the only way in, Meloy Channel, is shallower than the draft at
  chart datum. The refusal is the right answer; a shallower draft or a tide gate (R3) would
  change it.

## R2's exit trial: Turku guest harbour → Utö, 50 nm (Finland)

`npm run trial:r2` (`scripts/trials/r2-exit.js`) plans a trip past any planning box on
signalk-underkeel's own planning boxes, depth survey and build processes, with a chart box around
the start, as the plugin runs them. Run it in a memory limit to measure a machine's budget: the
build processes size their heaps from it, and `TRIAL_CGROUP` names the cgroup whose peak is
reported. The script's header says what it keeps between runs.

| Run (2026-11-19), 2 GB limit, 512 MB build heap | Result                                                                 |
| ----------------------------------------------- | ---------------------------------------------------------------------- |
| Planning boxes                                  | search region 33 039 km², trip region 4 972 km²: both 413              |
| Depth survey                                    | 258 s, about 30 000 depth areas                                        |
| Corridor (1.5 km each side, 3.5 km at the ends) | 81 boxes, 497 km² (cap 784 km²), built in 219–298 s                    |
| Plan                                            | 200: 53.2 nm, 79 legs, 7.7 M work of the 10.5 M its limits give, 4.8 s |
| Memory                                          | peak 441 MB for the plugin process and its build processes             |

- The route runs down the fairway past Nauvo and Korpo and across the open sea to Utö, its
  route legs `unverified` (the WFS is not for navigation).
- At the start, the harbour stage and the route's first two legs come back `fail` in the Aura
  river, a single 0–10 m depth area in the WFS, as in the Turku → Nauvo cases.
- The trial plans with the limits `/plan` gives the trip (`limitsFor`): a corridor's reach, and
  work in proportion to its length. Before the search asked about no square past the corridor and
  searched the square around its boxes, the same plan took 10.1 M work.
- `--profile` shows where the work goes: most of it is boxes under 50 m along the archipelago's
  shores, and the harbour stages at the start.
- The search in a corridor is not steered: the corridor is its coarse path already. The plan's
  work is the same with steering on or off (2026-11-21).
- The download is most of the time: the WFS answers a box with whole areas, about 1 MB/s.

## Open Data Charts end to end: down the Airisto strait (Finland)

`npm run trial:odc` (`scripts/trials/odc-e2e.js`) plans on [Open Data Charts](https://github.com/dirkwa/open-data-charts)
through all three plugins, with nothing stubbed. It starts a Signal K server with
signalk-charts-provider-simple, signalk-underkeel, this planner and a small plugin that gives the
vessel's position and design. Through Charts Provider's Open Data Charts API, it downloads unit
`z9-287-147` (Turku, Ruissalo and Airisto, 80 MB). signalk-underkeel reads that unit's tiles
through Charts Provider's `chartTiles`, with no ENC and the Traficom WFS off. The planner then
plans 15 km down the Airisto strait, from off Ruissalo to its south end. That reaches past the
10 km box around the vessel, so the plan needs a planning box.

```sh
npm run build                            # here, in signalk-underkeel and in Charts Provider
npm run trial:odc
```

It needs Node 24, which Charts Provider needs for `node:sqlite`, and network access. It needs
built checkouts of signalk-underkeel and signalk-charts-provider-simple next to this one, or at
`UNDERKEEL_DIR` and `CHARTS_PROVIDER_DIR`. On its first run it installs signalk-server 2.37.0
under `data/trials/odc-e2e/`, unless `SIGNALK_SERVER_DIR` points at one. The unit and Charts
Provider's data are kept there between runs; signalk-underkeel and the planner start empty each
time. The planner's work budget is set to 30 M units in its settings, as a user would set it for
a trip this long. `ODC_E2E_KEEP=1` leaves the server running after the checks. The vessel can
then be moved by editing `data/trials/odc-e2e/odc-e2e-vessel/position.json`.

The run writes the reply to `data/trials/odc-e2e/plan.json`, the legs to `plan.geojson` and
signalk-underkeel's status to `underkeel-status.json`. It checks the following:

- the box around the vessel holds the Open Data Charts cell `OD1ODC01` and no other;
- the route's end lies past that box;
- the plan answers 200 with a route of 7.5–10 nm;
- the route check read `OD1ODC01` alone;
- every leg is flagged `NOT_FOR_NAVIGATION`, and no leg is `ok`;
- Traficom is credited. The Finnish units are built from Traficom's depths, with OpenStreetMap
  and Copernicus for the land.

| Run (2026-11-29)                                               | Result                                                                                 |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| signalk-underkeel with planning boxes reading Open Data Charts | 8.35 nm, 10 legs (route, narrows, route, narrows, route), all `unverified`, 0.8 M work |
| signalk-underkeel 3e4f3b6, before that change                  | 422: no water the route check passes within 500 m of the start (`NO_COVERAGE`)         |

- Charts Provider 2.27.1 and signalk-server 2.37.0. The box around the vessel read 1,156 Open
  Data Charts tiles.
- signalk-underkeel builds its first box before Charts Provider has loaded its charts. That box
  holds no Open Data Charts. The next one, a minute later once the minimum interval between
  rebuilds has passed, holds them, so the trial waits for it before planning.
- These charts hold the Aura river at Turku as land, so a plan from the Turku guest harbour
  finds no way out. The route starts in Airisto instead.
- A route from Airisto to Parainen guest harbour reached the 30 M work limit.

## The panel in a chart host (R5)

`npm run trial:panel` runs the panel in Chromium, hosted by signalk-plotterext-bus's own host
implementation (`scripts/trials/panel-host.html`), on one route in Miami, and answers `/plan`
with the planner on the field trials' NOAA cells through signalk-underkeel's planning API. It
plans the shortest route, checks it was written and the panel lists its legs, and drags a
planned waypoint to see the legs beside it planned again. Until 2026-11-23 it planned with
alternatives too, which the panel no longer offers (plan §4.5). The steps and what each checks are in
`scripts/trials/panel-trial.js`; it saves screenshots in `data/trials/`.

## The panel in Freeboard (R5's exit)

These trials record the panel as it was on 2026-11-21. Its check boxes, the alternatives list
and the alternatives overlay have since been replaced by the Start, Route and Tide choices and the
route check settings row; the README's screenshot shows the panel as it is now.

On 2026-11-21 the panel ran in Freeboard-SK 3.4.1 on a Signal K server 2.37.0, beside
signalk-underkeel 0.8.0 and signalk-charts-provider-simple 2.22.0, with the server's resources
provider holding the route. Charts Provider converted the three Miami NOAA cells from a folder on
the server, keeping their ENC cells, and signalk-underkeel built its index from them. Nothing was
stubbed: Freeboard found the planner as a plotter extension, its toolbar button opened the
panel, and the planner planned through signalk-underkeel's planning API.

| Step                                                                           | Result                                                                                |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| A route in Freeboard, from sea off South Pointe to the mouth of Government Cut | the panel lists it; Freeboard draws it on the NOAA chart                              |
| Plan it with alternatives                                                      | 0.5 nm in 2 legs, `ok`; shortest, balanced and safest the same route                  |
| The plan written back                                                          | Freeboard's route takes the planned points as an unsaved change, for its route editor |
| The alternatives overlay                                                       | drawn on Freeboard's map                                                              |

- Within the plan's normal work budget (`docs/DEVELOPMENT-PLAN.md` §6) the planner refuses
  `miami-fisher-island-basin` on the live server: that case takes 1.9 M work units, the budget
  1.2 M. The field trials raise the limit; a live server does not, so this trial plans the
  shorter passage, which takes 1.4 M for its three alternatives.
- With the alternatives all the same route, no **Use** button was offered, so writing another
  alternative was not shown here.
- Dragging a waypoint in Freeboard's route editor was not shown here: a scripted drag in
  Freeboard's modify mode moved no point. The panel trial covers the re-plan.
- Plugins start in no set order: the planner's status waits for signalk-underkeel and turns to
  ready once its planning API appears.

## The panel in Freeboard again (W4)

These trials record the panel as it was on 2026-11-21. Its check boxes, the alternatives list
and the alternatives overlay have since been replaced by the Start, Route and Tide choices and the
route check settings row; the README's screenshot shows the panel as it is now.

On 2026-11-21 the same setup ran again with the planner from `main` after the work budget setting,
the measured work rate and the data attributions: Freeboard-SK 3.4.1, Signal K server 2.37.0,
signalk-underkeel 0.8.0 and signalk-charts-provider-simple 2.22.0, with the three Miami NOAA cells
and, for the Finnish leg, signalk-underkeel's live Traficom WFS cell with the FTIA's navigation
lines. The plugins were set as a user would set them: the planner's **Work budget per plan** at
8 000 000 and signalk-underkeel's route check cross-track limit at 10 m, as in the field trials.
Each step was scripted in Chromium against Freeboard's own page; the screenshots are in
`docs/trials/`.

| Step                                                                                 | Result                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `miami-fisher-island-basin`, from sea to the Fisher Island basin, which R5 could not | planned: 1.0 nm in 4 legs, `ok`, 1 973 007 work units (`/plan`), and with alternatives 6 178 794                                                                                                                                                                                                                 |
| The status line and `GET /status`                                                    | `Ready (signalk-underkeel 0.8.0) · 8.0 M work units`; after the plans, `work: { budget: 8000000, plans: 7, unitsPerSecond: 538611, budgetSeconds: 14.9 }` on this machine                                                                                                                                        |
| Alternatives that differ                                                             | shortest 1.0 nm, risk 3.01 %, `ok` (written); balanced 1.0 nm, 2.57 %, `ok`; safest 1.0 nm, 3.23 %, `marginal`, "no safer than shortest" ([w4-1](trials/w4-1-alternatives.jpg))                                                                                                                                  |
| **Use** on the balanced route                                                        | "Wrote the balanced route": Freeboard's route takes its 8 points as an unsaved change, the legs table shows its 7 legs ([w4-2](trials/w4-2-use-balanced.jpg))                                                                                                                                                    |
| A waypoint dragged in Freeboard's route editor, then saved                           | the panel planned the legs beside it again and spliced them in: "they are marginal", 10 legs, the rest of the route not checked again ([w4-3](trials/w4-3-drag-replanned.jpg))                                                                                                                                   |
| Turku port fairway, 1.5 nm along an FTIA navigation line, keeping to lines           | 5 legs, `unverified` (Traficom's depths are not for navigation); the panel credits both: "Source: Finnish Transport Infrastructure Agency (Väylävirasto), open data, CC BY 4.0 · Contains data from the Finnish Transport and Communications Agency Traficom, CC BY 4.0" ([w4-4](trials/w4-4-turku-credits.jpg)) |
| The same route without keeping to lines (`/plan`)                                    | only Traficom credited                                                                                                                                                                                                                                                                                           |
| A waypoint dragged on the Turku route                                                | its two legs planned again, `unverified`; the credits stay the route's and the new legs' together ([w4-5](trials/w4-5-turku-drag-credits.jpg))                                                                                                                                                                   |

- The drag needed a fix: Freeboard hands a written route's points back through its map
  projection, which leaves each point off by rounding noise, and the panel compared positions
  exactly, so every point looked moved and a drag was never re-planned. Points that differ only
  by such noise now count as the same (`samePosition` in `public/planner-shared.js`), and the
  dragged point alone is planned again. R5's scripted drag moved no point at all, so it never
  got this far.
- R5 had it refused at the default 1 200 000. Here it was refused at 2 500 000 too while
  signalk-underkeel's cross-track limit was its 30 m default: the search stops at 80 % of the
  budget (`searchShare`), and the wider limit takes more work in that basin. With the
  10 m limit it plans at 2 500 000 without alternatives; the three alternatives take about three
  times the work, so this trial set 8 000 000, which the status said takes about 14 s here.
- The Miami plans credit no one: NOAA's cells need no attribution, and the panel shows none.
- Each Miami plan reports "No route passes the check: this is the lowest risk-weighted route"
  above legs that are all `ok`: the strict search stopped at water the check cannot verify, and
  the fallback's route, once string-pulled, passes every leg. The wording is the strict search's
  reason; the route itself passes.
- The Turku leg ran on the Traficom WFS directly (`viaChartsProvider: false`): Charts Provider
  2.22.0 has no WFS proxy yet.
- Drags were scripted on the vertex's computed pixel; one attempt in three removed the point
  instead (Freeboard's press-and-hold) and one moved it onto the channel's edge, where its legs
  were `fail`. Both are Freeboard's editor doing what it was told, not the planner.
