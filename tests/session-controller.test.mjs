import test from "node:test";
import assert from "node:assert/strict";

import {
  LATEST_WATCHER_VERSION,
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
  // Superseded stale live settlement (e.g. older live load's finally firing after a newer live load or replay started)
  // must NOT wipe the newer uncommitted live mission even when no manual load is currently pending
  sc.onLiveMissionSettled({ interruptedByManual: false, superseded: true });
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
        json: async () => ({ v: LATEST_WATCHER_VERSION, seq: 1, lp: LP_A, node: "SolNode232" }),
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
          json: async () => ({ v: LATEST_WATCHER_VERSION, seq: 2, lp: LP_B, node: "SolNode177" }),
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

test("resolveBootPlan exhaustive 48-state Cartesian sweep enforces priority, mutual exclusion, and F5 mode stability", () => {
  const bools = [false, true];
  const tabModes = [null, "live", "paused"];
  let checked = 0;

  for (const hasBootLive of bools) {
    for (const hasShare of bools) {
      for (const hasSavedRun of bools) {
        for (const hasSavedLive of bools) {
          for (const tabMode of tabModes) {
            checked++;
            const bootLive = hasBootLive ? CREDS_B : null;
            const initialShare = hasShare ? { entry: { fullPath: LP_B }, nodeId: "SolNode177" } : null;
            const savedTabRun = hasSavedRun ? { lp: LP_A, node: "SolNode232" } : null;
            const savedLive = hasSavedLive ? CREDS_A : null;

            const plan = resolveBootPlan({ bootLive, initialShare, savedTabRun, savedLive, tabMode });
            const ctx = JSON.stringify({ hasBootLive, hasShare, hasSavedRun, hasSavedLive, tabMode, plan });

            // 1. Live mode iff liveAction connects
            assert.equal(plan.mode === "live", plan.liveAction.type === "connect", `Mutual exclusion failed: ${ctx}`);

            // 2. Initial layout source matches resolved mode; home never has an initial layout
            if (plan.initialLayout) {
              assert.equal(
                plan.initialLayout.source,
                plan.mode === "live" ? "live" : "manual",
                `Layout source mismatch: ${ctx}`
              );
            }
            if (plan.mode === "home") {
              assert.equal(plan.initialLayout, null, `Home mode must not set initialLayout: ${ctx}`);
            }

            // 3. Non-live boot preserves savedLive as available (or none if absent)
            if (plan.mode !== "live") {
              if (savedLive) {
                assert.deepEqual(plan.liveAction, { type: "available", creds: savedLive }, `Lost reconnect creds: ${ctx}`);
              } else {
                assert.deepEqual(plan.liveAction, { type: "none" }, `Unexpected liveAction without creds: ${ctx}`);
              }
            }

            // 4. Priority rules
            if (bootLive) {
              assert.equal(plan.mode, "live", ctx);
              assert.deepEqual(plan.liveAction, { type: "connect", creds: bootLive, silentOnFail: false }, ctx);
              assert.equal(plan.pauseTabMode, false, ctx);
            } else if (initialShare) {
              assert.equal(plan.mode, "manual", ctx);
              assert.equal(plan.initialLayout?.lp, LP_B, ctx);
              assert.equal(plan.pauseTabMode, tabMode === "live", ctx);
            } else if (tabMode === "paused" && !savedTabRun) {
              assert.equal(plan.mode, "home", `Paused home must never hijack into live: ${ctx}`);
            }

            // 5. F5 stability after boot settles
            const nextTabMode = plan.pauseTabMode
              ? "paused"
              : plan.liveAction.type === "connect"
                ? "live"
                : tabMode;
            const nextSavedRun = plan.initialLayout
              ? { lp: plan.initialLayout.lp, node: plan.initialLayout.node }
              : savedTabRun;
            const nextSavedLive = bootLive || savedLive;

            const f5Plan = resolveBootPlan({
              bootLive: null,
              initialShare: null,
              savedTabRun: nextSavedRun,
              savedLive: nextSavedLive,
              tabMode: nextTabMode,
            });
            assert.equal(f5Plan.mode, plan.mode, `F5 reload drifted mode: ${ctx} -> ${JSON.stringify(f5Plan)}`);
            if (plan.mode === "manual" && plan.initialLayout) {
              assert.equal(f5Plan.initialLayout?.lp, plan.initialLayout.lp, `F5 reload lost manual layout: ${ctx}`);
            }
          }
        }
      }
    }
  }

  assert.equal(checked, 48);
});

test("SessionCoordinator bounded BFS state-graph model checker verifies invariants across all reachable async interleavings", () => {
  const RUNS = [LP_A, LP_B];

  function toLiveSnapshot(liveStatus) {
    switch (liveStatus) {
      case "idle_none":
        return { status: "idle", isActive: false, isProbing: false, canReconnect: false };
      case "idle_avail":
        return { status: "idle", isActive: false, isProbing: false, canReconnect: true };
      case "probing":
        return { status: "idle", isActive: false, isProbing: true, canReconnect: false };
      case "connected":
        return { status: "connected", isActive: true, isProbing: false, canReconnect: false };
      case "error":
        return { status: "error", isActive: false, isProbing: false, canReconnect: false };
      default:
        throw new Error(`Unknown liveStatus: ${liveStatus}`);
    }
  }

  function isLiveActiveOrProbing(liveStatus) {
    return liveStatus === "connected" || liveStatus === "probing";
  }

  function savedLiveFor(liveStatus) {
    return liveStatus === "idle_none" ? null : CREDS_A;
  }

  function applyDisconnectEffect(state, effect) {
    if (effect.disconnectLive) {
      if (effect.disconnectLive.forget) {
        state.liveStatus = "idle_none";
        state.tabMode = null;
      } else {
        state.liveStatus = state.liveStatus === "idle_none" ? "idle_none" : "idle_avail";
        state.tabMode = "paused";
      }
    } else if (effect.pauseTabMode) {
      state.tabMode = "paused";
    }
  }

  function hydrateCoord(s) {
    const sc = new SessionCoordinator();
    sc.pendingManualSeq = s.pendingManualSeq;
    sc.deferredLiveMission = s.deferred ? { lp: s.deferred, node: "" } : null;
    sc.uncommittedLiveMission = s.uncommitted ? { lp: s.uncommitted, node: "" } : null;
    return sc;
  }

  // Canonicalize opaque sequence numbers so equivalent states collapse cleanly in BFS
  function canonicalize(raw) {
    const seqMap = new Map();
    let nextId = 1;
    const mapSeq = (n) => {
      if (!n) return 0;
      if (!seqMap.has(n)) seqMap.set(n, nextId++);
      return seqMap.get(n);
    };
    const currentLoad = raw.currentLoad
      ? { kind: raw.currentLoad.kind, run: raw.currentLoad.run, seq: mapSeq(raw.currentLoad.seq) }
      : null;
    const staleManualSeq = mapSeq(raw.staleManualSeq);
    const pendingManualSeq = mapSeq(raw.pendingManualSeq);
    return {
      liveStatus: raw.liveStatus,
      tabMode: raw.tabMode,
      activeRun: raw.activeRun,
      currentLoad,
      staleManualSeq,
      staleLive: Boolean(raw.staleLive),
      pendingManualSeq,
      deferred: raw.deferred || null,
      uncommitted: raw.uncommitted || null,
      expectedLive: raw.expectedLive || null,
    };
  }

  function stateKey(s) {
    const cl = s.currentLoad ? `${s.currentLoad.kind[0]}:${s.currentLoad.run}:${s.currentLoad.seq}` : "-";
    return [
      s.liveStatus,
      s.tabMode ?? "-",
      s.activeRun ?? "-",
      cl,
      s.staleManualSeq,
      s.staleLive ? 1 : 0,
      s.pendingManualSeq,
      s.deferred ?? "-",
      s.uncommitted ?? "-",
      s.expectedLive ?? "-",
    ].join("|");
  }

  function allocSeq(s) {
    return Math.max(s.currentLoad?.seq || 0, s.staleManualSeq || 0, s.pendingManualSeq || 0) + 1;
  }

  function supersedeCurrent(s) {
    if (!s.currentLoad) return;
    if (s.currentLoad.kind === "manual") {
      s.staleManualSeq = s.currentLoad.seq;
    } else {
      s.staleLive = true;
    }
    s.currentLoad = null;
  }

  function deliverLiveInModel(s, sc, mission) {
    const lp = mission.lp;
    const alreadyPendingSame = s.currentLoad && s.currentLoad.run === lp;
    if (alreadyPendingSame) {
      // Mirrors main.js: already loading this exact mission, keep uncommittedLiveMission intact
      return;
    }
    if (s.activeRun === lp) {
      if (s.currentLoad) {
        supersedeCurrent(s);
      }
      sc.onLiveMissionSettled();
      s.expectedLive = null;
      return;
    }
    supersedeCurrent(s);
    s.currentLoad = { kind: "live", run: lp, seq: allocSeq(s) };
  }

  function cloneState(s) {
    return {
      ...s,
      currentLoad: s.currentLoad ? { ...s.currentLoad } : null,
    };
  }

  function syncCoordToState(s, sc) {
    s.pendingManualSeq = sc.pendingManualSeq;
    s.deferred = sc.deferredLiveMission ? sc.deferredLiveMission.lp : null;
    s.uncommitted = sc.uncommittedLiveMission ? sc.uncommittedLiveMission.lp : null;
  }

  function checkStateInvariants(s, trace, actionName) {
    const fmt = (msg) => `${msg}\nAction: ${actionName}\nTrace: ${trace.join(" -> ")}\nState: ${JSON.stringify(s)}`;

    // Invariant 1: pendingManualSeq mirrors active manual load slot
    if (s.currentLoad?.kind === "manual") {
      assert.equal(s.pendingManualSeq, s.currentLoad.seq, fmt("pendingManualSeq diverged from current manual load"));
    } else {
      assert.equal(s.pendingManualSeq, 0, fmt("pendingManualSeq leaked with no active manual load"));
    }

    // Invariant 2: While Live stays active/probing, an expected live mission is NEVER silently dropped
    if (s.expectedLive && isLiveActiveOrProbing(s.liveStatus)) {
      const preserved =
        s.activeRun === s.expectedLive ||
        (s.currentLoad?.kind === "live" && s.currentLoad.run === s.expectedLive) ||
        s.deferred === s.expectedLive ||
        s.uncommitted === s.expectedLive;
      assert.ok(preserved, fmt(`Live mission ${s.expectedLive} was silently dropped while Live stayed ${s.liveStatus}`));
    }
  }

  function stepActions(s) {
    const nexts = [];
    const emit = (label, fn) => {
      const ns = cloneState(s);
      const sc = hydrateCoord(ns);
      const postCheck = fn(ns, sc);
      syncCoordToState(ns, sc);
      const canon = canonicalize(ns);
      nexts.push({ label, state: canon, postCheck });
    };

    // 1. Live mission arrival from watcher (when connected or probing)
    if (isLiveActiveOrProbing(s.liveStatus)) {
      for (const lp of RUNS) {
        emit(`LIVE_MISSION(${lp === LP_A ? "A" : "B"})`, (ns, sc) => {
          if (ns.liveStatus === "probing") {
            ns.liveStatus = "connected";
            ns.tabMode = "live";
          }
          ns.expectedLive = lp;
          const dec = sc.onLiveMission({ lp, node: "" });
          if (dec.action === "deliver") {
            deliverLiveInModel(ns, sc, dec.mission);
          }
        });
      }
    }

    // 2. Manual layout load / EE.log scan start
    for (const lp of RUNS) {
      emit(`BEGIN_MANUAL(${lp === LP_A ? "A" : "B"})`, (ns, sc) => {
        const seq = allocSeq(ns);
        supersedeCurrent(ns);
        sc.beginManualLoad(seq);
        ns.currentLoad = { kind: "manual", run: lp, seq };
      });
    }

    // 3. Current load commits
    if (s.currentLoad) {
      emit(`COMMIT_${s.currentLoad.kind.toUpperCase()}`, (ns, sc) => {
        const load = ns.currentLoad;
        const eff = sc.onLayoutCommitted({
          seq: load.seq,
          source: load.kind,
          liveState: toLiveSnapshot(ns.liveStatus),
          tabMode: ns.tabMode,
        });
        applyDisconnectEffect(ns, eff);
        ns.activeRun = load.run;
        ns.currentLoad = null;
        if (load.kind === "manual") {
          const settled = sc.onManualLoadSettled(load.seq, {
            committed: true,
            liveActive: isLiveActiveOrProbing(ns.liveStatus),
          });
          assert.equal(settled.replayMission, null, "Committed manual load must never replay a live mission");
          ns.expectedLive = null;
          return (finalState, trace) => {
            assert.equal(isLiveActiveOrProbing(finalState.liveStatus), false, `Manual commit left Live active: ${trace.join(" -> ")}`);
            assert.notEqual(finalState.liveStatus, "error", `Manual commit left stale Live error: ${trace.join(" -> ")}`);
            assert.notEqual(finalState.tabMode, "live", `Manual commit left tabMode="live": ${trace.join(" -> ")}`);
            const f5 = resolveBootPlan({
              savedTabRun: { lp: finalState.activeRun, node: "" },
              savedLive: savedLiveFor(finalState.liveStatus),
              tabMode: finalState.tabMode,
            });
            assert.equal(f5.mode, "manual", `F5 after manual commit hijacked mode: ${trace.join(" -> ")}`);
            assert.equal(f5.initialLayout?.lp, finalState.activeRun, `F5 after manual commit lost layout: ${trace.join(" -> ")}`);
          };
        }
        ns.expectedLive = null;
        return null;
      });

      // 4. Current load fails (decode error / empty EE.log / throw)
      emit(`FAIL_${s.currentLoad.kind.toUpperCase()}`, (ns, sc) => {
        const load = ns.currentLoad;
        const expectedBefore = ns.expectedLive;
        const liveWasActive = isLiveActiveOrProbing(ns.liveStatus);
        ns.currentLoad = null;
        if (load.kind === "manual") {
          const { replayMission } = sc.onManualLoadSettled(load.seq, {
            committed: false,
            liveActive: liveWasActive,
          });
          if (!liveWasActive) {
            assert.equal(replayMission, null, "Failed manual load must not replay when Live is inactive");
          } else if (expectedBefore && ns.activeRun !== expectedBefore) {
            assert.equal(replayMission?.lp, expectedBefore, "Failed manual load missed replaying expected live mission");
          }
          if (replayMission) {
            deliverLiveInModel(ns, sc, replayMission);
          }
        } else {
          sc.onLiveMissionSettled({ interruptedByManual: sc.hasPendingManual, superseded: false });
          if (!sc.hasPendingManual) {
            ns.expectedLive = null;
          }
        }
      });
    }

    // 5. Out-of-order finally settlement of a superseded manual load
    if (s.staleManualSeq) {
      emit("SETTLE_STALE_MANUAL", (ns, sc) => {
        const staleSeq = ns.staleManualSeq;
        ns.staleManualSeq = 0;
        const { replayMission } = sc.onManualLoadSettled(staleSeq, {
          committed: false,
          liveActive: isLiveActiveOrProbing(ns.liveStatus),
        });
        assert.equal(replayMission, null, "Stale manual load settlement must never trigger replay");
      });
    }

    // 6. Out-of-order finally settlement of a superseded live load
    if (s.staleLive) {
      emit("SETTLE_STALE_LIVE", (ns, sc) => {
        ns.staleLive = false;
        sc.onLiveMissionSettled({ interruptedByManual: sc.hasPendingManual, superseded: true });
      });
    }

    // 7. Same-tab Share URL hashchange
    for (const lp of RUNS) {
      emit(`HASH_SHARE(${lp === LP_A ? "A" : "B"})`, (ns, sc) => {
        const matchesActiveRun = ns.activeRun === lp;
        const hasDifferentPendingRun = Boolean(ns.currentLoad && ns.currentLoad.run !== lp);
        const eff = sc.onHashShare({
          matchesActiveRun,
          hasDifferentPendingRun,
          liveState: toLiveSnapshot(ns.liveStatus),
          tabMode: ns.tabMode,
        });
        if (eff.shouldLoad) {
          const seq = allocSeq(ns);
          supersedeCurrent(ns);
          sc.beginManualLoad(seq);
          ns.currentLoad = { kind: "manual", run: lp, seq };
          return null;
        }
        applyDisconnectEffect(ns, eff);
        ns.expectedLive = null;
        return (finalState, trace) => {
          assert.equal(isLiveActiveOrProbing(finalState.liveStatus), false, `Same-layout Share left Live active: ${trace.join(" -> ")}`);
          assert.notEqual(finalState.tabMode, "live", `Same-layout Share left tabMode="live": ${trace.join(" -> ")}`);
          const f5 = resolveBootPlan({
            savedTabRun: finalState.activeRun ? { lp: finalState.activeRun, node: "" } : null,
            savedLive: savedLiveFor(finalState.liveStatus),
            tabMode: finalState.tabMode,
          });
          assert.equal(f5.mode, "manual", `F5 after same-layout Share hijacked mode: ${trace.join(" -> ")}`);
        };
      });
    }

    // 8. Return Home (#btnHome)
    emit("RETURN_HOME", (ns, sc) => {
      supersedeCurrent(ns);
      const eff = sc.onReturnHome({
        liveState: toLiveSnapshot(ns.liveStatus),
        tabMode: ns.tabMode,
      });
      applyDisconnectEffect(ns, eff);
      ns.activeRun = null;
      ns.expectedLive = null;
      return (finalState, trace) => {
        assert.equal(isLiveActiveOrProbing(finalState.liveStatus), false, `RETURN_HOME left Live active: ${trace.join(" -> ")}`);
        assert.equal(finalState.pendingManualSeq, 0);
        assert.equal(finalState.deferred, null);
        assert.equal(finalState.uncommitted, null);
        const f5 = resolveBootPlan({
          savedTabRun: null,
          savedLive: savedLiveFor(finalState.liveStatus),
          tabMode: finalState.tabMode,
        });
        assert.equal(f5.mode, "home", `F5 after RETURN_HOME hijacked landing: ${trace.join(" -> ")}`);
      };
    });

    // 9. Explicit Live takeover (Reconnect / Retry / #live= hashchange)
    if (s.liveStatus === "idle_avail" || s.liveStatus === "error" || s.liveStatus === "idle_none") {
      emit("REQUEST_LIVE_TAKEOVER", (ns, sc) => {
        supersedeCurrent(ns);
        sc.onLiveRequested();
        ns.liveStatus = "connected";
        ns.tabMode = "live";
        ns.expectedLive = null;
        return (finalState, trace) => {
          const f5 = resolveBootPlan({
            savedTabRun: finalState.activeRun ? { lp: finalState.activeRun, node: "" } : null,
            savedLive: CREDS_A,
            tabMode: finalState.tabMode,
          });
          assert.equal(f5.mode, "live", `F5 after Live takeover lost live mode: ${trace.join(" -> ")}`);
        };
      });
    }

    // 10. Watcher drops / 401 expiry while connected, or silent probe connects/fails cleanly
    if (s.liveStatus === "connected") {
      emit("LIVE_ERROR", (ns) => {
        ns.liveStatus = "error";
        ns.expectedLive = null;
      });
    } else if (s.liveStatus === "probing") {
      emit("PROBE_CONNECT_EMPTY", (ns) => {
        ns.liveStatus = "connected";
        ns.tabMode = "live";
      });
      emit("PROBE_FAIL_SILENT", (ns) => {
        ns.liveStatus = "idle_none";
        ns.tabMode = null;
        ns.expectedLive = null;
      });
    }

    // 11. Full browser F5 reload via resolveBootPlan (resets in-flight loads & coordinator, keeps persisted state)
    emit("F5_RELOAD", (ns, sc) => {
      const savedTabRun = ns.activeRun ? { lp: ns.activeRun, node: "" } : null;
      const savedLive = savedLiveFor(ns.liveStatus);
      const plan = resolveBootPlan({
        bootLive: null,
        initialShare: null,
        savedTabRun,
        savedLive,
        tabMode: ns.tabMode,
      });

      // Reset volatile per-document state on reload
      ns.currentLoad = null;
      ns.staleManualSeq = 0;
      ns.staleLive = false;
      ns.activeRun = null;
      ns.expectedLive = null;
      sc.pendingManualSeq = 0;
      sc.deferredLiveMission = null;
      sc.uncommittedLiveMission = null;

      if (plan.pauseTabMode) {
        ns.tabMode = "paused";
      }
      if (plan.initialLayout) {
        const seq = allocSeq(ns);
        if (plan.initialLayout.source === "manual") {
          sc.beginManualLoad(seq);
        }
        ns.currentLoad = { kind: plan.initialLayout.source, run: plan.initialLayout.lp, seq };
      }
      if (plan.liveAction.type === "connect") {
        ns.liveStatus = plan.liveAction.silentOnFail ? "probing" : "connected";
      } else if (plan.liveAction.type === "available") {
        ns.liveStatus = "idle_avail";
      } else {
        ns.liveStatus = "idle_none";
      }
    });

    return nexts;
  }

  const INITIAL_STATES = [
    { liveStatus: "connected", tabMode: "live", activeRun: LP_A },
    { liveStatus: "probing", tabMode: null, activeRun: null },
    { liveStatus: "idle_avail", tabMode: "paused", activeRun: LP_A },
    { liveStatus: "error", tabMode: "live", activeRun: LP_A },
    { liveStatus: "idle_none", tabMode: null, activeRun: null },
  ].map((init) => canonicalize({
    ...init,
    currentLoad: null,
    staleManualSeq: 0,
    staleLive: false,
    pendingManualSeq: 0,
    deferred: null,
    uncommitted: null,
    expectedLive: null,
  }));

  const MAX_STATES = 25000;
  const visited = new Set();
  const queue = [];

  for (let i = 0; i < INITIAL_STATES.length; i++) {
    const s = INITIAL_STATES[i];
    visited.add(stateKey(s));
    queue.push({ state: s, depth: 0, trace: [`INIT#${i}(${s.liveStatus})`] });
  }

  let transitions = 0;
  let head = 0;
  while (head < queue.length && visited.size < MAX_STATES) {
    const { state, depth, trace } = queue[head++];

    for (const { label, state: nextState, postCheck } of stepActions(state)) {
      transitions++;
      const nextTrace = [...trace, label];
      checkStateInvariants(nextState, nextTrace, label);
      if (postCheck) postCheck(nextState, nextTrace);

      const key = stateKey(nextState);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ state: nextState, depth: depth + 1, trace: nextTrace });
      }
    }
  }

  assert.equal(head, queue.length, `State space exceeded MAX_STATES (${MAX_STATES}) before full exhaustion`);
  assert.ok(visited.size >= 400, `Expected broad reachable state graph, only visited ${visited.size} states`);
  assert.ok(transitions >= 4000, `Expected thousands of checked transitions, only ran ${transitions}`);
});
