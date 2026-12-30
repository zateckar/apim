// The console's page. What server.ts sends every two seconds goes on the map and into the sentences; the charts ask for
// their history once a minute. Text from a failure may hold anything a backend said, so all of it is set as text.

const $ = (id) => document.getElementById(id);
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "part") node.style.setProperty("--part", value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
const SVG = "http://www.w3.org/2000/svg";
function s(tag, props = {}, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(props)) node.setAttribute(key, value);
  node.append(...children);
  return node;
}
/** Drawn again only when what it shows is new, so a selection or an open row stays. */
const drawn = new Map();
function show(id, data, draw) {
  const key = JSON.stringify(data);
  if (drawn.get(id) === key) return;
  drawn.set(id, key);
  $(id).replaceChildren(...[draw()].flat().filter(Boolean));
}

const number = (n) => Math.round(n).toLocaleString("en");
const rate = (n) => (n >= 10 ? n.toFixed(0) : n.toFixed(1));
const count = (n, one, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`;
const speed = (ms) => (ms === null || ms === undefined ? "none yet" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const size = (mb) => (mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
function lasted(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 90) return count(sec, "second");
  if (sec < 5400) return count(Math.round(sec / 60), "minute");
  if (sec < 172_800) return count(Math.round(sec / 3600), "hour");
  return count(Math.round(sec / 86_400), "day");
}
const clock = (at) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const day = (at) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const when = (at) => (new Date(at).toDateString() === new Date().toDateString() ? clock(at) : `${day(at)}, ${clock(at)}`);

/** What each change of realworld/churn.ts does, in words. */
const CHANGES = {
  policy: ["Adding a policy to a live API, then removing it", "Policy added and removed"], publish: ["Publishing a new API", "New API published"],
  outage: ["Taking one backend down for 20 seconds", "Backend down for 20 seconds"], revision: ["Releasing a new revision of an API", "New revision released"],
  backend: ["Moving an API to fewer backends and back", "Backends of an API changed"], promote: ["Promoting an API to test and production", "API promoted to test and production"],
  version: ["Releasing version 2 beside version 1", "Second version released"], rotate: ["Replacing a subscription key", "Subscription key replaced"],
  retire: ["Withdrawing an API", "API withdrawn"], settings: ["Changing a gateway setting", "Gateway setting changed"], soap: ["Adding an operation to a SOAP service", "SOAP operation added"],
  rollback: ["Going back to the previous revision", "Revision rolled back"], mix: ["Swapping an API's whole set of policies", "Set of policies swapped"],
  revoke: ["Revoking a consumer's access", "Consumer's access revoked"], credential: ["Replacing the key a backend is called with", "Backend key replaced"],
  renewcert: ["Renewing the certificate a backend is shown", "Backend certificate renewed"], globalrule: ["Changing a rule for every API", "Rule for every API changed"],
  refused: ["Trying changes that must be refused", "Forbidden changes refused"], reads: ["Reading every screen of the portal", "Portal screens read"], mcp: ["Changing the API behind an MCP server", "API behind an MCP server changed"],
};
const KINDS = { rest: "REST", soap: "SOAP", mcp: "MCP tools", a2a: "Agents", stream: "Streams", large: "Large bodies, 500 KB to 20 MB" };

let state = null;
let history = null;
let hours = 24;
let chosen = null;
/** The server's clock less this browser's. */
let ahead = 0;

// ------------------------------------------------------------------------------------------------------------ map
//
// One row for each machine, and everything that runs on it is inside its row: what sends the calls, its gateways, its
// backends, its health. So a call goes from left to right, and lines run only in the two gaps between those columns. What
// the gateways ask the portal goes the other way round: out on their right, up, over the first row, and in on its left.
// Each machine has a colour, and a line has that of its gateway's machine all the way: so it can be followed among the rest.

const still = matchMedia("(prefers-reduced-motion: reduce)");
const map = { stations: new Map(), gateways: new Map(), byAddress: new Map(), hosts: new Map(), driver: null, portal: null };

const meter = (name) => {
  const value = h("span"), row = h("div", { class: "meter" }, h("span", {}, name), h("i"), value);
  return { row, set(part, text, warn) { row.style.setProperty("--part", `${Math.min(100, Math.max(1, part))}%`); say(value, text); row.dataset.level = warn ? "warn" : "ok"; } };
};
const flow = (bytes) => (bytes >= 1e6 ? `${rate(bytes / 1e6)} MB/s` : `${rate(bytes / 1e3)} kB/s`);
const flows = (it) => (it?.inBps === null || it?.inBps === undefined ? "" : `${flow(it.inBps)} in, ${flow(it.outBps)} out`);
/** A box of the map: a name, how many calls, and under them what crossed its network. */
function box(name, props = {}) {
  const calls = h("span"), under = h("small");
  return { node: h("div", { class: "node", ...props }, h("b", {}, name), calls, under), calls, under };
}

function buildMap(hosts) {
  const board = $("board");
  for (const old of map.stations.values()) old.row.remove();
  map.stations.clear(); map.gateways.clear(); map.byAddress.clear(); map.hosts.clear();
  for (const host of hosts) {
    const meters = { cpu: meter("CPU"), mem: meter("Memory"), disk: meter("Disk") };
    const backends = box("Backends", { title: "In is what they received, the calls; out is what they answered. Over the last minute." });
    const gateways = host.gateways.map((g) => {
      const it = { ...box(g.name, { title: `${g.address}\nIn is all it received: calls, and what backends answered. Out is all it sent, to both. Over the last minute.` }), host: host.id, settings: g, perSec: 0 };
      map.gateways.set(g.name, it);
      if (g.stage === "dev") map.byAddress.set(g.address, it);
      map.hosts.set(new URL(g.address).hostname, host.id);
      return it;
    });
    if (host.backendsAt) map.hosts.set(host.backendsAt, host.id);
    const open = h("button", { type: "button", title: `${host.role}. Show ${host.id} in detail`, onclick: () => { choose(host.id); $("machines").scrollIntoView({ behavior: still.matches ? "auto" : "smooth" }); } }, h("b", {}, host.id), h("span", {}, host.where));
    const guest = h("p", { class: "guest", hidden: true, title: "The application this machine is really for" });
    const heavy = host.heavy !== undefined ? box("Heavy load") : null;
    if (host.driver) map.driver = box("Test driver");
    if (host.portal) map.portal = { ...box("Portal"), change: h("div", { class: "change" }) };
    map.portal?.node.append(map.portal.change);
    const row = h("article", { class: "station", "data-vm": state.hosts.indexOf(host) + 1, "aria-label": host.id },
      h("div", { class: "who" }, open, guest, host.driver && map.driver.node, host.portal && map.portal.node, heavy?.node),
      h("div", { class: "gateways" }, gateways.length ? gateways.map((g) => g.node) : h("p", { class: "guest" }, "No gateway")),
      h("div", { class: "backends" }, backends.node), h("div", { class: "meters" }, meters.cpu.row, meters.mem.row, meters.disk.row));
    board.append(row);
    map.stations.set(host.id, { id: host.id, vm: state.hosts.indexOf(host) + 1, row, meters, backends, guest, heavy, gateways });
  }
  paint();
}

/** Calls a second over the last minute: one look at a gateway with a call every two seconds says ten or none. */
const counted = new Map();
function perSecond(name, look) {
  const now = Date.now(), seen = (counted.get(name) ?? []).filter((c) => now - c.at < 60_000 && c.served <= look.served);
  if (seen.at(-1)?.served !== look.served || !seen.length) seen.push({ at: now, served: look.served });
  counted.set(name, seen);
  const span = (now - seen[0].at) / 1000;
  return span < 10 ? look.rps ?? 0 : (look.served - seen[0].served) / span;
}

/** Only what is new: every other write has the page laid out again for nothing. */
const say = (node, text) => { if (node.textContent !== text) node.textContent = text; };
function updateMap() {
  // The driver's machine first, and the one that gets the heavy load last: those lines then cross none of the driver's.
  const loaded = new Set(state.hosts.map((h) => h.heavy?.gateway).filter(Boolean));
  const place = (host) => (host.driver ? 0 : host.gateways.some((g) => loaded.has(g.address)) ? 2 : 1);
  const order = [...state.hosts].sort((a, b) => place(a) - place(b)), ids = order.map((h) => h.id).join(" ");
  if (map.order !== ids) { map.order = ids; buildMap(order); }
  let follow = 0;
  for (const host of state.hosts) {
    const station = map.stations.get(host.id);
    const mine = state.problems.filter((p) => p.host === host.id && p.level !== "note");
    station.row.dataset.level = mine.some((p) => p.level === "bad") ? "bad" : mine.length ? "warn" : "ok";
    const load = host.host;
    if (load) {
      const mem = 100 * (1 - load.memFreeMb / load.memMb), disk = 100 * (1 - load.diskFreeGb / load.diskGb);
      station.meters.cpu.set(load.cpuPct ?? 0, load.cpuPct === null ? "" : `${Math.round(load.cpuPct)} %`, load.cpuPct > 90);
      station.meters.mem.set(mem, `${Math.round(mem)} %`, mem > 94);
      station.meters.disk.set(disk, `${Math.round(disk)} %`, disk > 94);
    }
    for (const g of station.gateways) {
      const container = host.containers.find((c) => c.name === g.settings.container), look = container?.gateway;
      g.node.dataset.level = !container?.running || !look ? "bad" : look.stale || look.lastError ? "warn" : "ok";
      if (g.node.dataset.level === "ok") follow++;
      g.perSec = look ? perSecond(g.settings.name, look) : 0;
      polled(g, look);
      say(g.calls, !container?.running ? "stopped" : !look ? "no answer" : g.perSec >= 0.05 ? `${rate(g.perSec)} calls/s` : g.settings.stage === "dev" ? "idle" : "only changes");
      say(g.under, flows(container));
      // Of the last five minutes, for the lines to the backends; the driver names no machine where it is the gateway's own.
      g.to = new Map();
      if (g.settings.stage === "dev") for (const [name, n] of Object.entries(state.flows[g.settings.address]?.to ?? {})) {
        const id = name ? map.hosts.get(name) : host.id;
        if (id) g.to.set(id, (g.to.get(id) ?? 0) + n);
      }
    }
    const { n = 0, up = 0, perSec = null } = host.backends ?? {};
    station.backends.node.dataset.level = up < n ? "bad" : "ok";
    say(station.backends.node.firstChild, up < n ? `${up} of ${n} backends` : count(n, "backend"));
    say(station.backends.calls, perSec === null ? "" : `${rate(perSec)} calls/s`);
    say(station.backends.under, flows(host.backends));
    station.heavyPerSec = host.heavy?.perSec ?? 0;
    station.heavyTo = map.byAddress.get(host.heavy?.gateway);
    station.heavyFor = host.heavy?.places ?? {};
    if (station.heavy && host.heavy) {
      const { perSec: speed, checked, failed, refused } = host.heavy;
      station.heavy.node.dataset.level = failed ? "warn" : "ok";
      station.heavy.node.title = `A driver on this machine that calls one gateway, on APIs of its own. ${count(checked, "answer")} checked since it began, ${number(refused)} of them proper refusals.`;
      say(station.heavy.calls, `${number(speed)} calls/s`);
      say(station.heavy.under, `to ${station.heavyTo?.settings.name ?? "a gateway"} alone: ${number(checked)} checked, ${failed ? `${number(failed)} wrong` : "none wrong"}`);
    }
    station.guest.hidden = !host.app;
    if (host.app) {
      station.guest.dataset.ok = host.app.ok ? "yes" : "no";
      say(station.guest, host.app.ok ? `${host.app.name} answers in ${speed(host.app.ms)}` : `${host.app.name} does not answer`);
    }
  }
  const driver = state.driver;
  if (driver && map.driver) {
    map.driver.node.dataset.level = driver.ageMs > 60_000 ? "bad" : "ok";
    say(map.driver.calls, `${rate(driver.perSec)} calls/s`);
    say(map.driver.under, "to every gateway for development, each answer checked");
  }
  if (map.portal) {
    say(map.portal.under, follow === map.gateways.size ? `All ${follow} gateways follow it` : `${follow} of ${map.gateways.size} gateways follow it`);
    say(map.portal.change, driver?.changing ? `Now: ${CHANGES[driver.changing.action]?.[0] ?? driver.changing.action}` : "Nothing is being changed right now");
  }
}

// The lines, and the calls on them. Positions are read from the layout, so it may be any width.
// The lines have a canvas of their own, drawn again only when one is new: with all of them in every picture, pictures came late.
const canvas = $("traffic"), pen = canvas.getContext("2d"), under = $("tracks"), rail = under.getContext("2d");
let trips = [], polls = [], lines = [], scars = [], railed = "";

/** A gateway has asked the portal again; `changed` when it came back with another configuration. */
function polled(g, look) {
  if (!look?.lastPollAt || g.lastPoll === look.lastPollAt) return;
  const known = g.lastPoll, changed = known && g.digest !== look.digest;
  g.lastPoll = look.lastPollAt; g.digest = look.digest;
  // The machines are heard of every five seconds, several at once.
  if (known && map.drawn && !still.matches && !document.hidden) polls.push({ gateway: g, changed, from: performance.now() + Math.random() * 2000 });
}

/** A line by its SVG path: to draw, and as points four pixels apart for what moves on it. */
const ways = new Map();
function way(d) {
  let known = ways.get(d);
  if (known) return known;
  const path = s("path", { d }), length = path.getTotalLength(), n = Math.max(2, Math.ceil(length / 4)), points = [];
  for (let i = 0; i <= n; i++) { const p = path.getPointAtLength((length * i) / n); points.push([p.x, p.y, 0, 0]); }
  // Which way is aside at each point, from both its neighbours: so nothing jerks in a bend.
  points.forEach((p, i) => { const [ax, ay] = points[Math.max(0, i - 1)], [bx, by] = points[Math.min(n, i + 1)], l = Math.hypot(bx - ax, by - ay) || 1; p[2] = -(by - ay) / l; p[3] = (bx - ax) / l; });
  // Another width of the window has other lines.
  if (ways.size > 400) ways.clear();
  ways.set(d, known = { d, line: new Path2D(d), points, length });
  return known;
}
/** The point at `t` of a line, moved `side` pixels off it: calls keep to one side out and to the other back. */
function along({ points }, t, side) {
  const at = Math.max(0, Math.min(1, t)) * (points.length - 1), i = Math.min(points.length - 2, Math.floor(at)), a = points[i], b = points[i + 1];
  const between = (k) => a[k] + (b[k] - a[k]) * (at - i);
  return [between(0) + between(2) * side, between(1) + between(3) * side];
}
/** Straight from point to point, with round corners. */
function bend(...points) {
  let d = `M${points[0].join(" ")}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i], [from, to] = [points[i - 1], points[i + 1]].map(([a, b]) => { const l = Math.hypot(a - x, b - y) || 1, r = Math.min(8, l / 2) / l; return `${x + (a - x) * r} ${y + (b - y) * r}`; });
    d += `L${from}Q${x} ${y} ${to}`;
  }
  return `${d}L${points.at(-1).join(" ")}`;
}
/** Across, down a lane of its own, and across again. */
const lane = (x1, y1, x, x2, y2) => (Math.abs(y2 - y1) < 2 ? `M${x1} ${y1}L${x2} ${y2}` : bend([x1, y1], [x, y1], [x, y2], [x2, y2]));

