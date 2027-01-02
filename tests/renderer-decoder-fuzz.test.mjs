import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { decodeCustomBase64, decodeLpCode, solveSpatialLayout } from "../src/lp-decoder.js";
import { buildOrthoViewProjectionMatrix, computeCameraBasis, computeTightCameraFit, MapCanvasRenderer, projectPoint3D } from "../src/renderer.js";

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
    arc() {},
    closePath() {},
    fill() {},
    stroke() {},
    clip() {},
    fillRect() {},
    strokeText() {},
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

    // 4. Regression (a12c897 / b1c02b3): labels preserve exact sub-pixel coordinates during camera motion
    //    (never integer-snapped via Math.round, which causes 1px stair-step jitter while zooming/orbiting)
    //    and hover state never changes label sprite dimensions.
    renderer.options.labelMode = "named";
    renderer.selectedRoomIdx = null;
    renderer.hoveredHit = null;
    const fractionalPositions = [];
    for (let step = 0; step < 5; step++) {
      const vpStep = buildOrthoViewProjectionMatrix([30 + step * 0.17, 0, 0], step * 0.31, 44.5, 1.37 + step * 0.03, 1000, 600);
      drawLog.images.length = 0;
      renderer._drawLabels(renderer.octx, vpStep.mvp, 1000, 600, vpStep.zoom);
      assert.equal(drawLog.images.length, 1);
      const img = drawLog.images[0];
      const expected = projectPoint3D(60, 0, 0, vpStep.mvp, 1000, 600);
      assert.ok(Math.abs(img.x - (expected[0] - img.w * 0.5)) < 1e-6, `Label X snapped/drifted: got ${img.x}, expected ${expected[0] - img.w * 0.5}`);
      assert.ok(Math.abs(img.y - (expected[1] - img.h * 0.5)) < 1e-6, `Label Y snapped/drifted: got ${img.y}, expected ${expected[1] - img.h * 0.5}`);
      fractionalPositions.push({ x: img.x, y: img.y, w: img.w, h: img.h });
    }
    assert.ok(
      fractionalPositions.some((p) => Math.abs(p.x - Math.round(p.x)) > 1e-3 || Math.abs(p.y - Math.round(p.y)) > 1e-3),
      "Sub-pixel camera sweep must emit non-integer drawImage coordinates"
    );

    const idleW = fractionalPositions[0].w;
    const idleH = fractionalPositions[0].h;
    renderer.hoveredHit = { kind: "room", idx: 3 };
    drawLog.images.length = 0;
    renderer._drawLabels(renderer.octx, vp.mvp, 1000, 600, 1.0);
    assert.equal(drawLog.images[0].w, idleW, "Hovering a room must not resize its label width");
    assert.equal(drawLog.images[0].h, idleH, "Hovering a room must not resize its label height");
    renderer.hoveredHit = null;

    // 5. Regression (ee6f188): Fallback room geometry aligns Y to portalCenter[1] (not 0) and marks isFallback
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

    // 6. Regression: Camera zoom settle must decay monotonically with zero final-frame snap
    renderer.width = 1440;
    renderer.height = 900;
    renderer.glDpr = 2;
    renderer.cam = { tx: 0, ty: 0, tz: 0, yaw: 35, pitch: 44, zoom: 2.0 };
    renderer.goal = { ...renderer.cam };
    renderer.lastFrameMs = 0;
    renderer._zoomAtScreen(180, 150, 1.35, false);

    const dtMs = 1000 / 144;
    let nowMs = 1000;
    let prevStepPhysPx = Infinity;
    let lastStepPhysPx = 0;
    let steps = 0;
    const maxPhysDim = Math.max(renderer.width, renderer.height) * renderer.glDpr;
    while (steps < 500) {
      const prevZoom = renderer.cam.zoom;
      const needMore = renderer._stepCamera(nowMs);
      const stepPhysPx = Math.abs(Math.log(renderer.cam.zoom) - Math.log(prevZoom)) * maxPhysDim;
      if (steps > 20) {
        assert.ok(
          stepPhysPx <= prevStepPhysPx + 1e-6,
          `Zoom deceleration spiked on frame ${steps}: ${stepPhysPx.toFixed(4)}px > prev ${prevStepPhysPx.toFixed(4)}px`
        );
      }
      prevStepPhysPx = stepPhysPx;
      lastStepPhysPx = stepPhysPx;
      nowMs += dtMs;
      steps++;
      if (!needMore) break;
    }
    assert.ok(steps < 500, "Wheel zoom spring must settle cleanly within 500 frames");
    assert.ok(lastStepPhysPx < 0.05, `Final settled frame moved ${lastStepPhysPx.toFixed(4)} physical px (expected < 0.05)`);
    assert.equal(renderer.cam.zoom, renderer.goal.zoom, "Settled wheel zoom should align goal to cam without snapping");
  });
});

