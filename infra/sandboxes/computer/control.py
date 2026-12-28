#!/usr/bin/env python3
"""Token-auth desktop control for the Rakazo supervisor."""

import base64
import ctypes
import hashlib
import hmac
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ.get("RAKAZO_COMPUTER_CONTROL_TOKEN", "")
MAX_BODY_BYTES = 256 * 1024
MAX_ARGV = 32
MAX_ARG_LEN = 16_384
KNOWN_LAUNCH = frozenset(
    {
        "rakazo-browser",
        "xterm",
    }
)
# Focus-or-launch wraps KNOWN_LAUNCH launchers: rakazo-focus-or-launch <launcher> [uri].
FOCUS_OR_LAUNCH = "rakazo-focus-or-launch"
CONTROL_TIMEOUT_SEC = 10
LAUNCH_SPAWN_POLL_SEC = 0.2
# A live browser opens a URL in this process, then exits. rakazo-browser caps the
# profile scan at 0.4s and that forward at 1.6s. This poll outlasts both, plus a
# little shell, so a forward that fails after the scan is not reported as success.
BROWSER_OPEN_POLL_SEC = 2.4
NATIVE_CAPTURES = {}
NATIVE_LOCK = threading.Lock()
DISPLAY_LOCKS = {}
DISPLAY_LOCKS_GUARD = threading.Lock()


def display_lock(display):
    with DISPLAY_LOCKS_GUARD:
        lock = DISPLAY_LOCKS.get(display)
        if lock is None:
            lock = threading.Lock()
            DISPLAY_LOCKS[display] = lock
        return lock


class NativeCapture:
    """Persistent MIT-SHM frame source with native lossless PNG encoding."""

    def __init__(self, display):
        library = ctypes.CDLL("/usr/local/lib/librakazo-xcapture.so")
        library.rakazo_xcapture_open.argtypes = [ctypes.c_char_p]
        library.rakazo_xcapture_open.restype = ctypes.c_void_p
        library.rakazo_xcapture_png.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.POINTER(ctypes.c_ubyte)),
            ctypes.POINTER(ctypes.c_size_t),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
        ]
        library.rakazo_xcapture_png.restype = ctypes.c_int
        library.rakazo_xcapture_damage.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
        ]
        library.rakazo_xcapture_damage.restype = ctypes.c_int
        library.rakazo_xinput_argv.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_char_p)]
        library.rakazo_xinput_argv.restype = ctypes.c_int
        library.rakazo_xcapture_close.argtypes = [ctypes.c_void_p]
        library.rakazo_xcapture_close.restype = None
        context = library.rakazo_xcapture_open(display.encode("utf-8"))
        if not context:
            raise RuntimeError("MIT-SHM capture is unavailable")
        self.library = library
        self.context = context

    def close(self):
        context = self.context
        if not context:
            return
        self.context = None
        self.library.rakazo_xcapture_close(context)

    def copy(self):
        png = ctypes.POINTER(ctypes.c_ubyte)()
        png_size = ctypes.c_size_t()
        width, height = ctypes.c_int(), ctypes.c_int()
        if self.library.rakazo_xcapture_png(
            self.context, ctypes.byref(png), ctypes.byref(png_size), ctypes.byref(width), ctypes.byref(height)
        ):
            raise RuntimeError("MIT-SHM screen capture failed")
        damage = (ctypes.c_int(), ctypes.c_int(), ctypes.c_int(), ctypes.c_int())
        changed = self.library.rakazo_xcapture_damage(
            self.context, *(ctypes.byref(value) for value in damage)
        )
        return (
            ctypes.string_at(png, png_size.value),
            width.value,
            height.value,
            ({"x": damage[0].value, "y": damage[1].value, "width": damage[2].value, "height": damage[3].value}
             if changed else None),
        )

    def act(self, argv):
        encoded = (ctypes.c_char_p * len(argv))(*(value.encode("utf-8") for value in argv))
        return self.library.rakazo_xinput_argv(self.context, len(argv), encoded)


