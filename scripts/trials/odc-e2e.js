#!/usr/bin/env node
"use strict";

// Open Data Charts end to end (docs/trials.md): a Signal K server with signalk-charts-provider-simple,
// signalk-underkeel and this planner, and nothing stubbed. Charts Provider downloads one Open Data
// Charts unit in the Turku archipelago through its Open Data Charts API, signalk-underkeel reads its
// tiles through Charts Provider's `chartTiles`, with no ENC and the Traficom WFS off, and the
// planner plans a route past the box around the vessel, so it is planned in a planning box.
//
//   node scripts/trials/odc-e2e.js
//
// Needs Node 24 (Charts Provider reads MBTiles with node:sqlite), network (the Open Data Charts
// index and an 80 MB unit, kept under data/trials/odc-e2e/ between runs), this package built, and
// built checkouts of signalk-underkeel and signalk-charts-provider-simple next to this one or at
// UNDERKEEL_DIR and CHARTS_PROVIDER_DIR. The Signal K server is installed under the trial's
// directory on the first run, or taken from SIGNALK_SERVER_DIR (a folder holding
// node_modules/signalk-server). Writes the plan's reply to data/trials/odc-e2e/plan.json and its
// legs to plan.geojson. Exits 1 when a check fails.

const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn, execFileSync } = require("child_process");
const { geojson, summarise } = require("./trial");

const ROOT = path.resolve(__dirname, "..", "..");
const SIBLING = (name) => path.join(ROOT, "..", name);
const DIRS = {
  "signalk-charts-provider-simple": {
    dir: path.resolve(process.env.CHARTS_PROVIDER_DIR ?? SIBLING("signalk-charts-provider-simple")),
    built: "dist/index.js"
  },
  "signalk-underkeel": {
    dir: path.resolve(process.env.UNDERKEEL_DIR ?? SIBLING("signalk-underkeel")),
    built: "lib/index.js"
  },
  "signalk-route-planner": { dir: ROOT, built: "lib/index.js" }
};
const TRIALS = path.resolve(process.env.TRIALS_DIR ?? path.join(ROOT, "data", "trials"));
const DATA = path.join(TRIALS, "odc-e2e");
const CONFIG = path.join(DATA, "config");
const SERVER_VERSION = "2.37.0";

/** The unit holding Turku, Ruissalo and Airisto, built from Traficom's depths and OpenStreetMap. */
const UNIT = "z9-287-147";
const SET_NAME = "odc-e2e Turku archipelago";
/**
 * Down the Airisto strait, off Ruissalo to its south end, 15 km: past the 10 km box around the
 * vessel at the start, so the plan needs a planning box. The charts hold the Aura river at Turku
 * as land, so a plan from the guest harbour finds no way out.
 */
const ROUTE = { from: [22.09, 60.385], to: [22.09, 60.255] };
const VESSEL = { lon: ROUTE.from[0], lat: ROUTE.from[1], draft: 1.8 };
const ODC_CELL = "OD1ODC01";
const LENGTH_NM = [7.5, 10];
const WORK_BUDGET = 30_000_000;
const MINUTES = 60_000;

const log = (msg) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${msg}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function checkout(name) {
  const { dir, built } = DIRS[name];
  if (!fs.existsSync(path.join(dir, built))) {
    throw new Error(
      `${path.join(dir, built)} is missing: build ${name} first (npm run build there)`
    );
  }
  return dir;
}

/** The Signal K server's start script: SIGNALK_SERVER_DIR's, else one installed under DATA. */
function serverBin() {
  const home = process.env.SIGNALK_SERVER_DIR ?? path.join(DATA, "server");
  const bin = path.join(home, "node_modules", "signalk-server", "bin", "signalk-server");
  if (!fs.existsSync(bin)) {
    if (process.env.SIGNALK_SERVER_DIR) {
      throw new Error(`${bin} is missing`);
    }
    log(`installing signalk-server ${SERVER_VERSION} into ${home}`);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "package.json"), JSON.stringify({ private: true }));
    execFileSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["install", "--no-audit", "--no-fund", `signalk-server@${SERVER_VERSION}`],
      { cwd: home, stdio: "inherit", shell: process.platform === "win32" }
    );
  }
  return bin;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function link(target, at) {
  fs.rmSync(at, { recursive: true, force: true });
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
}

/**
 * A plugin that gives the vessel's position, as a GNSS would, and the boat's design. The position
 * is read from position.json beside it at each update, so a kept server's vessel can be moved.
 */
