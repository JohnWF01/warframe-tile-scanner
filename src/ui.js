/**
 * UI rendering helpers for the Layout Breakdown HUD,
 * Settings & Legend popover, and Room Name & Color editor.
 */

import { normalizeHexColor } from "./room-labels.js";
import { DEFAULT_CAMERA_SETTINGS, DEFAULT_CATEGORY_COLORS, DEFAULT_VISUAL_SETTINGS, getCategoryColor } from "./renderer.js";

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Escapes HTML and inserts invisible <wbr> breakpoints at CamelCase / digit / delimiter
 * boundaries so long Warframe prefab IDs wrap cleanly between words instead of mid-word
 * (while remaining copy-pasteable with zero added spaces).
 */
export function formatBreakableId(str) {
  const s = String(str ?? "");
  const parts = s.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[a-zA-Z])(?=\d)|(?<=\d)(?=[A-Za-z])|(?<=[_/\-.])/);
  return parts.map(escapeHtml).join("<wbr>");
}

/**
 * Formats a tileset mission slug like "ZarimanDirectionalSurvival" -> "Zariman Directional Survival".
 */
function prettifyMissionName(mission) {
  if (!mission) return "";
  return mission
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .trim();
}

/**
 * Cleans up raw tile prefab names for readable display when no custom callout is set.
 */
function formatFallbackRoomName(name) {
  if (!name) return "";
  if (name === "ConNSJunction02TanksRoom") return "Tanks Junction";
  const stripped = name
    .replace(/^ConNSJunction\d*/, "Junction ")
    .replace(/^Con[A-Z]*Junction\d*/, "Junction ")
    .replace(/^Landmark/, "")
    .replace(/^Int/, "");
  return prettifyMissionName(stripped) || name;
}

function isConnectorCat(cat) {
  return cat === "C" || cat === "L" || cat === "Lg";
}

/**
 * Renders the top-left Layout Breakdown HUD.
 * For Void Cascade it highlights total Exolizers and an S→E ordered room ledger with Exo indicators.
 */