def native_capture(display):
    existing = NATIVE_CAPTURES.get(display)
    if existing is not None:
        return existing
    try:
        capture = NativeCapture(display)
    except (OSError, RuntimeError):
        return None
    NATIVE_CAPTURES[display] = capture
    return capture


def drop_native_capture(display):
    NATIVE_CAPTURES.pop(display, None)


def close_native_capture(display):
    existing = NATIVE_CAPTURES.pop(display, None)
    if existing is None:
        return
    close_fn = getattr(existing, "close", None)
    if callable(close_fn):
        try:
            close_fn()
        except Exception:
            pass


def _is_int_string(value):
    if not value or value[0] == "-":
        return value[1:].isdigit() if len(value) > 1 else False
    return value.isdigit()


def allowed_xdotool_argv(argv):
    """Only xdotool forms emitted by containerActionStep / xdotoolCommand."""
    if len(argv) < 4 or argv[2] != "xdotool":
        return False
    op = argv[3]
    if op == "key":
        return len(argv) == 6 and argv[4] == "--clearmodifiers" and argv[5] != ""
    if op == "mousemove":
        if len(argv) == 7 and argv[4] == "--" and _is_int_string(argv[5]) and _is_int_string(argv[6]):
            return True
        return (
            len(argv) == 9
            and argv[4] == "--"
            and _is_int_string(argv[5])
            and _is_int_string(argv[6])
            and argv[7] in ("mousedown", "click")
            and argv[8] in ("1", "3")
        )
    if op == "mouseup":
        return len(argv) == 5 and argv[4] in ("1", "3")
    if op == "type":
        return len(argv) == 7 and argv[4] == "--clearmodifiers" and argv[5] == "--"
    if op == "click":
        return (
            len(argv) == 7
            and argv[4] == "--repeat"
            and argv[5].isdigit()
            and 1 <= int(argv[5]) <= 20
            and argv[6] in ("4", "5")
        )
    return False


def control_command_index(argv):
    """Locate the executable after the optional supervisor-owned browser profile."""
    return 3 if len(argv) > 2 and argv[2].startswith("RAKAZO_BROWSER_PROFILE=") else 2


def allowed_control_argv(argv, display):
    """Only supervisor-shaped argv for the locked display."""
    if not isinstance(argv, list) or not (3 <= len(argv) <= MAX_ARGV):
        return False
    if any(not isinstance(value, str) or len(value) > MAX_ARG_LEN or "\0" in value for value in argv):
        return False
    if argv[0] != "env" or argv[1] != f"DISPLAY={display}":
        return False
    index = control_command_index(argv)
    if index >= len(argv):
        return False
    command = argv[index]
    if index == 3:
        profile = argv[2].removeprefix("RAKAZO_BROWSER_PROFILE=")
        if not re.fullmatch(r"/home/rakazo/\.browser-profiles/chromium-bot-[a-f0-9]{32}", profile):
            return False
        if command not in ("xdg-open", "rakazo-browser", FOCUS_OR_LAUNCH):
            return False
    if command == "xdotool":
        return allowed_xdotool_argv(argv)
    if command == "xdg-open":
        return len(argv) == index + 2
    if command == FOCUS_OR_LAUNCH:
        return (
            len(argv) in (index + 2, index + 3)
            and argv[index + 1] in KNOWN_LAUNCH
            and (index == 2 or argv[index + 1] == "rakazo-browser")
        )
    if "/" in command or command not in KNOWN_LAUNCH:
        return False
    return len(argv) in (index + 1, index + 2)


# The wrapper bounds each wmctrl call at 5s and may also wait out a browser
# forward. Wait for it to exit so a slow listing is not reported as success.
# computerControlTimeoutMs adds this per focus step on top of its 15s base.
FOCUS_COMPLETION_SEC = 5 + BROWSER_OPEN_POLL_SEC + 5 + 1