/** The lines, where one of them has moved, come or gone. */
function rails(dpr) {
  const now = JSON.stringify([canvas.width, canvas.height, dpr, lines.map((l) => [l.way.d, l.colour, l.width?.toFixed(1), l.faint?.toFixed(2)])]);
  if (now === railed) return;
  railed = now;
  under.width = canvas.width; under.height = canvas.height;
  rail.setTransform(dpr, 0, 0, dpr, 0, 0);
  // Paler than what moves on them, which has the same colour.
  for (const { way: { line }, colour, width = 1, faint = 1 } of lines) { rail.strokeStyle = colour; rail.lineWidth = width; rail.globalAlpha = 0.75 * faint; rail.stroke(line); }
}

function layout() {
  const frame = $("board").getBoundingClientRect(), dpr = devicePixelRatio || 1;
  if (canvas.width !== Math.round(frame.width * dpr) || canvas.height !== Math.round(frame.height * dpr)) { canvas.width = Math.round(frame.width * dpr); canvas.height = Math.round(frame.height * dpr); }
  pen.setTransform(dpr, 0, 0, dpr, 0, 0);
  const at = (node) => { const r = node.getBoundingClientRect(); return { l: Math.round(r.left - frame.left), r: Math.round(r.right - frame.left), t: Math.round(r.top - frame.top), b: Math.round(r.bottom - frame.top), y: Math.round((r.top + r.bottom) / 2 - frame.top) }; };
  lines = [];
  // Where the columns stand under one another there is no gap for a line; the boxes have every number.
  map.drawn = !!map.driver && getComputedStyle(canvas).display !== "none";
  if (!map.drawn) { trips = []; polls = []; return; }
  // What moves begins and ends behind a box, and passes behind the gateway's.
  const HID = 8;
  const stations = [...map.stations.values()], driver = at(map.driver.node);
  const called = stations.flatMap((st) => st.gateways).filter((g) => g.settings.stage === "dev");
  const behind = new Map(stations.map((st) => [st.id, at(st.backends.node)]));
  // The heavy load's drivers, each with a lane of its own to the one gateway they call, left of the driver's.
  const heavies = stations.filter((st) => st.heavy && st.heavyTo && st.heavyPerSec > 0);
  const portal = map.portal && at(map.portal.node), all = stations.flatMap((st) => st.gateways), most = Math.max(1, all.length - 1);
  // The lanes to the portal: beside the gateways, then in the margin the board leaves above and on the left.
  const gap = behind.get(stations[0].id).l - at(all[0].node).r, beside = Math.min(6, (gap * 0.25) / most), around = (at(stations[0].row).l - 12) / most;
  for (const station of stations) {
    for (const g of station.gateways) {
      if (portal) {
        const { r, b } = at(g.node);
        // The lower a gateway, the farther out its lane all the way round: one lies within the other, and none crosses another.
        const i = all.indexOf(g), x = r + 12 + i * beside, out = 5 + (most - i) * around, y = portal.t + 9 + ((portal.b - portal.t - 18) * i) / most;
        lines.push({ way: way(bend([r, b - 9], [x, b - 9], [x, out], [out, out], [out, y], [portal.l, y])), colour: g.colour });
        g.toPortal = way(bend([r - HID, b - 9], [x, b - 9], [x, out], [out, out], [out, y], [portal.l + HID, y]));
      }
      g.toGateway = null;
      if (g.settings.stage !== "dev") continue;
      const node = at(g.node), i = called.indexOf(g), last = Math.max(1, called.length - 1), mine = heavies.filter((st) => st.heavyTo === g);
      const own = mine.length ? -10 : 0;
      // The farther down a gateway is, the lower its line leaves the driver and the farther left it goes down: none crosses another.
      const step = Math.min(9, (node.l - driver.r - 26) / Math.max(1, called.length - 1 + heavies.length));
      const y = driver.t + 9 + ((driver.b - driver.t - 18) * i) / last, x = node.l - 15 - i * step;
      g.at = [node.l, node.y + own];
      g.toGateway = way(lane(driver.r - HID, y, x, node.l + HID, node.y + own));
      lines.push({ way: way(lane(driver.r, y, x, node.l, node.y + own)), colour: g.colour, width: 1.3 + 1.7 * Math.log10(1 + (state.flows[g.settings.address]?.perSec ?? 0)) });
      g.toBackends = new Map([...behind].map(([id, far]) => { const from = node.r + 14 + most * beside, mid = (from + far.l) / 2; return [id, way(`M${node.r} ${node.y}L${from} ${node.y}C${mid} ${node.y} ${mid} ${far.y} ${far.l} ${far.y}`)]; }));
      g.routes = new Map([...g.toBackends].map(([id, { d }]) => [id, way(`${g.toGateway.d}L${d.slice(1)}h${HID}`)]));
      const sent = [...(g.to?.values() ?? [])].reduce((a, b) => a + b, 0);
      for (const [id, n] of g.to ?? []) lines.push({ way: g.toBackends.get(id), colour: g.colour, width: 1 + (3 * n) / sent, faint: 0.45 + (0.55 * n) / sent });
      // Each with its share of the calls; and to the backends together, as nobody can tell there whose a call was.
      const heavyFor = new Map(), sum = mine.reduce((n, st) => n + st.heavyPerSec, 0);
      mine.forEach((st, k) => {
        const from = at(st.heavy.node);
        lines.push({ way: way(lane(from.r, from.y, node.l - 15 - (called.length + k) * step, node.l, node.y + k * Math.min(6, 18 / mine.length))), colour: g.colour, width: 3.5 + (3 * st.heavyPerSec) / sum, faint: 0.45, flows: true });
        const calls = Object.values(st.heavyFor).reduce((n, c) => n + c, 0);
        for (const [name, c] of Object.entries(st.heavyFor)) { const id = name ? map.hosts.get(name) : station.id; if (id) heavyFor.set(id, (heavyFor.get(id) ?? 0) + (st.heavyPerSec * c) / calls / sum); }
      });
      for (const [id, share] of heavyFor) if (share > 0.005) lines.push({ way: g.toBackends.get(id), colour: g.colour, width: 2.5 + 5 * share, faint: 0.45, flows: true });
    }
  }
  rails(dpr);
}
new ResizeObserver(() => { if (state) layout(); }).observe($("board"));

