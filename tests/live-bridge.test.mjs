import test from "node:test";
import assert from "node:assert/strict";

import {
  LATEST_WATCHER_VERSION,
  MIN_WATCHER_VERSION,
  LiveBridge,
  clearLiveSession,
  getLiveTabMode,
  loadLiveSession,
  normalizeLiveNodeId,
  parseConnectInput,
  parseLiveFragment,
  saveLiveSession,
  validateLivePayload,
} from "../src/live-bridge.js";

function createFakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test("parseLiveFragment extracts credentials, strips live= while preserving lp=, and rejects iframes", () => {
  const tok = "AbCdEfGh12345678_-xy";
  const simple = parseLiveFragment(`#live=54321.${tok}`, { isFramed: false });
  assert.deepEqual(simple, { port: 54321, token: tok, cleanedHash: "" });

  const withLp = parseLiveFragment(
    `#lp=%2FLotus%2FLevels%2FProc%2FZariman%2FZarimanDirectionalSurvival%2FABC.lp&live=54321.${tok}&node=SolNode232`,
    { isFramed: false }
  );
  assert.deepEqual(withLp, {
    port: 54321,
    token: tok,
    cleanedHash: "#lp=%2FLotus%2FLevels%2FProc%2FZariman%2FZarimanDirectionalSurvival%2FABC.lp&node=SolNode232",
  });

  // Framing blocked
  assert.equal(parseLiveFragment(`#live=54321.${tok}`, { isFramed: true }), null);

  // Bad ports & tokens rejected
  assert.equal(parseLiveFragment(`#live=80.${tok}`, { isFramed: false }), null);
  assert.equal(parseLiveFragment(`#live=1023.${tok}`, { isFramed: false }), null);
  assert.equal(parseLiveFragment(`#live=65536.${tok}`, { isFramed: false }), null);
  assert.equal(parseLiveFragment("#live=54321.tooshort", { isFramed: false }), null);
  assert.equal(parseLiveFragment("#live=54321.bad$token$chars$12345", { isFramed: false }), null);
});

test("parseConnectInput accepts full URLs, #live= fragments, and bare port.token pairs", () => {
  const tok = "Token_1234567890abcd";
  assert.deepEqual(
    parseConnectInput(`https://johnwf01.github.io/warframe-tile-scanner/#live=49152.${tok}`),
    { port: 49152, token: tok }
  );
  assert.deepEqual(parseConnectInput(`#live=49152.${tok}`), { port: 49152, token: tok });
  assert.deepEqual(parseConnectInput(`live=49152.${tok}`), { port: 49152, token: tok });
  assert.deepEqual(parseConnectInput(`49152.${tok}`), { port: 49152, token: tok });

  assert.equal(parseConnectInput("http://evil.com/"), null);
  assert.equal(parseConnectInput("80." + tok), null);
  assert.equal(parseConnectInput(""), null);
});

test("validateLivePayload & normalizeLiveNodeId strictly validate untrusted bridge data", () => {
  assert.equal(normalizeLiveNodeId("SolNode177_EliteAlert"), "SolNode177");
  assert.equal(normalizeLiveNodeId("ClanNode2_Alert"), "ClanNode2");
  assert.equal(normalizeLiveNodeId("SettlementNode12"), "SettlementNode12");
  assert.equal(normalizeLiveNodeId("TauNode155_Hard"), "TauNode155");
  assert.equal(normalizeLiveNodeId("TauNode156_HardDaily"), "TauNode156");
  assert.equal(normalizeLiveNodeId("__proto__"), "");
  assert.equal(normalizeLiveNodeId("constructor"), "");
  assert.equal(normalizeLiveNodeId("UnknownPrefix12"), "");

  const ok = validateLivePayload({
    v: 1,
    seq: 3,
    lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/ABC+123-def.lp",
    node: "SolNode232_Hard",
  });
  assert.deepEqual(ok, {
    v: 1,
    seq: 3,
    lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/ABC+123-def.lp",
    node: "SolNode232",
  });

  // Null lp/node allowed (watcher waiting for first mission)
  assert.deepEqual(validateLivePayload({ v: 1, seq: 0, lp: null, node: null }), {
    v: 1,
    seq: 0,
    lp: null,
    node: "",
  });

  // Malicious / malformed payloads rejected
  assert.equal(validateLivePayload(null), null);
  assert.equal(validateLivePayload({ seq: -1, lp: null, node: null }), null);
  assert.equal(
    validateLivePayload({ seq: 1, lp: "/Lotus/Levels/Proc/PlayerShip/Liset/Orbiter.lp", node: null }),
    null
  );
  assert.equal(
    validateLivePayload({ seq: 1, lp: "/Lotus/Levels/Proc/Space/SpaceGrineerInterceptionProcLevel/WgwP39zptA.lp", node: null }),
    null
  );
  assert.equal(
    validateLivePayload({ seq: 1, lp: "/Lotus/Levels/Proc/Zariman/../Evil/Code1234.lp", node: null }),
    null
  );
  assert.equal(
    validateLivePayload({ seq: 1, lp: "/Lotus/Levels/Proc/Zariman//Mission/Code1234.lp", node: null }),
    null
  );
  assert.equal(
    validateLivePayload({ seq: 1, lp: "/Lotus/Levels/Proc/Zariman/Mission/Code<x>.lp", node: null }),
    null
  );
  assert.equal(
    validateLivePayload({ seq: 1, lp: null, node: "SolNode232;bad" }),
    null
  );
});

