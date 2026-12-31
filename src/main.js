/**
 * Main application coordinator: handles landing dropzone, global EE.log drag-and-drop,
 * URL hash layout sharing, view controls, keyboard shortcuts, and Room Names JSON modal.
 */

import { StaticMapStore } from "./data-store.js";
import { RoomLabelStore, normalizeHexColor } from "./room-labels.js";
import { extractLayoutEntry, parseLogFile } from "./log-parser.js";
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
  // Prevent accidental browser file-open navigation if a user drops an EE.log while data initializes
  let pendingDropFile = null;
  const earlyDragOver = (e) => {
    if (e.dataTransfer?.types?.includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  };
  const earlyDrop = (e) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      pendingDropFile = e.dataTransfer.files[0];
    }
  };
  window.addEventListener("dragover", earlyDragOver);
  window.addEventListener("drop", earlyDrop);

  const store = new StaticMapStore("./data");
  await store.init();

  const roomLabels = new RoomLabelStore(
    store.roomDefaults,
    undefined,
    store.cascadeSpawns
  );

  // Elements
  const landingView = document.getElementById("landingView");
  const appShell = document.getElementById("appShell");
  const landingDrop = document.getElementById("landingDrop");
  const fileInput = document.getElementById("fileInput");
  const landingStatus = document.getElementById("landingStatus");
  const landingProgress = document.getElementById("landingProgress");
  const landingProgressFill = document.getElementById("landingProgressFill");
  const pasteLpInput = document.getElementById("pasteLpInput");
  const btnLoadLp = document.getElementById("btnLoadLp");
  const btnCopyLogPath = document.getElementById("btnCopyLogPath");
  const copyLogPathLabel = document.getElementById("copyLogPathLabel");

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

  const btnOpenLog = document.getElementById("btnOpenLog");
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

  // Room Names modal elements
  const roomNamesModal = document.getElementById("roomNamesModal");
  const roomNamesSummaryEl = document.getElementById("roomNamesSummary");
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

  function syncTopbarHeight() {
    if (!topbarEl) return;
    const h = Math.ceil(topbarEl.getBoundingClientRect().height);
    if (h > 0) {
      document.documentElement.style.setProperty("--topbar-h", `${h}px`);
    }
  }

  function showWorkspace() {
    landingView.classList.add("hidden");
    appShell.classList.remove("hidden");
    syncTopbarHeight();
    renderer.resize();
  }

  if (topbarEl && typeof ResizeObserver !== "undefined") {
    new ResizeObserver(syncTopbarHeight).observe(topbarEl);
  }

  let lastTooltipKey = null;
  let tooltipW = 0;
  let tooltipH = 0;

  const renderer = new MapCanvasRenderer(canvas, {
    onViewChange({ isTopView }) {
      btnTopView.classList.toggle("active", isTopView);
    },
    onSelectRoom(idx) {
      selection = idx !== null ? { kind: "room", idx } : null;
      refreshPanels();
    },
    onSelectCap(capIdx) {
      selection = capIdx !== null ? { kind: "cap", idx: capIdx } : null;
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
      tooltipEl.style.left = `${Math.max(8, left)}px`;
      tooltipEl.style.top = `${Math.max(8, top)}px`;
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

  function refreshPanels(skipEditorRebuild = false) {
    if (activeSpatial) {
      activeSummary = roomLabels.summarizeLayout(activeSpatial);
      renderer.updateSummary(activeSummary);

      const nodeInfo = store.getNodeInfo(activeRun?.nodeId);
      renderBreakdownHud(hudEl, activeRun, activeSpatial, activeSummary, nodeInfo, {
        selectedRoomIdx: selection?.kind === "room" ? selection.idx : null,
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

  async function loadRun(run, { updateHash = true, successToast = "", mySeq = ++resolveSeq } = {}) {
    if (!run) return false;
    cancelActiveScan();
    const isOnLanding = () => !landingView.classList.contains("hidden");
    let targetSpatial = null;

    if (isOnLanding()) {
      landingStatus.textContent = "Decoding layout…";
      landingStatus.className = "landing-status";
    } else {
      loadingPill.textContent = "Decoding layout…";
      loadingPill.classList.remove("hidden");
    }

    try {
      const res = await store.resolveRun(run);
      if (mySeq !== resolveSeq) return false;

      if (res.error) {
        if (isOnLanding()) {
          landingStatus.textContent = res.error;
          landingStatus.className = "landing-status error";
          landingProgress.classList.add("hidden");
        } else {
          loadingPill.classList.add("hidden");
          showToast(res.error);
        }
        return false;
      }

      activeRun = run;
      selection = null;
      activeSpatial = res.spatial;
      targetSpatial = activeSpatial;
      activeSummary = roomLabels.summarizeLayout(activeSpatial);

      showWorkspace();
      canvas.focus({ preventScroll: true });
      renderer.setLayout(activeSpatial, activeSummary, new Map());
      renderer.fitView(true);
      refreshPanels();
      if (!renderer.gl) {
        showToast("WebGL2 is unavailable — 3D geometry cannot render.");
      } else if (successToast) {
        showToast(successToast);
      }

      if (updateHash) {
        const params = new URLSearchParams();
        params.set("lp", run.fullPath);
        if (run.nodeId) params.set("node", run.nodeId);
        history.replaceState(null, "", `#${params.toString()}`);
      }

      loadingPill.textContent = "Loading 3D geometry…";
      loadingPill.classList.remove("hidden");
      const navMap = await store.loadNavmeshesForSpatial(targetSpatial);
      // Apply navmeshes as long as this layout is still the active displayed layout,
      // even if a subsequent empty/failed file drop bumped resolveSeq in the meantime.
      if (activeSpatial !== targetSpatial) return true;
      renderer.setNavmeshes(navMap);
      return true;
    } catch (err) {
      if (mySeq !== resolveSeq && activeSpatial !== targetSpatial) return false;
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
      if (mySeq === resolveSeq || (!activeScanAbort && targetSpatial && activeSpatial === targetSpatial)) {
        loadingPill.classList.add("hidden");
      }
    }
  }

  async function handleLogFile(file) {
    if (!file) return;
    cancelActiveScan();
    const mySeq = ++resolveSeq;
    const scanAbort = new AbortController();
    activeScanAbort = scanAbort;
    const isOnLanding = () => !landingView.classList.contains("hidden");

    if (isOnLanding()) {
      landingStatus.textContent = `Scanning ${file.name} (${formatFileSize(file.size)})…`;
      landingStatus.className = "landing-status";
      landingProgress.classList.remove("hidden");
      landingProgressFill.style.width = "0%";
    } else {
      loadingPill.textContent = `Scanning ${file.name}…`;
      loadingPill.classList.remove("hidden");
    }

    try {
      const { runs: parsedRuns, lineCount } = await parseLogFile(file, (pct) => {
        if (mySeq !== resolveSeq) return;
        if (isOnLanding()) {
          landingProgressFill.style.width = `${pct}%`;
        } else {
          loadingPill.textContent = `Scanning ${file.name} (${pct}%)…`;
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
          loadingPill.classList.add("hidden");
          showToast("No mission layouts found in that file.");
        }
        return;
      }

      const latestRun = parsedRuns[parsedRuns.length - 1];
      await loadRun(latestRun, {
        updateHash: true,
        successToast: `Loaded layout from ${file.name}`,
        mySeq,
      });
    } catch (err) {
      if (activeScanAbort === scanAbort) activeScanAbort = null;
      if (err?.name === "AbortError" || mySeq !== resolveSeq) return;
      const msg = `Could not read ${file.name}: ${err.message || err}`;
      if (isOnLanding()) {
        landingStatus.textContent = msg;
        landingStatus.className = "landing-status error";
        landingProgress.classList.add("hidden");
      } else {
        loadingPill.classList.add("hidden");
        showToast(msg);
      }
    }
  }

  async function loadDirectLp(rawInput, nodeId = "", updateHash = true) {
    const parsed = extractLayoutEntry(rawInput);
    if (!parsed) {
      const onLanding = !landingView.classList.contains("hidden");
      if (onLanding) {
        cancelActiveScan();
        resolveSeq++;
        landingProgress.classList.add("hidden");
        landingStatus.textContent = "Paste a valid /Lotus/Levels/Proc/<Region>/<Mission>/<code>.lp line.";
        landingStatus.className = "landing-status error";
      } else {
        showToast("Invalid .lp path");
      }
      return;
    }
    const nextRun = {
      id: 1,
      nodeId: nodeId || "",
      ...parsed,
      logTimeSec: null,
    };
    await loadRun(nextRun, { updateHash });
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
  btnOpenLog.addEventListener("click", () => openLogFilePicker());

  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (file) handleLogFile(file);
  });

  btnLoadLp.addEventListener("click", () => loadDirectLp(pasteLpInput.value));
  pasteLpInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") loadDirectLp(pasteLpInput.value);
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
  window.removeEventListener("dragover", earlyDragOver);
  window.removeEventListener("drop", earlyDrop);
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
    const url = new URL(window.location.href);
    const params = new URLSearchParams();
    params.set("lp", activeRun.fullPath);
    if (activeRun.nodeId) params.set("node", activeRun.nodeId);
    url.hash = params.toString();
    const shareText = url.toString();
    history.replaceState(null, "", `#${params.toString()}`);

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
      showToast("Clipboard blocked — copy the link from the address bar");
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
  bindToggle(chkCaps, "caps");
  bindToggle(chkExos, "exos");

  // Floating Settings & Help popovers
  const closeSettingsPop = () => {
    if (!settingsPop.classList.contains("hidden")) {
      settingsPop.classList.add("hidden");
      btnSettings.classList.remove("active");
      closeColorPicker();
    }
  };

  const closeHelpPop = () => {
    if (!helpPop.classList.contains("hidden")) {
      helpPop.classList.add("hidden");
      btnHelp.classList.remove("active");
    }
  };

  btnSettings.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = settingsPop.classList.contains("hidden");
    closeHelpPop();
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
    closeSettingsPop();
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
  });

  // Room Names JSON modal
  function updateRoomNamesModalSummary() {
    const cnt = roomLabels.overrideCount();
    roomNamesSummaryEl.textContent = String(cnt);
  }
  function openRoomNamesModal() {
    closeSettingsPop();
    closeHelpPop();
    updateRoomNamesModalSummary();
    roomNamesModal.classList.remove("hidden");
    if ("inert" in appShell) appShell.inert = true;
    btnCloseRoomNames?.focus({ preventScroll: true });
  }
  function closeRoomNamesModal() {
    if (roomNamesModal.classList.contains("hidden")) return;
    roomNamesModal.classList.add("hidden");
    if ("inert" in appShell) appShell.inert = false;
    btnRoomNames?.focus({ preventScroll: true });
  }
  btnRoomNames.addEventListener("click", openRoomNamesModal);
  btnCloseRoomNames.addEventListener("click", closeRoomNamesModal);
  roomNamesModal.addEventListener("click", (e) => {
    if (e.target === roomNamesModal) closeRoomNamesModal();
  });
  btnExportRoomNames.addEventListener("click", () => {
    const blob = new Blob([roomLabels.exportJson()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "room-names.json";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 1000);
    showToast("Exported room-names.json");
  });
  btnImportRoomNames.addEventListener("click", () => importRoomNamesInput.click());
  importRoomNamesInput.addEventListener("change", async () => {
    const f = importRoomNamesInput.files?.[0];
    importRoomNamesInput.value = "";
    if (!f) return;
    try {
      const text = await f.text();
      const count = roomLabels.importJson(text, true);
      showToast(`Imported ${count} room override${count === 1 ? "" : "s"}`);
    } catch (err) {
      showToast(`Import failed: ${err.message || err}`);
    }
  });
  btnResetAllRoomNames.addEventListener("click", () => {
    if (!confirm("Reset all custom room names and colors back to defaults?")) return;
    roomLabels.resetAll();
    showToast("Reset to default room callouts");
  });

  // Continuous CAD keyboard navigation & crisp one-shot shortcuts
  const CONTINUOUS_KEYS = new Set([
    "w", "a", "s", "d",
    "arrowup", "arrowdown", "arrowleft", "arrowright",
    "pageup", "pagedown", "+", "=", "-", "_",
  ]);

  const isTypingTarget = (el) => {
    if (!el) return false;
    const tag = el.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT" && el.type !== "checkbox" && el.type !== "range") return true;
    return false;
  };

  const isFormControl = (el) => {
    if (!el) return false;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA";
  };

  window.addEventListener("keydown", (e) => {
    if (landingView && !landingView.classList.contains("hidden")) return;
    if (e.ctrlKey || e.metaKey) return;

    const k = e.key.toLowerCase();

    // Always let Escape close open modal/popovers even when focus is inside a settings input
    if (k === "escape") {
      if (!roomNamesModal.classList.contains("hidden")) {
        closeRoomNamesModal();
        return;
      }
      closeColorPicker();
      closeSettingsPop();
      closeHelpPop();
      selection = null;
      renderer.selectRoom(null);
      refreshPanels();
      return;
    }

    // Never fire map shortcuts while the Room Names modal is open
    if (!roomNamesModal.classList.contains("hidden")) return;
    if (isTypingTarget(e.target)) return;

    renderer.setModifiers(e.shiftKey, e.altKey);

    // Let range sliders, checkboxes, and buttons keep native Space/Arrow/Home/PageUp/PageDown behavior
    if (k === " " && !isFormControl(e.target)) {
      e.preventDefault();
      renderer.setHeldKey(" ", true, e);
      return;
    }

    if (CONTINUOUS_KEYS.has(k)) {
      if (e.target?.tagName === "INPUT" && e.target.type === "range"
          && (k.startsWith("arrow") || k === "pageup" || k === "pagedown")) {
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
      renderer.setViewPreset(e.shiftKey ? "back" : "front");
    } else if (k === "3" || e.code === "Digit3" || e.code === "Numpad3") {
      renderer.setViewPreset(e.shiftKey ? "left" : "right");
    } else if (k === "0" || e.code === "Digit0" || e.code === "Numpad0") {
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
    if (k === " " || CONTINUOUS_KEYS.has(k)) {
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

  // Parse hash parameters with decodeURIComponent so raw '+' inside .lp base64 codes isn't converted to space
  function parseHashParams(hashStr) {
    const out = Object.create(null);
    const body = hashStr.startsWith("#") ? hashStr.slice(1) : hashStr;
    if (!body) return out;
    for (const part of body.split("&")) {
      if (!part) continue;
      const eq = part.indexOf("=");
      const rawKey = eq === -1 ? part : part.slice(0, eq);
      const rawVal = eq === -1 ? "" : part.slice(eq + 1);
      try {
        const key = decodeURIComponent(rawKey);
        if (key === "lp" || key === "node") {
          out[key] = decodeURIComponent(rawVal);
        }
      } catch {
        // ignore malformed percent sequences
      }
    }
    return out;
  }

  // Load shared layouts from URL hash on boot and on same-tab hash changes (#lp=...&node=...)
  async function loadFromHash() {
    if (window.location.hash.length <= 1) return;
    const params = parseHashParams(window.location.hash);
    const lp = params.lp || "";
    const node = params.node || "";
    if (lp && (!activeRun || activeRun.fullPath !== lp || activeRun.nodeId !== node)) {
      await loadDirectLp(lp, node, false);
    }
  }
  window.addEventListener("hashchange", () => {
    loadFromHash();
  });
  if (pendingDropFile) {
    const file = pendingDropFile;
    pendingDropFile = null;
    await handleLogFile(file);
  } else {
    await loadFromHash();
  }
}

bootstrap().catch((err) => {
  const el = document.getElementById("landingStatus");
  if (el) {
    el.textContent = `Initialization error: ${err.message || err}`;
    el.className = "landing-status error";
  }
});
