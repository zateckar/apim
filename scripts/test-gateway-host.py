"""Exercise the actual executable archive without a Docker daemon or registry."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile
from hashlib import sha256

PACKAGE = Path(__file__).with_name("package-gateway.py").resolve()


class Bundle(unittest.TestCase):
    def setUp(self):
        site = tempfile.TemporaryDirectory()
        self.addCleanup(site.cleanup)
        self.site = Path(site.name)
        self.archive = self.site / "host.zip"
        subprocess.run([sys.executable, PACKAGE, "1.2.3", "gateway@sha256:" + "1"*64,
                        "nginx@sha256:" + "2"*64, self.archive], check=True)
        self.data = self.archive.read_bytes()
        self.digest = sha256(self.data).hexdigest()

    def rejected(self, reason, version="1.2.3", archive=None, digest=None):
        result = subprocess.run([sys.executable, self.archive, "upgrade", version, "--adopt",
                                 "--archive", archive or self.archive, "--sha256", digest or self.digest],
                                cwd=self.site, text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(reason, result.stderr)
        self.assertFalse((self.site / ".apim/state.json").exists())

    def test_bad_download(self):
        self.rejected("archive checksum mismatch", digest="f"*64)

    def test_remote_release_checks_service_digest_before_staging(self):
        gh = self.site / "gh"
        gh.write_text("""#!/bin/sh
case "$2" in
    repos/zateckar/apim/releases/tags/v1.2.3) cat metadata ;;
    repos/zateckar/apim/releases/assets/42) cat host.zip ;;
    *) exit 2 ;;
esac
""")
        gh.chmod(0o700)
        for digest, expected in [("0"*64, "archive checksum mismatch"),
                                 (self.digest, "missing executable ./drain")]:
            (self.site / "metadata").write_text(json.dumps([
                dict(name="apim-gateway.zip", id=42, digest="sha256:" + digest)
            ]))
            result = subprocess.run([sys.executable, self.archive, "upgrade", "1.2.3", "--adopt"],
                                    cwd=self.site, text=True, capture_output=True,
                                    env=dict(os.environ, PATH=f"{self.site}:{os.environ['PATH']}"))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(expected, result.stderr)
            self.assertFalse((self.site / ".apim/state.json").exists())

    def test_wrong_version(self):
        self.rejected("release version mismatch", version="1.2.4")

    def test_incompatible_generation_or_modified_template(self):
        for generation in (1, 2):
            edited = self.site / "bad.zip"
            with zipfile.ZipFile(self.archive) as source, zipfile.ZipFile(edited, "w") as target:
                for name in source.namelist():
                    data = source.read(name)
                    if name == "release.json":
                        data = json.dumps(dict(json.loads(data), generation=generation)).encode()
                    if name == "nginx.conf.template":
                        data += b"# new"
                    target.writestr(name, data)
            self.rejected("checksum mismatch for nginx" if generation == 1 else "unsupported compatibility",
                          archive=edited, digest=sha256(edited.read_bytes()).hexdigest())

    def test_missing_hooks(self):
        self.rejected("missing executable ./drain")

    def test_exclusive_lock(self):
        (self.site / ".apim").mkdir()
        with (self.site / ".apim/lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.rejected("Errno 11")


if __name__ == "__main__":
    unittest.main()
