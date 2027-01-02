import http.client
import importlib.machinery
import importlib.util
import io
import json
import os
import socket
import struct
import tempfile
import threading
import time
import unittest
import zlib
from types import SimpleNamespace
from unittest import mock


def _load_watcher():
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "watcher.pyw")
    loader = importlib.machinery.SourceFileLoader("watcher", path)
    spec = importlib.util.spec_from_loader("watcher", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


watcher = _load_watcher()


class WatcherTestMixin:
    def start_server(self, log_path, token="TestToken1234567890abcd", dev_mode=False):
        self.shutdown_event = threading.Event()
        self.state = watcher.LiveState(self.shutdown_event)
        self.server = watcher.LiveHTTPServer(
            ("127.0.0.1", 0),
            watcher.LiveRequestHandler,
            self.state,
            token,
            dev_mode=dev_mode,
        )
        self.port = self.server.server_address[1]
        self.token = token
        self.log_watcher = watcher.LogWatcher(log_path, self.state, self.shutdown_event, quiet=True)
        self.log_watcher.start()
        self.server_thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        self.server_thread.start()

    def stop_server(self):
        if getattr(self, "shutdown_event", None):
            self.shutdown_event.set()
        if getattr(self, "state", None):
            self.state.wake_all()
        if getattr(self, "server", None):
            self.server.shutdown()
            self.server.server_close()
        if getattr(self, "server_thread", None):
            self.server_thread.join(timeout=1.5)
        if getattr(self, "log_watcher", None):
            self.log_watcher.join(timeout=1.5)

    def request(self, method, path, headers=None, body=None, timeout=5.0):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            data = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, hdrs, data
        finally:
            conn.close()


class TestWatcherSecurity(unittest.TestCase, WatcherTestMixin):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.log_path = os.path.join(self.td.name, "EE.log")
        with open(self.log_path, "wb") as f:
            f.write(
                b"1.000 Sys [Info]: Private path C:\\Users\\SecretUser\\EE.log\r\n"
                b"10.000 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)\r\n"
                b"11.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/SafeCode1234.lp\r\n"
            )
        self.start_server(self.log_path, dev_mode=False)
        deadline = time.monotonic() + 2.0
        while self.state.seq < 1 and time.monotonic() < deadline:
            time.sleep(0.02)

    def tearDown(self):
        self.stop_server()
        self.td.cleanup()

    def test_responses_omit_server_header(self):
        # Unauthenticated 403, preflight 204, unauthorized 401, and valid 200 must omit Server:
        cases = [
            ("GET", "/state", {}),
            ("GET", "/state", {"Origin": "https://evil.com"}),
            ("OPTIONS", "/state", {"Origin": watcher.PROD_ORIGIN}),
            ("GET", "/state", {"Origin": watcher.PROD_ORIGIN}),
            ("GET", "/state?after=-1", {"Origin": watcher.PROD_ORIGIN, "X-Live-Token": self.token}),
        ]
        for method, path, req_hdrs in cases:
            _, hdrs, _ = self.request(method, path, req_hdrs)
            self.assertNotIn("server", hdrs, f"Unexpected Server header on {method} {path}: {hdrs}")
            joined = " ".join(f"{k}:{v}" for k, v in hdrs.items()).lower()
            self.assertNotIn("tilescanner", joined)
            self.assertNotIn("python", joined)

    def test_dns_rebinding_host_blocked(self):
        status, hdrs, body = self.request(
            "GET",
            "/state",
            {
                "Host": f"evil.com:{self.port}",
                "Origin": watcher.PROD_ORIGIN,
                "X-Live-Token": self.token,
            },
        )
        self.assertEqual(status, 403)
        self.assertNotIn("access-control-allow-origin", hdrs)
        self.assertEqual(body, b"")

    def test_missing_or_unauthorized_origin_blocked(self):
        for headers in [
            {"X-Live-Token": self.token},
            {"Origin": "https://evil.com", "X-Live-Token": self.token},
            {"Origin": "https://johnwf01.github.io.evil.com", "X-Live-Token": self.token},
            {"Origin": "http://127.0.0.1:8080", "X-Live-Token": self.token},
            {"Origin": "http://localhost:8080", "X-Live-Token": self.token},
        ]:
            status, hdrs, body = self.request("GET", "/state", headers)
            self.assertEqual(status, 403, f"Expected 403 for headers {headers}")
            self.assertNotIn("access-control-allow-origin", hdrs)
            self.assertEqual(body, b"")

    def test_options_preflight_cors_and_pna_headers(self):
        status, hdrs, body = self.request(
            "OPTIONS",
            "/state",
            {"Origin": watcher.PROD_ORIGIN},
        )
        self.assertEqual(status, 204)
        self.assertEqual(body, b"")
        self.assertEqual(hdrs.get("access-control-allow-origin"), watcher.PROD_ORIGIN)
        self.assertEqual(hdrs.get("access-control-allow-private-network"), "true")
        self.assertEqual(hdrs.get("access-control-allow-headers"), "X-Live-Token")
        self.assertEqual(hdrs.get("vary"), "Origin")
        self.assertEqual(hdrs.get("cache-control"), "no-store")

    def test_token_auth_required_and_cors_visible_on_401(self):
        for bad_headers in [
            {"Origin": watcher.PROD_ORIGIN},
            {"Origin": watcher.PROD_ORIGIN, "X-Live-Token": "wrong-token-value"},
        ]:
            status, hdrs, body = self.request("GET", "/state", bad_headers)
            self.assertEqual(status, 401)
            self.assertEqual(hdrs.get("access-control-allow-origin"), watcher.PROD_ORIGIN)
            self.assertEqual(body, b"")

    def test_disallowed_methods_paths_and_bodies(self):
        authed = {"Origin": watcher.PROD_ORIGIN, "X-Live-Token": self.token}
        for method in ("POST", "PUT", "DELETE", "PATCH", "HEAD"):
            status, hdrs, _ = self.request(method, "/state", authed)
            self.assertEqual(status, 405, f"Expected 405 for {method}")
            self.assertEqual(hdrs.get("allow"), "GET, OPTIONS")

        status, _, _ = self.request("GET", "/unknown", authed)
        self.assertEqual(status, 404)

        status, _, _ = self.request("GET", "/state?after=notanint", authed)
        self.assertEqual(status, 400)

        status, _, _ = self.request("GET", "/state", {**authed, "Content-Length": "4"}, body=b"test")
        self.assertEqual(status, 400)

    def test_response_contains_no_pii_or_paths_and_validates_payload(self):
        authed = {"Origin": watcher.PROD_ORIGIN, "X-Live-Token": self.token}
        status, _, body = self.request("GET", "/state?after=-1", authed)
        self.assertEqual(status, 200)
        text = body.decode("utf-8")
        self.assertNotIn("SecretUser", text)
        self.assertNotIn(self.td.name, text)
        payload = json.loads(text)
        self.assertEqual(
            payload,
            {
                "v": watcher.WATCHER_VERSION,
                "seq": 1,
                "lp": "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/SafeCode1234.lp",
                "node": "SolNode232",
            },
        )

        # Rejects invalid .lp strings (traversal, PlayerShip, bad chars)
        self.assertIsNone(watcher.validate_lp("/Lotus/Levels/Proc/Zariman/../Secret/Bad.lp"))
        self.assertIsNone(watcher.validate_lp("/Lotus/Levels/Proc/PlayerShip/Liset/Orbiter.lp"))
        self.assertIsNone(watcher.validate_lp("/Lotus/Levels/Proc/Zariman/Mission/Bad<script>.lp"))
        self.assertIsNone(watcher.validate_node("SolNode232;drop"))

    def test_dev_origin_allowlist(self):
        self.assertFalse(watcher.is_allowed_origin("http://127.0.0.1:8080", dev_mode=False))
        self.assertTrue(watcher.is_allowed_origin("http://127.0.0.1:8080", dev_mode=True))
        self.assertTrue(watcher.is_allowed_origin("http://localhost:3000", dev_mode=True))
        self.assertFalse(watcher.is_allowed_origin("http://127.0.0.1:99999", dev_mode=True))
        self.assertFalse(watcher.is_allowed_origin("https://evil.com", dev_mode=True))

    def test_concurrency_cap_returns_503(self):
        authed = {"Origin": watcher.PROD_ORIGIN, "X-Live-Token": self.token}
        # Exhaust all 8 semaphore slots
        acquired = 0
        while self.server.req_sem.acquire(blocking=False):
            acquired += 1
        try:
            self.assertEqual(acquired, watcher.MAX_CONCURRENT_REQUESTS)
            status, hdrs, _ = self.request("GET", "/state?after=-1", authed)
            self.assertEqual(status, 503)
            self.assertEqual(hdrs.get("access-control-allow-origin"), watcher.PROD_ORIGIN)
        finally:
            for _ in range(acquired):
                self.server.req_sem.release()

    def test_parse_event_handles_client_prio_lines_and_deduplicates_host(self):
        prio_line = (
            b"412.104 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/"
            b"ClientPrio1234.lp: 0, prio: 1, layer: 0, (0, 0, 0, 1), autonomous: 0"
        )
        ev = watcher.parse_event(prio_line)
        self.assertEqual(
            ev,
            (
                "lp",
                "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/ClientPrio1234.lp",
                "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival",
            ),
        )
        # Non-prio trailing text on Sys [Info] must remain rejected
        self.assertIsNone(
            watcher.parse_event(
                b"413.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/"
                b"ClientPrio1234.lp(4294967295) finished loading resources, connect mode=0"
            )
        )
        # Host bare + prio pair deduplicates to one emission in LogScanner
        scanner = watcher.LogScanner()
        bare = watcher.parse_event(
            b"412.100 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/ClientPrio1234.lp"
        )
        self.assertIsNotNone(scanner.feed(bare))
        self.assertIsNone(scanner.feed(ev))

    def test_non_ascii_token_and_malformed_target_return_clean_http_errors(self):
        def send_raw(payload):
            with socket.create_connection(("127.0.0.1", self.port), timeout=2.0) as s:
                s.sendall(payload)
                return s.recv(4096)

        # Non-ASCII X-Live-Token must return 401 (never TypeError in hmac.compare_digest)
        raw_tok = (
            b"GET /state?after=-1 HTTP/1.1\r\n"
            + f"Host: 127.0.0.1:{self.port}\r\n".encode("ascii")
            + f"Origin: {watcher.PROD_ORIGIN}\r\n".encode("ascii")
            + b"X-Live-Token: \xe9\r\n\r\n"
        )
        resp = send_raw(raw_tok)
        self.assertTrue(resp.startswith(b"HTTP/1.1 401 "), resp[:80])

        # Malformed absolute-form target must return 400 (never ValueError in urlsplit)
        for method in (b"GET", b"OPTIONS"):
            raw_bad = (
                method + b" http://[bad]/state HTTP/1.1\r\n"
                + f"Host: 127.0.0.1:{self.port}\r\n".encode("ascii")
                + f"Origin: {watcher.PROD_ORIGIN}\r\n\r\n".encode("ascii")
            )
            resp = send_raw(raw_bad)
            self.assertTrue(resp.startswith(b"HTTP/1.1 400 "), resp[:80])

    def test_aborted_long_polls_release_semaphore_slots_promptly(self):
        # Open and immediately close MAX_CONCURRENT_REQUESTS authenticated long-polls
        req_bytes = (
            b"GET /state?after=0 HTTP/1.1\r\n"
            + f"Host: 127.0.0.1:{self.port}\r\n".encode("ascii")
            + f"Origin: {watcher.PROD_ORIGIN}\r\n".encode("ascii")
            + f"X-Live-Token: {self.token}\r\n\r\n".encode("ascii")
        )
        for _ in range(watcher.MAX_CONCURRENT_REQUESTS):
            s = socket.create_connection(("127.0.0.1", self.port), timeout=2.0)
            s.sendall(req_bytes)
            s.close()

        # Slots must free up well below the 20s long-poll timeout
        deadline = time.monotonic() + 2.0
        authed = {"Origin": watcher.PROD_ORIGIN, "X-Live-Token": self.token}
        status = 503
        while time.monotonic() < deadline:
            status, _, _ = self.request("GET", "/state?after=-1", authed)
            if status == 200:
                break
            time.sleep(0.05)
        self.assertEqual(status, 200)

    def test_safe_print_handles_legacy_codepages_and_scan_initial_edge_cases(self):
        # safe_print must never raise UnicodeEncodeError on legacy ASCII/CP437 streams
        buf = io.BytesIO()
        stream = io.TextIOWrapper(buf, encoding="ascii")
        watcher.safe_print("Warframe Tile Scanner \u2014 Live Mode (\u043f\u0440\u0438\u0432\u0435\u0442)", stream=stream)
        self.assertIn("Warframe Tile Scanner", buf.getvalue().decode("ascii"))

        with tempfile.TemporaryDirectory() as td:
            log_path = os.path.join(td, "EE.log")
            # 1. Trailing unterminated .lp line at EOF is completed by poll_once
            with open(log_path, "wb") as f:
                f.write(
                    b"10.000 Sys [Info]: /Lotus/Levels/Proc/Grineer/GrineerGalleonDisruption/FirstCode1234.lp\r\n"
                    b"20.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Split"
                )
            ev = threading.Event()
            st = watcher.LiveState(ev)
            lw = watcher.LogWatcher(log_path, st, ev, quiet=True)
            lw.scan_initial()
            self.assertTrue(st.lp and st.lp.endswith("FirstCode1234.lp"))
            with open(log_path, "ab") as f:
                f.write(b"Code9999.lp\r\n")
            lw.poll_once()
            self.assertTrue(st.lp and st.lp.endswith("SplitCode9999.lp"))

            # 2. Transient PermissionError during scan_initial open() does not skip file history
            st2 = watcher.LiveState(ev)
            lw2 = watcher.LogWatcher(log_path, st2, ev, quiet=True)
            with mock.patch("builtins.open", side_effect=PermissionError("locked")):
                lw2.scan_initial()
            self.assertEqual(lw2.offset, 0)
            lw2.poll_once()
            self.assertTrue(st2.lp and st2.lp.endswith("SplitCode9999.lp"))

            # 3. Pending launch line before EOF is preserved across scan_initial -> poll_once
            launch_log = os.path.join(td, "EE_pending_launch.log")
            with open(launch_log, "wb") as f:
                f.write(
                    b"10.000 Sys [Info]: launching level for SolNode100 (/Lotus/Levels/Proc/Grineer/GrineerGalleonDisruption)\r\n"
                    b"11.000 Sys [Info]: /Lotus/Levels/Proc/Grineer/GrineerGalleonDisruption/FirstCode1234.lp\r\n"
                    b"20.000 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)\r\n"
                )
            st3 = watcher.LiveState(ev)
            lw3 = watcher.LogWatcher(launch_log, st3, ev, quiet=True)
            lw3.scan_initial()
            self.assertEqual(st3.node, "SolNode100")
            self.assertTrue(st3.lp and st3.lp.endswith("FirstCode1234.lp"))
            with open(launch_log, "ab") as f:
                f.write(b"21.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/NextCode5678.lp\r\n")
            lw3.poll_once()
            self.assertEqual(st3.node, "SolNode232")
            self.assertTrue(st3.lp and st3.lp.endswith("NextCode5678.lp"))

            # 4. Pending launch on a fresh log with no prior .lp still attaches node once .lp arrives
            fresh_log = os.path.join(td, "EE_fresh_launch.log")
            with open(fresh_log, "wb") as f:
                f.write(
                    b"5.000 Sys [Info]: launching level for TauNode42 (/Lotus/Levels/Proc/TauFornax/CasinoToDocksCascade)\r\n"
                )
            st4 = watcher.LiveState(ev)
            lw4 = watcher.LogWatcher(fresh_log, st4, ev, quiet=True)
            lw4.scan_initial()
            self.assertIsNone(st4.lp)
            with open(fresh_log, "ab") as f:
                f.write(b"6.000 Sys [Info]: /Lotus/Levels/Proc/TauFornax/CasinoToDocksCascade/FreshTau1234.lp\r\n")
            lw4.poll_once()
            self.assertEqual(st4.node, "TauNode42")
            self.assertTrue(st4.lp and st4.lp.endswith("FreshTau1234.lp"))

            # Mid-mission startup right between launching level and partial .lp line after PlayerShip
            mid_log = os.path.join(td, "mid_EE.log")
            with open(mid_log, "wb") as f:
                f.write(
                    b"1.000 Sys [Info]: launching level for SolNode167 (/Lotus/Levels/Proc/Infestation/InfestedCorpusShipPurify)\r\n"
                    b"2.000 Sys [Info]: /Lotus/Levels/Proc/Infestation/InfestedCorpusShipPurify/FirstRun1234.lp\r\n"
                    b"3.000 Sys [Info]: /Lotus/Levels/Proc/PlayerShip/Liset/Orbiter1234.lp\r\n"
                    b"4.000 Sys [Info]: launching level for SolNode400 (/Lotus/Levels/Proc/Orokin/OrokinTowerExterminate)\r\n"
                    b"5.000 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinTowerExt"
                )
            st5 = watcher.LiveState(ev)
            lw5 = watcher.LogWatcher(mid_log, st5, ev, quiet=True)
            lw5.scan_initial()
            self.assertEqual(st5.node, "SolNode167")
            self.assertTrue(st5.lp and st5.lp.endswith("FirstRun1234.lp"))
            with open(mid_log, "ab") as f:
                f.write(b"erminate/SecondRun5678.lp\r\n")
            lw5.poll_once()
            self.assertEqual(st5.node, "SolNode400")
            self.assertTrue(st5.lp and st5.lp.endswith("SecondRun5678.lp"))


class TestWatcherLogWatching(unittest.TestCase, WatcherTestMixin):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.log_path = os.path.join(self.td.name, "EE.log")
        with open(self.log_path, "wb") as f:
            f.write(
                b"\xef\xbb\xbf10.000 Sys [Info]: launching level for SolNode177_EliteAlert (/Lotus/Levels/Proc/Grineer/GrineerGalleonDisruption)\r\n"
                b"11.000 Sys [Info]: /Lotus/Levels/Proc/Grineer/GrineerGalleonDisruption/StartCode1234.lp\r\n"
            )
        self.start_server(self.log_path, dev_mode=True)
        deadline = time.monotonic() + 2.0
        while self.state.seq < 1 and time.monotonic() < deadline:
            time.sleep(0.02)

    def tearDown(self):
        self.stop_server()
        self.td.cleanup()

    def test_startup_reverse_scan_and_immediate_long_poll_wake(self):
        authed = {"Origin": "http://127.0.0.1:8080", "X-Live-Token": self.token}
        status, _, body = self.request("GET", "/state?after=-1", authed)
        self.assertEqual(status, 200)
        initial = json.loads(body)
        self.assertEqual(initial["seq"], 1)
        self.assertEqual(initial["node"], "SolNode177_EliteAlert")
        self.assertTrue(initial["lp"].endswith("StartCode1234.lp"))

        # Start an in-flight long-poll waiting for seq > 1
        result = {}

        def poll_waiter():
            result["resp"] = self.request("GET", "/state?after=1", authed, timeout=5.0)

        t = threading.Thread(target=poll_waiter)
        t.start()
        time.sleep(0.1)

        t_write = time.monotonic()
        with open(self.log_path, "ab") as f:
            f.write(
                b"20.000 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)\r\n"
                b"21.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/LiveNext5678.lp\r\n"
            )
        t.join(timeout=2.0)
        elapsed = time.monotonic() - t_write

        self.assertFalse(t.is_alive(), "Long-poll did not wake up")
        self.assertLess(elapsed, 1.0, f"Long-poll wake took too long: {elapsed:.3f}s")
        status, _, body = result["resp"]
        self.assertEqual(status, 200)
        nxt = json.loads(body)
        self.assertEqual(nxt["seq"], 2)
        self.assertEqual(nxt["node"], "SolNode232")
        self.assertTrue(nxt["lp"].endswith("LiveNext5678.lp"))

    def test_playership_clears_pending_node_and_preserves_last_mission(self):
        authed = {"Origin": "http://127.0.0.1:8080", "X-Live-Token": self.token}
        with open(self.log_path, "ab") as f:
            f.write(b"15.000 Sys [Info]: /Lotus/Levels/Proc/PlayerShip/Liset/Orbiter1234.lp\r\n")
            f.write(b"15.500 Sys [Info]: launching level for SolNode907 (/Lotus/Levels/Proc/Space/SpaceGrineerInterceptionProcLevel)\r\n")
            f.write(b"15.800 Sys [Info]: /Lotus/Levels/Proc/Space/SpaceGrineerInterceptionProcLevel/WgwP39zptA.lp\r\n")
            f.write(b"16.000 Sys [Warning]: Ignoring dep: /Lotus/Levels/Proc/Orokin/OrokinTowerDefense/WarnIgnored1.lp\r\n")
        expected_size = os.path.getsize(self.log_path)
        deadline = time.monotonic() + 2.0
        while self.log_watcher.offset < expected_size and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertGreaterEqual(self.log_watcher.offset, expected_size)

        # Last mission must still be preserved after returning to Orbiter
        status, _, body = self.request("GET", "/state?after=-1", authed)
        self.assertEqual(status, 200)
        cur = json.loads(body)
        self.assertEqual(cur["seq"], 1)
        self.assertTrue(cur["lp"].endswith("StartCode1234.lp"))

        # Subsequent .lp without launch line must NOT inherit old SolNode177
        with open(self.log_path, "ab") as f:
            f.write(b"25.000 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinTowerDefense/NoNodeAfterShip.lp\r\n")
        deadline = time.monotonic() + 2.0
        while self.state.seq < 2 and time.monotonic() < deadline:
            time.sleep(0.05)

        status, _, body = self.request("GET", "/state?after=-1", authed)
        cur = json.loads(body)
        self.assertEqual(cur["seq"], 2)
        self.assertIsNone(cur["node"])
        self.assertTrue(cur["lp"].endswith("NoNodeAfterShip.lp"))

    @unittest.skipUnless(os.name == "nt", "Windows FILE_SHARE_DELETE test")
    def test_open_log_readonly_allows_concurrent_delete_and_rename_on_windows(self):
        with tempfile.TemporaryDirectory() as td:
            missing = os.path.join(td, "does_not_exist.log")
            with self.assertRaises(FileNotFoundError):
                watcher._open_log_readonly(missing)

            p_del = os.path.join(td, "delete_me.log")
            with open(p_del, "wb") as f:
                f.write(b"hello world\r\n")
            with watcher._open_log_readonly(p_del) as rf:
                self.assertEqual(rf.read(5), b"hello")
                # Must succeed while rf is still open (proves FILE_SHARE_DELETE is set)
                os.remove(p_del)
                self.assertEqual(rf.read(), b" world\r\n")

            p_ren = os.path.join(td, "rename_me.log")
            p_dst = os.path.join(td, "renamed.log")
            with open(p_ren, "wb") as f:
                f.write(b"rotated\r\n")
            with watcher._open_log_readonly(p_ren) as rf:
                os.rename(p_ren, p_dst)
                self.assertEqual(rf.read(), b"rotated\r\n")

    def test_delete_and_recreate_log_on_windows_without_file_lock(self):
        authed = {"Origin": "http://127.0.0.1:8080", "X-Live-Token": self.token}
        # Must succeed on Windows (proving watcher.pyw holds no open handle)
        os.remove(self.log_path)
        time.sleep(0.1)
        with open(self.log_path, "wb") as f:
            f.write(
                b"1.000 Sys [Info]: launching level for ClanNode2 (/Lotus/Levels/Proc/Grineer/GrineerForestDefense)\r\n"
                b"2.000 Sys [Info]: /Lotus/Levels/Proc/Grineer/GrineerForestDefense/AfterRestart99.lp\r\n"
            )
        deadline = time.monotonic() + 2.0
        while self.state.seq < 2 and time.monotonic() < deadline:
            time.sleep(0.05)

        status, _, body = self.request("GET", "/state?after=-1", authed)
        self.assertEqual(status, 200)
        cur = json.loads(body)
        self.assertEqual(cur["seq"], 2)
        self.assertEqual(cur["node"], "ClanNode2")
        self.assertTrue(cur["lp"].endswith("AfterRestart99.lp"))

    def test_posix_ctime_changes_on_append_do_not_reset_offset(self):
        # On Linux/POSIX, st_ctime_ns updates on every write() and must NOT trigger recreated=True.
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "EE.log")
            line1 = (
                b"10.000 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)\n"
                b"11.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/PosixOne1234.lp\n"
            )
            line2 = b"12.000 Sys [Info]: some unrelated chat/net line\n"
            with open(p, "wb") as f:
                f.write(line1)

            ev = threading.Event()
            st_obj = watcher.LiveState(ev)
            w = watcher.LogWatcher(p, st_obj, ev, quiet=True)

            # Simulate POSIX stat where st_ctime_ns advances on every write while st_ino stays identical
            real_stat = os.stat
            ctime_tick = [1_000_000]

            def fake_stat(path):
                r = real_stat(path)
                ctime_tick[0] += 500_000
                return SimpleNamespace(
                    st_size=r.st_size,
                    st_ino=987654,
                    st_ctime_ns=ctime_tick[0],
                )

            with mock.patch.object(watcher.os, "name", "posix"), mock.patch.object(watcher.os, "stat", side_effect=fake_stat):
                w.scan_initial()
                self.assertEqual(st_obj.seq, 1)
                self.assertEqual(w.offset, len(line1))

                with open(p, "ab") as f:
                    f.write(line2)
                w.poll_once()

                # Must NOT reset offset or re-emit mission #1!
                self.assertEqual(st_obj.seq, 1)
                self.assertEqual(w.offset, len(line1) + len(line2))