test("sessionStorage helpers persist, validate, and clear live credentials safely", () => {
  const storage = createFakeStorage();
  const creds = { port: 51234, token: "ValidToken_1234567890" };
  assert.equal(saveLiveSession(creds, storage), true);
  assert.deepEqual(loadLiveSession(storage), creds);

  clearLiveSession(storage);
  assert.equal(loadLiveSession(storage), null);

  // Corrupted storage does not throw
  storage.setItem("wfts.live.v1", "{bad json");
  assert.equal(loadLiveSession(storage), null);
});

test("LiveBridge handles missions, 401 expiry, and clean disconnect via AbortController", async () => {
  const storage = createFakeStorage();
  const statuses = [];
  const missions = [];
  let callCount = 0;

  const fakeFetch = async (url, init) => {
    callCount++;
    assert.equal(init.headers["X-Live-Token"], "BridgeToken_12345678");
    if (callCount === 1) {
      assert.ok(url.endsWith("/state?after=-1"));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          v: LATEST_WATCHER_VERSION,
          seq: 1,
          lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
          node: "SolNode232_Hard",
        }),
      };
    }
    // Second call returns 401 to verify session expiry cleanup
    assert.ok(url.endsWith("/state?after=1"));
    return { ok: false, status: 401, json: async () => ({}) };
  };

  const bridge = new LiveBridge({
    onStatus: (s) => statuses.push({ ...s }),
    onMission: (m) => missions.push({ ...m }),
    fetchImpl: fakeFetch,
    storage,
  });

  bridge.connect({ port: 55000, token: "BridgeToken_12345678" });
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(missions.length, 1);
  assert.deepEqual(missions[0], {
    lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
    node: "SolNode232",
    seq: 1,
  });
  assert.equal(statuses[statuses.length - 1].status, "error");
  assert.match(statuses[statuses.length - 1].detail, /Session expired/i);
  assert.equal(loadLiveSession(storage), null);

  bridge.disconnect();
  assert.equal(bridge.status, "idle");
});

test("LiveBridge enters error on unreachable dead session and forget clears storage", async () => {
  const storage = createFakeStorage();
  const tabStorage = createFakeStorage();
  const deadCreds = { port: 59999, token: "DeadToken_1234567890" };
  saveLiveSession(deadCreds, storage);

  const bridge = new LiveBridge({
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
    storage,
    tabStorage,
    initialRetryMs: [10, 15],
  });

  bridge.connect(deadCreds, { persist: false, silentOnFail: false });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(bridge.status, "error");
  assert.equal(bridge.isActive, false);
  assert.equal(bridge.port, 59999);
  assert.deepEqual(loadLiveSession(storage), deadCreds);

  // Dismiss clears localStorage + tab state
  bridge.disconnect({ forget: true });
  assert.equal(bridge.status, "idle");
  assert.equal(bridge.port, null);
  assert.equal(bridge.canReconnect, false);
  assert.equal(loadLiveSession(storage), null);
  assert.equal(getLiveTabMode(tabStorage), null);
});

