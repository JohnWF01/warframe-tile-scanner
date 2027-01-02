import test from "node:test";
import assert from "node:assert/strict";

import {
  closeColorPicker,
  escapeHtml,
  formatBreakableId,
  renderBreakdownHud,
  renderRoomEditor,
  renderSettingsPanel,
  syncRoomEditorDefaultColor,
} from "../src/ui.js";
import { RoomLabelStore } from "../src/room-labels.js";
import { applyCategoryColors, DEFAULT_CATEGORY_COLORS } from "../src/renderer.js";

/**
 * Minimal zero-dependency DOM shim supporting innerHTML parsing (id/class/data-* / value / checked),
 * querySelector / querySelectorAll, classList, dataset, style, contains, and event dispatch.
 */
function createClassList(el) {
  const set = new Set();
  return {
    add(...names) { for (const n of names) if (n) set.add(n); },
    remove(...names) { for (const n of names) set.delete(n); },
    contains(n) { return set.has(n); },
    toggle(n, force) {
      if (force === undefined) {
        if (set.has(n)) { set.delete(n); return false; }
        set.add(n); return true;
      }
      if (force) set.add(n); else set.delete(n);
      return Boolean(force);
    },
    setFromString(s) {
      set.clear();
      for (const p of String(s || "").trim().split(/\s+/)) if (p) set.add(p);
    },
  };
}

function unescapeAttr(v) {
  return v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function createFakeElement(tag = "div") {
  let _innerHTML = "";
  const attrs = new Map();
  const listeners = new Map();
  const styleProps = new Map();

  const el = {
    tagName: tag.toUpperCase(),
    id: "",
    title: "",
    value: "",
    checked: false,
    textContent: "",
    offsetWidth: 100,
    parentNode: null,
    children: [],
    dataset: {},
    classList: null,
    style: {
      setProperty(k, v) { styleProps.set(k, String(v)); },
      getPropertyValue(k) { return styleProps.get(k) || ""; },
    },
    get className() { return attrs.get("class") || ""; },
    set className(v) { attrs.set("class", String(v)); el.classList.setFromString(v); },
    get innerHTML() { return _innerHTML; },
    set innerHTML(html) {
      _innerHTML = String(html ?? "");
      el.children = [];
      parseHtmlInto(el, _innerHTML);
    },
    setAttribute(k, v) {
      const sv = String(v);
      attrs.set(k, sv);
      if (k === "id") el.id = sv;
      if (k === "class") el.classList.setFromString(sv);
      if (k === "value") el.value = sv;
      if (k === "title") el.title = sv;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        el.dataset[camel] = sv;
      }
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    remove() {
      if (el.parentNode) {
        el.parentNode.children = el.parentNode.children.filter((c) => c !== el);
        el.parentNode = null;
      }
    },
    contains(target) {
      if (!target) return false;
      if (target === el) return true;
      for (const c of el.children) {
        if (c.contains(target)) return true;
      }
      return false;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter((f) => f !== fn));
    },
    dispatchEvent(evt) {
      const e = {
        target: el,
        preventDefault() {},
        stopPropagation() {},
        ...evt,
      };
      for (const fn of [...(listeners.get(e.type) || [])]) fn(e);
    },
    blur() { el.dispatchEvent({ type: "blur" }); },
    getBoundingClientRect() { return { left: 20, top: 60, right: 220, bottom: 90, width: 200, height: 30 }; },
    setPointerCapture() {},
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (parts.some((p) => matchesSimpleSelector(c, p))) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
  };
  el.classList = createClassList(el);
  return el;
}

function matchesSimpleSelector(el, sel) {
  if (sel.startsWith("#")) return el.id === sel.slice(1);
  if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
  return el.tagName === sel.toUpperCase();
}

const VOID_TAGS = new Set(["input", "br", "hr", "img", "meta", "link", "line", "circle", "rect", "polyline", "path"]);

