import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { decodeCustomBase64, decodeLpCode, solveSpatialLayout } from "../src/lp-decoder.js";
import { buildOrthoViewProjectionMatrix, MapCanvasRenderer } from "../src/renderer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");

function readGzJson(filePath) {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf8"));
}

function createRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+-";

test("decodeLpCode & solveSpatialLayout fuzz (300 mutated/corrupted codes): never throws and never emits NaN geometry", () => {
  const rng = createRng(0xDEC0DE42);
  const navBounds = readGzJson(path.join(DATA_DIR, "nav-bounds.json.gz"));
  const getNavBounds = (pf) => (Object.prototype.hasOwnProperty.call(navBounds, pf) ? navBounds[pf] : null);

  const packs = {
    Zariman: readGzJson(path.join(DATA_DIR, "levels", "Zariman.json.gz")),
    TauFornax: readGzJson(path.join(DATA_DIR, "levels", "TauFornax.json.gz")),
    Grineer: readGzJson(path.join(DATA_DIR, "levels", "Grineer.json.gz")),
    Orokin: readGzJson(path.join(DATA_DIR, "levels", "Orokin.json.gz")),
    Duviri: readGzJson(path.join(DATA_DIR, "levels", "Duviri.json.gz")),
  };

  const seeds = [
    ["Zariman", "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival", "LHIY24AVdiCs6FQZsHnMRFgZUAyIQABAAAQBAA"],
    ["TauFornax", "/Lotus/Levels/Proc/TauFornax/CasinoToDocksNightWalk", "BBwvGxEoTLEEMAnoAJHkehoHlEAIABAAIBA"],
    ["Grineer", "/Lotus/Levels/Proc/Grineer/GrineerGalleonRescue", "coEIBFUrlXQSkywECJBBy2srkdFF8gAAQUIKEBlAgAIIAA"],
    ["Orokin", "/Lotus/Levels/Proc/Orokin/Quests/MoonQuestOrokinPortalOutpost", "AZGkhfHQBXAw8ORoUoRUgpsYc5jHA3I2kkiI"],
    ["Duviri", "/Lotus/Levels/Proc/Duviri/Quests/DuviriQuestM1Start", "Z0cJRhUOMDCJTVWtTrnGBP4YayBwbLwjTjYYa4igAAAAAA"],
  ];

  // Confirm all seed codes decode cleanly before mutation
  for (const [region, lp, code] of seeds) {
    const dec = decodeLpCode(code, lp, packs[region][lp]);
    assert.ok(dec.layout && !dec.error, `Seed ${lp} failed: ${dec.error}`);
  }

  let decodedCount = 0;
  let rejectedCount = 0;

  for (let i = 0; i < 300; i++) {
    const [region, lp, baseCode] = seeds[i % seeds.length];
    const levelDef = packs[region][lp];
    const mode = i % 6;
    let mutated = baseCode;

    if (mode === 0) {
      // Truncated prefix
      const cut = Math.floor(rng() * baseCode.length);
      mutated = baseCode.slice(0, cut);
    } else if (mode === 1) {
      // Random single or double character flip in valid base64 alphabet
      const chars = baseCode.split("");
      const flips = 1 + Math.floor(rng() * 3);
      for (let f = 0; f < flips; f++) {
        const pos = Math.floor(rng() * chars.length);
        chars[pos] = B64_ALPHA[Math.floor(rng() * B64_ALPHA.length)];
      }
      mutated = chars.join("");
    } else if (mode === 2) {
      // Trailing non-zero / random suffix bytes
      const extraLen = 1 + Math.floor(rng() * 8);
      let extra = "";
      for (let k = 0; k < extraLen; k++) extra += B64_ALPHA[Math.floor(rng() * B64_ALPHA.length)];
      mutated = baseCode + extra;
    } else if (mode === 3) {
      // Completely random valid base64 string of length 0..80
      const len = Math.floor(rng() * 80);
      let s = "";
      for (let k = 0; k < len; k++) s += B64_ALPHA[Math.floor(rng() * B64_ALPHA.length)];
      mutated = s;
    } else if (mode === 4) {
      // Invalid characters / whitespace / control chars
      mutated = `${baseCode.slice(0, 6)}!@#$${baseCode.slice(6)}`;
    } else {
      // Cross-level mismatch (valid code from another region fed to wrong levelDef)
      const other = seeds[(i + 1) % seeds.length];
      mutated = other[2];
    }

    // Must never throw on decodeCustomBase64 / decodeLpCode / solveSpatialLayout
    decodeCustomBase64(mutated);
    const dec = decodeLpCode(mutated, lp, levelDef);
    assert.ok(dec && typeof dec === "object", `Case ${i}: expected object result`);
    if (dec.error || !dec.layout) {
      rejectedCount++;
      continue;
    }

    const solved = solveSpatialLayout(dec.layout, levelDef, getNavBounds);
    assert.ok(solved && typeof solved === "object", `Case ${i}: solveSpatialLayout must return object`);
    if (solved.error || !solved.spatial) {
      rejectedCount++;
      continue;
    }

    decodedCount++;
    const sp = solved.spatial;
    for (const rm of sp.rooms) {
      assert.ok(rm.origin.every(Number.isFinite), `Case ${i}: non-finite room.origin`);
      assert.ok(rm.center.every(Number.isFinite), `Case ${i}: non-finite room.center`);
      assert.ok(rm.portalCenter.every(Number.isFinite), `Case ${i}: non-finite room.portalCenter`);
      assert.ok(rm.yRange.every(Number.isFinite), `Case ${i}: non-finite room.yRange`);
      assert.ok(rm.xform3d.every(Number.isFinite), `Case ${i}: non-finite room.xform3d`);
      assert.ok(Number.isFinite(rm.yawDeg), `Case ${i}: non-finite room.yawDeg`);
    }
    for (const d of sp.doors || []) {
      assert.ok(d.pos.every(Number.isFinite), `Case ${i}: non-finite door.pos`);
      assert.ok(d.tangentXZ.every(Number.isFinite), `Case ${i}: non-finite door.tangentXZ`);
      assert.ok(Number.isFinite(d.width), `Case ${i}: non-finite door.width`);
    }
    for (const c of sp.caps || []) {
      assert.ok(c.pos.every(Number.isFinite), `Case ${i}: non-finite cap.pos`);
    }
  }

  assert.ok(rejectedCount >= 200, `Expected majority of mutated codes rejected cleanly, got ${rejectedCount}`);
  assert.ok(decodedCount + rejectedCount === 300);
});

