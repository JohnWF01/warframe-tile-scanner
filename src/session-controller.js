/**
 * Pure tab session state machine & boot router for Warframe Tile Scanner.
 *
 * Enforces a single invariant across Landing, Manual layouts, Share URLs, and Live Mode:
 *   LiveBridge is active if and only if the tab is in live mode.
 *
 * Zero DOM dependencies so every boot priority and mode transition can be exhaustively
 * unit-tested with `node --test`.
 */

/**
 * Resolves the initial boot plan from URL fragments, per-tab sessionStorage state,
 * and cross-tab saved Live credentials.
 *
 * Priority order (mutually exclusive):
 *   1. Explicit `#live=<port>.<token>` handoff from watcher.pyw -> live mode
 *   2. Explicit compact Share URL (`#Region/Mission/<code>[.s232]`) -> manual mode
 *   3. F5 reload of an active live tab (`tabMode === "live"` + `savedLive`) -> live mode (+ optimistic savedTabRun)
 *   4. F5 reload of a manual tab (`savedTabRun`) -> manual mode
 *   5. Fresh tab / bookmark while watcher is running (`savedLive` + `tabMode !== "paused"`) -> silent live probe
 *   6. Otherwise -> home (landing), keeping `savedLive` available for 1-click Reconnect
 *
 * @param {{
 *   bootLive?: { port: number, token: string } | null,
 *   initialShare?: { entry: { fullPath: string }, nodeId?: string } | null,
 *   savedTabRun?: { lp: string, node?: string } | null,
 *   savedLive?: { port: number, token: string } | null,
 *   tabMode?: "live" | "paused" | null,
 * }} input
 * @returns {{
 *   mode: "live" | "manual" | "home",
 *   initialLayout: { lp: string, node: string, source: "live" | "manual" } | null,
 *   liveAction:
 *     | { type: "connect", creds: { port: number, token: string }, silentOnFail: boolean }
 *     | { type: "available", creds: { port: number, token: string } }
 *     | { type: "none" },
 *   pauseTabMode: boolean,
 * }}
 */
export function resolveBootPlan({
  bootLive = null,
  initialShare = null,
  savedTabRun = null,
  savedLive = null,
  tabMode = null,
} = {}) {
  if (bootLive) {
    return {
      mode: "live",
      initialLayout: initialShare
        ? { lp: initialShare.entry.fullPath, node: initialShare.nodeId || "", source: "live" }
        : null,
      liveAction: { type: "connect", creds: bootLive, silentOnFail: false },
      pauseTabMode: false,
    };
  }

  if (initialShare) {
    return {
      mode: "manual",
      initialLayout: {
        lp: initialShare.entry.fullPath,
        node: initialShare.nodeId || "",
        source: "manual",
      },
      liveAction: savedLive ? { type: "available", creds: savedLive } : { type: "none" },
      pauseTabMode: tabMode === "live",
    };
  }

  if (tabMode === "live" && savedLive) {
    return {
      mode: "live",
      initialLayout: savedTabRun
        ? { lp: savedTabRun.lp, node: savedTabRun.node || "", source: "live" }
        : null,
      liveAction: { type: "connect", creds: savedLive, silentOnFail: true },
      pauseTabMode: false,
    };
  }

  if (savedTabRun) {
    return {
      mode: "manual",
      initialLayout: { lp: savedTabRun.lp, node: savedTabRun.node || "", source: "manual" },
      liveAction: savedLive ? { type: "available", creds: savedLive } : { type: "none" },
      pauseTabMode: false,
    };
  }

  if (savedLive && tabMode !== "paused") {
    return {
      mode: "live",
      initialLayout: null,
      liveAction: { type: "connect", creds: savedLive, silentOnFail: true },
      pauseTabMode: false,
    };
  }

  return {
    mode: "home",
    initialLayout: null,
    liveAction: savedLive ? { type: "available", creds: savedLive } : { type: "none" },
    pauseTabMode: false,
  };
}

/**
 * Coordinates transitions between manual loads, live mission deliveries, and returning home.
 *
 * Key guarantees:
 * - Manual loads never prematurely disconnect Live Mode before resolving/committing.
 * - Any live mission arriving while a manual load/scan is in flight is stashed and replayed
 *   if the manual load fails or aborts, so Live Mode never drops a mission.
 * - Returning home pauses active/probing Live sessions (leaving error banners retryable)
 *   and marks paused tab mode when reconnect creds exist so F5 stays on the landing page.
 */
export class SessionCoordinator {
  constructor() {
    this.pendingManualSeq = 0;
    this.deferredLiveMission = null;
    this.uncommittedLiveMission = null;
  }

  get hasPendingManual() {
    return this.pendingManualSeq !== 0;
  }

  _manualPauseEffect({ liveState, tabMode = null }) {
    if (liveState.isActive || liveState.isProbing) {
      return {
        disconnectLive: { forget: false },
        pauseTabMode: false,
        livePaused: Boolean(liveState.isActive),
      };
    }
    if (liveState.status === "error") {
      return {
        disconnectLive: { forget: true },
        pauseTabMode: false,
        livePaused: false,
      };
    }
    return {
      disconnectLive: null,
      pauseTabMode: tabMode === "live",
      livePaused: false,
    };
  }

  /**
   * Marks a manual scan or layout load as in-flight under sequence ID `seq`.
   * Preserves any stashed/uncommitted live mission across rapid back-to-back manual loads.
   * @param {number} seq
   */
  beginManualLoad(seq) {
    this.pendingManualSeq = seq;
  }

