#!/usr/bin/env python3
"""
Warframe Tile Scanner — Secure Live EE.log Watcher (Python 3.8+, stdlib only).

Watches EE.log without holding an open file handle and exposes only:
  GET http://127.0.0.1:<port>/state?after=<seq>   (header: X-Live-Token)
returning {"v": 1, "seq": int, "lp": str|null, "node": str|null}.
"""

import argparse
import hmac
import http.server
import json
import os
import re
import secrets
import signal
import sys
import threading
import time
import urllib.parse
import webbrowser

WATCHER_VERSION = 1

PROD_ORIGIN = "https://johnwf01.github.io"
PROD_URL = "https://johnwf01.github.io/warframe-tile-scanner/"
DEV_URL = "http://127.0.0.1:8080/"
DEV_ORIGIN_RE = re.compile(r"^http://(127\.0\.0\.1|localhost)(?::(\d{1,5}))?$")

POLL_INTERVAL_S = 0.4
LONG_POLL_TIMEOUT_S = 20.0
SOCKET_TIMEOUT_S = 20.0
MAX_CONCURRENT_REQUESTS = 8
MAX_READ_CHUNK_BYTES = 2 * 1024 * 1024
REVERSE_CHUNK_BYTES = 1024 * 1024
MAX_PARTIAL_LINE_BYTES = 16 * 1024
MAX_LP_LEN = 4096

LAUNCH_MARKER = "launching level for "
INFO_PROC_MARKER = "Sys [Info]: /Lotus/Levels/Proc/"
PLAYERSHIP_MARKER = "/Lotus/Levels/Proc/PlayerShip/"

LAUNCH_RE = re.compile(
    r"launching level for ([A-Za-z0-9_]{1,64}) \((/Lotus/Levels/Proc/[^)\s]{1,4096})\)"
)
LP_VALID_RE = re.compile(r"^/Lotus/Levels/Proc/[A-Za-z0-9_./+-]+\.lp$")
NODE_VALID_RE = re.compile(r"^[A-Za-z0-9_]{1,64}$")


def validate_lp(lp):
    if not isinstance(lp, str) or len(lp) < 24 or len(lp) > MAX_LP_LEN:
        return None
    if not LP_VALID_RE.match(lp) or ".." in lp or "//" in lp or lp.startswith(PLAYERSHIP_MARKER):
        return None
    parts = lp[len("/Lotus/Levels/Proc/"):].split("/")
    if len(parts) < 3 or any(not p for p in parts) or len(parts[-1]) <= 3:
        return None
    return lp


def validate_node(node):
    return node if isinstance(node, str) and NODE_VALID_RE.match(node) else None


def is_allowed_origin(origin, dev_mode):
    if not origin:
        return False
    if origin == PROD_ORIGIN:
        return True
    if not dev_mode:
        return False
    m = DEV_ORIGIN_RE.match(origin)
    return bool(m and (m.group(2) is None or 1 <= int(m.group(2)) <= 65535))


def detect_ee_log():
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or os.path.expanduser(os.path.join("~", "AppData", "Local"))
        return os.path.join(base, "Warframe", "EE.log")
    suffix = "Steam/steamapps/compatdata/230410/pfx/drive_c/users/steamuser/AppData/Local/Warframe/EE.log"
    candidates = [
        os.path.expanduser(f"~/.local/share/{suffix}"),
        os.path.expanduser(f"~/.var/app/com.valvesoftware.Steam/.local/share/{suffix}"),
    ]
    return next((p for p in candidates if os.path.exists(p)), candidates[0])


def parse_event(raw_bytes):
    """Classify one raw log line into ('launch', node, dir) | ('playership',) | ('lp', lp, dir) | None."""
    if len(raw_bytes) > MAX_PARTIAL_LINE_BYTES:
        return None
    if b"launching level for " not in raw_bytes and b"/Lotus/Levels/Proc/" not in raw_bytes:
        return None
    line = raw_bytes.decode("utf-8", errors="replace").lstrip("\ufeff").rstrip("\r")
    if LAUNCH_MARKER in line:
        m = LAUNCH_RE.search(line)
        if not m:
            return ("launch", None, None)
        node = validate_node(m.group(1))
        level_dir = m.group(2).rstrip("/")
        if level_dir.endswith(".lp"):
            level_dir = level_dir[:-3]
        return ("launch", node, level_dir if node else None)
    idx = line.find(INFO_PROC_MARKER)
    if idx == -1:
        return None
    rest = line[idx + len("Sys [Info]: "):].strip()
    if rest.startswith(PLAYERSHIP_MARKER):
        return ("playership",)
    lp = validate_lp(rest)
    return ("lp", lp, lp.rsplit("/", 1)[0]) if lp else None


