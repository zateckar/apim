"""Linux host command. Run the verified zip with python3 from the site directory."""
import argparse
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import zipfile

HOME = Path(".apim")
STATE = HOME / "state.json"
FILES = {"gateway.yml", "ingress.yml", "nginx.conf.template", "server-header.js", "__main__.py"}
REPO = "zateckar/apim"
VERSION = r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.read_bytes() == data:
        return
    temp = path.with_suffix(".tmp")
    with temp.open("wb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    temp.replace(path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def run(*args, capture=False, timeout=300):
    # A timed-out shell hook must not leave a child that can change routing later.
    with subprocess.Popen(args, start_new_session=True,
                          stdout=subprocess.PIPE if capture else None) as child:
        try:
            output, _ = child.communicate(timeout=timeout)
        except BaseException:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
        if child.returncode:
            raise subprocess.CalledProcessError(child.returncode, args)
        return output


def download(version):
    # gh handles private repositories. Check against the release service's asset digest.
    require(re.fullmatch(VERSION, version), "expected a release version without v")
    assets = json.loads(run("gh", "api", f"repos/{REPO}/releases/tags/v{version}",
                            "--jq", ".assets", capture=True))
    asset, = [a for a in assets if a["name"] == "apim-gateway.zip"]
    require(re.fullmatch("sha256:[0-9a-f]{64}", asset.get("digest") or ""),
            "release has no SHA-256 digest")
    digest = asset["digest"].removeprefix("sha256:")
    data = run("gh", "api", f"repos/{REPO}/releases/assets/{int(asset['id'])}",
               "-H", "Accept: application/octet-stream", capture=True)
    return data, digest


class Release:
    def __init__(self, record, data=None):
        digest = record["sha256"]
        require(re.fullmatch("[a-f0-9]{64}", digest), "invalid SHA-256")
        archive = HOME / (digest + ".zip")
        if data is None:
            data = archive.read_bytes()
        require(sha(data) == digest, "archive checksum mismatch")
        with zipfile.ZipFile(io.BytesIO(data)) as bundle:
            manifest = json.loads(bundle.read("release.json"))
            require(manifest["generation"] == 1, "unsupported compatibility generation")
            require(manifest["version"] == record["version"], "release version mismatch")
            require(set(manifest["files"]) == FILES, "unexpected manifest")
            paths = {}
            for name in FILES:
                content = bundle.read(name)
                require(sha(content) == manifest["files"][name], f"checksum mismatch for {name}")
                paths[name] = HOME / "files" / sha(content) / name
                write(paths[name], content)
        write(archive, data)
        self.record = record
        self.manifest = manifest
        self.compose = ["docker", "compose", "--project-directory", str(Path.cwd()),
                        "--env-file", ".env", "-p", project(),
                        "-f", paths["gateway.yml"], "-f", paths["ingress.yml"]]

    def prepare(self):
        services = json.loads(run(*self.compose, "config", "--format", "json", capture=True))["services"]
        for name in ("gateway", "ingress"):
            ref = services[name]["image"]
            require(ref == self.manifest[name] and re.fullmatch(r".+@sha256:[0-9a-f]{64}", ref),
                    f"unexpected {name} reference")
            if subprocess.run(["docker", "image", "inspect", ref], timeout=30,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
                run("docker", "pull", ref)
        for mount in services["gateway"]["volumes"]:
            if mount["type"] == "bind":
                require(Path(mount["source"]).is_file(), "missing token file")
        # No service ports, static address or live configuration touched by nginx -t.
        ingress = services["ingress"]
        check = ["docker", "run", "--rm", "--network", "none"]
        for key, value in ingress["environment"].items():
            if key != "NGINX_ENTRYPOINT_LOCAL_RESOLVERS":
                check.extend(["-e", f"{key}={value}"])
        check.extend(["-e", "NGINX_LOCAL_RESOLVERS=127.0.0.11"])
        for mount in ingress["volumes"]:
            source = Path(mount["source"])
            require(source.exists(), f"missing {source}")
            if mount["target"] == "/etc/nginx/tls":
                cert = source / "tls.crt"
                host = ingress["environment"]["INGRESS_GATEWAY_HOST"]
                # Check leaf name and validity here. The site probe verifies the trust chain.
                run("openssl", "verify", "-partial_chain", "-trusted", cert,
                    "-verify_hostname", host, cert)
            check.extend(["-v", f"{source}:{mount['target']}:ro"])
        run(*check, ingress["image"], "nginx", "-t", timeout=60)

    def apply(self):
        run(*self.compose, "up", "-d", "--pull", "never", "--wait", "--wait-timeout", "150",
            timeout=480)
        run("./probe", timeout=90)


def deploy(state, target, recovering):
    current = Release(state["current"]) if state.get("current") else None
    for hook in ("drain", "probe", "resume"):
        require(Path(hook).is_file() and os.access(hook, os.X_OK), f"missing executable ./{hook}")
    target.prepare()
    if current and not recovering:
        current.prepare()
    state["pending"] = target.record
    write(STATE, json.dumps(state).encode())
    run("./drain")
    try:
        target.apply()
    except Exception:
        if current and not recovering:
            print("Replacement failed, restoring previous deployment", file=sys.stderr)
            current.apply()
            run("./resume")
            del state["pending"]
            write(STATE, json.dumps(state).encode())
        raise
    # A failed resume may already have admitted traffic. Never replace again without draining.
    run("./resume")
    if target.record != state.get("current"):
        state["previous"] = state.get("current")
    state["current"] = target.record
    del state["pending"]
    write(STATE, json.dumps(state).encode())


def project():
    return os.environ.get("COMPOSE_PROJECT_NAME", "apim")


def main():
    # A shared project can include the portal. Never prune services outside this bundle.
    os.environ["COMPOSE_REMOVE_ORPHANS"] = "0"
    os.environ["COMPOSE_IGNORE_ORPHANS"] = "1"
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    upgrade = commands.add_parser("upgrade")
    upgrade.add_argument("version")
    upgrade.add_argument("--archive", type=Path)
    upgrade.add_argument("--sha256")
    upgrade.add_argument("--adopt", action="store_true")
    for command in ("status", "rollback", "recover"):
        commands.add_parser(command)
    args = parser.parse_args()
    HOME.mkdir(mode=0o700, exist_ok=True)
    with (HOME / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = json.loads(STATE.read_bytes()) if STATE.exists() else {"project": project()}
        require(state["project"] == project(), "Compose project changed")
        require(re.fullmatch("[a-z0-9][a-z0-9_-]*", project()), "invalid project")
        label = "label=com.docker.compose.project=" + project()
        if args.command == "status":
            print(json.dumps(state, indent=2), flush=True)
            run("docker", "ps", "-a", "--filter", label,
                "--format", "{{.Names}} {{.Image}} {{.Status}}")
            return
        recovering = args.command == "recover"
        require(bool(state.get("pending")) == recovering,
                "run recover first" if not recovering else "nothing to recover")
        if args.command == "upgrade":
            if not state.get("current") and not args.adopt:
                require(not run("docker", "ps", "-aq", "--filter", label, capture=True).strip(),
                        "existing Compose project, review site and pass --adopt")
            require(re.fullmatch(VERSION, args.version), "invalid version")
            if args.archive:
                require(args.sha256, "local archive requires --sha256")
                data, digest = args.archive.read_bytes(), args.sha256
            else:
                data, digest = download(args.version)
                require(not args.sha256 or args.sha256 == digest, "unexpected release digest")
            target = Release(dict(version=args.version, sha256=digest), data)
        elif recovering:
            target = Release(state.get("current") or state["pending"])
        else:
            require(state.get("previous"), "no previous release")
            target = Release(state["previous"])
        deploy(state, target, recovering)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        sys.exit(f"Deployment failed: {error}\nCheck status before continuing.")