def is_long_lived_control(argv):
    """Apps and openers that must not be waited on under display_lock.

    The focus wrapper exits after it raises a window or detaches a spawn, so
    the caller waits for that exit instead of treating the wrapper as the app.
    """
    command = argv[control_command_index(argv)]
    if command == FOCUS_OR_LAUNCH:
        return False
    return command == "xdg-open" or command in KNOWN_LAUNCH


def launch_spawn_poll_sec(argv):
    index = control_command_index(argv)
    command = argv[index]
    if command == FOCUS_OR_LAUNCH:
        # The wrapped launcher keeps its own poll bound through the wrapper.
        command = argv[index + 1] if len(argv) > index + 1 else ""
    if command == "rakazo-browser":
        return BROWSER_OPEN_POLL_SEC
    return LAUNCH_SPAWN_POLL_SEC


def run_control_argv(argv, display):
    """Run a fallback control command without holding the lock forever."""
    env = {**os.environ, "DISPLAY": display}
    if argv[control_command_index(argv)] == FOCUS_OR_LAUNCH:
        try:
            result = subprocess.run(argv, env=env, timeout=FOCUS_COMPLETION_SEC)
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("computer action timed out") from error
        if result.returncode:
            raise RuntimeError("computer action failed")
        return
    if is_long_lived_control(argv):
        child = subprocess.Popen(argv, env=env, start_new_session=True)
        try:
            code = child.wait(timeout=launch_spawn_poll_sec(argv))
        except subprocess.TimeoutExpired:
            threading.Thread(target=child.wait, daemon=True).start()
            return
        if code:
            raise RuntimeError("computer action failed")
        return
    exec_argv = argv
    if (
        len(argv) == 7
        and argv[2] == "xdotool"
        and argv[3] == "type"
        and argv[4] == "--clearmodifiers"
        and argv[5] == "--"
    ):
        exec_argv = [*argv[:4], "--delay", "2", *argv[4:]]
    try:
        result = subprocess.run(exec_argv, env=env, timeout=CONTROL_TIMEOUT_SEC)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError("computer action timed out") from error
    if result.returncode:
        raise RuntimeError("computer action failed")


def capture(display):
    env = {**os.environ, "DISPLAY": display}

    def output(argv, fallback=""):
        return subprocess.run(argv, env=env, capture_output=True, text=True).stdout.strip() or fallback

    geometry = output(["xdotool", "getdisplaygeometry"], "1280 800").split()
    cursor = output(["xdotool", "getmouselocation", "--shell"])
    window = output(["xdotool", "getactivewindow"])
    title = output(["xdotool", "getwindowname", window]) if window else ""
    image = None
    width = height = damage = None
    with NATIVE_LOCK:
        source = native_capture(display)
        if source:
            try:
                encoded, width, height, damage = source.copy()
                image = subprocess.CompletedProcess([], 0, encoded, b"")
            except RuntimeError:
                drop_native_capture(display)
    if image is None:
        image = subprocess.run(
            ["import", "-define", "png:compression-level=3", "-window", "root", "png:-"],
            env=env,
            capture_output=True,
        )
        width, height, damage = (int(geometry[0]), int(geometry[1]), None)
    if image.returncode:
        raise RuntimeError(image.stderr.decode("utf-8", "replace") or "screen capture failed")
    fields = dict(line.split("=", 1) for line in cursor.splitlines() if "=" in line)
    return {
        "image": base64.b64encode(image.stdout).decode("ascii"),
        "mimeType": "image/png",
        "width": width,
        "height": height,
        **({"cursor": {"x": int(fields["X"]), "y": int(fields["Y"])}} if "X" in fields and "Y" in fields else {}),
        **({"activeWindow": {"id": window, **({"title": title} if title else {})}} if window else {}),
        **({"damage": damage} if damage else {}),
    }


PROFILE_PATH_RE = re.compile(
    r"^/home/rakazo/\.browser-profiles/chromium(?:-(?:bot-[a-f0-9]{32}|screen-[0-9]+))?$"
)
SESSION_RESTORE_ENTRIES = (
    "Sessions",
    "Current Session",
    "Current Tabs",
    "Last Session",
    "Last Tabs",
)


