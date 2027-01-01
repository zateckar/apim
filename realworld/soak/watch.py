#!/usr/bin/env python3
"""One look at this host of the soak, every ten minutes: what each container holds, and what is wrong.

Written to .secrets/rw/watch: samples.jsonl keeps the looks (thirty days), watch.json the last one with its alarms,
which the second host's NGINX serves as /watch.json, so rw-soak-status on the first shows both. An alarm is a line of
text; there is none for a restart or a loss that was planned.
"""
import datetime as dt, glob, http.client, json, os, re, shutil, ssl, statistics, subprocess, sys, urllib.request

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
LAB = f"{ROOT}/.secrets/rw"
OUT = f"{LAB}/watch"
PROJECT = os.environ.get("RW_PROJECT", "apim")
ENGINE = shutil.which("podman") or shutil.which("docker")
MB = 1 << 20
HOUR = 3600


def run(*args, timeout=20):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout).stdout


def read(path, default=""):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return default


def epoch(text):
    return dt.datetime.fromisoformat(re.sub(r"(\.\d{1,6})\d*", r"\1", text).replace("Z", "+00:00")).timestamp()


def health(state):
    """A gateway's own /healthz, asked at its address in the container network: its image has nothing to ask with."""
    at = next((n["IPAddress"] for n in state["NetworkSettings"]["Networks"].values() if n.get("IPAddress")), None)
    for scheme in ("http", "https") if at else ():
        try:
            # Its certificate has another name, and the answer says nothing that has to be kept from anybody here.
            with urllib.request.urlopen(f"{scheme}://{at}:8081/healthz", timeout=5, context=ssl._create_unverified_context()) as answer:
                return json.load(answer)
        # Asked in plain HTTP, one with its own TLS listener answers what is no HTTP at all.
        except (OSError, ValueError, http.client.HTTPException):
            pass
    return None


def container(name):
    state = json.loads(run(ENGINE, "inspect", name))[0]
    pid = state["State"]["Pid"]
    group = "/sys/fs/cgroup" + read(f"/proc/{pid}/cgroup").strip().split("::")[-1]
    # Podman may put the processes one level down.
    pids = [p for f in glob.glob(f"{group}/**/cgroup.procs", recursive=True) for p in read(f).split()]
    anon = re.search(r"^anon (\d+)", read(f"{group}/memory.stat"), re.M)
    fds = 0
    for p in pids:
        try:
            fds += len(os.listdir(f"/proc/{p}/fd"))
        except OSError:
            pass
    look = {"started": epoch(state["State"]["StartedAt"]), "running": state["State"]["Running"], "restarts": state.get("RestartCount", 0),
            "mb": round(int(anon.group(1)) / MB, 1) if anon else None, "fds": fds}
    if "/data-plane:" in state["Config"]["Image"]:
        h = health(state)
        look["gateway"] = h and {"stale": h["stale"], "lastError": h["lastError"], "inFlight": h["process"]["inFlight"], "peak": h["process"]["peakInFlight"],
                                 "served": h["process"]["served"], "streams": h["streams"]["open"], "reserved": h["validationBufferUsage"]["reservedBytes"],
                                 "logErrors": h["accessLog"]["errors"], "cacheWriteFailed": h["cacheWriteFailed"], "unsupported": h.get("unsupportedRoutes", 0),
                                 "digest": h["configDigest"][7:19]}
    return look


def grown(samples, name, key, now, slack):
    """A container that holds half as much again as it did in its second to seventh hour, by medians six hours long."""
    mine = [(s["t"], s["containers"][name]) for s in samples if name in s["containers"]]
    started = mine[-1][1]["started"]
    mine = [(t, c[key]) for t, c in mine if c["started"] == started and c.get(key) is not None]
    first = [v for t, v in mine if HOUR <= t - started <= 7 * HOUR]
    last = [v for t, v in mine if t > now - 6 * HOUR]
    if now - started < 14 * HOUR or len(first) < 12 or len(last) < 12:
        return None
    was, is_ = statistics.median(first), statistics.median(last)
    return (was, is_) if is_ > was * 1.5 + slack else None


def driver(now, file, who):
    """A load driver's own lines, where one runs: the soak's, and the heavy load's (heavy.sh)."""
    path = f"{LAB}/{file}"
    if not os.path.exists(path):
        return []
    lines = [json.loads(l) for l in (read(path + ".1") + read(path)).splitlines()[-600:] if l.startswith("{")]
    if not lines:
        return []
    alarms, last = [], lines[-1]
    if now - epoch(last["at"]) > 15 * 60:
        alarms.append(f"{who} has written nothing since {last['at'][:16]}")
    recent = [l for l in lines if now - epoch(l["at"]) < 24 * HOUR]
    lost = sum(l["fail"] + l["errors"] + len(l["notOnce"]) for l in recent)
    if lost:
        alarms.append(f"{lost} calls of {who} failed in the last 24 hours")
    broken = sum(l["edge"].get("windowFailed", 0) for l in recent if l.get("edge"))
    if broken:
        alarms.append(f"{broken} edge cases failed in the last 24 hours")
    speeds = [(epoch(l["at"]), l["plainP95"]) for l in lines if l.get("plainP95")]
    was = [v for t, v in speeds if t < now - 6 * HOUR]
    is_ = [v for t, v in speeds if t > now - 2 * HOUR]
    if len(was) > 48 and len(is_) > 12 and statistics.median(is_) > 2 * statistics.median(was) + 100:
        alarms.append(f"plain calls of {who} take {statistics.median(is_):.0f} ms at the 95th percentile, {statistics.median(was):.0f} ms before")
    return alarms


