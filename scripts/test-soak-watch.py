"""The soak's watcher (realworld/soak/watch.py) on hosts made up here: what it cannot see is an alarm, never a quiet look."""
import contextlib
import datetime as dt
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

WATCH = Path(__file__).resolve().parents[1] / "realworld/soak/watch.py"


def healthz(**over):
    return {"stale": False, "lastError": None, "process": {"inFlight": 0, "peakInFlight": 1, "served": 5}, "streams": {"open": 0},
            "validationBufferUsage": {"reservedBytes": 0}, "accessLog": {"errors": 0}, "cacheWriteFailed": False,
            "configDigest": "sha256:" + "a" * 64, **over}


sys.dont_write_bytecode = True  # the module is read from the checkout


class Noon(dt.datetime):
    """Outside the night, in which a container may be away by plan."""
    @classmethod
    def now(cls, tz=None):
        return cls(2027, 1, 1, 12, 0, tzinfo=dt.timezone.utc)


class Watcher(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("watch", WATCH)
        self.watch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.watch)
        site = tempfile.TemporaryDirectory()
        self.addCleanup(site.cleanup)
        lab = Path(site.name)
        self.units = lab / "units"
        self.units.mkdir()
        (lab / "gateways.yml").write_text("name: apim\nservices:\n  dev-2:\n    image: x\n  dev-3:\n    networks:\n      apim:\n"
                                          "  edge:\n    image: y\nnetworks:\n  apim:\nvolumes:\n  state-dev-2:\n")
        self.watch.LAB, self.watch.OUT, self.watch.UNITS = str(lab), str(lab / "watch"), str(self.units)
        self.watch.ENGINE, self.watch.PROJECT = "engine", "apim"
        self.watch.shutil.disk_usage = lambda _: mock.Mock(free=50, total=100)
        self.watch.dt = mock.Mock(datetime=Noon, timezone=dt.timezone, timedelta=dt.timedelta)
        self.names = ["apim-dev-2-1", "0123456789ab_apim-dev-3-1", "apim-edge-1", "somebody-elses"]
        self.health = {}
        self.broken = None
        self.watch.subprocess.run = self.command
        self.watch.health = lambda state: self.health.get(state["Name"], healthz())
        disk = mock.patch.object(self.watch.shutil, "disk_usage", self.watch.shutil.disk_usage)
        disk.start()
        self.addCleanup(disk.stop)

    def command(self, args, **_):
        if self.broken and args[1] == self.broken:
            return mock.Mock(returncode=125, stdout="", stderr="cannot connect to the engine")
        if args[1] == "ps":
            return mock.Mock(returncode=0, stdout="\n".join(self.names), stderr="")
        state = {"Name": args[2], "State": {"Pid": 0, "StartedAt": "2027-01-01T00:00:00Z", "Running": True},
                 "Config": {"Image": "nginx" if "edge" in args[2] else "registry/data-plane:1"}}
        return mock.Mock(returncode=0, stdout=json.dumps([state]), stderr="")

    def look(self):
        said = io.StringIO()
        with contextlib.redirect_stdout(said):
            self.watch.main()
        written = json.loads(Path(self.watch.OUT, "watch.json").read_text())
        self.assertEqual(said.getvalue().strip(), "\n".join(written["alarms"]) or "no alarm")
        return written

    def test_a_whole_host_has_no_alarm(self):
        look = self.look()
        self.assertEqual(look["alarms"], [])
        self.assertEqual(sorted(look["containers"]), ["apim-dev-2-1", "apim-dev-3-1", "apim-edge-1"])

    def test_an_engine_that_fails_is_said(self):
        self.broken = "ps"
        alarms = self.look()["alarms"]
        self.assertEqual(len(alarms), 1)
        self.assertIn("cannot be listed", alarms[0])
        self.assertIn("cannot connect to the engine", alarms[0])

    def test_no_engine_is_said(self):
        self.watch.ENGINE = None
        self.watch.subprocess.run = mock.Mock(side_effect=TypeError("None"))
        self.assertIn("no container engine", self.look()["alarms"][0])

    def test_containers_that_are_gone_are_said(self):
        self.names.remove("apim-dev-2-1")
        self.assertEqual(self.look()["alarms"], ["apim-dev-2-1 is not there"])
        self.names.clear()
        self.assertEqual(len(self.look()["alarms"]), 3)

    def test_a_driver_is_required_where_its_unit_is_enabled(self):
        (self.units / "rw-heavy.service").write_text("")
        self.assertEqual(self.look()["alarms"], ["rw-heavy is not there"])
        (self.units / "rw-heavy.service").unlink()
        self.assertEqual(self.look()["alarms"], [])

    def test_a_host_without_its_compose_file_is_said(self):
        Path(self.watch.LAB, "gateways.yml").unlink()
        self.assertIn("is not known", self.look()["alarms"][0])

    def test_a_cold_gateway_does_not_hide_the_others(self):
        cold = healthz(configDigest=None)
        del cold["accessLog"]
        self.health["apim-dev-2-1"] = cold
        look = self.look()
        self.assertEqual(look["alarms"], ["apim-dev-2-1 waits for its first configuration"])
        self.assertEqual(len(look["containers"]), 3)

    def test_a_container_that_cannot_be_read_does_not_hide_the_others(self):
        self.health["apim-dev-2-1"] = {"unexpected": True}
        look = self.look()
        self.assertEqual(len(look["alarms"]), 1)
        self.assertIn("apim-dev-2-1 cannot be read: KeyError", look["alarms"][0])
        self.assertEqual(sorted(look["containers"]), ["apim-dev-3-1", "apim-edge-1"])


if __name__ == "__main__":
    unittest.main()
