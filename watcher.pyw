#!/usr/bin/env python3
"""
Warframe Tile Scanner — Secure Live EE.log Watcher (Python 3.8+, stdlib only).

Runs headless in the Windows system tray (double-click watcher.pyw) or in a terminal.
Watches EE.log without holding an open file handle and exposes only:
  GET http://127.0.0.1:<port>/state?after=<seq>   (header: X-Live-Token)
returning {"v": 2, "seq": int, "lp": str|null, "node": str|null}.
"""

import argparse
import hmac
import http.server
import json
import os
import re
import secrets
import select
import signal
import socket
import struct
import sys
import threading
import time
import urllib.parse
import webbrowser
import zlib

WATCHER_VERSION = 6  # Monotonic release number — increment whenever watcher.pyw changes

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
STREAM_PROC_PREFIX = "Sys [Info]: ClientImpl::StreamRegion: "
STREAM_PROC_MARKER = STREAM_PROC_PREFIX + "/Lotus/Levels/Proc/"
CLIENT_JOIN_MARKER = "Client joining mission in-progress:"
CLIENT_LOADED_MARKER = "Sys [Info]: Client loaded "
CLIENT_LOADED_SUFFIX = " with MissionInfo:"
HUB_MISSION_MARKER = "EidolonMP.lua: Hub mission"
PLAYERSHIP_MARKER = "/Lotus/Levels/Proc/PlayerShip/"
SPACE_MARKER = "/Lotus/Levels/Proc/Space/"
DARK_SECTOR_LAUNCH_PATH = "/Lotus/Levels/DarkSectors/DarkSectorSpawn.level"

LAUNCH_RE = re.compile(
    r"launching level for ([A-Za-z0-9_]{1,64}) \((/Lotus/Levels/Proc/[^)\s]{1,4096}|/Lotus/Levels/DarkSectors/DarkSectorSpawn\.level)\)"
)
LP_VALID_RE = re.compile(r"^/Lotus/Levels/Proc/[A-Za-z0-9_./+-]+\.lp$")
LP_PRIO_SUFFIX_RE = re.compile(r"^: \d+, prio: ")
STREAM_PREFETCH0_RE = re.compile(r", prefetch=0(?:,|\s|$)")
NODE_VALID_RE = re.compile(r"^[A-Za-z0-9_]{1,64}$")
PREFIXED_NODE_RE = re.compile(r"^(?:SolNode|ClanNode|SettlementNode|TauNode)\d+(?:_[A-Za-z0-9_]+)?$")

TRAY_CLASS_PROD = "TileLiveWindow"
TRAY_CLASS_DEV = "TileLiveWindowDev"
TRAY_REOPEN_MSG_NAME = "TileLiveReopen"
SINGLE_INSTANCE_MUTEX = "Local\\TileLiveInstance"
ERROR_ALREADY_EXISTS = 183

_WIN32_KERNEL32 = None
_INVALID_HANDLE_VALUE = None


def _get_win32_kernel32():
    global _WIN32_KERNEL32, _INVALID_HANDLE_VALUE
    if _WIN32_KERNEL32 is None:
        import ctypes
        from ctypes import wintypes

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.LPVOID,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        k32.CreateFileW.restype = wintypes.HANDLE
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL
        _INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
        _WIN32_KERNEL32 = k32
    return _WIN32_KERNEL32


def _win32_share_delete_opener(path, _flags):
    import ctypes
    import msvcrt

    k32 = _get_win32_kernel32()
    ctypes.set_last_error(0)
    handle = k32.CreateFileW(
        os.fspath(path),
        0x80000000,  # GENERIC_READ
        0x00000001 | 0x00000002 | 0x00000004,  # FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
        None,
        3,  # OPEN_EXISTING
        0x00000080,  # FILE_ATTRIBUTE_NORMAL
        None,
    )
    if not handle or handle == _INVALID_HANDLE_VALUE:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except Exception:
        k32.CloseHandle(handle)
        raise


def _open_log_readonly(path):
    """Open path read-only in binary mode.
    On Windows, shares READ|WRITE|DELETE so Warframe can rotate/delete EE.log
    even if a poll overlaps the exact same microsecond."""
    if os.name == "nt":
        return open(path, "rb", opener=_win32_share_delete_opener)
    return open(path, "rb")


def safe_print(msg, stream=None):
    target = sys.stdout if stream is None else stream
    if target is None:
        return
    text = str(msg)
    try:
        print(text, file=target, flush=True)
    except UnicodeEncodeError:
        enc = getattr(target, "encoding", None) or "ascii"
        try:
            safe = text.encode(enc, errors="replace").decode(enc, errors="replace")
            print(safe, file=target, flush=True)
        except (OSError, UnicodeError):
            pass
    except OSError:
        pass


def show_error(msg):
    if os.name == "nt" and sys.stderr is None:
        try:
            import ctypes

            ctypes.windll.user32.MessageBoxW(None, msg, "Tile Live", 0x10)
            return
        except Exception:
            pass
    safe_print(msg, sys.stderr)