function createMock2DContext(drawLog) {
  return {
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "middle",
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "high",
    measureText: (txt) => ({ width: String(txt).length * 7 }),
    setTransform() {},
    save() {},
    restore() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    closePath() {},
    fill() {},
    stroke() {},
    clip() {},
    fillRect() {},
    fillText(txt) { drawLog.texts.push(txt); },
    createLinearGradient() { return { addColorStop() {} }; },
    drawImage(canvas, x, y, w, h) { drawLog.images.push({ canvas, x, y, w, h }); },
  };
}

function withRendererShim(fn) {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const drawLog = { texts: [], images: [] };
  const createdCanvases = [];

  const fakeCanvas = {
    width: 0,
    height: 0,
    style: {},
    parentElement: { clientWidth: 1000, clientHeight: 600, insertBefore() {} },
    getContext: () => null,
    addEventListener: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600 }),
  };

  try {
    globalThis.window = { innerWidth: 1000, innerHeight: 600, devicePixelRatio: 1 };
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    globalThis.document = {
      createElement: () => {
        const ctx = createMock2DContext(drawLog);
        const c = {
          width: 0,
          height: 0,
          style: {},
          className: "",
          setAttribute() {},
          getContext: (kind) => (kind === "2d" ? ctx : null),
        };
        createdCanvases.push(c);
        return c;
      },
    };

    const renderer = new MapCanvasRenderer(fakeCanvas);
    return fn({ renderer, drawLog, createdCanvases });
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
}

