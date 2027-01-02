# Safe-water route planner: development plan

`signalk-route-planner` is a Signal K server plugin and a Freeboard-SK extension. Given a start
and a destination, it finds the shortest route through water deep enough for the boat, at the
time the boat will be there, and hands it to Freeboard as an unsaved draft. Every leg it offers
has passed the same corridor route check that `signalk-underkeel` runs for `/route-check`.

The plugin is advisory. It never sends autopilot or steering commands, and a route is a
suggestion the skipper edits, saves and activates.

## 1. What exists, and what this adds

Checked on 2026-11-18 against product documentation and the npm registry:

| Product                                     | Depth input                                         | Tide height                             | Survey quality          | Unknown water                     |
| ------------------------------------------- | --------------------------------------------------- | --------------------------------------- | ----------------------- | --------------------------------- |
| Garmin Auto Guidance / Auto Guidance+       | safe depth, safe height, shoreline distance         | not documented                          | no                      | section skipped                   |
| Navionics Dock-to-dock                      | safe depth plus a hidden margin                     | lowest tide (LAT)                       | no                      | not documented                    |
| C-MAP Easy Routing (Raymarine, B&G, Furuno) | safe depth, width, height                           | "assumes some tide"; user adds margin   | no                      | some dredged-area hazards ignored |
| Orca                                        | depth, height, shore leeway                         | not documented                          | no                      | routed through, drawn red         |
| Aqua Map                                    | draft, clearance, USACE survey age                  | chart datum                             | survey age only (USACE) | not documented                    |
| signalk-routeiq 0.1.0                       | draft, air draft, beam margins on a pre-built graph | at time of passage; 24 h departure scan | shown, never routed on  | Netherlands graph only            |
| signalk-weather-router-plus 0.2.1           | charted depth vs draught + fixed 0.5 m              | no (MSL layer "not for UKC")            | no                      | not documented                    |
| OpenCPN                                     | no depth-aware auto-router                          |                                         |                         |                                   |

No product found routes on survey quality, bounds the probability of grounding, waits mid-route
for the tide, or explains why each leg is safe. This plan does all four:

1. **Chance-constrained cost.** A leg is accepted only when its P(UKC < 0), from
   `signalk-underkeel`'s CATZOC/QUAPOS uncertainty, water level σ and wave allowance, is
   below the threshold; the route also has a total risk budget.
2. **Time-dependent search with tide gates.** The search state is (position, time). Where the
   forecast says the water will rise, the plan may wait at a permitted waiting place and go on.
3. **Keel and mast together.** Air draft against charted vertical clearance (`VERCLR`,
   `VERCCL`, `VERCOP`) moves the other way with the water level, so a passage can open only
   between two limits.
4. **Plan, then prove.** The search proposes; `signalk-underkeel`'s unchanged route check
   decides each leg's status. Water the check cannot verify is reported `unverified`, with the
   reason, and is never offered as `ok`.