  /**
   * Handles an incoming mission from LiveBridge.
   * @param {{ lp: string, node?: string, seq?: number }} mission
   * @returns {{ action: "defer" } | { action: "deliver", mission: { lp: string, node?: string, seq?: number } }}
   */
  onLiveMission(mission) {
    if (this.pendingManualSeq !== 0) {
      this.deferredLiveMission = mission;
      return { action: "defer" };
    }
    this.uncommittedLiveMission = mission;
    return { action: "deliver", mission };
  }

  /**
   * Marks a delivered live mission as settled without a full `loadRun` commit
   * (e.g. deduplicated against `activeRun`, node-only in-place update, or unrecoverable live decode error).
   * Preserves `uncommittedLiveMission` if a manual load interrupted it (`hasPendingManual === true`)
   * or if a newer load already superseded this settlement (`superseded === true`).
   * @param {{ interruptedByManual?: boolean, superseded?: boolean }} [opts]
   */
  onLiveMissionSettled({ interruptedByManual = false, superseded = false } = {}) {
    if (!interruptedByManual && !superseded && !this.hasPendingManual) {
      this.uncommittedLiveMission = null;
    }
  }

  /**
   * Invoked at the single commit choke point once a layout has actually decoded and is ready to display.
   * @param {{
   *   seq: number,
   *   source: "manual" | "live",
   *   liveState: { status: string, isActive: boolean, isProbing: boolean },
   *   tabMode?: "live" | "paused" | null,
   * }} ctx
   * @returns {{
   *   disconnectLive: { forget: boolean } | null,
   *   pauseTabMode: boolean,
   *   livePaused: boolean,
   * }}
   */
  onLayoutCommitted({ seq, source, liveState, tabMode = null }) {
    if (source === "manual") {
      if (this.pendingManualSeq === seq) {
        this.pendingManualSeq = 0;
      }
      this.deferredLiveMission = null;
      this.uncommittedLiveMission = null;
      return this._manualPauseEffect({ liveState, tabMode });
    }

    this.deferredLiveMission = null;
    this.uncommittedLiveMission = null;
    return {
      disconnectLive: null,
      pauseTabMode: false,
      livePaused: false,
    };
  }

  /**
   * Invoked when a same-tab Share URL hashchange occurs (without `#live=`).
   * Ensures even a Share URL matching `activeRun` pauses Live Mode or cancels a different pending load.
   * @param {{
   *   matchesActiveRun: boolean,
   *   hasDifferentPendingRun: boolean,
   *   liveState: { status: string, isActive: boolean, isProbing: boolean },
   *   tabMode?: "live" | "paused" | null,
   * }} ctx
   */
  onHashShare({ matchesActiveRun, hasDifferentPendingRun, liveState, tabMode = null }) {
    if (!matchesActiveRun || hasDifferentPendingRun) {
      return {
        shouldLoad: true,
        disconnectLive: null,
        pauseTabMode: false,
        livePaused: false,
      };
    }
    this.deferredLiveMission = null;
    this.uncommittedLiveMission = null;
    return {
      shouldLoad: false,
      ...this._manualPauseEffect({ liveState, tabMode }),
    };
  }

  /**
   * Invoked in `finally` when a manual scan or layout load settles without committing
   * (or after committing, where it is a safe no-op).
   * Replays either a deferred live mission or an in-flight live mission interrupted by this failed load.
   * @param {number} seq
   * @param {{ committed: boolean, liveActive: boolean }} ctx
   * @returns {{ replayMission: { lp: string, node?: string, seq?: number } | null }}
   */
  onManualLoadSettled(seq, { committed, liveActive }) {
    if (this.pendingManualSeq !== seq) {
      return { replayMission: null };
    }
    this.pendingManualSeq = 0;
    const toReplay = this.deferredLiveMission || this.uncommittedLiveMission;
    this.deferredLiveMission = null;
    if (!committed && liveActive && toReplay) {
      this.uncommittedLiveMission = toReplay;
      return { replayMission: toReplay };
    }
    this.uncommittedLiveMission = null;
    return { replayMission: null };
  }

  /**
   * Invoked when the user explicitly requests Live takeover (Reconnect / Retry / `#live=` hashchange).
   */
  onLiveRequested() {
    this.pendingManualSeq = 0;
    this.deferredLiveMission = null;
    this.uncommittedLiveMission = null;
  }

  /**
   * Invoked when the user clicks Home (`#btnHome`) to return to the landing screen.
   * @param {{
   *   liveState: { status: string, isActive: boolean, isProbing: boolean, canReconnect: boolean },
   *   tabMode?: "live" | "paused" | null,
   * }} ctx
   * @returns {{ disconnectLive: { forget: boolean } | null, pauseTabMode: boolean }}
   */
  onReturnHome({ liveState, tabMode = null }) {
    this.pendingManualSeq = 0;
    this.deferredLiveMission = null;
    this.uncommittedLiveMission = null;

    if (liveState.isActive || liveState.isProbing) {
      return { disconnectLive: { forget: false }, pauseTabMode: false };
    }
    if ((liveState.status === "idle" && liveState.canReconnect) || tabMode === "live") {
      return { disconnectLive: null, pauseTabMode: true };
    }
    return { disconnectLive: null, pauseTabMode: false };
  }
}