function vesselPlugin() {
  const dir = path.join(DATA, "odc-e2e-vessel");
  writeJson(path.join(dir, "position.json"), { latitude: VESSEL.lat, longitude: VESSEL.lon });
  writeJson(path.join(dir, "package.json"), {
    name: "odc-e2e-vessel",
    version: "1.0.0",
    main: "index.js",
    keywords: ["signalk-node-server-plugin"]
  });
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `"use strict";
const fs = require("fs");
const path = require("path");
module.exports = (app) => {
  let timer;
  const position = () => JSON.parse(fs.readFileSync(path.join(__dirname, "position.json"), "utf8"));
  const values = () => [
    { path: "navigation.position", value: position() },
    { path: "navigation.speedOverGround", value: 0 },
    { path: "navigation.courseOverGroundTrue", value: 0 },
    { path: "navigation.headingTrue", value: 0 },
    { path: "navigation.gnss.horizontalDilution", value: 0.8 }
  ];
  return {
    id: "odc-e2e-vessel",
    name: "Open Data Charts trial vessel",
    schema: () => ({ type: "object", properties: {} }),
    start() {
      app.handleMessage("odc-e2e-vessel", {
        updates: [{ values: [
          { path: "design.draft", value: { maximum: ${VESSEL.draft} } },
          { path: "design.length", value: { overall: 11 } },
          { path: "design.beam", value: 3.6 }
        ] }]
      });
      const emit = () => app.handleMessage("odc-e2e-vessel", { updates: [{ values: values() }] });
      emit();
      timer = setInterval(emit, 1000);
    },
    stop() {
      clearInterval(timer);
    }
  };
};
`
  );
  return dir;
}

/**
 * The server's configuration directory. Charts Provider's data (the Open Data Charts index, the
 * unit cache and the set) and the chart folder are kept between runs; signalk-underkeel's and the
 * planner's are made afresh, so each run builds its indexes from the charts.
 */
function configure() {
  const modules = path.join(CONFIG, "node_modules");
  fs.mkdirSync(modules, { recursive: true });
  for (const name of Object.keys(DIRS)) {
    link(checkout(name), path.join(modules, name));
  }
  link(vesselPlugin(), path.join(modules, "odc-e2e-vessel"));
  writeJson(path.join(CONFIG, "package.json"), {
    name: "odc-e2e-config",
    version: "0.0.1",
    private: true,
    dependencies: Object.fromEntries([...Object.keys(DIRS), "odc-e2e-vessel"].map((n) => [n, "*"]))
  });
  writeJson(path.join(CONFIG, "settings.json"), {
    interfaces: {},
    ssl: false,
    pipedProviders: [],
    vessel: { name: "ODC trial", mmsi: "230000001" }
  });
  const plugins = path.join(CONFIG, "plugin-config-data");
  for (const own of ["signalk-underkeel", "signalk-route-planner"]) {
    fs.rmSync(path.join(plugins, own), { recursive: true, force: true });
  }
  writeJson(path.join(plugins, "signalk-charts-provider-simple.json"), {
    enabled: true,
    configuration: { chartPath: path.join(DATA, "charts") }
  });
  writeJson(path.join(plugins, "signalk-underkeel.json"), {
    enabled: true,
    configuration: {
      configVersion: 3,
      vessel: { draft: VESSEL.draft, margin: 0.1 },
      waterLevel: { source: "manual", height: 0, sigma: 0.2 },
      wfs: { enabled: false },
      openDataCharts: { enabled: true, catzoc: "C" },
      boxRadiusKm: 10
    }
  });
  // The budget a trip of this length takes on real archipelago data (docs/trials.md), set as a
  // user would in the planner's settings.
  writeJson(path.join(plugins, "signalk-route-planner.json"), {
    enabled: true,
    configuration: { maxWork: WORK_BUDGET, acceptNotForNavigation: true }
  });
  writeJson(path.join(plugins, "odc-e2e-vessel.json"), { enabled: true, configuration: {} });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function startServer(bin, port) {
  const out = fs.openSync(path.join(DATA, "server.log"), "w");
  const child = spawn(process.execPath, [bin, "-c", CONFIG], {
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", out, out]
  });
  child.on("exit", (code, signal) => {
    if (!child.stopping) {
      log(`signalk-server exited (${code ?? signal}); see ${path.join(DATA, "server.log")}`);
      process.exit(2);
    }
  });
  return child;
}

function client(port) {
  const base = `http://127.0.0.1:${port}`;
  return async (method, url, body, timeoutMs = 30_000) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  };
}