function travel(calls, addresses) {
  if (still.matches || document.hidden || !map.drawn) return;
  const now = performance.now(), serverNow = Date.now() + ahead;
  for (const [, at, ms, address, edge, outcome, , , backend] of calls) {
    const gateway = map.byAddress.get(addresses[address]);
    if (!gateway || trips.length > 300) continue;
    const hold = Math.min(ms, 2500);
    // Shown ten seconds late, so calls that arrive in handfuls still leave one by one. Of an edge case only the gateway is known.
    trips.push({ gateway, edge, to: edge ? null : backend ? map.hosts.get(backend) : gateway.host, outcome, hold, from: Math.max(now + Math.random() * 900, now + (at + ms - hold + 10_000 - serverNow)) });
  }
}

// A canvas knows no variables, and a variable alone does not say which theme it is for: an element that wears it does.
const worn = h("i", { hidden: true }), colours = {};
document.body.append(worn);
const css = (name) => { worn.style.color = `var(${name})`; return getComputedStyle(worn).color; };
function paint() {
  Object.assign(colours, { fail: css("--fail"), amber: css("--amber"), ground: css("--station") });
  for (const { vm, gateways } of map.stations.values()) for (const g of gateways) g.colour = css(vm > 6 ? "--panel-soft" : `--vm${vm}`);
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { paint(); if (state) layout(); });
/** One movement from end to end, whatever it passes: gathers speed, keeps it, and slows down. */
const SOFT = 0.22;
const glide = (t) => (t < SOFT ? (t * t) / (2 * SOFT) : t > 1 - SOFT ? 1 - SOFT - ((1 - t) * (1 - t)) / (2 * SOFT) : t - SOFT / 2) / (1 - SOFT);
/** Milliseconds one way: a longer way takes longer, and is gone a little faster. */
const takes = ({ length }) => 700 + length * 1.05;