test("MapCanvasRenderer labelMode restricts Named to callouts/selection, caches HiDPI sprites, and aligns fallback quads to portalCenter Y", () => {
  withRendererShim(({ renderer, drawLog }) => {
    const spatial = {
      levelPath: "/Lotus/Levels/Proc/TauFornax/CasinoToDocksCascade",
      rooms: [
        { idx: 0, cat: "S", name: "HubSpawn", portalCenter: [0, 12.5, 0], rectXZ: [[-5, -5], [5, -5], [5, 5], [-5, 5]] },
        { idx: 1, cat: "I", name: "IntSkyGangway", portalCenter: [20, -8.25, 0], rectXZ: [[15, -5], [25, -5], [25, 5], [15, 5]] },
        { idx: 2, cat: "C", name: "ConBridge", portalCenter: [40, 3.0, 0], rectXZ: [[35, -5], [45, -5], [45, 5], [35, 5]] },
        { idx: 3, cat: "O", name: "LandmarkDocks", portalCenter: [60, 0, 0], rectXZ: [[55, -5], [65, -5], [65, 5], [55, 5]] },
      ],
      caps: [],
      doors: [],
      mainPathOrder: [0, 1, 2, 3],
    };
    const summary = {
      roomInfos: [
        null, // Spawn: no callout, no exos
        { callout: "", exos: 3, color: "#22c55e" }, // Exo + color only, NO callout!
        null, // Plain connector
        { callout: "Docks", exos: 7, color: null }, // Named callout
      ],
    };

    renderer.spatial = spatial;
    renderer.summary = summary;
    renderer.width = 1000;
    renderer.height = 600;
    const vp = buildOrthoViewProjectionMatrix([30, 0, 0], 0, 45, 1.0, 1000, 600);

    // 1. Regression (1cf6277): Named mode renders ONLY rooms with callouts (not unnamed Exo/colored rooms)
    renderer.options.labelMode = "named";
    renderer.selectedRoomIdx = null;
    drawLog.images.length = 0;
    drawLog.texts.length = 0;
    renderer._drawLabels(renderer.octx, vp.mvp, 1000, 600, 1.0);
    assert.equal(drawLog.images.length, 1, "Named mode should draw only the 1 room with a callout");
    assert.ok(drawLog.texts.includes("Docks"));
    assert.equal(drawLog.texts.includes("IntSkyGangway"), false);

    // Selecting an unnamed room shows its label even in Named mode
    renderer.selectedRoomIdx = 1;
    drawLog.images.length = 0;
    renderer._drawLabels(renderer.octx, vp.mvp, 1000, 600, 1.0);
    assert.equal(drawLog.images.length, 2, "Named mode should include selected unnamed room");

    // 2. All mode hides plain connectors at zoom < 1.8 and shows them at zoom >= 1.8
    renderer.options.labelMode = "all";
    renderer.selectedRoomIdx = null;
    drawLog.images.length = 0;
    renderer._drawLabels(renderer.octx, vp.mvp, 1000, 600, 1.0);
    assert.equal(drawLog.images.length, 3, "All mode at low zoom hides plain connector");

    drawLog.images.length = 0;
    renderer._drawLabels(renderer.octx, vp.mvp, 1000, 600, 2.0);
    assert.equal(drawLog.images.length, 4, "All mode at high zoom shows plain connector too");

    // 3. Regression (a12c897): HiDPI sprite cache reuses entries at same DPR and clears on DPR scale change
    const cacheSizeBefore = renderer._labelSpriteCache.size;
    assert.ok(cacheSizeBefore >= 4);
    const textsBefore = drawLog.texts.length;
    renderer._drawLabels(renderer.octx, vp.mvp, 1000, 600, 2.0);
    assert.equal(drawLog.texts.length, textsBefore, "Cached label sprites should not re-rasterize text on repeat draw");

    renderer.dpr = 3; // scale changes 2 -> 3
    renderer._drawLabels(renderer.octx, vp.mvp, 1000, 600, 2.0);
    assert.equal(renderer._labelSpriteScale, 3);
    assert.ok(drawLog.texts.length > textsBefore, "DPR scale change must invalidate and re-rasterize sprites");

    // 4. Regression (ee6f188): Fallback room geometry aligns Y to portalCenter[1] (not 0) and marks isFallback
    renderer.setLayout(spatial, summary, new Map());
    const fbItems = renderer.sceneItems.filter((it) => !it.isCap);
    assert.equal(fbItems.length, 4);
    assert.equal(fbItems[0].isFallback, true);
    assert.equal(fbItems[0]._fbY, 12.5);
    assert.equal(fbItems[1]._fbY, -8.25);
    assert.equal(fbItems[2]._fbY, 3.0);
    assert.equal(renderer.gpuMeshes.get("r:0")?.meanY, 12.5);
    assert.equal(renderer.gpuMeshes.get("r:1")?.meanY, -8.25);
    assert.equal(renderer.gpuMeshes.get("r:0")?.isFallback, true);
  });
});