/** A failure `until` does not wait out: the thing waited for will not come. */
class Terminal extends Error {}

async function until(what, timeoutMs, probe) {
  const end = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await probe();
      if (last.done) {
        return last.value;
      }
    } catch (err) {
      if (err instanceof Terminal) {
        throw err;
      }
      last = { why: err.message };
    }
    if (Date.now() > end) {
      throw new Error(
        `${what}: not done in ${timeoutMs / MINUTES} min (${last?.why ?? "no answer"})`
      );
    }
    await sleep(2000);
  }
}

const CP = "/plugins/signalk-charts-provider-simple";

/** The trial's set, with the Turku unit, built by Charts Provider; downloaded once, then kept. */
async function openDataChart(http) {
  await until("Charts Provider's Open Data Charts index", 5 * MINUTES, async () => {
    const r = await http("GET", `${CP}/open-data/index`, undefined, 120_000);
    const units = r.body?.index?.units;
    return { done: r.status === 200 && units !== undefined, why: `HTTP ${r.status}` };
  });
  const ack = await http("POST", `${CP}/open-data/acknowledge`);
  if (ack.status !== 200) {
    throw new Error(`acknowledging the Open Data Charts notice: HTTP ${ack.status}`);
  }
  const sets = await http("GET", `${CP}/open-data/sets`);
  let set = (sets.body ?? []).find((s) => s.name === SET_NAME);
  if (!set) {
    set = (await http("POST", `${CP}/open-data/sets`, { name: SET_NAME })).body;
  }
  set = (await http("PUT", `${CP}/open-data/sets/${set.id}`, { unitIds: [UNIT], terrain: false }))
    .body;
  if (!set.chartExists || set.built?.[UNIT] === undefined || set.downloadBytes > 0) {
    log(`Charts Provider builds the set (${(set.downloadBytes / 1e6).toFixed(0)} MB to download)`);
    const started = await http("POST", `${CP}/open-data/sets/${set.id}/build`);
    if (started.status !== 202) {
      throw new Error(
        `starting the set's build: HTTP ${started.status} ${JSON.stringify(started.body)}`
      );
    }
  }
  return until("the Open Data Charts set's build", 30 * MINUTES, async () => {
    const s = (await http("GET", `${CP}/open-data/sets/${set.id}`)).body;
    if (s.progress?.error) {
      throw new Terminal(`the set's build failed: ${s.progress.error}`);
    }
    const done = !s.busy && s.chartExists && s.built?.[UNIT] !== undefined;
    return { done, value: s, why: JSON.stringify(s.progress ?? {}) };
  });
}

/** The chart Charts Provider serves for the set, as plotters see it. */
function servedChart(http, set) {
  return until("the set's chart among the server's charts", 2 * MINUTES, async () => {
    const r = await http("GET", "/signalk/v2/api/resources/charts");
    const charts = Object.values(r.body ?? {});
    const chart = charts.find((c) => c.identifier === set.id);
    return { done: chart !== undefined, value: chart, why: `${charts.length} charts` };
  });
}

/** signalk-underkeel's box around the vessel once it holds the Open Data Charts tiles. */
function chartBox(http) {
  return until(
    "signalk-underkeel's box around the vessel with the charts",
    10 * MINUTES,
    async () => {
      const s = (await http("GET", "/plugins/signalk-underkeel/v1/status")).body;
      const box = s?.chartBox?.box;
      const done = s?.chartBox?.busy === false && (box?.odcTiles ?? 0) > 0;
      return { done, value: { box, cells: s.index?.cells ?? [] }, why: JSON.stringify(box ?? {}) };
    }
  );
}

const inBbox = ([lon, lat], b) => lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];

function plan(http) {
  return until("the planner's plan", 25 * MINUTES, async () => {
    const r = await http(
      "POST",
      "/plugins/signalk-route-planner/v1/plan",
      {
        from: ROUTE.from,
        to: ROUTE.to,
        draft: VESSEL.draft,
        speed: 3,
        xteLimit: 10,
        accept: ["NOT_FOR_NAVIGATION"],
        fallback: true
      },
      20 * MINUTES
    );
    // 503 while the planner waits for signalk-underkeel to start, or for its index.
    return { done: r.status !== 503, value: r, why: `HTTP ${r.status} ${JSON.stringify(r.body)}` };
  });
}