test("LiveBridge silent background probe forgets dead watcher without error and preserves reconnect on manual pause", async () => {
  const storage = createFakeStorage();
  const tabStorage = createFakeStorage();
  const stale = { port: 59998, token: "StaleToken_123456789" };
  saveLiveSession(stale, storage);

  // Silent probe when watcher is stopped: retries briefly then quietly resets to idle and clears stale localStorage
  const silentBridge = new LiveBridge({
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
    storage,
    tabStorage,
    initialRetryMs: [10],
  });
  silentBridge.connect(stale, { persist: false, silentOnFail: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(silentBridge.status, "idle");
  assert.equal(silentBridge.isProbing, false);
  assert.equal(silentBridge.canReconnect, false);
  assert.equal(loadLiveSession(storage), null);

  // Active watcher: manual disconnect marks tab paused while keeping localStorage creds for 1-click Reconnect
  let calls = 0;
  const bridge = new LiveBridge({
    fetchImpl: async () => {
      calls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          v: LATEST_WATCHER_VERSION,
          seq: calls,
          lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
          node: "SolNode232",
        }),
      };
    },
    storage,
    tabStorage,
  });

  bridge.connect({ port: 55111, token: "ReconnToken_12345678" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bridge.status, "connected");
  assert.equal(getLiveTabMode(tabStorage), "live");

  bridge.disconnect();
  assert.equal(bridge.status, "idle");
  assert.equal(getLiveTabMode(tabStorage), "paused");
  assert.deepEqual(loadLiveSession(storage), { port: 55111, token: "ReconnToken_12345678" });
  assert.equal(bridge.canReconnect, true);

  assert.equal(bridge.reconnect(), true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bridge.status, "connected");
  assert.equal(getLiveTabMode(tabStorage), "live");

  bridge.disconnect({ forget: true });
  assert.equal(bridge.canReconnect, false);
  assert.equal(loadLiveSession(storage), null);
});

test("LiveBridge auto-retries initial Local Network Access hiccup without flashing error", async () => {
  const storage = createFakeStorage();
  const tabStorage = createFakeStorage();
  const statuses = [];
  let calls = 0;

  const bridge = new LiveBridge({
    onStatus: (s) => statuses.push(s.status),
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        // Simulate first fetch failing right as browser LNA prompt resolves
        throw new TypeError("Failed to fetch");
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          v: LATEST_WATCHER_VERSION,
          seq: 1,
          lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
          node: "SolNode232",
        }),
      };
    },
    storage,
    tabStorage,
    initialRetryMs: [15, 25],
  });

  bridge.connect({ port: 55222, token: "LnaToken_12345678901" });
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(bridge.status, "connected");
  assert.ok(calls >= 2);
  assert.equal(statuses.includes("error"), false);
  bridge.disconnect({ forget: true });
});

test("LiveBridge auto-retries immediately when browser local-network permission changes to granted", async () => {
  const storage = createFakeStorage();
  const tabStorage = createFakeStorage();
  let allow = false;

  const listeners = [];
  const fakePermStatus = {
    state: "prompt",
    addEventListener(type, fn) {
      if (type === "change") listeners.push(fn);
    },
  };
  const fakePermissions = {
    async query({ name }) {
      if (name === "loopback-network") return fakePermStatus;
      throw new TypeError("Unsupported permission");
    },
  };

  const bridge = new LiveBridge({
    fetchImpl: async () => {
      if (!allow) throw new TypeError("Failed to fetch");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          v: LATEST_WATCHER_VERSION,
          seq: 1,
          lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
          node: "SolNode232",
        }),
      };
    },
    storage,
    tabStorage,
    permissions: fakePermissions,
    initialRetryMs: [10],
  });

  bridge.connect({ port: 55333, token: "PermToken_1234567890" });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(bridge.status, "error");

  // User clicks Allow later -> permission flips to granted -> bridge auto-connects without manual Retry
  allow = true;
  fakePermStatus.state = "granted";
  for (const fn of listeners) fn();
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(bridge.status, "connected");
  bridge.disconnect({ forget: true });
});

