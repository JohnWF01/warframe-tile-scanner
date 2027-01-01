import test from "node:test";
import assert from "node:assert/strict";

import {
  LiveBridge,
  getLiveTabMode,
  loadLiveSession,
  saveLiveSession,
  setLiveTabMode,
} from "../src/live-bridge.js";
import { SessionCoordinator, resolveBootPlan } from "../src/session-controller.js";

const LP_A = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/LHARJtAFkiAEToSBONtPQXYHZjMCcRACEAAhAEA.lp";
const LP_B = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/LHJoo4AVlCEhZCTmQ6L+pAJgKCbEyiAAIAgCEAA.lp";
const CREDS_A = { port: 51234, token: "abcdefghijklmnop123456" };
const CREDS_B = { port: 51235, token: "zyxwvutsrqponmlk654321" };

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

test("resolveBootPlan enforces strict mutually exclusive priority across all 6 boot scenarios", () => {
  // 1. Explicit #live= handoff from watcher always wins (visible error on failure)
  const pLive = resolveBootPlan({
    bootLive: CREDS_B,
    savedTabRun: { lp: LP_A, node: "SolNode232" },
    savedLive: CREDS_A,
    tabMode: "paused",
  });
  assert.equal(pLive.mode, "live");
  assert.equal(pLive.initialLayout, null);
  assert.deepEqual(pLive.liveAction, { type: "connect", creds: CREDS_B, silentOnFail: false });
  assert.equal(pLive.pauseTabMode, false);

  // 1b. Explicit #live= combined with share hash marks initial layout as live so it won't pause live
  const pLiveAndShare = resolveBootPlan({
    bootLive: CREDS_B,
    initialShare: { entry: { fullPath: LP_A }, nodeId: "SolNode232" },
  });
  assert.equal(pLiveAndShare.mode, "live");
  assert.deepEqual(pLiveAndShare.initialLayout, { lp: LP_A, node: "SolNode232", source: "live" });
  assert.deepEqual(pLiveAndShare.liveAction, { type: "connect", creds: CREDS_B, silentOnFail: false });

  // 2. Explicit Share URL beats savedLive AND old tabMode="live" (pauses tabMode so F5 stays on share!)
  const pShareOverLive = resolveBootPlan({
    initialShare: { entry: { fullPath: LP_B }, nodeId: "SolNode177" },
    savedTabRun: { lp: LP_A, node: "SolNode232" },
    savedLive: CREDS_A,
    tabMode: "live",
  });
  assert.equal(pShareOverLive.mode, "manual");
  assert.deepEqual(pShareOverLive.initialLayout, { lp: LP_B, node: "SolNode177", source: "manual" });
  assert.deepEqual(pShareOverLive.liveAction, { type: "available", creds: CREDS_A });
  assert.equal(pShareOverLive.pauseTabMode, true);

  // 2b. Explicit Share URL in fresh tab keeps savedLive available without changing null tabMode
  const pShareFresh = resolveBootPlan({
    initialShare: { entry: { fullPath: LP_B }, nodeId: "" },
    savedLive: CREDS_A,
    tabMode: null,
  });
  assert.equal(pShareFresh.mode, "manual");
  assert.equal(pShareFresh.pauseTabMode, false);
  assert.deepEqual(pShareFresh.liveAction, { type: "available", creds: CREDS_A });

  // 3. F5 reload of an active live tab restores savedTabRun optimistically + silent live probe
  const pLiveReload = resolveBootPlan({
    savedTabRun: { lp: LP_A, node: "SolNode232" },
    savedLive: CREDS_A,
    tabMode: "live",
  });
  assert.equal(pLiveReload.mode, "live");
  assert.deepEqual(pLiveReload.initialLayout, { lp: LP_A, node: "SolNode232", source: "live" });
  assert.deepEqual(pLiveReload.liveAction, { type: "connect", creds: CREDS_A, silentOnFail: true });

  // 4. F5 reload of a manual tab (paused or fresh share reload) restores layout without hijacking
  const pManualReload = resolveBootPlan({
    savedTabRun: { lp: LP_B, node: "SolNode177" },
    savedLive: CREDS_A,
    tabMode: "paused",
  });
  assert.equal(pManualReload.mode, "manual");
  assert.deepEqual(pManualReload.initialLayout, { lp: LP_B, node: "SolNode177", source: "manual" });
  assert.deepEqual(pManualReload.liveAction, { type: "available", creds: CREDS_A });

  // 5. Fresh tab / bookmark while watcher is running auto-probes silently
  const pFreshAuto = resolveBootPlan({
    savedLive: CREDS_A,
    tabMode: null,
  });
  assert.equal(pFreshAuto.mode, "live");
  assert.equal(pFreshAuto.initialLayout, null);
  assert.deepEqual(pFreshAuto.liveAction, { type: "connect", creds: CREDS_A, silentOnFail: true });

  // 6. Paused homepage (e.g. F5 after clicking Home) stays on home with 1-click Reconnect
  const pPausedHome = resolveBootPlan({
    savedLive: CREDS_A,
    tabMode: "paused",
  });
  assert.equal(pPausedHome.mode, "home");
  assert.equal(pPausedHome.initialLayout, null);
  assert.deepEqual(pPausedHome.liveAction, { type: "available", creds: CREDS_A });

  // 6b. Cold start with nothing saved stays on home with no live action
  const pCold = resolveBootPlan({});
  assert.equal(pCold.mode, "home");
  assert.equal(pCold.initialLayout, null);
  assert.deepEqual(pCold.liveAction, { type: "none" });
});

