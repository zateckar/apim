#!/usr/bin/env python3
"""What this host of the soak is doing, every few seconds, for the console (server.ts).

Written to .secrets/rw/watch/live.json. The host's own NGINX serves it as /live.json to a caller with a certificate of
the estate's CA. A heavy driver's report (soak/heavy.sh) is in it. The host of the driver has another ingress, so there the report is sent instead: "push" in
.secrets/rw/agent.json. It then carries the driver's own report and the lines of soak.jsonl the console does not have yet.

agent.json, every key optional:
  { "every": 5,
    "push": "https://…/console/report", "cert": "…pem", "key": "…key",
    "app": { "name": "…", "url": "http://127.0.0.1:3000/", "expect": [200, 302], "containers": ["name", …] } }

`app` is what the host is really for, where the gateway is a guest: it is asked for one page a minute, and nothing else.
The engine's API is only ever read. Only the standard library: the hosts have no other.
"""
import http.client, json, os, re, shutil, socket, ssl, sys, time, urllib.parse

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
LAB = os.environ.get("RW_LAB", f"{ROOT}/.secrets/rw")
OUT = f"{LAB}/watch"
MB = 1 << 20
SOCKETS = ("/run/podman/podman.sock", "/var/run/docker.sock")
# Where a backend says how many calls it has taken, and whether asking is one of them (origin.ts, bulk.ts, servers.ts).
COUNTS = {"rw-origin-a": ("19083/__stats", 1), "rw-origin-b": ("19083/__stats", 1), "rw-origin-bulk": ("19089/", 0), "rw-servers": ("20040/__stats", 1), "rw-misfits": ("20140/", 0)}
ANY = ssl.create_default_context()
ANY.check_hostname, ANY.verify_mode = False, ssl.CERT_NONE


def read(path, default=""):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return default


def load(path, default=None):
    try:
        return json.loads(read(path))
    except ValueError:
        return default


class Engine(http.client.HTTPConnection):
    """Docker's API on its socket; podman speaks it too. Asked with no version: Docker 29 refuses the old ones, podman knows no new ones."""

    def __init__(self, path):
        super().__init__("engine", timeout=10)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)

    @classmethod
    def get(cls, path):
        engine = cls(next(s for s in SOCKETS if os.path.exists(s)))
        try:
            engine.request("GET", path)
            return json.loads(engine.getresponse().read())
        finally:
            engine.close()


def fetch(url, timeout=3):
    """Status, body and milliseconds; whose certificate it is does not matter on this host's own addresses."""
    to = urllib.parse.urlsplit(url)
    client = http.client.HTTPSConnection(to.hostname, to.port, timeout=timeout, context=ANY) if to.scheme == "https" else http.client.HTTPConnection(to.hostname, to.port, timeout=timeout)
    began = time.monotonic()
    try:
        client.request("GET", to.path or "/", headers={"user-agent": "rw-console-agent"})
        answer = client.getresponse()
        return answer.status, answer.read(1 << 20), round((time.monotonic() - began) * 1000, 1)
    finally:
        client.close()


class Rates:
    """What counters grew by, a second."""

    def __init__(self):
        self.was = {}

    def of(self, key, value, now):
        before = self.was.get(key)
        self.was[key] = (now, value)
        # A counter that starts again was reset with what it counts.
        return max(0.0, (value - before[1]) / (now - before[0])) if before and now > before[0] and value >= before[1] else None


class Minute:
    """The same over the last minute: a body of 20 MB, or a call every few seconds, is no speed by itself."""

    def __init__(self):
        self.seen = {}

    def of(self, key, value, now):
        seen = self.seen.setdefault(key, [])
        if seen and value < seen[-1][1]:
            seen.clear()
        seen.append((now, value))
        while len(seen) > 2 and seen[0][0] < now - 60:
            seen.pop(0)
        return (value - seen[0][1]) / (now - seen[0][0]) if now > seen[0][0] else None


rates, minute = Rates(), Minute()


def host(now):
    cpu = [int(v) for v in read("/proc/stat").split("\n", 1)[0].split()[1:9]]
    busy = rates.of("busy", sum(cpu) - cpu[3] - cpu[4], now)
    total = rates.of("total", sum(cpu), now)
    stolen = rates.of("steal", cpu[7], now)
    memory = {k: int(v) >> 10 for k, v in re.findall(r"^(\w+):\s+(\d+)", read("/proc/meminfo"), re.M)}
    disk = shutil.disk_usage("/")
    device = next((l.split()[0] for l in read("/proc/net/route").splitlines()[1:] if l.split()[1] == "00000000"), "eth0")
    net = re.search(rf"^\s*{re.escape(device)}:\s*(.+)$", read("/proc/net/dev"), re.M)
    net = [int(v) for v in net.group(1).split()] if net else [0] * 16
    return {
        "cpus": os.cpu_count(), "cpuPct": round(100 * busy / total, 1) if busy is not None and total else None, "stealPct": round(100 * stolen / total, 1) if stolen is not None and total else None,
        "load": [float(v) for v in read("/proc/loadavg").split()[:3]], "uptimeSec": round(float(read("/proc/uptime", "0").split()[0])),
        "memMb": memory.get("MemTotal", 0), "memFreeMb": memory.get("MemAvailable", 0), "swapMb": memory.get("SwapTotal", 0) - memory.get("SwapFree", 0),
        "diskGb": round(disk.total / 2**30, 1), "diskFreeGb": round(disk.free / 2**30, 1),
        "inBps": round(rates.of("in", net[0], now) or 0), "outBps": round(rates.of("out", net[8], now) or 0),
    }