def _read_proc_cmdline(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as handle:
            raw = handle.read(65_536)
    except OSError:
        return []
    if not raw:
        return []
    return [part.decode("utf-8", "replace") for part in raw.rstrip(b"\0").split(b"\0")]


def _read_proc_threads(pid):
    try:
        with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if line.startswith("Threads:"):
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        return int(parts[1])
                    break
    except OSError:
        return 0
    return 1


def _read_proc_env_value(pid, key):
    prefix = f"{key}=".encode("utf-8")
    try:
        with open(f"/proc/{pid}/environ", "rb") as handle:
            raw = handle.read(65_536)
    except OSError:
        return None
    for entry in raw.split(b"\0"):
        if entry.startswith(prefix):
            return entry[len(prefix) :].decode("utf-8", "replace")
    return None


def _cmdline_tokens(args, profile_flag):
    tokens = []
    for arg in args:
        if arg == profile_flag:
            continue
        cleaned = arg.replace(profile_flag, " ") if profile_flag in arg else arg
        tokens.extend(cleaned.split())
    return tokens


def _extract_debug_port(args, profile_flag):
    port = None
    for token in _cmdline_tokens(args, profile_flag):
        if token.startswith("--remote-debugging-port="):
            raw = token.removeprefix("--remote-debugging-port=").strip()
            if raw.isdigit():
                port = int(raw)
    return port


def scan_own_processes(profile, display=None, debug_port=None, preserve_primary=True):
    """Scan /proc in-process without forking so inspection and reclaim work at pids.max."""
    if not isinstance(profile, str) or not PROFILE_PATH_RE.fullmatch(profile):
        raise RuntimeError("invalid browser profile path")
    display_num = None
    if display is not None:
        if not isinstance(display, str) or not re.fullmatch(r":[0-9]+", display):
            raise RuntimeError("invalid display")
        display_num = int(display[1:])
    if debug_port is not None:
        debug_port = int(debug_port)
        if not (1024 <= debug_port <= 65535):
            raise RuntimeError("invalid debug port")

    self_pid = os.getpid()
    ppid = os.getppid()
    profile_flag = f"--user-data-dir={profile}"
    flat_flag = f" {profile_flag} "
    view_prefix = f"/tmp/rakazo/sockets/view-{display_num}-" if display_num is not None else None
    ctrl_prefix = f"/tmp/rakazo/sockets/control-{display_num}-" if display_num is not None else None
    term_prefix = f"/tmp/rakazo/sockets/terminal-{display_num}-" if display_num is not None else None
    flux_init = f"/tmp/fluxbox-home-{display_num}/.fluxbox/init" if display_num is not None else None
    can_stop_display = display_num is not None and (not preserve_primary or display_num != 1)

    matched_pids = []
    browser_main_pids = []
    detected_port = None
    total_threads = 0

    try:
        entries = os.listdir("/proc")
    except OSError:
        return [], 0, [], None

    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid in (1, self_pid, ppid):
            continue
        args = _read_proc_cmdline(pid)
        if not args:
            continue
        joined = " " + " ".join(args) + " "
        executable = os.path.basename(args[0].split()[0]) if args[0] else ""

        belongs = False
        is_browser_main = False

        if profile_flag in args or flat_flag in joined:
            # Never match shells that only mention the flag while inspecting.
            if executable not in ("bash", "dash", "sh", "timeout"):
                belongs = True
                tokens = _cmdline_tokens(args, profile_flag)
                has_type = any(token.startswith("--type=") for token in tokens)
                port = _extract_debug_port(args, profile_flag)
                if not has_type and port is not None:
                    is_browser_main = True
                    detected_port = port
        elif debug_port is not None and (
            f"display-{debug_port}" in joined
            or _read_proc_env_value(pid, "AGENT_BROWSER_CDP") == str(debug_port)
        ):
            belongs = True
        elif display_num is not None:
            if view_prefix and view_prefix in joined and "x11vnc" in joined:
                belongs = True
            elif ctrl_prefix and ctrl_prefix in joined and "x11vnc" in joined:
                belongs = True
            elif term_prefix and term_prefix in joined and "rakazo-terminal.py" in joined:
                belongs = True
            elif can_stop_display and executable == "Xvfb" and len(args) > 1 and args[1] == f":{display_num}":
                belongs = True
            elif can_stop_display and flux_init and flux_init in joined and "fluxbox" in joined:
                belongs = True

        if belongs:
            matched_pids.append(pid)
            if is_browser_main:
                browser_main_pids.append(pid)
            total_threads += _read_proc_threads(pid)

    return matched_pids, total_threads, browser_main_pids, detected_port


def query_cdp_pages(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=1.5) as resp:
            payload = json.loads(resp.read(1024 * 1024).decode("utf-8", "replace"))
    except Exception:
        return None
    if not isinstance(payload, list):
        return None
    return [item for item in payload if isinstance(item, dict) and item.get("type") == "page"]


def _close_cdp_browser_gracefully(port):
    """Best-effort CDP Browser.close over raw socket without spawning a helper process."""
    import socket

    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1.0) as resp:
            endpoint = json.loads(resp.read(65_536).decode("utf-8", "replace")).get(
                "webSocketDebuggerUrl", ""
            )
        parts = endpoint.split("/", 3)
        if len(parts) < 4:
            return
        ws_path = "/" + parts[3]
        with socket.create_connection(("127.0.0.1", port), timeout=1.0) as conn:
            conn.settimeout(1.0)
            ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
            handshake = (
                f"GET {ws_path} HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{port}\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {ws_key}\r\n"
                "Sec-WebSocket-Version: 13\r\n\r\n"
            ).encode("ascii")
            conn.sendall(handshake)
            reply = b""
            while b"\r\n\r\n" not in reply:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                reply += chunk
            if b" 101 " not in reply.split(b"\r\n", 1)[0]:
                return
            msg = b'{"id":1,"method":"Browser.close"}'
            mask = os.urandom(4)
            frame = (
                bytes([0x81, 0x80 | len(msg)])
                + mask
                + bytes(val ^ mask[idx % 4] for idx, val in enumerate(msg))
            )
            conn.sendall(frame)
            conn.recv(1024)
    except Exception:
        return