test("SessionCoordinator handles onReturnHome across every Live Mode state", () => {
  const sc = new SessionCoordinator();

  // Connected / connecting / reconnecting / silent probing -> pause Live cleanly (forget: false)
  for (const liveState of [
    { status: "connected", isActive: true, isProbing: false, canReconnect: false },
    { status: "connecting", isActive: true, isProbing: false, canReconnect: false },
    { status: "reconnecting", isActive: true, isProbing: false, canReconnect: false },
    { status: "idle", isActive: false, isProbing: true, canReconnect: false },
  ]) {
    sc.beginManualLoad(7);
    sc.onLiveMission({ lp: LP_A, node: "" });
    const res = sc.onReturnHome({ liveState });
    assert.deepEqual(res, { disconnectLive: { forget: false }, pauseTabMode: false });
    assert.equal(sc.hasPendingManual, false);
    assert.equal(sc.deferredLiveMission, null);
  }

  // Idle with reconnect creds (e.g. Share URL opened in fresh tab, then clicked Home) -> pause tabMode
  assert.deepEqual(
    sc.onReturnHome({
      liveState: { status: "idle", isActive: false, isProbing: false, canReconnect: true },
    }),
    { disconnectLive: null, pauseTabMode: true }
  );

  // Error state without stale live tabMode -> leave error intact for landing Retry
  assert.deepEqual(
    sc.onReturnHome({
      liveState: { status: "error", isActive: false, isProbing: false, canReconnect: false },
      tabMode: "paused",
    }),
    { disconnectLive: null, pauseTabMode: false }
  );

  // Error state with stale tabMode="live" -> pause tabMode so F5 stays on Home instead of hijacking
  assert.deepEqual(
    sc.onReturnHome({
      liveState: { status: "error", isActive: false, isProbing: false, canReconnect: false },
      tabMode: "live",
    }),
    { disconnectLive: null, pauseTabMode: true }
  );

  // Idle with no creds -> no-op
  assert.deepEqual(
    sc.onReturnHome({
      liveState: { status: "idle", isActive: false, isProbing: false, canReconnect: false },
    }),
    { disconnectLive: null, pauseTabMode: false }
  );
});