export function renderBreakdownHud(hudEl, run, spatial, summary, nodeInfo, callbacks = {}) {
  if (!spatial || !summary) {
    hudEl.classList.add("hidden");
    return;
  }
  hudEl.classList.remove("hidden");

  const rawRegion = run?.region || spatial.region || (spatial.levelPath ? spatial.levelPath.split("/")[4] : "");
  const prettyMission = prettifyMissionName(spatial.mission);
  const prettyRegion = prettifyMissionName(rawRegion);

  const isCascade =
    Boolean(summary.hasExoSpawns || summary.isCascadeLevel) ||
    spatial.mission === "ZarimanDirectionalSurvival" ||
    spatial.mission.toLowerCase().includes("cascade");
  const hasExos = isCascade && summary.totalExos !== null && summary.totalExos !== undefined;

  let eyebrow = prettyRegion || "Mission";
  let title = prettyMission || spatial.region || "Mission Layout";
  if (nodeInfo && nodeInfo.name) {
    title = nodeInfo.name;
    const planet = nodeInfo.planet || prettyRegion;
    if (spatial.mission === "ZarimanDirectionalSurvival") {
      eyebrow = `${planet || "Zariman"} · Void Cascade`;
    } else if (isCascade) {
      eyebrow = planet ? `${planet} · Void Cascade` : "Void Cascade";
    } else {
      eyebrow = planet || prettyRegion || "Star Chart";
    }
  } else if (spatial.mission === "ZarimanDirectionalSurvival") {
    eyebrow = "Zariman";
    title = "Void Cascade";
  } else if (isCascade) {
    const cleanedTitle = prettyMission.replace(/\s*Cascade$/i, "").trim();
    if (cleanedTitle && cleanedTitle.toLowerCase() !== prettyRegion.toLowerCase()) {
      eyebrow = prettyRegion ? `${prettyRegion} · Void Cascade` : "Void Cascade";
      title = cleanedTitle;
    } else {
      eyebrow = prettyRegion || "Mission";
      title = "Void Cascade";
    }
  }
  if (eyebrow.toLowerCase() === title.toLowerCase()) {
    eyebrow = isCascade ? "Void Cascade" : "Mission";
  }

  // Order rooms along S->E path first, then any off-path rooms
  const pathOrderMap = new Map();
  if (Array.isArray(spatial.mainPathOrder)) {
    spatial.mainPathOrder.forEach((idx, pos) => pathOrderMap.set(idx, pos));
  }

  const rows = [];

  for (let i = 0; i < spatial.rooms.length; i++) {
    const rm = spatial.rooms[i];
    const info = summary.roomInfos[i];
    const hasRoomExos = info?.exos !== null && info?.exos !== undefined;
    const hasName = Boolean(info?.callout);
    const hasColor = Boolean(info?.color);
    const isConn = isConnectorCat(rm.cat);

    // On Cascade: show every room with Exos, a callout name, or a custom color.
    // On other missions: show custom-named or custom-colored rooms.
    if (isCascade ? (!hasRoomExos && !hasName && !hasColor) : (!hasName && !hasColor)) {
      continue;
    }

    rows.push({
      idx: rm.idx,
      order: pathOrderMap.has(rm.idx) ? pathOrderMap.get(rm.idx) : 10000 + i,
      label: info?.callout || formatFallbackRoomName(rm.name),
      rawName: rm.name,
      color: info?.color || null,
      exos: hasRoomExos ? info.exos : null,
      isConnector: isConn,
      isSelected: callbacks.selectedRoomIdx === rm.idx,
    });
  }
  rows.sort((a, b) => a.order - b.order);

  hudEl.style.setProperty("--hud-ambient", "var(--exo-color, #17a598)");

  // Crisp tabular Exo readout on right of header
  const heroMetricHtml = hasExos
    ? `<div class="tm-hero-exo" title="Total Exolizers in this layout">
        <span class="tm-hero-num mono">${summary.totalExos}</span>
        <span class="tm-hero-unit mono">EXOS</span>
      </div>`
    : "";

  // Read-only room ledger (ordered S->E, strict grid alignment)
  let bodyHtml = "";
  if (rows.length > 0) {
    let mainStep = 0;
    const itemsHtml = rows
      .map((r) => {
        const accentColor = r.color
          ? r.color
          : (r.isConnector
              ? "#8c8577"
              : (r.exos !== null ? "var(--exo-color, #17a598)" : "#789eb8"));

        let indexHtml = "";
        if (r.isConnector) {
          indexHtml = `<span class="tm-step conn mono" aria-label="Connector">&#x21B3;</span>`;
        } else {
          mainStep++;
          indexHtml = `<span class="tm-step mono">${mainStep}</span>`;
        }

        const badgeHtml = r.isConnector ? `<span class="tm-row-conn-tag mono">CONN</span>` : "";

        let exoHtml = `<span class="tm-row-exo tm-row-exo-empty"></span>`;
        if (r.exos !== null) {
          const pipCount = Math.min(r.exos, 7);
          const pips = Array.from({ length: pipCount }, () => `<span class="tm-pip"></span>`).join("");
          exoHtml = `<span class="tm-row-exo mono">
            <span class="tm-pips" aria-hidden="true">${pips}</span>
            <span class="tm-exo-val">${r.exos}</span>
          </span>`;
        }

        return `<div class="tm-row${r.isSelected ? " active" : ""}${r.isConnector ? " is-conn" : ""}"
                     style="--r-accent:${accentColor}">
          ${indexHtml}
          <span class="tm-row-dot" aria-hidden="true"></span>
          <span class="tm-row-main">
            <span class="tm-row-name">${escapeHtml(r.label)}</span>
            ${badgeHtml}
          </span>
          ${exoHtml}
        </div>`;
      })
      .join("");

    bodyHtml = `<div class="tm-list">${itemsHtml}</div>`;
  } else {
    bodyHtml = `<div class="tm-empty">Click any room to label or color.</div>`;
  }

  const isMobileExpanded = Boolean(callbacks.mobileExpanded);
  hudEl.classList.toggle("is-expanded", isMobileExpanded);

  const countBadgeHtml = !hasExos && rows.length > 0
    ? `<span class="tm-room-count mono" aria-label="${rows.length} ${rows.length === 1 ? "room" : "rooms"}">${rows.length}</span>`
    : "";
  const toggleBtnHtml = `<button type="button" class="tm-toggle-btn" aria-expanded="${isMobileExpanded ? "true" : "false"}" aria-label="${isMobileExpanded ? "Collapse mission details" : "Expand mission details"}">
      <svg class="tm-chevron" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="2.5 4.5 6 8 9.5 4.5" />
      </svg>
    </button>`;

  hudEl.innerHTML = `
    <div class="tm-header">
      <div class="tm-head-main">
        <div class="tm-eyebrow mono">${escapeHtml(eyebrow)}</div>
        <div class="tm-title">${escapeHtml(title)}</div>
      </div>
      <div class="tm-head-right${heroMetricHtml ? "" : " tm-head-right-mobile-only"}">
        ${heroMetricHtml}
        ${countBadgeHtml}
        ${toggleBtnHtml}
      </div>
    </div>
    ${bodyHtml}
  `;
}

