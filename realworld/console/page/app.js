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

const still = matchMedia("(prefers-reduced-motion: reduce)");
const map = { stations: new Map(), gateways: new Map(), byAddress: new Map(), hosts: new Map(), driver: null, portal: null };

const meter = (name) => {
  const value = h("span"), row = h("div", { class: "meter" }, h("span", {}, name), value, h("i"));
  return { row, set(part, text, warn) { row.style.setProperty("--part", `${Math.min(100, Math.max(1, part))}%`); value.textContent = text; row.dataset.level = warn ? "warn" : "ok"; } };
};

function buildMap(hosts) {
  const board = $("board");
  board.style.setProperty("--others", String(Math.max(1, hosts.filter((host) => !host.driver).length)));
  for (const old of map.stations.values()) old.box.remove();
  map.stations.clear(); map.gateways.clear(); map.byAddress.clear(); map.hosts.clear();
  // The driver's machine on the left; the others in the order console.json has them.
  for (const host of [...hosts].sort((a, b) => Number(!!b.driver) - Number(!!a.driver))) {
    const meters = { cpu: meter("CPU"), mem: meter("Memory"), disk: meter("Disk") };
    const backends = h("div", { class: "node backends" }, h("b", {}, "Backends"), h("small", {}, ""));
    const nodes = host.gateways.map((g) => {
      const node = h("div", { class: "node", title: g.address }, h("b", {}, g.name), h("small", {}, ""));
      const entry = { node, host: host.id, backends, settings: g };
      map.gateways.set(g.name, entry);
      if (g.stage === "dev") map.byAddress.set(g.address, entry);
      map.hosts.set(new URL(g.address).hostname, host.id);
      return node;
    });
    if (host.backendsAt) map.hosts.set(host.backendsAt, host.id);
    const open = h("button", { type: "button", title: `Show ${host.id} in detail`, onclick: () => { choose(host.id); $("machines").scrollIntoView({ behavior: still.matches ? "auto" : "smooth" }); } }, h("b", {}, host.id), h("span", {}, host.where));
    const role = h("p", { class: "role" }, host.role);
    const guest = h("p", { class: "guest", hidden: true });
    const heavy = host.heavy !== undefined ? h("div", { class: "node heavy" }, h("b", {}, "Heavy load"), h("small", {}, "")) : null;
    let wires;
    if (host.driver) {
      map.driver = h("div", { class: "node driver" }, h("b", {}, "Test driver"), h("small", {}, ""));
      map.portal = h("div", { class: "node portal" }, h("b", {}, "Portal"), h("small", {}, "Owns every setting; the gateways ask it every 5 seconds"), h("div", { class: "change" }));
      wires = h("div", { class: "wires" }, backends, h("div", { class: "gateways" }, nodes), map.driver, map.portal);
    } else wires = h("div", { class: "wires" }, h("div", { class: "gateways" }, nodes.length ? nodes : h("p", { class: "role" }, "No gateway")), backends, heavy);
    const box = h("article", { class: `station ${host.driver ? "main" : "other"}`, "aria-label": host.id }, open, role, wires, guest, h("div", { class: "meters" }, meters.cpu.row, meters.mem.row, meters.disk.row));
    board.append(box);
    map.stations.set(host.id, { box, meters, backends, guest, heavy, gateways: host.gateways.map((g) => map.gateways.get(g.name)), driver: host.driver });
  }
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

function updateMap() {
  if (map.stations.size !== state.hosts.length) buildMap(state.hosts);
  for (const host of state.hosts) {
    const station = map.stations.get(host.id);
    const mine = state.problems.filter((p) => p.host === host.id && p.level !== "note");
    station.box.dataset.level = mine.some((p) => p.level === "bad") ? "bad" : mine.length ? "warn" : "ok";
    const load = host.host;
    if (load) {
      const mem = 100 * (1 - load.memFreeMb / load.memMb), disk = 100 * (1 - load.diskFreeGb / load.diskGb);
      station.meters.cpu.set(load.cpuPct ?? 0, load.cpuPct === null ? "" : `${Math.round(load.cpuPct)} %`, load.cpuPct > 90);
      station.meters.mem.set(mem, `${Math.round(mem)} %`, mem > 94);
      station.meters.disk.set(disk, `${Math.round(disk)} %`, disk > 94);
    }
    for (const { node, settings } of station.gateways) {
      const container = host.containers.find((c) => c.name === settings.container), look = container?.gateway;
      node.dataset.level = !container?.running || !look ? "bad" : look.stale || look.lastError ? "warn" : "ok";
      node.lastChild.textContent = !container?.running ? "stopped" : !look ? "no answer" : perSecond(settings.name, look) >= 0.05 ? `${rate(perSecond(settings.name, look))} calls/s` : settings.stage === "dev" ? "idle" : "only changes";
      polled(settings.name, host.id, look?.lastPollAt);
    }
    const origins = host.containers.filter((c) => /-rw-(origin|servers|misfits)-/.test(c.name));
    const up = origins.filter((c) => c.running).length;
    station.backends.dataset.level = up < origins.length ? "bad" : "ok";
    station.backends.lastChild.textContent = origins.length ? (up < origins.length ? `${up} of ${origins.length} run` : `${origins.length} run`) : "";
    if (station.heavy && host.heavy) {
      const { perSec, checked, failed, refused } = host.heavy;
      station.heavy.dataset.level = failed ? "warn" : "ok";
      station.heavy.title = `Its own driver on this machine, on APIs of its own. ${count(checked, "answer")} checked since it began, ${number(refused)} of them proper refusals.`;
      station.heavy.lastChild.textContent = `${number(perSec)} calls/s, ${number(checked)} checked, ${failed ? `${number(failed)} wrong` : "none wrong"}`;
    }
    station.guest.hidden = !host.app;
    if (host.app) {
      station.guest.dataset.ok = host.app.ok ? "yes" : "no";
      station.guest.textContent = host.app.ok ? `Belongs to ${host.app.name}, which answers in ${speed(host.app.ms)}` : `${host.app.name}, whose machine this is, does not answer`;
    }
  }
  const driver = state.driver;
  if (driver) {
    map.driver.dataset.level = driver.ageMs > 60_000 ? "bad" : "ok";
    map.driver.lastChild.textContent = `${rate(driver.perSec)} calls/s, each answer checked`;
    map.portal.lastChild.textContent = driver.changing ? `Now: ${CHANGES[driver.changing.action]?.[0] ?? driver.changing.action}` : "";
  }
}

// Everything that moves: calls out and back, and the polls. Positions are read from the layout, so it may be any width.
const canvas = $("traffic"), pen = canvas.getContext("2d");
let trips = [], pulses = [], lines = [], scars = [], laidOut = 0;
const lastPolls = new Map();

function polled(gateway, host, at) {
  if (!at || lastPolls.get(gateway) === at) return;
  const known = lastPolls.has(gateway);
  lastPolls.set(gateway, at);
  if (known && !document.hidden) pulses.push({ host, from: performance.now() + Math.random() * 1500 });
}

/** The point at `t` of a curve, moved `side` pixels off it: calls keep to one side out and to the other back. */
function along(c, t, side) {
  const u = 1 - t;
  const x = u * u * u * c[0] + 3 * u * u * t * c[2] + 3 * u * t * t * c[4] + t * t * t * c[6];
  const y = u * u * u * c[1] + 3 * u * u * t * c[3] + 3 * u * t * t * c[5] + t * t * t * c[7];
  const dx = 3 * u * u * (c[2] - c[0]) + 6 * u * t * (c[4] - c[2]) + 3 * t * t * (c[6] - c[4]);
  const dy = 3 * u * u * (c[3] - c[1]) + 6 * u * t * (c[5] - c[3]) + 3 * t * t * (c[7] - c[5]);
  const length = Math.hypot(dx, dy) || 1;
  return [x - (dy / length) * side, y + (dx / length) * side];
}

function layout() {
  const board = $("board"), frame = board.getBoundingClientRect(), dpr = devicePixelRatio || 1;
  if (canvas.width !== Math.round(frame.width * dpr) || canvas.height !== Math.round(frame.height * dpr)) { canvas.width = Math.round(frame.width * dpr); canvas.height = Math.round(frame.height * dpr); }
  pen.setTransform(dpr, 0, 0, dpr, 0, 0);
  const at = (node) => { const r = node.getBoundingClientRect(); return { l: r.left - frame.left, r: r.right - frame.left, t: r.top - frame.top, b: r.bottom - frame.top, x: (r.left + r.right) / 2 - frame.left, y: (r.top + r.bottom) / 2 - frame.top }; };
  lines = [];
  if (!map.driver) return;
  const driver = at(map.driver), portal = at(map.portal), main = at(map.driver.closest(".station"));
  // In one column the lines run down the margin, from under the driver's machine.
  const narrow = [...map.stations.values()].some((st) => !st.driver && at(st.box).t > at(map.driver).b + 40 && at(st.box).l < driver.l);
  let lane = 0;
  const lanes = [...map.stations.values()].filter((st) => !st.driver).flatMap((st) => st.gateways).filter((g) => g.settings.stage === "dev").length;
  for (const station of map.stations.values()) {
    const behind = at(station.backends);
    for (const g of station.gateways) {
      const node = at(g.node);
      g.toBackend = station.driver ? [node.l, node.y, node.l - 14, node.y, behind.r + 14, behind.y, behind.r, behind.y] : [node.r, node.y, node.r + 26, node.y, behind.l - 26, behind.y, behind.l, behind.y];
      lines.push({ curve: g.toBackend });
      // To the backends of another machine: drawn only while a call is on its way there, as all of them at once would hide the rest.
      g.toOthers = new Map();
      for (const [id, other] of map.stations) {
        if (other === station) continue;
        const far = at(other.backends);
        g.toOthers.set(id, station.driver ? [node.x, node.t, node.x, node.t - 46, far.l - 60, far.y, far.l, far.y] : [node.r, node.y, far.r + 34, node.y, far.r + 34, far.y, far.r, far.y]);
      }
      if (g.settings.stage !== "dev") { g.toGateway = null; continue; }
      if (station.driver) g.toGateway = [driver.l, node.y, driver.l - 14, node.y, node.r + 14, node.y, node.r, node.y];
      else if (narrow) g.toGateway = [8, main.b, 8, node.y - 30, 4, node.y, node.l, node.y];
      else { const y = driver.t + 14 + (driver.b - driver.t - 28) * ((lane++ + 0.5) / lanes); const mid = (node.l - driver.r) / 2; g.toGateway = [driver.r, y, driver.r + mid, y, node.l - mid, node.y, node.l, node.y]; }
      lines.push({ curve: g.toGateway });
    }
    // Only gateways ask the portal for anything.
    if (!station.gateways.length) { station.toPortal = null; continue; }
    const box = at(station.box);
    if (station.driver) station.toPortal = [at(station.gateways[0].node).x, at(station.gateways[0].node).b, at(station.gateways[0].node).x, at(station.gateways[0].node).b + 12, at(station.gateways[0].node).x, portal.t - 12, at(station.gateways[0].node).x, portal.t];
    else if (narrow) station.toPortal = [box.l, box.b - 16, 10, box.b - 16, 15, box.b - 60, 15, main.b];
    else { const mid = (box.l - portal.r) / 2, y = box.b - 14; station.toPortal = [box.l, y, box.l - mid, y, portal.r + mid, portal.y, portal.r, portal.y]; }
    lines.push({ curve: station.toPortal, dashed: true });
  }
}

function travel(calls, addresses) {
  if (still.matches || document.hidden) return;
  const now = performance.now(), serverNow = Date.now() + ahead;
  for (const [, at, ms, address, edge, outcome, , , backend] of calls) {
    const gateway = map.byAddress.get(addresses[address]);
    if (!gateway?.toGateway || trips.length > 300) continue;
    const hold = Math.min(ms, 2500);
    // Shown ten seconds late, so calls that arrive in handfuls still leave one by one.
    trips.push({ gateway, edge, to: backend && map.hosts.get(backend), outcome, hold, from: Math.max(now + Math.random() * 900, now + (at + ms - hold + 10_000 - serverNow)) });
  }
}

const OUT = 900, NEAR = 320, FAR = 800;
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const colours = { track: css("--track"), call: css("--call"), edge: css("--edge"), fail: css("--fail"), amber: css("--amber"), poll: css("--panel-soft") };
const ease = (t) => t * t * (3 - 2 * t);

function mark(x, y, trip, over) {
  if (over && trip.outcome === "failed") {
    pen.strokeStyle = colours.fail; pen.lineWidth = 3; pen.beginPath();
    pen.moveTo(x - 5, y - 5); pen.lineTo(x + 5, y + 5); pen.moveTo(x + 5, y - 5); pen.lineTo(x - 5, y + 5); pen.stroke();
    return;
  }
  pen.fillStyle = over && trip.outcome !== "ok" ? colours.amber : trip.edge ? colours.edge : colours.call;
  pen.beginPath();
  if (trip.edge) { pen.moveTo(x, y - 5); pen.lineTo(x + 5, y); pen.lineTo(x, y + 5); pen.lineTo(x - 5, y); } else pen.arc(x, y, 3.6, 0, 7);
  pen.fill();
}

function frame(now) {
  requestAnimationFrame(frame);
  if (document.hidden || !state) return;
  // The layout is read twice a second, not at every picture.
  if (now - laidOut > 500) { laidOut = now; layout(); }
  pen.clearRect(0, 0, canvas.width, canvas.height);
  pen.lineWidth = 1.5; pen.strokeStyle = colours.track;
  for (const { curve: c, dashed } of lines) {
    pen.setLineDash(dashed ? [3, 6] : []);
    pen.beginPath(); pen.moveTo(c[0], c[1]); pen.bezierCurveTo(c[2], c[3], c[4], c[5], c[6], c[7]); pen.stroke();
  }
  pen.setLineDash([]);
  pulses = pulses.filter((p) => {
    const t = (now - p.from) / 1100, curve = map.stations.get(p.host)?.toPortal;
    if (t < 0) return true;
    if (t >= 1 || !curve) return false;
    const [x, y] = along(curve, ease(t), 0);
    pen.fillStyle = colours.poll; pen.beginPath(); pen.arc(x, y, 2.4, 0, 7); pen.fill();
    return true;
  });
  trips = trips.filter((trip) => {
    let t = now - trip.from;
    if (t < 0) return true;
    const { toGateway, toOthers } = trip.gateway, far = trip.to && toOthers?.get(trip.to);
    const toBackend = far || trip.gateway.toBackend, ON = far ? FAR : NEAR;
    if (!toGateway) return false;
    if (far && t >= OUT && t < OUT + ON + trip.hold + ON) { pen.strokeStyle = colours.track; pen.lineWidth = 1.5; pen.beginPath(); pen.moveTo(far[0], far[1]); pen.bezierCurveTo(...far.slice(2)); pen.stroke(); }
    if (t < OUT) { mark(...along(toGateway, ease(t / OUT), -3), trip); return true; }
    if ((t -= OUT) < ON) { mark(...along(toBackend, t / ON, -3), trip); return true; }
    if ((t -= ON) < trip.hold) return true;
    if ((t -= trip.hold) < ON) { mark(...along(toBackend, 1 - t / ON, 3), trip, true); return true; }
    if ((t -= ON) < OUT) { mark(...along(toGateway, 1 - ease(t / OUT), 3), trip, true); return true; }
    if (trip.outcome === "failed") scars.push({ gateway: trip.gateway, from: now });
    return false;
  });
  // Where one failed stays marked for half a minute.
  scars = scars.filter(({ gateway, from }) => {
    if (now - from > 30_000 || !gateway.toGateway) return false;
    const [, , , , , , x, y] = gateway.toGateway;
    pen.strokeStyle = colours.fail; pen.lineWidth = 2; pen.beginPath(); pen.arc(x, y, 9, 0, 7); pen.stroke();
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
  if (driver) $("motion").textContent = still.matches ? "Movement is off, as your system asks." : "Each dot is one real call, about ten seconds after it was made. Most go on to a backend on another machine.";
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
    return wrong.length ? [h("span", { class: "level-bad" }, `Wrong answers in ${number(wrong.length)}: `), wrong.flatMap((c, i) => [i ? ", " : "", h("a", { href: `#${c.id}` }, c.name)])] : of.some(([g]) => g.cases.some((c) => c.n)) ? ["Every answer was the right one."] : [];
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
        h("div", { class: "sheet scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["Container", "State", "CPU", "Memory", "Calls served", "Restarted by itself"].map((t, i) => h("th", { class: i > 1 ? "num" : "" }, t)))),
          h("tbody", {}, host.containers.map((c) => h("tr", {}, h("td", {}, c.name.replace(/^apim(-guest)?-|-1$/g, "")), h("td", { class: c.running ? "" : "level-bad" }, c.running ? `up ${lasted(state.now - Date.parse(c.started))}` : "stopped"),
            h("td", { class: "num" }, c.cpu === null || c.cpu === undefined ? "" : `${(c.cpu * 100).toFixed(1)} %${c.cpuLimit ? ` of ${Math.round(c.cpuLimit * 100)}` : ""}`), h("td", { class: "num" }, c.mb === undefined ? "" : `${size(c.mb)}${c.limitMb ? ` of ${c.limitMb}` : ""}`), h("td", { class: "num" }, c.gateway ? number(c.gateway.served) : ""),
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
  if (first) layout();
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
document.addEventListener("visibilitychange", () => { trips = []; pulses = []; if (!document.hidden) void past(); });
requestAnimationFrame(frame);