def clear_profile_session_restore(profile):
    """Remove saved tab restore state and stale singleton locks while keeping cookies and storage."""
    if not isinstance(profile, str) or not PROFILE_PATH_RE.fullmatch(profile):
        raise RuntimeError("invalid browser profile path")
    if os.path.islink(profile) or not os.path.isdir(profile):
        return False
    real_profile = os.path.realpath(profile)
    cleared = False

    for lock_name in ("SingletonLock", "SingletonCookie", "SingletonSocket"):
        lock_path = os.path.join(profile, lock_name)
        try:
            if os.path.lexists(lock_path):
                os.unlink(lock_path)
        except OSError:
            pass

    default_dir = os.path.join(profile, "Default")
    if os.path.islink(default_dir) or not os.path.isdir(default_dir):
        return False
    real_default = os.path.realpath(default_dir)
    if not real_default.startswith(real_profile + os.sep):
        return False

    for name in SESSION_RESTORE_ENTRIES:
        target = os.path.join(default_dir, name)
        if not os.path.lexists(target):
            continue
        try:
            if os.path.islink(target) or os.path.isfile(target):
                os.unlink(target)
                cleared = True
            elif os.path.isdir(target):
                resolved = os.path.realpath(target)
                if resolved.startswith(real_default + os.sep):
                    shutil.rmtree(resolved, ignore_errors=True)
                    cleared = True
        except OSError:
            pass
    return cleared