class Containers:
    """The estate's own containers. The engine is asked once a minute, or when one is gone; the rest is read from the cgroups."""

    def __init__(self, project, app):
        self.mine = re.compile(rf"^({re.escape(project)}-.+|rw-soak|rw-heavy|rw-console)$")
        self.apps = app.get("containers", []) if app else []
        self.known, self.others, self.at, self.asked = [], [], 0.0, {}

    def ask(self):
        known, others = [], []
        for c in Engine.get("/containers/json?all=1"):
            # Compose on podman leaves a replaced container the name "<old id>_apim-gateway-1".
            name = re.sub(r"^[0-9a-f]{12}_", "", c["Names"][0].lstrip("/"))
            if not self.mine.match(name) and name not in self.apps:
                continue
            state = Engine.get(f"/containers/{c['Id']}/json")
            entry = {"name": name, "image": state["Config"]["Image"], "running": state["State"]["Running"], "started": state["State"]["StartedAt"], "restarts": state.get("RestartCount", 0)}
            if name in self.apps:
                others.append({k: entry[k] for k in ("name", "running", "started", "restarts")})
                continue
            pid = state["State"]["Pid"]
            entry["pid"] = pid
            entry["group"] = "/sys/fs/cgroup" + read(f"/proc/{pid}/cgroup").strip().split("::")[-1] if pid else None
            limits = state["HostConfig"]
            entry["limitMb"] = round(limits["Memory"] / MB) if limits.get("Memory") else None
            entry["cpuLimit"] = limits["NanoCpus"] / 1e9 if limits.get("NanoCpus") else None
            # Podman gives one that shares another's network that one's address; docker gives it none.
            shares = (limits.get("NetworkMode") or "").startswith("container:")
            entry["address"] = None if shares else next((n["IPAddress"] for n in (state["NetworkSettings"].get("Networks") or {}).values() if n.get("IPAddress")), None)
            known.append(entry)
        self.known, self.others = known, others

    def look(self, now):
        # A second's grace: a container that is being replaced would have the engine asked at every turn.
        gone = any(c["running"] and c["group"] and not os.path.exists(c["group"]) for c in self.known)
        if now - self.at > (10 if gone else 60):
            self.at = now
            self.ask()
        return [self.one(c, now) for c in self.known]

    def one(self, c, now):
        look = {k: c[k] for k in ("name", "image", "running", "started", "restarts", "limitMb", "cpuLimit")}
        if not c["running"] or not c["group"]:
            return look
        stat = dict(re.findall(r"^(\w+) (\d+)", read(f"{c['group']}/memory.stat"), re.M))
        used = int(read(f"{c['group']}/memory.current", "0") or 0) - int(stat.get("inactive_file", 0))
        look["mb"] = round(used / MB, 1)
        spent = re.search(r"^usage_usec (\d+)", read(f"{c['group']}/cpu.stat"), re.M)
        cores = rates.of(f"cpu {c['pid']}", int(spent.group(1)), now) if spent else None
        look["cpu"] = round(cores / 1e6, 3) if cores is not None else None
        # One without an address of its own shares the network of another, which tells for both.
        if not c["address"]:
            return look
        net = [[int(v) for v in line.split(":", 1)[1].split()] for line in read(f"/proc/{c['pid']}/net/dev").splitlines()[2:] if not line.strip().startswith("lo:")]
        for key, column in (("inBps", 0), ("outBps", 8)):
            speed = minute.of(f"{key} {c['pid']}", sum(n[column] for n in net), now) if net else None
            look[key] = round(speed) if speed is not None else None
        if "/data-plane:" in c["image"]:
            look["gateway"] = self.gateway(c, now)
        elif service := next((s for s in COUNTS if c["name"].endswith(f"-{s}-1")), None):
            look["perSec"] = self.calls(c, now, *COUNTS[service])
        return look

    def calls(self, c, now, where, counted):
        """Calls a second of one backend, less the agent's own questions."""
        try:
            status, body, _ = fetch(f"http://{c['address']}:{where}")
            # NGINX says it in words: accepted, handled and requests are the three numbers in a row.
            told = re.search(rb'"requests": ?(\d+)|^ \d+ \d+ (\d+)', body, re.M) if status == 200 else None
        except (OSError, http.client.HTTPException):
            told = None
        if not told:
            return None
        asked = self.asked[c["pid"]] = self.asked.get(c["pid"], 0) + counted
        speed = minute.of(f"calls {c['pid']}", int(told[1] or told[2]) - asked, now)
        return round(speed, 2) if speed is not None else None

    def gateway(self, c, now):
        for scheme in (c.get("scheme"),) if c.get("scheme") else ("http", "https"):
            try:
                status, body, ms = fetch(f"{scheme}://{c['address']}:8081/healthz")
                h = json.loads(body)
            except (OSError, ValueError, http.client.HTTPException):
                continue
            c["scheme"] = scheme
            p = h["process"]
            rps = rates.of(f"served {c['pid']}", p["served"], now)
            return {"ms": ms, "stale": h["stale"], "lastError": h["lastError"], "lastPollAt": h.get("lastPollAt"), "digest": (h.get("configDigest") or "")[7:19],
                    "served": p["served"], "rps": round(rps, 2) if rps is not None else None, "inFlight": p["inFlight"], "peak": p["peakInFlight"], "streams": h["streams"]["open"], "upstreamFailures": h.get("upstreamFailures")}
        return None