function parseHtmlInto(root, html) {
  const stack = [root];
  const tagRe = /<\/?([a-zA-Z0-9-]+)([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const full = m[0];
    const tag = m[1].toLowerCase();
    const attrStr = m[2] || "";
    if (full.startsWith("</")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node = createFakeElement(tag);
    for (const am of attrStr.matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) {
      const key = am[1];
      const val = am[2] !== undefined ? unescapeAttr(am[2]) : "";
      if (key === "checked") node.checked = true;
      node.setAttribute(key, val);
    }
    stack[stack.length - 1].appendChild(node);
    const selfClosing = full.endsWith("/>") || VOID_TAGS.has(tag);
    if (!selfClosing) stack.push(node);
  }
}

function withFakeDom(fn) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const docListeners = new Map();
  const winListeners = new Map();
  const body = createFakeElement("body");

  globalThis.document = {
    body,
    createElement: (tag) => createFakeElement(tag),
    addEventListener(type, cb) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(cb);
    },
    removeEventListener(type, cb) {
      if (!docListeners.has(type)) return;
      docListeners.set(type, docListeners.get(type).filter((f) => f !== cb));
    },
    dispatchEvent(evt) {
      for (const cb of [...(docListeners.get(evt.type) || [])]) cb(evt);
    },
  };
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener(type, cb) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(cb);
    },
    removeEventListener(type, cb) {
      if (!winListeners.has(type)) return;
      winListeners.set(type, winListeners.get(type).filter((f) => f !== cb));
    },
  };

  try {
    return fn({ body, docListeners, winListeners });
  } finally {
    closeColorPicker();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
}

test("escapeHtml and formatBreakableId escape XSS payloads and insert clean <wbr> breakpoints", () => {
  assert.equal(escapeHtml(`<img src="x" onerror='alert(1)'> &`), "&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt; &amp;");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
  assert.equal(escapeHtml(42), "42");

  const broken = formatBreakableId("ConNSJunction02TanksRoom");
  assert.equal(broken, "Con<wbr>NS<wbr>Junction<wbr>02<wbr>Tanks<wbr>Room");

  const xss = formatBreakableId(`<script>alert("xss")</script>`);
  assert.equal(xss.includes("<script>"), false);
  assert.equal(xss.includes("</script>"), false);
  assert.ok(xss.includes("&lt;script&gt;"));
});

test("renderBreakdownHud orders rooms along S->E path, formats Cascade Exos, and escapes untrusted strings", () => {
  const hud = createFakeElement("div");

  // Null spatial hides HUD
  renderBreakdownHud(hud, null, null, null, null);
  assert.equal(hud.classList.contains("hidden"), true);

  const spatial = {
    levelPath: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival",
    region: "Zariman",
    mission: "ZarimanDirectionalSurvival",
    rooms: [
      { idx: 0, cat: "S", name: "HubSpawn" },
      { idx: 1, cat: "I", name: "IntShuttleBay" },
      { idx: 2, cat: "C", name: "ConNSJunction02TanksRoom" },
      { idx: 3, cat: "O", name: `<img src=x onerror=alert(1)>` },
    ],
    mainPathOrder: [0, 3, 2, 1],
  };
  const summary = {
    isCascadeLevel: true,
    hasExoSpawns: true,
    totalExos: 12,
    roomInfos: [
      null,
      { callout: "Hangar", exos: 5, color: "#22c55e" },
      { callout: "", exos: null, color: "#64748b" },
      { callout: `<script>boom()</script>`, exos: 9, color: null },
    ],
  };
  const nodeInfo = { name: `Tuvul <b>Commons</b>`, planet: `Zariman"1` };

  renderBreakdownHud(hud, { region: "Zariman" }, spatial, summary, nodeInfo, { selectedRoomIdx: 1 });
  assert.equal(hud.classList.contains("hidden"), false);
  assert.ok(hud.innerHTML.includes(`<span class="tm-hero-num mono">12</span>`));
  assert.ok(hud.innerHTML.includes("Tuvul &lt;b&gt;Commons&lt;/b&gt;"));
  assert.ok(hud.innerHTML.includes("Zariman&quot;1 · Void Cascade"));
  assert.equal(hud.innerHTML.includes("<script>"), false);
  assert.equal(hud.innerHTML.includes("<img"), false);
  assert.ok(hud.innerHTML.includes("&lt;script&gt;boom()&lt;/script&gt;"));
  // Verify S->E ordering: idx 3 appears before idx 2 (connector) which appears before idx 1 (Hangar)
  const pos3 = hud.innerHTML.indexOf("&lt;script&gt;boom()&lt;/script&gt;");
  const pos2 = hud.innerHTML.indexOf("Tanks Junction");
  const pos1 = hud.innerHTML.indexOf("Hangar");
  assert.ok(pos3 > 0 && pos3 < pos2 && pos2 < pos1, "Expected rooms ordered along mainPathOrder");
  // Exo pips cap at 7 even when room has 9 Exos
  const rows = hud.querySelectorAll(".tm-row");
  assert.equal(rows.length, 3);
  assert.equal(rows[0].querySelectorAll(".tm-pip").length, 7);
  assert.equal(rows[2].classList.contains("active"), true);
  // Mobile HUD toggle reflects mobileExpanded state and omits room-count badge when Exos badge is present
  assert.equal(hud.classList.contains("is-expanded"), false);
  assert.equal(hud.querySelector(".tm-toggle-btn")?.getAttribute("aria-expanded"), "false");
  assert.equal(hud.querySelector(".tm-room-count"), null);

  renderBreakdownHud(hud, { region: "Zariman" }, spatial, summary, nodeInfo, { selectedRoomIdx: 1, mobileExpanded: true });
  assert.equal(hud.classList.contains("is-expanded"), true);
  assert.equal(hud.querySelector(".tm-toggle-btn")?.getAttribute("aria-expanded"), "true");

  // Non-Cascade mission with named rooms renders compact mobile room-count badge
  renderBreakdownHud(
    hud,
    { region: "Zariman" },
    { levelPath: "/Lotus/Levels/Proc/Zariman/ZarimanMobileDefense", region: "Zariman", mission: "ZarimanMobileDefense", rooms: [{ idx: 0, cat: "I", name: "Habitat" }, { idx: 1, cat: "I", name: "Hall" }], mainPathOrder: [0, 1] },
    { isCascadeLevel: false, hasExoSpawns: false, totalExos: null, roomInfos: [{ callout: "Habitat", exos: null, color: null }, { callout: "Hall", exos: null, color: null }] },
    null
  );
  assert.equal(hud.innerHTML.includes("tm-hero-exo"), false);
  assert.ok(hud.innerHTML.includes(`class="tm-room-count mono"`));
  assert.equal(hud.querySelector(".tm-room-count")?.getAttribute("aria-label"), "2 rooms");

  // Non-Cascade mission with no custom rooms renders empty prompt without Exo hero or room-count badge
  renderBreakdownHud(
    hud,
    { region: "Grineer" },
    { levelPath: "/Lotus/Levels/Proc/Grineer/GrineerGalleonCapture", region: "Grineer", mission: "GrineerGalleonCapture", rooms: [{ idx: 0, cat: "S", name: "Spawn" }], mainPathOrder: [0] },
    { isCascadeLevel: false, hasExoSpawns: false, totalExos: null, roomInfos: [null] },
    null
  );
  assert.equal(hud.innerHTML.includes("tm-hero-exo"), false);
  assert.equal(hud.querySelector(".tm-room-count"), null);
  assert.ok(hud.innerHTML.includes("Click any room to label or color."));
});

