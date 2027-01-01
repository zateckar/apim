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
UNITS = "/etc/systemd/system/multi-user.target.wants"


def run(*args, timeout=20):
    """What a command said. One that failed is an error: its empty answer read as a host with nothing wrong (review 2027-01-01)."""
    done = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if done.returncode:
        raise OSError(f"{os.path.basename(args[0])} {args[1]} ended with {done.returncode}: {done.stderr.strip()[-200:]}")
    return done.stdout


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
        # One that has just started answers before it has a configuration, and has no digest; the access log may be off.
        look["gateway"] = h and {"stale": h["stale"], "lastError": h["lastError"], "inFlight": h["process"]["inFlight"], "peak": h["process"]["peakInFlight"],
                                 "served": h["process"]["served"], "streams": h["streams"]["open"], "reserved": h["validationBufferUsage"]["reservedBytes"],
                                 "logErrors": (h.get("accessLog") or {}).get("errors", 0), "cacheWriteFailed": h["cacheWriteFailed"], "unsupported": h.get("unsupportedRoutes", 0),
                                 "digest": h["configDigest"][7:19] if h.get("configDigest") else None}
    return look


def required():
    """The containers this host has to have: every service of the project compose-estate.sh wrote here, and the drivers whose unit is enabled."""
    portal, second = f"{LAB}/estate.yml", f"{LAB}/gateways.yml"
    services = read(second if os.environ.get("RW_GATEWAYS") or not os.path.exists(portal) else portal).partition("services:\n")[2]
    services = re.split(r"^\S", services, maxsplit=1, flags=re.M)[0]
    names = {f"{PROJECT}-{s}-1" for s in re.findall(r"^  ([a-z0-9-]+):\s*$", services, re.M)}
    # `systemctl disable` is how a driver is left out.
    for unit, containers in {"rw-soak": ("rw-soak", "rw-browser"), "rw-heavy": ("rw-heavy",)}.items():
        if os.path.lexists(f"{UNITS}/{unit}.service"):
            names.update(containers)
    return names


def inventory():
    """Every container of the soak here, and what could not be seen: one that cannot be read does not hide the others."""
    found, alarms = {}, []
    try:
        # Compose on podman leaves a replaced container the name "<old id>_apim-gateway-1".
        names = {re.sub(r"^[0-9a-f]{12}_", "", n): n for n in run(ENGINE, "ps", "-a", "--format", "{{.Names}}").split()}
    except (OSError, TypeError, subprocess.SubprocessError) as error:
        return found, [f"the containers cannot be listed: {error if ENGINE else 'there is no container engine'}"], []
    for name, full in names.items():
        if name.startswith(f"{PROJECT}-") or name in ("rw-soak", "rw-heavy", "rw-browser"):
            try:
                found[name] = container(full)
            except Exception as error:  # whatever it is, it is this container's alone
                alarms.append(f"{name} cannot be read: {type(error).__name__}: {error}")
    wanted = required()
    if not wanted:
        alarms.append("what has to run here is not known: .secrets/rw has neither estate.yml nor gateways.yml")
    return found, alarms, [f"{name} is not there" for name in sorted(wanted - set(names))]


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
    containers, alarms, missing = inventory()
    look = {"t": round(now), "containers": containers, "diskPct": round(100 * (1 - shutil.disk_usage("/").free / shutil.disk_usage("/").total), 1)}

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

    night = dt.datetime.now(dt.timezone.utc).strftime("%H:%M")
    quiet = "02:00" <= night <= "03:20"
    if not quiet:
        alarms += missing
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
        if g["digest"] is None:
            alarms.append(f"{n} waits for its first configuration{': ' + g['lastError'] if g['lastError'] else ''}")
        elif g["stale"] or g["lastError"]:
            alarms.append(f"{n} does not follow the portal: {g['lastError'] or 'its configuration is stale'}")
        if g["cacheWriteFailed"] or g["logErrors"] or g["unsupported"]:
            alarms.append(f"{n}: cacheWriteFailed={g['cacheWriteFailed']} accessLog.errors={g['logErrors']} unsupportedRoutes={g['unsupported']}")
        before = [s["containers"].get(n, {}).get("gateway") for s in samples[-3:]]
        if len(before) == 3 and all(b and b["inFlight"] == 0 and b["reserved"] for b in before):
            alarms.append(f"{n} is idle and still holds {g['reserved']} bytes of its body budget")
    if look["diskPct"] > 94:
        alarms.append(f"the disk is {look['diskPct']} % full")
    left = None
    if os.path.exists(f"{LAB}/tls/tls.crt"):
        try:
            left = run("openssl", "x509", "-in", f"{LAB}/tls/tls.crt", "-noout", "-enddate").strip().split("=")[-1]
        except (OSError, subprocess.SubprocessError) as error:
            alarms.append(f"the certificate of the ingress cannot be read: {error}")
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


if __name__ == "__main__":
    main()