def main():
    os.makedirs(OUT, exist_ok=True)
    now = dt.datetime.now(dt.timezone.utc).timestamp()
    # Compose on podman leaves a replaced container the name "<old id>_apim-gateway-1".
    names = {re.sub(r"^[0-9a-f]{12}_", "", n): n for n in run(ENGINE, "ps", "-a", "--format", "{{.Names}}").split()}
    look = {"t": round(now), "containers": {n: container(full) for n, full in names.items() if n.startswith(f"{PROJECT}-") or n in ("rw-soak", "rw-heavy", "rw-browser")}, "diskPct": round(100 * (1 - shutil.disk_usage("/").free / shutil.disk_usage("/").total), 1)}

    path = f"{OUT}/samples.jsonl"
    samples = [json.loads(l) for l in read(path).splitlines() if l.startswith("{")]
    kept = [s for s in samples if s["t"] > now - 30 * 24 * HOUR] + [look]
    if len(kept) > len(samples):
        with open(path, "a") as f:
            f.write(json.dumps(look) + "\n")
    else:
        with open(path + ".new", "w") as f:
            f.writelines(json.dumps(s) + "\n" for s in kept)
        os.replace(path + ".new", path)
    samples = kept

    alarms = []
    night = dt.datetime.now(dt.timezone.utc).strftime("%H:%M")
    quiet = "02:00" <= night <= "03:20"
    for n, c in look["containers"].items():
        if not c["running"]:
            if not quiet:
                alarms.append(f"{n} is not running")
            continue
        if c["restarts"]:
            alarms.append(f"{n} ended by itself and was started again, {c['restarts']} times since it was created")
        # A browser is as large as the page that is open in it, and is started anew for each change (churn.ts).
        # rw-origin-a remembers its last calls for the audit, which is 300-370 MB when full, days later at a light load.
        for key, slack, unit in () if n == "rw-browser" else (("mb", 400 if n.endswith("rw-origin-a-1") else 40, "MB"), ("fds", 60, "open files")):
            if more := grown(samples, n, key, now, slack):
                alarms.append(f"{n} holds {more[1]:.0f} {unit}, {more[0]:.0f} in its first hours")
        if "gateway" not in c or quiet:
            continue
        g = c["gateway"]
        if g is None:
            alarms.append(f"{n} does not answer /healthz")
            continue
        if g["stale"] or g["lastError"]:
            alarms.append(f"{n} does not follow the portal: {g['lastError'] or 'its configuration is stale'}")
        if g["cacheWriteFailed"] or g["logErrors"] or g["unsupported"]:
            alarms.append(f"{n}: cacheWriteFailed={g['cacheWriteFailed']} accessLog.errors={g['logErrors']} unsupportedRoutes={g['unsupported']}")
        before = [s["containers"].get(n, {}).get("gateway") for s in samples[-3:]]
        if len(before) == 3 and all(b and b["inFlight"] == 0 and b["reserved"] for b in before):
            alarms.append(f"{n} is idle and still holds {g['reserved']} bytes of its body budget")
    if look["diskPct"] > 94:
        alarms.append(f"the disk is {look['diskPct']} % full")
    left = run("openssl", "x509", "-in", f"{LAB}/tls/tls.crt", "-noout", "-enddate").strip().split("=")[-1]
    if left and dt.datetime.strptime(left, "%b %d %H:%M:%S %Y %Z").timestamp() < now + 14 * 24 * HOUR:
        alarms.append(f"the certificate of the ingress ends {left}")
    daily = json.loads(read(f"{OUT}/daily.json") or "null")
    if daily:
        if now - epoch(daily["at"]) > 27 * HOUR:
            alarms.append(f"the daily checks last ran {daily['at'][:16]}")
        alarms += [f"{lines} lines of {n}'s log hold a secret" for n, lines in daily["secrets"].items() if lines]
        if daily["restore"] and not daily["restore"]["ok"]:
            alarms.append(f"the newest backup does not restore: {daily['restore']['error']}")
    alarms += driver(now, "soak.jsonl", "the driver") + driver(now, "heavy.jsonl", "the heavy driver")
    with open(f"{OUT}/watch.new", "w") as f:
        json.dump({"host": os.uname().nodename, "at": dt.datetime.now(dt.timezone.utc).isoformat()[:19] + "Z", "alarms": alarms, "daily": daily, **look}, f)
    os.chmod(f"{OUT}/watch.new", 0o644)
    os.replace(f"{OUT}/watch.new", f"{OUT}/watch.json")
    print("\n".join(alarms) or "no alarm")


main()