class LogScanner:
    """Minimal mission-boundary tracker; delegates all decoding/node normalization to JS."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.active_node = None
        self.active_level = None
        self.last_lp = None
        self.last_node = None

    def feed(self, event):
        if not event:
            return None
        kind = event[0]
        if kind == "launch":
            self.last_lp = self.last_node = None
            self.active_node, self.active_level = event[1], event[2]
            return None
        if kind == "playership":
            self.reset()
            return None
        _, lp, lp_dir = event
        if self.active_node and self.active_level == lp_dir:
            node = self.active_node
        else:
            self.active_node = self.active_level = node = None
        if lp == self.last_lp and node == self.last_node:
            return None
        self.last_lp, self.last_node = lp, node
        return (lp, node)


class LiveState:
    def __init__(self, shutdown_event):
        self.cond = threading.Condition()
        self.shutdown_event = shutdown_event
        self.seq = 0
        self.lp = None
        self.node = None

    def update(self, lp, node):
        lp = validate_lp(lp)
        node = validate_node(node) if node is not None else None
        if not lp:
            return None
        with self.cond:
            self.seq += 1
            self.lp, self.node = lp, node
            self.cond.notify_all()
            return self.seq

    def wait_after(self, after_seq, timeout=LONG_POLL_TIMEOUT_S):
        deadline = time.monotonic() + timeout
        with self.cond:
            while self.seq <= after_seq and not self.shutdown_event.is_set():
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                self.cond.wait(timeout=rem)
            return {"v": WATCHER_VERSION, "seq": self.seq, "lp": self.lp, "node": self.node}

    def wake_all(self):
        with self.cond:
            self.cond.notify_all()


def file_birth_ns(st):
    """Return file creation timestamp in ns where the OS exposes it (Windows/BSD), else None."""
    if os.name == "nt":
        return st.st_ctime_ns
    return getattr(st, "st_birthtime_ns", None)


class LogWatcher(threading.Thread):
    """Polls EE.log via os.stat() and closes the file immediately after every read."""

    def __init__(self, log_path, state, shutdown_event, quiet=False):
        super().__init__(name="ee-log-watcher", daemon=True)
        self.log_path = log_path
        self.state = state
        self.shutdown_event = shutdown_event
        self.quiet = quiet
        self.scanner = LogScanner()
        self.offset = 0
        self.prev_ino = None
        self.prev_birth_ns = None
        self.partial = bytearray()
        self.oversized = False

    def _apply(self, event):
        res = self.scanner.feed(event)
        if not res:
            return
        seq = self.state.update(res[0], res[1])
        if seq is not None and not self.quiet:
            mission = res[0].rsplit("/", 2)[-2]
            tag = f" ({res[1]})" if res[1] else ""
            print(f"[{time.strftime('%H:%M:%S')}] #{seq} {mission}{tag}", flush=True)

    def _consume_bytes(self, data):
        start, n = 0, len(data)
        while start < n:
            nl = data.find(b"\n", start)
            if nl == -1:
                rem = data[start:]
                if not self.oversized:
                    if len(self.partial) + len(rem) > MAX_PARTIAL_LINE_BYTES:
                        self.partial.clear()
                        self.oversized = True
                    else:
                        self.partial.extend(rem)
                break
            seg = data[start:nl]
            if self.oversized:
                self.oversized = False
            elif self.partial:
                if len(self.partial) + len(seg) <= MAX_PARTIAL_LINE_BYTES:
                    self.partial.extend(seg)
                    self._apply(parse_event(bytes(self.partial)))
                self.partial.clear()
            else:
                self._apply(parse_event(seg))
            start = nl + 1

    def scan_initial(self):
        """Reverse-scan from EOF to show the active mission immediately on startup."""
        try:
            st = os.stat(self.log_path)
        except OSError:
            return
        self.offset, self.prev_ino, self.prev_birth_ns = st.st_size, st.st_ino, file_birth_ns(st)
        if st.st_size <= 0:
            return

        collected, target_dir, stopped = [], None, False
        pos, right_tail, right_oversized = st.st_size, b"", False

        def handle_rev(raw):
            nonlocal target_dir, stopped
            ev = parse_event(raw)
            if not ev:
                return
            kind = ev[0]
            if kind == "launch":
                if target_dir is not None:
                    collected.append(ev)
                    stopped = True
            elif kind == "playership":
                if target_dir is not None:
                    stopped = True
                else:
                    collected.append(ev)
            else:
                if target_dir is None:
                    target_dir = ev[2]
                    collected.append(ev)
                elif ev[2] == target_dir:
                    collected.append(ev)
                else:
                    stopped = True

        try:
            with open(self.log_path, "rb") as f:
                while pos > 0 and not stopped:
                    start = max(0, pos - REVERSE_CHUNK_BYTES)
                    f.seek(start)
                    chunk = f.read(pos - start)
                    if not chunk:
                        break
                    nl_last = chunk.rfind(b"\n")
                    if nl_last == -1:
                        if not right_oversized:
                            if len(chunk) + len(right_tail) > MAX_PARTIAL_LINE_BYTES:
                                right_tail, right_oversized = b"", True
                            else:
                                right_tail = chunk + right_tail
                        if start == 0 and not right_oversized and right_tail:
                            handle_rev(right_tail)
                            right_tail = b""
                    else:
                        if not right_oversized:
                            merged = chunk[nl_last + 1:] + right_tail
                            if merged:
                                handle_rev(merged)
                        right_tail, right_oversized = b"", False
                        if not stopped:
                            nl_first = chunk.find(b"\n")
                            has_marker = b"/Lotus/Levels/Proc/" in chunk or b"launching level for " in chunk
                            inner_lo = 0 if start == 0 else nl_first + 1
                            if has_marker and inner_lo < nl_last:
                                for raw in reversed(chunk[inner_lo:nl_last].split(b"\n")):
                                    if stopped:
                                        break
                                    handle_rev(raw)
                            if start > 0 and not stopped:
                                if nl_first > MAX_PARTIAL_LINE_BYTES:
                                    right_oversized = True
                                elif nl_first > 0:
                                    right_tail = chunk[:nl_first]
                    pos = start
        except OSError:
            return

        for ev in reversed(collected):
            self._apply(ev)

    def poll_once(self):
        try:
            st = os.stat(self.log_path)
        except OSError:
            return

        birth_ns = file_birth_ns(st)
        recreated = (
            st.st_size < self.offset
            or (self.prev_ino is not None and st.st_ino and st.st_ino != self.prev_ino)
            or (self.prev_birth_ns is not None and birth_ns is not None and birth_ns != self.prev_birth_ns)
        )
        if recreated:
            self.offset = 0
            self.partial.clear()
            self.oversized = False
            self.scanner.reset()

        self.prev_ino, self.prev_birth_ns = st.st_ino, birth_ns
        if st.st_size <= self.offset:
            return

        try:
            with open(self.log_path, "rb") as f:
                f.seek(self.offset)
                remaining = st.st_size - self.offset
                while remaining > 0 and not self.shutdown_event.is_set():
                    data = f.read(min(MAX_READ_CHUNK_BYTES, remaining))
                    if not data:
                        break
                    self.offset += len(data)
                    remaining -= len(data)
                    self._consume_bytes(data)
        except OSError:
            return

    def run(self):
        self.scan_initial()
        while not self.shutdown_event.wait(POLL_INTERVAL_S):
            self.poll_once()


class LiveHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True

    def __init__(self, server_address, handler_cls, state, token, dev_mode):
        self.live_state = state
        self.live_token = token
        self.dev_mode = dev_mode
        self.req_sem = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)
        super().__init__(server_address, handler_cls)
        self.expected_host = f"127.0.0.1:{self.server_address[1]}"


class LiveRequestHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        self.connection.settimeout(SOCKET_TIMEOUT_S)

    def version_string(self):
        return "TileScannerLive"

    def log_message(self, format, *args):
        return

    def send_error(self, code, message=None, explain=None):
        self._send(code, b"")

    def _send(self, status, body, allow_origin=None, content_type=None, extra_headers=None):
        try:
            self.send_response(status)
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if allow_origin:
                self.send_header("Access-Control-Allow-Origin", allow_origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "X-Live-Token")
                self.send_header("Access-Control-Allow-Private-Network", "true")
                self.send_header("Access-Control-Max-Age", "600")
            if content_type:
                self.send_header("Content-Type", content_type)
            for k, v in (extra_headers or {}).items():
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            if body:
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        self.close_connection = True

    def _check_host_and_origin(self):
        hosts = self.headers.get_all("Host") or []
        origins = self.headers.get_all("Origin") or []
        if len(hosts) != 1 or hosts[0] != self.server.expected_host:
            self._send(403, b"")
            return None
        if len(origins) != 1 or not is_allowed_origin(origins[0], self.server.dev_mode):
            self._send(403, b"")
            return None
        return origins[0]

    def _drain_small_buffered_body(self):
        try:
            self.connection.setblocking(False)
            self.rfile.read1(1024)
        except OSError:
            pass
        finally:
            try:
                self.connection.settimeout(SOCKET_TIMEOUT_S)
            except OSError:
                pass

    def _has_body(self, origin):
        if self.headers.get_all("Transfer-Encoding"):
            self._drain_small_buffered_body()
            self._send(400, b"", allow_origin=origin)
            return True
        cls = self.headers.get_all("Content-Length")
        if cls:
            try:
                if len(cls) != 1 or int(cls[0].strip()) != 0:
                    self._drain_small_buffered_body()
                    self._send(400, b"", allow_origin=origin)
                    return True
            except ValueError:
                self._drain_small_buffered_body()
                self._send(400, b"", allow_origin=origin)
                return True
        return False

    def _method_not_allowed(self):
        origin = self._check_host_and_origin()
        if origin is not None:
            self._send(405, b"", allow_origin=origin, extra_headers={"Allow": "GET, OPTIONS"})

    do_HEAD = do_POST = do_PUT = do_DELETE = do_PATCH = _method_not_allowed

    def do_OPTIONS(self):
        origin = self._check_host_and_origin()
        if origin is None or self._has_body(origin):
            return
        if urllib.parse.urlsplit(self.path).path != "/state":
            self._send(404, b"", allow_origin=origin)
            return
        self._send(204, b"", allow_origin=origin)

    def do_GET(self):
        origin = self._check_host_and_origin()
        if origin is None or self._has_body(origin):
            return
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/state":
            self._send(404, b"", allow_origin=origin)
            return
        if not hmac.compare_digest(self.headers.get("X-Live-Token", ""), self.server.live_token):
            self._send(401, b"", allow_origin=origin)
            return

        qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)
        try:
            after = int(qs["after"][0]) if "after" in qs else -1
        except (ValueError, IndexError):
            self._send(400, b"", allow_origin=origin)
            return

        if not self.server.req_sem.acquire(blocking=False):
            self._send(503, b"", allow_origin=origin)
            return
        try:
            payload = self.server.live_state.wait_after(after, LONG_POLL_TIMEOUT_S)
        finally:
            self.server.req_sem.release()

        safe = {
            "v": WATCHER_VERSION,
            "seq": int(payload["seq"]),
            "lp": validate_lp(payload["lp"]) if payload["lp"] is not None else None,
            "node": validate_node(payload["node"]) if payload["node"] is not None else None,
        }
        body = json.dumps(safe, separators=(",", ":")).encode("utf-8")
        self._send(200, body, allow_origin=origin, content_type="application/json; charset=utf-8")


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="Live EE.log watcher for Warframe Tile Scanner.")
    p.add_argument("--version", action="version", version=f"watcher.py v{WATCHER_VERSION}")
    p.add_argument("--log", dest="log_path", default=None, help="Path to Warframe EE.log")
    p.add_argument("--port", type=int, default=0, help="Local port (0 = ephemeral, or 1024-65535)")
    p.add_argument("--no-open", action="store_true", help="Do not open the browser automatically")
    p.add_argument("--dev", action="store_true", help="Allow localhost/127.0.0.1 origins and open local dev URL")
    args = p.parse_args(argv)
    if args.port != 0 and not (1024 <= args.port <= 65535):
        p.error("--port must be 0 (ephemeral) or between 1024 and 65535")
    return args


def main(argv=None):
    args = parse_args(argv)
    log_path = os.path.abspath(os.path.expanduser(args.log_path)) if args.log_path else detect_ee_log()
    token = secrets.token_urlsafe(16)
    shutdown_event = threading.Event()
    state = LiveState(shutdown_event)

    try:
        server = LiveHTTPServer(("127.0.0.1", args.port), LiveRequestHandler, state, token, args.dev)
    except OSError as err:
        print(f"Error: could not bind 127.0.0.1:{args.port} ({err})", file=sys.stderr)
        if os.name == "nt" and sys.stdin and sys.stdin.isatty():
            try:
                input("Press Enter to close...")
            except EOFError:
                pass
        return 1

    port = server.server_address[1]
    live_url = f"{DEV_URL if args.dev else PROD_URL}#live={port}.{token}"

    watcher = LogWatcher(log_path, state, shutdown_event)
    watcher.start()
    server_thread = threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": 0.1}, name="live-http-server", daemon=True
    )
    server_thread.start()

    def request_shutdown(_signum, _frame):
        shutdown_event.set()
        state.wake_all()

    signal.signal(signal.SIGINT, request_shutdown)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, request_shutdown)

    print(f"Warframe Tile Scanner — Live Mode (v{WATCHER_VERSION})")
    print(f"Watching: {log_path}")
    if not os.path.exists(log_path):
        print("  (Waiting for Warframe to create EE.log...)")
    print(f"Open:     {live_url}")
    print("Press Ctrl+C to stop.\n", flush=True)

    if not args.no_open:
        try:
            webbrowser.open(live_url)
        except Exception:
            pass

    try:
        while not shutdown_event.is_set():
            shutdown_event.wait(0.2)
    except KeyboardInterrupt:
        shutdown_event.set()
        state.wake_all()
    finally:
        shutdown_event.set()
        state.wake_all()
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=1.0)
        watcher.join(timeout=1.0)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