function mark(x, y, trip, over) {
  if (over && trip.outcome === "failed") {
    pen.strokeStyle = colours.fail; pen.lineWidth = 3; pen.beginPath();
    pen.moveTo(x - 5, y - 5); pen.lineTo(x + 5, y + 5); pen.moveTo(x + 5, y - 5); pen.lineTo(x - 5, y + 5); pen.stroke();
    return;
  }
  pen.fillStyle = over && trip.outcome !== "ok" ? colours.amber : trip.gateway.colour; pen.strokeStyle = colours.ground; pen.lineWidth = 3;
  pen.beginPath();
  if (trip.edge) { pen.moveTo(x, y - 6); pen.lineTo(x + 6, y); pen.lineTo(x, y + 6); pen.lineTo(x - 6, y); pen.closePath(); } else pen.arc(x, y, 4, 0, 7);
  // A rim of the background, so that it stands out from its own line and from another dot.
  pen.stroke(); pen.fill();
}

function frame(now) {
  requestAnimationFrame(frame);
  if (document.hidden || !state || !map.drawn) return;
  pen.clearRect(0, 0, canvas.width, canvas.height);
  // Too many to be shown one by one: a stream of them.
  pen.lineWidth = 2.5; pen.setLineDash([3, 9]); pen.lineDashOffset = still.matches ? 0 : -(now * 0.09) % 12;
  for (const l of lines) if (l.flows) { pen.strokeStyle = l.colour; pen.stroke(l.way.line); }
  pen.setLineDash([]);
  polls = polls.filter(({ gateway, changed, from }) => {
    const path = gateway.toPortal, t = (now - from) / (path ? takes(path) : 1);
    if (t < 0) return true;
    if (t >= 2 || !path) return false;
    const back = t >= 1, [x, y] = along(path, back ? 1 - glide(t - 1) : glide(t), back ? 2 : -2);
    pen.beginPath();
    if (back && changed) { pen.fillStyle = colours.ground; pen.strokeStyle = gateway.colour; pen.lineWidth = 2.5; pen.arc(x, y, 5, 0, 7); pen.fill(); pen.stroke(); }
    else { pen.fillStyle = gateway.colour; pen.arc(x, y, 2.6, 0, 7); pen.fill(); }
    return true;
  });
  trips = trips.filter((trip) => {
    let t = now - trip.from;
    if (t < 0) return true;
    const { routes, toGateway } = trip.gateway, path = routes?.get(trip.to) ?? toGateway;
    if (!path) return false;
    const each = takes(path);
    if (t < each) { mark(...along(path, glide(t / each), -3), trip); return true; }
    if ((t -= each) < trip.hold) return true;
    if ((t -= trip.hold) < each) { mark(...along(path, 1 - glide(t / each), 3), trip, true); return true; }
    if (trip.outcome === "failed") scars.push({ gateway: trip.gateway, from: now });
    return false;
  });
  // Where one failed stays marked for half a minute.
  scars = scars.filter(({ gateway, from }) => {
    if (now - from > 30_000 || !gateway.at) return false;
    pen.strokeStyle = colours.fail; pen.lineWidth = 2; pen.beginPath(); pen.arc(gateway.at[0] - 9, gateway.at[1], 7, 0, 7); pen.stroke();
    return true;
  });
}

// ------------------------------------------------------------------------------------------------------ sentences