test("SessionCoordinator defers live missions during manual loads, replays on failure, and pauses on commit", () => {
  const sc = new SessionCoordinator();

  // Normal live delivery when no manual load is in flight
  assert.deepEqual(sc.onLiveMission({ lp: LP_A, node: "SolNode232" }), {
    action: "deliver",
    mission: { lp: LP_A, node: "SolNode232" },
  });

  // Start manual load #1 while Live is connected; mission B arrives mid-flight -> deferred
  sc.beginManualLoad(1);
  assert.deepEqual(sc.onLiveMission({ lp: LP_B, node: "SolNode177" }), { action: "defer" });

  // Rapid double-paste starts manual load #2 before #1 settles
  sc.beginManualLoad(2);
  // Settling stale #1 must NOT clear #2 or prematurely replay
  assert.deepEqual(sc.onManualLoadSettled(1, { committed: false, liveActive: true }), {
    replayMission: null,
  });
  assert.equal(sc.hasPendingManual, true);

  // Manual load #2 ALSO fails while Live is still active -> stashed mission B is replayed!
  assert.deepEqual(sc.onManualLoadSettled(2, { committed: false, liveActive: true }), {
    replayMission: { lp: LP_B, node: "SolNode177" },
  });
  assert.equal(sc.hasPendingManual, false);

  // Manual load #3 succeeds while Live is active -> pauses Live, discards stash, flags livePaused toast
  sc.beginManualLoad(3);
  assert.deepEqual(sc.onLiveMission({ lp: LP_A, node: "" }), { action: "defer" });
  const commitActive = sc.onLayoutCommitted({
    seq: 3,
    source: "manual",
    liveState: { status: "connected", isActive: true, isProbing: false },
  });
  assert.deepEqual(commitActive, {
    disconnectLive: { forget: false },
    pauseTabMode: false,
    livePaused: true,
  });
  assert.deepEqual(sc.onManualLoadSettled(3, { committed: true, liveActive: false }), {
    replayMission: null,
  });

  // Manual load commits during silent probe -> disconnects without claiming "Live paused" toast
  sc.beginManualLoad(4);
  assert.deepEqual(
    sc.onLayoutCommitted({
      seq: 4,
      source: "manual",
      liveState: { status: "idle", isActive: false, isProbing: true },
    }),
    { disconnectLive: { forget: false }, pauseTabMode: false, livePaused: false }
  );

  // Manual load commits while Live is in error -> forgets dead session cleanly
  sc.beginManualLoad(5);
  assert.deepEqual(
    sc.onLayoutCommitted({
      seq: 5,
      source: "manual",
      liveState: { status: "error", isActive: false, isProbing: false },
    }),
    { disconnectLive: { forget: true }, pauseTabMode: false, livePaused: false }
  );

  // Explicit Live takeover clears any pending manual load and stash
  sc.beginManualLoad(6);
  sc.onLiveMission({ lp: LP_A, node: "" });
  sc.onLiveRequested();
  assert.equal(sc.hasPendingManual, false);
  assert.equal(sc.deferredLiveMission, null);

  // Interrupted in-flight live mission (already delivered, not yet committed) is replayed when a cancelling manual load fails
  assert.deepEqual(sc.onLiveMission({ lp: LP_B, node: "SolNode177" }), {
    action: "deliver",
    mission: { lp: LP_B, node: "SolNode177" },
  });
  sc.beginManualLoad(7);
  // Interrupted live load calls onLiveMissionSettled({ interruptedByManual: true }) -> must keep uncommitted mission
  sc.onLiveMissionSettled({ interruptedByManual: true });
  assert.deepEqual(sc.onManualLoadSettled(7, { committed: false, liveActive: true }), {
    replayMission: { lp: LP_B, node: "SolNode177" },
  });
  // Even if a second manual load immediately interrupts the replay and fails, mission B is STILL replayed
  sc.beginManualLoad(8);
  assert.deepEqual(sc.onManualLoadSettled(8, { committed: false, liveActive: true }), {
    replayMission: { lp: LP_B, node: "SolNode177" },
  });
  // Once mission B commits, subsequent failed manual load has nothing left to replay
  sc.onLayoutCommitted({
    seq: 9,
    source: "live",
    liveState: { status: "connected", isActive: true, isProbing: false },
  });
  sc.beginManualLoad(10);
  assert.deepEqual(sc.onManualLoadSettled(10, { committed: false, liveActive: true }), {
    replayMission: null,
  });

  // Same-layout Share hash in Live Mode pauses Live without reloading; different pending run forces reload
  assert.deepEqual(
    sc.onHashShare({
      matchesActiveRun: true,
      hasDifferentPendingRun: false,
      liveState: { status: "connected", isActive: true, isProbing: false },
      tabMode: "live",
    }),
    { shouldLoad: false, disconnectLive: { forget: false }, pauseTabMode: false, livePaused: true }
  );
  assert.deepEqual(
    sc.onHashShare({
      matchesActiveRun: true,
      hasDifferentPendingRun: true,
      liveState: { status: "connected", isActive: true, isProbing: false },
      tabMode: "live",
    }),
    { shouldLoad: true, disconnectLive: null, pauseTabMode: false, livePaused: false }
  );
});