test("LiveBridge rejects watcher below MIN_WATCHER_VERSION and clears stored session", async () => {
  const storage = createFakeStorage();
  const tabStorage = createFakeStorage();
  const outdatedVer = MIN_WATCHER_VERSION - 1;
  const creds = { port: 55444, token: "CompatToken_12345678" };
  saveLiveSession(creds, storage);
  const bridge = new LiveBridge({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        v: outdatedVer,
        seq: 1,
        lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
        node: "SolNode232",
      }),
    }),
    storage,
    tabStorage,
  });

  bridge.connect(creds);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(bridge.status, "error");
  assert.equal(bridge.watcherVersion, outdatedVer);
  assert.match(bridge.detail, /outdated/i);
  assert.equal(loadLiveSession(storage), null);
  assert.equal(bridge.canReconnect, false);
  bridge.disconnect({ forget: true });
});

test("LiveBridge silent probe reports isProbing, retries transient failures, and preserves creds on 503", async () => {
  const storage = createFakeStorage();
  const tabStorage = createFakeStorage();
  const creds = { port: 55551, token: "ProbeToken_123456789" };
  saveLiveSession(creds, storage);

  // 1. In-flight silent probe exposes isProbing=true, canReconnect=false, and aborts on disconnect()
  let aborted = false;
  let releaseFetch;
  const probingBridge = new LiveBridge({
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        aborted = true;
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      });
      releaseFetch = _resolve;
    }),
    storage,
    tabStorage,
    initialRetryMs: [10],
  });
  probingBridge.connect(creds, { persist: false, silentOnFail: true });
  assert.equal(probingBridge.status, "idle");
  assert.equal(probingBridge.isProbing, true);
  assert.equal(probingBridge.canReconnect, false);
  probingBridge.disconnect();
  assert.equal(aborted, true);
  assert.equal(probingBridge.isProbing, false);
  assert.equal(probingBridge.canReconnect, true);
  assert.equal(typeof releaseFetch, "function");

  // 2. Single transient failure during silent probe recovers via retry without wiping localStorage
  let calls = 0;
  const retryBridge = new LiveBridge({
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 503, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          v: LATEST_WATCHER_VERSION,
          seq: 1,
          lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
          node: "SolNode232",
        }),
      };
    },
    storage,
    tabStorage,
    initialRetryMs: [10],
  });
  retryBridge.connect(creds, { persist: false, silentOnFail: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(retryBridge.status, "connected");
  assert.equal(calls, 2);
  assert.deepEqual(loadLiveSession(storage), creds);
  retryBridge.disconnect();

  // 3. Persistent 503 (watcher alive but busy) does not wipe shared localStorage creds
  const busyBridge = new LiveBridge({
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    storage,
    tabStorage,
    initialRetryMs: [10],
  });
  busyBridge.connect(creds, { persist: false, silentOnFail: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(busyBridge.status, "idle");
  assert.deepEqual(loadLiveSession(storage), creds);
  assert.equal(busyBridge.canReconnect, true);
});

test("LiveBridge aborts stalled res.json(), isolates onMission errors, and blocks framed connect()", async () => {
  const storage = createFakeStorage();
  const tabStorage = createFakeStorage();
  const creds = { port: 55552, token: "BodyToken_1234567890" };

  // 1. disconnect() aborts AbortSignal even while res.json() is still pending
  let bodyAborted = false;
  const bodyBridge = new LiveBridge({
    fetchImpl: async (_url, init) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_res, rej) => {
        init.signal.addEventListener("abort", () => {
          bodyAborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          rej(err);
        });
      }),
    }),
    storage,
    tabStorage,
  });
  bodyBridge.connect(creds, { persist: false });
  await new Promise((r) => setTimeout(r, 20));
  bodyBridge.disconnect();
  assert.equal(bodyAborted, true);

  // 2. Sync throw in onMission must not flip connected bridge to reconnecting
  let pollCount = 0;
  const statuses = [];
  const cbBridge = new LiveBridge({
    onStatus: (s) => statuses.push(s.status),
    onMission: () => {
      throw new Error("render boom");
    },
    fetchImpl: async () => {
      pollCount++;
      if (pollCount > 1) return new Promise(() => {});
      return {
        ok: true,
        status: 200,
        json: async () => ({
          v: LATEST_WATCHER_VERSION,
          seq: 1,
          lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
          node: "SolNode232",
        }),
      };
    },
    storage,
    tabStorage,
  });
  cbBridge.connect(creds, { persist: false });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(cbBridge.status, "connected");
  assert.equal(statuses.includes("reconnecting"), false);
  cbBridge.disconnect();

  // 3. Framed connect() is blocked
  const framedBridge = new LiveBridge({
    isFramed: () => true,
    storage,
    tabStorage,
  });
  assert.equal(framedBridge.connect(creds, { persist: false, silentOnFail: true }), false);
  assert.equal(framedBridge.status, "idle");
  assert.equal(framedBridge.connect(creds, { persist: false, silentOnFail: false }), false);
  assert.equal(framedBridge.status, "error");
});