test("renderRoomEditor prevents phantom hex-blur overrides, scopes color picker closing, syncs default color, and escapes XSS", () => {
  withFakeDom(({ body }) => {
    const lp = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival";
    const store = new RoomLabelStore({ tilesets: {} }, null, null);
    let overrideCalls = 0;
    const origSet = store.setRoomOverride.bind(store);
    store.setRoomOverride = (...args) => {
      overrideCalls++;
      return origSet(...args);
    };

    const spatial = {
      levelPath: lp,
      rooms: [{ idx: 0, cat: "I", name: `Int<Evil>Room`, prefab: "/Lotus/Levels/Zariman/IntEvilRoom" }],
      caps: [],
    };
    const editorEl = createFakeElement("div");
    const settingsEl = createFakeElement("div");
    let closedCount = 0;

    renderRoomEditor(editorEl, spatial, { kind: "room", idx: 0 }, store, () => { closedCount++; });
    assert.equal(editorEl.classList.contains("hidden"), false);
    assert.equal(editorEl.innerHTML.includes("<Evil>"), false);

    // 1. Regression (e05d1a3): blurring #edColorHex with unchanged fallback hex must NOT create a phantom override
    const hexInput = editorEl.querySelector("#edColorHex");
    assert.equal(hexInput.value, DEFAULT_CATEGORY_COLORS.DEFAULT);
    hexInput.dispatchEvent({ type: "blur" });
    assert.equal(overrideCalls, 0, "Blurring unchanged default hex must not trigger setRoomOverride");
    assert.equal(store.getRoomInfo(lp, "Int<Evil>Room"), null);

    // Invalid hex on blur reverts to fallback without creating override
    hexInput.value = "#zzzzzz";
    hexInput.dispatchEvent({ type: "blur" });
    assert.equal(hexInput.value, DEFAULT_CATEGORY_COLORS.DEFAULT);
    assert.equal(overrideCalls, 0);

    // 2. Regression (e05d1a3): closing Settings must NOT close Room Editor's open floating color picker
    const pickBtn = editorEl.querySelector("#edColorPick");
    pickBtn.dispatchEvent({ type: "click" });
    assert.ok(body.querySelector("#colorPickerPop"), "Expected floating color picker mounted on body");
    closeColorPicker(settingsEl);
    assert.ok(body.querySelector("#colorPickerPop"), "closeColorPicker(settingsEl) must preserve Room Editor picker");
    closeColorPicker(editorEl);
    assert.equal(body.querySelector("#colorPickerPop"), null, "closeColorPicker(editorEl) must close Room Editor picker");

    // 3. syncRoomEditorDefaultColor live-updates displayed fallback when category colors change
    try {
      applyCategoryColors({ ...DEFAULT_CATEGORY_COLORS, DEFAULT: "#123456" });
      syncRoomEditorDefaultColor(editorEl);
      assert.equal(hexInput.value, "#123456");
    } finally {
      applyCategoryColors(DEFAULT_CATEGORY_COLORS);
    }

    // 4. Editing callout + valid 6-digit hex commits and updates header cleanly without XSS
    const calloutInput = editorEl.querySelector("#edCallout");
    calloutInput.value = `<b>Main</b>`;
    calloutInput.dispatchEvent({ type: "input" });
    const edTitle = editorEl.querySelector("#edTitle");
    assert.equal(edTitle.innerHTML, "&lt;b&gt;Main&lt;/b&gt;");

    hexInput.value = "#22c55e";
    hexInput.dispatchEvent({ type: "input" });
    assert.equal(store.getRoomInfo(lp, "Int<Evil>Room")?.color, "#22c55e");
    assert.equal(editorEl.querySelector("#edColorMode").dataset.mode, "custom");

    // 5. Clicking Reset restores default state & Esc closes editor
    editorEl.querySelector("#btnResetRoom").dispatchEvent({ type: "click" });
    assert.equal(store.getRoomInfo(lp, "Int<Evil>Room"), null);
    assert.equal(editorEl.querySelector("#edColorMode").dataset.mode, "default");

    calloutInput.dispatchEvent({ type: "keydown", key: "Escape" });
    assert.equal(closedCount, 1);
  });
});