function updateTop() {
  const { verdict, problems, day: last, ever, driver, lastFailure } = state;
  $("lamp").dataset.level = verdict.level;
  $("lamp").textContent = { ok: "✓", warn: "!", bad: "✕" }[verdict.level];
  if ($("headline").textContent !== verdict.text) $("headline").textContent = verdict.text;
  document.title = verdict.level === "ok" ? "Soak test: fine" : `${verdict.level === "bad" ? "✕" : "!"} ${verdict.text}`;
  const failed = last.failed + last.edgeFailed;
  const since = ever.since ? `The test has run for ${lasted(state.now - ever.since)}. ` : "";
  const checked = last.calls ? `In the last 24 hours it checked ${number(last.calls + last.edge)} answers, and ${failed ? `${number(failed)} ${failed === 1 ? "was" : "were"} wrong or missing${lastFailure ? `, the last at ${when(lastFailure)}` : ""}` : "every one was right"}.` : "Its results are on their way.";
  $("summary").textContent = since + checked;
  // The headline says a single one already.
  const listed = problems.filter((p) => p.level === "note" || problems.filter((q) => q.level !== "note").length > 1);
  show("problems", listed, () => listed.map((p) => h("li", { "data-level": p.level }, p.text[0].toUpperCase() + p.text.slice(1))));
  if (driver) $("motion").textContent = still.matches ? "Movement is off, as your system asks." : "Each dot is one real call, about ten seconds after it was made. A thicker line carries more of them.";
}

function updateNow() {
  const driver = state.driver;
  if (!driver) return show("now", null, () => h("div", {}, h("h3", {}, "The test driver has not reported yet"), h("p", { class: "muted" }, "Its first report comes within seconds of its start.")));
  const changing = driver.changing, recent = driver.changes.slice(0, 7);
  show("now", [changing?.action, changing?.at, recent.map((c) => c.at), state.coming.slice(0, 1), Math.floor(state.now / 60_000)], () => [
    h("div", {}, h("h3", {}, "What the test changes right now"),
      h("p", { class: "big" }, changing ? CHANGES[changing.action]?.[0] ?? changing.action : "Nothing; the next change comes within a minute"),
      h("p", { class: "muted" }, "Traffic goes on during every change, and no call may be lost to it.")),
    h("div", {}, h("h3", {}, "Latest changes"),
      recent.length ? h("ul", { class: "rows" }, recent.map((c) => h("li", {}, h("span", { class: c.ok ? "" : "bad" }, `${c.ok ? "" : "✕ "}${CHANGES[c.action]?.[1] ?? c.action}`), h("span", {}, clock(c.at)),
        h("span", { class: "under" }, c.ok ? (c.skipped ? "skipped" : c.reachedMs === undefined ? "as expected" : `on every gateway after ${speed(c.reachedMs)}`) : c.error)))) : h("p", { class: "muted" }, "None since the driver started.")),
  ]);
}

// --------------------------------------------------------------------------------------------------------- charts

const TICKS = [5, 15, 30, 60, 180, 360, 720, 1440, 2880, 10_080, 20_160].map((m) => m * 60_000);
/** One plot over the shown time: bars that stack, or a line. `points`: { at, …values }. */
function chart({ title, note, points, from, to, step, bars, line, format, floor = 1, height = 84, width = 860, tip }) {
  const left = 58, bottom = 18, top = 8, right = 6;
  const value = (p) => (bars ? bars.reduce((sum, b) => sum + (p[b.key] ?? 0), 0) : p[line]);
  const top2 = Math.max(floor, ...points.map((p) => value(p) ?? 0));
  const unit = 10 ** Math.floor(Math.log10(top2)), max = [1, 2, 2.5, 5, 10].map((m) => m * unit).find((m) => m >= top2);
  const x = (at) => left + ((at - from) / (to - from)) * (width - left - right), y = (v) => top + (1 - v / max) * (height - top - bottom);
  const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": title });
  for (const v of [0, max / 2, max]) {
    if (v && v !== max) { svg.append(s("line", { class: "grid", x1: left, x2: width - right, y1: y(v), y2: y(v) })); continue; }
    svg.append(s("line", { class: "grid", x1: left, x2: width - right, y1: y(v), y2: y(v) }), s("text", { x: left - 8, y: y(v) + 4, "text-anchor": "end" }, format(v)));
  }
  const span = to - from, tick = TICKS.find((t) => span / t <= width / 105) ?? TICKS.at(-1), zone = new Date(to).getTimezoneOffset() * 60_000;
  for (let at = Math.ceil((from - zone) / tick) * tick + zone; at <= to; at += tick) if (x(at) > left + 14 && x(at) < width - 16) svg.append(s("text", { x: x(at), y: height - 2, "text-anchor": "middle" }, tick >= 86_400_000 ? day(at) : clock(at)));
  if (bars) {
    const wide = Math.max(1.5, ((width - left - right) * step) / span - 2);
    for (const p of points) {
      let sum = 0;
      for (const { key, tone } of bars) {
        const v = p[key] ?? 0;
        if (v) svg.append(s("rect", { class: `bar ${tone ?? ""}`, x: x(p.at), width: wide, y: y(sum + v), height: Math.max(1.5, y(sum) - y(sum + v)), rx: Math.min(2, wide / 3) }));
        sum += v;
      }
    }
  } else {
    let path = "", before = 0;
    for (const p of points) {
      if (p[line] === null || p[line] === undefined) continue;
      // A gap in the record stays a gap in the line.
      path += `${p.at - before > step * 3.5 ? "M" : "L"}${x(p.at).toFixed(1)} ${y(p[line]).toFixed(1)}`;
      before = p.at;
    }
    if (path) svg.append(s("path", { class: "plot", d: path }));
    if (points.length === 1 && path) svg.append(s("circle", { class: "dot", cx: x(points[0].at), cy: y(points[0][line]), r: 4 }));
  }
  const cross = s("line", { class: "cross", y1: top, y2: height - bottom, visibility: "hidden" });
  svg.append(cross);
  svg.addEventListener("pointermove", (event) => {
    const box = svg.getBoundingClientRect(), at = from + ((((event.clientX - box.left) / box.width) * width - left) / (width - left - right)) * span;
    let best = null;
    for (const p of points) if (!best || Math.abs(p.at + (bars ? step / 2 : 0) - at) < Math.abs(best.at + (bars ? step / 2 : 0) - at)) best = p;
    if (!best) return;
    const px = x(best.at + (bars ? step / 2 : 0));
    cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("visibility", "visible");
    const box2 = $("tip");
    box2.replaceChildren(h("b", {}, when(best.at)), h("br"), tip(best));
    box2.hidden = false;
    box2.style.left = `${Math.min(event.clientX + 14, innerWidth - box2.offsetWidth - 8)}px`;
    box2.style.top = `${Math.max(8, event.clientY - box2.offsetHeight - 12)}px`;
  });
  svg.addEventListener("pointerleave", () => { $("tip").hidden = true; cross.setAttribute("visibility", "hidden"); });
  return h("figure", { class: "chart", style: "margin:0" }, h("header", {}, h("h3", {}, title), h("span", {}, note)), svg);
}