def manage_own_resources(body):
    op = body.get("op")
    profile = body.get("profile")
    display = body.get("display")
    debug_port = body.get("debugPort")
    preserve_primary = body.get("preservePrimaryDisplay", True) is not False

    pids, threads, browser_mains, detected_port = scan_own_processes(
        profile, display=display, debug_port=debug_port, preserve_primary=preserve_primary
    )
    cdp = detected_port if detected_port is not None else (int(debug_port) if browser_mains and debug_port else None)

    if op == "inspect":
        pages = query_cdp_pages(cdp) if cdp is not None else None
        return {
            "ok": True,
            "running": bool(browser_mains or pids),
            "processes": len(pids),
            "approxThreads": threads,
            **({"openTabs": len(pages)} if pages is not None else {}),
        }

    if op != "reclaim":
        raise RuntimeError("unsupported management operation")

    scope = body.get("scope", "own_screen")
    if scope == "extra_tabs":
        if cdp is None:
            return {
                "ok": True,
                "scope": "extra_tabs",
                "reclaimed": False,
                "closedTabs": 0,
                "remainingTabs": 0,
                "reason": "browser_not_running",
                "processes": len(pids),
                "approxThreads": threads,
            }
        pages = query_cdp_pages(cdp)
        if pages is None:
            return {
                "ok": False,
                "scope": "extra_tabs",
                "reclaimed": False,
                "reason": "cdp_unreachable",
                "processes": len(pids),
                "approxThreads": threads,
            }
        closed = 0
        for extra in pages[1:]:
            target_id = extra.get("id")
            if not isinstance(target_id, str) or not target_id:
                continue
            try:
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{cdp}/json/close/{target_id}", timeout=1.5
                ) as resp:
                    resp.read(1024)
                    closed += 1
            except Exception:
                pass
        if closed > 0:
            time.sleep(0.2)
        after_pids, after_threads, _, _ = scan_own_processes(
            profile, display=display, debug_port=debug_port, preserve_primary=preserve_primary
        )
        after_pages = query_cdp_pages(cdp)
        return {
            "ok": True,
            "scope": "extra_tabs",
            "reclaimed": closed > 0,
            "closedTabs": closed,
            "remainingTabs": len(after_pages) if after_pages is not None else (1 if pages else 0),
            "processes": len(after_pids),
            "approxThreads": after_threads,
        }

    if scope != "own_screen":
        raise RuntimeError("unsupported reclaim scope")

    def _reclaim_screen():
        disp_num = int(display[1:]) if display is not None else None
        if display is not None and (not preserve_primary or disp_num != 1):
            with NATIVE_LOCK:
                close_native_capture(display)

        killed = set()
        if cdp is not None:
            _close_cdp_browser_gracefully(cdp)

        for pid in browser_mains + pids:
            try:
                os.kill(pid, signal.SIGTERM)
                killed.add(pid)
            except ProcessLookupError:
                pass
            except PermissionError:
                pass

        deadline = time.monotonic() + 1.2
        while time.monotonic() < deadline:
            remaining, _, _, _ = scan_own_processes(
                profile, display=display, debug_port=debug_port, preserve_primary=preserve_primary
            )
            if not remaining:
                break
            time.sleep(0.05)

        remaining, _, _, _ = scan_own_processes(
            profile, display=display, debug_port=debug_port, preserve_primary=preserve_primary
        )
        for pid in remaining:
            try:
                os.kill(pid, signal.SIGKILL)
                killed.add(pid)
            except (ProcessLookupError, PermissionError):
                pass

        if remaining:
            time.sleep(0.1)

        cleared_sessions = clear_profile_session_restore(profile)
        # Clean pid/display runtime markers matching desktop-runtime.ts
        basename = os.path.basename(profile)
        key_hash = (
            basename.removeprefix("chromium-bot-")
            if basename.startswith("chromium-bot-")
            else hashlib.sha256(profile.encode("utf-8")).hexdigest()[:32]
        )
        for runtime_file in (f"/tmp/rakazo/browser-pid-{key_hash}",):
            try:
                if os.path.lexists(runtime_file):
                    os.unlink(runtime_file)
            except OSError:
                pass
        if disp_num is not None:
            for marker in (
                f"/tmp/rakazo/browser-profile-{disp_num}",
                f"/tmp/rakazo/browser-launch-{disp_num}",
                f"/tmp/rakazo/control-token-{disp_num}",
            ):
                try:
                    if os.path.lexists(marker):
                        os.unlink(marker)
                except OSError:
                    pass
            if not preserve_primary or disp_num != 1:
                for xlock in (f"/tmp/.X{disp_num}-lock", f"/tmp/.X11-unix/X{disp_num}"):
                    try:
                        if os.path.lexists(xlock):
                            os.unlink(xlock)
                    except OSError:
                        pass

        after_pids, after_threads, _, _ = scan_own_processes(
            profile, display=display, debug_port=debug_port, preserve_primary=preserve_primary
        )
        return {
            "ok": True,
            "scope": "own_screen",
            "reclaimed": bool(killed) or cleared_sessions,
            "killedProcesses": len(killed),
            "clearedSessionRestore": cleared_sessions,
            "processes": len(after_pids),
            "approxThreads": after_threads,
        }

    if display is not None:
        with display_lock(display):
            return _reclaim_screen()
    return _reclaim_screen()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        if self.path not in ("/v1/desktop", "/v1/manage") or not TOKEN or not hmac.compare_digest(
            self.headers.get("Authorization", "").removeprefix("Bearer "), TOKEN
        ):
            self.send_error(401)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 0 or length > MAX_BODY_BYTES:
                raise RuntimeError("request body too large")
            body = json.loads(self.rfile.read(length))
            if self.path == "/v1/manage":
                response = manage_own_resources(body)
            else:
                display = body.get("display", ":1")
                if not isinstance(display, str) or not re.fullmatch(r":[0-9]+", display):
                    raise RuntimeError("invalid display")
                with display_lock(display):
                    for step in body.get("steps", []):
                        if "waitMs" in step:
                            time.sleep(max(0, min(int(step["waitMs"]), 5000)) / 1000)
                            continue
                        argv = step.get("argv")
                        if not allowed_control_argv(argv, display):
                            raise RuntimeError("unsupported computer action")
                        with NATIVE_LOCK:
                            source = native_capture(display)
                            handled = source.act(argv) if source else 0
                            if handled < 0:
                                drop_native_capture(display)
                                handled = 0
                        if not handled:
                            run_control_argv(argv, display)
                    settle_ms = max(0, min(int(body.get("settleMs", 0)), 5000))
                    if settle_ms:
                        time.sleep(settle_ms / 1000)
                    response = {"completed": len(body.get("steps", []))}
                    if body.get("observe", True):
                        response["observation"] = capture(display)
            encoded = json.dumps(response, separators=(",", ":")).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)
        except Exception as error:
            encoded = json.dumps({"error": str(error)}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)