def validate_lp(lp):
    if not isinstance(lp, str) or len(lp) < 24 or len(lp) > MAX_LP_LEN:
        return None
    if (
        not LP_VALID_RE.match(lp)
        or ".." in lp
        or "//" in lp
        or lp.startswith(PLAYERSHIP_MARKER)
        or lp.startswith(SPACE_MARKER)
    ):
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


def validate_prefixed_node(node):
    if not isinstance(node, str) or len(node) > 64:
        return None
    return node if PREFIXED_NODE_RE.match(node) else None


def _is_dark_sector_level(level_dir):
    return isinstance(level_dir, str) and level_dir.endswith("DarkSector")


def _is_hub_level(level_dir):
    return isinstance(level_dir, str) and level_dir.endswith("Hub")


def _matches_active_level(active_level, level_dir):
    return active_level == level_dir or (
        active_level == DARK_SECTOR_LAUNCH_PATH and _is_dark_sector_level(level_dir)
    )


def _extract_client_json_node(line, after_idx, require_loaded_suffix):
    b0 = line.find("{", after_idx)
    if b0 == -1:
        return None
    if require_loaded_suffix:
        s_idx = line.find(CLIENT_LOADED_SUFFIX, b0)
        if s_idx <= b0 or line[s_idx - 1] != "}":
            return None
        b1 = s_idx - 1
    else:
        b1 = line.rfind("}")
    if b1 <= b0 or b1 - b0 > 8192:
        return None
    try:
        obj = json.loads(line[b0:b1 + 1])
    except ValueError:
        return None
    if not isinstance(obj, dict):
        return None
    return validate_prefixed_node(obj.get("name")) or validate_prefixed_node(obj.get("hubMission"))


def parse_event(raw_bytes):
    """Classify one raw log line into a mission-boundary or layout event tuple, or None."""
    if len(raw_bytes) > MAX_PARTIAL_LINE_BYTES:
        return None
    if (
        b"launching level for " not in raw_bytes
        and b"/Lotus/Levels/Proc/" not in raw_bytes
        and b"Client joining mission in-progress:" not in raw_bytes
        and b"Sys [Info]: Client loaded " not in raw_bytes
        and b"EidolonMP.lua: Hub mission" not in raw_bytes
    ):
        return None
    line = raw_bytes.decode("utf-8", errors="replace").lstrip("\ufeff").rstrip("\r")
    if LAUNCH_MARKER in line:
        m = LAUNCH_RE.search(line)
        if not m:
            return ("launch", None, None)
        node = validate_prefixed_node(m.group(1))
        level_dir = m.group(2).rstrip("/")
        if level_dir.endswith(".lp"):
            level_dir = level_dir[:-3]
        return ("launch", node, level_dir if node else None)
    cj_idx = line.find(CLIENT_JOIN_MARKER)
    if cj_idx != -1:
        return ("pending_node", _extract_client_json_node(line, cj_idx + len(CLIENT_JOIN_MARKER), False))
    hub_idx = line.find(HUB_MISSION_MARKER)
    if hub_idx != -1:
        raw_node = line[hub_idx + len(HUB_MISSION_MARKER):].strip()
        return ("pending_node", validate_prefixed_node(raw_node))
    cl_idx = line.find(CLIENT_LOADED_MARKER)
    if cl_idx != -1 and CLIENT_LOADED_SUFFIX in line:
        node = _extract_client_json_node(line, cl_idx + len(CLIENT_LOADED_MARKER), True)
        return ("client_loaded", node) if node else None
    idx = line.find(INFO_PROC_MARKER)
    if idx != -1:
        rest = line[idx + len("Sys [Info]: "):].strip()
        if rest.startswith(PLAYERSHIP_MARKER) or rest.startswith(SPACE_MARKER):
            return ("playership",)
        prio_idx = rest.find(".lp: ")
        if prio_idx != -1 and LP_PRIO_SUFFIX_RE.match(rest[prio_idx + 3:]):
            rest = rest[:prio_idx + 3]
        lp = validate_lp(rest)
        return ("lp", lp, lp.rsplit("/", 1)[0]) if lp else None
    s_idx = line.find(STREAM_PROC_MARKER)
    if s_idx != -1:
        rest = line[s_idx + len(STREAM_PROC_PREFIX):].strip()
        if not STREAM_PREFETCH0_RE.search(rest):
            return None
        if rest.startswith(PLAYERSHIP_MARKER) or rest.startswith(SPACE_MARKER):
            return ("playership",)
        comma_idx = rest.find(".lp, ")
        if comma_idx == -1:
            return None
        lp = validate_lp(rest[:comma_idx + 3])
        return ("lp", lp, lp.rsplit("/", 1)[0]) if lp else None
    return None