test("computeTightCameraFit tightens diagonal framing and avoids top-left HUD obstacle on wide & narrow viewports", () => {
  const b = computeCameraBasis(35, 44);

  // Diagonal 3-room layout: global AABB is 200x200, but actual rooms form a slim diagonal strip
  const diagRooms = [
    [-100, -2, -100, -60, 4, -60],
    [-20, -2, -20, 20, 4, 20],
    [60, -2, 60, 100, 4, 100],
  ];
  const fitNoHud = computeTightCameraFit(diagRooms, b, 1440, 900, null);
  assert.ok(fitNoHud && Number.isFinite(fitNoHud.zoom));

  // Verify every room corner projects cleanly inside the viewport
  const vpNoHud = buildOrthoViewProjectionMatrix([fitNoHud.tx, fitNoHud.ty, fitNoHud.tz], 35, 44, fitNoHud.zoom, 1440, 900);
  for (const box of diagRooms) {
    for (const x of [box[0], box[3]]) {
      for (const y of [box[1], box[4]]) {
        for (const z of [box[2], box[5]]) {
          const p = projectPoint3D(x, y, z, vpNoHud.mvp, 1440, 900);
          assert.ok(p[0] >= 20 && p[0] <= 1420, `Projected X out of bounds: ${p[0]}`);
          assert.ok(p[1] >= 20 && p[1] <= 880, `Projected Y out of bounds: ${p[1]}`);
        }
      }
    }
  }

  // Dense square layout that would overlap a top-left HUD card when centered
  const denseRooms = [
    [-100, 0, -100, -20, 4, -20],
    [20, 0, -100, 100, 4, -20],
    [-100, 0, 20, -20, 4, 100],
    [20, 0, 20, 100, 4, 100],
  ];
  const hudWide = { left: 16, top: 16, right: 320, bottom: 260 };
  const fitWide = computeTightCameraFit(denseRooms, computeCameraBasis(0, 90), 1440, 900, hudWide);
  const vpWide = buildOrthoViewProjectionMatrix([fitWide.tx, fitWide.ty, fitWide.tz], 0, 90, fitWide.zoom, 1440, 900);
  for (const box of denseRooms) {
    const pMin = projectPoint3D(box[0], box[1], box[5], vpWide.mvp, 1440, 900);
    const pMax = projectPoint3D(box[3], box[4], box[2], vpWide.mvp, 1440, 900);
    const sx0 = Math.min(pMin[0], pMax[0]), sx1 = Math.max(pMin[0], pMax[0]);
    const sy0 = Math.min(pMin[1], pMax[1]), sy1 = Math.max(pMin[1], pMax[1]);
    const overlaps = sx1 > hudWide.left && sx0 < hudWide.right && sy1 > hudWide.top && sy0 < hudWide.bottom;
    assert.equal(overlaps, false, `Room should not overlap top-left HUD on wide viewport`);
  }

  // Narrow portrait viewport (768x900) shifts below the HUD cleanly
  const hudNarrow = { left: 12, top: 12, right: 340, bottom: 260 };
  const fitNarrow = computeTightCameraFit(denseRooms, computeCameraBasis(0, 90), 768, 900, hudNarrow);
  const vpNarrow = buildOrthoViewProjectionMatrix([fitNarrow.tx, fitNarrow.ty, fitNarrow.tz], 0, 90, fitNarrow.zoom, 768, 900);
  for (const box of denseRooms) {
    const pMin = projectPoint3D(box[0], box[1], box[5], vpNarrow.mvp, 768, 900);
    const pMax = projectPoint3D(box[3], box[4], box[2], vpNarrow.mvp, 768, 900);
    const sx0 = Math.min(pMin[0], pMax[0]), sx1 = Math.max(pMin[0], pMax[0]);
    const sy0 = Math.min(pMin[1], pMax[1]), sy1 = Math.max(pMin[1], pMax[1]);
    const overlaps = sx1 > hudNarrow.left && sx0 < hudNarrow.right && sy1 > hudNarrow.top && sy0 < hudNarrow.bottom;
    assert.equal(overlaps, false, `Room should not overlap top-left HUD on narrow viewport`);
  }
});