class TestWatcherTrayAndHeadless(unittest.TestCase):
    def test_tray_icon_png_is_valid_32x32_rgba(self):
        png = watcher._build_tray_icon_png()
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        width, height, bit_depth, color_type = struct.unpack(">IIBB", png[16:26])
        self.assertEqual((width, height, bit_depth, color_type), (32, 32, 8, 6))
        # Verify 4-bar drafting palette pixels match favicon.svg
        idat_len = struct.unpack(">I", png[33:37])[0]
        raw = zlib.decompress(png[41:41 + idat_len])
        def px(x, y):
            off = y * (1 + 32 * 4) + 1 + x * 4
            return raw[off:off + 4]
        self.assertEqual(px(0, 0), b"\x00\x00\x00\x00")      # rounded transparent corner
        self.assertEqual(px(8, 12), b"\xef\xe7\xd0\xff")     # warm drafting paper background
        self.assertEqual(px(5, 12), b"\x1f\x1e\x1a\xff")     # bar 1 (ink)
        self.assertEqual(px(12, 12), b"\x1f\x1e\x1a\xff")    # bar 2 (ink)
        self.assertEqual(px(19, 12), b"\xd6\x49\x3f\xff")    # bar 3 (red accent)
        self.assertEqual(px(26, 26), b"\x1f\x1e\x1a\xff")    # bar 4 (ink, full height)
        self.assertEqual(px(19, 26), b"\xef\xe7\xd0\xff")    # below shorter center bar 3

    def test_safe_print_handles_pythonw_none_streams(self):
        with mock.patch.object(watcher.sys, "stdout", None):
            watcher.safe_print("should not raise under pythonw")

    def test_show_error_writes_to_non_tty_stderr_without_messagebox(self):
        buf = io.StringIO()
        with mock.patch.object(watcher.sys, "stderr", buf):
            if os.name == "nt":
                import ctypes

                with mock.patch.object(ctypes.windll.user32, "MessageBoxW") as mb:
                    watcher.show_error("port busy")
                    mb.assert_not_called()
            else:
                watcher.show_error("port busy")
        self.assertIn("port busy", buf.getvalue())

    @unittest.skipUnless(os.name == "nt", "Windows-only system tray test")
    def test_show_error_uses_messagebox_only_when_stderr_is_none(self):
        import ctypes

        with mock.patch.object(watcher.sys, "stderr", None):
            with mock.patch.object(ctypes.windll.user32, "MessageBoxW") as mb:
                watcher.show_error("headless failure")
                mb.assert_called_once()

    @unittest.skipUnless(os.name == "nt", "Windows-only single-instance mutex test")
    def test_single_instance_mutex_is_atomic(self):
        name = f"Local\\TileLiveTestMutex_{os.getpid()}"
        h1, exists1 = watcher._acquire_single_instance_mutex(name)
        self.assertIsNotNone(h1)
        self.assertFalse(exists1)
        try:
            h2, exists2 = watcher._acquire_single_instance_mutex(name)
            self.assertIsNone(h2)
            self.assertTrue(exists2)
        finally:
            watcher._release_single_instance_mutex(h1)

        # After release, mutex can be acquired cleanly again
        h3, exists3 = watcher._acquire_single_instance_mutex(name)
        self.assertIsNotNone(h3)
        self.assertFalse(exists3)
        watcher._release_single_instance_mutex(h3)

    @unittest.skipUnless(os.name == "nt", "Windows-only system tray test")
    def test_windows_tray_lifecycle_icon_reopen_and_endsession(self):
        import ctypes

        shutdown = threading.Event()
        opened = []
        ready = threading.Event()
        cls_name = f"TileLiveTrayTest_{os.getpid()}_1"
        tray = watcher.WindowsTray(
            cls_name,
            "http://127.0.0.1:8080/#live=55555.TestToken12345678",
            shutdown,
            lambda: None,
            on_ready=ready.set,
        )
        tray._open_browser = lambda: opened.append(True)

        result = {}

        def run_tray():
            result["ok"] = tray.run()

        t = threading.Thread(target=run_tray)
        t.start()
        self.assertTrue(ready.wait(timeout=3.0), "Tray did not reach on_ready")
        self.assertIsNotNone(tray.hwnd, "Tray window did not initialize")
        self.assertTrue(tray.custom_icon, "Custom 32x32 PNG icon failed to load")
        self.assertTrue(tray.icon_added, "Shell_NotifyIconW(NIM_ADD) did not succeed")

        # Update tooltip & trigger single-instance reopen signal
        tray.set_mission("ZarimanDirectionalSurvival")
        self.assertTrue(watcher._reopen_existing_windows_instance(cls_name))

        deadline = time.monotonic() + 2.0
        while not opened and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(len(opened), 1, "Single-instance reopen message did not invoke _open_browser")

        # WM_ENDSESSION with wParam=0 (cancelled logoff) must NOT kill the watcher
        ctypes.windll.user32.SendMessageW(tray.hwnd, watcher.WindowsTray.WM_ENDSESSION, 0, 0)
        time.sleep(0.1)
        self.assertFalse(shutdown.is_set(), "Cancelled WM_ENDSESSION(0) should not stop watcher")
        self.assertTrue(t.is_alive())

        # WM_ENDSESSION with wParam=1 (real logoff) must remove icon synchronously and exit
        ctypes.windll.user32.SendMessageW(tray.hwnd, watcher.WindowsTray.WM_ENDSESSION, 1, 0)
        t.join(timeout=2.0)
        self.assertFalse(t.is_alive(), "WM_ENDSESSION(1) did not stop WindowsTray")
        self.assertTrue(shutdown.is_set())
        self.assertFalse(tray.icon_added)
        self.assertTrue(result.get("ok"))
        self.assertIsNone(tray.hwnd)

    @unittest.skipUnless(os.name == "nt", "Windows-only system tray test")
    def test_taskbar_created_updates_added_and_deletes_icon_on_exit(self):
        import ctypes

        shutdown = threading.Event()
        ready = threading.Event()
        cls_name = f"TileLiveTrayTest_{os.getpid()}_2"
        tray = watcher.WindowsTray(
            cls_name,
            "http://127.0.0.1:8080/#live=55556.TestToken12345678",
            shutdown,
            lambda: None,
            on_ready=ready.set,
        )

        calls = []
        tips = []

        def fake_notify(dw_message, lpdata):
            calls.append(dw_message)
            if dw_message in (watcher.WindowsTray.NIM_ADD, watcher.WindowsTray.NIM_MODIFY):
                # NOTIFYICONDATAW.szTip is a wchar_t[128] field in the pointed struct
                tips.append(lpdata._obj.szTip)
            # First NIM_ADD fails (explorer not ready); subsequent calls succeed
            return 0 if len(calls) == 1 else 1

        orig_notify = ctypes.windll.shell32.Shell_NotifyIconW
        with mock.patch.object(ctypes.windll.shell32, "Shell_NotifyIconW", side_effect=fake_notify):
            t = threading.Thread(target=tray.run)
            t.start()
            self.assertTrue(ready.wait(timeout=3.0))
            self.assertFalse(tray.icon_added)

            tray.set_mission("ZarimanDirectionalSurvival")
            wm_taskbar = ctypes.windll.user32.RegisterWindowMessageW("TaskbarCreated")
            ctypes.windll.user32.SendMessageW(tray.hwnd, wm_taskbar, 0, 0)
            self.assertTrue(tray.icon_added)

            shutdown.set()
            t.join(timeout=2.0)
            self.assertFalse(t.is_alive())
            self.assertFalse(tray.icon_added)
            self.assertEqual(calls, [watcher.WindowsTray.NIM_ADD, watcher.WindowsTray.NIM_ADD, watcher.WindowsTray.NIM_DELETE])
            self.assertEqual(tips, ["Tile Live", "Tile Live"])
            self.assertEqual(tray.status_text, "ZarimanDirectionalSurvival")
        self.assertIsNotNone(orig_notify)

    @unittest.skipUnless(os.name == "nt", "Windows-only single-instance behavior test")
    def test_single_instance_respects_no_open_and_custom_log(self):
        # When mutex already exists and --no-open is passed, do NOT post reopen message
        with mock.patch.object(watcher, "_acquire_single_instance_mutex", return_value=(None, True)):
            with mock.patch.object(watcher, "_reopen_existing_windows_instance") as reopen:
                rc = watcher.main(["--no-open"])
                self.assertEqual(rc, 0)
                reopen.assert_not_called()

        # When --log is passed, do NOT take the default singleton early-exit path
        with mock.patch.object(watcher, "_acquire_single_instance_mutex") as acq:
            with mock.patch.object(watcher, "LiveHTTPServer", side_effect=OSError("stop early")):
                with mock.patch.object(watcher, "show_error"):
                    rc = watcher.main(["--no-open", "--log", "custom_EE.log"])
                    self.assertEqual(rc, 1)
                    acq.assert_not_called()

    def test_stream_region_client_nodes_and_hub_missions_parity(self):
        # 1. StreamRegion prefetch=0 accepted, prefetch=1 ignored, retroactive Client loaded emits node update
        sc = watcher.LogScanner()
        lp1 = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/CQ2sBQpAAI2sBQIAAA.lp"
        self.assertIsNone(
            watcher.parse_event(
                b"55.000 Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Grineer/GrineerAsteroid/PRE1.lp, layer=500, autonomous=0, prefetch=1, priority=low"
            )
        )
        ev_lp = watcher.parse_event(
            f"100.000 Sys [Info]: {lp1}: 0, prio: 1, layer: 1".encode()
        )
        self.assertEqual(sc.feed(ev_lp), (lp1, None))
        # Duplicate StreamRegion for same .lp is deduped
        ev_stream_dup = watcher.parse_event(
            f"100.100 Sys [Info]: ClientImpl::StreamRegion: {lp1}, layer=1, autonomous=0, prefetch=0, priority=high".encode()
        )
        self.assertIsNone(sc.feed(ev_stream_dup))
        # Retroactive Client loaded emits (lp1, node)
        ev_cl = watcher.parse_event(
            b'104.500 Sys [Info]: Client loaded {"difficulty":"","name":"SolNode232_ActiveMission"} with MissionInfo:'
        )
        self.assertEqual(sc.feed(ev_cl), (lp1, "SolNode232_ActiveMission"))
        # Duplicate Client loaded does not re-emit
        self.assertIsNone(sc.feed(ev_cl))

        # 2. scan_initial reverse parity for ESO Zone 2 -> Zone 3 and EidolonMP hub missions
        with tempfile.TemporaryDirectory() as td:
            eso_path = os.path.join(td, "eso_EE.log")
            with open(eso_path, "wb") as f:
                f.write(
                    b'1358.404 Script [Info]: ThemedSquadOverlay.lua: LoadLevelMsg received. Client joining mission in-progress: {"name":"SolNode802","quest":""}\n'
                    b"1359.180 Sys [Info]: /Lotus/Levels/Proc/Infestation/InfestedCorpusShipDarkSector/E2lg.lp: 1, prio: 1, layer: 513\n"
                    b"1359.351 Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Infestation/InfestedCorpusShipDarkSector/E2lg.lp, layer=513, autonomous=0, prefetch=0, priority=high\n"
                    b'1364.218 Sys [Info]: Client loaded {"name":"SolNode802","quest":""} with MissionInfo:\n'
                    b"1443.483 Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Corpus/CorpusGasCityDarkSector/C8KM.lp, layer=514, autonomous=0, prefetch=0, priority=high\n"
                )
            st = watcher.LiveState(threading.Event())
            lw = watcher.LogWatcher(eso_path, st, threading.Event(), quiet=True)
            lw.scan_initial()
            self.assertEqual(st.lp, "/Lotus/Levels/Proc/Corpus/CorpusGasCityDarkSector/C8KM.lp")
            self.assertIsNone(st.node)

            hub_path = os.path.join(td, "hub_EE.log")
            with open(hub_path, "wb") as f:
                f.write(
                    b"8196.915 Script [Info]: EidolonMP.lua: Hub missionJunkyardQuestBountyA\n"
                    b"8199.644 Sys [Info]: /Lotus/Levels/Proc/TauFornax/JunkyardToCasinoRacket/CBBQvwtS8VgcUy7A.lp\n"
                    b"10967.953 Script [Info]: EidolonMP.lua: Hub missionTauNode123_Hard\n"
                    b"10970.693 Sys [Info]: /Lotus/Levels/Proc/TauFornax/JunkyardToCasinoSpy/DFCEINOwdEIQqcEi.lp\n"
                )
            st2 = watcher.LiveState(threading.Event())
            lw2 = watcher.LogWatcher(hub_path, st2, threading.Event(), quiet=True)
            lw2.scan_initial()
            self.assertEqual(st2.lp, "/Lotus/Levels/Proc/TauFornax/JunkyardToCasinoSpy/DFCEINOwdEIQqcEi.lp")
            self.assertEqual(st2.node, "TauNode123_Hard")

    def test_parse_tray_window_version(self):
        self.assertEqual(watcher._parse_tray_window_version("TileLive v2"), 2)
        self.assertEqual(watcher._parse_tray_window_version("TileLive v5"), 5)
        self.assertEqual(watcher._parse_tray_window_version("TileLive v12"), 12)
        self.assertEqual(watcher._parse_tray_window_version(""), 0)
        self.assertEqual(watcher._parse_tray_window_version("Unrelated Window"), 0)
        self.assertEqual(watcher._parse_tray_window_version(None), 0)

    @unittest.skipUnless(os.name == "nt", "Windows-only tray upgrade handoff test")
    def test_newer_watcher_replaces_older_tray_and_same_version_reopens(self):
        mutex_name = f"Local\\TileLiveUpgradeTest_{os.getpid()}"
        cls_name = f"TileLiveUpgradeTray_{os.getpid()}"

        # 1. Start a simulated legacy v2 tray holding the singleton mutex
        h_old, exists_old = watcher._acquire_single_instance_mutex(mutex_name)
        self.assertIsNotNone(h_old)
        self.assertFalse(exists_old)
        old_shutdown = threading.Event()
        old_ready = threading.Event()
        old_tray = watcher.WindowsTray(
            cls_name,
            "http://127.0.0.1:8080/#live=55557.OldToken12345678",
            old_shutdown,
            lambda: None,
            on_ready=old_ready.set,
            version=2,
        )

        def run_old():
            try:
                old_tray.run()
            finally:
                watcher._release_single_instance_mutex(h_old)

        t_old = threading.Thread(target=run_old)
        t_old.start()
        self.assertTrue(old_ready.wait(timeout=3.0), "Legacy v2 tray did not start")

        # Newer v3 sees the running v2 tray, sends WM_CLOSE, and acquires the mutex
        h_new, replaced = watcher._replace_or_reopen_windows_instance(
            cls_name,
            mutex_name=mutex_name,
            my_version=3,
            reopen=True,
            wait_timeout=2.0,
            take_over_timeout=3.0,
        )
        t_old.join(timeout=2.0)
        self.assertTrue(replaced, "Newer v3 watcher failed to replace older v2 tray")
        self.assertIsNotNone(h_new)
        self.assertTrue(old_shutdown.is_set())
        self.assertFalse(t_old.is_alive())

        # 2. Now run a v3 tray holding the new mutex; another v3 launch should reopen, NOT replace
        new_shutdown = threading.Event()
        new_ready = threading.Event()
        reopened = []
        new_tray = watcher.WindowsTray(
            cls_name,
            "http://127.0.0.1:8080/#live=55558.NewToken12345678",
            new_shutdown,
            lambda: None,
            on_ready=new_ready.set,
            version=3,
        )
        new_tray._open_browser = lambda: reopened.append(True)

        def run_new():
            try:
                new_tray.run()
            finally:
                watcher._release_single_instance_mutex(h_new)

        t_new = threading.Thread(target=run_new)
        t_new.start()
        self.assertTrue(new_ready.wait(timeout=3.0), "v3 tray did not start")
        try:
            h_dup, replaced_dup = watcher._replace_or_reopen_windows_instance(
                cls_name,
                mutex_name=mutex_name,
                my_version=3,
                reopen=True,
                wait_timeout=2.0,
                take_over_timeout=1.0,
            )
            self.assertFalse(replaced_dup, "Same-version v3 launch should not replace v3 tray")
            self.assertIsNone(h_dup)
            self.assertFalse(new_shutdown.is_set())
            deadline = time.monotonic() + 2.0
            while not reopened and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertEqual(len(reopened), 1, "Same-version launch did not trigger reopen")
        finally:
            new_shutdown.set()
            t_new.join(timeout=2.0)

    def test_dark_sector_onslaught_and_hub_mission_parity(self):
        lines = [
            b"10.000 Sys [Info]: launching level for SolNode802 (/Lotus/Levels/DarkSectors/DarkSectorSpawn.level)\n",
            b"15.000 Sys [Info]: /Lotus/Levels/Proc/Grineer/GrineerAsteroidDarkSector/G0QA1111.lp\n",
            b"45.000 Sys [Info]: /Lotus/Levels/Proc/Corpus/CorpusShipDarkSector/C0QA2222.lp\n",
            b"60.000 Sys [Info]: /Lotus/Levels/Proc/Corpus/CorpusShip/NonDarkSector.lp\n",
        ]
        sc = watcher.LogScanner()
        out = [r for raw in lines if (r := sc.feed(watcher.parse_event(raw)))]
        self.assertEqual(out, [
            ("/Lotus/Levels/Proc/Grineer/GrineerAsteroidDarkSector/G0QA1111.lp", "SolNode802"),
            ("/Lotus/Levels/Proc/Corpus/CorpusShipDarkSector/C0QA2222.lp", "SolNode802"),
            ("/Lotus/Levels/Proc/Corpus/CorpusShip/NonDarkSector.lp", None),
        ])

        # Reverse scan_initial across multi-zone DarkSector must recover SolNode802
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "EE.log")
            with open(p, "wb") as f:
                f.write(b"".join(lines[:3]))
            ev = threading.Event()
            st = watcher.LiveState(ev)
            lw = watcher.LogWatcher(p, st, ev, quiet=True)
            lw.scan_initial()
            self.assertEqual(st.lp, "/Lotus/Levels/Proc/Corpus/CorpusShipDarkSector/C0QA2222.lp")
            self.assertEqual(st.node, "SolNode802")

        # Client JSON hubMission fallback + never bind onto *Hub
        hub_lines = [
            b'10.000 Script [Info]: ThemedSquadOverlay.lua: LoadLevelMsg received. Client joining mission in-progress: {"name":"FornaxCasinoHub_HUB","hubMission":"TauNode104_Hard"}\n',
            b"12.000 Sys [Info]: /Lotus/Levels/Proc/TauFornax/CasinoToDocksCascade/BByoX4eiETMJ.lp: 2, prio: 1, layer: 255, (0, 0, 0, 1)\n",
            b'50.000 Script [Info]: ThemedSquadOverlay.lua: LoadLevelMsg received. Client joining mission in-progress: {"name":"FornaxJunkyardHub2_HUB","hubMission":"TauNode123"}\n',
            b"90.000 Sys [Info]: /Lotus/Levels/Proc/TauFornax/CasinoHub/AT82gAA.lp\n",
        ]
        sc2 = watcher.LogScanner()
        out2 = [r for raw in hub_lines if (r := sc2.feed(watcher.parse_event(raw)))]
        self.assertEqual(out2, [
            ("/Lotus/Levels/Proc/TauFornax/CasinoToDocksCascade/BByoX4eiETMJ.lp", "TauNode104_Hard"),
            ("/Lotus/Levels/Proc/TauFornax/CasinoHub/AT82gAA.lp", None),
        ])


if __name__ == "__main__":
    unittest.main()