function drawResults() {
  const { from, to, step, windows, reached } = history;
  const shown = { from: Math.max(from, Math.min(windows[0]?.at ?? from, reached[0]?.at ?? to, from + 1e12)), to, step };
  const total = (key) => windows.reduce((sum, w) => sum + (w[key] ?? 0), 0);
  const failed = windows.map((w) => ({ ...w, wrong: w.failed + w.edgeFailed })), wrong = total("failed") + total("edgeFailed"), lost = total("planned");
  const mid = [...windows].map((w) => w.p95).filter(Boolean).sort((a, b) => a - b), usual = mid[mid.length >> 1];
  const every = step === 300_000 ? "5 minutes" : lasted(step);
  show("charts", [from, to, windows.length], () => [
    chart({ ...shown, title: "Failed", note: h("span", { class: "legend" }, h("span", {}, h("i"), `${count(wrong, "failure")}`), h("span", {}, h("i", { class: "quiet" }), `${number(lost)} lost to planned interruptions`)), points: failed, bars: [{ key: "wrong", tone: "bad" }, { key: "planned", tone: "quiet" }], floor: 4, format: number,
      tip: (p) => `${count(p.failed, "call")} and ${count(p.edgeFailed, "edge case")} failed, ${number(p.planned)} lost as planned` }),
    chart({ ...shown, title: "Response time of a plain call", note: usual ? `95 of 100 are faster than this; usually ${speed(usual)}` : "", points: windows, line: "p95", floor: 100, format: speed, tip: (p) => `95 of 100 took less than ${speed(p.p95)}` }),
    chart({ ...shown, title: "Time until a change is on every gateway", note: reached.length ? `The slowest took ${speed(Math.max(...reached.map((r) => r.worst)))}` : "Recorded since the console was installed", points: reached, line: "worst", floor: 5000, format: speed, tip: (p) => `${count(p.n, "change")}, the slowest after ${speed(p.worst)}` }),
    chart({ ...shown, title: "Answers checked", note: `${number(total("calls") + total("edge"))} in all, ${number((total("calls") + total("edge")) / Math.max(1, windows.length))} every ${every}`, points: windows.map((w) => ({ ...w, all: w.calls + w.edge })), bars: [{ key: "all" }], floor: 100, format: number, tip: (p) => `${number(p.calls)} calls and ${number(p.edge)} edge cases` }),
  ]);
  const box = $("table").querySelector(".scroll");
  box.replaceChildren(h("table", {}, h("thead", {}, h("tr", {}, ["From", "Calls", "Failed", "Lost as planned", "Edge cases", "Edge cases failed", "Response time"].map((t, i) => h("th", { class: i ? "num" : "" }, t)))),
    h("tbody", {}, [...windows].reverse().map((w) => h("tr", {}, h("td", { class: "time" }, when(w.at)), [w.calls, w.failed, w.planned, w.edge, w.edgeFailed].map((v) => h("td", { class: "num" }, number(v))), h("td", { class: "num" }, w.p95 ? speed(w.p95) : ""))))));
}

const SOURCES = { call: "Call", edge: "Edge case", change: "Change" };
function drawFailures() {
  const { failures, notes } = history;
  const span = RANGES.find(([n]) => n === hours)[1].toLowerCase();
  show("failures", [failures, notes, hours], () => [
    h("div", { class: "head" }, h("h2", {}, "What went wrong")),
    notes.length ? h("ul", { class: "known" }, notes.map((n) => h("li", {}, h("b", {}, `${when(n.from)} to ${new Date(n.from).toDateString() === new Date(n.to).toDateString() ? clock(n.to) : when(n.to)}. `), n.text))) : null,
    failures.length ? h("div", { class: "sheet scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["Last seen", "Times recorded", "Where", "What", "Problem"].map((t) => h("th", {}, t)))),
      h("tbody", {}, failures.map((g) => h("tr", {}, h("td", { class: "time" }, when(g.at)), h("td", { class: "time" }, g.n > 1 ? `${number(g.n)}, since ${when(g.first)}` : "once"), h("td", { class: "time" }, g.gateway ?? (g.source === "change" ? "portal" : "backends")),
        h("td", { title: g.example }, `${SOURCES[g.source]}: ${g.source === "change" ? CHANGES[g.what]?.[1] ?? g.what : g.what}`), h("td", { class: "long" }, g.problem.slice(0, 400)))))))
      : h("p", { class: "sheet" }, `Nothing. No call, edge case or change failed in the ${span === "all" ? "whole test" : span}.`),
  ]);
}

// ------------------------------------------------------------------------------------------------------- use cases

const lastSeen = (at) => (!at ? "" : new Date(at).toDateString() === new Date().toDateString() ? clock(at) : day(at));
/** One group of use cases, or one policy with its options. */
function groupTable(g, i) {
  const change = g.cases.every((c) => c.of === "change"), timed = change || g.cases.some((c) => c.of === "call");
  const names = [[change ? "Made" : "Tested"], ["Wrong"], ...(timed ? (change ? [["Everywhere after"], ["At most", "slow"]] : [["Response"], ["95 % within", "slow"]]) : []), ["Last", "last"]];
  return h("table", { id: `group-${i}`, class: timed ? "group timed" : "group" }, h("caption", {}, h("h3", {}, g.title)),
    h("thead", {}, h("tr", {}, h("th", { scope: "col", class: "what" }, h("span", { class: "unseen" }, g.policy ? "Option" : "Use case")), names.map(([name, more = ""]) => h("th", { scope: "col", class: `num ${more}` }, name)))),
    h("tbody", {}, g.cases.map((c, j) => {
      const aside = [c.how, c.failed && `Last wrong at ${when(c.lastFailed)}`, c.planned && `${number(c.planned)} lost to planned interruptions`, c.refused && `${number(c.refused)} asked to come back later`].filter(Boolean).join(". ");
      return h("tr", { id: `case-${i}-${j}`, class: c.failed ? "wrong" : null }, h("th", { scope: "row" }, `${c.failed ? "✕ " : ""}${c.title}`, aside ? h("small", {}, aside) : null),
        h("td", { class: "num" }, c.n ? number(c.n) : "not yet"), h("td", { class: "num" }, c.n ? number(c.failed) : ""),
        timed ? [h("td", { class: "num" }, c.usual === null ? "" : speed(c.usual)), h("td", { class: "num slow" }, c.slow === null ? "" : speed(c.slow))] : null, h("td", { class: "num last" }, lastSeen(c.last)));
    })));
}