const CATEGORY_LEGEND = [
  { key: "S", chip: "S", label: "Start" },
  { key: "E", chip: "E", label: "Extraction" },
  { key: "O", chip: "O", label: "Objective" },
  { key: "B", chip: "B", label: "Boss" },
  { key: "C", chip: "C", label: "Connector" },
  { key: "D", chip: "D", label: "Dead End" },
  { key: "DEFAULT", chip: "R", label: "Room" },
  { key: "EXO", dot: true, label: "Exolizer Spawn" },
  { key: "DOOR", door: true, label: "Door Connector" },
];

const QUICK_SWATCHES = [
  "#22c55e", "#10b981", "#26d4c8", "#38bdf8",
  "#60a5fa", "#818cf8", "#a78bfa", "#e879f9",
  "#f43f5e", "#fb7185", "#fb923c", "#f59e0b",
  "#facc15", "#a3e635", "#94a3b8", "#f8fafc",
];

const normalizeHex = normalizeHexColor;

function hexToHsv(hex) {
  const norm = normalizeHex(hex) || "#38bdf8";
  const r = parseInt(norm.slice(1, 3), 16) / 255;
  const g = parseInt(norm.slice(3, 5), 16) / 255;
  const b = parseInt(norm.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  const s = max === 0 ? 0 : d / max;
  const v = max;
  return { h, s, v };
}

function hsvToHex(h, s, v) {
  const c = v * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0, g = 0, b = 0;
  if (hp < 1) { r = c; g = x; }
  else if (hp < 2) { r = x; g = c; }
  else if (hp < 3) { g = c; b = x; }
  else if (hp < 4) { g = x; b = c; }
  else if (hp < 5) { r = x; b = c; }
  else { r = c; b = x; }
  const m = v - c;
  const toByte = (n) => Math.round(Math.max(0, Math.min(1, n + m)) * 255).toString(16).padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

// Single shared floating dark HSV color picker (used by both Settings and Room Editor)
let activeColorPicker = null;

export function closeColorPicker(withinContainer = null) {
  if (!activeColorPicker) return;
  if (withinContainer && (!activeColorPicker.anchorEl || !withinContainer.contains(activeColorPicker.anchorEl))) {
    return;
  }
  const { popEl, anchorEl, onDocDown, onDocKey, onViewportChange } = activeColorPicker;
  document.removeEventListener("pointerdown", onDocDown);
  document.removeEventListener("keydown", onDocKey);
  window.removeEventListener("resize", onViewportChange);
  window.removeEventListener("scroll", onViewportChange, true);
  popEl.remove();
  anchorEl?.classList.remove("open");
  activeColorPicker = null;
}

function openFloatingColorPicker(anchorEl, initialHex, placement, onPick) {
  if (activeColorPicker && activeColorPicker.anchorEl === anchorEl) {
    closeColorPicker();
    return null;
  }
  closeColorPicker();

  anchorEl.classList.add("open");
  const popEl = document.createElement("div");
  popEl.id = "colorPickerPop";
  popEl.className = "color-picker-pop";
  let hsv = hexToHsv(initialHex);
  popEl.innerHTML = `
    <div class="cp-sv-pad">
      <div class="cp-sv-white"></div>
      <div class="cp-sv-black"></div>
      <div class="cp-sv-thumb"></div>
    </div>
    <div class="cp-hue-bar">
      <div class="cp-hue-thumb"></div>
    </div>
    <div class="cp-swatches">
      ${QUICK_SWATCHES.map((c) => `<button type="button" class="cp-quick" data-hex="${c}" style="background:${c}" title="${c}"></button>`).join("")}
    </div>
  `;
  document.body.appendChild(popEl);

  const anchorRect = anchorEl.getBoundingClientRect();
  const popRect = popEl.getBoundingClientRect();
  const maxLeft = Math.max(10, window.innerWidth - popRect.width - 10);
  const rawLeft = placement === "right"
    ? anchorRect.right + 10
    : anchorRect.left - popRect.width - 10;
  const left = Math.max(10, Math.min(maxLeft, rawLeft));
  const maxTop = Math.max(10, window.innerHeight - popRect.height - 10);
  const minTop = Math.min(56, maxTop);
  const top = Math.max(minTop, Math.min(maxTop, anchorRect.top));
  popEl.style.left = `${Math.round(left)}px`;
  popEl.style.top = `${Math.round(top)}px`;

  const svPad = popEl.querySelector(".cp-sv-pad");
  const svThumb = popEl.querySelector(".cp-sv-thumb");
  const hueBar = popEl.querySelector(".cp-hue-bar");
  const hueThumb = popEl.querySelector(".cp-hue-thumb");

  const syncVisuals = () => {
    svPad.style.background = `hsl(${Math.round(hsv.h)}, 100%, 50%)`;
    svThumb.style.left = `${hsv.s * 100}%`;
    svThumb.style.top = `${(1 - hsv.v) * 100}%`;
    hueThumb.style.left = `${(hsv.h / 360) * 100}%`;
  };
  syncVisuals();

  const updateFromSv = (clientX, clientY) => {
    const rect = svPad.getBoundingClientRect();
    hsv.s = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    hsv.v = Math.max(0, Math.min(1, 1 - (clientY - rect.top) / Math.max(1, rect.height)));
    syncVisuals();
    onPick(hsvToHex(hsv.h, hsv.s, hsv.v));
  };

  const updateFromHue = (clientX) => {
    const rect = hueBar.getBoundingClientRect();
    hsv.h = Math.max(0, Math.min(359.9, ((clientX - rect.left) / Math.max(1, rect.width)) * 360));
    syncVisuals();
    onPick(hsvToHex(hsv.h, hsv.s, hsv.v));
  };

  svPad.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    svPad.setPointerCapture(e.pointerId);
    updateFromSv(e.clientX, e.clientY);
  });
  svPad.addEventListener("pointermove", (e) => {
    if (e.buttons & 1) updateFromSv(e.clientX, e.clientY);
  });

  hueBar.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    hueBar.setPointerCapture(e.pointerId);
    updateFromHue(e.clientX);
  });
  hueBar.addEventListener("pointermove", (e) => {
    if (e.buttons & 1) updateFromHue(e.clientX);
  });

  for (const qBtn of popEl.querySelectorAll(".cp-quick")) {
    qBtn.addEventListener("click", () => {
      const hex = qBtn.getAttribute("data-hex");
      hsv = hexToHsv(hex);
      syncVisuals();
      onPick(hex);
    });
  }

  popEl._syncFromHex = (hex) => {
    hsv = hexToHsv(hex);
    syncVisuals();
  };

  const onDocDown = (e) => {
    if (popEl.contains(e.target) || anchorEl.contains(e.target)) return;
    closeColorPicker();
  };
  const onDocKey = (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      closeColorPicker();
    }
  };
  const onViewportChange = (e) => {
    if (e.type === "scroll" && popEl.contains(e.target)) return;
    closeColorPicker();
  };
  document.addEventListener("pointerdown", onDocDown);
  document.addEventListener("keydown", onDocKey);
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("scroll", onViewportChange, true);

  activeColorPicker = { popEl, anchorEl, onDocDown, onDocKey, onViewportChange };
  return popEl;
}