class ResilientThreadingHTTPServer(ThreadingHTTPServer):
    """Pre-allocates fallback worker threads and degrades to inline handling at pids.max."""

    daemon_threads = True

    def __init__(self, server_address, RequestHandlerClass, reserve_workers=2):
        super().__init__(server_address, RequestHandlerClass)
        self._reserve_queue = queue.Queue(maxsize=16)
        for index in range(max(0, reserve_workers)):
            worker = threading.Thread(
                target=self._reserve_loop,
                name=f"control-reserve-{index}",
                daemon=True,
            )
            worker.start()

    def _reserve_loop(self):
        while True:
            item = self._reserve_queue.get()
            if item is None:
                self._reserve_queue.task_done()
                return
            request, client_address = item
            try:
                self.process_request_thread(request, client_address)
            finally:
                self._reserve_queue.task_done()

    def process_request(self, request, client_address):
        try:
            super().process_request(request, client_address)
        except RuntimeError:
            # Kernel cgroup pids.max is full: dispatch to pre-allocated worker or handle inline.
            try:
                self._reserve_queue.put_nowait((request, client_address))
            except queue.Full:
                self.process_request_thread(request, client_address)

    def server_close(self):
        while True:
            try:
                self._reserve_queue.put_nowait(None)
                break
            except queue.Full:
                break
        super().server_close()


if __name__ == "__main__":
    ResilientThreadingHTTPServer(("0.0.0.0", 7070), Handler).serve_forever()