test("LiveBridge auto-pivots on watcher restart, prefers fresh creds on reconnect(), and guards clearLiveSession()", async () => {
  const storage = createFakeStorage();
  const tabStorage = createFakeStorage();
  const oldCreds = { port: 51111, token: "OldToken_12345678901" };
  const newCreds = { port: 52222, token: "NewToken_12345678901" };

  // 1. clearLiveSession compare-and-delete protects newer creds
  saveLiveSession(newCreds, storage);
  clearLiveSession(storage, oldCreds);
  assert.deepEqual(loadLiveSession(storage), newCreds);
  clearLiveSession(storage, newCreds);
  assert.equal(loadLiveSession(storage), null);

  // 2. reconnect() prefers fresh localStorage creds over stale this.lastCreds and never overwrites storage
  let oldAlive = true;
  const storageListeners = [];
  const fakeWindow = {
    addEventListener(type, fn) {
      if (type === "storage") storageListeners.push(fn);
    },
  };
  const emitStorage = (key = "wfts.live.v1") => {
    for (const fn of storageListeners) fn({ key });
  };

  const bridge = new LiveBridge({
    fetchImpl: async (url, init) => {
      if (url.includes(`:${oldCreds.port}/`)) {
        if (!oldAlive) throw new TypeError("Failed to fetch");
        assert.equal(init.headers["X-Live-Token"], oldCreds.token);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            v: LATEST_WATCHER_VERSION,
            seq: 5,
            lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
            node: "SolNode232",
          }),
        };
      }
      if (url.includes(`:${newCreds.port}/`)) {
        assert.equal(init.headers["X-Live-Token"], newCreds.token);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            v: LATEST_WATCHER_VERSION,
            seq: 1,
            lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code5678.lp",
            node: "SolNode232",
          }),
        };
      }
      throw new TypeError("Unexpected port");
    },
    storage,
    tabStorage,
    storageEvents: fakeWindow,
    initialRetryMs: [10],
  });

  bridge.connect(oldCreds, { persist: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bridge.status, "connected");
  assert.equal(bridge.port, oldCreds.port);

  // User pauses Tab A, then watcher restarts in Tab B (writing newCreds to storage)
  bridge.disconnect();
  assert.equal(bridge.status, "idle");
  saveLiveSession(newCreds, storage);
  emitStorage("wfts.live.v1");
  // Paused tab stays idle (does NOT auto-connect) but updates lastPort for 1-click Reconnect
  assert.equal(bridge.status, "idle");
  assert.equal(bridge.getState().lastPort, newCreds.port);

  // Clicking Reconnect connects to newCreds and preserves newCreds in storage
  assert.equal(bridge.reconnect(), true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bridge.status, "connected");
  assert.equal(bridge.port, newCreds.port);
  assert.deepEqual(loadLiveSession(storage), newCreds);
  bridge.disconnect();

  // 3. Reconnecting tab auto-pivots immediately via storage event when watcher restarts
  const thirdCreds = { port: 53333, token: "ThirdToken_123456789" };
  let newAlive = true;
  const missions = [];
  const reconnListeners = [];
  const reconnBridge = new LiveBridge({
    onMission: (m) => missions.push(m),
    fetchImpl: async (url) => {
      if (url.includes(`:${newCreds.port}/`)) {
        if (!newAlive) throw new TypeError("Failed to fetch");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            v: LATEST_WATCHER_VERSION,
            seq: 10,
            lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code1234.lp",
            node: "SolNode232",
          }),
        };
      }
      if (url.includes(`:${thirdCreds.port}/`)) {
        assert.ok(url.endsWith("/state?after=-1") || url.endsWith("/state?after=1"));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            v: LATEST_WATCHER_VERSION,
            seq: 1,
            lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Code9999.lp",
            node: "SolNode232",
          }),
        };
      }
      throw new TypeError("Failed to fetch");
    },
    storage,
    tabStorage,
    storageEvents: {
      addEventListener(type, fn) {
        if (type === "storage") reconnListeners.push(fn);
      },
    },
    initialRetryMs: [10],
  });

  reconnBridge.connect(newCreds, { persist: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reconnBridge.status, "connected");
  assert.equal(reconnBridge.port, newCreds.port);

  // Watcher stops -> tab enters reconnecting
  newAlive = false;
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(reconnBridge.status, "reconnecting");

  // Restarted watcher saves thirdCreds in another tab -> storage event fires -> auto-pivots with seq=-1
  saveLiveSession(thirdCreds, storage);
  for (const fn of reconnListeners) fn({ key: "wfts.live.v1" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(reconnBridge.status, "connected");
  assert.equal(reconnBridge.port, thirdCreds.port);
  assert.equal(missions[missions.length - 1].lp.endsWith("Code9999.lp"), true);
  reconnBridge.disconnect();

  // 4. Dismissing an error on dead oldCreds does not wipe newer thirdCreds saved by another tab,
  //    and re-adopts preserved thirdCreds for 1-click Reconnect
  const staleErrBridge = new LiveBridge({
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
    storage,
    tabStorage,
    initialRetryMs: [5],
  });
  // Fail on oldCreds while storage still holds oldCreds, then another tab writes thirdCreds before Dismiss
  saveLiveSession(oldCreds, storage);
  staleErrBridge.connect(oldCreds, { persist: false, silentOnFail: false });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(staleErrBridge.status, "error");
  assert.notEqual(getLiveTabMode(tabStorage), "live", "failed initial connect must not persist tabMode=live");
  saveLiveSession(thirdCreds, storage);
  staleErrBridge.disconnect({ forget: true });
  assert.deepEqual(loadLiveSession(storage), thirdCreds);
  assert.equal(staleErrBridge.canReconnect, true);
});

test("LiveBridge pivots on watcher restart during connecting/401, retry() prefers fresh storage creds, and storage clear resets retryable error", async () => {
  const storage = createFakeStorage();
  const tabStorage = createFakeStorage();
  const oldCreds = { port: 51331, token: "OldConnToken_1234567" };
  const freshCreds = { port: 52442, token: "FreshConnToken_12345" };
  const storageListeners = [];
  const fakeWindow = {
    addEventListener(type, fn) {
      if (type === "storage") storageListeners.push(fn);
    },
  };

  // 1. Storage event arriving during active `connecting` pivots immediately to freshCreds
  saveLiveSession(oldCreds, storage);
  const hitPorts = [];
  const connBridge = new LiveBridge({
    fetchImpl: async (url, opts) => {
      const port = Number(new URL(url).port);
      hitPorts.push(port);
      if (port === oldCreds.port) {
        return new Promise((_resolve, reject) => {
          opts.signal?.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ v: LATEST_WATCHER_VERSION, seq: 1, lp: null, node: null }),
      };
    },
    storage,
    tabStorage,
    storageEvents: fakeWindow,
    initialRetryMs: [50],
  });
  connBridge.connect(oldCreds, { persist: false, silentOnFail: false });
  assert.equal(connBridge.status, "connecting");
  saveLiveSession(freshCreds, storage);
  for (const fn of storageListeners) fn({ key: "wfts.live.v1" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(connBridge.status, "connected");
  assert.equal(connBridge.port, freshCreds.port);
  connBridge.disconnect();

  // 2. Non-retryable 401 error auto-recovers when another tab writes freshCreds via storage event
  const err401Listeners = [];
  saveLiveSession(oldCreds, storage);
  const err401Bridge = new LiveBridge({
    fetchImpl: async (url) => {
      const port = Number(new URL(url).port);
      if (port === oldCreds.port) return { ok: false, status: 401, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ v: LATEST_WATCHER_VERSION, seq: 1, lp: null, node: null }) };
    },
    storage,
    tabStorage,
    storageEvents: { addEventListener(t, fn) { if (t === "storage") err401Listeners.push(fn); } },
  });
  err401Bridge.connect(oldCreds, { persist: false, silentOnFail: false });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(err401Bridge.status, "error");
  saveLiveSession(freshCreds, storage);
  for (const fn of err401Listeners) fn({ key: "wfts.live.v1" });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(err401Bridge.status, "connected");
  assert.equal(err401Bridge.port, freshCreds.port);
  err401Bridge.disconnect();

  // 3. retry() prefers fresh stored creds over dead pinned port, and storage clear resets retryable error
  const clearListeners = [];
  saveLiveSession(oldCreds, storage);
  const retryBridge = new LiveBridge({
    fetchImpl: async (url) => {
      const port = Number(new URL(url).port);
      if (port === oldCreds.port) throw new TypeError("Failed to fetch");
      return { ok: true, status: 200, json: async () => ({ v: LATEST_WATCHER_VERSION, seq: 1, lp: null, node: null }) };
    },
    storage,
    tabStorage,
    storageEvents: { addEventListener(t, fn) { if (t === "storage") clearListeners.push(fn); } },
    initialRetryMs: [5],
  });
  retryBridge.connect(oldCreds, { persist: false, silentOnFail: false });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(retryBridge.status, "error");

  // Another tab clears storage -> retryable error resets cleanly to idle
  clearLiveSession(storage);
  for (const fn of clearListeners) fn({ key: "wfts.live.v1" });
  assert.equal(retryBridge.status, "idle");
  assert.equal(retryBridge.canReconnect, false);

  // Put retryBridge into error again, update storage silently (no event), then click Retry -> uses freshCreds
  saveLiveSession(oldCreds, storage);
  retryBridge.connect(oldCreds, { persist: false, silentOnFail: false });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(retryBridge.status, "error");
  saveLiveSession(freshCreds, storage);
  retryBridge.retry();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(retryBridge.status, "connected");
  assert.equal(retryBridge.port, freshCreds.port);
  retryBridge.disconnect();
});

test("LiveBridge suppresses redundant onStatus and sessionStorage writes on unchanged idle long-polls", async () => {
  const storage = createFakeStorage();
  let tabWrites = 0;
  const tabStorage = {
    map: new Map(),
    getItem(k) { return this.map.has(k) ? this.map.get(k) : null; },
    setItem(k, v) { tabWrites++; this.map.set(k, String(v)); },
    removeItem(k) { this.map.delete(k); },
  };
  const statuses = [];
  let pollCount = 0;
  let resolvePoll4;
  const poll4Reached = new Promise((r) => { resolvePoll4 = r; });
  const bridge = new LiveBridge({
    onStatus: (s) => statuses.push({ status: s.status, detail: s.detail }),
    fetchImpl: async (_url, { signal }) => {
      pollCount++;
      if (pollCount <= 2) {
        return { ok: true, status: 200, json: async () => ({ v: LATEST_WATCHER_VERSION, seq: 0, lp: null, node: null }) };
      }
      if (pollCount === 3) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            v: LATEST_WATCHER_VERSION,
            seq: 1,
            lp: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/LHIY24AVdiCs6FQZsHnMRFgZUAyIQABAAAQBAA.lp",
            node: "SolNode232",
          }),
        };
      }
      resolvePoll4();
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
    },
    storage,
    tabStorage,
  });

  bridge.connect({ port: 51234, token: "abcdefghijklmnop" }, { persist: false });
  await poll4Reached;

  // Poll 1: connecting -> connected (waiting); Poll 2: unchanged -> suppressed; Poll 3: lp arrived -> Watching EE.log
  assert.equal(pollCount, 4);
  assert.deepEqual(statuses, [
    { status: "connecting", detail: "Connecting to local watcher…" },
    { status: "connected", detail: "Watching EE.log (waiting for mission…)" },
    { status: "connected", detail: "Watching EE.log" },
  ]);
  assert.equal(tabWrites, 1, "tabStorage should be written once on initial connected transition, not every idle poll");
  bridge.disconnect();
});