test("SessionCoordinator + LiveBridge integration: Home pause persists across F5, Share URL resists Live hijack, and failed manual load never drops a live mission", async () => {
  const storage = createMemoryStorage();
  const tabStorage = createMemoryStorage();
  const delivered = [];
  const sc = new SessionCoordinator();

  let pollCount = 0;
  let releaseSecondPoll = null;
  const fetchImpl = (_url, opts) => {
    pollCount++;
    if (pollCount === 1) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ v: 2, seq: 1, lp: LP_A, node: "SolNode232" }),
      });
    }
    if (pollCount === 2) {
      return new Promise((resolve, reject) => {
        opts.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
        releaseSecondPoll = () => resolve({
          ok: true,
          status: 200,
          json: async () => ({ v: 2, seq: 2, lp: LP_B, node: "SolNode177" }),
        });
      });
    }
    return new Promise((_resolve, reject) => {
      opts.signal?.addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    });
  };

  const bridge = new LiveBridge({
    storage,
    tabStorage,
    fetchImpl,
    isFramed: () => false,
    permissions: null,
    storageEvents: null,
    onMission(m) {
      const dec = sc.onLiveMission(m);
      if (dec.action === "deliver") delivered.push(dec.mission);
    },
  });

  bridge.connect(CREDS_A, { persist: true, silentOnFail: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bridge.status, "connected");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].lp, LP_A);
  assert.equal(getLiveTabMode(tabStorage), "live");

  // Scenario A: Manual load starts, watcher pushes Mission B mid-flight, manual load fails -> Mission B replays!
  sc.beginManualLoad(10);
  // Wait briefly for poll #2 to register (150ms instant-reply guard in LiveBridge)
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(releaseSecondPoll, "second long-poll should be waiting");
  releaseSecondPoll();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(delivered.length, 1, "Mission B must be deferred while manual load #10 is in flight");

  const { replayMission } = sc.onManualLoadSettled(10, {
    committed: false,
    liveActive: bridge.isActive || bridge.isProbing,
  });
  assert.equal(replayMission?.lp, LP_B);
  assert.equal(bridge.status, "connected");

  // Scenario B: User clicks Home while Live is connected -> Live pauses, creds kept, F5 stays on Home!
  const homeEff = sc.onReturnHome({
    liveState: {
      status: bridge.status,
      isActive: bridge.isActive,
      isProbing: bridge.isProbing,
      canReconnect: bridge.canReconnect,
    },
  });
  assert.deepEqual(homeEff.disconnectLive, { forget: false });
  bridge.disconnect(homeEff.disconnectLive);
  assert.equal(bridge.status, "idle");
  assert.equal(bridge.canReconnect, true);
  assert.equal(getLiveTabMode(tabStorage), "paused");

  // Simulate F5 on homepage (savedTabRun cleared by Home)
  const f5HomePlan = resolveBootPlan({
    savedTabRun: null,
    savedLive: loadLiveSession(storage),
    tabMode: getLiveTabMode(tabStorage),
  });
  assert.equal(f5HomePlan.mode, "home");
  assert.equal(f5HomePlan.liveAction.type, "available");

  // Scenario C: Previously-live tab opens Share URL -> pauses tabMode so subsequent F5 stays on Share URL!
  saveLiveSession(CREDS_A, storage);
  setLiveTabMode("live", tabStorage);
  const sharePlan = resolveBootPlan({
    initialShare: { entry: { fullPath: LP_B }, nodeId: "SolNode177" },
    savedTabRun: { lp: LP_A, node: "SolNode232" },
    savedLive: loadLiveSession(storage),
    tabMode: getLiveTabMode(tabStorage),
  });
  assert.equal(sharePlan.mode, "manual");
  assert.equal(sharePlan.pauseTabMode, true);
  if (sharePlan.pauseTabMode) setLiveTabMode("paused", tabStorage);

  const f5AfterShare = resolveBootPlan({
    savedTabRun: { lp: LP_B, node: "SolNode177" },
    savedLive: loadLiveSession(storage),
    tabMode: getLiveTabMode(tabStorage),
  });
  assert.equal(f5AfterShare.mode, "manual");
  assert.equal(f5AfterShare.initialLayout?.lp, LP_B);
  assert.equal(f5AfterShare.liveAction.type, "available");
});
