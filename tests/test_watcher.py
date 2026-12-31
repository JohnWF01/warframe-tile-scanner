import http.client
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest import mock

import watcher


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
            f.write(b"16.000 Sys [Warning]: Ignoring dep: /Lotus/Levels/Proc/Orokin/OrokinTowerDefense/WarnIgnored1.lp\r\n")
        time.sleep(0.6)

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

    def test_delete_and_recreate_log_on_windows_without_file_lock(self):
        authed = {"Origin": "http://127.0.0.1:8080", "X-Live-Token": self.token}
        # Must succeed on Windows (proving watcher.py holds no open handle)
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


if __name__ == "__main__":
    unittest.main()