function drawTested() {
  const { groups, since } = history.tested, numbered = groups.map((g, i) => [g, i]), cases = numbered.filter(([g]) => !g.policy), policies = numbered.filter(([g]) => g.policy);
  const span = RANGES.find(([n]) => n === hours)[1].toLowerCase(), late = since > history.from + 300_000;
  const wrongOnes = (of) => {
    const wrong = of.flatMap(([g, i]) => g.cases.map((c, j) => ({ ...c, id: `case-${i}-${j}`, name: g.policy ? `${g.title}: ${c.title}` : c.title })).filter((c) => c.failed));
    return wrong.length ? [h("span", { class: "level-bad" }, `Wrong answers in ${number(wrong.length)}, the last ${when(Math.max(...wrong.map((c) => c.lastFailed)))}: `), wrong.flatMap((c, i) => [i ? ", " : "", h("a", { href: `#${c.id}` }, c.name)])] : of.some(([g]) => g.cases.some((c) => c.n)) ? ["Every answer was the right one."] : [];
  };
  const all = cases.flatMap(([g]) => g.cases), run = all.filter((c) => c.n);
  show("tested", [cases, since, hours], () => [
    h("div", { class: "head" }, h("h2", {}, "What is tested"), h("p", { class: "muted" },
      `${number(all.length)} use cases, ${run.length === all.length ? "all" : number(run.length)} of them tested ${late ? `since ${when(since)}, when their counting began` : span === "all" ? "so far" : `in the ${span}`}. `, ...wrongOnes(cases))),
    h("ul", { class: "index" }, cases.map(([g, i]) => {
      const failed = g.cases.filter((c) => c.failed).length;
      return h("li", {}, h("a", { href: `#group-${i}` }, g.title), h("span", {}, `${count(g.cases.length, "use case")}, ${number(g.cases.reduce((sum, c) => sum + c.n, 0))} ${g.cases.every((c) => c.of === "change") ? "changes" : "tests"}`), failed ? h("span", { class: "level-bad" }, `✕ ${number(failed)} wrong`) : null);
    }), h("li", {}, h("a", { href: "#policies" }, "Every policy and its options"), h("span", {}, `${number(policies.length)} policies, ${number(policies.reduce((sum, [g]) => sum + g.cases.length, 0))} options`))),
    h("div", { class: "groups" }, cases.map(([g, i]) => groupTable(g, i))),
    h("p", { class: "muted" }, "Where a use case has no response time, one test is several requests, often with pauses between them."),
  ]);
  drawPolicies(policies, history.tested.pairs, wrongOnes);
}

/** Pairs of which one half is all there is: what stands together, and what never does. */
const HALVES = new Map([["Streaming", "Validation", "the request is checked; an answer that streams is never read whole, so it cannot be"]].flatMap(([a, b, why]) => [[`${a}|${b}`, why], [`${b}|${a}`, why]]));
/** Every policy against every other: which have met on one API, and in how many of their options. */
function pairTable({ policies, cells }) {
  const at = new Map(cells.map(([row, column, ...cell]) => [`${row},${column}`, cell]));
  const cellOf = (row, column) => {
    const [possible, met, calls, failed] = at.get(`${row},${column}`) ?? [0, 0, 0, 0];
    const state = !possible ? "never" : failed ? "bad" : met === possible ? "all" : met ? "some" : "none";
    const half = HALVES.get(`${policies[row]}|${policies[column]}`);
    const say = !possible ? "cannot stand together, or would do nothing" : `${number(met)} of ${count(possible, "pair")} of options met, in ${count(calls, "call")}${failed ? `, ${number(failed)} of them wrong` : ""}${half ? `. In part: ${half}` : ""}`;
    return h("td", { "data-state": state, title: `${policies[row]} with ${policies[column]}: ${say}` }, h("span", { class: "unseen" }, say), failed ? "✕" : half ? "◐" : null);
  };
  return h("div", { class: "scroll whole" }, h("table", { class: "pairs" }, h("caption", { class: "unseen" }, "Which policies were tested together"),
    h("thead", {}, h("tr", {}, h("td"), policies.slice(0, -1).map((name) => h("th", { scope: "col" }, h("span", {}, name))))),
    h("tbody", {}, policies.map((name, row) => (row ? h("tr", {}, h("th", { scope: "row" }, name), policies.slice(0, row).map((_, column) => cellOf(row, column))) : null)))));
}
function drawPolicies(groups, pairs, wrongOnes) {
  const options = groups.flatMap(([g]) => g.cases), run = options.filter((c) => c.n).length;
  show("policies", [groups, pairs, hours], () => [
    h("div", { class: "head" }, h("h2", {}, "Every policy and its options"), h("p", { class: "muted" },
      `${number(groups.length)} policies with ${number(options.length)} options, ${run === options.length ? "each" : number(run)} tested by itself: what it lets through and what it refuses. `, ...wrongOnes(groups))),
    h("div", { class: "together" }, h("div", {}, h("h3", {}, "Tested together"), h("p", {}, `${number(pairs.met)} of the ${number(pairs.possible)} pairs of options that can stand together have met on one API, up to eighteen options at once.`),
      h("ul", { class: "states" }, [["all", "Every pair of their options has met"], ["some", "Some pairs have, the others are to come"], ["none", "Not yet"], ["bad", "✕ Among the policies of a call with a wrong answer"], ["never", "Cannot stand together, or would do nothing"]].map(([state, text]) => h("li", {}, h("i", { "data-state": state }), text)), h("li", {}, "◐ In part: a stream's request is checked, its answer cannot be")),
      h("p", { class: "muted" }, "Point at a square for its numbers.")), pairTable(pairs)),
    h("div", { class: "groups" }, groups.map(([g, i]) => groupTable(g, i))),
  ]);
}

// ------------------------------------------------------------------------------------------------------- machines

function choose(id) { chosen = id; drawMachine(); }

