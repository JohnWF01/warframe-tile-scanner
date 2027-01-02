/**
 * Main application coordinator: handles landing dropzone, global EE.log drag-and-drop,
 * URL hash layout sharing, view controls, keyboard shortcuts, and Room Names JSON modal.
 */

import { StaticMapStore } from "./data-store.js";
import { RoomLabelStore, normalizeHexColor } from "./room-labels.js";
import {
  encodeShareHash,
  extractLayoutEntry,
  parseDirectLpInput,
  parseLogFile,
  parseShareHash,
} from "./log-parser.js";
import {
  LiveBridge,
  getLiveTabMode,
  loadLiveSession,
  parseLiveFragment,
  saveLiveSession,
  setLiveTabMode,
} from "./live-bridge.js";
import { SessionCoordinator, resolveBootPlan } from "./session-controller.js";
import {
  applyCategoryColors,
  DEFAULT_CAMERA_SETTINGS,
  DEFAULT_CATEGORY_COLORS,
  DEFAULT_VISUAL_SETTINGS,
  MapCanvasRenderer,
} from "./renderer.js";
import {
  closeColorPicker,
  escapeHtml,
  formatBreakableId,
  renderBreakdownHud,
  renderRoomEditor,
  renderSettingsPanel,
  syncRoomEditorDefaultColor,
} from "./ui.js";

const PREFS_KEY = "wf_layout_scanner_prefs_v1";
const TAB_RUN_KEY = "wf_layout_scanner_tab_run_v1";
const NAV_GRACE_MS = 1400;

function loadTabRun() {
  try {
    const raw = sessionStorage.getItem(TAB_RUN_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj.lp !== "string") return null;
    const parsed = extractLayoutEntry(obj.lp);
    if (!parsed) return null;
    const nodeId = typeof obj.node === "string" ? obj.node : "";
    return { lp: parsed.fullPath, node: nodeId };
  } catch {
    return null;
  }
}

function saveTabRun(lp, node = "") {
  try {
    sessionStorage.setItem(TAB_RUN_KEY, JSON.stringify({ lp, node: node || "" }));
  } catch {
    // ignore
  }
}

function clearTabRun() {
  try {
    sessionStorage.removeItem(TAB_RUN_KEY);
  } catch {
    // ignore
  }
}