/**
 * Renders the Settings popover with custom category color pickers,
 * display toggles, and camera controls.
 */
export function renderSettingsPanel(container, state, callbacks) {
  const makeRowHtml = (id, chipHtml, label, hex) => `
    <div class="color-item" data-color-id="${id}">
      <div class="color-row">
        <span class="color-row-left">
          ${chipHtml}
          <span class="color-row-label">${escapeHtml(label)}</span>
        </span>
        <span class="color-row-controls">
          <input type="text" class="hex-input mono" value="${escapeHtml(hex)}" maxlength="7" spellcheck="false" aria-label="${escapeHtml(label)} hex color" />
          <button type="button" class="swatch-btn" style="background:${escapeHtml(hex)}" title="Pick color"></button>
        </span>
      </div>
    </div>
  `;

  const catRows = CATEGORY_LEGEND.map((item) => {
    const hex = normalizeHex((state.catColors && state.catColors[item.key]) || DEFAULT_CATEGORY_COLORS[item.key]) || DEFAULT_CATEGORY_COLORS[item.key];
    let chip;
    if (item.dot) {
      chip = `<span class="legend-exo-wrap"><span class="legend-exo-dot" style="background:${hex};box-shadow:0 0 0 2px var(--ds-surface), 0 0 0 3.5px ${hex}"></span></span>`;
    } else if (item.door) {
      chip = `<span class="legend-exo-wrap"><span class="legend-door-icon" style="background:${hex}"></span></span>`;
    } else {
      chip = `<span class="legend-chip mono" style="color:${hex};border-color:${hex}">${item.chip}</span>`;
    }
    return makeRowHtml(`cat:${item.key}`, chip, item.label, hex);
  }).join("");

  const camRaw = { ...DEFAULT_CAMERA_SETTINGS, ...(state.camSettings || {}) };
  const cam = {
    orbitSensitivity: Number.isFinite(Number(camRaw.orbitSensitivity)) ? Number(camRaw.orbitSensitivity) : DEFAULT_CAMERA_SETTINGS.orbitSensitivity,
    zoomSensitivity: Number.isFinite(Number(camRaw.zoomSensitivity)) ? Number(camRaw.zoomSensitivity) : DEFAULT_CAMERA_SETTINGS.zoomSensitivity,
    invertOrbitY: Boolean(camRaw.invertOrbitY),
  };
  const vis = { ...DEFAULT_VISUAL_SETTINGS, ...(state.visualSettings || {}) };

  container.innerHTML = `
    <div class="settings-section">
      <div class="settings-title">Display</div>
      <div class="settings-list nav-settings-list">
        <label class="nav-check-row" title="Cast baked overhead shadows from upper decks and bridges onto lower floors">
          <span>Drop Shadows</span>
          <input type="checkbox" id="chkVisShadows"${vis.shadows ? " checked" : ""} />
        </label>
      </div>
    </div>

    <div class="settings-section">
      <div class="settings-title">Room Type Legend</div>
      <div class="settings-list">${catRows}</div>
    </div>

    <div class="settings-section">
      <div class="settings-title">Controls</div>
      <div class="settings-list nav-settings-list">
        <label class="nav-slider-row">
          <span class="nav-slider-head">
            <span>Orbit Sensitivity</span>
            <span class="mono nav-slider-val" id="valOrbitSens">${cam.orbitSensitivity.toFixed(1)}×</span>
          </span>
          <input type="range" id="rngOrbitSens" class="nav-range" min="0.4" max="2.2" step="0.1" value="${cam.orbitSensitivity}" />
        </label>

        <label class="nav-slider-row">
          <span class="nav-slider-head">
            <span>Zoom Sensitivity</span>
            <span class="mono nav-slider-val" id="valZoomSens">${cam.zoomSensitivity.toFixed(1)}×</span>
          </span>
          <input type="range" id="rngZoomSens" class="nav-range" min="0.4" max="2.2" step="0.1" value="${cam.zoomSensitivity}" />
        </label>

        <label class="nav-check-row">
          <span>Invert Vertical Orbit</span>
          <input type="checkbox" id="chkInvertOrbitY"${cam.invertOrbitY ? " checked" : ""} />
        </label>
      </div>
    </div>

    <div class="settings-footer">
      <button type="button" id="btnResetColors" class="settings-reset-btn">Reset Settings</button>
    </div>
  `;

  closeColorPicker();

  const applyColorForItem = (itemEl, hex, fromHexInput = false) => {
    const id = itemEl.getAttribute("data-color-id");
    const [kind, key] = id.split(":");
    itemEl.dataset.appliedHex = hex;
    if (kind === "cat") callbacks.onCatColor(key, hex);

    const swatch = itemEl.querySelector(".swatch-btn");
    const hexInput = itemEl.querySelector(".hex-input");
    const chip = itemEl.querySelector(".legend-chip, .legend-exo-dot, .legend-door-icon");
    if (swatch) swatch.style.background = hex;
    if (hexInput && !fromHexInput) hexInput.value = hex;
    if (chip) {
      if (chip.classList.contains("legend-exo-dot")) {
        chip.style.background = hex;
        chip.style.boxShadow = `0 0 0 2px var(--ds-surface), 0 0 0 3.5px ${hex}`;
      } else if (chip.classList.contains("legend-door-icon")) {
        chip.style.background = hex;
      } else {
        chip.style.color = hex;
        chip.style.borderColor = hex;
      }
    }
  };

  for (const itemEl of container.querySelectorAll(".color-item")) {
    const rowEl = itemEl.querySelector(".color-row");
    const hexInput = itemEl.querySelector(".hex-input");
    itemEl.dataset.appliedHex = normalizeHex(hexInput.value) || "#38bdf8";

    rowEl.addEventListener("click", (e) => {
      if (e.target === hexInput) return;
      openFloatingColorPicker(itemEl, itemEl.dataset.appliedHex || hexInput.value, "left", (hex) => {
        applyColorForItem(itemEl, hex);
      });
    });

    hexInput.addEventListener("input", () => {
      const raw = hexInput.value.trim();
      const stripped = raw.replace(/^#/, "");
      const norm = normalizeHex(raw);
      hexInput.classList.toggle("invalid", !norm && raw.length > 0);
      // Only live-apply full 6-digit hex while typing so '#1234' doesn't commit '#112233' mid-entry
      if (norm && stripped.length === 6) {
        applyColorForItem(itemEl, norm, true);
        if (activeColorPicker && activeColorPicker.anchorEl === itemEl && activeColorPicker.popEl._syncFromHex) {
          activeColorPicker.popEl._syncFromHex(norm);
        }
      }
    });

    hexInput.addEventListener("blur", () => {
      const norm = normalizeHex(hexInput.value);
      hexInput.classList.remove("invalid");
      if (norm) {
        applyColorForItem(itemEl, norm);
        if (activeColorPicker && activeColorPicker.anchorEl === itemEl && activeColorPicker.popEl._syncFromHex) {
          activeColorPicker.popEl._syncFromHex(norm);
        }
      } else {
        hexInput.value = itemEl.dataset.appliedHex || "#38bdf8";
      }
    });

    hexInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") hexInput.blur();
    });
  }

  container.querySelector("#btnResetColors")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeColorPicker();
    callbacks.onResetColors();
  });

  if (callbacks.onVisualSetting) {
    container.querySelector("#chkVisShadows")?.addEventListener("change", (e) => {
      callbacks.onVisualSetting({ shadows: e.target.checked });
    });
  }

  if (callbacks.onCameraSetting) {
    const rngOrbit = container.querySelector("#rngOrbitSens");
    const valOrbit = container.querySelector("#valOrbitSens");
    rngOrbit?.addEventListener("input", () => {
      const v = Number(rngOrbit.value);
      if (valOrbit) valOrbit.textContent = `${v.toFixed(1)}×`;
      callbacks.onCameraSetting({ orbitSensitivity: v });
    });

    const rngZoom = container.querySelector("#rngZoomSens");
    const valZoom = container.querySelector("#valZoomSens");
    rngZoom?.addEventListener("input", () => {
      const v = Number(rngZoom.value);
      if (valZoom) valZoom.textContent = `${v.toFixed(1)}×`;
      callbacks.onCameraSetting({ zoomSensitivity: v });
    });

    const chkInv = container.querySelector("#chkInvertOrbitY");
    chkInv?.addEventListener("change", () => {
      callbacks.onCameraSetting({ invertOrbitY: chkInv.checked });
    });
  }
}