test("renderSettingsPanel handles hex validation, shorthand commit, camera/visual callbacks, and NaN fallbacks", () => {
  withFakeDom(() => {
    const container = createFakeElement("div");
    const catChanges = [];
    const visChanges = [];
    const camChanges = [];
    let resetCalls = 0;

    renderSettingsPanel(
      container,
      {
        catColors: { S: "not-a-hex" },
        camSettings: { orbitSensitivity: "NaN", zoomSensitivity: null, invertOrbitY: true },
        visualSettings: { shadows: false },
      },
      {
        onCatColor: (k, hex) => catChanges.push([k, hex]),
        onResetColors: () => { resetCalls++; },
        onVisualSetting: (v) => visChanges.push(v),
        onCameraSetting: (c) => camChanges.push(c),
      }
    );

    // Invalid state color falls back to DEFAULT_CATEGORY_COLORS.S
    const startItem = container.querySelectorAll(".color-item")[0];
    const startHex = startItem.querySelector(".hex-input");
    assert.equal(startHex.value, DEFAULT_CATEGORY_COLORS.S);

    // Invalid hex marks .invalid on input and restores appliedHex on blur
    startHex.value = "#12";
    startHex.dispatchEvent({ type: "input" });
    assert.equal(startHex.classList.contains("invalid"), true);
    assert.equal(catChanges.length, 0);
    startHex.dispatchEvent({ type: "blur" });
    assert.equal(startHex.classList.contains("invalid"), false);
    assert.equal(startHex.value, DEFAULT_CATEGORY_COLORS.S);

    // 3-digit shorthand commits normalized 6-digit hex on blur (not mid-typing)
    startHex.value = "#abc";
    startHex.dispatchEvent({ type: "input" });
    assert.equal(catChanges.length, 0);
    startHex.dispatchEvent({ type: "blur" });
    assert.deepEqual(catChanges, [["S", "#aabbcc"]]);

    // Sliders & checkboxes fire callbacks with clean numeric/boolean values
    const rngOrbit = container.querySelector("#rngOrbitSens");
    assert.equal(rngOrbit.value, "1"); // NaN fell back to default 1.0
    rngOrbit.value = "1.6";
    rngOrbit.dispatchEvent({ type: "input" });
    assert.deepEqual(camChanges[0], { orbitSensitivity: 1.6 });

    const chkShadows = container.querySelector("#chkVisShadows");
    chkShadows.checked = true;
    chkShadows.dispatchEvent({ type: "change" });
    assert.deepEqual(visChanges, [{ shadows: true }]);

    container.querySelector("#btnResetColors").dispatchEvent({ type: "click" });
    assert.equal(resetCalls, 1);
  });
});
