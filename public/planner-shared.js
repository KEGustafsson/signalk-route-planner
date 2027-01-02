// What the route planner panel computes, kept out of the page so the tests
// can require() it. Plain script: the panel loads it with <script>.
(function (root) {
  "use strict";

  const API = "/plugins/signalk-route-planner/v1";

  /** The start and destination of a host route: its first and last points, or null. */
  function endsOf(points) {
    const coords = (points || [])
      .map(function (p) {
        return p && p.position ? [p.position[0], p.position[1]] : null;
      })
      .filter(function (c) {
        return c && isFinite(c[0]) && isFinite(c[1]);
      });
    return coords.length < 2 ? null : { from: coords[0], to: coords[coords.length - 1] };
  }

  /**
   * The planned line as host route points. The first and last keep the names
   * and waypoint links of the route's own ends; the points between are new.
   */
  function planPoints(coordinates, original) {
    const first = (original || [])[0] || {};
    const last = (original || [])[(original || []).length - 1] || {};
    return coordinates.map(function (c, i) {
      const end = i === 0 ? first : i === coordinates.length - 1 ? last : null;
      const p = { position: [c[0], c[1]] };
      if (end && end.name) {
        p.name = end.name;
      }
      if (end && end.href) {
        p.href = end.href;
      }
      return p;
    });
  }

  /** A leg's status for the leg table, with its part when it is not the open route. */
  function legLabel(leg) {
    const l = leg || {};
    if (l.berth) {
      return l.status + " (berth)";
    }
    if (l.part === "harbour") {
      return l.status + " (harbour)";
    }
    if (l.part !== "narrows") {
      return l.status;
    }
    // Held to a fairway's line through the gap its swept areas leave under a bridge.
    return Array.isArray(l.flags) && l.flags.includes("FAIRWAY_GAP")
      ? l.status + " (under a bridge, on the fairway line)"
      : l.status + " (narrow, xte " + (l.xteLimit || 0) + " m)";
  }

  /** The sentence for legs through narrows, or "" when there are none. */
  function narrowsText(legs) {
    const narrows = legs.filter((l) => l && l.part === "narrows");
    const n = narrows.length;
    if (n === 0) {
      return "";
    }
    // The route check flags each leg it held to a fairway gap's strip, not each part.
    const p = narrows.filter((l) => Array.isArray(l.flags) && l.flags.includes("FAIRWAY_GAP")).length;
    const which = p === n ? (n === 1 ? "it passes" : "all pass") : p + " of them " + (p === 1 ? "passes" : "pass");
    return (
      ". " +
      n +
      (n === 1 ? " leg passes" : " legs pass") +
      " water narrower than your corridor, checked at the harbour corridor" +
      (p > 0 ? "; " + which + " under a bridge on the fairway's line: keep to the line" : "")
    );
  }

  /** Metres as nautical miles with one decimal. */
  function nm(metres) {
    return (metres / 1852).toFixed(1) + " nm";
  }

  /** Minutes as "3 h 15 min" or "40 min". */
  function duration(m) {
    return m >= 60 ? Math.floor(m / 60) + " h " + (m % 60) + " min" : m + " min";
  }

  /**
   * "Leave at 14:15 UTC, waiting 3 h 15 min for the tide. " for a tide-gated plan, with each
   * wait on the way after it; why waiting found no departure when it did not (a fallback reply
   * still offers its marked route); else "".
   */
  function gateText(gate) {
    if (gate && gate.reason) {
      return "Waiting for the tide found no passing route: " + gate.reason + ". ";
    }
    if (!gate || !gate.departure) {
      return "";
    }
    const leave = "Leave at " + gate.departure.slice(11, 16) + " UTC, waiting ";
    const on = (gate.waits || []).map(
      (w) =>
        "wait " +
        duration(w.minutes) +
        " from " +
        w.arrive.slice(11, 16) +
        " UTC at " +
        w.at[1].toFixed(4) +
        ", " +
        w.at[0].toFixed(4)
    );
    const then = on.length > 0 ? "; then " + on.join("; then ") : "";
    return leave + duration(gate.waitMinutes || 0) + " for the tide" + then + ". ";
  }

  /**
   * A host may hand back a written point through its map projection, a few 1e-14 degrees off:
   * positions closer than this (about a millimetre) are the same point.
   */
  const SAME_DEGREES = 1e-8;

  function samePosition(x, y) {
    return Math.abs(x[0] - y[0]) < SAME_DEGREES && Math.abs(x[1] - y[1]) < SAME_DEGREES;
  }

  /** Whether two lists of host route points have the same positions, in order. */
  function samePoints(a, b) {
    const pa = a || [];
    const pb = b || [];
    return (
      pa.length === pb.length &&
      pa.every(function (p, i) {
        const q = pb[i];
        const x = p && p.position;
        const y = q && q.position;
        return !!x && !!y && samePosition(x, y);
      })
    );
  }

  /** Metres between two [lon, lat] positions on the sphere. */
  function metresBetween(a, b) {
    const r = Math.PI / 180;
    const s =
      Math.pow(Math.sin(((b[1] - a[1]) * r) / 2), 2) +
      Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.pow(Math.sin(((b[0] - a[0]) * r) / 2), 2);
    return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  /**
   * The timing a `/plan` reply's route was planned for: its departure (the gate's when it
   * waits), epoch ms, its speed, m/s, and its waits on the way, each `ms` long: from its exact
   * `arrive` to `leave`, its rounded `minutes` (for display) only when those are missing; null
   * when it gives none.
   */
  function timingOf(body) {
    const b = body || {};
    const t = b.timing || {};
    const departure = Date.parse((b.gate && b.gate.departure) || t.departure);
    if (!isFinite(departure) || !(t.speed > 0)) {
      return null;
    }
    const waits = ((b.gate && b.gate.waits) || [])
      .map(function (w) {
        const exact = w ? Date.parse(w.leave) - Date.parse(w.arrive) : NaN;
        const ms = isFinite(exact) ? exact : w && isFinite(w.minutes) ? w.minutes * 60000 : NaN;
        return { at: w && w.at, ms: ms };
      })
      .filter(function (w) {
        return Array.isArray(w.at) && isFinite(w.ms) && w.ms >= 0;
      });
    return { departure: departure, speed: t.speed, waits: waits };
  }

  /**
   * When the boat reaches route point `k` of `points` (host route points), epoch ms, sailing the
   * route as `timing` planned it: leaving at its departure, or `now` when that has passed, at its
   * speed, waiting where it waits at a point up to `k`. A leg beside a dragged waypoint is
   * checked for that time, the water the boat meets there (plan §4.5).
   */
  function reachedAt(timing, points, k, now) {
    const pts = (points || []).slice(0, k + 1).map(function (p) {
      return p.position;
    });
    let ms = Math.max(now, timing.departure);
    for (let j = 1; j < pts.length; j++) {
      ms += (metresBetween(pts[j - 1], pts[j]) / timing.speed) * 1000;
    }
    timing.waits.forEach(function (w) {
      if (
        pts.some(function (p) {
          return samePosition(p, w.at);
        })
      ) {
        ms += w.ms;
      }
    });
    return ms;
  }

  /** A panel plans again this many times at most while the trip's chart index is built. */
  const MAX_PREPARING = 60;

  /** Seconds to wait before planning again while the chart index is built, else null. */
  function preparingWait(status, body, retryAfter) {
    if (status !== 503 || !body || body.preparing !== true) {
      return null;
    }
    const s = Number(retryAfter);
    return isFinite(s) && s > 0 ? Math.min(s, 300) : 30;
  }

  /** One line for the panel from a `/plan` reply (status code and body). */
  function summary(status, body) {
    const b = body || {};
    if (status === 503 && b.preparing === true) {
      return {
        kind: "muted",
        text:
          "Building the chart index for this trip's region in signalk-underkeel; this can take minutes. Planning again shortly…"
      };
    }
    if (status === 200) {
      const legs = (b.check && b.check.legs) || [];
      return {
        kind: b.status,
        text:
          gateText(b.gate) +
          "Planned " +
          nm(b.length || 0) +
          " in " +
          legs.length +
          (legs.length === 1 ? " leg" : " legs") +
          ": " +
          b.status +
          (b.status === "ok" ? "" : " (see the legs below)") +
          narrowsText(legs) +
          (b.berths && b.berths.length
            ? ". Underway " +
              b.underway +
              "; " +
              (b.berths.length === 1 ? "a berth leg lies" : "berth legs lie") +
              " alongside the quay, inside the corridor: steer " +
              (b.berths.length === 1 ? "it" : "them") +
              " by eye"
            : "") +
          (b.fallback ? ". No route passes the check: this is the lowest risk-weighted route, " + b.fallback : "") +
          (b.timing && b.timing.holds === "now"
            ? ". Passable at your speed leaving now: the tide closes it later, so plan again if you leave later"
            : "") +
          (b.region && b.region.widened === false
            ? ". Planned in the chart index already built: building a larger one failed (" +
              b.region.reason +
              "), so a shorter way through water past it was not looked for"
            : "")
      };
    }
    if (status === 422) {
      const gate = b.gate && b.gate.reason ? "; " + b.gate.reason : "";
      return { kind: "fail", text: "No route: " + (b.reason || "no route found") + gate };
    }
    const errors = Array.isArray(b.errors) ? b.errors.join("; ") : "the planner did not answer";
    return { kind: "unverified", text: "Not planned: " + errors };
  }

  /**
   * The one point of a route that moved, its index, when `after` is `before` with a single
   * point dragged: the same length, every other position the same. Else -1.
   */
  function movedPoint(before, after) {
    const a = before || [];
    const b = after || [];
    if (a.length !== b.length || a.length < 2) {
      return -1;
    }
    let moved = -1;
    for (let i = 0; i < a.length; i++) {
      const x = a[i] && a[i].position;
      const y = b[i] && b[i].position;
      if (!x || !y) {
        return -1;
      }
      if (!samePosition(x, y)) {
        if (moved !== -1) {
          return -1;
        }
        moved = i;
      }
    }
    return moved;
  }

  /**
   * The route with point `i` kept where it was dragged and the legs on either side of it
   * replaced by `left` (from point i - 1 to it) and `right` (from it to point i + 1), each a
   * planned line of coordinates; an end point has only the leg on its one side. Every point
   * the plan did not move keeps its name and link.
   */
  function spliceLegs(points, i, left, right) {
    const between = function (line) {
      return (line || []).slice(1, -1).map(function (c) {
        return { position: [c[0], c[1]] };
      });
    };
    const before = i > 0 ? points.slice(0, i).concat(between(left)) : [];
    const after = i < points.length - 1 ? between(right).concat(points.slice(i + 1)) : [];
    return before.concat([points[i]], after);
  }

  /** What each flag the route check gives a leg says, for the leg table. */
  const FLAG_NOTES = {
    LAND: "land",
    LAND_CROSSED: "crosses land",
    AIR_DRAFT: "a bridge or overhead cable too low for the mast",
    CLEARANCE_UNKNOWN: "a bridge or cable whose clearance is not known",
    DEPTH_UNKNOWN: "an obstruction across the channel, its depth not charted",
    CLEARANCE_RISE_ASSUMED: "a bridge passed on an assumed rise of the water",
    ENTRY_PROHIBITED: "an area entry is prohibited in",
    TSS_WRONG_WAY: "a traffic lane against its direction",
    TRAFFIC_LANE: "a traffic lane",
    ENTRY_RESTRICTED: "an area entry is restricted in",
    AREA_TO_BE_AVOIDED: "an area to be avoided",
    NO_COVERAGE: "no chart coverage",
    UNASSESSED: "unassessed survey",
    NOT_FOR_NAVIGATION: "depth data not for navigation",
    DREDGED: "dredged",
    FAIRWAY_GAP: "under a bridge, on the fairway line",
    SWEPT: "swept",
    WATER_LEVEL_FALLBACK: "no current water level"
  };

  /** A leg's flags in words, joined; "" without any. */
  function legNote(leg) {
    const flags = (leg && leg.flags) || [];
    return flags
      .map(function (f) {
        return FLAG_NOTES[f] || f;
      })
      .join("; ");
  }

  /** Chart object classes a leg's worst point may name. */
  const HAZARD_NAMES = {
    OBSTRN: "obstruction",
    WRECKS: "wreck",
    UWTROC: "rock",
    SOUNDG: "sounding"
  };

  /**
   * What the route check scored at a leg's worst point: the hazard or the charted depth there,
   * ± 2 σ of its survey, and how far outside the leg's corridor it lies when it does. The leg's
   * own `charted` is not it: 6 m of water fails for 2 m charted close beside it. "" on land,
   * which the leg's flag tells.
   */
  function worstDepth(leg) {
    const e = leg.explanation || {};
    const h = leg.worst && leg.worst.hazard;
    const beside = e.chartPosition;
    const metres = function (depth) {
      const off = e.sigmaCharted > 0 ? " ±" + (2 * e.sigmaCharted).toFixed(1) + " m" : "";
      return depth.toFixed(1) + " m" + off;
    };
    let what = beside ? "land" : "";
    if (h) {
      // signalk-underkeel 0.18.0 and earlier give 0 where the chart states no depth, too.
      const zero = h.valsou === null ? "depth not charted" : "depth 0 m or not charted";
      what = (HAZARD_NAMES[h.class] || h.class) + ", " + (h.valsou > 0 ? metres(h.valsou) : zero);
    } else if (Number.isFinite(e.charted)) {
      what = "charted depth " + metres(e.charted);
    }
    return beside ? what + ", " + beside.distance + " m outside the corridor" : what;
  }

  /** Whether a leg passes at the boat's own width and not at the corridor asked for. */
  function narrow(leg) {
    return leg.part === "narrows" && leg.status !== "fail";
  }

  /** Whether a leg's worst depth says why: it decides the status. */
  function shallow(leg) {
    return leg.status === "fail" || leg.status === "marginal";
  }

  /** What keeps a narrow leg out of the corridor asked for: what its check there adds to its own. */
  function besideIt(leg) {
    const b = narrow(leg) && leg.beside;
    return b ? Object.assign({}, b, { flags: b.flags.filter((f) => !leg.flags.includes(f)) }) : null;
  }

  /**
   * Why a leg has its status, for the leg table: what fails it or leaves it marginal, its flags,
   * and what lies beside it when it is narrow.
   */
  function legWhy(leg) {
    const by = besideIt(leg);
    const next = by && legWhy(by);
    return [shallow(leg) ? worstDepth(leg) : "", legNote(leg), next && "beside it: " + next]
      .filter(Boolean)
      .join("; ");
  }

  /** Where the chart marks a leg: its worst point, or a narrow leg's beside it; none when it passes. */
  function worstPoint(leg) {
    const at = [leg, besideIt(leg)].find((l) => l && shallow(l) && l.worst);
    return at && Array.isArray(at.worst.position) ? at.worst.position : null;
  }

  /** Flags that only say what water a leg crosses, as the search's `DESCRIBES`: nothing to check. */
  const DESCRIBES = [
    "SWEPT",
    "DREDGED",
    "LIVECHART_ADJUSTED",
    "FAIRWAY_GAP",
    "TRAFFIC_LANE",
    "CLEARANCE_RISE_ASSUMED",
    "ENTRY_RESTRICTED",
    "AREA_TO_BE_AVOIDED"
  ];

  /** Why a leg is in the short list, when that is so of it. */
  const NARROW = "fits only at the boat's own width";

  /** `leg` with the flags that say why alone, its own and those beside it, for the short list. */
  function causes(leg) {
    const why = (l) => Object.assign({}, l, { flags: l.flags.filter((f) => !DESCRIBES.includes(f)) });
    return Object.assign(why(leg), leg.beside && { beside: why(leg.beside) });
  }

  /** Two legs as one row tells them: the riskier's own reason, and the riskier of what lies beside. */
  function asOne(a, b) {
    const riskier = (x, y) => (y && (!x || y.risk > x.risk) ? y : x);
    return Object.assign({}, riskier(a, b), { beside: riskier(a.beside, b.beside) });
  }

  /**
   * The rows of the short list above the leg table: the legs that are not ok or are narrow,
   * neighbours with one status and one reason in one row (`asOne`). The reason is the table's,
   * without what only describes.
   */
  function legsToCheck(legs) {
    const rows = [];
    legs.forEach(function (l, i) {
      if (l.status === "ok" && !narrow(l)) {
        return;
      }
      const leg = causes(l);
      const one = l.status + (narrow(l) ? NARROW + legNote(leg) : legWhy(leg));
      const last = rows[rows.length - 1];
      if (last && last.to === i && last.one === one) {
        last.to = i + 1;
        last.leg = asOne(last.leg, leg);
      } else {
        rows.push({ from: i, to: i + 1, one: one, leg: leg });
      }
    });
    return rows.map(function (r) {
      return {
        label: r.to - r.from === 1 ? "Leg " + r.to : "Legs " + (r.from + 1) + "–" + r.to,
        status: r.leg.status,
        why: [narrow(r.leg) ? NARROW : "", legWhy(r.leg)].filter(Boolean).join("; "),
        legs: legs.slice(r.from, r.to)
      };
    });
  }

  /** The bounds [west, south, east, north] of legs and their worst points, `margin` metres wider. */
  function legBounds(legs, margin) {
    const points = legs
      .flatMap((l) => [l.from, l.to, worstPoint(l)])
      .filter(Array.isArray);
    const lons = points.map(function (p) {
      return p[0];
    });
    const lats = points.map(function (p) {
      return p[1];
    });
    const dLat = margin / 111320;
    const dLon = dLat / Math.cos((lats[0] * Math.PI) / 180);
    return [
      Math.min.apply(null, lons) - dLon,
      Math.min.apply(null, lats) - dLat,
      Math.max.apply(null, lons) + dLon,
      Math.max.apply(null, lats) + dLat
    ];
  }

  /** What the chart draws for the picked legs: each one's line, and its `worstPoint`. */
  function legFeatures(legs) {
    const feature = function (kind, type, coordinates) {
      return {
        type: "Feature",
        properties: { kind: kind },
        geometry: { type: type, coordinates: coordinates }
      };
    };
    const features = legs.map((l) => feature("leg", "LineString", [l.from, l.to]));
    legs.forEach(function (l) {
      const at = worstPoint(l);
      if (at) {
        features.push(feature("worst", "Point", at));
      }
    });
    return { type: "FeatureCollection", features: features };
  }

  /** Whether `position` is a known one: a longitude and a latitude, both finite. */
  function hasPosition(position) {
    return (
      Boolean(position) && Number.isFinite(position.longitude) && Number.isFinite(position.latitude)
    );
  }

  /** The worst of check statuses, `ok` when there are none. */
  function worstStatus(statuses) {
    const rank = { ok: 0, marginal: 1, unverified: 2, fail: 3 };
    // A status the panel does not know is taken as unverified.
    const of = function (s) {
      return Object.prototype.hasOwnProperty.call(rank, s) ? rank[s] : rank.unverified;
    };
    return statuses.reduce(function (worst, s) {
      return of(s) > of(worst) ? s : worst;
    }, "ok");
  }

  /**
   * The credits the routes' replies name (`attributions`), each source once, in the order they
   * first appear: what the route on the chart leaned on, however many plans made it.
   */
  function credits() {
    const seen = {};
    const out = [];
    Array.prototype.slice.call(arguments).forEach(function (list) {
      (Array.isArray(list) ? list : []).forEach(function (a) {
        if (a && typeof a.text === "string" && !Object.prototype.hasOwnProperty.call(seen, a.source)) {
          seen[a.source] = true;
          out.push(a);
        }
      });
    });
    return out;
  }

  /**
   * The order of the panel's writes to the route: each takes a ticket when it writes and reports
   * its completion; a completed write's leg table, choices and credits are shown only when no
   * write issued after it has completed first. A write that fails, or a plan that writes nothing,
   * leaves the last completed route's own shown.
   */
  function writes() {
    let issued = 0;
    let completed = 0;
    return {
      take: function () {
        return ++issued;
      },
      done: function (ticket) {
        if (ticket <= completed) {
          return false;
        }
        completed = ticket;
        return true;
      }
    };
  }

  /** The trip's ends with the start at the boat's position, when it is known. */
  function fromBoat(ends, position) {
    if (!ends) {
      return null;
    }
    const p = position && [position.longitude, position.latitude];
    return p && isFinite(p[0]) && isFinite(p[1]) ? { from: p, to: ends.to } : ends;
  }


  /** Metres a second in a knot. */
  const KNOT = 1852 / 3600;

  /** The most a request's accepted probability may be (`src/api/plan-request.ts`). */
  const MAX_PROBABILITY = 0.5;

  /**
   * The panel's three levels of the risk accepted on a leg, P(UKC < 0), around the route check's
   * own setting `p`: a tenth of it, it, and five times it. A leg at or above the level is
   * marginal, and fails from five times the level (at most 50 %), as the route check rates it.
   */
  function riskLevels(p) {
    return {
      low: p / 10,
      normal: p,
      high: Math.min(5 * p, MAX_PROBABILITY)
    };
  }

  /** A probability as a short percentage, kept on one line: "1 %", "0.1 %", "5 %". */
  function percent(p) {
    return String(Number((p * 100).toPrecision(2))) + "\u00a0%";
  }

  /**
   * A number as typed, with a decimal comma or point ("7,5" or "7.5"); NaN for anything else, so
   * a value that is not a number is refused, never read as another.
   */
  function decimal(v) {
    const t = String(v).trim().replace(",", ".");
    return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(t) ? Number(t) : NaN;
  }

  /**
   * The plan's route parameters from the panel's choice over the route check's `defaults`
   * (`GET /status`): `xte` in metres and `knots` as typed, each null for the default, and the
   * `risk` level. `fields` are the request fields of every value typed and of a risk level other
   * than normal; `changed` whether any of them differs from the defaults; `errors` the values out
   * of the planner's range, and a low or high risk level without the route check's probability
   * to set it from, when the plan cannot be asked for. `air` is the air height typed, in metres:
   * `airHeight` is it, else the defaults', and `overhead` says what holds the plan to bridges and
   * overhead cables (`overheadCheck`). One typed out of range is no air height: `airHeight` is
   * undefined and `overhead` "refused", so nothing states a clearance for it.
   */
  function routeParams(defaults, choice) {
    const d = defaults || {};
    const c = choice || {};
    const errors = [];
    const fields = {};
    const blank = function (v) {
      return v === null || v === undefined || String(v).trim() === "";
    };
    // A blank field is the route check's own setting, sent as nothing; a typed value is sent as
    // typed, so it holds if the route check's setting changes while the panel is open.
    const xte = blank(c.xte) ? d.xteLimit : decimal(c.xte);
    if (!blank(c.xte) && !(isFinite(xte) && xte >= 0 && xte <= 1000)) {
      errors.push("the cross-track limit must be 0 to 1000 m");
    } else if (!blank(c.xte)) {
      fields.xteLimit = xte;
    }
    const speed = blank(c.knots) ? d.speed : decimal(c.knots) * KNOT;
    if (!blank(c.knots) && !(isFinite(speed) && speed >= 0.1 && speed <= 30)) {
      errors.push("the speed must be 0.2 to 58 kn");
    } else if (!blank(c.knots)) {
      fields.speed = speed;
    }
    const draft = blank(c.draft) ? d.draft : decimal(c.draft);
    if (!blank(c.draft) && !(isFinite(draft) && draft >= 0.01 && draft <= 30)) {
      errors.push("the draft must be 0.01 to 30 m");
    } else if (!blank(c.draft)) {
      fields.draft = draft;
    }
    const airTyped = blank(c.air) ? undefined : decimal(c.air);
    const airRefused =
      !blank(c.air) && !(isFinite(airTyped) && airTyped >= 0.1 && airTyped <= 100);
    const airHeight = airRefused ? undefined : blank(c.air) ? d.airHeight : airTyped;
    if (airRefused) {
      errors.push(AIR_RANGE);
    } else if (!blank(c.air)) {
      fields.airHeight = airHeight;
    }
    const level = c.risk === "low" || c.risk === "high" ? c.risk : "normal";
    const probability = isFinite(d.probability) ? riskLevels(d.probability)[level] : undefined;
    // Without it the server would plan at its own probability, the chosen level left unsaid.
    if (level !== "normal" && probability === undefined) {
      errors.push("the route check's settings have not loaded, so the chosen risk level cannot be applied");
    } else if (level !== "normal") {
      fields.probability = probability;
    }
    return {
      draft: draft,
      airHeight: airHeight,
      airMargin: d.airMargin,
      overhead: airRefused ? "refused" : overheadCheck(airHeight, d.airMargin),
      xte: xte,
      speed: speed,
      level: level,
      probability: probability,
      fields: fields,
      changed:
        fields.probability !== undefined ||
        (fields.xteLimit !== undefined && fields.xteLimit !== d.xteLimit) ||
        (fields.speed !== undefined && fields.speed !== d.speed) ||
        (fields.draft !== undefined && fields.draft !== d.draft) ||
        (fields.airHeight !== undefined && fields.airHeight !== d.airHeight),
      errors: errors
    };
  }

  const AIR_RANGE = "the air height must be 0.1 to 100 m";

  /**
   * What holds a plan to bridges and overhead cables, from the air height it is asked with and
   * the room signalk-underkeel says it keeps above one (`defaults.airMargin`):
   * "checked" with an air height; "unchecked" with none from a signalk-underkeel that states its
   * margin, which then checks no bridge or cable; "unknown" with none and no margin stated: the
   * route check's settings did not load, or the signalk-underkeel is an earlier version, or one
   * the planner gets no bridges from. It checks them if it has an air height, and does not say.
   */
  function overheadCheck(airHeight, airMargin) {
    if (isFinite(airHeight)) {
      return "checked";
    }
    return isFinite(airMargin) ? "unchecked" : "unknown";
  }

  /**
   * The line under the air height field: the clearance a bridge or an overhead cable must give,
   * or that none is checked and where to set the air height.
   */
  function overheadNote(params) {
    const p = params || {};
    if (p.overhead === "checked") {
      return isFinite(p.airMargin)
        ? "A bridge or an overhead cable is passed only where it clears " +
            metresText(p.airHeight + p.airMargin) +
            " at the highest water expected there: the air height and signalk-underkeel's air margin of " +
            metresText(p.airMargin) +
            ". Not every bridge and cable is charted."
        : "A bridge or an overhead cable is passed only where it clears the air height and signalk-underkeel's air margin at the highest water expected there. Not every bridge and cable is charted.";
    }
    if (p.overhead === "unchecked") {
      return "No air height is set: bridges and overhead cables are not checked. Type it here for this plan, or set it in Under-Keel Awareness's setup or as Signal K's design.airHeight.";
    }
    if (p.overhead === "refused") {
      return "Not an air height a plan takes: " + AIR_RANGE + ".";
    }
    return "The air height a plan is held to is not known here: the route check's settings did not load, or this signalk-underkeel does not state it. Type it here to hold the plan to bridges and overhead cables.";
  }

  /**
   * The route check's settings as `GET /status` gives them now (`fetchFn` is the page's
   * `fetch`), or undefined when it gives none: the planner is off, the answer is not JSON, or
   * there is no answer. Never the settings read before: a plan asked after a read that failed
   * takes signalk-underkeel's values of that moment, which the ones shown earlier may not be.
   */
  async function readDefaults(fetchFn) {
    try {
      const res = await fetchFn(API + "/status", { credentials: "same-origin" });
      const body = await res.json();
      return body && typeof body.defaults === "object" && body.defaults !== null ? body.defaults : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Reads of the route check's settings, of which the last one asked counts. `read()` answers
   * with the settings of the latest read to have ended: one that ends after a later one did
   * changes nothing, so a slow answer never puts back what a later read replaced or cleared.
   */
  function settingsReader(fetchFn) {
    const order = writes();
    let current;
    return {
      read: async function () {
        const ticket = order.take();
        const read = await readDefaults(fetchFn);
        if (order.done(ticket)) {
          current = read;
        }
        return current;
      }
    };
  }

  /**
   * The line under a result: the route parameters the route on the chart was planned with
   * (`routeParams`, as the plan was asked), which the fields above may since have left. `legs`
   * for the legs beside a moved waypoint, planned again on their own. A value not typed was not
   * sent: the plan took signalk-underkeel's own at that moment, and the line shows it as the
   * panel read it just before, which it says.
   */
  function plannedWith(params, legs) {
    const p = params || {};
    const f = p.fields || {};
    const own =
      f.draft === undefined ||
      f.airHeight === undefined ||
      f.xteLimit === undefined ||
      f.speed === undefined ||
      f.probability === undefined;
    return (
      (legs ? "The legs beside the moved waypoint were planned with: " : "Planned with: ") +
      paramsText(p) +
      "." +
      (own ? " A value not typed is signalk-underkeel's own at the time of the plan, shown as read just before it." : "")
    );
  }

  /** Metres to two decimals at most, without trailing zeros: "4.5 m". */
  function metresText(m) {
    return Number(m.toFixed(2)) + " m";
  }

  /**
   * The closed parameter row: "Draft 0.9 m · Air height 4 m · XTE 30 m · 4.9 kn · normal risk,
   * under 1 %", with "changed" when the plan's differ from the route check's. Without an air
   * height it says bridges are not checked, from a signalk-underkeel that would state one, and
   * else that the air height is not known.
   */
  function paramsText(params) {
    const p = params || {};
    const parts = [];
    if (isFinite(p.draft)) {
      parts.push("Draft " + Number(p.draft.toFixed(2)) + " m");
    }
    if (isFinite(p.airHeight)) {
      parts.push("Air height " + metresText(p.airHeight));
    } else if (p.overhead === "unchecked") {
      parts.push("no air height, bridges not checked");
    } else if (p.overhead === "unknown") {
      parts.push("air height not known");
    }
    if (isFinite(p.xte)) {
      parts.push("XTE " + Number(p.xte.toFixed(1)) + " m");
    }
    if (isFinite(p.speed)) {
      parts.push((p.speed / KNOT).toFixed(1) + " kn");
    }
    parts.push(
      (p.level || "normal") + " risk" + (isFinite(p.probability) ? ", under " + percent(p.probability) : "")
    );
    return parts.join(" · ") + (p.changed ? " (changed)" : "");
  }

  /**
   * Whether a refused plan is offered again as the lowest risk-weighted route, its risky legs
   * marked: a refusal of a request that did not ask for it already.
   */
  function offersFallback(status, request) {
    return status === 422 && !(request && request.fallback === true);
  }

  /** Metres as text: whole metres. */
  function metres(m) {
    return Math.round(m) + " m";
  }

  /**
   * The button offering the shorter route a passing plan found beside its own (`plan/shorter.ts`):
   * how much shorter, and how much of it the route check does not pass.
   */
  function shorterOffer(s) {
    return (
      "Show a route " +
      nm(s.saves) +
      " shorter (" +
      nm(s.length) +
      "): " +
      metres(s.failing) +
      " of it fails the route check"
    );
  }

  /** What the panel says once the shorter route is written into the route. */
  function shorterWritten(s) {
    return (
      "Shorter route written: " +
      nm(s.length) +
      ", " +
      nm(s.saves) +
      " shorter. " +
      metres(s.failing) +
      " of it fails the route check (see the legs below): the chart cannot show the depth there is enough. Check those legs before you take it, or plan again for the route that passes."
    );
  }

  const api = {
    API: API,
    shorterOffer: shorterOffer,
    shorterWritten: shorterWritten,
    movedPoint: movedPoint,
    timingOf: timingOf,
    reachedAt: reachedAt,
    spliceLegs: spliceLegs,
    legNote: legNote,
    legWhy: legWhy,
    DESCRIBES: DESCRIBES,
    legsToCheck: legsToCheck,
    legBounds: legBounds,
    legFeatures: legFeatures,
    fromBoat: fromBoat,
    hasPosition: hasPosition,
    worstStatus: worstStatus,
    credits: credits,
    writes: writes,
    endsOf: endsOf,
    planPoints: planPoints,
    nm: nm,
    summary: summary,
    preparingWait: preparingWait,
    samePoints: samePoints,
    MAX_PREPARING: MAX_PREPARING,
    legLabel: legLabel,
    KNOT: KNOT,
    riskLevels: riskLevels,
    percent: percent,
    routeParams: routeParams,
    overheadNote: overheadNote,
    plannedWith: plannedWith,
    readDefaults: readDefaults,
    settingsReader: settingsReader,
    decimal: decimal,
    paramsText: paramsText,
    offersFallback: offersFallback
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.PLANNER = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