5. **Explanations and counterfactuals.** Each leg carries the route check's explanation, and the
   route names its binding constraint ("the direct line crosses a 1.6 m rock, CATZOC C, at
   14:30 at −0.21 m") and what would change it ("leaving at 16:10 saves 4.1 nm").
6. **Alternatives.** Shortest, safest and balanced routes, each with its length and risk.
7. **Seamanship rules as constraints.** Entry-prohibited restricted areas, traffic separation
   lane direction, the starboard side of narrow fairways, leading lines and fewer turns.
8. **No pre-built graph.** The search graph is built on demand from the min-depth pyramid, so it
   works on any S-57 ENC the charts provider serves.

## 2. Architecture

```text
Freeboard-SK ──(Plotter Extensions bus: route.create / replace / save, overlays, panel)──┐
                                                                                          │
Freeboard extension (public/) ─ POST /plugins/signalk-route-planner/v1/plan ─► planner plugin
                                                                                 │
                                         in-process planning API v1 (globalThis) │
                                                                                 ▼
                                   signalk-underkeel: chart index, water level, vessel,
                                   corridor check (same code as /route-check)
```

- **The planner never builds its own chart index.** One index per server keeps the memory
  budget of a Raspberry Pi or Cerbo GX. `signalk-underkeel` (0.7.0 and later) registers a
  versioned object under `globalThis[Symbol.for("signalk-underkeel.planning")]` when it starts
  and removes it when it stops. Both plugins run in the Signal K server's Node process.
- **A session's parameters** are held to `/route-check`'s bounds (speed, cross-track limit,
  probability, draft); an out-of-range value answers 400 before the search starts.
- **When the API is missing** (underkeel not installed, stopped, or older), `/plan` answers 503
  with the reason, and the plugin status says so (never silent).
- **Planning runs inside underkeel's request queue** (`session`), one request at a time with the
  route check, repair, departure window and query, yielding between steps so look-ahead ticks
  keep running.
- **Freeboard core (later, R5):** `routePlan` joins the provider-neutral `navigationSafety`
  services contract, so Freeboard can offer "Route here through safe water" in its own context
  menu from any provider.

### 2.1 Planning API v1 (`signalk-underkeel`)

The types are in `src/oracle/contract.ts`, a copy of underkeel's `src/planning-api.ts`. What
the planner relies on:

- `unavailable()` says why planning cannot run now; `defaults()` gives the route check's speed,
  cross-track limit, probability and planning buffer (since signalk-underkeel 0.8.0 half the
  vessel's beam, the corridor's reach past the cross-track limit). signalk-underkeel 0.14.0
  adds `airMargin`, the room it keeps above the air height under a bridge or an overhead
  cable, and the vessel's `airHeight` while it knows one; with `airMargin` and no `airHeight` it
  checks no bridge or cable for a session that gives no air height.
- `session(params, signal, job, scope)` runs `job` in underkeel's request queue with a `Session`
  over a time window: `box(sw, ne)` checks every point of the box with the corridor half-width
  around it, `segment(a, b)` checks a leg as `/route-check` does, both at the window's lowest
  water level. A box or leg corridor over 25 km² throws `RangeError`; the planner never sends
  one. A window given to `box` or `segment` that reaches outside the session's
  `departure..until` throws `RangeError` too (signalk-underkeel 0.15.0); the planner's windows
  are on grids from the departure that end within it (§4.3, 2026-12-09). `scope` is one object
  per plan (`counting`, `src/plan/aborted.ts`): a raster block a session of the plan read before,
  scored the same way, is charged a query's fixed work, and any other read the work of painting
  it, whether or not underkeel kept it from an earlier plan (decision, 2026-12-09). A session's
  queries read every depth block where they reach it, however large, so their verdicts and
  work do not depend on which blocks earlier plans or the vessel's look-ahead had loaded,
  except where a depth block's read failed: underkeel reads its stand-ins there. Both
  rules are signalk-underkeel 0.15.0's: 0.14.0 and earlier ignore `scope`, charge a block kept
  from any earlier plan a query's fixed work, and read a large block's stand-ins while it loads,
  so there a plan's work can depend on the plans before it.
- `work()` counts underkeel's work units and `pause()` yields, rejecting once the request is
  aborted.
- `routeCheck(body, signal)` is the `/route-check` service itself, so the proof's statuses are
  underkeel's.
- Every verdict carries its status (`ok`, `marginal`, `fail`, `unverified`), P(UKC < 0), flags
  and the worst point: the planner never makes a status up.
- With `features` listing `"prepare"`, `prepare(region, signal)` answers with a `session` and
  `routeCheck` over an index whose queries are judged on the charts wherever their corridor lies in
  `region` (§4.2). A provider without it is planned on as before.
- With `"held"`, `prepare(region, signal, undefined, { held: true })` starts no build: it answers
  with the index in use, a planning box held or one saved on disk when that serves the region,
  else 404 (§4.2).
- With `"raster"`, a session serves `raster(x0, y0, cols, rows)`: the status of each of a block
  of the index's finest tiles at `rasterZoom`, for the session's vessel and window, with bits for
  a risk at or over the accepted probability, a cell no water level in the window opens, and a
  cell that only `segment` answers for (a rule object, a living-chart sounding, a fallback water
  level). The planner settles legs and squares on it where it can (§4.1 step 17).
- With `"offload"`, `offload(job, signal)` runs a function of the planner's in underkeel's
  request thread with a planning API whose sessions run there. The planner hands it the whole
  plan (§6, the search off the server's thread).

## 3. Safety invariants

The seven invariants of `signalk-underkeel` (its AGENTS.md) hold here. In addition:

1. **Every offered leg is verified.** A route's leg statuses are the ones underkeel's route check
   returns for the final route at its departure; the planner never sets a status itself.
2. **Unverified is never safe.** A path through `NO_COVERAGE`, `UNASSESSED`, `NO_DEPTH` or a
   fallback water level is reported `unverified` with the reason, and is never ranked as `ok`.
   The search plans through water whose level is not known, at chart datum, whatever a request
   accepts (decision, 2026-12-03, `search/passes.ts`): a route can be planned anywhere, at the
   area's water level where signalk-underkeel has one and at chart datum where it has none. Each
   such leg comes back `unverified` with `WATER_LEVEL_FALLBACK`, which the panel words as "no
   current water level". Before, such a trip was refused and its fallback ran to the work limit,
   every square costing as unverified water. No other flag is accepted with it: charts not for
   navigation still need `accept`.
3. **Monotonic.** A deeper draft, a taller air draft, a lower water level or a smaller accepted
   probability never yields a route that a less constrained request rejected. Covered by a
   fast-check property over the synthetic oracle. A refusal at the work limit is not a
   rejection of the water and is outside this: the search's order, steered or not, depends on
   the request, so within the same budget a less constrained request may run out of work where
   a more constrained one finds its route. It is refused with the work limit, never offered a
   route the route check did not prove, and the property test checks that at tight budgets too.
4. **Hard rules stay hard.** Entry-prohibited restricted areas and traffic separation lane
   direction are never traded for distance.
5. **Own data only adds caution.** Tracks the boat has sailed may lower cost, never risk, and only
   at a water level no lower than when they were sailed.
6. **No actuation.** The plugin writes routes as unsaved drafts; it never activates a route or
   sends steering commands.

## 4. Algorithms

Every plan below answers to its signal, which `stop()` and a client that leaves abort. Decided
(2026-12-08): whatever a plan came to while its signal was aborted, a route, a provider's
answer to an aborted session or an error thrown included, `plan()` answers it stopped: 503 with
the abort's reason in `errors` and the work counted, no route (`plan/aborted.ts`; invariant 5,
the lifecycle rule). Decided (2026-12-09), reversing the 422 of 2026-12-08: a stopped plan is not
planned, not refused. The panel shows a 422 as "No route: …" and offers the lowest-risk route in
its place, so a plan the plugin's restart stopped told the user the trip had no safe route and
invited a fallback plan; a 503 with `errors` shows "Not planned: …", which is what happened. A
422 now means one thing only, that the planner looked at the trip and refused it: it is built
by `refused` and read by `isRefusal` (`src/oracle/replies.ts`), and ESLint refuses the literal
422 anywhere else in `src/`. Anything else the planner did not finish looking at answers
`notPlanned` or is passed on (`passedOn`) with `errors`, never 422. A provider's failure keeps
its own status (a 400, 413, 500 or 503 reaches REST so; the panel shows every status but 200
and 422 alike, "Not planned" with `errors`, and a 413 or a 503 with `preparing` says what the
client may do), with one exception: a provider's 422 (signalk-underkeel answers a session or
route check without a draft so) answers 503 with its error, in the search, the route check, the
tide gate's timing and the wait on the way alike, where before it was passed on as a refusal
with no reason, or, in the gate, made one with the provider's error as its reason. A step whose
answer would replace an earlier one tells a refusal from a failure (`failureOr`, 2026-12-09,
CodeRabbit on #53): the gate's timed route, or the one waiting on the way, refused at its
departure leaves the first plan's reply standing with why, but one its route check failed is
answered with the provider's error and the work done. Before, the first plan's reply stood with
"the route check does not pass the route": its fallback route offered (proved at the requested
departure, so its legs were verified, but the provider's error was hidden behind a false
reason), or its refusal, with the lowest-risk route offered again. A first plan the provider
failed is answered as it is, never timed. An optional pass that only adds to a proved answer
(the shorter route beside it, a second look, the rival way) drops what it would add when the
provider fails it, and the answer stands as proved. The work is the request's own count
(`WorkTally`), made by the plugin's `plan()` and handed down. It is counted where the work is
done: `plan()` runs on its planning API with each session's work added as the session's job
ends (`counting`), before any proof of what it found,
whichever stage, tighter reach, gate, wait, shorter route, alternative or widened region asked
for the session. A route check is not a session and adds nothing. A plan run in the provider's
thread adds the work its reply states when the reply comes back. One exception: the provider may
answer an aborted request 503 with no reply, and then the work done in its thread is not known
and not counted. Four reviews in a row each found a caller that dropped a search's work while
the searches' callers added it; at the sessions no caller can. A reply not stopped that states
its work states the same sum: the plugin's `plan()` puts the request's tally in place of its
`work` (`statingWork`). A reply that states no work is left as it is, the tally not added: a
refusal before any plan, a provider's error, or the 503 of a wider index still building after a
search in the smaller one ended (§4.2). Before,
a trip planned again in a wider region (§4.2), or prepared again after its box was released,
stated its last plan's work alone, though the request did both.
A plan handed to the provider's thread (§6) answers the same once its signal is aborted,
whatever the thread answered. The guarantee is held where every plan reply passes, the
plugin's `plan()` (`plugin-api.ts`): a plan stopped while its index was prepared had been
answered the provider's 503 for the aborted build, and one stopped while a wider region was
built (§4.2) the narrower route it had kept; a box released under a stopped plan is not
prepared again. A provider that goes on answering an aborted session could have had a stopped
plan offer a route, and one that answers an error of its own had the plan name that error:
before this, a plan `stop()` ended was answered the provider's 503. The wait schedule also
stops at its own boundary (§4.3), so a plan aborted there plans nothing further.

### 4.1 R1: static search

1. **Region.** The box around start and destination, widened by half their distance and at
   least 2 km, clipped to `coverage()`. A destination outside it answers with the reason.
2. **Quadtree from the oracle.** The region is a square in a local east/north frame. A square is
   classified with `session.box` over the whole trip window:
   - `ok`: a free leaf; any leg inside it passes.
   - `fail` at the smallest size: blocked.
   - `unverified` at the smallest size: blocked, and counted, so a failed plan can say the only
     way through is unverified water.
   - `marginal` at the smallest size: passable at a cost per metre of 1 + 1000·P, as a strict
     plan accepts a marginal leg; the search crosses as little of it as it can.
   - otherwise it splits into four, down to a cell of max(10 m, halfWidth / 2).
     Squares are classified lazily as A* reaches them, so open water stays a few large leaves.
3. **A\*** over free leaves that share an edge, through the midpoint of the shared edge, with the
   straight-line distance as the heuristic, weighted 1.25 (`greed`): the path costs at most 1.25
   times the cheapest before string pulling, for far fewer squares classified among islands.
   That slack can take a longer channel round an island, so a finer pass looks for a cheaper
   path (`src/search/anytime.ts`): without the guide when the search is steered (§6), and within
   part of the work left. Its path replaces the first only when it is clearly cheaper and crosses
   no more water that is not free; out of work, the first path stands.
   A neighbour is queued unclassified at the cost it would have in free water and classified
   only when it comes off the queue, so squares A\* never reaches are never asked about.
4. **String pulling.** From each kept waypoint, later path points are tried farthest first, then
   halving the distance in points, and the first whose straight leg `session.segment` passes
   becomes the next waypoint. This bounded heuristic costs O(log n) checks a waypoint and can
   miss a longer shortcut that passes after a shorter one failed. Every leg of the result has
   passed the corridor check over the trip window.
   The pulled route still turns at the search's square centres and edge midpoints, so it is then
   drawn tight (`src/search/taut.ts`): its turns move to the corners of what stops it. A change
   is kept only when its legs are checked, cost less at the search's own price, carry no higher
   risk than the worst leg they replace, and at no status worse than passing add legs or length.
   It draws on part of the work left, so the stages after it keep the rest, and stops with the
   last checked route when that is spent; a plan whose work then reaches its limit is refused
   with the work limit. A route of long legs, the fairway stage's chain of lines (step 15) and a
   route's straightened parts, has its corners cut as well (`TautRule.cutCorners`): a turn
   between legs kilometres long is replaced by the longest chord that passes, from a point back
   along the leg into it to one as far along the leg out, binary searched; a shortcut to either
   neighbour, or the turn moved toward their line, would cross what lies inside the corner. Only
   the chord is checked, the kept parts lying inside legs already checked; a cut is kept only
   when it saves at least 20 m, a gain known before the chord is checked. Pargas to Nagu: 13.25
   nm, where the lines' L of 2.2 km south and 4.2 km west had held it to 13.96.
5. **Proof.** `routeCheck` checks the route at its departure, leg by leg at each leg's own arrival.
   Its statuses are the answer. A plan without `fallback` is offered only when every leg but a
   berth leg (step 13) is `ok`, `marginal` or an accepted `unverified`; otherwise the reply is
   422 with the route check.
6. **Why not straight.** The direct line's check result is returned when it fails, naming the
   worst hazard: the binding constraint.
7. **Data not for navigation.** With `accept: ["NOT_FOR_NAVIGATION"]` the search may plan through
   water whose only check flag is that the source is not for navigation (Traficom WFS depth data)
   and whose P(UKC < 0) is below the threshold. The route check still marks those legs
   `unverified`.
8. **Fallback.** With `fallback: true`, when no route passes, the search runs again over the same
   squares and may cross charted water the check fails or cannot verify, at a cost per metre
   that grows with P(UKC < 0), with a further penalty when unverified, so the route trades
   distance for risk (`RISK_WEIGHT` and `UNVERIFIED_WEIGHT` in `src/search/fallback.ts`). It
   crosses verdicts whose flags say how the depth was charted, and what the chart does not state,
   told by the verdict's status (§4.4, "What the chart does not state"); land, water with no chart,
   squares never queried and water the check fails with any other flag, such as a hard rule's, stay
   closed. String
   pulling straightens such a stretch only within itself. The reply carries `fallback` with the
   reason no route passed, and the risky legs come back `fail`, `marginal` or `unverified` from
   the route check, marked. A search cut short by the work limit, or bounded by a route in hand
   (step 15) and finding none shorter, runs no fallback (decision, 2026-12-07): the first
   refuses with the limit, the second leaves the route in hand standing (`BOUNDED` in
   `src/plan/search.ts`).
   What blocks the way is looked at closer (decision, 2027-01-02, #62, `src/plan/closer.ts`): a
   trip's squares grow with its length, and a channel narrower than they are is closed, so the
   fallback crossed a pipeline beside the dredged channel, at P = 94 %, on a 99 km trip whose
   squares were 40 m. Each stretch that does not pass, with 250 m of the route to each side of it,
   is now a trip of its own in a small region. Where its squares are finer it is planned again,
   and the way with the lower price of length and risk stands (`verdictWeight`, the request's risk
   cost in it); a route whose every stretch then passes is a fallback's no more. Only what is
   blocked is looked at: a route that passes costs nothing more, and a trip already on the finest
   squares is not looked at again. It is the last step of a plan (`lastLook` in
   `src/plan/plan.ts`), after the searches at the boat's own timing and the tide gate (§4.3), each
   stretch on half the work still left: taken before them, the looks at ten bars across a trip
   used up the work, and a route offered without them was refused. And the route it was made from
   stands unless the new one is offered too, within the request's risk budget (CodeRabbit on
   PR #66). It draws nothing again: a whole route that passes now would be refined as an ordinary
   one is (step 14), which on 75 km up the St. Clair River took 30.0 M work for 12.8 M, to save
   0.2 km (jrehm on #62). Four lowest-risk routes of 90 to 99 km through the Detroit River take
   18.3 to 21.0 M work, from 17.3 to 19.8 M. Finer squares for the whole trip instead
   (`maxSideUnits` 8192) took 25.3 and 41.9 M on two of them.
9. **Diagonal channels.** Squares that meet only at a corner are joined through that corner: a
   path through it lies in the two squares, so its corridor stays in their checked footprints.
10. **Bounded work.** The search and string pulling count underkeel work units and stop at a
    limit sized for about 3 s on a Raspberry Pi 4, refusing with the reason rather than returning
    a partial route.
11. **Boxes the API takes.** A box's longitude span widens away from the frame's origin latitude,
    so each box is measured at its own latitude and split while it, with its buffer, is over
    the API's box limit (`MAX_BOX_KM2` in `src/search/quadtree.ts`), so no query is refused. A
    region across the 180° meridian or over a pole is refused. A request whose ends lie more than
    180° of longitude apart is refused with that reason, and the regions a trip's index is
    prepared for are clipped at ±180° (2026-12-07): one within a few kilometres of the meridian
    was refused 400 with underkeel's own region message. The search's square is not clipped: a
    search region that reaches the meridian is still refused, as above.
12. **Harbour stage.** A guest harbour, a river berth or a marina is often narrower than the
    request's corridor, so the search cannot join that end. It then names the free water near the
    end (`harbourMetres`), and a harbour stage plans the end out to it at the narrow harbour
    corridor (`harbourXte`), in a session of its own. Handovers about as near as the nearest are
    tried most-on-the-way first, so the route does not double back from the nearest free water
    (`src/plan/handover.ts`). With `fallback`, every handover is tried strictly before any is
    tried with the fallback (decision, 2026-12-07): one at a time, a fallback way across a bar to
    the nearest handover stood where the next was reached round the bar's end and passed. When
    no handover is reached, not for want of work, a request with `fallback` gets the whole trip
    at the request's corridor, no harbour stage, on the work left; a harbour stage that reached
    its work limit refuses the plan with it, as every search does (invariant 5). The review
    proposed the whole trip at the harbour corridor the first search used; on the Miami Beach
    Marina trial its fallback search queried every 10 m square of the region, 35 M work against
    6 M, so it stays at the request's corridor (2026-12-07). The handover queries of one request,
    its retries at the boat's own timing and the tide gate's plans included, share one allowance,
    `harbourShare` of `maxWork` (decision, 2026-12-20; each alternative of `alternatives` is a plan
    of its own and has its own, and the second look, optional, spends none of it: each of its
    searches has its own, so a look whose answer is dropped leaves the strict searches after it
    what they need): an end on land with no water within `harbourMetres` had every
    10 m square of the 3 km disc classified, about 12 M work on Open Data Charts, swept again by
    the retry, and the plan answered the work limit. A lookup the allowance stops did not
    finish, whatever water it found so far (one that finished on the allowance's last work did), and
    every decision reads it as the work limit: no
    fallback search or route, and no harbour stage to handovers ranked on part of the water,
    stands in for it, the retry at the boat's own timing does not run, and the tide gate reads
    the reply as the work limit. The gate still plans once more with the fallback when the first
    plan left work (`toTime`), on the request's allowance, so that plan's lookup is cut at once
    (CodeRabbit on PR #58). Only `plan` itself, once every step is done, states why the end the
    lookup was cut at could not be joined (`endReason`) in place of the work limit's, in the reply,
    its gate and each alternative listed. The main search then runs between the handover points, and every
    stage draws on the plan's one work budget. Each part is proved by its own route check at its
    own corridor, from the time the boat reaches it, and every leg names its part and corridor.
    The harbour stage and the main search each find the shortest way of their own, to and from
    the handover, so where they meet the route turned at the handover whichever way the two
    came: out of Parainen's marina it ran 180 m south-west to the free water by the bridge and
    back east from there. The joint is eased (`src/plan/joint.ts`): the harbour part, less its
    berth leg, is drawn tight (step 4) together with the route's first `JOINT_REACH` (500 m)
    past the handover, across as many legs and parts as those metres reach, in a session at the
    harbour corridor, and takes that stretch over, so the handover moves along the route's own
    legs and the rest of the leg it lands on stays part of a leg already checked. Reaching into
    the one part beside the handover was not enough: from Parainen to Stenskär a narrows part
    12 m long lay there, the route ran 350 m past the harbour's way in and back, and the trip
    was 18 940 m where it is 18 019 m eased across parts. A fallback's harbour part is drawn at the fallback's own price, no
    leg into worse water than it replaced. A harbour part that takes over legs of a fallback part
    is marked as the fallback's itself and drawn at its price (2026-12-07): unmarked, a failing
    leg it took over was held to the strict rule and refused the plan the fallback was asked for. Parainen's marina to Pargas Port: 15 872 m where it
    was 16 094 m, the turn at the joint 27° where it was 90°. Invariants: the new legs are
    checked at the harbour corridor and proved there by the route check (1).
13. **Berth legs.** Alongside a quay, even the harbour corridor touches the quay. The harbour
    stage then joins the end by a stub of at most `berthMetres`, toward the first free square
    near the end that a checked leg joins from the stub's far end; five halvings shorten the stub
    to within 1/32 of its first length of the shortest that joins. The berth leg is returned as its own leg with the route check's status (usually
    `fail`, `LAND`) and `berth: true`; the reply's `underway` status covers every other leg, and
    `status` stays the worst of all. A strict plan is not refused for the quay a berth leg
    touches, but a berth leg is never taken into water a hard rule or no chart closes, nor
    through land: signalk-underkeel 0.8.0 flags a leg whose own line lies over land past the
    land at its ends `LAND_CROSSED`, beside the `LAND` of a corridor that reaches land, and
    `berthable` takes no flag but `LAND` and those `crossable` takes. Before it, a stub of
    31 m went from a slot too narrow for the harbour corridor through an 8 m breakwater to the
    water behind it (`__tests__/plan/harbour.test.ts`); now the plan is refused with the reason
    (invariants 4 and 5). A point put on land, a destination clicked on a harbour's shore, is
    ashore before its stub reaches the water: the stub may run `berthMetres` past where its way
    leaves the land, a bounded walk out from the point (`src/plan/ashore.ts` has the step and
    the limit). signalk-underkeel counts that land as the end's own while the stub leaves it
    about the nearest way to water (its `ownLandReach`).
    A destination 30–40 m inside Stenskär's shore was refused after the shore became land; it
    is reached by a berth leg of 34 m. The planner cannot check a berth leg, so the panel says
    to steer it by eye. Defaults are in `src/plan/options.ts`.
14. **Narrows.** A sound or a fairway narrower than the request's corridor closes the main search
    as a harbour closes an end: through Killingholms sund at Nauvo the land is 19.7 m from the
    FTIA's 4.3 m navigation line, and at the route check's default xte of 30 m (40 m half-width)
    the planner refused the 3.1 nm passage at the work limit or, at xte 10 m, went 5.4 nm round
    it. So the main search runs at the harbour corridor (`harbourXte`), with the fallback when the
    request asks for one, and water only that corridor passes costs `narrowWeight`
    (`src/plan/options.ts`) more per metre, except on a charted line (`NAVLINE`, `NAVLNE`,
    `RECTRC`, `TRACK`, not one laid out for less than the draft): there a corridor narrower than
    the request's is how the fairway is laid out. The route keeps the request's corridor wherever
    the way round costs less. The search is fine, without the guide and at `FINE_GREED`
    (`Mode.fine` in `src/plan/modes.ts`, `src/plan/between.ts`), as for a risk cost: the way
    through a sound and the way round may differ by less than weighted A\*'s slack (Turku to
    Nauvo went 5 % round Seili with it). Which squares are narrow and how a leg is priced is in
    `src/search/narrow.ts`; the route's parts are in `src/plan/narrows.ts`. A leg the request's
    corridor passes is in a `route` part at that corridor, every other leg in a `narrows` part at
    the harbour corridor; each part is proved at its own corridor (step 5), and the panel names
    the narrow legs. No search at the request's corridor follows: every square and leg it passes
    the harbour corridor passes too. Narrows are off with a risk cost (`riskWeight` > 0: the
    balanced and safest alternatives ask for room), when the request's corridor is no wider than
    the harbour's, and with `narrows: false`.
    - Decided (2026-12-02): narrow water is priced by a cost of entering it, `narrowEntry`
      300 m, once per passage (`SearchLimits.step` in A\*, the path's price in string pulling,
      `narrowRuns` along a leg), and 0.05 more per metre (`narrowWeight`), for the shortest
      route; a route kept to lines takes 1 per metre and no entry cost
      (`narrowWeightLines`). At 1 per metre alone, GK Port–Stenskär's shortest went 858 m
      round the narrow swept fairway into Stenskär, longer than the fairway route, and on Open
      Data Charts 970 m round from another handover: the two sources' routes parted by 0.5 nm.
      A per-metre cost small enough to take the fairway hugged an island's shore for 11 m
      instead of keeping the corridor; an entry cost of 300 m does neither, since the A\*
      squares' price of the way round an island exceeds its true length by over 200 m. The
      Freeboard routes then plan alike on the Traficom WFS with the FTIA's lines and on Open
      Data Charts alone: shortest and fairway within 0.03 nm, medians 0–31 m apart.
    - Decided (2026-12-02): `narrowEntry` is a rule about the route, not only a price on the
      search's squares, and the rule is applied again on the route drawn tight
      (`plan/narrow-gain.ts`): each `narrows` part stays only when the way round it between its
      own ends, searched at the request's corridor and drawn tight the same way, is at least
      `narrowEntry` longer; else the way round replaces it and the route parts it joins are
      drawn tight again. The search for the way round is bounded by the passage's length plus
      `narrowEntry`; one not found within that or the work left leaves the passage, which is
      proved at the harbour corridor in either case (invariants 1, 2). A square's length is not
      the route's, so the search alone could keep a passage the drawn route does not earn, or
      drop one it does by the squares' surplus round an island. Parainen–GK Port's shortest
      route on Open Data Charts then came 73 m at most from the WFS route's, from 161 m.
    - Measured, not adopted (2026-12-08): two changes the review proposed, each against the
      owner's rule that a change may not make a stored route longer (`perf-debug/gs2.js`, same
      indexes, level and clock). Re-tightening only the route parts a way round joined, not every
      route part, saved 59 788 work on Parainen–GK Port and 280 565 on GK Port–Stenskär, and made
      them 5.8 m and 0.8 m longer: drawing an unchanged part again still shortens it. Cutting a
      passage to its narrow core before the way round is searched (each end's legs the request's
      corridor passes, the first that fails cut where the longest piece of it that passes ends,
      by bisection to 50 m) let the way round give way where the whole passage's bounded search
      found none: GK Port–Stenskär 9.3 m longer, Parainen–GK Port 0.7 m longer for 316 000 work
      less, the trials' routes unchanged and Parainen–Nauvo's work 6.6 % less. Cutting the legs
      before the route is drawn instead fixes the cut points, which drawing then cannot move:
      Parainen–Nauvo 39 m longer. The passage stays as found in both.
    - Decided (2026-12-02): a passage is entered where the route crosses from wide water into
      narrow water, once, whatever a metre of it costs (`isNarrow`, apart from `narrowCost`).
      Inside a leg, `narrowRuns` counts each narrow stretch that starts past the leg's start;
      at a waypoint, the join of its two legs decides (`entersAt`: the square just after it
      along the next leg narrow, the one just before it along the last leg not), as no leg
      alone can tell where the route came from. A stretch starting within `JOIN_STEP` of a
      leg's end is the join's, so a waypoint that rounding puts just inside narrow water is
      entered once. Pulling (`costShortcut`) prices the path and each shortcut by the same
      joins, a shortcut's start from the route's last kept waypoint (`Priced`'s `from`), and
      tightening (`TautRule.joins`) adds the joins a change makes or removes; the second look
      compares whole routes, two narrows parts meeting priced as one passage.
    - Decided: on by default. A corridor of the request's xte is a choice of comfort the
      archipelago's fairways do not leave room for; the legs it does not hold to are named, and
      the route check still decides each leg at the corridor it is planned at.
    - Decided (2027-01-02, #62, found by jrehm): a leg of a fallback route that passes at the
      harbour corridor alone is a `narrows` leg there, as in any other route. Before, the route
      check held it to the request's corridor and failed it, and a larger accepted probability
      could give a failing leg where a smaller one gave none. Of 31 legs from Lake St. Clair to
      western Lake Erie at xte 30 m, 8 failed; 1 of 34 does, and 7 are narrow. A leg the check
      cannot verify at the request's corridor stays there, so that a bridge or an obstruction
      beside the line is still named (§4.4). A fallback route is pulled as before: priced for
      narrow water its pulling took up to 3 M more work, before the searches at the boat's own
      timing, and one trip of 71 km that was offered a route was then refused.
    - Decided (2027-01-02, #62, asked for by jrehm): a `narrows` leg tells what keeps it out of the
      request's corridor. The check that proves it looks at the harbour corridor alone, so the
      passage is checked once more at the request's, and each leg carries what it says of it there
      (`beside`: its status, risk, flags, worst point and explanation; `besideOf` in
      `src/plan/proof.ts`). It decides nothing, and when that check is refused the legs are offered
      without it. On five stored routes in the Finnish archipelago it took 8 to 71 ms, on a PC.
    - Cost: proving no way at the harbour corridor asks about about three times the squares the
      request's corridor does (a tide-gated bar: 0.80 M work against 0.16 M), so the plan's
      budget runs out sooner where no strict route exists.
    - Pricing is by square: a 10 m square counts as narrow when any of its corridor reaches the
      request's limit, so a leg round an island keeps up to a square further off than the
      request's corridor alone would (5187 m against 5175 m on the staggered-islands test).

15. **Fairway stage.** A swept fairway can be narrower than any square the work budget lets the
    search free, though a leg along its navigation line passes: Sattmarkssundet's boat route is
    swept 10–14 m either side of its line, and a 10 m square checked at the harbour corridor is
    about 21 m wide. So the main search also follows the charted lines as a graph
    (`src/plan/fairway.ts`). Its way is a candidate like the search's: it is offered only when
    every leg of it passed its check within the work, and the route check decides (invariant 1).
    It runs first, in the search's session at the harbour corridor, pulled and its corners cut
    (step 4), and the search then looks only for a way that could stand against it: A* queues
    no square whose length along its cheapest way in and straight line on to the goal reach the
    lines' way's length (`SearchLimits.bound`; the order stays by cost). A square keeps only its
    cheapest arrival, so under weights, a step or a weighted heuristic a dearer, shorter arrival
    was dropped and a way under the bound missed (a door 26 squares long behind a dear zone, under
    a bound of 52). When the bound refused an arrival and no path was found, A* runs once more by
    length alone (weight 1 on every square the first pass may enter, no step, greed 1), where the
    bound prunes exactly, and says `bound` when that finds none (decision, 2026-12-07). That
    pass keeps to the lines' way's own length, not the bound with the slack below
    (`SearchLimits.byLength`, `PlanOptions.plainBound`; between harbour stages, the lines' way's
    length less the harbour parts'): the slack is the price a way kept to lines earns, and a way
    found by length alone, without the mode's preference, narrow-water or risk costs, has not
    earned it, so with preference lines it took the lines' way's place with an off-line way up to
    10 % longer (decision, 2026-12-08). Of re-searching with the mode's costs bounded to the
    length pass's way, or `shorter()` comparing by the mode's price: the first runs a third
    search, and the second needs a price the parts do not carry; a way strictly shorter than the
    lines' way stands under the plan's rule in every mode. The
    shorter stands; with
    preference lines the search's route stands within `FAIRWAY_GAIN` (10 %), kept to starboard of
    a two-way line, and the bound grows by as much. The lines' way replaces a search that found no
    strict route or only a fallback. An end, and a dead end bridged across a gap (§4.4), is joined
    to the four nearest legs; where the graphs so joined give no way, without crossings and then
    with them, also to the nearest point of each further line within reach, four lines in all, no
    point twice (decision, 2026-12-07; `LINE_GRAPHS`): the four nearest legs fell on one line
    with points 30 m apart, and a wall between the start and that line hid the line beyond it
    that the way passed along. Decided (2026-12-08): joined to each line from the first, the
    graph gave Parainen–Nauvo another way along the lines, 12 m longer as found and 161 m longer
    drawn (13.005 nm against 12.918 nm): the shortest way along the lines is not always the
    shortest drawn, so a way 0.7.0's graphs give stands as it was, as for crossings. A
    way's every failing leg is closed each round, until a way passes, none is left or the work is
    spent; closing the first failing leg a round, 40 rounds at most, found none beside a line that
    passed whole once the other failed on more than 40 legs. A route the stage's way became
    credits the FTIA's lines it keeps to (§5 `attributions`) without `preferLines`. A search stuck
    only at an end (step 12) keeps its refusal
    beside the lines' way: the harbour stages run, the main search between their handovers bounded
    by the lines' way, and the harbour's way stands only when every part passes and it is no
    longer than the lines' way times its slack; else, and when a harbour stage refuses, the lines'
    way (decision, 2026-12-07). A stage cut short by the work limit, a harbour stage or the
    search between the handovers, refuses the plan with it instead (invariant 5; decision,
    2026-12-08, `linesInPlace`): the lines' way stood in its place. Every bound on the route, the lines' way's and a tighter
    reach's (§4.3 R3d), bounds the whole route: the search between the handovers keeps to it less
    the harbour parts' length, by its mode's costs and by length alone alike (`innerBounds`,
    decision, 2026-12-08). It kept to the whole bound, so a way between that fit only alone was
    taken where a shorter one with the harbour parts fit the reach. The search between, stuck at
    a handover with the lines' way in hand, takes that way between, joined to the harbour parts
    and eased at the handovers as its own route is, and proved with the rest (decision,
    2026-12-08): its refusal dropped the way, and the plan was refused. Taking the lines' way at once had a trip that started within 2 km
    of a line reach a quay up an inlet by one straight leg off the lines, never compared with the
    harbour stage's way. An end is joined to the lines' points within 2 km
    (`LINE_REACH`), each joining leg checked. Lines join where they share a point, where a point
    of one lies within 5 m of a leg of the other (a T), and, where the lines give no way
    otherwise, where two legs cross at no point of either (an X), as a boat turns from one
    leading line onto the next where they cross (decision, 2026-12-07). Without the X, GK Port to
    Stenskär (Open Data Charts, planned in fallback) found no way from the east–west leading line
    onto the Korsskär line, whose sound no 10 m square fits, and went round Grötö: 9.72 nm,
    against 9.25 nm with it, the way Gullkrona to Stenskär takes. Only where no way is found
    otherwise, because the shortest way along the lines is not always the shortest once drawn:
    the band the route is refined in (step 4) follows the way it is given. With crossings
    always, the Parainen–Nauvo trial's lines' way was 185 m shorter and its route 204 m longer
    (13.25 nm against 13.14 nm); refining both ways and keeping the shorter tripled the work of
    Parainen–Nauvo on Open Data Charts and still did not give back its route. Decided
    (2026-12-08): legs closer to parallel than a sine of 1e-8, as their degrees lie, do not
    cross (`PARALLEL`, `crossingOf`). Legs along one another within a few ulps were cut at
    points rounding chose: hundreds of metres apart by which leg came first, up to half a metre
    off a leg. A crossing found now lies on both legs within 1 cm, either way round alike. Only
    where legs touch at an end may one way round find one there and the other none; it lies
    within 1 mm of the end and is taken for a T. Decided
    (2026-12-07): what in a box's line graph does not depend on the ends is made once, its line
    base (`LineMemo`, carried on the plan's stages and dropped with the plan): the legs listed,
    their T and X cuts and the dead ends' bridges. Each graph asked, each of `LINE_GRAPHS` and
    each pair of ends, is still built fresh from that base: the ends' joins and the graph itself.
    A base is shared only by sessions on one index: by all of a plan's over a prepared index,
    else within one session, since a plan's later session may run on a newer index whose lines
    the first did not list (decision, 2026-12-08). Legs are looked up by a grid of squares, not
    each against all; nodes are numbered and the way found on typed arrays. The
    numbering, the order of cuts and joins and so the ties Dijkstra breaks are 0.7.0's: a
    property test holds the graph's construction and traversal order to a reference made as
    0.7.0 made them (`__tests__/helpers/line-graph-0.7.ts`). The reference shares the nearest
    point on a leg, the crossing of two legs and the heap with the planner, so a change to one of
    those changes both alike and is held by its own tests, not this one. Exact duplicate line features, which Open Data Charts indexes
    repeat, are kept: a twin takes one of an end's four joins and makes a dead end no dead
    end, so dropping them can change the way (on the five stored routes the routes stayed and
    the work rose 0.06 %; measured again 2026-12-08: the same routes, 1 776 work more on
    Parainen–GK Port and 634 on Helsinki); signalk-underkeel drops them at the source. Work, Pargas to Nagu: 1.5 M where the unbounded
    search spent 10 M proving nothing shorter; Turku to Nauvo 4.3 M against 11.9 M. A verdict's flags that only describe the water (`SWEPT`,
    `DREDGED`, `FAIRWAY_GAP`, …) no longer keep an accepted `unverified` leg out
    (`search/passes.ts`); `FAIRWAY_GAP` marks a leg held to a fairway's line through the gap its
    swept areas leave under a bridge. Fallböle to Sattmarkssundet: 1.5 nm, 8 legs along the line,
    where no route passed.

    Decided, with signalk-underkeel 0.8.0: a plan reads no GNSS. Its corridor is underkeel's, the
    cross-track limit and half the boat's beam, the hull on any track within the limit; the
    planner asks no session or route check for pilotage, the buffer underkeel once took from the
    boat's fix. Where the chart places its depths is the chart's own σ, which underkeel's corridor
    queries count past the corridor. A plan is sailed later and elsewhere than it is made: one HDOP
    reading turned Pargas–Nagu from 13.96 into 19.96 nm. Position error is underkeel's look-ahead's,
    underway, which also warns when the live fix is wider than the swept water left past the hull
    on the active route's leg. Invariants 1–7 hold: every leg is still the route check's, at the
    corridor underkeel checks.

16. **Band refinement.** Pulling and the taut string (step 4) shorten a route only within its way
    round each island: a route the squares led north of an islet stays north of it, however much
    shorter the way south (Pargas to Nagu passed north of Torrgrund, 140 m longer). So each part
    of a strict shortest route (step 14) is searched again on a grid in a band along it
    (`src/search/band.ts`), at the part's own corridor: a `route` part at the request's, a
    `narrows` part at the harbour corridor, so the refinement never draws a route into narrow
    water the narrows' price kept it out of. The grid is 100 m (`BAND_STEP`), 1 km either side of
    the route (`BAND_WIDTH`), and the route's own points every 100 m are nodes as well, joined to
    each other unchecked as parts of a leg that passed, so a harbour mouth or a fairway's gap
    narrower than the grid stays open. Lazy Theta\* runs on it: a point is given its neighbour's
    parent, and the leg from that parent is checked only when the point is taken from the heap,
    so a point taken costs one check. It runs 8 km of route at a time (`BAND_WINDOW`), then again
    with the cuts moved half a window, so each search explores only round its own piece. Its way
    is pulled and drawn tight, and replaces the part only when it is shorter and every leg passes;
    on half the work left, with the part as it was where that runs out. Not for a fallback, a risk
    cost or preference lines, whose price is not length. Pargas to Nagu: 12.87 nm south of
    Torrgrund, where it was 13.09 north of it, 2.5 M work more; Turku to Nauvo 17.36 against 17.38.
    A second pass searches a 30 m grid 200 m either side, only within 500 m along the route of a
    turn (`bandAroundTurns`, `FINE_BAND`), a window of route at a time where turns run together:
    a taut route turns only where it touches land or a shoal, so a shorter way through a gap
    narrower than the first grid starts near a turn, and its straight legs need no search.
    Pargas to Nagu 12.85 nm for about 1.3 M work more, shorter than a reference search on a 50 m
    grid 3 km either side (12.856 nm, 10 M work); the uniform 30 m grid along the whole route
    reaches the same for 6 M. A part's ends stay where it meets the next,
    so a route split into narrows parts gains less (Turku to Nauvo 17.354 nm, against 17.318 on a
    30 m grid over the whole route at the harbour corridor).
    Measured, not adopted (2026-12-08): running the fine pass only on a part the first pass
    shortened by more than a threshold, and keeping it only when it saves 1 m. The pass's gain
    does not follow the first's: on Parainen–GK Port a part the first pass did not shorten lost
    16 m to the fine one. At a threshold of 0 m Parainen–GK Port was 21.9 m longer (96 000 work
    less); at 1 m and at 5 m Parainen–Nauvo 2.9 m, Parainen–GK Port 23.1 m and GK Port–Stenskär
    1.2 m longer (6 000, 193 000 and 211 000 work less); the 1 m keep rule alone made GK
    Port–Stenskär 0.3 m longer for 64 work more.
    Invariants: every leg it offers is still the route check's (1); it only changes which passing
    legs make the route, never a verdict (2–6).

17. **The raster field** (`src/search/field.ts`, `field-geometry.ts`). Steps 4, 15 and 16 test
    thousands of legs, and each test was a corridor query of the chart: on Parainen to Nauvo
    15 246 of them, 4.4 M of the plan's 5.2 M work units. With a provider serving `raster`
    (§2.1), the planner reads the chart's own tiles a block at a time (`BLOCK` cells a side) and
    tests a leg against the cells near it. signalk-underkeel's corridor of a leg is a rectangle, the
    half-width and the leg's great-circle bow to each side and past each end, and its verdict
    counts every tile in it and, by the chart's position uncertainty, those within the raster's
    `reach` of it. So where every cell within that rectangle and reach passes the rule, the leg
    passes; where a cell no water level opens, or whose flags the rule does not accept, lies
    inside the corridor, it does not; any other leg is asked of `segment` as before. A box is
    settled the same way against its verdict's ring. The corridor's own cells are read first:
    a closed one settles the leg, any other not free leaves it to `segment`, and only a
    corridor all free is worth the reach past it, which is scanned only up to `MAX_RING_CELLS`
    cells. A chart of poor survey quality counts tiles kilometres off, and scanning that far
    costs more than the query it would spare: there a leg is only ever failed here.
    The margins are underkeel's own: the bow
    is measured as `legCorridors` measures it, and a ground metre is taken at most 1.2 % longer
    and at least 1 % shorter on the chart than on the sphere, for the ellipsoid and the ring's
    slack. The field answers only whether the rule passes a leg, so it serves the passes that
    read no more of a verdict: the fairway stage's pulling, band refinement and the pulling and
    tightening of a strict shortest route's parts (`settledCheck`), a square of the quadtree
    without a risk cost (a square it passes is free; one larger than a unit it fails is split
    unasked) and the narrow-water test. A search with a risk cost, a fallback and the search's
    own pulling by price ask the chart every time. A leg too long to check as one
    (`tooLongForOneLeg`, `src/plan/search.ts`) is never settled here: it stays `checkLeg`'s,
    not checked. A route's refinement
    is kept only when `segment` itself passes every leg of it, and the proof is the route check
    as ever. Measured on Parainen to Nauvo, as an example: the same 24 338 m route in 27 legs,
    0.81 M work units against 5.23 M, 1 072 legs and 746 boxes asked of the chart against
    15 246 and 3 496.
    Invariants: a leg or square settled on the raster is one the chart's own query answers the
    same way (`__tests__/search/field.test.ts`, `__tests__/plan/field-plan.test.ts`, and
    underkeel's `planning-raster.test.ts`), so no verdict changes (2, 3); every offered leg is
    still the route check's (1).
18. **A second look at the ends** (`src/plan/second-look.ts`). Each search lays its squares by
    its own trip, and a harbour stage hands over to the free water nearest the end on that grid.
    From Parainen to Stenskär the destination's handover fell south-west of the sound by
    Korsskär, which the main search's grid had closed, and the route went round by Spåharu
    sund; a plan of the last 3.3 km alone went through the sound, and moving the start 5 m
    opened it too. So where a stretch near an end runs well beyond the straight line, it is
    planned again as a trip of its own, with its own grid and handovers, and spliced in when it
    costs less at the search's own price (the reach, the detour ratio and the splice rule are in
    `src/plan/second-look.ts`). That trip: 17 190 m where it was 18 939 m. It is not a search for
    the shortest route: a detour away from both ends is not looked at again. Each look draws on
    the plan's one budget, counted whether its way is taken or not.

    Decided, 2026-12-07 (this reverses "a look out of work answers with the reason, never the
    route it set out to improve"): a plan's work is one `Budget` (`src/plan/stages.ts`), handed
    down the stages. The searches may spend all of `maxWork` and refuse at it (invariant 5); the
    passes that draw a found route tighter (step 4's taut string, the joints, the narrows'
    straightening) stop `optionalShare` (15 %) of it short, which the optional passes after the
    route is found keep: the second look and the shorter route (§4.4). An optional pass never
    refuses: a look that runs out of work, or finds no way, is dropped and the route stands,
    proved as every route is. On the review's 9 km trip with an islet and a wall the drawing took
    half the work left several times over, and the look then refused every budget from 0.9 M to
    2.0 M work where the route without it was found from 0.9 M. A look from a point that is the
    trip's other end is not run: it would plan the whole trip again on less work. A look whose way
    starts at the cut in a harbour part is dropped: its berth leg would lie mid-route. Every part
    at the harbour corridor is priced alike, harbour parts as narrows, their berth legs at their
    length. A route searched with `riskWeight` or `preferLines` is not looked at: its parts carry
    length and narrow water, not the risk or line price both ways were searched by, so a look
    compared them on terms neither was found by. After a splice the route is drawn tight across
    the cut where the parts there are of one kind and corridor (`easedAcross`, `joint.ts`), as at
    a handover. Invariants: the route is proved as every route is (1); a stretch only a fallback
    finds never replaces one that passes (2); a search out of work still refuses the plan, only
    the optional look is dropped (5).

    Decided, 2026-12-08: one rule chooses between two ways in hand (`src/plan/choice.ts`,
    `replaces`): a way that passes before any fallback, then the lower price by more than 1 m,
    a way off the lines within its slack. The price is the look's (`priceOf`): length, and at the
    shortest route's terms (`termsOf`) narrow water's `narrowWeight` and `narrowEntry`, a harbour
    part as a narrows part, berth legs at their length; length alone with preference lines or a
    risk cost. It decides the search's way against the lines' way (raw, both one part at the
    harbour corridor: by length, as before, the lines' way now only when shorter by more than
    1 m), the harbour stages' way against the lines' way (drawn: before by length, now by price,
    so a harbour way pays its entry as the lines' passage does), and a look's stretch against
    the route's (a stretch that passes now replaces one only a fallback found though it is
    longer; before it had to be cheaper). Where the search's raw way and the lines' differ by no
    more than `DRAW_GAIN` (2 %, about the most drawing has shortened a part) and the other lies
    under the stage's bound, the other is drawn too and the two compared drawn
    (`finishedRival`, `src/plan/narrows.ts`), with both drawings' work counted; refining both
    ways always tripled Parainen–Nauvo's work (step 15). The comparison is a drawing pass, so
    the rival draws only on the work short of the reserve the first left, its checks at the
    request's corridor included (2026-12-08, CodeRabbit on #50: those checks ran unbounded, and
    a first route found near the work limit was refused at it for a comparison it did not need).
    With no work left, or those checks cut short, the first stands with the work done; a
    provider's error still answers. Handovers are still taken in order,
    the first a way reaches, and the narrows' way round keeps its own rule (step 14). Measured
    on the stored routes and the trials: the same routes and the same work, the rival drawn on
    none of them. The rest of the review's pipeline (one `finish` for every generator, the last
    resort and harbour stages through the same choice) is not built: it would compare
    candidates that today are not both found, at the cost the bound above is there to avoid.

### 4.2 R2: planning beyond the chart box

`signalk-underkeel` indexes a box around the vessel (default 10 km). R2 adds a planning box to
underkeel: an index built on request for a region, in a build process of its own at the lowest
CPU priority, from the same cell cache, always behind the chart box around the vessel, one at a
time and released once unused, on underkeel's policy (its plan §4.11). API v1 gains
`prepare(region, signal)`; the version stays 1 and `features` lists it.

**Built:**

- `/plan` prepares the trip's index in steps (`Preparer.forTrip`, `src/plan/prepare.ts`, and
  `widened`, `src/plugin-api.ts`). Three regions are named: the trip's least region, both ends
  with the search's least margin and a harbour stage around them (`tripRegion`); its snug region,
  the box of both ends grown by a share of the trip's length (`SNUG_SHARE`), at least the least
  region's margin, its edges moved out to a grid (`SNAP_LAT`, `SNAP_LON`) and never past the
  search region (`snugRegion`); and the search region, every place the search may ask about: the
  square its region is cut from around the midpoint (§4.1) and a harbour stage's region around
  each end, each with a corridor's reach (`searchRegion`).
  1. A provider serving `held` is asked for an index it holds already that covers the least
     region; no build starts. Without one, a build in progress whose region holds the least
     region, or one of a corridor for this trip, serves it, else a build is started for the snug
     region. When the machine refuses a region as too large to build (413), the build turns to
     the least region, and when that is too, to a corridor (below). On the grid, a trip whose
     ends moved a little asks for the same snug region, which underkeel then holds.
  2. The plan is made on that index, and is planned again in a larger region only when
     `beatable` says a way leaving the index may beat it. That needs the index's box, less the
     band inside its edge where it reads no coverage (`EDGE_BAND_M`), not to hold the search
     region, and the plan to be one of: a 422 refusal for want of a way (`NO_WAY`,
     `UNVERIFIED_WAY`); a route priced at least `leavingAtLeast`, the least length of any way that
     leaves the box, which touches an edge and so is at least the way from one end to the edge
     and on to the other (its price is its length and `narrowWeight` more on each metre of its
     narrows legs, `narrowsWeight`); or any route of a plan that prices its ways by more than that,
     a risk weight, preference lines, alternatives or a fallback (`pricedByLength`), since a
     route's price is at least its length and a longer way leaving the box may cost less. Any
     other refusal, the work limit's and the risk budget's among them, stands, and so does any
     plan on an index with no box.
  3. The larger regions are the snug region, then the search region, each from a build whose
     region holds it, one in progress or a new one, never the held index or a corridor, and
     planned on only when it covers ground the last index did not. A 413 for a larger region
     leaves the smaller region's answer standing; a build still running answers 503 (below).
     Decided, 2026-12-07: any other failure of a larger region's build (a download that fails
     offline) leaves a route already proved on the smaller index standing too, with
     `region: { widened: false, reason }` naming the failure, which the panel says. A 503
     replaced a route whose legs had passed; the route offered is proved (invariant 1) and the
     failure is said (5), though a shorter way past the smaller index was not looked for. A
     refusal on the smaller index is still the failure's answer. A plan in a corridor is not
     planned again (2026-12-07): the corridor was built because the snug and least regions
     were refused as too large, and asking for the snug and whole regions surveyed the trip
     and found the same corridor twice more, or replaced the route with a 503 when a build was
     busy.

  Underkeel answers each `prepare` with the chart box when it covers the region, the whole index
  when there is no box, or a planning box built for it. The search and the proof run on that
  index; past it the chart reads no coverage, `unverified`, never `ok` (invariant 2), so the
  search keeps to the water it can check. Measured on Parainen to Nauvo, as an example: 829 km²
  asked for against 2 201 km² for the search region, the route 24.3 km against a least 32.1 km for
  any way leaving it.

- A build can take minutes on a Pi. `/plan` waits 20 s for it, then answers 503 with
  `preparing: true` and `Retry-After: 3` while the build runs on past the request. The
  panel plans again while the build continues, then asks to plan again later if it is still
  unfinished; it writes the plan only into a route unchanged since it was read. A trip whose
  least region lies inside a build's region waits for that build; others start their own, and
  every build is kept until it settles. A build a 413 turned to its own trip's least region is
  no longer shared past it: a trip it no longer holds asks for its own. A trip whose own build
  runs joins it when asked again, not the index held it was planned on: each retry planned the
  whole trip on that index again before waiting. Two builds run at most (`MAX_BUILDS`, decided
  2026-12-07): a trip that needs a third is answered 503 with `Retry-After: 30` and no
  `preparing`, building nothing. Each build ran until the plugin stopped, whoever asked, and
  unbounded, `/plan` requests for distinct trips queued a build each, every one releasing the box
  a plan was using. Decided (2026-12-07): a build no request has waited on or asked for in 90 s
  (`IDLE_BUILD_MS`) is aborted, as the plugin stopping aborts every build; it held back every
  build after it. The panel asks again every 23 s or less while it plans; a build given up on
  starts again at the next request, and one a `/prepare` at a pick asked for is lost when no plan
  follows within 90 s.
- A trip `plan()` refuses (over `maxDistance`, or start and destination the same point) builds
  nothing; a region larger than underkeel builds on the machine, even the least, is 413 with its
  reason. How large that is is underkeel's policy.

- A trip too long for even its least region is planned in a corridor (`src/plan/corridor.ts`,
  which holds its values), when underkeel serves `survey` and `corridor` (its plan §4.11). The
  planner asks for the depth survey of a region around the trip. On it, A\* finds the cheapest
  coarse route over cells that take the draft (the request's, else the vessel's the sessions
  take, else `COARSE_DRAFT`; the vessel's before 2 m since 2026-12-07: a 0.9 m boat's corridor
  kept out of water 0.9–2 m deep that its sessions pass), each end
  joined to the nearest such cell. A cell whose least charted bound does not take the draft
  costs more, so the route keeps to water deep enough all over where it can: such a cell may
  hold a shoal or an island the cells blur, and on Turku to Utö a route through them missed the
  real way. Where the survey carries the FTIA's fairway network (signalk-underkeel 0.12.0,
  `Survey.fairway`: per cell the greatest draft a navigation line through it is laid out for), a
  cell whose value takes the draft costs `FAIRWAY_COST` (0.7) of one, the A\* heuristic scaled by
  it, so the coarse route keeps to the fairways where they are not much longer, as a long trip
  through the archipelago does (decision, 2026-12-03). The corridor is the coarse route with a band each side and more around each end for
  the harbour stage, cut into boxes, and `prepare` builds those boxes alone; while the machine
  refuses it as too large (413), narrower ones are asked for in turn. The survey is optimistic,
  so the coarse route only says where to look: the search and the route check on the corridor's
  index decide, and past the corridor the chart reads no coverage. A corridor build serves its
  own trip alone, at its own draft. A survey that fails, or joins the ends by none, leaves the
  least region's 413 as the reply. Decided (2026-12-07): the planner remembers the corridor
  each of the last trips asked for was given (`KEPT_CORRIDORS`; a corridor used again counts as
  asked for then, 2026-12-08; kept when its build ends, whether a request waited on it to
  the end or was answered 503 while it ran on, 2026-12-08) and, when the trip is asked for again
  and no index held covers its least region, asks underkeel for that corridor as held before
  building anything. Each request went through the refused regions and the survey again, as a
  held corridor never covers the least region whole; a tiled survey downloaded every tile
  again. A peek refused (the corridor released) forgets it, and the trip is prepared as before.
- The search on a corridor's index knows its boxes (`Session.within`). It asks about no square
  whose box reaches past them: past them the chart reads no coverage, which no request accepts
  and the fallback never crosses, so such a square is unverified without a query and one across
  their edge is split until its parts lie inside or outside. Its region is the square around the
  corridor's boxes when that is smaller than the square around the midpoint, with a coarser
  smallest square than a short trip's: each halving of it doubles the boxes asked along a long
  trip's shores.
- A trip planned in a corridor, or past `maxDistance` where underkeel serves a survey, has a
  corridor's limits (`limitsFor`, `src/plan/options.ts`): a longer reach, and work in proportion
  to the trip's length, never less than a short trip's. Its index took minutes to build, and its
  shores are long.
- R2's exit trial (`npm run trial:r2`, `docs/trials.md`) plans Turku to Utö, 50 nm, on
  underkeel's own planning boxes, survey and build processes in a 2 GB memory limit.

- A survey too large for underkeel's cap on its area (413) is asked for in pieces: the trip cut
  into two to `MAX_SURVEY_TILES` parts along its line, each part's region grown by the whole
  trip's reach, so the pieces overlap and together cover the region a whole survey would have
  covered near the line. Their grids are joined at the coarsest piece's cell size, each cell
  the deepest any piece gives it and the least `shallowest`, as one survey would read it: the
  survey is optimistic either way, and the route check decides. Any other failure is the
  survey's.

**Still open:** most of a corridor's work is the search along the archipelago's shores, as in
§6. The corridor already steers that search, so §6's steering does not cut it.

### 4.3 R3: time-dependent search and tide gates

**R3a, the departure gate (built).** A request may give `latestDeparture`, at most 24 h after
`departure`. The planner never reads a tide table; it asks the planning API about legs over time
windows, at the lowest water in each.

1. The search runs over the whole horizon, from `departure` to `latestDeparture` plus the trip,
   so a leg it passes passes whenever the boat leaves.
2. When the plan does not pass as planned (refused, or offered only through the fallback), its
   route, or the fallback's route searched for the purpose, is the candidate. That search, and no
   other, keeps off what the chart does not state (§4.4), and a plan whose route crosses it is
   searched again: no tide opens a bridge of unknown clearance, and timing it found no departure
   where the bar beside it opens in six hours.
3. A candidate leg that passes at the lowest water of the horizon is not gated. Each gated leg
   is asked about over every 15-minute window of the horizon, at its own corridor width.
4. The departure is the earliest on the 15-minute grid, up to `latestDeparture`, at which every
   gated leg lies, as the boat reaches it, in windows it may be passed in.
5. The route check proves the route leaving then, leg by leg at each arrival. The plan is offered
   only if it passes, with `departure` and `gate` (the requested and chosen departures, the wait
   and the gated legs); else the refusal carries `gate.reason`, why no departure qualified: legs
   no state of the water level passes, or gated legs whose windows each pass but at no common
   departure.
6. Decided (2026-12-07): when the timing finds no departure for the candidate (not when it
   stopped for its work limit or an error), the plan runs once more without `latestDeparture`,
   on the work left, as R3d plans it, and its route is offered with `gate.waitMinutes: 0` when it
   passes as planned. The candidate is the fallback's route when the search over the whole
   horizon found none, and the fallback crosses the shortest failing stretch, which may be a
   shoal no water level opens rather than the bar open at the boat's own timing: a request that
   allowed a 6 h wait was refused where the same request leaving now was offered a route.
   Leaving now is the earliest departure the gate looks for. A `latestDeparture` equal to
   `departure` waits for nothing and is planned as R3d plans a request without one. The plan
   leaving now cut short by the work limit, or left unrun for want of work, answers the work
   limit, and one the planning API fails its error, never the first plan's route (invariant 5;
   CodeRabbit on PR #48: a fallback route was offered in its place). When it does not pass either, a
   request with `fallback` is offered the first plan's route, with `gate.reason`; that one is looked
   at closer then (§4.1 step 8), so the reason counts the legs of the route timed and does not
   number them (2027-01-02).
7. Decided (2026-12-07): a search for the fallback's candidate that reaches its work limit
   answers with that limit in `gate.reason` (alone, never a route, when the plan had one over what
   the chart does not state), and one the planning API fails answers with its error; timing that does not finish answers with its reason alone, never a route, as waiting
   en route does (R3b). The reply said "close every way" with no `gate` before.
8. Decided (2026-12-09): step 3 asks the slots that end within the horizon, `departure` to
   `latestDeparture` plus the trip and one slot, and no further: signalk-underkeel 0.15.0 throws
   `RangeError` for a window past a session's `until`, and the last of the slots rounded up ran
   past it unless the horizon was a whole number of slots, so every request that reached step 3
   with it failed (`miami-meloy-channel-tide`, and in `npm test` the gate's and waiting en
   route's tests once the synthetic oracle refuses such windows as underkeel does). The timing
   reads no slot past `latestDeparture` and the trip. The arrival windows of R3d and the windows
   of the check at the boat's own timing are to the minute on the grid from the departure, not
   from the clock's minutes: a window floored to the clock's minute began before a departure
   not on a whole minute, which underkeel refuses, and a request's windows, verdicts and work
   depended on the second it was made at, the water the same (`miami-meloy-channel-tide`, its
   tide modelled from the departure, did 3 818 747 or 3 818 755 work units by the second of its
   departure; `own-timing.test.ts` plans from a departure 12.345 s past the minute).

The work of step 3 draws on what the search left of `maxWork`.

**R3b, waiting en route (built along the route).** With `waitEnRoute`, when no single
departure passes, the boat may wait for the water on the way, at most `latestDeparture −
departure` in all, at the start and on the way together (`src/plan/waits.ts`).

- **Where it may wait:** at points along the candidate route, outside its berth legs, where the
  planning API finds water with room to swing at anchor `ok` (verified and passing) at the
  lowest water of the whole horizon, so any wait there is safe. The places and the detours to
  them are judged at the request's corridor, the one its route parts are proved at (2026-12-07;
  before, at the provider's default). Flags the request accepts for its
  legs never make a waiting place: a wait is in verified water or not at all. The spacing of the
  points tried and the room to swing are plan options (`waitSpacing`, `waitSwing` in
  `src/plan/options.ts`).
- **When:** each leg is gated as in R3a. Waiting is FIFO, so the schedule that arrives earliest
  is exact, and of those the one that waits least at sea is kept.
- **Cost** (decided, 2026-12-07): the table of leave times grows with the square of the
  route's places, a place every `waitSpacing` with room to swing: a day's waiting on a straight
  185 km route held 6.5 million times, 865 MB and 5.8 s in one hold of the event loop. It is
  built a leg at a time with a turn of the event loop between legs, stopping at the next turn
  once the plan is aborted, as an aborted session answers; whatever the schedule came to, a
  table that ended before its first pause included, an aborted plan's is stopped (2026-12-08),
  and past 3 million times
  (`MAX_LEAVES`, about 400 MB) the timing stops with "the wait schedule reached its size
  limit", a 422 with the gate's reason, never a route (invariant 5). Waiting only at the last
  place before a gated leg, as the review proposed, is not done: a detour's return at an
  earlier place can bring a gated leg onto an open slot that no later place can wait for, and
  the arrival came later (`wait-table.property.test.ts`). No other exact pruning holds
  (2026-12-08): a place offers its arrival and the slot-aligned times after it, so an earlier
  arrival cannot leave at a later one's unaligned arrival, and neither dominates the other. The
  table is kept as it is.
- **Proof:** the route is offered split where the boat waits, each piece proved by the route
  check from when the boat leaves for it, and offered only if every piece passes, with
  `gate.waits`. Timing that does not finish (its work limit, or the planning API's error)
  answers with its reason alone, never a route.

**R3c, waiting places (built).** A wait is at a designated place when one serves: one of the
request's `waitPoints` (up to 10), or a charted anchorage the session lists (feature "objects",
class `ACHARE`, unless its `RESTRN` prohibits or restricts anchoring), at the anchorage's centre
or where the route crosses it (`src/plan/wait-places.ts`).

- A designated place within `waitReach` (1852 m) of an inner point of the candidate route is
  joined to the nearest one by a detour out and back, which must pass, as the place's room to
  swing must, at the lowest water of the whole horizon. The detour counts as waiting.
- At each point two places are kept of those that pass: the one the boat would rather wait at
  (a user's point, then an anchorage on the route, then one off it, the nearer first) and the
  nearest. A designated place within a metre of a route point is waited at on the route only
  when that point has room to swing.
- The schedule is searched first over the preferred designated places, then over the nearest
  ones, and only when those find none over the route's own places too: the boat anchors where
  anchoring is meant to be. The nearest places serve any schedule the others do, and more of
  them pass at higher water, so a plan that passes at some water level passes at every higher
  one.
- The boat may leave a place as soon as it is back from the detour, besides the slot
  boundaries.
- The offered route goes out to the place and back, the piece after the wait starting at the
  place; each wait names its `place` (`user`, `anchorage`, `route`).

**R3d, the route passable now (built).** With no waiting asked for, the plan is the route the
boat can sail leaving at the departure, at its speed: the search asks about each square and leg
at the water of the time the boat can be there, not at the lowest water of the whole verdict
window (`src/plan/timing.ts`, `src/plan/now.ts`).

- On any route at most `reach` long, the boat is at a point no earlier than the straight line from
  the start to it takes, and no later than the latest departure plus the reach less the straight
  line from the point to the destination. String pulling only shortens a route, so every point of
  the pulled route keeps to the same bounds. A square or leg is asked about that window alone,
  widened for a boat from 16.7 % slower to 20 % faster (`timingSlack`, 0.2: the speed / 1.2 to
  the speed × 1.2, `speedRange`; 2026-12-08, CodeRabbit on #50: the README said "give or take
  20 %", which the code never checked), within the session's. Where that
  clamp leaves no window (a short trip at a low speed, a box reached only after the session's
  window ends), the session's whole window is asked: a reversed one, which signalk-underkeel
  refuses, was asked (2026-12-07).
- The window lies within the trip's, so the water there is never lower: a square the trip-wide
  question passed passes, and a bar the tide covers while the boat crosses it passes too, though
  it dries later in the window.
- The first search runs at the verdict window's own reach, so its route holds however the boat
  keeps to its timing (`timing.holds: "trip"`). When it finds none, not for want of work, and some
  water it met could pass at another time, it runs again at a shorter reach near the straight
  distance. A route found there is kept only when it fits that reach, for which its windows hold;
  else the search runs again at that route's length, until a route fits its reach, the reach is
  the verdict window's, or the work is spent (`timing.holds: "now"`: plan again before leaving
  later). Decided (2026-12-07): the ladder of reaches has no count. It stopped after two reaches
  and answered with the first search's refusal: on the review's two-gap chart the higher water
  was refused "land, shoals or obstacles close every way" where 1 m less water was offered a
  route (`__tests__/plan/now-monotonic.test.ts`). A wider reach only closes water, so no route
  between a reach and the length of the shortest route that passes there fits; stepping to that
  length never steps past the least reach at which one does. Decided (2026-12-08): the step is
  that shortest route's length, not the length of the route found first. Under narrow water,
  lines, a risk cost or weighted A* the search's first route can be longer than a shorter one
  that passes, and stepping to it stepped past the reach that one fits: on a wall with two tidal
  gaps and a risk cost on the short way, the ladder stepped to the long way's length, where both
  had dried, and refused a plan that less water at the long way's gap was offered. So a reach
  whose route is longer than it is asked once more, bounded by the reach: at the mode's costs a
  route under it, which fits; else, the bound having refused every such way, A* orders by length
  alone up to the trip's reach (`plainBound`), and its route is the shortest that passes there.
  That is one more search on each reach that does not fit, not a ladder of fine steps, and a
  reach whose first route fits is answered as before. It is exact in the search's own measure of
  length, along its squares; a route is measured as drawn, which is no longer, and where the
  harbour stages or the lines' way supply the route, it is the shortest among the ways they
  offer.
- Decided (2026-12-08): a route at its own timing. A reach's shortest route that is longer than
  the reach is checked leg by leg over the window the boat sails each leg in along that route,
  leaving at the departure: from the distance to the leg's start at `speed × (1 + timingSlack)`
  to the distance to its end at `speed / (1 + timingSlack)`, to the minute, each leg strictly, a
  berth leg to `berthable`, as the proof holds them (`passesAtOwnTiming` in `src/plan/timing.ts`).
  A leg that fails over its whole window is asked again in pieces of at most 500 m
  (`OWN_PIECE`), each over its own window, and passes when every piece does; the route is then
  offered with those pieces as its legs, so the proof asks each over a window within the one it
  passed at. The pieces are of one length along the leg as drawn (`cutEvenly`), and each is timed
  by the distance along them to its ends (2026-12-08): cut and timed at equal fractions of
  longitude and latitude, a diagonal leg's pieces differ in length, as a degree east shrinks
  toward the pole, and CodeRabbit found piece 92 of 111 of a 55 km leg at 60° N sailed 6.5 s past
  its window (`__tests__/plan/own-timing.test.ts` holds every piece's window over its sailing
  time at any latitude). The pieces are a little longer than the leg, so each leg's window also
  ends as late as every leg before it, were it cut, makes the boat. The check's work is the
  ladder's, and the ladder ends with the work limit once its work reaches `maxWork`, by a search
  or by this check alike (`spend` in `src/plan/now.ts`, 2026-12-08): a route found on the last
  of the work is not offered, and a check the limit cut short does not read as a leg that fails,
  which after a fallback route had the fallback offered (invariant 5). When every leg passes the route is offered, `timing.holds: "now"`. That window lies
  within the window of a reach of the route's own length, which holds for any route that long,
  so the check passes what the next reach would and more where the route runs round from the
  straight line: a wall with a tidal gap and the only way on 7 km north of it, where the reach
  of the route's length kept the gap to 6 550 s, was refused "also at the water the boat meets
  on the way" with the gap drying at 6 200 s, and the boat leaves it by 3 300 s
  (`__tests__/plan/own-timing.test.ts`). `holds: "now"` so means: the route passes leaving at the
  departure at any speed from 16.7 % slower to 20 % faster than the boat's (`timingSlack`), along this route; before, it meant the
  windows of any route within a reach. Pieces, because a whole leg's window runs from a bar at
  its start to the time the boat ends the leg: checked whole, a property test found 0.31 m more
  water refused where less was offered, its route having a 6.4 km leg from the gap where the
  lower water's turned 600 m past it (invariant 3). With pieces that property holds over 200
  runs; it rests on the search finding routes through the same water at both levels, not on a
  proof. The check costs one query a leg, and one a piece of a leg that fails whole. The
  stored routes and trials plan as before: their water level is constant, or their first
  search passes.
- A fallback route is the last resort: when the first search can only fall back, the searches at
  the boat's own timing run first, strictly, and a fallback route offered after them holds
  only at the departure (`timing.holds: "now"`).
- The later searches ask again only about water: a verdict no water level changes (passing water,
  land, no chart, a closed area) is the first search's, since water that passes over a window
  passes over any part of it.
- Decided (2026-12-07): one request asks each question once. Every search of a request records
  each box and leg verdict with the window it asked at, and every later search of the request,
  its own later stages included, answers from it: at the same window (same corridor, same
  timing) any verdict, the same one signalk-underkeel would give; at a window within it, only a
  verdict no water level changes (`reusable` in `src/plan/timing.ts`). The gate's fallback
  search asks the first search's windows, and its plan leaving now (R3a step 6) windows within
  them. Before, the fallback search asked the first search's questions again, a harbour stage's
  fallback pass its strict pass's squares, and the plan leaving now every question again: with
  step 6 added, the Miami Meloy Channel trial took 6.32 M work against its 4 M budget (3.31 M in
  0.7.0, without step 6) and now takes 3.84 M. A
  verdict reused across reaches is now checked against the window it was met at: before, a box
  past a tighter reach was answered with the wider reach's verdict over a shorter window.
- Monotonic: each window depends on the geometry and timing alone, never on the water, so more
  water passes every square at least as well, and a tighter reach gives windows within a wider
  one's. Refused at the tightest, no route is passable now.
- The proof stays the authority: every offered leg is the route check's at its own arrival
  (invariant 1). A request with `latestDeparture` after its `departure` is timed by the gate
  (R3a) instead.

Waiting farther off the route than a detour is not planned: the plan is the route passable now,
or a wait the request asks for.

### 4.4 R4: risk, alternatives, air draft, rules

- **Cost** = distance × (1 + α · P / threshold), so routes keep away from the margin; swept
  areas (`SWPARE`) carry little σ and are preferred on that alone. P is the square's box verdict
  risk and the threshold the accepted probability. A free square whose risk adds more than
  `riskSplit` (0.1) to its cost per metre is split, down to `riskCell` (80 m), to find the
  clearer water in it, and a direct line that passes but weighs as much is searched around. With
  a risk cost, A\* is plain (greed 1): weighted A\*'s slack of 25 % would swallow a preference
  this small. String pulling prices each shortcut it tries at its own verdict, as the search
  prices water with that verdict (a leg's risk is its worst point, so the price is pessimistic),
  takes one only when it costs no more than the path it replaces, and of those the one whose
  cost with the path's on to the end is lowest, not the farthest: pulling does not draw the
  route back to the margin. At weight 0 pulling is as in §4.1.
- **Risk budget:** the product of each leg's (1 − P) stays above 1 − budget. Every offered route
  states its risk, 1 − Π(1 − P); a route over `riskBudget` is refused with both numbers.
- **Alternatives:** shortest (α = 0), balanced (α = 2) and safest (α = 10, plus a fairway
  preference once the rules below give one), each searched and proved as a plan of its own at the
  plan's work limit. The reply is the first within the budget, in that order, with every
  alternative listed by its length, risk, status and legs, or its reason; `sameAs` where one
  repeats an earlier route, and `dominatedBy` where one is no shorter and no less risky than an
  earlier one. The search sees risk at its squares' box verdicts, a square and its buffer, which
  in a narrow channel near the threshold are coarser than a leg's corridor; a larger weight can
  then find no safer route, and the listing says so rather than calling it safer. Alternatives
  are planned at one departure: not with `latestDeparture`.
- **Shorter route** (decision, 2026-12-01): with `shorter: true` (the panel asks for it), beside a
  route that passes as planned, the cheapest way along the charted lines at the harbour corridor
  (`plan/shorter.ts`, `plan/marked-lines.ts`) where a leg the check fails, but whose flags the
  fallback may cross (`crossable`: never land, water with no chart or a hard rule), costs 21 times
  its length instead of closing the way. A line's dead end is joined to the nearest points within
  300 m that the lines reach only more than twice as far round (`plan/line-bridges.ts`): lines
  drawn from fairway areas stop where the areas leave a gap. Each failing leg is cut by bisection
  to its failing middle, to 2 m, and the stretches between pulled straight as the fairway stage
  pulls its way. The way is proved as one `narrows` part and listed as `shorter` (route, length,
  `saves`, `failing` metres, risk, status, legs) only when it saves at least 1000 m and 10 % of
  the passing route, fails over 300 m at most, and every leg is crossable. It is never the plan's
  route and never ranked `ok`: its failing legs are the route check's `fail`, marked, and the
  skipper chooses (invariants 1, 2, 4 hold; the decision is to show such a route at all, which
  before only the fallback did when nothing passed). The case, on Open Data Charts with the
  derived fairway lines: Parainen–Nauvo passes round the south, 18.22 nm; the shorter route
  past Sattmark is 13.6 nm, 29 legs, one of them 98 m across Parainen harbour, charted only as a
  0–3 m depth area between two swept parts of the Haverö–Högen fairway.
  The way is not looked for beside a route no way can beat by enough (decision, 2026-12-07):
  where the route less the gain needed is shorter than the straight line between its ends less
  1 % and 300 m (`mayBeShorter`: a provider on the ellipsoid measures under 0.5 % less than the
  sphere, and signalk-underkeel rounds each leg to the metre). Parainen–Nauvo's 23.9 km route
  lies within 1.2 km of its 22.7 km line; the search for a way took 2.7 s of a 7.6 s plan and
  166 000 work, and the reply's `work` falls by as much.
  The way joins lines where they cross at no point of either only where they give no way
  otherwise, as the fairway stage does (§4.1 step 15; decision, 2026-12-07): 0.7.0 joined them
  there always, by `lineGraph`'s default, and a marked way could turn at a crossing where the
  lines gave a way before. It is an optional pass (§4.1 step 18, 2026-12-07): it runs on the work the plan left, none when
  the plan spent it all, and its work counts in the reply's `work`. Before, it ran on a second
  full `maxWork` the reply did not count.
- **Air draft** from the request's `airHeight`, else signalk-underkeel's vessel (its Air height
  setting or `design.airHeight`): blocked under a bridge or an overhead cable or pipe whose
  clearance minus the water level rise above its datum is below air height plus
  signalk-underkeel's air margin (its **Air margin** setting).
  signalk-underkeel holds every box, leg and route check to it, and to the hard rules below, at
  the window's highest water (its plan §4.11, feature `objects`), so a square under a bridge too
  low for the mast is never free, and its flag, `AIR_DRAFT`, is not one the fallback crosses. A
  request with an air height to a provider without `objects` is refused (503) rather than planned
  past the bridges; a trip planned on an index the provider prepared for it keeps the provider's
  `objects`. Sessions also list the chart objects in a box, for the preferences below;
  signalk-underkeel's planning API (its plan §4.11) defines that listing and its limits.
- **What the chart does not state** (decision, 2027-01-01, #62; the idea and the bridge tests are
  jrehm's): the lowest-risk route may cross charted water that signalk-underkeel leaves
  `unverified` because the chart does not state something in or over it: a bridge's clearance
  (`CLEARANCE_UNKNOWN`), or the depth of an obstruction across a dredged channel
  (`DEPTH_UNKNOWN`). Before, the fallback crossed neither, and no trip was planned down the
  Detroit River, where pipelines lie across the channel and the Ambassador Bridge has a clearance
  charted only over its middle. The status tells
  (`reviewable`, `src/search/fallback.ts`), not a list of names: signalk-underkeel fails water its
  depth or a rule closes and leaves `unverified` what it cannot tell, so a flag it adds later is
  crossed or closed as it means it. Water with no chart, never asked about or answered without
  flags stays closed, and so does a square that fails its depth under such a flag, since what
  fails it cannot be told. The leg keeps its `unverified` and the flag (invariants 1, 2) and is
  priced as unverified water, about a hundred times its length, so a way round shorter than that is
  taken. Only a request's own `fallback` crosses it: no strict plan, berth leg, shorter route or
  route for the tide gate to time does (§4.3).
- **Hard rules:** an area where entry is prohibited fails (`ENTRY_PROHIBITED`), and so does a leg
  that sails a traffic lane against its direction rather than along it or across it
  (`TSS_WRONG_WAY`). Both are signalk-underkeel's verdicts, by the tolerances its route check
  defines (its plan §4.11 and `docs/HOW-IT-WORKS.md`), so the planner never judges a lane's
  direction itself; the search crosses neither flag. A box in a lane has no course, so the search
  may plan along a lane the wrong way, and the proof refuses it at the leg. Flags that only name water (`TRAFFIC_LANE`, `ENTRY_RESTRICTED`,
  `AREA_TO_BE_AVOIDED`) are crossed as their verdicts allow.
- **Preference lines (R4c),** asked for with `preferLines`: the lines a session lists
  (`objects`) of class `NAVLNE`, `RECTRC`, `NAVLINE` (a fairway's navigation line, such as the
  FTIA's) and `TRACK` (the boat's own passages) are kept to (`src/search/prefer.ts`), but not a
  navigation line laid out for less than the request's draft (its `designDraft`, else its swept
  `depth`: lines laid out for the boat, below). Water whose
  square's centre lies within reach of a line (`preferReach`) costs what it would anyway, and
  any other a little more per metre (`preferWeight`): a discount on the lines that keeps every
  weight at least 1, as A*'s heuristic needs, so a route keeps to a line where the detour costs
  less than that weight's share of the distance. A free square only partly near a line is split
  down to the risk cost's resolution; the lines' segments, clipped to the search region, are kept
  in a grid, so each test reads only those near it. A\* runs with a small slack (`FINE_GREED`)
  wherever a weight carries a preference, a risk cost or lines, so every preference worth more
  than that is kept. The values are `src/plan/options.ts`'s and `src/plan/search.ts`'s. String pulling prices a shortcut by the share of it
  off the lines, as the squares it crosses are counted; a fallback route without a risk cost is
  straightened by its own rule, since pricing a whole leg at its verdict let no shortcut through
  risky water and left Miami's Bayside route 115 legs long. A two-way line (`twoWay`) is moved
  `starboardOffset` to starboard of the way the boat sails it, from its end nearer the start and
  on through its bends (COLREG rule 9); a leading line is followed as charted. Decided: off by default, until field
  trials show the lines make routes better and not only different; on the Turku trial with the
  FTIA's 474 lines the route keeps to them at 20.0 nm against 19.8 nm, for 9.4 M work units
  against 5.8 M (`turku-guest-harbours-b-lines`). Decided against: a cost per turn, which A\*
  over squares cannot price without a heading in its state, and string pulling already keeps
  turns few; and offsetting within `FAIRWY` areas, which chart no centreline, where a
  navigation line gives one.
- **Finnish fairway data:** Finnish Transport Infrastructure Agency open data (fairway areas and
  navigation lines, CC BY 4.0) as preference lines, read through underkeel's WFS client and served
  as `NAVLINE` objects, two-way; from signalk-underkeel 0.12.0 also from Open Data Charts, which
  carries them in Finland, each with its swept `depth`, its fairway's `name` and `boatRoute`.
- **Lines laid out for the boat** (decision, 2026-12-03, `src/plan/laid-out.ts`): a line is kept
  to and followed where its design draft takes the request's draft, or, where it states none (the
  FTIA writes 0), where the depth it is swept to does; a line stating neither takes any boat. A
  deeper draft never keeps to a line a shallower one does not (invariant 3).
- **Boating routes** (decision, 2026-12-03, `forBoats` in `src/plan/modes.ts`): where the region
  has lines of boating routes (the FTIA's VL4–VL6), the preference keeps to those and to lines no
  class is stated for, not to lines of shipping fairways alone, whose water stays open but no
  longer draws the route: a small craft keeps out of the way of ships in a narrow channel (COLREG
  rule 9(b)), and the boating routes are laid out for it. The boating routes are found among all
  the region's lines before the draft is asked (`keptLines`), so where they are too shallow for
  the boat no shipping fairway draws the route in their place, and a deeper draft never keeps to
  a line a shallower one does not. A request's `boatRoutes: false` keeps to every line. The fairway stage through narrows follows every line laid out for the draft.
- **Own tracks:** passages the boat has logged (underkeel's living chart), served as `TRACK`
  objects only at a water level no lower than when they were sailed, so a track lowers cost, never
  risk (invariant 6).

### 4.5 R5: Freeboard UX and upstream

- Extension panel: start at the vessel (`navigation.position` from the host's Signal K stream)
  or at the first point of a selected route, destination at its last point; the plan written
  with `route.replace` as an unsaved draft; the timed plan and each leg's flags in words in the
  panel. Above that table, the legs to check (decision, 2027-01-01, #62): those not `ok`,
  neighbours with one status and one reason in one row, without the flags that only describe the
  water (`DESCRIBES`, `src/search/passes.ts`), so that what a skipper has to look at is not lost
  among 34 rows.
- Panel choices (decision, 2026-11-23): the panel asks only what changes from trip to trip. The
  start (the boat or the route's first point); the route (shortest, or using fairways, which is
  `preferLines`); and the wait for
  the tide, which always allows waiting on the way (`waitEnRoute`; it waits there only when no
  single departure passes). A row of route parameters shows the route check's settings
  (`GET /status` `defaults`) and changes them for the plan: the cross-track limit, the speed in
  knots, and the accepted risk at three levels around the route check's own _p_: _p_/10, _p_ and
  min(5 · _p_, 0.5). A stricter level never offers what a less strict one refused (invariant 3).
  The row shows the draft too, as signalk-underkeel states it in `defaults()` (its configured
  draft, else Signal K `design.draft.maximum`); a draft typed in the panel is sent for the plan
  and not kept, so it never plans a later trip unseen. The air height is shown and typed the
  same way (`defaults()`'s `airHeight`: signalk-underkeel's Air height setting, else Signal K
  `design.airHeight`; sent as the request's `airHeight`, not kept), with the clearance a bridge
  or an overhead cable must give under it: the air height plus `defaults()`'s `airMargin`. With
  `airMargin` stated and no air height, the row and the field say that bridges and overhead
  cables are not checked (invariant 5); a signalk-underkeel that states neither, 0.13.0 or
  earlier, does not say what it plans with, and the panel says that. `GET /status` states
  neither for a provider without the feature `objects`, which gives the planner no bridges, so
  the panel never reads an air height as checked there. What the panel shows describes the plan
  it sits beside: the fields show the route check's settings as they are when a plan is asked,
  never ones kept from an earlier plan, and say the air height is not known when they cannot be
  read; under a result the panel says what the route on the chart was planned with, so fields
  changed afterwards describe the next plan alone. A value not typed is signalk-underkeel's
  own at the time of the plan, and the panel says so. An air height typed out of range
  states no clearance. Narrows and the re-plan of a
  dragged waypoint are always on. The lowest-risk route is no longer a check box: after a
  refusal the panel offers it as a button, which plans again with `fallback`, so the boat's
  crew sees why no route passes before they take one with risky legs. Depth data marked not
  for navigation depends on the charts, not the trip: it is the plugin setting
  `acceptNotForNavigation`, the `accept` of a request that names none. The panel keeps its
  choices in the browser.
- No alternatives in the panel (decision, 2026-11-23): the panel no longer offers the shortest,
  balanced and safest routes, nor draws them as a map overlay (its one overlay is the legs picked
  in its tables, #62); `alternatives` stays in the REST API (§4.4).
  In the archipelago they were refused where the shortest route was not: the balanced
  and safest routes are planned without narrows (§4.1 step 14), at the request's corridor, which
  holds no way through the sounds the shortest takes (Pargas to Nagu at xte 30 m: the shortest
  12.85 nm, both others refused). Planned through narrows at the harbour corridor, the search
  sees a leg's risk at that corridor, less than the request's wider corridor meets in open water,
  and Pargas to Nagu reached the work limit after 5.6 minutes. Where they were offered they kept
  close to the shortest: its riskiest leg there is 0.05 %, a twentieth of the route check's _p_.
  Three plans for each request cost three times the work on a Raspberry Pi. The panel's risk
  level (low is _p_/10) asks for a safer route, and the lowest-risk route follows a refusal.
- Interactive editing: when exactly one point of the route the panel wrote moves (`route.dirty`
  from the host), the legs from the point before it to it and from it to the point after are
  planned again, each as a plan of its own, and spliced in; the dragged point stays where it was
  left. Each leg is checked at the time the boat sails it, without waiting for the tide: the leg
  before the point from when the boat reaches its first point under the written plan's timing
  (its departure, the gate's when it waits, or now when that has passed, its speed and its waits
  on the way: `reachedAt` in `public/planner-shared.js`; 2026-12-07, it was checked leaving now),
  the leg after the point from the first one's `arrival`. A later planning aborts the earlier
  one's requests, which ran on the server to their end, and its retries while an index builds
  stop and show nothing; a host or planner that does not answer leaves the drag with that
  reason, never "Planning…". A leg that cannot be planned so, needing a wait
  among other reasons, leaves the drag as it is, with the reason, and a route changed again
  meanwhile is not written. The panel notes the whole route is then to be planned
  again for its check.
- `routePlan` in the `navigationSafety` services contract: the manifest offers it
  (`services.navigationSafety.provides: ["routePlan"]`, `POST {base}/plan` with the request and
  reply of §5); Freeboard core and signalk-underkeel's copy of the contract schema list it next.
- **Panel trial** (`npm run trial:panel`, `scripts/trials/panel-trial.js`): the panel in
  Chromium, hosted by the bus's own host implementation over one route, planning through
  signalk-underkeel's planning API on the field trials' charts. It plans the shortest route from
  the route's first point, takes the lowest-risk route when the plan is refused, drags a waypoint
  and waits for its legs to be planned again.
- **Freeboard trial** (R5's exit, `docs/trials.md`): the panel in Freeboard-SK on a Signal K
  server with signalk-underkeel and Charts Provider, planning a Miami route from the panel, the
  plan written into Freeboard's route.

### 4.6 Navigational warnings (signalk-navwarnings W5)

signalk-underkeel's route check lists the navigational warnings in force over each leg's corridor
while the boat is on it, when signalk-navwarnings runs in the same server
(signalk-underkeel `docs/rfcs/navigational-warnings.md`). The proof checks the route part by
part, so the plan lists the warnings of every part (`src/plan/warnings.ts`): each warning once,
in route order; each warning source once, a source one part saw as not current kept so; and
`reason` when no source serving the route's waters is current. A part whose check did not list
them, or listed them unreadably, leaves the route's `check.navWarnings` as
`{ checked: false, reason }` (invariant 5). Each leg keeps the keys its own check listed.

As built, the warnings only name what the route passes: they do not change the route or any
status (invariant 1). Next, the search costs located warning areas the way it costs risk, and a
request option, off by default, treats them as obstacles, since a position read from a warning's
text can be wrong.

## 5. REST API

`POST /plugins/signalk-route-planner/v1/plan`

```jsonc
{
  "from": [22.1, 60.2],
  "to": [22.31, 60.27],
  "departure": "2026-11-18T07:00:00Z", // optional; default now
  "speed": 3.1, // m/s; default underkeel's route-check speed
  "xteLimit": 30, // optional
  "probability": 0.01, // optional
  "draft": 1.9, // optional override
  "airHeight": 17, // optional, metres above the waterline; default underkeel's vessel
  "latestDeparture": "2026-11-18T19:00:00Z", // optional: wait for the tide up to this, ≤ 24 h
  "waitEnRoute": true, // optional, with latestDeparture: wait on the way too (§4.3 R3b)
  "waitPoints": [[22.05, 60.01]], // optional, with waitEnRoute: where to rather wait (§4.3 R3c)
  "riskWeight": 2, // optional, 0..100, default 0: the risk cost's α (§4.4)
  "riskBudget": 0.01, // optional: refuse a route whose risk is over this
  "preferLines": true, // optional, default false: keep to the charted lines (§4.4 R4c)
  "boatRoutes": false // optional, default true, with preferLines: false keeps to every line (§4.4)
}
```

With `alternatives`, which plans at one departure and sets its own risk weights:

```jsonc
{
  "from": [22.1, 60.2],
  "to": [22.31, 60.27],
  "riskBudget": 0.01,
  "alternatives": true // not with riskWeight or latestDeparture (§4.4)
}
```

Reply 200:

```jsonc
{
  "plannedAt": "…",
  // The departure and speed the route is checked for (with a tide gate or waits, the departure
  // they chose); holds "trip": at any time in the verdict window, "now": only leaving at the
  // departure (§4.3 R3d).
  "timing": { "departure": "…", "speed": 2.5, "holds": "trip" },
  "route": {
    "type": "LineString",
    "coordinates": [
      [22.1, 60.2],
      [22.18, 60.23],
      [22.31, 60.27]
    ]
  },
  "length": 14250, // metres
  "arrival": "…", // when the boat reaches the end: departure, waits and sailing time
  "risk": 0.0021, // 1 − Π(1 − P) over the legs
  "riskWeight": 0,
  "status": "ok", // worst leg status
  // Underkeel's route-check legs, numbered through, each with its `part` ("harbour" or
  // "route"), `xteLimit`, for a berth leg `berth: true`, and the keys of its navigational
  // warnings when the check lists them; `parts` spans them.
  "check": {
    "legs": [/* … */],
    "parts": [{ "part": "harbour", "end": "start", "xteLimit": 0, "legs": [0, 4] }],
    // The navigational warnings of every part, or why they were not checked (§4.6):
    // `RouteWarnings` in src/plan/warnings.ts.
    "navWarnings": {/* … */}
  },
  "underway": "ok", // with berth legs: the worst status of the other legs
  // The open data the route leaned on, each to be credited where the route is shown: the FTIA's
  // navigation lines it kept to, Traficom's WFS depths a leg crossed. None, [].
  "attributions": [
    { "source": "ftia", "text": "Source: Finnish Transport Infrastructure Agency …" }
  ],
  // With latestDeparture, when the plan waits for the tide (§4.3):
  "departure": "2026-11-18T13:15:00.000Z",
  "gate": {
    "requested": "…",
    "departure": "…",
    "waitMinutes": 375,
    "legs": [3],
    // With waitEnRoute, each wait on the way, in order:
    "waits": [
      { "at": [22.04, 60.0], "place": "anchorage", "arrive": "…", "leave": "…", "minutes": 678 }
    ]
  },
  "berths": [{ "end": "start", "leg": 0, "length": 12 }],
  // When a larger region's index failed to build after this route was proved (§4.2):
  "region": { "widened": false, "reason": "planning box build failed: …" },
  "direct": { "status": "fail", "worst": [22.21, 60.24] }, // the straight line's check
  // With alternatives: which was offered, and each with its length and risk or its reason.
  "chosen": "shortest",
  "alternatives": [
    {
      "name": "shortest",
      "riskWeight": 0,
      "route": {/* … */},
      "length": 14250,
      "risk": 0.0021,
      "status": "ok"
    },
    {
      "name": "balanced",
      "riskWeight": 2,
      "route": {/* … */},
      "length": 14610,
      "risk": 0.0004,
      "status": "ok"
    },
    {
      "name": "safest",
      "riskWeight": 10,
      "route": {/* … */},
      "length": 14610,
      "risk": 0.0004,
      "status": "ok",
      "sameAs": "balanced"
    }
  ],
  "work": 182340
}
```

Reply 415 for a body not sent as `application/json` (decided 2026-12-07: a web page can send any
other type across sites with no CORS preflight), 400 for one that is not JSON or not a plan. Reply
422 when no route exists, with `reason` and, when the search met water the check cannot verify,
`unverifiedSquares`: how many one-unit squares it was; a 422 is only ever that refusal (§4, decided
2026-12-09). Where a reply states `work`, it is the whole request's (`WorkTally`, §4), but for a
plan stopped in underkeel's request thread, whose work there can be left out (§4). Reply 503 with
`errors` when the plan was stopped (the plugin stopped or restarted, the client gone), when the
planning API is missing or not ready, when the provider answers a session or route check 422 (no
draft configured), with `Retry-After` when the trip needs a build past `MAX_BUILDS` (§4.2), with
`Retry-After` when underkeel's request thread loses the plan or aborts it there (§6, "The search off
the server's thread"), and with `preparing: true` and `Retry-After` while underkeel builds the
trip's planning box (§4.2). Reply 413 when the trip's region is too large for underkeel to build on
the machine. Any other failure of the provider's (a 400, a 500, a 503) is answered with its own
status and its error in `errors`. A plan that throws, in underkeel's request thread or on the
server's, is answered 500 with `internal error` and its error in the server log.

`POST /plugins/signalk-route-planner/v1/prepare` takes a `/plan` body and starts what a plan of
it would wait for first, the index of the trip's region held, read back or built (§4.2), without
planning (`src/plan/warm.ts`). It answers at once, without waiting for the build: 200
`{ "state": "ready" }` when an index serves the trip, 202 `{ "state": "preparing" }` while one is
built for it, 200 `{ "state": "none" }` when nothing is started for it (its ends at one point,
or further apart than `maxDistance`: a corridor's survey and band are minutes of downloads, not
begun for a route only looked at), and `/plan`'s 400, 413 and 503 otherwise. The build runs on
past the request, as a plan's does, and the plan that follows waits for the same build. While
one trip's build runs no other trip's is started ahead, and that trip is answered `none`:
underkeel builds one index at a time, and a second would hold back the plan of the first. The
panel asks once a route or a start picked in it has stood a moment, never as it opens: the
build downloads the region's depths.

## 6. Performance budget

Raspberry Pi 4 is the reference. One plan may do at least the plugin's work budget setting, by
default 1 200 000 underkeel work units (about 3 s on a Pi 4 at underkeel's calibration, 0.4 s on
an i5 laptop) and settable from 100 000; a longer trip may do more, in proportion to its straight distance, and a trip planned in
a corridor more still (§4.2), since a longer trip meets more shore. A\* stops at 80 % of that and
string pulling at the whole. A plan's stages (the main search, harbour stages, the main search again)
draw on that one budget, each with what the stages before it left. The proof is underkeel's
route check, bounded by `/route-check`'s own limits; its work is not counted in the plan's. Work
is counted, never timed, so a request gives the same answer on any machine.

The 3 s is an estimate: 0.10.0 took 3.4 s for that budget on an nVidia Jetson Orin Nano, a faster
machine, in underkeel's request thread beside a boat's other programs. No Pi 4 has been measured.

What a budget takes on the machine at hand is measured, not assumed: the plugin times the plans
it runs, and once a plan of at least 100 000 work units has run, its status and `GET /status`
give its work units a second and what the budget takes here. The rate only reports; no plan's result depends on it.

**Where the work goes** (`npm run trial -- --profile`): nine tenths of it is boxes under 50 m, at
the shores the search meets. R2 cuts those by asking about fewer of them:

- the start and destination joins and the harbour handovers search the squares near an end in
  order of distance and stop once they have enough candidates (`QuadTree.nearest`), instead of
  classifying every square within the access or harbour radius (`src/plan/options.ts`);
- A\* classifies a square when it reaches it, not when it reaches a neighbour (lazy A\*);
- A\* is weighted (`greed` 1.25);
- the strict search crosses marginal water at a cost instead of failing and handing the whole
  route to the fallback;
- an end the search cannot join goes to its harbour stage before any whole-route fallback,
  whose risk-weighted search reaches across the whole region.

With these the field trials' work fell on every case but the Bayside fallback, most where a
harbour end had sent the whole route to the fallback; `docs/trials.md` records each case's work.

**The planner's own time** (decided, 2026-12-07), which work does not count and which on the
stored routes was about as much as the chart's. The search, its guide, the pricing of a leg's
narrow water and line distance and the raster blocks now allocate less and compute less again:
a square's neighbours are kept without a record each and a split square's children's found in
one walk round it, a square's estimate and a leaf's distance from the lines are computed once,
not each time they are asked. None of these changes a route, its length or its work: the stored
routes in both modes and the field trials give the same, and each change's property test holds
it to what it replaced. Drawing a route tight (`taut`) no longer prices a leg its verdict closes,
nor a leg it measured before, and stops pricing narrow water at the plan's work limit; the
reply's `work` falls where it did, by at most 2.1 % on the stored routes. With all of them and
each box's line base made once (§4.1; each graph is still built from it), on this machine (a
Jetson, median of 3, other load present): GK Port–Stenskär 11.3 s against 15.7 s,
Parainen–Nauvo 4.1 s against 6.7 s.

**Steering** (`src/plan/steer.ts`, `src/search/guide.ts`). Before the main search between the
joined ends, a coarse pass searches the same region at squares no finer than `steerCell`: a
second quadtree on the same frame, its unit a power of two of the fine one, so each of its
squares is one of the fine tree's and their box verdicts are shared, asked once. A coarse square
that is not free costs `STEER_MAYBE` per unit, since it may hold a way through; one with no
coverage, or too large to ask about, is closed. The coarse path then orders the fine search: its
heuristic at a point is the distance to the path's nearest point plus the rest of the path from
there, never less than the straight line, so A\* reaches first the squares along the way that
likely leads through. The strict search counts the path at its length; the fallback counts a
part through a "maybe" square at `steerRisk` times its length, so it keeps to water the coarse
pass found free and leaves the rest of the region alone.

- Steering only orders the search. A square's verdict is the box query's, every square stays
  reachable, and every route is still the route check's (invariants 1–3). A deeper draft never
  finds a route the shallower one rejects; the search's property test checks it on a steered
  region. At a tight budget the coarse path, which depends on the draft, may cost the shallower
  search its work where the deeper one finishes: that is a work-limit refusal (§3, invariant 3),
  checked steered and unsteered.
- The coarse pass may use `steerShare` of the search's work and runs only when the fine search
  needs it, after both ends are joined; it counts the same work units.
- A search with preference lines or a risk cost is not steered: the guide's weight would drown
  their small preferences. A search in a corridor is not steered: the corridor is its coarse
  path already.

Steered, the first pass of the 20 nm archipelago passage took 5.4 M work against 7.0 M, and the
Bayside fallback 19.7 M against 25.7 M (`docs/trials.md`). The finer pass after it searches again
without the guide (§4.1 step 3), which may have led the first the long way: with the work to
spare, a steered plan comes out as short as an unsteered one at about the same work. Steering's
gain is a first route early, which stands when the work runs short.

Still open: the 20 nm passage is still three to four times the budget, most of it the shores
the coarse path runs along, and preference lines get nothing from steering. The trials cap each
case's work (`workAtMost`) so a change cannot give this back unnoticed.

**The raster field** (§4.1 step 17). A profile of Parainen to Nauvo guest harbour (13 nm, draft
0.9 m, cross-track limit 30 m, Traficom WFS depths) put two thirds of the plan's time in leg
checks, not in the search of squares: band refinement alone asked 9 000 legs. With the field the
plan does 0.81 M work units where it did 5.23 M, for the same route. Measured on a Jetson Orin
(6 cores) in a process of its own on signalk-underkeel 0.8.0's index of the trip's region: 13.9 s
before, 3.0 s with the blocks painted for the plan, 2.2 s with them kept from the plan before.
The planner's share of that: the fairway stage's junction search looks a point up in a grid of
the legs instead of against every leg (1.4 s of the 13.9 s), and band refinement numbers its
nodes instead of naming them. The rest is underkeel's (its changelog): a corridor walk leaves
out a subtree that can add nothing to what it has found.

**The planner's bookkeeping per query** (0.4.0). A CPU profile of GK Port to Stenskär (9.3 nm,
planned in fallback: 72 940 box and 4 529 leg queries) put the time in what the planner does
round each query: a text key per box and leg, a Proxy round the session, arrays per neighbour
lookup, the pass rule applied to each raster cell at every scan. The memos are keyed by the
numbers themselves (`foundation/tuple-map.ts`), a raster block's cells are classified once per
pass rule (`search/field.ts`), a square's neighbours come from one walk, and a square has every
field from its making, so one object shape (`search/quadtree.ts`). No query and no answer
changed: the replies of the six plans below equal 0.3.0's but for their time stamps. Measured on
a Jetson Orin in a process of its own, best of three, 0.3.0 with signalk-underkeel 0.10.0 against
0.4.0 with 0.11.0:

| Route                                     | Shortest, s                | Fairway, s                 |
| ----------------------------------------- | -------------------------- | -------------------------- |
| Parainen–Nauvo                            | 2.90 → 1.87                | 1.78 → 1.10                |
| Parainen–GK Port                          | 4.20 → 2.59                | 3.27 → 1.91                |
| GK Port–Stenskär (refused, then fallback) | 1.14 + 11.99 → 0.57 + 7.10 | 1.12 + 11.60 → 0.60 + 6.78 |

In the running server GK Port–Stenskär's fallback plan takes 10.6–10.9 s where it took 17.3–18.2 s,
and Parainen–GK Port 4.8–5.6 s where it took 7.5–8.2 s.

Still open after 0.4.0:

- The running server's time for one build differs from one server process to the next and holds
  within a process: GK Port–Stenskär's fallback plan took 10.6–11.7 s in five processes and
  14.4–17.1 s in five others. A CPU profile of a slow process shows underkeel's rectangle helpers
  (`rectGap`, `expandRect`, `tileRectInto`, `shiftRect`) and its walk's `visit` as slow calls of
  their own. The two kinds of process show the same deoptimisations over a plan, the same
  compiler tier for those functions and the same heap spaces; the cause is not found.
- The harbour stage runs once in every stage run, five times in the GK Port–Stenskär plan, and
  the panel's fallback request repeats the searches of the strict request it follows. Sharing
  either changes a plan's work, and so where its work limit falls.
- The field trials `parainen-nauvo` and `miami-fisher-island-basin` are over their `workAtMost`
  (1 786 188 over 950 000; 725 365 over 670 000 when run after `parainen-nauvo` alone), with the
  same work in 0.3.0.

Through 0.6.0 a session's searches ran on the server's own thread, in turns, shared with every
other plugin: in the running server the plan took 34.8 s where the separate process took 13.9 s,
and with the field 3.4 to 3.8 s where the separate process takes 2.2 s. The first plan of the
trip's region, its index downloaded and built, took 88 s in the running server where it took
235 s; the first after a restart, the index read back, 29 s while the server was still starting.

**The search off the server's thread** (decision, 2026-12-05; `src/plan/offloaded.ts`). With a
signalk-underkeel that lists the feature `offload` (0.14.0 on), `POST /plan` hands the whole of
`plan()` to underkeel's request thread: the stages, the searches, the smoothing, the
alternatives, and every square, raster and leg they ask of a session, which is answered in that
thread with no message between the two. A worker of the planner's own would have asked each of a
plan's thousands of squares and legs across a thread boundary.

- **What stays on the server's thread:** parsing the request, the rate limit, the preparation of
  the region (`prepare`, the survey and the corridor, which download and build), and in
  underkeel the admission and queue of each session and of the final route check, whose work
  is done in the request thread as any route check's.
- **Same region.** The plan in the thread is over the planning box and the corridor the server's
  thread prepared for it: the thread prepares nothing, and handing the plan over prepares
  nothing again. A plan over a prepared index goes to that index's own `offload`, so the API
  the thread gives it is that index's: its coverage, and its sessions, which underkeel binds
  to the planning box (refused once it is released) or to an index in use that holds the
  region (refused once none does). The corridor therefore never meets an index it was not
  prepared with or that does not hold its region (`offloaded.test.ts`; in underkeel
  `planning-offload.test.ts`). A box underkeel released before the plan's session is prepared
  again on the server's thread, once, as without the thread.
- **Same plan.** The thread runs `plan()` itself. The reply is the one the server's thread gives,
  route, statuses, stats and work (`offloaded.test.ts`; with both plugins' compiled code and a
  real worker, the two replies of a 9.2 km plan were equal byte for byte). The route offered is
  still the one underkeel's route check proved (invariant 1). Two differences are underkeel's
  (its plan §6). A session in the thread reads the water level as it stood when its turn came,
  where on the server's thread a forecast fetched mid-session reaches the rest of it ("Frozen
  at admission"). A chart block compressed to over 256 kB that is not loaded reads as no
  coverage in a route check on the server's thread until it has loaded, and the request thread
  reads it where a query reaches it, when the read succeeds ("Blocks read on the spot"). From
  signalk-underkeel 0.15.0 a session's queries read it on the spot on either thread
  (underkeel's decision of 2026-12-09, "A session's queries read their depth blocks on the
  spot"), so the search's verdicts and work are the chart's whichever blocks were loaded before
  the plan. With 0.14.0 and earlier, a session on the server's thread reads such a block's
  stand-ins until it loads, so its verdicts and work there can depend on earlier plans (§2.1).
- **Fallback.** `offload` answering 501 (a provider without the feature, the thread turned off,
  the planner run from `src/`) runs the plan on the server's thread as before. The thread losing
  the plan or aborting it there answers 503 with `Retry-After`; an error thrown by the plan is
  thrown again here.
- **Measured** on an x86 container, not a Pi 4, on a synthetic archipelago index: the plan of
  360 084 work units took 379–382 ms on the server's thread and 409–453 ms in the request
  thread. A 2 ms timer on the server's thread was at worst 29–31 ms late during the first and
  1–5 ms during the second. With other work holding the server's thread 6 ms in every 10, the
  plan took 665–725 ms on it and 408–461 ms in the request thread.
- **Not measured:** the 34.8 s plan in a running server, and a Pi 4.

## 7. Testing

- Unit tests run the search against a synthetic oracle: polygon obstacles and unverified areas in
  a local metric plane, with exact segment and box predicates.
- Properties (fast-check): every returned leg clears every obstacle by the half-width; a request
  with a deeper draft (a larger obstacle set) never returns a route the shallower one rejected;
  no route crosses an unverified area while reported `ok`.
- A contract test in `signalk-underkeel` checks the API it registers against `PlanningApiV1`.
- **Field trials** (`docs/trials.md`): `npm run trial` plans the cases in
  `scripts/trials/trials.json` on real chart data, Turku to Nauvo on the Traficom WFS and
  Miami from sea on NOAA ENC cells, and checks each against its recorded expectation. They need
  network and a built signalk-underkeel, so they are not part of `npm test`; run them for every
  search or plan change.
- **Open Data Charts trial** (`npm run trial:odc`, `docs/trials.md`): a Signal K server with
  signalk-charts-provider-simple, signalk-underkeel and the planner plans down the Airisto strait
  on an Open Data Charts unit, past the box around the vessel, and checks that every leg is
  flagged `NOT_FOR_NAVIGATION` and none is `ok`. It needs network, Node 24 and built checkouts of
  both plugins, so it is not part of `npm test`.
- **Test runtime.** `npm test` stays hermetic and under 120 s, as in underkeel: tests run in
  `__tests__/helpers/node-realm-environment.js`, a test makes at most 5 000 `expect()` calls
  (`__tests__/helpers/assertion-budget.ts`), and CI fails the run past 120 s
  (`PLANNER_TEST_BUDGET_S`, `__tests__/helpers/budget-reporter.js`). A test's time limit only ends
  one that hangs: `testTimeout` in `package.json`, for all, so the emulated armv7 run (`test-armv7`
  in `plugin-test.yml`, by hand before a release) raises one number.

## 8. Milestones

| R   | Scope                                                                                    | Exit criteria                                                                            |
| --- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| R1  | Planning API v1 in underkeel; quadtree A*, string pulling, proof; `/plan`; minimal panel | every returned route's legs come from underkeel's route check; properties green          |
| R2  | Planning box beyond the chart box                                                        | 50 nm plan within the memory budget of a 2 GB machine (Raspberry Pi 4 2 GB)              |
| R3  | Time slots, waiting places, timed plan                                                   | Wadden Sea fixture: a plan that waits for the tide where every fixed departure fails     |
| R4  | Risk cost and budget, alternatives, air draft, S-57 rules, FTIA lines, own tracks        | each alternative states length and risk; bridge fixture blocks a tall mast at high water |
| R5  | Freeboard panel, interactive re-plan, `routePlan` service contract                       | live Freeboard trial                                                                     |

## 9. Open questions

- Whether waiting in deep water off the fairway needs a minimum distance from the fairway edge
  beyond the swing radius.