function getCategoryLabel(cat, isCap) {
  if (isCap) return "Cap";
  if (cat === "S") return "Start";
  if (cat === "E") return "Extraction";
  if (cat === "O") return "Objective";
  if (cat === "B") return "Boss";
  if (cat === "C" || cat === "L" || cat === "Lg") return "Connector";
  if (cat === "D") return "Dead End";
  return "Room";
}

/**
 * Keeps an open Room Editor's displayed default color live-synced if the user
 * edits category colors in Settings while the room is using its category default.
 */
export function syncRoomEditorDefaultColor(container) {
  if (container && typeof container._syncDefaultColor === "function") {
    container._syncDefaultColor();
  }
}

/**
 * Renders the standalone floating Room Editor popover (closed when clicking empty map).
 */
export function renderRoomEditor(container, spatial, selection, roomLabels, onClose) {
  if (activeColorPicker && container.contains(activeColorPicker.anchorEl)) {
    closeColorPicker();
  }
  container._syncDefaultColor = null;

  if (!spatial || !selection) {
    container.classList.add("hidden");
    container.innerHTML = "";
    return;
  }

  const isCap = selection.kind === "cap";
  const target = isCap
    ? spatial.caps[selection.idx]
    : spatial.rooms.find((r) => r.idx === selection.idx);

  if (!target) {
    container.classList.add("hidden");
    container.innerHTML = "";
    return;
  }

  container.classList.remove("hidden");

  const roomName = target.name;
  const prefab = target.prefab || null;
  const cat = isCap ? null : (target.cat || null);
  const categoryLabel = getCategoryLabel(cat, isCap);
  const info = roomLabels.getRoomInfo(spatial.levelPath, roomName, prefab, cat);
  const currentCallout = info?.callout || "";
  const currentColor = info?.color || null;
  const getFallbackColor = () => normalizeHex(isCap ? "#64748b" : getCategoryColor(cat)) || DEFAULT_CATEGORY_COLORS.DEFAULT;
  const activeHex = currentColor || getFallbackColor();

  const subPrefab = currentCallout
    ? `<div class="insp-prefab mono" id="edPrefab">${formatBreakableId(roomName)}</div>`
    : `<div class="insp-prefab mono hidden" id="edPrefab">${formatBreakableId(roomName)}</div>`;

  const titleHtml = currentCallout ? escapeHtml(currentCallout) : formatBreakableId(roomName);
  const defaultBtnLabel = escapeHtml(categoryLabel);

  container.innerHTML = `
    <div class="insp-head">
      <div class="insp-head-main">
        <div class="insp-title" id="edTitle" title="${escapeHtml(currentCallout || roomName)}">${titleHtml}</div>
        ${subPrefab}
      </div>
      <div class="insp-head-actions">
        <button type="button" class="btn-ghost-sm${info?.isCustomized ? "" : " hidden"}" id="btnResetRoom" title="Reset this room to defaults">Reset</button>
        <button type="button" class="close-icon-btn" id="btnCloseEditor" title="Close (Esc)" aria-label="Close Room Editor">
          <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
            <line x1="3.5" y1="3.5" x2="10.5" y2="10.5" />
            <line x1="10.5" y1="3.5" x2="3.5" y2="10.5" />
          </svg>
        </button>
      </div>
    </div>
    <div class="editor-grid">
      <label class="ed-field">
        <span>Name</span>
        <input type="text" id="edCallout" placeholder="Custom name…" value="${escapeHtml(currentCallout)}" />
      </label>

      <div class="ed-field">
        <div class="ed-color-head">
          <span>Color</span>
          <div class="ed-mode-switch" id="edColorMode" data-mode="${currentColor ? "custom" : "default"}" role="group" aria-label="Color source">
            <span class="ed-mode-thumb" aria-hidden="true"></span>
            <button type="button" class="ed-mode-btn${currentColor ? "" : " active"}" id="edModeDefault" aria-pressed="${currentColor ? "false" : "true"}" title="Use default ${defaultBtnLabel} color">Default</button>
            <button type="button" class="ed-mode-btn${currentColor ? " active" : ""}" id="edModeCustom" aria-pressed="${currentColor ? "true" : "false"}" title="Use custom color for this room">Custom</button>
          </div>
        </div>

        <div class="ed-color-card" id="edColorAnchor">
          <button type="button" class="swatch-btn ed-color-swatch" id="edColorSwatch"
                  style="background:${escapeHtml(activeHex)}" title="Pick color"></button>
          <input type="text" class="hex-input mono ed-color-hex" id="edColorHex"
                 value="${escapeHtml(activeHex)}" maxlength="7" spellcheck="false"
                 aria-label="Room hex color" />
          <button type="button" class="ed-color-pick-btn" id="edColorPick"
                  title="Open color picker">Pick</button>
        </div>
      </div>
    </div>
  `;

  let pendingColor = currentColor;
  let lastCustomColor = currentColor;
  const edTitle = container.querySelector("#edTitle");
  const edPrefab = container.querySelector("#edPrefab");
  const btnResetRoom = container.querySelector("#btnResetRoom");
  const edCallout = container.querySelector("#edCallout");
  const edColorAnchor = container.querySelector("#edColorAnchor");
  const edColorSwatch = container.querySelector("#edColorSwatch");
  const edColorHex = container.querySelector("#edColorHex");
  const edColorPick = container.querySelector("#edColorPick");
  const edColorMode = container.querySelector("#edColorMode");
  const edModeDefault = container.querySelector("#edModeDefault");
  const edModeCustom = container.querySelector("#edModeCustom");

  const triggerColorSnap = () => {
    edColorAnchor.classList.remove("snap-pop");
    void edColorAnchor.offsetWidth;
    edColorAnchor.classList.add("snap-pop");
  };

  const syncHeaderUi = () => {
    const latest = roomLabels.getRoomInfo(spatial.levelPath, roomName, prefab, cat);
    const label = latest?.callout || "";
    edTitle.innerHTML = label ? escapeHtml(label) : formatBreakableId(roomName);
    edTitle.title = label || roomName;
    edPrefab.classList.toggle("hidden", !label);
    btnResetRoom?.classList.toggle("hidden", !latest?.isCustomized);
  };

  const syncColorUi = (hex, fromHexInput = false, animate = false) => {
    const isCustom = Boolean(hex);
    if (isCustom) lastCustomColor = hex;
    const effective = hex || getFallbackColor();
    edColorSwatch.style.background = effective;
    if (!fromHexInput) edColorHex.value = effective;
    edColorHex.classList.remove("invalid");
    edColorMode.dataset.mode = isCustom ? "custom" : "default";
    edModeDefault.classList.toggle("active", !isCustom);
    edModeDefault.setAttribute("aria-pressed", String(!isCustom));
    edModeCustom.classList.toggle("active", isCustom);
    edModeCustom.setAttribute("aria-pressed", String(isCustom));
    if (animate) triggerColorSnap();
  };

  container._syncDefaultColor = () => {
    if (!pendingColor) syncColorUi(null);
  };

  const commit = (meta = { liveColor: true }) => {
    roomLabels.setRoomOverride(spatial.levelPath, roomName, {
      callout: edCallout.value,
      color: pendingColor,
    }, meta);
    syncHeaderUi();
  };

  const togglePicker = () => {
    openFloatingColorPicker(edColorAnchor, pendingColor || lastCustomColor || getFallbackColor(), "right", (hex) => {
      pendingColor = hex;
      syncColorUi(hex);
      commit({ liveColor: true });
    });
  };

  edColorSwatch.addEventListener("click", togglePicker);
  edColorPick.addEventListener("click", togglePicker);

  edModeDefault.addEventListener("click", () => {
    closeColorPicker();
    if (!pendingColor) {
      triggerColorSnap();
      return;
    }
    pendingColor = null;
    syncColorUi(null, false, true);
    commit({ liveColor: true });
  });

  edModeCustom.addEventListener("click", () => {
    if (pendingColor) {
      togglePicker();
      return;
    }
    if (lastCustomColor) {
      pendingColor = lastCustomColor;
      syncColorUi(lastCustomColor, false, true);
      commit({ liveColor: true });
    } else {
      togglePicker();
    }
  });

  edCallout.addEventListener("input", () => {
    commit({ liveColor: true });
  });

  edColorHex.addEventListener("input", () => {
    const raw = edColorHex.value.trim();
    if (!raw) {
      edColorHex.classList.remove("invalid");
      return;
    }
    const stripped = raw.replace(/^#/, "");
    const norm = normalizeHex(raw);
    edColorHex.classList.toggle("invalid", !norm);
    // Commit live only on full 6-digit hex; 3-digit shorthand commits on blur/Enter
    if (norm && stripped.length === 6) {
      if (pendingColor === null && norm === getFallbackColor()) {
        return;
      }
      pendingColor = norm;
      syncColorUi(norm, true);
      if (activeColorPicker && activeColorPicker.anchorEl === edColorAnchor && activeColorPicker.popEl._syncFromHex) {
        activeColorPicker.popEl._syncFromHex(norm);
      }
      commit({ liveColor: true });
    }
  });

  edColorHex.addEventListener("blur", () => {
    const raw = edColorHex.value.trim();
    edColorHex.classList.remove("invalid");
    if (!raw) {
      pendingColor = null;
      syncColorUi(null, false, true);
      commit({ liveColor: true });
    } else {
      const norm = normalizeHex(raw);
      if (norm) {
        if (pendingColor === null && norm === getFallbackColor()) {
          edColorHex.value = norm;
          return;
        }
        pendingColor = norm;
        syncColorUi(norm);
        if (activeColorPicker && activeColorPicker.anchorEl === edColorAnchor && activeColorPicker.popEl._syncFromHex) {
          activeColorPicker.popEl._syncFromHex(norm);
        }
        commit({ liveColor: true });
      } else {
        edColorHex.value = pendingColor || getFallbackColor();
      }
    }
  });

  edColorHex.addEventListener("keydown", (e) => {
    if (e.key === "Enter") edColorHex.blur();
    if (e.key === "Escape") {
      e.stopPropagation();
      if (activeColorPicker) {
        closeColorPicker();
      } else {
        onClose();
      }
    }
  });

  container.querySelector("#btnCloseEditor")?.addEventListener("click", () => {
    closeColorPicker();
    onClose();
  });

  edCallout?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      edCallout.blur();
    }
    if (e.key === "Escape") {
      e.stopPropagation();
      if (activeColorPicker) {
        closeColorPicker();
      } else {
        onClose();
      }
    }
  });

  btnResetRoom?.addEventListener("click", () => {
    closeColorPicker();
    roomLabels.resetRoom(spatial.levelPath, roomName, { liveColor: true });
    const fresh = roomLabels.getRoomInfo(spatial.levelPath, roomName, prefab, cat);
    edCallout.value = fresh?.callout || "";
    pendingColor = fresh?.color || null;
    lastCustomColor = pendingColor;
    syncColorUi(pendingColor, false, true);
    syncHeaderUi();
  });
}