function cleanAddressBar() {
  if (window.location.hash) {
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
}

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function savePrefs(patch) {
  try {
    const next = { ...loadPrefs(), ...patch };
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

async function bootstrap() {
  // Strip #live=<port>.<token> from the address bar immediately before async init
  const bootLive = parseLiveFragment(window.location.hash);
  if (bootLive) {
    saveLiveSession({ port: bootLive.port, token: bootLive.token });
    const cleanUrl = bootLive.cleanedHash || (window.location.pathname + window.location.search);
    history.replaceState(null, "", cleanUrl);
  }

  const store = new StaticMapStore("./data");
  const roomLabels = new RoomLabelStore(null, undefined, null);

  let storeInitPromise = null;
  const ensureStoreReady = () => {
    if (store.manifest) return Promise.resolve();
    if (!storeInitPromise) {
      storeInitPromise = store.init().then(
        () => {
          roomLabels.setDefaults(store.roomDefaults, store.cascadeSpawns);
        },
        (err) => {
          storeInitPromise = null;
          throw err;
        }
      );
    }
    return storeInitPromise;
  };

  // Elements
  const landingView = document.getElementById("landingView");
  const appShell = document.getElementById("appShell");
  const landingDrop = document.getElementById("landingDrop");
  const fileInput = document.getElementById("fileInput");
  const landingStatus = document.getElementById("landingStatus");

  // Kick off static data init immediately without blocking renderer creation or UI listeners
  ensureStoreReady().catch((err) => {
    if (landingStatus && !landingView.classList.contains("hidden") && !landingStatus.textContent) {
      landingStatus.textContent = `Initialization error: ${err.message || err}`;
      landingStatus.className = "landing-status error";
    }
  });
  const landingProgress = document.getElementById("landingProgress");
  const landingProgressFill = document.getElementById("landingProgressFill");
  const pasteLpInput = document.getElementById("pasteLpInput");
  const btnLoadLp = document.getElementById("btnLoadLp");
  const btnCopyLogPath = document.getElementById("btnCopyLogPath");
  const copyLogPathLabel = document.getElementById("copyLogPathLabel");
  const landingLiveBar = document.getElementById("landingLiveBar");
  const landingLiveDot = document.getElementById("landingLiveDot");
  const landingLiveText = document.getElementById("landingLiveText");
  const btnLandingLiveRetry = document.getElementById("btnLandingLiveRetry");
  const btnLandingLiveReconnect = document.getElementById("btnLandingLiveReconnect");
  const btnLandingLive = document.getElementById("btnLandingLive");

  const dropOverlay = document.getElementById("dropOverlay");
  const stageEl = document.querySelector(".stage");
  const topbarEl = document.querySelector(".topbar");
  const canvas = document.getElementById("mapCanvas");
  const tooltipEl = document.getElementById("mapTooltip");
  const hudEl = document.getElementById("breakdownHud");
  const loadingPill = document.getElementById("loadingPill");
  const toastEl = document.getElementById("toast");

  const settingsBodyEl = document.getElementById("settingsBody");
  const roomEditorPopEl = document.getElementById("roomEditorPop");

  const btnHome = document.getElementById("btnHome");
  const btnMobileMenu = document.getElementById("btnMobileMenu");
  const btnCloseMobileMenu = document.getElementById("btnCloseMobileMenu");
  const topbarDrawer = document.getElementById("topbarDrawer");
  const mobileMenuLiveDot = document.getElementById("mobileMenuLiveDot");
  const btnOpenLog = document.getElementById("btnOpenLog");
  const btnOpenLp = document.getElementById("btnOpenLp");
  const lpPop = document.getElementById("lpPop");
  const btnCloseLpPop = document.getElementById("btnCloseLpPop");
  const workspaceLpInput = document.getElementById("workspaceLpInput");
  const btnWorkspaceLoadLp = document.getElementById("btnWorkspaceLoadLp");
  const lpPopHint = document.getElementById("lpPopHint");
  const btnLive = document.getElementById("btnLive");
  const topbarLiveDot = document.getElementById("topbarLiveDot");
  const livePop = document.getElementById("livePop");
  const btnCloseLive = document.getElementById("btnCloseLive");
  const liveIdleView = document.getElementById("liveIdleView");
  const liveActiveView = document.getElementById("liveActiveView");
  const liveErrorBanner = document.getElementById("liveErrorBanner");
  const liveErrorText = document.getElementById("liveErrorText");
  const btnLiveRetry = document.getElementById("btnLiveRetry");
  const btnLiveDismiss = document.getElementById("btnLiveDismiss");
  const liveReconnectBar = document.getElementById("liveReconnectBar");
  const liveReconnectSub = document.getElementById("liveReconnectSub");
  const btnLiveReconnect = document.getElementById("btnLiveReconnect");
  const liveCardDot = document.getElementById("liveCardDot");
  const liveStatusHeadline = document.getElementById("liveStatusHeadline");
  const liveStatusSub = document.getElementById("liveStatusSub");
  const liveUpdateBanner = document.getElementById("liveUpdateBanner");
  const liveUpdateText = document.getElementById("liveUpdateText");
  const btnLiveDisconnect = document.getElementById("btnLiveDisconnect");
  const btnShareLink = document.getElementById("btnShareLink");
  const shareLinkLabel = document.getElementById("shareLinkLabel");
  const btnTopView = document.getElementById("btnTopView");
  const btnFit = document.getElementById("btnFit");
  const btnRotate = document.getElementById("btnRotate");
  const btnRoomNames = document.getElementById("btnRoomNames");
  const btnSettings = document.getElementById("btnSettings");
  const settingsPop = document.getElementById("settingsPop");
  const btnCloseSettings = document.getElementById("btnCloseSettings");
  const btnHelp = document.getElementById("btnHelp");
  const btnCloseHelp = document.getElementById("btnCloseHelp");
  const helpPop = document.getElementById("helpPop");

  const chkClean = document.getElementById("chkClean");
  const chkDoors = document.getElementById("chkDoors");
  const chkCaps = document.getElementById("chkCaps");
  const chkExos = document.getElementById("chkExos");
  const btnLabels = document.getElementById("btnLabels");
  const labelModeBadge = document.getElementById("labelModeBadge");

  // Import / Export modal elements
  const roomNamesModal = document.getElementById("roomNamesModal");
  const roomNamesSummaryEl = document.getElementById("roomNamesSummary");
  const roomNamesErrorEl = document.getElementById("roomNamesError");
  const roomNamesFooterEl = document.getElementById("roomNamesFooter");
  const btnCloseRoomNames = document.getElementById("btnCloseRoomNames");
  const btnExportRoomNames = document.getElementById("btnExportRoomNames");
  const btnImportRoomNames = document.getElementById("btnImportRoomNames");
  const importRoomNamesInput = document.getElementById("importRoomNamesInput");
  const btnResetAllRoomNames = document.getElementById("btnResetAllRoomNames");

  // App state
  let activeRun = null;
  let activeSpatial = null;
  let activeSummary = null;
  let selection = null; // { kind: "room" | "cap", idx: number } | null
  let toastTimer = null;
  let resolveSeq = 0;
  let activeScanAbort = null;
  let pendingRunKey = "";
  let pendingRunSeq = 0;
  let capLoadSeq = 0;
  let activeRunPillSeq = 0;
  let activeCapPillSeq = 0;
  let hudMobileExpanded = false;
  const mobileMedia = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 768px)") : null;
  const isMobileViewport = () => (mobileMedia ? mobileMedia.matches : window.innerWidth <= 768);
  const session = new SessionCoordinator();

  function showLoadingPill(text, owner, seq) {
    if (owner === "run") activeRunPillSeq = seq;
    else if (owner === "cap") activeCapPillSeq = seq;
    loadingPill.textContent = text;
    loadingPill.classList.remove("hidden");
  }

  function releaseLoadingPill(owner, seq) {
    if (owner === "run" && activeRunPillSeq === seq) activeRunPillSeq = 0;
    else if (owner === "cap" && activeCapPillSeq === seq) activeCapPillSeq = 0;
    if (activeRunPillSeq === 0 && activeCapPillSeq === 0) {
      loadingPill.classList.add("hidden");
    }
  }

  function clearPendingRun(expectedSeq = null) {
    if (expectedSeq === null || pendingRunSeq === expectedSeq) {
      pendingRunKey = "";
      pendingRunSeq = 0;
    }
  }

  async function ensureCapsLoadedForSpatial(targetSpatial) {
    if (!targetSpatial || activeSpatial !== targetSpatial || !renderer.options.caps) return;
    const cachedFull = store.peekNavmeshesForSpatial(targetSpatial, { includeCaps: true });
    if (cachedFull !== null) {
      renderer.setNavmeshes(cachedFull);
      return;
    }
    const myCapSeq = ++capLoadSeq;
    showLoadingPill("Loading cap geometry…", "cap", myCapSeq);
    try {
      const fullNav = await store.loadNavmeshesForSpatial(targetSpatial, {
        includeCaps: true,
        onPackError() {
          if (activeSpatial === targetSpatial) {
            showToast("Some cap geometry packs failed to load — showing simplified blocks");
          }
        },
      });
      if (activeSpatial === targetSpatial && renderer.options.caps) {
        renderer.setNavmeshes(fullNav);
      }
    } finally {
      releaseLoadingPill("cap", myCapSeq);
    }
  }

  function cancelActiveScan() {
    if (activeScanAbort) {
      activeScanAbort.abort();
      activeScanAbort = null;
    }
  }

  function formatFileSize(bytes) {
    if (bytes >= 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2400);
  }

  let lastTopbarH = 0;
  function syncTopbarHeight() {
    if (!topbarEl) return;
    const h = Math.ceil(topbarEl.getBoundingClientRect().height);
    if (h <= 0) {
      if (lastTopbarH !== 0) {
        lastTopbarH = 0;
        document.documentElement.style.removeProperty("--topbar-h");
      }
      return;
    }
    if (h !== lastTopbarH) {
      lastTopbarH = h;
      document.documentElement.style.setProperty("--topbar-h", `${h}px`);
    }
  }

  function showWorkspace() {
    if (livePop && livePop.classList.contains("live-pop-centered")) {
      livePop.classList.add("hidden");
      livePop.classList.remove("live-pop-centered");
    }
    const wasLanding = !landingView.classList.contains("hidden");
    if (!wasLanding) return false;
    if (pasteLpInput) {
      pasteLpInput.value = "";
      if (document.activeElement === pasteLpInput) pasteLpInput.blur();
    }
    landingProgress.classList.add("hidden");
    landingProgressFill.style.width = "0%";
    landingStatus.textContent = "";
    landingStatus.className = "landing-status";
    landingView.classList.add("hidden");
    appShell.classList.remove("hidden");
    syncTopbarHeight();
    renderer.resize();
    return true;
  }

  if (topbarEl && typeof ResizeObserver !== "undefined") {
    new ResizeObserver(syncTopbarHeight).observe(topbarEl);
  }

  let lastTooltipKey = null;
  let tooltipW = 0;
  let tooltipH = 0;

  const renderer = new MapCanvasRenderer(canvas, {
    getHudObstacleRect() {
      if (!hudEl || hudEl.classList.contains("hidden")) return null;
      const cRect = canvas.getBoundingClientRect();
      const hRect = hudEl.getBoundingClientRect();
      if (hRect.width <= 0 || hRect.height <= 0 || cRect.width <= 0 || cRect.height <= 0) return null;
      return {
        left: Math.max(0, hRect.left - cRect.left),
        top: Math.max(0, hRect.top - cRect.top),
        right: Math.max(0, hRect.right - cRect.left),
        bottom: Math.max(0, hRect.bottom - cRect.top),
      };
    },
    onViewChange({ isTopView }) {
      btnTopView.classList.toggle("active", isTopView);
    },
    onSelectRoom(idx) {
      selection = idx !== null ? { kind: "room", idx } : null;
      if (selection && isMobileViewport() && hudMobileExpanded) {
        hudMobileExpanded = false;
      }
      refreshPanels();
    },
    onSelectCap(capIdx) {
      selection = capIdx !== null ? { kind: "cap", idx: capIdx } : null;
      if (selection && isMobileViewport() && hudMobileExpanded) {
        hudMobileExpanded = false;
      }
      refreshPanels();
    },
    onHover(hit, clientX, clientY) {
      if (!hit || !activeSpatial || !activeSummary) {
        if (lastTooltipKey !== null) {
          lastTooltipKey = null;
          tooltipEl.classList.add("hidden");
        }
        return;
      }
      const key = `${hit.kind}:${hit.idx}`;
      if (key !== lastTooltipKey) {
        lastTooltipKey = key;
        if (hit.kind === "room") {
          const pos = activeSpatial.rooms.findIndex((r) => r.idx === hit.idx);
          const rm = activeSpatial.rooms[pos];
          const info = activeSummary.roomInfos[pos];
          const colorDot = info?.color
            ? `<span class="tt-swatch" style="background:${escapeHtml(info.color)}"></span>`
            : "";
          const exoTag = info?.exos !== null && info?.exos !== undefined
            ? ` · <span class="mono">${info.exos} exo${info.exos === 1 ? "" : "s"}</span>`
            : "";
          const headTitle = info?.callout ? escapeHtml(info.callout) : formatBreakableId(rm.name);
          tooltipEl.innerHTML = `
            <div class="tt-head">${colorDot}<strong>${headTitle}</strong></div>
            <div class="tt-sub mono">[${escapeHtml(rm.cat)}] ${formatBreakableId(rm.name)}${exoTag}</div>
          `;
        } else {
          const cap = activeSpatial.caps[hit.idx];
          const info = activeSummary.capInfos[hit.idx];
          const capTitle = info?.callout ? escapeHtml(info.callout) : formatBreakableId(cap.name);
          tooltipEl.innerHTML = `
            <div class="tt-head"><strong>${capTitle}</strong></div>
            <div class="tt-sub mono">[Cap] r${cap.room}.p${cap.portal} · ${formatBreakableId(cap.name)}</div>
          `;
        }
        tooltipEl.classList.remove("hidden");
        const rect = tooltipEl.getBoundingClientRect();
        tooltipW = rect.width;
        tooltipH = rect.height;
      }
      const pad = 14;
      let left = clientX + pad;
      let top = clientY + pad;
      if (left + tooltipW > window.innerWidth - 10) left = clientX - tooltipW - pad;
      if (top + tooltipH > window.innerHeight - 10) top = clientY - tooltipH - pad;
      tooltipEl.style.transform = `translate3d(${Math.round(Math.max(8, left))}px, ${Math.round(Math.max(8, top))}px, 0)`;
    },
  });

  if (!renderer.gl) {
    const glMsg = "WebGL2 is unavailable in this browser or GPU configuration — 3D map cannot render.";
    landingStatus.textContent = glMsg;
    landingStatus.className = "landing-status error";
  }

  // Restore user view prefs & custom colors (sanitized against corrupted storage)
  const prefs = loadPrefs();
  const catColors = { ...DEFAULT_CATEGORY_COLORS };
  if (prefs.catColors && typeof prefs.catColors === "object") {
    for (const key of Object.keys(DEFAULT_CATEGORY_COLORS)) {
      const cleanHex = normalizeHexColor(prefs.catColors[key]);
      if (cleanHex) catColors[key] = cleanHex;
    }
  }
  const rawCam = prefs.camSettings && typeof prefs.camSettings === "object" ? prefs.camSettings : {};
  let camSettings = {
    orbitSensitivity: typeof rawCam.orbitSensitivity === "number" && Number.isFinite(rawCam.orbitSensitivity)
      ? Math.max(0.3, Math.min(3.0, rawCam.orbitSensitivity))
      : DEFAULT_CAMERA_SETTINGS.orbitSensitivity,
    zoomSensitivity: typeof rawCam.zoomSensitivity === "number" && Number.isFinite(rawCam.zoomSensitivity)
      ? Math.max(0.3, Math.min(3.0, rawCam.zoomSensitivity))
      : DEFAULT_CAMERA_SETTINGS.zoomSensitivity,
    invertOrbitY: typeof rawCam.invertOrbitY === "boolean"
      ? rawCam.invertOrbitY
      : DEFAULT_CAMERA_SETTINGS.invertOrbitY,
  };
  const rawVis = prefs.visualSettings && typeof prefs.visualSettings === "object" ? prefs.visualSettings : {};
  let visualSettings = {
    shadows: typeof rawVis.shadows === "boolean" ? rawVis.shadows : DEFAULT_VISUAL_SETTINGS.shadows,
  };
  let activeCatColors = catColors;
  const syncExoCssVar = () => {
    document.documentElement.style.setProperty("--exo-color", activeCatColors.EXO || DEFAULT_CATEGORY_COLORS.EXO);
  };
  applyCategoryColors(activeCatColors);
  syncExoCssVar();
  renderer.setCameraSettings(camSettings);
  renderer.setVisualSettings(visualSettings);

  const LABEL_MODES = ["named", "all", "off"];
  const LABEL_BADGE = { named: "Named", all: "All", off: "Off" };
  let labelMode = LABEL_MODES.includes(prefs.labelMode) ? prefs.labelMode : "named";

  const syncLabelBtn = () => {
    labelModeBadge.textContent = LABEL_BADGE[labelMode];
    btnLabels.classList.toggle("active", labelMode !== "off");
    btnLabels.dataset.labelMode = labelMode;
  };
  syncLabelBtn();

  if (typeof prefs.clean === "boolean") chkClean.checked = prefs.clean;
  if (typeof prefs.doors === "boolean") chkDoors.checked = prefs.doors;
  if (typeof prefs.caps === "boolean") chkCaps.checked = prefs.caps;
  if (typeof prefs.exos === "boolean") chkExos.checked = prefs.exos;

  renderer.setOptions({
    clean: chkClean.checked,
    doors: chkDoors.checked,
    caps: chkCaps.checked,
    exos: chkExos.checked,
    labelMode,
  });

  function refreshSettings() {
    renderSettingsPanel(
      settingsBodyEl,
      { catColors: activeCatColors, camSettings, visualSettings },
      {
        onCatColor(key, hex) {
          activeCatColors = { ...activeCatColors, [key]: hex };
          applyCategoryColors(activeCatColors);
          syncExoCssVar();
          savePrefs({ catColors: activeCatColors });
          syncRoomEditorDefaultColor(roomEditorPopEl);
          renderer.scheduleRender();
        },
        onCameraSetting(patch) {
          camSettings = { ...camSettings, ...patch };
          renderer.setCameraSettings(camSettings);
          savePrefs({ camSettings });
        },
        onVisualSetting(patch) {
          visualSettings = { ...visualSettings, ...patch };
          renderer.setVisualSettings(visualSettings);
          savePrefs({ visualSettings });
        },
        onResetColors() {
          activeCatColors = { ...DEFAULT_CATEGORY_COLORS };
          camSettings = { ...DEFAULT_CAMERA_SETTINGS };
          visualSettings = { ...DEFAULT_VISUAL_SETTINGS };
          applyCategoryColors(activeCatColors);
          syncExoCssVar();
          renderer.setCameraSettings(camSettings);
          renderer.setVisualSettings(visualSettings);
          savePrefs({ catColors: undefined, camSettings: undefined, visualSettings: undefined });
          refreshPanels();
          refreshSettings();
        },
      }
    );
  }
  refreshSettings();

  function refreshPanels(skipEditorRebuild = false, reuseSummary = false) {
    lastTooltipKey = null;
    if (activeSpatial) {
      if (!reuseSummary || !activeSummary) {
        activeSummary = roomLabels.summarizeLayout(activeSpatial);
        renderer.updateSummary(activeSummary);
      }

      const nodeInfo = store.getNodeInfo(activeRun?.nodeId);
      renderBreakdownHud(hudEl, activeRun, activeSpatial, activeSummary, nodeInfo, {
        selectedRoomIdx: selection?.kind === "room" ? selection.idx : null,
        mobileExpanded: hudMobileExpanded,
      });

      if (!skipEditorRebuild) {
        renderRoomEditor(roomEditorPopEl, activeSpatial, selection, roomLabels, () => {
          selection = null;
          renderer.selectRoom(null);
          refreshPanels();
        });
      }
      stageEl?.classList.toggle("has-room-editor", Boolean(selection));
    } else {
      hudEl.classList.add("hidden");
      stageEl?.classList.remove("has-room-editor");
      renderRoomEditor(roomEditorPopEl, null, null, roomLabels, () => {});
    }
  }

  roomLabels.onChange((meta) => {
    refreshPanels(Boolean(meta?.liveColor));
    updateRoomNamesModalSummary();
  });

  async function copyTextToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      try {
        ta.select();
        return document.execCommand("copy");
      } catch {
        return false;
      } finally {
        ta.remove();
      }
    }
  }

  async function loadRun(run, { source = "manual", successToast = "", mySeq = ++resolveSeq } = {}) {
    if (!run) return false;
    cancelActiveScan();
    if (source === "manual") {
      session.beginManualLoad(mySeq);
    }
    const isCurrent = () => mySeq === resolveSeq;
    const isOnLanding = () => !landingView.classList.contains("hidden");
    const runKey = `${run.fullPath}|${run.nodeId || ""}`;
    pendingRunKey = runKey;
    pendingRunSeq = mySeq;
    let targetSpatial = null;
    let committed = false;

    if (isOnLanding()) {
      landingStatus.textContent = "Decoding layout…";
      landingStatus.className = "landing-status";
      landingProgress.classList.add("hidden");
      landingProgressFill.style.width = "0%";
    } else {
      showLoadingPill("Decoding layout…", "run", mySeq);
    }

    const commitLayout = (initialNavMap, navIncludedCaps) => {
      committed = true;
      const commitEffect = session.onLayoutCommitted({
        seq: mySeq,
        source,
        liveState: getLiveSnapshot(),
        tabMode: getLiveTabMode(),
      });
      if (commitEffect.disconnectLive) {
        liveBridge.disconnect(commitEffect.disconnectLive);
      } else if (commitEffect.pauseTabMode) {
        setLiveTabMode("paused");
      }

      activeRun = run;
      selection = null;
      hudMobileExpanded = false;
      activeSpatial = targetSpatial;
      activeSummary = roomLabels.summarizeLayout(activeSpatial);

      let navToApply = initialNavMap;
      let needsAsyncCapUpgrade = false;
      if (renderer.options.caps && !navIncludedCaps) {
        const cachedFull = store.peekNavmeshesForSpatial(activeSpatial, { includeCaps: true });
        if (cachedFull !== null) {
          navToApply = cachedFull;
        } else {
          needsAsyncCapUpgrade = true;
        }
      }

      const revealedFromLanding = showWorkspace();
      if (revealedFromLanding
          && roomNamesModal.classList.contains("hidden")
          && (!document.activeElement || !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName))) {
        canvas.focus({ preventScroll: true });
      }
      lastTooltipKey = null;
      tooltipEl.classList.add("hidden");
      refreshPanels(false, true);
      renderer.setLayout(activeSpatial, activeSummary, navToApply);
      const toastMsg = commitEffect.livePaused
        ? (successToast ? `${successToast} · Live paused` : "Live paused")
        : successToast;
      if (!renderer.gl) {
        showToast("WebGL2 is unavailable — 3D geometry cannot render.");
      } else if (toastMsg) {
        showToast(toastMsg);
      }

      saveTabRun(run.fullPath, run.nodeId || "");
      cleanAddressBar();

      if (needsAsyncCapUpgrade) {
        void ensureCapsLoadedForSpatial(activeSpatial);
      }
    };

    try {
      await ensureStoreReady();
      if (!isCurrent()) return false;

      // Start guaranteed-needed nav pack download in parallel with region level pool
      store.prefetchNavForRun(run);
      const res = await store.resolveRun(run);
      if (!isCurrent()) return false;

      if (res.error) {
        if (isOnLanding()) {
          landingStatus.textContent = res.error;
          landingStatus.className = "landing-status error";
          landingProgress.classList.add("hidden");
        } else {
          releaseLoadingPill("run", mySeq);
          showToast(res.error);
        }
        return false;
      }

      targetSpatial = res.spatial;
      const includeCaps = Boolean(renderer.options.caps);
      const cachedNav = store.peekNavmeshesForSpatial(targetSpatial, { includeCaps });
      if (cachedNav !== null) {
        commitLayout(cachedNav, includeCaps);
        return true;
      }

      if (isOnLanding()) {
        landingStatus.textContent = "Loading 3D geometry…";
        landingStatus.className = "landing-status";
      } else {
        showLoadingPill("Loading 3D geometry…", "run", mySeq);
      }

      let latestNav = null;
      let packErrNotified = false;
      const navPromise = store.loadNavmeshesForSpatial(targetSpatial, {
        includeCaps,
        onProgress(partialNav) {
          latestNav = partialNav;
          if (committed && activeSpatial === targetSpatial) {
            if (renderer.options.caps && !includeCaps) {
              const cachedFull = store.peekNavmeshesForSpatial(targetSpatial, { includeCaps: true });
              renderer.setNavmeshes(cachedFull !== null ? cachedFull : partialNav);
            } else {
              renderer.setNavmeshes(partialNav);
            }
          }
        },
        onPackError() {
          if (!packErrNotified && (isCurrent() || activeSpatial === targetSpatial)) {
            packErrNotified = true;
            showToast("Some 3D geometry packs failed to load — showing simplified blocks");
          }
        },
      });

      const GRACE = Symbol("navGrace");
      let graceTimer = null;
      const raced = await Promise.race([
        navPromise,
        new Promise((resolve) => {
          graceTimer = setTimeout(() => resolve(GRACE), NAV_GRACE_MS);
        }),
      ]);
      clearTimeout(graceTimer);
      if (!isCurrent()) return false;

      if (raced !== GRACE) {
        commitLayout(raced, includeCaps);
        return true;
      }

      // Grace window elapsed (slow network or huge multi-pack): reveal workspace with boxes/partial nav
      commitLayout(latestNav || new Map(), includeCaps);
      showLoadingPill("Loading 3D geometry…", "run", mySeq);

      const finalNav = await navPromise;
      if (activeSpatial !== targetSpatial) return true;
      if (renderer.options.caps && !includeCaps) {
        const cachedFull = store.peekNavmeshesForSpatial(targetSpatial, { includeCaps: true });
        if (cachedFull !== null) {
          renderer.setNavmeshes(cachedFull);
        } else {
          if (finalNav.size > 0 || (latestNav && latestNav.size > 0)) {
            renderer.setNavmeshes(finalNav);
          }
          void ensureCapsLoadedForSpatial(targetSpatial);
        }
      } else if (finalNav.size > 0 || (latestNav && latestNav.size > 0)) {
        renderer.setNavmeshes(finalNav);
      }
      return true;
    } catch (err) {
      if (!isCurrent() && (!committed || activeSpatial !== targetSpatial)) return false;
      const msg = `Error: ${err.message || err}`;
      if (isOnLanding()) {
        landingStatus.textContent = msg;
        landingStatus.className = "landing-status error";
        landingProgress.classList.add("hidden");
      } else {
        showToast(msg);
      }
      return false;
    } finally {
      clearPendingRun(mySeq);
      releaseLoadingPill("run", mySeq);
      if (source === "manual") {
        const { replayMission } = session.onManualLoadSettled(mySeq, {
          committed,
          liveActive: liveBridge.isActive || liveBridge.isProbing,
        });
        if (replayMission) {
          void deliverLiveMission(replayMission);
        }
      } else if (!committed) {
        session.onLiveMissionSettled({
          interruptedByManual: session.hasPendingManual,
          superseded: !isCurrent(),
        });
      }
    }
  }

  async function handleLogFile(file) {
    if (!file) return;
    cancelActiveScan();
    const mySeq = ++resolveSeq;
    clearPendingRun();
    session.beginManualLoad(mySeq);
    const scanAbort = new AbortController();
    activeScanAbort = scanAbort;
    const isOnLanding = () => !landingView.classList.contains("hidden");
    let handedOffToLoadRun = false;

    if (isOnLanding()) {
      landingStatus.textContent = `Scanning ${file.name} (${formatFileSize(file.size)})…`;
      landingStatus.className = "landing-status";
      landingProgress.classList.remove("hidden");
      landingProgressFill.style.width = "0%";
    } else {
      showLoadingPill(`Scanning ${file.name}…`, "run", mySeq);
    }

    try {
      const { runs: parsedRuns, lineCount } = await parseLogFile(file, (pct) => {
        if (mySeq !== resolveSeq) return;
        if (isOnLanding()) {
          landingProgressFill.style.width = `${pct}%`;
        } else {
          showLoadingPill(`Scanning ${file.name} (${pct}%)…`, "run", mySeq);
        }
      }, { latestOnly: true, signal: scanAbort.signal });
      if (activeScanAbort === scanAbort) activeScanAbort = null;
      if (mySeq !== resolveSeq) return;

      if (parsedRuns.length === 0) {
        const msg = `No procedural mission layouts found in ${file.name} (${lineCount.toLocaleString()} lines scanned). Make sure you loaded into a mission during this session.`;
        if (isOnLanding()) {
          landingStatus.textContent = msg;
          landingStatus.className = "landing-status error";
          landingProgress.classList.add("hidden");
        } else {
          releaseLoadingPill("run", mySeq);
          showToast("No mission layouts found in that file.");
        }
        return;
      }

      const latestRun = parsedRuns[parsedRuns.length - 1];
      handedOffToLoadRun = true;
      await loadRun(latestRun, {
        source: "manual",
        successToast: `Loaded layout from ${file.name}`,
        mySeq,
      });
    } catch (err) {
      if (activeScanAbort === scanAbort) activeScanAbort = null;
      if (err?.name === "AbortError" || mySeq !== resolveSeq) {
        releaseLoadingPill("run", mySeq);
        return;
      }
      const msg = `Could not read ${file.name}: ${err.message || err}`;
      if (isOnLanding()) {
        landingStatus.textContent = msg;
        landingStatus.className = "landing-status error";
        landingProgress.classList.add("hidden");
      } else {
        releaseLoadingPill("run", mySeq);
        showToast(msg);
      }
    } finally {
      if (!handedOffToLoadRun) {
        const { replayMission } = session.onManualLoadSettled(mySeq, {
          committed: false,
          liveActive: liveBridge.isActive || liveBridge.isProbing,
        });
        if (replayMission) {
          void deliverLiveMission(replayMission);
        }
      }
    }
  }

  async function loadDirectLp(rawInput, nodeId = "", { source = "manual", successToast = "" } = {}) {
    const parsedInput = parseDirectLpInput(rawInput);
    if (!parsedInput) {
      const onLanding = !landingView.classList.contains("hidden");
      if (onLanding && !activeScanAbort && !pendingRunKey) {
        landingProgress.classList.add("hidden");
        landingStatus.textContent = "Paste a valid /Lotus/Levels/Proc/<Region>/<Mission>/<code>.lp line.";
        landingStatus.className = "landing-status error";
      } else {
        showToast("Invalid .lp path");
      }
      return false;
    }
    const nextRun = {
      id: 1,
      nodeId: nodeId || parsedInput.nodeId || "",
      ...parsedInput.entry,
      logTimeSec: null,
    };
    return loadRun(nextRun, { source, successToast });
  }

  // Use native <input type="file"> directly so Chromium browsers don't block %LOCALAPPDATA%\Warframe
  function openLogFilePicker() {
    fileInput.click();
  }

  // Landing dropzone & file picker
  landingDrop.addEventListener("click", () => openLogFilePicker());
  landingDrop.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openLogFilePicker();
    }
  });
  btnOpenLog.addEventListener("click", () => {
    closeMobileMenu();
    openLogFilePicker();
  });

  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (file) handleLogFile(file);
  });

  function renderLiveUi(state) {
    const status = state.status;
    const isPaused = status === "idle" && Boolean(state.canReconnect);
    const uiStatus = isPaused ? "paused" : status;
    const hasUpdate = status === "connected" && Boolean(state.updateAvailable);
    if (topbarLiveDot) topbarLiveDot.dataset.status = uiStatus;
    if (mobileMenuLiveDot) mobileMenuLiveDot.dataset.status = uiStatus;
    if (btnMobileMenu) {
      btnMobileMenu.dataset.liveStatus = uiStatus;
      if (hasUpdate) btnMobileMenu.dataset.liveUpdate = "true";
      else delete btnMobileMenu.dataset.liveUpdate;
    }
    if (landingLiveDot) landingLiveDot.dataset.status = uiStatus;
    if (liveCardDot) liveCardDot.dataset.status = status;
    if (btnLive) {
      btnLive.dataset.liveStatus = uiStatus;
      if (hasUpdate) {
        btnLive.dataset.liveUpdate = "true";
      } else {
        delete btnLive.dataset.liveUpdate;
      }
      if (status === "connected") {
        btnLive.title = hasUpdate
          ? `Live · ${state.detail || "Watching EE.log"} · Update available (watcher v${state.latestVersion})`
          : `Live · ${state.detail || "Watching EE.log"}`;
      } else if (status === "connecting" || status === "reconnecting") {
        btnLive.title = `Live · ${state.detail || "Connecting…"}`;
      } else if (status === "error") {
        btnLive.title = state.detail ? `Live error · ${state.detail}` : "Live connection failed";
      } else if (isPaused) {
        btnLive.title = "Live paused · Click to reconnect";
      } else {
        btnLive.title = "Live EE.log auto-update mode";
      }
    }
    if (landingLiveBar) {
      landingLiveBar.dataset.liveStatus = uiStatus;
      if (hasUpdate) {
        landingLiveBar.dataset.liveUpdate = "true";
      } else {
        delete landingLiveBar.dataset.liveUpdate;
      }
    }

    if (landingLiveText && btnLandingLive) {
      const canLandingRetry = status === "error" && Boolean(state.port);
      btnLandingLiveRetry?.classList.toggle("hidden", !canLandingRetry);
      btnLandingLiveReconnect?.classList.toggle("hidden", !isPaused);
      if (status === "connected") {
        landingLiveText.textContent = hasUpdate
          ? `Live · Update available (watcher v${state.latestVersion})`
          : `Live · ${state.detail || "Watching EE.log"}`;
        btnLandingLive.textContent = hasUpdate ? "Update" : "Manage";
      } else if (status === "connecting" || status === "reconnecting") {
        landingLiveText.textContent = `Live · ${state.detail || "Connecting…"}`;
        btnLandingLive.textContent = "Status";
      } else if (status === "error") {
        landingLiveText.textContent = state.detail || "Live connection failed";
        btnLandingLive.textContent = "Live Mode";
      } else if (isPaused) {
        landingLiveText.textContent = "Live paused";
        btnLandingLive.textContent = "Manage";
      } else {
        landingLiveText.textContent = "Auto-update maps live from EE.log";
        btnLandingLive.textContent = "Live Mode";
      }
    }

    const active = status === "connecting" || status === "connected" || status === "reconnecting";
    liveIdleView?.classList.toggle("hidden", active);
    liveActiveView?.classList.toggle("hidden", !active);

    if (active) {
      if (liveStatusHeadline) {
        if (status === "connected") {
          liveStatusHeadline.textContent = `Live · ${state.detail || "Watching EE.log"}`;
        } else if (status === "reconnecting") {
          liveStatusHeadline.textContent = "Live · Reconnecting…";
        } else {
          liveStatusHeadline.textContent = "Live · Connecting…";
        }
      }
      if (liveStatusSub) {
        const verStr = state.watcherVersion ? ` · watcher v${state.watcherVersion}` : "";
        liveStatusSub.textContent = state.port ? `127.0.0.1:${state.port}${verStr}` : "127.0.0.1";
      }
      if (liveUpdateBanner && liveUpdateText) {
        liveUpdateBanner.classList.toggle("hidden", !state.updateAvailable);
        if (state.updateAvailable) {
          liveUpdateText.textContent = `Update available (watcher v${state.latestVersion})`;
        }
      }
    } else {
      if (liveErrorBanner && liveErrorText && btnLiveRetry) {
        const hasErr = status === "error" && Boolean(state.detail);
        liveErrorBanner.classList.toggle("hidden", !hasErr);
        liveErrorText.textContent = hasErr ? state.detail : "";
        btnLiveRetry.classList.toggle("hidden", !(hasErr && state.port));
      }
      if (liveReconnectBar && liveReconnectSub) {
        liveReconnectBar.classList.toggle("hidden", !state.canReconnect);
        if (state.canReconnect && state.lastPort) {
          liveReconnectSub.textContent = `127.0.0.1:${state.lastPort}`;
        }
      }
    }
  }

  async function deliverLiveMission({ lp, node }) {
    const cleanNode = node || "";
    const key = `${lp}|${cleanNode}`;
    if (pendingRunKey === key) {
      // Already loading this exact live mission; keep uncommittedLiveMission tracked until commit
      return;
    }
    if (activeRun && activeRun.fullPath === lp && activeRun.nodeId === cleanNode) {
      if (pendingRunKey) {
        resolveSeq++;
        clearPendingRun();
        activeRunPillSeq = 0;
        if (activeCapPillSeq === 0) loadingPill.classList.add("hidden");
      }
      session.onLiveMissionSettled();
      return;
    }
    if (activeRun && activeRun.fullPath === lp && activeSpatial) {
      if (pendingRunKey) {
        resolveSeq++;
        clearPendingRun();
        activeRunPillSeq = 0;
        if (activeCapPillSeq === 0) loadingPill.classList.add("hidden");
      }
      activeRun = { ...activeRun, nodeId: cleanNode };
      refreshPanels(true, true);
      saveTabRun(activeRun.fullPath, cleanNode);
      session.onLiveMissionSettled();
      return;
    }
    const parsed = extractLayoutEntry(lp);
    if (!parsed) {
      session.onLiveMissionSettled();
      return;
    }
    const wasInWorkspace = landingView.classList.contains("hidden");
    await loadRun(
      { id: 1, nodeId: cleanNode, ...parsed, logTimeSec: null },
      { source: "live", successToast: wasInWorkspace ? "Live layout updated" : "" }
    );
  }

  const liveBridge = new LiveBridge({
    onStatus(state) {
      renderLiveUi(state);
    },
    onMission(mission) {
      const decision = session.onLiveMission(mission);
      if (decision.action === "deliver") {
        return deliverLiveMission(decision.mission);
      }
    },
  });
  const getLiveSnapshot = () => ({
    status: liveBridge.status,
    isActive: liveBridge.isActive,
    isProbing: liveBridge.isProbing,
    canReconnect: liveBridge.canReconnect,
  });
  function requestLiveTakeover(action) {
    if (session.hasPendingManual || activeScanAbort) {
      cancelActiveScan();
      resolveSeq++;
      clearPendingRun();
      activeRunPillSeq = 0;
      if (activeCapPillSeq === 0) loadingPill.classList.add("hidden");
      if (!landingView.classList.contains("hidden")) {
        landingProgress.classList.add("hidden");
        landingProgressFill.style.width = "0%";
        landingStatus.textContent = "";
        landingStatus.className = "landing-status";
      }
    }
    session.onLiveRequested();
    action();
  }
  renderLiveUi(liveBridge.getState());

  const loadManualDirectLp = () => {
    loadDirectLp(pasteLpInput.value, "", { source: "manual" });
  };
  btnLoadLp.addEventListener("click", loadManualDirectLp);
  pasteLpInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") loadManualDirectLp();
  });

  if (btnCopyLogPath && copyLogPathLabel) {
    let copyResetTimer = null;
    const LOG_PATH_TEXT = "%LOCALAPPDATA%\\Warframe";
    btnCopyLogPath.addEventListener("click", async () => {
      const copied = await copyTextToClipboard(LOG_PATH_TEXT);
      if (copied) {
        copyLogPathLabel.textContent = "copied";
        btnCopyLogPath.classList.add("copied");
        clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(() => {
          copyLogPathLabel.textContent = "copy";
          btnCopyLogPath.classList.remove("copied");
        }, 1800);
      } else {
        showToast("Clipboard blocked — copy %LOCALAPPDATA%\\Warframe manually");
      }
    });
  }

  // Global drag-and-drop (works on both Landing AND active Map workspace)
  let dragDepth = 0;
  const resetDragUi = () => {
    dragDepth = 0;
    dropOverlay.classList.add("hidden");
    landingDrop.classList.remove("dragover");
  };
  const isTextDropTarget = (el) => {
    if (!el) return false;
    const tag = el.tagName;
    if (tag === "TEXTAREA") return true;
    return tag === "INPUT" && el.type !== "checkbox" && el.type !== "range" && el.type !== "file";
  };
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepth++;
    if (landingView.classList.contains("hidden")) {
      dropOverlay.classList.remove("hidden");
    } else {
      landingDrop.classList.add("dragover");
    }
  });
  window.addEventListener("dragover", (e) => {
    const hasFiles = Boolean(e.dataTransfer?.types?.includes("Files"));
    if (!hasFiles && isTextDropTarget(e.target)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = hasFiles ? "copy" : "none";
    }
  });
  window.addEventListener("dragleave", (e) => {
    if (e.relatedTarget === null) {
      resetDragUi();
      return;
    }
    if (!e.dataTransfer?.types?.includes("Files")) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) resetDragUi();
  });
  window.addEventListener("dragend", resetDragUi);
  window.addEventListener("drop", (e) => {
    const hasFiles = Boolean(e.dataTransfer?.files?.length);
    if (!hasFiles && isTextDropTarget(e.target)) {
      resetDragUi();
      return;
    }
    e.preventDefault();
    resetDragUi();
    if (!hasFiles) return;
    handleLogFile(e.dataTransfer.files[0]);
  });

  // Toolbar controls
  btnTopView.addEventListener("click", () => {
    const isTop = renderer.toggleTopView();
    btnTopView.classList.toggle("active", isTop);
  });
  btnFit.addEventListener("click", () => renderer.fitView());
  btnRotate.addEventListener("click", (e) => renderer.rotateQuarter(e.shiftKey ? -1 : 1));

  let shareCopyTimer = null;
  btnShareLink.addEventListener("click", async () => {
    if (!activeRun) return;
    const shareHash = encodeShareHash(activeRun.fullPath, activeRun.nodeId);
    if (!shareHash) return;
    const url = new URL(window.location.pathname + window.location.search, window.location.origin);
    url.hash = shareHash;
    const shareText = url.toString();

    const copied = await copyTextToClipboard(shareText);
    if (copied) {
      btnShareLink.classList.remove("copied");
      void btnShareLink.offsetWidth; // restart pop animation cleanly on rapid re-clicks
      shareLinkLabel.textContent = "Copied";
      btnShareLink.classList.add("copied");
      clearTimeout(shareCopyTimer);
      shareCopyTimer = setTimeout(() => {
        shareLinkLabel.textContent = "Share";
        btnShareLink.classList.remove("copied");
      }, 1500);
    } else {
      showToast("Clipboard blocked — unable to copy share link");
    }
  });

  const bindToggle = (el, key) => {
    el.addEventListener("change", () => {
      renderer.setOptions({ [key]: el.checked });
      savePrefs({ [key]: el.checked });
    });
  };
  const cycleLabelMode = () => {
    labelMode = LABEL_MODES[(LABEL_MODES.indexOf(labelMode) + 1) % LABEL_MODES.length];
    syncLabelBtn();
    renderer.setOptions({ labelMode });
    savePrefs({ labelMode });
  };
  btnLabels.addEventListener("click", cycleLabelMode);

  bindToggle(chkClean, "clean");
  bindToggle(chkDoors, "doors");
  chkCaps.addEventListener("change", async () => {
    const enabled = chkCaps.checked;
    savePrefs({ caps: enabled });
    renderer.setOptions({ caps: enabled });
    if (!enabled || !activeSpatial) return;
    await ensureCapsLoadedForSpatial(activeSpatial);
  });
  bindToggle(chkExos, "exos");

  // Mobile Controls Drawer & Collapsible Breakdown HUD
  const closeMobileMenu = ({ restoreFocus = false } = {}) => {
    if (topbarDrawer && topbarDrawer.classList.contains("open")) {
      topbarDrawer.classList.remove("open");
      btnMobileMenu?.classList.remove("active");
      btnMobileMenu?.setAttribute("aria-expanded", "false");
      if (restoreFocus) btnMobileMenu?.focus({ preventScroll: true });
    }
  };

  const openMobileMenu = () => {
    closeLpPop();
    closeLivePop();
    closeSettingsPop();
    closeHelpPop();
    closeRoomNamesModal();
    if (!topbarDrawer) return;
    topbarDrawer.classList.add("open");
    btnMobileMenu?.classList.add("active");
    btnMobileMenu?.setAttribute("aria-expanded", "true");
  };

  btnMobileMenu?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (topbarDrawer?.classList.contains("open")) {
      closeMobileMenu();
    } else {
      openMobileMenu();
    }
  });
  btnCloseMobileMenu?.addEventListener("click", () => closeMobileMenu({ restoreFocus: true }));

  if (mobileMedia) {
    const onMobileMediaChange = (e) => {
      if (!e.matches) closeMobileMenu();
    };
    if (typeof mobileMedia.addEventListener === "function") {
      mobileMedia.addEventListener("change", onMobileMediaChange);
    }
  }

  hudEl?.addEventListener("click", (e) => {
    if (!isMobileViewport()) return;
    if (!e.target?.closest?.(".tm-header")) return;
    hudMobileExpanded = !hudMobileExpanded;
    hudEl.classList.toggle("is-expanded", hudMobileExpanded);
    const btn = hudEl.querySelector(".tm-toggle-btn");
    if (btn) {
      btn.setAttribute("aria-expanded", hudMobileExpanded ? "true" : "false");
      btn.setAttribute("aria-label", hudMobileExpanded ? "Collapse mission details" : "Expand mission details");
    }
  });

  // Floating Load .lp, Settings, Help & Live popovers
  const DEFAULT_LP_HINT_HTML = 'Tip: press <kbd class="kbd">Ctrl+V</kbd> anywhere to load a .lp string';

  const resetLpPopError = () => {
    workspaceLpInput?.classList.remove("invalid");
    if (lpPopHint) {
      lpPopHint.classList.remove("error");
      lpPopHint.innerHTML = DEFAULT_LP_HINT_HTML;
    }
  };

  const closeLpPop = ({ restoreFocus = false } = {}) => {
    if (lpPop && !lpPop.classList.contains("hidden")) {
      lpPop.classList.add("hidden");
      btnOpenLp?.classList.remove("active");
      btnOpenLp?.setAttribute("aria-expanded", "false");
      resetLpPopError();
      if (restoreFocus) btnOpenLp?.focus({ preventScroll: true });
    }
  };

  const openLpPop = () => {
    closeMobileMenu();
    closeLivePop();
    closeSettingsPop();
    closeHelpPop();
    closeRoomNamesModal();
    if (!lpPop) return;
    resetLpPopError();
    lpPop.classList.remove("hidden");
    btnOpenLp?.classList.add("active");
    btnOpenLp?.setAttribute("aria-expanded", "true");
    if (workspaceLpInput) {
      workspaceLpInput.focus({ preventScroll: true });
      workspaceLpInput.select();
    }
  };

  const submitWorkspaceLp = () => {
    const raw = workspaceLpInput?.value || "";
    const parsedInput = parseDirectLpInput(raw);
    if (!parsedInput) {
      workspaceLpInput?.classList.add("invalid");
      if (lpPopHint) {
        lpPopHint.textContent = "Paste a valid /Lotus/Levels/Proc/.../*.lp path or share link.";
        lpPopHint.classList.add("error");
      }
      workspaceLpInput?.focus({ preventScroll: true });
      return;
    }
    if (workspaceLpInput) workspaceLpInput.value = "";
    closeLpPop();
    loadDirectLp(parsedInput.entry.fullPath, parsedInput.nodeId, {
      source: "manual",
      successToast: "Loaded .lp layout",
    });
  };

  btnOpenLp?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (lpPop?.classList.contains("hidden")) {
      openLpPop();
    } else {
      closeLpPop();
    }
  });
  btnCloseLpPop?.addEventListener("click", () => closeLpPop({ restoreFocus: true }));
  btnWorkspaceLoadLp?.addEventListener("click", submitWorkspaceLp);
  workspaceLpInput?.addEventListener("input", resetLpPopError);
  workspaceLpInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitWorkspaceLp();
    }
  });

  const closeLivePop = () => {
    if (livePop && !livePop.classList.contains("hidden")) {
      livePop.classList.add("hidden");
      livePop.classList.remove("live-pop-centered");
      btnLive?.classList.remove("active");
    }
  };

  const openLivePop = (centered = false) => {
    closeMobileMenu();
    closeLpPop();
    closeSettingsPop();
    closeHelpPop();
    closeRoomNamesModal();
    if (!livePop) return;
    livePop.classList.toggle("live-pop-centered", centered);
    livePop.classList.remove("hidden");
    if (!centered) btnLive?.classList.add("active");
  };

  const closeSettingsPop = () => {
    if (!settingsPop.classList.contains("hidden")) {
      settingsPop.classList.add("hidden");
      btnSettings.classList.remove("active");
      closeColorPicker(settingsPop);
    }
  };

  const closeHelpPop = () => {
    if (!helpPop.classList.contains("hidden")) {
      helpPop.classList.add("hidden");
      btnHelp.classList.remove("active");
    }
  };

  btnLive?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (livePop.classList.contains("hidden")) {
      openLivePop(false);
    } else {
      closeLivePop();
    }
  });
  btnLandingLive?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (livePop.classList.contains("hidden")) {
      openLivePop(true);
    } else {
      closeLivePop();
    }
  });
  btnCloseLive?.addEventListener("click", () => closeLivePop());

  btnLandingLiveRetry?.addEventListener("click", () => requestLiveTakeover(() => liveBridge.retry()));
  btnLandingLiveReconnect?.addEventListener("click", () => requestLiveTakeover(() => liveBridge.reconnect()));
  btnLiveRetry?.addEventListener("click", () => requestLiveTakeover(() => liveBridge.retry()));
  btnLiveDismiss?.addEventListener("click", () => liveBridge.disconnect({ forget: true }));
  btnLiveReconnect?.addEventListener("click", () => requestLiveTakeover(() => liveBridge.reconnect()));
  btnLiveDisconnect?.addEventListener("click", () => {
    liveBridge.disconnect();
    showToast("Disconnected from Live Mode");
  });

  btnSettings.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = settingsPop.classList.contains("hidden");
    closeMobileMenu();
    closeLpPop();
    closeHelpPop();
    closeLivePop();
    closeRoomNamesModal();
    if (willOpen) {
      settingsPop.classList.remove("hidden");
      btnSettings.classList.add("active");
    } else {
      closeSettingsPop();
    }
  });
  btnCloseSettings.addEventListener("click", () => closeSettingsPop());

  btnHelp.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = helpPop.classList.contains("hidden");
    closeMobileMenu();
    closeLpPop();
    closeSettingsPop();
    closeLivePop();
    closeRoomNamesModal();
    if (willOpen) {
      helpPop.classList.remove("hidden");
      btnHelp.classList.add("active");
    } else {
      closeHelpPop();
    }
  });
  btnCloseHelp?.addEventListener("click", () => closeHelpPop());

  document.addEventListener("click", (e) => {
    const path = typeof e.composedPath === "function" ? e.composedPath() : [];
    if (topbarDrawer && topbarDrawer.classList.contains("open")
        && !topbarDrawer.contains(e.target)
        && !path.includes(topbarDrawer)
        && !btnMobileMenu?.contains(e.target)) {
      closeMobileMenu();
    }
    if (lpPop && !lpPop.classList.contains("hidden")
        && !lpPop.contains(e.target)
        && !path.includes(lpPop)
        && !btnOpenLp?.contains(e.target)) {
      closeLpPop();
    }
    if (livePop && !livePop.classList.contains("hidden")
        && !livePop.contains(e.target)
        && !path.includes(livePop)
        && !btnLive?.contains(e.target)
        && !btnLandingLive?.contains(e.target)) {
      closeLivePop();
    }
    if (!helpPop.classList.contains("hidden")
        && !helpPop.contains(e.target)
        && !path.includes(helpPop)
        && !btnHelp.contains(e.target)) {
      closeHelpPop();
    }
    if (!settingsPop.classList.contains("hidden")
        && !settingsPop.contains(e.target)
        && !path.includes(settingsPop)
        && !btnSettings.contains(e.target)
        && !e.target.closest?.(".color-picker-pop")) {
      closeSettingsPop();
    }
    if (!roomNamesModal.classList.contains("hidden")
        && !roomNamesModal.contains(e.target)
        && !path.includes(roomNamesModal)
        && !btnRoomNames.contains(e.target)) {
      closeRoomNamesModal();
    }
  });

  function returnToLanding() {
    cancelActiveScan();
    resolveSeq++;
    clearPendingRun();
    activeRunPillSeq = 0;
    activeCapPillSeq = 0;
    loadingPill.classList.add("hidden");

    const homeEffect = session.onReturnHome({
      liveState: getLiveSnapshot(),
      tabMode: getLiveTabMode(),
    });
    if (homeEffect.disconnectLive) {
      liveBridge.disconnect(homeEffect.disconnectLive);
    } else if (homeEffect.pauseTabMode) {
      setLiveTabMode("paused");
    }

    clearTimeout(toastTimer);
    toastEl.classList.remove("show");
    clearTimeout(shareCopyTimer);
    if (btnShareLink && shareLinkLabel) {
      btnShareLink.classList.remove("copied");
      shareLinkLabel.textContent = "Share";
    }
    resetDragUi();

    closeColorPicker();
    closeMobileMenu();
    closeLpPop();
    closeLivePop();
    closeSettingsPop();
    closeHelpPop();
    closeRoomNamesModal();

    selection = null;
    hudMobileExpanded = false;
    activeRun = null;
    activeSpatial = null;
    activeSummary = null;
    lastTooltipKey = null;
    tooltipEl.classList.add("hidden");
    renderer.clearLayout();
    refreshPanels();

    clearTabRun();
    cleanAddressBar();

    if (pasteLpInput) pasteLpInput.value = "";
    if (workspaceLpInput) workspaceLpInput.value = "";
    landingProgress.classList.add("hidden");
    landingProgressFill.style.width = "0%";
    landingStatus.textContent = "";
    landingStatus.className = "landing-status";
    appShell.classList.add("hidden");
    landingView.classList.remove("hidden");
  }
  btnHome?.addEventListener("click", returnToLanding);

  // Import / Export JSON modal
  let resetConfirmArmed = false;
  let resetConfirmTimer = 0;

  function setRoomNamesError(msg) {
    if (!roomNamesErrorEl) return;
    roomNamesErrorEl.textContent = msg || "";
    roomNamesErrorEl.classList.toggle("hidden", !msg);
  }
  function disarmResetConfirm() {
    resetConfirmArmed = false;
    if (resetConfirmTimer) {
      clearTimeout(resetConfirmTimer);
      resetConfirmTimer = 0;
    }
    if (btnResetAllRoomNames) {
      btnResetAllRoomNames.textContent = "Reset";
      btnResetAllRoomNames.classList.remove("confirming");
    }
  }
  function updateRoomNamesModalSummary() {
    const cnt = roomLabels.overrideCount();
    roomNamesSummaryEl.textContent = String(cnt);
    btnExportRoomNames.disabled = cnt === 0;
    roomNamesFooterEl?.classList.toggle("hidden", cnt === 0);
    if (cnt === 0) disarmResetConfirm();
  }
  function openRoomNamesModal() {
    closeMobileMenu();
    closeLpPop();
    closeSettingsPop();
    closeHelpPop();
    closeLivePop();
    setRoomNamesError("");
    disarmResetConfirm();
    updateRoomNamesModalSummary();
    roomNamesModal.classList.remove("hidden");
    btnRoomNames.classList.add("active");
  }
  function closeRoomNamesModal() {
    if (roomNamesModal.classList.contains("hidden")) return;
    setRoomNamesError("");
    disarmResetConfirm();
    roomNamesModal.classList.add("hidden");
    btnRoomNames.classList.remove("active");
  }
  btnRoomNames.addEventListener("click", (e) => {
    e.stopPropagation();
    if (roomNamesModal.classList.contains("hidden")) {
      openRoomNamesModal();
    } else {
      closeRoomNamesModal();
    }
  });
  btnCloseRoomNames.addEventListener("click", () => closeRoomNamesModal());
  btnExportRoomNames.addEventListener("click", () => {
    if (roomLabels.overrideCount() === 0) return;
    setRoomNamesError("");
    disarmResetConfirm();
    const blob = new Blob([roomLabels.exportJson()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "room-names.json";
    a.addEventListener("click", (ev) => ev.stopPropagation());
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 1000);
    showToast("Exported room-names.json");
  });
  importRoomNamesInput.addEventListener("click", (ev) => ev.stopPropagation());
  btnImportRoomNames.addEventListener("click", () => {
    setRoomNamesError("");
    disarmResetConfirm();
    importRoomNamesInput.click();
  });
  importRoomNamesInput.addEventListener("change", async () => {
    const f = importRoomNamesInput.files?.[0];
    importRoomNamesInput.value = "";
    if (!f) return;
    try {
      const text = await f.text();
      const count = roomLabels.importJson(text, false, { rejectEmpty: true });
      setRoomNamesError("");
      showToast(`Imported ${count} custom room${count === 1 ? "" : "s"}`);
    } catch (err) {
      setRoomNamesError(err.message || "Invalid JSON file");
    }
  });
  btnResetAllRoomNames.addEventListener("click", () => {
    if (!resetConfirmArmed) {
      resetConfirmArmed = true;
      btnResetAllRoomNames.textContent = "Confirm?";
      btnResetAllRoomNames.classList.add("confirming");
      resetConfirmTimer = setTimeout(disarmResetConfirm, 4000);
      return;
    }
    disarmResetConfirm();
    setRoomNamesError("");
    roomLabels.resetAll();
    showToast("Reset custom rooms to defaults");
  });

  // Continuous CAD keyboard navigation & crisp one-shot shortcuts
  const CONTINUOUS_KEYS = new Set([
    "w", "a", "s", "d",
    "arrowup", "arrowdown", "arrowleft", "arrowright",
    "+", "=", "-", "_",
  ]);

  const isTypingTarget = (el) => {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT" && el.type !== "checkbox" && el.type !== "range") return true;
    return false;
  };

  // Global Ctrl+V paste to load a .lp string or share URL directly from clipboard
  window.addEventListener("paste", (e) => {
    if (isTypingTarget(e.target) || isTypingTarget(document.activeElement)) return;
    const text = e.clipboardData?.getData("text/plain") || "";
    const parsedInput = parseDirectLpInput(text);
    if (!parsedInput) return;
    e.preventDefault();
    closeColorPicker();
    closeMobileMenu();
    closeLpPop();
    closeLivePop();
    closeSettingsPop();
    closeHelpPop();
    closeRoomNamesModal();
    const wasInWorkspace = landingView.classList.contains("hidden");
    loadDirectLp(parsedInput.entry.fullPath, parsedInput.nodeId, {
      source: "manual",
      successToast: wasInWorkspace ? "Loaded .lp from clipboard" : "",
    });
  });

  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey) return;

    const k = e.key.toLowerCase();

    if (landingView && !landingView.classList.contains("hidden")) {
      if (k === "escape") closeLivePop();
      return;
    }

    // Always let Escape close open modal/popovers even when focus is inside a settings input
    if (k === "escape") {
      if (topbarDrawer && topbarDrawer.classList.contains("open")) {
        closeMobileMenu({ restoreFocus: true });
        return;
      }
      if (!roomNamesModal.classList.contains("hidden")) {
        closeRoomNamesModal();
        return;
      }
      if (lpPop && !lpPop.classList.contains("hidden")) {
        closeLpPop({ restoreFocus: true });
        return;
      }
      closeColorPicker();
      closeLivePop();
      closeSettingsPop();
      closeHelpPop();
      selection = null;
      renderer.selectRoom(null);
      refreshPanels();
      return;
    }

    if (isTypingTarget(e.target)) return;

    renderer.setModifiers(e.shiftKey, e.altKey);

    // Let range sliders keep native Arrow/Home behavior
    if (CONTINUOUS_KEYS.has(k)) {
      if (e.target?.tagName === "INPUT" && e.target.type === "range" && k.startsWith("arrow")) {
        return;
      }
      e.preventDefault();
      renderer.setHeldKey(k, true, e);
      return;
    }

    if (e.repeat) return;

    if (k === "t" || k === "7" || e.code === "Digit7" || e.code === "Numpad7") {
      const isTop = renderer.toggleTopView();
      btnTopView.classList.toggle("active", isTop);
    } else if (k === "1" || e.code === "Digit1" || e.code === "Numpad1") {
      renderer.setViewPreset("iso");
    } else if (k === "f") {
      if (e.shiftKey && selection) {
        if (selection.kind === "room") renderer.focusRoom(selection.idx);
        else if (selection.kind === "cap") renderer.focusCap(selection.idx);
      } else {
        renderer.fitView();
      }
    } else if (k === "home") {
      if (e.target?.tagName === "INPUT" && e.target.type === "range") return;
      e.preventDefault();
      renderer.fitView();
    } else if (k === "r") {
      renderer.rotateQuarter(e.shiftKey ? -1 : 1);
    } else if (k === "c") {
      chkClean.checked = !chkClean.checked;
      chkClean.dispatchEvent(new Event("change"));
    } else if (k === "e") {
      chkExos.checked = !chkExos.checked;
      chkExos.dispatchEvent(new Event("change"));
    } else if (k === "l") {
      cycleLabelMode();
    }
  });

  window.addEventListener("keyup", (e) => {
    renderer.setModifiers(e.shiftKey, e.altKey);
    const k = e.key.toLowerCase();
    // Release shifted/unshifted zoom aliases together across US and non-US keyboard layouts
    if (k === "+" || k === "=" || k === "*" || e.code === "Equal" || e.code === "NumpadAdd" || e.code === "BracketRight") {
      renderer.setHeldKey("+", false, e);
      renderer.setHeldKey("=", false, e);
      if (k !== "+" && k !== "=") renderer.setHeldKey(k, false, e);
      return;
    }
    if (k === "-" || k === "_" || e.code === "Minus" || e.code === "NumpadSubtract" || e.code === "Slash") {
      renderer.setHeldKey("-", false, e);
      renderer.setHeldKey("_", false, e);
      if (k !== "-" && k !== "_") renderer.setHeldKey(k, false, e);
      return;
    }
    if (CONTINUOUS_KEYS.has(k)) {
      renderer.setHeldKey(k, false, e);
    }
  });

  window.addEventListener("blur", () => {
    resetDragUi();
    renderer.clearHeldKeys();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      resetDragUi();
      renderer.clearHeldKeys();
    }
  });

  // Load shared layouts / #live handoffs on same-tab hash changes (#Region/Mission/<code>[.s232])
  async function loadFromHash() {
    if (window.location.hash.length <= 1) return;
    const liveFromHash = parseLiveFragment(window.location.hash);
    if (liveFromHash) {
      saveLiveSession({ port: liveFromHash.port, token: liveFromHash.token });
      const cleanUrl = liveFromHash.cleanedHash || (window.location.pathname + window.location.search);
      history.replaceState(null, "", cleanUrl);
      requestLiveTakeover(() => {
        liveBridge.connect({ port: liveFromHash.port, token: liveFromHash.token }, { persist: false });
      });
    }
    if (window.location.hash.length <= 1) return;
    const shared = parseShareHash(window.location.hash);
    cleanAddressBar();
    if (!shared) return;
    const lp = shared.entry.fullPath;
    const node = shared.nodeId;
    const targetKey = `${lp}|${node}`;
    const matchesActiveRun = Boolean(activeRun && activeRun.fullPath === lp && activeRun.nodeId === node);
    const hasDifferentPendingRun = Boolean(pendingRunKey && pendingRunKey !== targetKey);
    if (liveFromHash) {
      if (!matchesActiveRun || hasDifferentPendingRun) {
        await loadDirectLp(lp, node, { source: "live" });
      }
      return;
    }
    const shareEffect = session.onHashShare({
      matchesActiveRun,
      hasDifferentPendingRun,
      liveState: getLiveSnapshot(),
      tabMode: getLiveTabMode(),
    });
    if (shareEffect.shouldLoad) {
      await loadDirectLp(lp, node, { source: "manual" });
    } else if (shareEffect.disconnectLive) {
      liveBridge.disconnect(shareEffect.disconnectLive);
      if (shareEffect.livePaused) showToast("Live paused");
    } else if (shareEffect.pauseTabMode) {
      setLiveTabMode("paused");
    }
  }
  window.addEventListener("hashchange", () => {
    loadFromHash();
  });

  // Single unified boot router
  const initialShare = parseShareHash(window.location.hash);
  const savedTabRun = loadTabRun();
  const bootPlan = resolveBootPlan({
    bootLive,
    initialShare,
    savedTabRun,
    savedLive: loadLiveSession(),
    tabMode: getLiveTabMode(),
  });
  cleanAddressBar();

  if (bootPlan.pauseTabMode) {
    setLiveTabMode("paused");
  }
  if (bootPlan.initialLayout) {
    loadDirectLp(bootPlan.initialLayout.lp, bootPlan.initialLayout.node, {
      source: bootPlan.initialLayout.source,
    });
  }
  if (bootPlan.liveAction.type === "connect") {
    liveBridge.connect(bootPlan.liveAction.creds, {
      persist: false,
      silentOnFail: bootPlan.liveAction.silentOnFail,
    });
  } else if (bootPlan.liveAction.type === "available") {
    liveBridge.setAvailableCreds(bootPlan.liveAction.creds);
  }
}

bootstrap().catch((err) => {
  const el = document.getElementById("landingStatus");
  if (el) {
    el.textContent = `Initialization error: ${err.message || err}`;
    el.className = "landing-status error";
  }
});
