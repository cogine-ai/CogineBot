"""Offline unit tests for out-of-band /v1/manage helpers in control.py."""

import importlib.machinery
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


def load_control():
    path = Path(__file__).with_name("control.py")
    loader = importlib.machinery.SourceFileLoader("control_manage_test", str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


control = load_control()


class ControlManageTest(unittest.TestCase):
    def test_scan_own_processes_parses_space_joined_chromium_cmdline(self):
        profile_a = "/home/rakazo/.browser-profiles/chromium-bot-" + ("a" * 32)
        profile_b = "/home/rakazo/.browser-profiles/chromium-bot-" + ("b" * 32)
        cmdlines = {
            100: [
                f"/usr/lib/chromium/chromium --no-sandbox --remote-debugging-port=9223 --user-data-dir={profile_a}"
            ],
            101: [
                f"/usr/lib/chromium/chromium --type=renderer --user-data-dir={profile_a}"
            ],
            200: [
                f"/usr/lib/chromium/chromium --no-sandbox --remote-debugging-port=9222 --user-data-dir={profile_b}"
            ],
            300: ["Xvfb", ":1", "-screen", "0", "1280x800x24"],
            301: ["Xvfb", ":2", "-screen", "0", "1280x800x24"],
        }
        threads = {100: 42, 101: 18, 200: 50, 300: 2, 301: 2}

        with (
            patch.object(control.os, "getpid", return_value=99999),
            patch.object(control.os, "getppid", return_value=99998),
            patch.object(control.os, "listdir", return_value=[str(p) for p in cmdlines]),
            patch.object(control, "_read_proc_cmdline", side_effect=lambda pid: cmdlines.get(pid, [])),
            patch.object(control, "_read_proc_threads", side_effect=lambda pid: threads.get(pid, 1)),
            patch.object(control, "_read_proc_env_value", return_value=None),
        ):
            pids, total_threads, mains, detected_port = control.scan_own_processes(
                profile_a, display=":2", debug_port=9223, preserve_primary=True
            )
            self.assertEqual(sorted(pids), [100, 101, 301])
            self.assertEqual(mains, [100])
            self.assertEqual(detected_port, 9223)
            self.assertEqual(total_threads, 62)

            # Primary display :1 Xvfb must always be preserved while Bot B's Chromium is matched.
            pids_b, _, mains_b, port_b = control.scan_own_processes(
                profile_b, display=":1", debug_port=9222, preserve_primary=True
            )
            self.assertEqual(pids_b, [200])
            self.assertEqual(mains_b, [200])
            self.assertEqual(port_b, 9222)

    def test_clear_profile_session_restore_preserves_cookies_and_rejects_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile_name = "chromium-bot-" + ("c" * 32)
            profile_dir = Path(tmp) / profile_name
            default_dir = profile_dir / "Default"
            sessions_dir = default_dir / "Sessions"
            sessions_dir.mkdir(parents=True)
            (sessions_dir / "Session_1").write_text("stale", encoding="utf-8")
            (default_dir / "Cookies").write_text("keep-me", encoding="utf-8")
            (profile_dir / "SingletonLock").write_text("stale-lock", encoding="utf-8")

            with patch.object(
                control, "PROFILE_PATH_RE", control.re.compile(r"^" + control.re.escape(str(profile_dir)) + r"$")
            ):
                cleared = control.clear_profile_session_restore(str(profile_dir))
                self.assertTrue(cleared)
                self.assertFalse(sessions_dir.exists())
                self.assertFalse((profile_dir / "SingletonLock").exists())
                self.assertEqual((default_dir / "Cookies").read_text(encoding="utf-8"), "keep-me")

    def test_reclaim_own_screen_closes_cached_native_capture_before_killing_xvfb(self):
        profile_a = "/home/rakazo/.browser-profiles/chromium-bot-" + ("d" * 32)
        events = []

        class FakeCapture:
            def __init__(self, display_name):
                self.display_name = display_name
                self.closed = False

            def close(self):
                self.closed = True
                events.append(("close_capture", self.display_name))

        cap_primary = FakeCapture(":1")
        cap_secondary = FakeCapture(":2")
        control.NATIVE_CAPTURES.clear()
        control.NATIVE_CAPTURES[":1"] = cap_primary
        control.NATIVE_CAPTURES[":2"] = cap_secondary

        scan_calls = {"n": 0}

        def fake_scan(profile, display=None, debug_port=None, preserve_primary=True):
            scan_calls["n"] += 1
            if scan_calls["n"] == 1:
                return ([301], 2, [], None)
            return ([], 0, [], None)

        def fake_kill(pid, sig):
            events.append(("kill", pid, sig))

        try:
            with (
                patch.object(control, "scan_own_processes", side_effect=fake_scan),
                patch.object(control.os, "kill", side_effect=fake_kill),
                patch.object(control.os.path, "lexists", return_value=False),
                patch.object(control.os, "unlink"),
                patch.object(control, "clear_profile_session_restore", return_value=True),
            ):
                result = control.manage_own_resources(
                    {
                        "op": "reclaim",
                        "scope": "own_screen",
                        "profile": profile_a,
                        "display": ":2",
                        "debugPort": 9223,
                        "preservePrimaryDisplay": True,
                    }
                )
            self.assertTrue(result["ok"])
            self.assertTrue(cap_secondary.closed)
            self.assertNotIn(":2", control.NATIVE_CAPTURES)
            # Primary :1 capture must remain untouched when reclaiming :2.
            self.assertFalse(cap_primary.closed)
            self.assertIn(":1", control.NATIVE_CAPTURES)
            self.assertEqual(events[0], ("close_capture", ":2"))
            self.assertEqual(events[1][0], "kill")
        finally:
            control.NATIVE_CAPTURES.clear()


if __name__ == "__main__":
    unittest.main()