function checks(reply, box) {
  const out = [];
  const check = (ok, what) => out.push({ ok, what });
  check(
    box.cells.length > 0 && box.cells.every((c) => c.name === ODC_CELL),
    `the box around the vessel holds the Open Data Charts cell alone (${box.cells.map((c) => c.name).join(", ")}, ${box.box.odcTiles} tiles)`
  );
  check(
    !inBbox(ROUTE.to, box.box.bbox),
    "the route's end lies past the box around the vessel, in a planning box"
  );
  const b = reply.body ?? {};
  check(reply.status === 200, `the plan answers 200 (got ${reply.status})`);
  if (reply.status !== 200) {
    return out;
  }
  const nm = b.length / 1852;
  check(
    nm >= LENGTH_NM[0] && nm <= LENGTH_NM[1],
    `the route is ${LENGTH_NM.join("–")} nm (${nm.toFixed(2)} nm)`
  );
  const cells = (b.check.charts ?? []).map((c) => c.cell);
  check(
    cells.length > 0 && cells.every((c) => c === ODC_CELL),
    `the route check read the Open Data Charts cell alone (${cells.join(", ") || "none"})`
  );
  const route = b.check.legs.filter((l) => l.part === "route");
  check(route.length > 0, `the route has legs (${route.length})`);
  check(
    b.check.legs.every((l) => (l.flags ?? []).includes("NOT_FOR_NAVIGATION")),
    `every leg is flagged NOT_FOR_NAVIGATION (${b.check.legs.length})`
  );
  check(
    b.check.legs.every((l) => l.status !== "ok"),
    `no leg is ok (${[...new Set(b.check.legs.map((l) => l.status))].join(", ")})`
  );
  // The Finnish units are built from Traficom's depths (the index's finland-south sources).
  const credited = (b.attributions ?? []).map((a) => a.source);
  check(
    credited.includes("traficom"),
    `Traficom is credited for its depths (${credited.join(", ") || "none"})`
  );
  return out;
}

async function main() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 24) {
    throw new Error(`Node ${process.versions.node}: Charts Provider needs Node 24 or later`);
  }
  fs.mkdirSync(DATA, { recursive: true });
  const bin = serverBin();
  configure();
  const port = await freePort();
  log(`signalk-server on port ${port}, log ${path.join(DATA, "server.log")}`);
  const server = startServer(bin, port);
  const http = client(port);
  let failed = 0;
  try {
    await until("the Signal K server", 2 * MINUTES, async () => {
      const r = await http("GET", "/signalk");
      return { done: r.status === 200, why: `HTTP ${r.status}` };
    });
    const set = await openDataChart(http);
    log(`Open Data Charts set built: ${set.name}, unit ${UNIT} version ${set.built[UNIT]}`);
    const chart = await servedChart(http, set);
    log(`served chart: ${chart.identifier} (${chart.format ?? chart.type ?? "?"})`);
    const box = await chartBox(http);
    log(`box around the vessel: ${box.box.odcTiles} Open Data Charts tiles`);
    const t = Date.now();
    const reply = await plan(http);
    const seconds = ((Date.now() - t) / 1000).toFixed(0);
    writeJson(path.join(DATA, "plan.json"), reply.body);
    writeJson(path.join(DATA, "plan.geojson"), geojson(reply));
    log(`plan in ${seconds} s: ${JSON.stringify(summarise(reply))}`);
    const uk = await http("GET", "/plugins/signalk-underkeel/v1/status");
    writeJson(path.join(DATA, "underkeel-status.json"), uk.body);
    for (const c of checks(reply, box)) {
      failed += c.ok ? 0 : 1;
      process.stdout.write(`${c.ok ? "PASS" : "FAIL"} ${c.what}\n`);
    }
  } catch (err) {
    if (process.env.ODC_E2E_KEEP !== "1") {
      throw err;
    }
    failed += 1;
    process.stderr.write(`odc-e2e: ${err.stack ?? err}\n`);
  } finally {
    if (process.env.ODC_E2E_KEEP === "1") {
      log(`ODC_E2E_KEEP: the server stays up on port ${port}; stop it with Ctrl-C`);
      await new Promise(() => undefined);
    }
    server.stopping = true;
    server.kill("SIGTERM");
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  process.stderr.write(`odc-e2e: ${err.stack ?? err}\n`);
  process.exit(2);
});