function drawMachine() {
  if (!state) return;
  chosen ??= state.hosts[0].id;
  const levels = state.hosts.map((o) => [o.id, state.problems.some((p) => p.host === o.id && p.level === "bad") ? "bad" : state.problems.some((p) => p.host === o.id && p.level === "warn") ? "warn" : "ok"]);
  show("tabs", [chosen, levels], () => levels.map(([id, level]) => h("button", { type: "button", "aria-pressed": String(id === chosen), "data-level": level, onclick: () => choose(id) }, id)));
  const host = state.hosts.find((o) => o.id === chosen), load = host.host;
  if (!load) return show("machine", [chosen, host.error], () => h("p", { class: "sheet" }, `${host.id} has not reported yet${host.error ? `: ${host.error}` : "."}`));
  const points = history?.loads[chosen] ?? [];
  show("machine", [chosen, Math.floor(state.now / 5000), history?.to], () => {
    const facts = [
      ["Role", host.role], ["Processors", `${load.cpus}, ${Math.round(load.cpuPct ?? 0)} % busy${load.stealPct > 1 ? `, ${load.stealPct} % taken by its host` : ""}`], ["Memory", `${size(load.memFreeMb)} free of ${size(load.memMb)}`], ["Disk", `${load.diskFreeGb} GB free of ${load.diskGb} GB`],
      ["Network", `${rate((load.inBps * 8) / 1e6)} Mbit/s in, ${rate((load.outBps * 8) / 1e6)} Mbit/s out`], ["Running for", lasted(load.uptimeSec * 1000)], ["Clock", Math.abs(host.clockMs) < 1500 ? "right" : `${lasted(Math.abs(host.clockMs))} ${host.clockMs < 0 ? "slow" : "fast"}`],
      host.app && ["Its own application", `${host.app.name}: ${host.app.ok ? `answers ${host.app.status} in ${speed(host.app.ms)}` : "does not answer as it should"}`],
      host.app?.containers.length && ["Running since", host.app.containers.map((c) => `${c.name} ${c.running ? day(Date.parse(c.started)) : "stopped"}`).join(", ")],
      ["Reported", `${lasted(host.ageMs)} ago`],
    ].filter(Boolean);
    const time = { from: history?.from ?? 0, to: history?.to ?? 1, step: Math.max(60_000, (hours * 3_600_000) / 240), height: 96, width: 430 };
    if (points.length) time.from = Math.max(time.from, points[0].at);
    const percent = (v) => `${Math.round(v)} %`;
    return h("div", { class: "machine" },
      h("div", {}, h("h3", {}, host.id), h("p", { class: "muted" }, host.where), h("dl", { class: "facts" }, facts.flatMap(([name, value]) => [h("dt", {}, name), h("dd", {}, value)]))),
      h("div", {},
        points.length > 1 ? h("div", { class: "pair" }, chart({ ...time, title: "CPU", note: "", points, line: "cpu", floor: 20, format: percent, tip: (p) => `${percent(p.cpu)}, at most ${percent(p.cpuMax)}` }), chart({ ...time, title: "Memory in use", note: "", points, line: "mem", floor: 100, format: percent, tip: (p) => percent(p.mem) })) : h("p", { class: "muted" }, "Its history begins with the console; the first minutes are on their way."),
        h("div", { class: "sheet scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["Container", "State", "CPU", "Memory", "Data in", "Data out", "Calls served", "Restarted by itself"].map((t, i) => h("th", { class: i > 1 ? "num" : "" }, t)))),
          h("tbody", {}, host.containers.map((c) => h("tr", {}, h("td", {}, c.name.replace(/^apim(-guest)?-|-1$/g, "")), h("td", { class: c.running ? "" : "level-bad" }, c.running ? `up ${lasted(state.now - Date.parse(c.started))}` : "stopped"),
            h("td", { class: "num" }, c.cpu === null || c.cpu === undefined ? "" : `${(c.cpu * 100).toFixed(1)} %${c.cpuLimit ? ` of ${Math.round(c.cpuLimit * 100)}` : ""}`), h("td", { class: "num" }, c.mb === undefined ? "" : `${size(c.mb)}${c.limitMb ? ` of ${c.limitMb}` : ""}`), [c.inBps, c.outBps].map((v) => h("td", { class: "num" }, v === null || v === undefined ? "" : flow(v))), h("td", { class: "num" }, c.gateway ? number(c.gateway.served) : ""),
            h("td", { class: `num ${c.restarts ? "level-warn" : ""}` }, c.restarts ? count(c.restarts, "time") : "never"))))))));
  });
}

function updateMore() {
  const driver = state.driver;
  if (!driver) return;
  const kinds = Object.entries(driver.kinds).sort((a, b) => b[1].calls - a[1].calls), most = Math.max(1, ...kinds.map(([, k]) => k.calls));
  const name = (part) => (state.hosts.flatMap((o) => o.gateways).find((g) => g.address.includes(part) || part.includes(g.address))?.name ?? part);
  show("more", [Math.floor(state.now / 10_000), state.coming.length], () => [
    h("div", { class: "sheet" }, h("h3", {}, "What is called"), h("p", { class: "muted" }, `${number(driver.apis)} APIs, since the driver started ${lasted(state.now - driver.since)} ago`),
      h("ul", { class: "rows" }, kinds.map(([kind, k]) => h("li", { class: "bar-row" }, h("span", {}, KINDS[kind] ?? kind), h("span", { class: k.failed ? "bad" : "" }, `${number(k.calls)}${k.failed ? `, ${number(k.failed)} failed` : ""}`), h("i", { part: `${(100 * k.calls) / most}%` }))))),
    h("div", { class: "sheet" }, h("h3", {}, "Planned interruptions"), h("p", { class: "muted" }, "Restarts every night, to see that calls survive them. What is lost then is counted apart."),
      h("ul", { class: "rows" }, state.coming.slice(0, 7).map((c) => h("li", {}, h("span", {}, `${c.what[0].toUpperCase()}${c.what.slice(1)}${c.gateway === "portal" ? "" : `, ${name(c.gateway)}`}`), h("span", {}, when(c.at)))))),
  ]);
}

// ---------------------------------------------------------------------------------------------------------- start

const RANGES = [[3, "Last 3 hours"], [24, "Last 24 hours"], [168, "Last 7 days"], [1440, "All"]];
function ranges() {
  $("ranges").replaceChildren(...RANGES.map(([n, text]) => h("button", { type: "button", "aria-pressed": String(n === hours), onclick: () => { hours = n; ranges(); void past(); } }, text)));
}

async function past() {
  try {
    const wanted = hours, answer = await fetch(`api/history?hours=${wanted}`);
    if (!answer.ok) throw new Error(`the console answered ${answer.status}`);
    const got = await answer.json();
    if (wanted !== hours) return;
    history = got;
    // A console that was just installed gets the record from the driver's machine in its first seconds.
    if (!got.windows.length && !got.failures.length) {
      setTimeout(past, 5000);
      $("charts").replaceChildren(h("p", { class: "sheet" }, "No results in this time yet. They come every five minutes."));
      return drawMachine();
    }
    drawResults(); drawFailures(); drawTested(); drawMachine();
  } catch (error) {
    if (!history) $("charts").replaceChildren(h("p", { class: "sheet" }, `The history cannot be read: ${error.message}. It is asked for again every minute.`));
  }
}

function told(now) {
  const first = !state;
  state = now;
  ahead = now.now - Date.now();
  updateTop(); updateMap(); updateNow(); drawMachine(); updateMore();
  layout();
  if (now.driver) travel(now.calls, now.driver.addresses);
}

ranges();
const events = new EventSource("api/events");
events.onmessage = (event) => { heardAt = Date.now(); told(JSON.parse(event.data)); };
let heardAt = Date.now();
setInterval(() => {
  if (Date.now() - heardAt < 12_000) return;
  // An old picture must not pass for the present one.
  $("lamp").dataset.level = "warn"; $("lamp").textContent = "!";
  $("headline").textContent = "The console does not answer; what you see is old";
  if (events.readyState === EventSource.CLOSED) location.reload();
}, 3000);
void past();
setInterval(() => document.hidden || void past(), 60_000);
document.addEventListener("visibilitychange", () => { trips = []; polls = []; if (!document.hidden) void past(); });
requestAnimationFrame(frame);