class App:
    def __init__(self, settings):
        self.settings, self.at, self.last = settings, 0.0, None

    def look(self, now, containers):
        if not self.settings:
            return None
        if now - self.at > 60:
            self.at = now
            seen = {"name": self.settings["name"], "at": round(time.time() * 1000)}
            try:
                status, _, ms = fetch(self.settings["url"], 10)
                seen |= {"status": status, "ms": ms, "ok": status in self.settings["expect"] if self.settings.get("expect") else status < 500}
            except (OSError, http.client.HTTPException) as error:
                seen |= {"status": None, "ok": False, "error": f"{type(error).__name__}: {error}"[:200]}
            self.last = seen
        return {**self.last, "containers": containers.others}


class Push:
    """One connection kept open to the console; it answers with the time of the newest line of the soak it has."""

    def __init__(self, settings):
        self.to = urllib.parse.urlsplit(settings["push"])
        self.tls = ssl.create_default_context(cafile=f"{LAB}/pki/ca.pem")
        self.tls.load_cert_chain(settings["cert"], settings["key"])
        self.client, self.have, self.seen = None, None, None

    def lines(self):
        """What the console lacks, oldest first and a few hundred at a time; the file is read only when it grew."""
        path = f"{LAB}/soak.jsonl"
        size = os.stat(path).st_size if os.path.exists(path) else 0
        if self.have is None or self.seen == (size, self.have):
            return []
        new = []
        for name in (path + ".1", path):
            if not os.path.exists(name):
                continue
            with open(name) as f:
                for line in f:
                    if line.startswith('{"at":') and line.endswith("\n") and line[7:31] > self.have and len(new) < 200:
                        new.append(line)
        self.seen = None if new else (size, self.have)
        return new

    def send(self, look):
        body = json.dumps({**look, "windows": [json.loads(l) for l in self.lines()]}).encode()
        try:
            if not self.client:
                self.client = http.client.HTTPSConnection(self.to.hostname, self.to.port, timeout=10, context=self.tls)
            self.client.request("POST", self.to.path, body, {"content-type": "application/json"})
            answer = self.client.getresponse()
            text = answer.read()
            if answer.status != 200:
                raise OSError(f"the console answered {answer.status}")
            self.have = json.loads(text)["have"]
            return None
        except (OSError, ValueError, KeyError, http.client.HTTPException) as error:
            if self.client:
                self.client.close()
            self.client = None
            return f"{type(error).__name__}: {error}"


def main():
    settings = load(f"{LAB}/agent.json", {})
    every = settings.get("every", 5)
    os.makedirs(OUT, exist_ok=True)
    containers, app = Containers(os.environ.get("RW_PROJECT", "apim"), settings.get("app")), App(settings.get("app"))
    push = Push(settings) if settings.get("push") else None
    said = None
    while True:
        now = time.monotonic()
        look, wrong = {"at": round(time.time() * 1000), "every": every, "host": host(now)}, None
        try:
            look["containers"] = containers.look(now)
        except (OSError, ValueError, KeyError, StopIteration, http.client.HTTPException) as error:
            look["containers"], wrong = [], f"the container engine: {type(error).__name__}: {error}"
        look["app"] = app.look(now, containers)
        if watch := load(f"{OUT}/watch.json"):
            look["watch"] = {"at": watch["at"], "alarms": watch["alarms"], "daily": watch.get("daily")}
        look["error"] = wrong
        look["driver"] = load(f"{LAB}/live.json")
        look["heavy"] = load(f"{LAB}/heavy-live.json")
        if push:
            look["planned"] = load(f"{LAB}/planned.json", [])
            wrong = push.send(look) or wrong
        else:
            with open(f"{OUT}/live.new", "w") as f:
                json.dump(look, f)
            os.chmod(f"{OUT}/live.new", 0o644)
            os.replace(f"{OUT}/live.new", f"{OUT}/live.json")
        # Once for each trouble, and once when it is over.
        if wrong != said:
            print(wrong or "reporting", flush=True)
            said = wrong
        time.sleep(max(0.5, every - (time.monotonic() - now)))


if __name__ == "__main__":
    sys.exit(main())