class LogScanner:
    """Minimal mission-boundary tracker; delegates all decoding/node normalization to JS."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.active_node = None
        self.active_level = None
        self.pending_node = None
        self.last_lp = None
        self.last_level = None
        self.last_node = None

    def feed(self, event):
        if not event:
            return None
        kind = event[0]
        if kind == "launch":
            self.last_lp = self.last_level = self.last_node = self.pending_node = None
            self.active_node, self.active_level = event[1], event[2]
            return None
        if kind == "pending_node":
            self.last_lp = self.last_level = self.last_node = None
            self.active_node = self.active_level = None
            self.pending_node = event[1]
            return None
        if kind == "client_loaded":
            node = event[1]
            if not node:
                return None
            if self.last_lp and self.last_node is None and not _is_hub_level(self.last_level):
                self.last_node = node
                return (self.last_lp, node)
            if self.last_lp is None and self.active_node is None:
                self.pending_node = node
            return None
        if kind == "playership":
            self.reset()
            return None
        _, lp, lp_dir = event
        node = None
        if self.active_node and _matches_active_level(self.active_level, lp_dir):
            node = self.active_node
        else:
            if self.active_node and not _matches_active_level(self.active_level, lp_dir):
                self.active_node = self.active_level = None
            if self.pending_node:
                if not _is_hub_level(lp_dir):
                    node = self.pending_node
                self.pending_node = None
        if node is None and lp == self.last_lp:
            node = self.last_node
        if lp == self.last_lp and node == self.last_node:
            return None
        self.last_lp, self.last_level, self.last_node = lp, lp_dir, node
        return (lp, node)


def _is_peer_closed(sock):
    if sock is None:
        return False
    try:
        readable, _, _ = select.select([sock], [], [], 0)
        if not readable:
            return False
        return len(sock.recv(1, socket.MSG_PEEK)) == 0
    except OSError:
        return True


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

    def wait_after(self, after_seq, timeout=LONG_POLL_TIMEOUT_S, peer_closed_cb=None):
        deadline = time.monotonic() + timeout
        with self.cond:
            while self.seq <= after_seq and not self.shutdown_event.is_set():
                if peer_closed_cb is not None and peer_closed_cb():
                    return None
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                wait_s = min(rem, 0.25) if peer_closed_cb is not None else rem
                self.cond.wait(timeout=wait_s)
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

    def __init__(self, log_path, state, shutdown_event, quiet=False, on_mission=None):
        super().__init__(name="ee-log-watcher", daemon=True)
        self.log_path = log_path
        self.state = state
        self.shutdown_event = shutdown_event
        self.quiet = quiet
        self.on_mission = on_mission
        self.scanner = LogScanner()
        self.offset = 0
        self.prev_ino = None
        self.prev_birth_ns = None
        self.partial = bytearray()
        self.oversized = False

    def _emit_mission(self, lp, node):
        seq = self.state.update(lp, node)
        if seq is not None:
            mission = lp.rsplit("/", 2)[-2]
            tag = f" ({node})" if node else ""
            if not self.quiet:
                safe_print(f"[{time.strftime('%H:%M:%S')}] #{seq} {mission}{tag}")
            if self.on_mission:
                try:
                    self.on_mission(mission)
                except Exception:
                    pass

    def _apply(self, event):
        res = self.scanner.feed(event)
        if res:
            self._emit_mission(res[0], res[1])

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
        if st.st_size <= 0:
            self.offset, self.prev_ino, self.prev_birth_ns = 0, st.st_ino, file_birth_ns(st)
            return

        collected, target_dir, last_target_idx, stopped = [], None, -1, False
        pos, right_tail, right_oversized = st.st_size, b"", False
        next_offset = st.st_size
        tail_oversized = False
        first_chunk = True
        eof_frag_pending = False
        eof_frag_len = 0

        def handle_rev(raw):
            nonlocal target_dir, last_target_idx, stopped
            ev = parse_event(raw)
            if not ev:
                return
            kind = ev[0]
            if kind in ("launch", "pending_node"):
                collected.append(ev)
                if target_dir is not None:
                    stopped = True
            elif kind == "client_loaded":
                collected.append(ev)
            elif kind == "playership":
                if target_dir is not None:
                    stopped = True
                else:
                    collected.append(ev)
            else:
                if target_dir is None:
                    target_dir = ev[2]
                    collected.append(ev)
                    last_target_idx = len(collected) - 1
                elif ev[2] == target_dir or (
                    _is_dark_sector_level(target_dir) and _is_dark_sector_level(ev[2])
                ):
                    collected.append(ev)
                    last_target_idx = len(collected) - 1
                else:
                    if last_target_idx != -1:
                        del collected[last_target_idx + 1:]
                    stopped = True

        try:
            with _open_log_readonly(self.log_path) as f:
                while pos > 0 and not stopped:
                    start = max(0, pos - REVERSE_CHUNK_BYTES)
                    f.seek(start)
                    chunk = f.read(pos - start)
                    if not chunk:
                        break
                    nl_last = chunk.rfind(b"\n")
                    skip_trailing_eof = False
                    if first_chunk:
                        first_chunk = False
                        if not chunk.endswith(b"\n"):
                            eof_frag_pending = True
                    if eof_frag_pending:
                        skip_trailing_eof = True
                        if nl_last != -1:
                            eof_frag_len += len(chunk) - (nl_last + 1)
                            if eof_frag_len <= MAX_PARTIAL_LINE_BYTES:
                                next_offset = start + nl_last + 1
                            else:
                                tail_oversized = True
                            eof_frag_pending = False
                        else:
                            eof_frag_len += len(chunk)
                            if eof_frag_len > MAX_PARTIAL_LINE_BYTES:
                                tail_oversized = True
                                right_oversized = True
                                eof_frag_pending = False
                            elif start == 0:
                                next_offset = 0
                                eof_frag_pending = False
                    if nl_last == -1:
                        if not skip_trailing_eof:
                            if not right_oversized:
                                if len(chunk) + len(right_tail) > MAX_PARTIAL_LINE_BYTES:
                                    right_tail, right_oversized = b"", True
                                else:
                                    right_tail = chunk + right_tail
                            if start == 0 and not right_oversized and right_tail:
                                handle_rev(right_tail)
                                right_tail = b""
                    else:
                        if not skip_trailing_eof and not right_oversized:
                            merged = chunk[nl_last + 1:] + right_tail
                            if merged:
                                handle_rev(merged)
                        right_tail, right_oversized = b"", False
                        if not stopped:
                            nl_first = chunk.find(b"\n")
                            has_marker = (
                                b"/Lotus/Levels/Proc/" in chunk
                                or b"launching level for " in chunk
                                or b"Client joining mission in-progress:" in chunk
                                or b"Sys [Info]: Client loaded " in chunk
                                or b"EidolonMP.lua: Hub mission" in chunk
                            )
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

        self.offset, self.prev_ino, self.prev_birth_ns = next_offset, st.st_ino, file_birth_ns(st)
        self.partial.clear()
        self.oversized = tail_oversized

        last_res = None
        for ev in reversed(collected):
            res = self.scanner.feed(ev)
            if res:
                last_res = res
        if last_res:
            self._emit_mission(last_res[0], last_res[1])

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
            with _open_log_readonly(self.log_path) as f:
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
        return ""

    def send_response(self, code, message=None):
        self.send_response_only(code, message)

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

    def _parse_request_target(self, origin):
        if not self.path.startswith("/"):
            self._send(400, b"", allow_origin=origin)
            return None
        try:
            return urllib.parse.urlsplit(self.path)
        except ValueError:
            self._send(400, b"", allow_origin=origin)
            return None

    def do_OPTIONS(self):
        origin = self._check_host_and_origin()
        if origin is None or self._has_body(origin):
            return
        parsed = self._parse_request_target(origin)
        if parsed is None:
            return
        if parsed.path != "/state":
            self._send(404, b"", allow_origin=origin)
            return
        self._send(204, b"", allow_origin=origin)

    def do_GET(self):
        origin = self._check_host_and_origin()
        if origin is None or self._has_body(origin):
            return
        parsed = self._parse_request_target(origin)
        if parsed is None:
            return
        if parsed.path != "/state":
            self._send(404, b"", allow_origin=origin)
            return
        tok = self.headers.get("X-Live-Token", "")
        if not tok.isascii() or not hmac.compare_digest(tok, self.server.live_token):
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
            payload = self.server.live_state.wait_after(
                after,
                LONG_POLL_TIMEOUT_S,
                peer_closed_cb=lambda: _is_peer_closed(self.connection),
            )
        finally:
            self.server.req_sem.release()

        if payload is None:
            self.close_connection = True
            return

        safe = {
            "v": WATCHER_VERSION,
            "seq": int(payload["seq"]),
            "lp": validate_lp(payload["lp"]) if payload["lp"] is not None else None,
            "node": validate_node(payload["node"]) if payload["node"] is not None else None,
        }
        body = json.dumps(safe, separators=(",", ":")).encode("utf-8")
        self._send(200, body, allow_origin=origin, content_type="application/json; charset=utf-8")


def _png_chunk(tag, payload):
    return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)


def _build_tray_icon_png():
    """Render the 32x32 Warframe Tile Scanner favicon as an in-memory PNG (zero external files)."""
    size = 32
    bg = b"\xef\xe7\xd0\xff"
    ink = b"\x1f\x1e\x1a\xff"
    accent = b"\xd6\x49\x3f\xff"
    clear = b"\x00\x00\x00\x00"
    rows = bytearray()
    for y in range(size):
        rows.append(0)
        for x in range(size):
            dx = max(6 - x, 0, x - 25)
            dy = max(6 - y, 0, y - 25)
            if dx * dx + dy * dy > 36:
                rows.extend(clear)
            elif 4 <= y <= 27 and (3 <= x <= 7 or 24 <= x <= 28):
                rows.extend(ink)
            elif 4 <= y <= 24 and 10 <= x <= 15:
                rows.extend(ink)
            elif 4 <= y <= 24 and 18 <= x <= 21:
                rows.extend(accent)
            else:
                rows.extend(bg)
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", zlib.compress(bytes(rows), 9))
        + _png_chunk(b"IEND", b"")
    )


def _acquire_single_instance_mutex(name=SINGLE_INSTANCE_MUTEX):
    """Atomically acquire a named per-session Windows mutex.
    Returns (handle, already_exists). On non-Windows or error, returns (None, False)."""
    if os.name != "nt":
        return None, False
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.CreateMutexW.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        ctypes.set_last_error(0)
        handle = kernel32.CreateMutexW(None, False, name)
        err = ctypes.get_last_error()
        if not handle:
            return None, False
        if err == ERROR_ALREADY_EXISTS:
            kernel32.CloseHandle(handle)
            return None, True
        return handle, False
    except Exception:
        return None, False


def _release_single_instance_mutex(handle):
    if not handle or os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        kernel32.CloseHandle(handle)
    except Exception:
        pass


def _parse_tray_window_version(title):
    """Extract the watcher version from a tray window title."""
    if not isinstance(title, str):
        return 0
    m = re.search(r"\bv(\d+)\s*$", title.strip())
    if m:
        try:
            return int(m.group(1))
        except ValueError:
            return 0
    return 0


def _reopen_existing_windows_instance(class_name, wait_timeout=0.0):
    """Ask an already-running tray instance to open the browser; optionally wait briefly for its HWND."""
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        user32.FindWindowW.restype = wintypes.HWND
        user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
        user32.RegisterWindowMessageW.restype = wintypes.UINT
        user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.PostMessageW.restype = wintypes.BOOL

        deadline = time.monotonic() + max(0.0, wait_timeout)
        hwnd = user32.FindWindowW(class_name, None)
        while not hwnd and time.monotonic() < deadline:
            time.sleep(0.05)
            hwnd = user32.FindWindowW(class_name, None)
        if not hwnd:
            return False
        reopen_msg = user32.RegisterWindowMessageW(TRAY_REOPEN_MSG_NAME)
        if reopen_msg:
            user32.PostMessageW(hwnd, reopen_msg, 0, 0)
        return True
    except Exception:
        return False


def _replace_or_reopen_windows_instance(
    class_name,
    mutex_name=SINGLE_INSTANCE_MUTEX,
    my_version=WATCHER_VERSION,
    reopen=True,
    wait_timeout=2.0,
    take_over_timeout=3.0,
):
    """Handle an existing tray instance when SINGLE_INSTANCE_MUTEX is already held.
    If the running tray is an older version, ask it to close cleanly and acquire the mutex.
    Otherwise, ask it to reopen the browser (when reopen=True) and return (None, False)."""
    if os.name != "nt":
        return None, False
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        user32.FindWindowW.restype = wintypes.HWND
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.GetWindowTextW.restype = ctypes.c_int
        user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
        user32.RegisterWindowMessageW.restype = wintypes.UINT
        user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.PostMessageW.restype = wintypes.BOOL

        deadline = time.monotonic() + max(0.0, wait_timeout)
        hwnd = user32.FindWindowW(class_name, None)
        while not hwnd and time.monotonic() < deadline:
            time.sleep(0.05)
            hwnd = user32.FindWindowW(class_name, None)
        if not hwnd:
            return None, False

        buf = ctypes.create_unicode_buffer(128)
        user32.GetWindowTextW(hwnd, buf, 128)
        running_ver = _parse_tray_window_version(buf.value)

        if running_ver > 0 and my_version > running_ver:
            user32.PostMessageW(hwnd, WindowsTray.WM_CLOSE, 0, 0)
            take_deadline = time.monotonic() + max(0.2, take_over_timeout)
            while time.monotonic() < take_deadline:
                handle, already_exists = _acquire_single_instance_mutex(mutex_name)
                if not already_exists:
                    return handle, True
                time.sleep(0.05)
            return None, False

        if reopen:
            reopen_msg = user32.RegisterWindowMessageW(TRAY_REOPEN_MSG_NAME)
            if reopen_msg:
                user32.PostMessageW(hwnd, reopen_msg, 0, 0)
        return None, False
    except Exception:
        return None, False


class WindowsTray:
    """Zero-dependency native Windows system tray icon via stdlib ctypes."""

    WM_NULL = 0x0000
    WM_CLOSE = 0x0010
    WM_DESTROY = 0x0002
    WM_ENDSESSION = 0x0016
    WM_TIMER = 0x0113
    WM_APP = 0x8000
    WM_TRAY = WM_APP + 1
    WM_UPDATE_TIP = WM_APP + 2
    WM_LBUTTONUP = 0x0202
    WM_RBUTTONUP = 0x0205
    WM_CONTEXTMENU = 0x007B

    NIF_MESSAGE = 0x01
    NIF_ICON = 0x02
    NIF_TIP = 0x04
    NIM_ADD = 0x00
    NIM_MODIFY = 0x01
    NIM_DELETE = 0x02

    MF_STRING = 0x0000
    MF_GRAYED = 0x0001
    MF_DISABLED = 0x0002
    MF_SEPARATOR = 0x0800
    TPM_RIGHTBUTTON = 0x0002
    TPM_NONOTIFY = 0x0080
    TPM_RETURNCMD = 0x0100

    ID_OPEN = 1001
    ID_QUIT = 1002
    TIMER_POLL_SHUTDOWN = 1

    def __init__(self, class_name, live_url, shutdown_event, wake_cb, on_ready=None, version=WATCHER_VERSION):
        self.class_name = class_name
        self.live_url = live_url
        self.shutdown_event = shutdown_event
        self.wake_cb = wake_cb
        self.on_ready = on_ready
        self.version = version
        self.hwnd = None
        self.hicon = None
        self.custom_icon = False
        self.icon_added = False
        self.status_text = "Watching EE.log"
        self._lock = threading.Lock()
        self._last_open_ts = 0.0
        self._wndproc_ref = None
        self._user32 = None
        self._shell32 = None

    def _open_browser(self):
        now = time.monotonic()
        if now - self._last_open_ts < 0.9:
            return
        self._last_open_ts = now
        try:
            webbrowser.open(self.live_url)
        except Exception:
            pass

    TOOLTIP_TEXT = "Tile Live"

    def set_mission(self, mission):
        label = str(mission).strip() if mission else "Watching EE.log"
        with self._lock:
            self.status_text = label

    def run(self):
        import ctypes
        from ctypes import wintypes

        LRESULT = ctypes.c_ssize_t
        WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

        class WNDCLASSEXW(ctypes.Structure):
            _fields_ = [
                ("cbSize", wintypes.UINT),
                ("style", wintypes.UINT),
                ("lpfnWndProc", WNDPROC),
                ("cbClsExtra", ctypes.c_int),
                ("cbWndExtra", ctypes.c_int),
                ("hInstance", wintypes.HINSTANCE),
                ("hIcon", wintypes.HICON),
                ("hCursor", wintypes.HANDLE),
                ("hbrBackground", wintypes.HANDLE),
                ("lpszMenuName", wintypes.LPCWSTR),
                ("lpszClassName", wintypes.LPCWSTR),
                ("hIconSm", wintypes.HICON),
            ]

        class NOTIFYICONDATAW(ctypes.Structure):
            _fields_ = [
                ("cbSize", wintypes.DWORD),
                ("hWnd", wintypes.HWND),
                ("uID", wintypes.UINT),
                ("uFlags", wintypes.UINT),
                ("uCallbackMessage", wintypes.UINT),
                ("hIcon", wintypes.HICON),
                ("szTip", ctypes.c_wchar * 128),
                ("dwState", wintypes.DWORD),
                ("dwStateMask", wintypes.DWORD),
                ("szInfo", ctypes.c_wchar * 256),
                ("uVersion", wintypes.UINT),
                ("szInfoTitle", ctypes.c_wchar * 64),
                ("dwInfoFlags", wintypes.DWORD),
            ]

        kernel32 = ctypes.windll.kernel32
        user32 = ctypes.windll.user32
        shell32 = ctypes.windll.shell32
        self._user32 = user32
        self._shell32 = shell32

        kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
        kernel32.GetModuleHandleW.restype = wintypes.HMODULE
        user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
        user32.RegisterClassExW.restype = wintypes.ATOM
        user32.UnregisterClassW.argtypes = [wintypes.LPCWSTR, wintypes.HINSTANCE]
        user32.UnregisterClassW.restype = wintypes.BOOL
        user32.CreateWindowExW.argtypes = [
            wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
            ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
            wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
        ]
        user32.CreateWindowExW.restype = wintypes.HWND
        user32.DestroyWindow.argtypes = [wintypes.HWND]
        user32.DestroyWindow.restype = wintypes.BOOL
        user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.DefWindowProcW.restype = LRESULT
        user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
        user32.RegisterWindowMessageW.restype = wintypes.UINT
        user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.PostMessageW.restype = wintypes.BOOL
        user32.PostQuitMessage.argtypes = [ctypes.c_int]
        user32.PostQuitMessage.restype = None
        user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
        user32.GetMessageW.restype = wintypes.BOOL
        user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
        user32.TranslateMessage.restype = wintypes.BOOL
        user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
        user32.DispatchMessageW.restype = LRESULT
        user32.SetTimer.argtypes = [wintypes.HWND, ctypes.c_size_t, wintypes.UINT, wintypes.LPVOID]
        user32.SetTimer.restype = ctypes.c_size_t
        user32.KillTimer.argtypes = [wintypes.HWND, ctypes.c_size_t]
        user32.KillTimer.restype = wintypes.BOOL
        user32.LoadIconW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR]
        user32.LoadIconW.restype = wintypes.HICON
        user32.CreateIconFromResourceEx.argtypes = [
            ctypes.c_char_p, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD,
            ctypes.c_int, ctypes.c_int, wintypes.UINT,
        ]
        user32.CreateIconFromResourceEx.restype = wintypes.HICON
        user32.DestroyIcon.argtypes = [wintypes.HICON]
        user32.DestroyIcon.restype = wintypes.BOOL
        user32.CreatePopupMenu.argtypes = []
        user32.CreatePopupMenu.restype = wintypes.HMENU
        user32.AppendMenuW.argtypes = [wintypes.HMENU, wintypes.UINT, ctypes.c_size_t, wintypes.LPCWSTR]
        user32.AppendMenuW.restype = wintypes.BOOL
        user32.TrackPopupMenu.argtypes = [
            wintypes.HMENU, wintypes.UINT, ctypes.c_int, ctypes.c_int,
            ctypes.c_int, wintypes.HWND, wintypes.LPVOID,
        ]
        user32.TrackPopupMenu.restype = wintypes.BOOL
        user32.DestroyMenu.argtypes = [wintypes.HMENU]
        user32.DestroyMenu.restype = wintypes.BOOL
        user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
        user32.GetCursorPos.restype = wintypes.BOOL
        user32.SetForegroundWindow.argtypes = [wintypes.HWND]
        user32.SetForegroundWindow.restype = wintypes.BOOL
        shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
        shell32.Shell_NotifyIconW.restype = wintypes.BOOL

        hinst = kernel32.GetModuleHandleW(None)
        wm_taskbar = user32.RegisterWindowMessageW("TaskbarCreated")
        wm_reopen = user32.RegisterWindowMessageW(TRAY_REOPEN_MSG_NAME)

        png = _build_tray_icon_png()
        hicon = user32.CreateIconFromResourceEx(png, len(png), True, 0x00030000, 32, 32, 0)
        if hicon:
            self.hicon = hicon
            self.custom_icon = True
        else:
            self.hicon = user32.LoadIconW(None, ctypes.cast(32512, wintypes.LPCWSTR))
            self.custom_icon = False

        def make_nid(hwnd, tip_text):
            nid = NOTIFYICONDATAW()
            nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
            nid.hWnd = hwnd
            nid.uID = 1
            nid.uFlags = self.NIF_MESSAGE | self.NIF_ICON | self.NIF_TIP
            nid.uCallbackMessage = self.WM_TRAY
            nid.hIcon = self.hicon
            nid.szTip = tip_text[:127]
            return nid

        def current_tip():
            return self.TOOLTIP_TEXT[:127]

        def show_menu(hwnd):
            hmenu = user32.CreatePopupMenu()
            if not hmenu:
                return
            try:
                with self._lock:
                    st = self.status_text
                user32.AppendMenuW(
                    hmenu, self.MF_STRING | self.MF_DISABLED | self.MF_GRAYED, 0,
                    f"Tile Live (v{self.version})",
                )
                user32.AppendMenuW(
                    hmenu, self.MF_STRING | self.MF_DISABLED | self.MF_GRAYED, 0,
                    st[:64],
                )
                user32.AppendMenuW(hmenu, self.MF_SEPARATOR, 0, None)
                user32.AppendMenuW(hmenu, self.MF_STRING, self.ID_OPEN, "Open in Browser")
                user32.AppendMenuW(hmenu, self.MF_STRING, self.ID_QUIT, "Quit")

                pt = wintypes.POINT()
                user32.GetCursorPos(ctypes.byref(pt))
                user32.SetForegroundWindow(hwnd)
                cmd = user32.TrackPopupMenu(
                    hmenu,
                    self.TPM_RIGHTBUTTON | self.TPM_RETURNCMD | self.TPM_NONOTIFY,
                    pt.x, pt.y, 0, hwnd, None,
                )
                user32.PostMessageW(hwnd, self.WM_NULL, 0, 0)
            finally:
                user32.DestroyMenu(hmenu)

            if cmd == self.ID_OPEN:
                self._open_browser()
            elif cmd == self.ID_QUIT:
                self.shutdown_event.set()
                self.wake_cb()
                user32.PostQuitMessage(0)

        added = False

        def remove_icon(hwnd):
            nonlocal added
            if added:
                nid_del = make_nid(hwnd, "")
                shell32.Shell_NotifyIconW(self.NIM_DELETE, ctypes.byref(nid_del))
                added = False
                self.icon_added = False

        def wndproc(hwnd, msg, wparam, lparam):
            nonlocal added
            if msg == self.WM_TRAY:
                ev = lparam & 0xFFFF
                if ev == self.WM_LBUTTONUP:
                    self._open_browser()
                elif ev in (self.WM_RBUTTONUP, self.WM_CONTEXTMENU):
                    show_menu(hwnd)
                return 0
            if msg == self.WM_UPDATE_TIP:
                if added:
                    nid_upd = make_nid(hwnd, current_tip())
                    shell32.Shell_NotifyIconW(self.NIM_MODIFY, ctypes.byref(nid_upd))
                return 0
            if wm_reopen and msg == wm_reopen:
                self._open_browser()
                return 0
            if wm_taskbar and msg == wm_taskbar:
                nid_add = make_nid(hwnd, current_tip())
                if shell32.Shell_NotifyIconW(self.NIM_ADD, ctypes.byref(nid_add)):
                    added = True
                    self.icon_added = True
                return 0
            if msg == self.WM_TIMER and wparam == self.TIMER_POLL_SHUTDOWN:
                if self.shutdown_event.is_set():
                    user32.PostQuitMessage(0)
                return 0
            if msg == self.WM_ENDSESSION:
                if not wparam:
                    return 0
                remove_icon(hwnd)
                self.shutdown_event.set()
                self.wake_cb()
                user32.PostQuitMessage(0)
                return 0
            if msg == self.WM_CLOSE:
                self.shutdown_event.set()
                self.wake_cb()
                user32.PostQuitMessage(0)
                return 0
            if msg == self.WM_DESTROY:
                user32.PostQuitMessage(0)
                return 0
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        self._wndproc_ref = WNDPROC(wndproc)
        wc = WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
        wc.lpfnWndProc = self._wndproc_ref
        wc.hInstance = hinst
        wc.hIcon = self.hicon
        wc.hIconSm = self.hicon
        wc.lpszClassName = self.class_name

        atom = user32.RegisterClassExW(ctypes.byref(wc))
        if not atom:
            if self.custom_icon and self.hicon:
                user32.DestroyIcon(self.hicon)
                self.hicon = None
            return False

        win_title = f"TileLive v{self.version}"
        hwnd = user32.CreateWindowExW(
            0, self.class_name, win_title, 0,
            0, 0, 0, 0, None, None, hinst, None,
        )
        if not hwnd:
            user32.UnregisterClassW(self.class_name, hinst)
            if self.custom_icon and self.hicon:
                user32.DestroyIcon(self.hicon)
                self.hicon = None
            return False

        with self._lock:
            self.hwnd = hwnd

        nid = make_nid(hwnd, current_tip())
        added = bool(shell32.Shell_NotifyIconW(self.NIM_ADD, ctypes.byref(nid)))
        self.icon_added = added
        user32.SetTimer(hwnd, self.TIMER_POLL_SHUTDOWN, 200, None)

        if self.on_ready:
            try:
                self.on_ready()
            except Exception:
                pass

        try:
            msg = wintypes.MSG()
            while not self.shutdown_event.is_set():
                ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if ret <= 0:
                    break
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        except KeyboardInterrupt:
            self.shutdown_event.set()
            self.wake_cb()
        finally:
            user32.KillTimer(hwnd, self.TIMER_POLL_SHUTDOWN)
            remove_icon(hwnd)
            with self._lock:
                self.hwnd = None
            user32.DestroyWindow(hwnd)
            user32.UnregisterClassW(self.class_name, hinst)
            if self.custom_icon and self.hicon:
                user32.DestroyIcon(self.hicon)
                self.hicon = None
        return True


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="Live EE.log watcher for Warframe Tile Scanner.")
    p.add_argument("--version", action="version", version=f"watcher.pyw v{WATCHER_VERSION}")
    p.add_argument("--log", dest="log_path", default=None, help="Path to Warframe EE.log")
    p.add_argument("--port", type=int, default=0, help="Local port (0 = ephemeral, or 1024-65535)")
    p.add_argument("--no-open", action="store_true", help="Do not open the browser automatically")
    p.add_argument("--no-tray", action="store_true", help="Disable the Windows system tray icon")
    p.add_argument("--dev", action="store_true", help="Allow localhost/127.0.0.1 origins and open local dev URL")
    args = p.parse_args(argv)
    if args.port != 0 and not (1024 <= args.port <= 65535):
        p.error("--port must be 0 (ephemeral) or between 1024 and 65535")
    return args


def main(argv=None):
    args = parse_args(argv)
    use_tray = os.name == "nt" and not args.no_tray
    is_default_singleton = use_tray and not args.dev and args.port == 0 and args.log_path is None
    tray_class = TRAY_CLASS_PROD if is_default_singleton else f"{TRAY_CLASS_DEV}_{os.getpid()}"

    mutex_handle = None
    if is_default_singleton:
        mutex_handle, already_exists = _acquire_single_instance_mutex(SINGLE_INSTANCE_MUTEX)
        if already_exists:
            mutex_handle, replaced = _replace_or_reopen_windows_instance(
                tray_class,
                mutex_name=SINGLE_INSTANCE_MUTEX,
                my_version=WATCHER_VERSION,
                reopen=not args.no_open,
                wait_timeout=2.0,
            )
            if not replaced:
                return 0

    log_path = os.path.abspath(os.path.expanduser(args.log_path)) if args.log_path else detect_ee_log()
    token = secrets.token_urlsafe(16)
    shutdown_event = threading.Event()
    state = LiveState(shutdown_event)

    try:
        server = LiveHTTPServer(("127.0.0.1", args.port), LiveRequestHandler, state, token, args.dev)
    except OSError as err:
        _release_single_instance_mutex(mutex_handle)
        show_error(f"Could not start Tile Live watcher on 127.0.0.1:{args.port}\n\n{err}")
        return 1

    port = server.server_address[1]
    live_url = f"{DEV_URL if args.dev else PROD_URL}#live={port}.{token}"

    def open_initial_browser():
        if not args.no_open:
            try:
                webbrowser.open(live_url)
            except Exception:
                pass

    tray = (
        WindowsTray(tray_class, live_url, shutdown_event, state.wake_all, on_ready=open_initial_browser)
        if use_tray
        else None
    )

    watcher = LogWatcher(
        log_path,
        state,
        shutdown_event,
        on_mission=tray.set_mission if tray else None,
    )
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

    safe_print(f"Tile Live (v{WATCHER_VERSION})")
    safe_print(f"Watching: {log_path}")
    if not os.path.exists(log_path):
        safe_print("  (Waiting for Warframe to create EE.log...)")
    safe_print(f"Open:     {live_url}")
    safe_print("Right-click the tray icon to quit (or press Ctrl+C).\n" if tray else "Press Ctrl+C to stop.\n")

    if not tray:
        open_initial_browser()

    exit_code = 0
    try:
        if tray:
            if not tray.run():
                if sys.stdout is None:
                    show_error("Could not initialize the Windows system tray icon.")
                    exit_code = 1
                else:
                    open_initial_browser()
                    while not shutdown_event.is_set():
                        shutdown_event.wait(0.2)
        else:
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
        _release_single_instance_mutex(mutex_handle)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
