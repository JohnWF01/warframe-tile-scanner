/**
 * Hardware-accelerated 3D WebGL2 Orthographic CAD renderer.
 * Features:
 * - True 3D Orthographic rendering with 24-bit hardware Z-buffer & MSAA (zero distortion, zero clipping)
 * - Shaded walkable floor meshes (slope/ramp lighting + multi-tier height contrast)
 * - Crisp 3D architectural border outlines + dark slab underside rims
 * - Procedural anti-aliased GPU reference floor grid with smooth radial fade
 * - Ground-locked horizontal XZ pan (never drifts off-floor) + free vertical pan in side view
 * - Zero-jump center-ray auto-pivot turntable orbit across full -90°..+90° vertical range
 * - Exact Möller-Trumbore 3D orthographic ray-triangle picking at any camera angle
 * - Synced HiDPI 2D overlay canvas for razor-sharp room labels, doors, & Exolizers
 */

import { hexToRgba, normalizeHexColor } from "./room-labels.js";

const DEG_TO_RAD = Math.PI / 180;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 32;
const Z_HALF = 2500;
const TOP_PITCH = 90;
const MIN_PITCH = -90;
const GROUND_PAN_MIN_PITCH = 20;
const ZOOM_SPRING_OMEGA = 19;       // Critically damped log-zoom frequency (rad/s): C1 silky, zero overshoot
const ZOOM_ANCHOR_DEADZONE_PX = 32; // Absorbs human hand micro-shakes while rolling the scroll wheel
const ZOOM_GESTURE_HOLD_MS = 450;   // Keeps the same anchor across brief pauses when scrolling in & out
const ZOOM_HOVER_SUPPRESS_MS = 160; // Prevents 1000Hz micro-shake hover raycasts & tooltip flicker mid-scroll

export const DEFAULT_CAMERA_SETTINGS = {
  orbitSensitivity: 1.0,
  zoomSensitivity: 1.0,
  invertOrbitY: false,
};

export const DEFAULT_VISUAL_SETTINGS = {
  shadows: true, // Baked overhead GPU drop shadows from upper decks onto lower floors
};

const SLAB_DEPTH = 1.45;
const SHADOW_SIZE = 1024;
const MAX_BATCH_ITEMS = 1024;
// Slightly angled overhead sun (~24° off vertical) so overhanging decks cast unmistakable height-offset shadows
const SUN_LEN = Math.hypot(0.28, 0.91, 0.31);
const SUN_DIR = [0.28 / SUN_LEN, 0.91 / SUN_LEN, 0.31 / SUN_LEN];

export const DEFAULT_CATEGORY_COLORS = {
  // Architectural gouache / technical drafting palette on warm drafting paper
  S: "#62a37a",       // Drafting sage-emerald
  E: "#d89044",       // Drafting warm ochre
  DEFAULT: "#7ea3b8", // Drafting steel-cerulean
  // Connectors: neutral architectural drafting stone (pops cleanly off cream paper)
  C: "#c0b9a9",
  // Rare/unique rooms
  O: "#c29364",       // Drafting terracotta-tan
  B: "#c8463a",       // Technical crimson
  D: "#998eb5",       // Muted drafting lavender
  EXO: "#17a598",     // Crisp architectural teal-jade
  DOOR: "#faf6ec",    // Crisp ivory diamond with technical ink outline
};

// Curated architectural gouache washes for distinct named landmark rooms
// (used only when no custom room color or custom DEFAULT category color is set)
const ARCH_ROOM_WASHES = [
  "#8fb6ae", // Celadon sage-teal (e.g. Park)
  "#789eb8", // Drafting steel-blue (e.g. Brig)
  "#c09366", // Warm terracotta-tan (e.g. Amphi)
  "#8c99b5", // Muted drafting indigo
  "#a6ae84", // Dusty sage-ochre
];

const ARCH_ROOM_PRESETS = {
  IntPark: "#8fb6ae",
  IntParkB: "#8fb6ae",
  IntParkC: "#8fb6ae",
  IntCellBlockA: "#789eb8",
  IntAmphitheatre: "#c09366",
  IntShuttleBay: "#789eb8",
  IntSchool: "#c09366",
  IntHydroponics: "#8fb6ae",
  IntCargoBay: "#a6ae84",
  IntLivingQuarters: "#8c99b5",
  IntIndoctrinationHall: "#c09366",
  IntMelicaLab: "#8c99b5",
  IntLunaroCourt: "#789eb8",
};

const CATEGORY_COLORS = {
  S: { stroke: "#62a37a", fill: "rgba(98, 163, 122, 0.28)", badge: "#62a37a" },
  E: { stroke: "#d89044", fill: "rgba(216, 144, 68, 0.28)", badge: "#d89044" },
  O: { stroke: "#c29364", fill: "rgba(194, 147, 100, 0.28)", badge: "#c29364" },
  B: { stroke: "#c8463a", fill: "rgba(200, 70, 58, 0.28)", badge: "#c8463a" },
  C: { stroke: "#c0b9a9", fill: "rgba(192, 185, 169, 0.24)", badge: "#8c8577" },
  L: { stroke: "#c0b9a9", fill: "rgba(192, 185, 169, 0.24)", badge: "#8c8577" },
  Lg: { stroke: "#c0b9a9", fill: "rgba(192, 185, 169, 0.24)", badge: "#8c8577" },
  D: { stroke: "#998eb5", fill: "rgba(153, 142, 181, 0.26)", badge: "#998eb5" },
  DEFAULT: { stroke: "#7ea3b8", fill: "rgba(126, 163, 184, 0.24)", badge: "#7ea3b8" },
  EXO: { stroke: "#17a598", fill: "rgba(23, 165, 152, 0.34)", badge: "#17a598" },
  DOOR: { stroke: "#faf6ec", fill: "rgba(250, 246, 236, 0.96)", badge: "#faf6ec" },
};

const CATEGORY_TINT = {
  S: 0.86,
  E: 0.88,
  O: 0.84,
  B: 0.84,
  D: 0.72,
  DEFAULT: 0.78,
  C: 0.20,
  L: 0.20,
  Lg: 0.20,
};

export function getCategoryColor(cat) {
  return (CATEGORY_COLORS[cat] || CATEGORY_COLORS.DEFAULT).stroke;
}

export function applyCategoryColors(customColors = {}) {
  const get = (k) => (customColors && normalizeHexColor(customColors[k])) || DEFAULT_CATEGORY_COLORS[k];
  for (const key of ["S", "E", "O", "B"]) {
    const hex = get(key);
    CATEGORY_COLORS[key] = { stroke: hex, fill: hexToRgba(hex, 0.14), badge: hex };
  }
  const connHex = get("C");
  const connStyle = { stroke: connHex, fill: hexToRgba(connHex, 0.08), badge: connHex };
  CATEGORY_COLORS.C = connStyle;
  CATEGORY_COLORS.L = connStyle;
  CATEGORY_COLORS.Lg = connStyle;

  const deadHex = get("D");
  CATEGORY_COLORS.D = { stroke: deadHex, fill: hexToRgba(deadHex, 0.12), badge: deadHex };

  const defHex = get("DEFAULT");
  CATEGORY_COLORS.DEFAULT = { stroke: defHex, fill: hexToRgba(defHex, 0.10), badge: defHex };

  const exoHex = get("EXO");
  CATEGORY_COLORS.EXO = { stroke: exoHex, fill: hexToRgba(exoHex, 0.34), badge: exoHex };

  const doorHex = get("DOOR");
  CATEGORY_COLORS.DOOR = { stroke: doorHex, fill: hexToRgba(doorHex, 0.85), badge: doorHex };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function hexToRgb01(hex) {
  const clean = String(hex || "").replace("#", "");
  if (clean.length !== 6) return [0.58, 0.64, 0.72];
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)
    ? [r, g, b]
    : [0.58, 0.64, 0.72];
}

/**
 * Orthonormal 3D camera basis for any yaw and pitch (-90..+90 deg).
 * - right: screen +X
 * - up:    screen +Y (world +Y when pitch = 0)
 * - fwd:   points from target toward the camera
 */
export function computeCameraBasis(yawDeg, pitchDeg) {
  const yaw = yawDeg * DEG_TO_RAD;
  const pitch = pitchDeg * DEG_TO_RAD;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  return {
    rx: cy,
    ry: 0,
    rz: sy,
    ux: -sy * sp,
    uy: cp,
    uz: cy * sp,
    fx: sy * cp,
    fy: sp,
    fz: -cy * cp,
  };
}

/**
 * Shortest signed angular delta from `fromDeg` to `toDeg` in (-180, 180].
 */
export function wrapAngleDelta(fromDeg, toDeg) {
  let d = ((toDeg - fromDeg) % 360 + 540) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

/**
 * Builds column-major WebGL 4x4 Orthographic View-Projection matrix centered on `target`.
 * `zoom` is CSS pixels per world meter. Larger dot(p - target, fwd) = closer to viewer (smaller ndcZ).
 */
export function buildOrthoViewProjectionMatrix(target, yawDeg, pitchDeg, zoom, width, height, zHalf = Z_HALF) {
  const b = computeCameraBasis(yawDeg, pitchDeg);
  const tx = target[0], ty = target[1], tz = target[2];
  const halfDepth = Math.max(Z_HALF, Number.isFinite(zHalf) ? zHalf : Z_HALF);

  const sx = (2 * zoom) / Math.max(1, width);
  const sy = (2 * zoom) / Math.max(1, height);
  const sz = -1 / halfDepth;

  const dotR = -(b.rx * tx + b.ry * ty + b.rz * tz);
  const dotU = -(b.ux * tx + b.uy * ty + b.uz * tz);
  const dotF = -(b.fx * tx + b.fy * ty + b.fz * tz);

  const mvp = new Float32Array(16);
  mvp[0] = sx * b.rx;
  mvp[1] = sy * b.ux;
  mvp[2] = sz * b.fx;
  mvp[3] = 0;

  mvp[4] = sx * b.ry;
  mvp[5] = sy * b.uy;
  mvp[6] = sz * b.fy;
  mvp[7] = 0;

  mvp[8] = sx * b.rz;
  mvp[9] = sy * b.uz;
  mvp[10] = sz * b.fz;
  mvp[11] = 0;

  mvp[12] = sx * dotR;
  mvp[13] = sy * dotU;
  mvp[14] = sz * dotF;
  mvp[15] = 1;

  return {
    mvp,
    basis: b,
    viewDir: [b.fx, b.fy, b.fz],
    target: [tx, ty, tz],
    zoom,
    zHalf: halfDepth,
  };
}

/**
 * Computes tight camera-space orthographic framing for a set of per-room 3D bounding boxes
 * while avoiding overlap with an optional top-left HUD obstacle rect (e.g. #breakdownHud).
 * Pure function exported for direct unit testing.
 */
export function computeTightCameraFit(roomBoxes3D, basis, width, height, hudRect = null) {
  if (!roomBoxes3D || roomBoxes3D.length === 0 || width <= 0 || height <= 0) return null;

  const b = basis;
  let minR = Infinity, maxR = -Infinity;
  let minU = Infinity, maxU = -Infinity;
  let minF = Infinity, maxF = -Infinity;
  const projRooms = [];

  for (let i = 0; i < roomBoxes3D.length; i++) {
    const box = roomBoxes3D[i];
    let rMin = Infinity, rMax = -Infinity;
    let uMin = Infinity, uMax = -Infinity;
    const xs = [box[0], box[3]];
    const ys = [box[1], box[4]];
    const zs = [box[2], box[5]];
    for (let xi = 0; xi < 2; xi++) {
      const x = xs[xi];
      for (let yi = 0; yi < 2; yi++) {
        const y = ys[yi];
        for (let zi = 0; zi < 2; zi++) {
          const z = zs[zi];
          const r = x * b.rx + y * b.ry + z * b.rz;
          const u = x * b.ux + y * b.uy + z * b.uz;
          const f = x * b.fx + y * b.fy + z * b.fz;
          if (r < rMin) rMin = r;
          if (r > rMax) rMax = r;
          if (u < uMin) uMin = u;
          if (u > uMax) uMax = u;
          if (f < minF) minF = f;
          if (f > maxF) maxF = f;
        }
      }
    }
    if (rMin < minR) minR = rMin;
    if (rMax > maxR) maxR = rMax;
    if (uMin < minU) minU = uMin;
    if (uMax > maxU) maxU = uMax;
    projRooms.push({ rMin, rMax, uMin, uMax });
  }

  if (!Number.isFinite(minR)) return null;

  const spanR = Math.max(20, maxR - minR);
  const spanU = Math.max(20, maxU - minU);
  const midR = (minR + maxR) * 0.5;
  const midU = (minU + maxU) * 0.5;
  const midF = (minF + maxF) * 0.5;

  const padX = Math.min(52, Math.max(28, width * 0.04));
  const padTop = Math.min(52, Math.max(28, height * 0.05));
  const padBottom = Math.min(64, Math.max(36, height * 0.07));
  const fullLeft = padX;
  const fullRight = Math.max(fullLeft + 120, width - padX);
  const fullTop = padTop;
  const fullBottom = Math.max(fullTop + 120, height - padBottom);

  const fitBox = (left, top, right, bottom) => {
    const bw = Math.max(120, right - left);
    const bh = Math.max(120, bottom - top);
    const zoom = clamp(Math.min(bw / spanR, bh / spanU), MIN_ZOOM, 12);
    return { zoom, cx: (left + right) * 0.5, cy: (top + bottom) * 0.5 };
  };

  const centered = fitBox(fullLeft, fullTop, fullRight, fullBottom);

  let best = centered;
  if (hudRect && hudRect.right > hudRect.left && hudRect.bottom > hudRect.top) {
    const hLeft = Math.max(0, hudRect.left - 12);
    const hTop = Math.max(0, hudRect.top - 12);
    const hRight = hudRect.right + 18;
    const hBottom = hudRect.bottom + 18;

    const overlapsHud = (cand) => {
      for (let i = 0; i < projRooms.length; i++) {
        const rm = projRooms[i];
        const sx0 = cand.cx + (rm.rMin - midR) * cand.zoom;
        const sx1 = cand.cx + (rm.rMax - midR) * cand.zoom;
        const sy0 = cand.cy - (rm.uMax - midU) * cand.zoom;
        const sy1 = cand.cy - (rm.uMin - midU) * cand.zoom;
        if (sx1 > hLeft && sx0 < hRight && sy1 > hTop && sy0 < hBottom) return true;
      }
      return false;
    };

    if (overlapsHud(centered)) {
      const candidates = [];

      // 1. Minimal horizontal nudge right at full centered zoom (if right-side slack exists)
      let reqShiftX = 0;
      let reqShiftY = 0;
      for (let i = 0; i < projRooms.length; i++) {
        const rm = projRooms[i];
        const sx0 = centered.cx + (rm.rMin - midR) * centered.zoom;
        const sx1 = centered.cx + (rm.rMax - midR) * centered.zoom;
        const sy0 = centered.cy - (rm.uMax - midU) * centered.zoom;
        const sy1 = centered.cy - (rm.uMin - midU) * centered.zoom;
        if (sx1 > hLeft && sx0 < hRight && sy1 > hTop && sy0 < hBottom) {
          reqShiftX = Math.max(reqShiftX, hRight - sx0);
          reqShiftY = Math.max(reqShiftY, hBottom - sy0);
        }
      }
      const slackRight = fullRight - (centered.cx + (maxR - midR) * centered.zoom);
      if (reqShiftX > 0 && reqShiftX <= slackRight) {
        const nudgedR = { zoom: centered.zoom, cx: centered.cx + reqShiftX, cy: centered.cy };
        if (!overlapsHud(nudgedR)) candidates.push(nudgedR);
      }
      const slackBottom = fullBottom - (centered.cy - (minU - midU) * centered.zoom);
      if (reqShiftY > 0 && reqShiftY <= slackBottom) {
        const nudgedD = { zoom: centered.zoom, cx: centered.cx, cy: centered.cy + reqShiftY };
        if (!overlapsHud(nudgedD)) candidates.push(nudgedD);
      }

      // 2. Fit cleanly in safe box to the right of HUD (wide screens)
      if (fullRight - hRight >= 180) {
        candidates.push(fitBox(hRight, fullTop, fullRight, fullBottom));
      }
      // 3. Fit cleanly in safe box below HUD (narrow / portrait screens)
      if (fullBottom - hBottom >= 180) {
        candidates.push(fitBox(fullLeft, hBottom, fullRight, fullBottom));
      }

      if (candidates.length > 0) {
        // Prefer largest zoom; break ties by smallest displacement from screen center
        const scx = width * 0.5;
        const scy = height * 0.5;
        candidates.sort((a, c) => {
          if (Math.abs(c.zoom - a.zoom) > 1e-4) return c.zoom - a.zoom;
          return Math.hypot(a.cx - scx, a.cy - scy) - Math.hypot(c.cx - scx, c.cy - scy);
        });
        best = candidates[0];
      }
    }
  }

  const desiredR = midR - (best.cx - width * 0.5) / best.zoom;
  const desiredU = midU + (best.cy - height * 0.5) / best.zoom;
  return {
    tx: desiredR * b.rx + desiredU * b.ux + midF * b.fx,
    ty: desiredR * b.ry + desiredU * b.uy + midF * b.fy,
    tz: desiredR * b.rz + desiredU * b.uz + midF * b.fz,
    zoom: best.zoom,
  };
}

/**
 * Projects a 3D world point through a column-major WebGL MVP matrix into CSS screen pixels.
 * Returns [sx, sy, clipW, ndcZ]. `clipW <= 0` means behind camera.
 */
export function projectPoint3D(x, y, z, mvp, width, height) {
  const cx = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
  const cy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
  const cz = mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14];
  const cw = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
  if (cw <= 1e-4) return [NaN, NaN, cw, 2];
  const invW = 1 / cw;
  const ndcX = cx * invW;
  const ndcY = cy * invW;
  const ndcZ = cz * invW;
  return [
    (ndcX * 0.5 + 0.5) * width,
    (0.5 - ndcY * 0.5) * height,
    cw,
    ndcZ,
  ];
}

function transformNavVertex(lx, ly, lz, m) {
  return [
    lx * m[0] + ly * m[4] + lz * m[8] + m[12],
    lx * m[1] + ly * m[5] + lz * m[9] + m[13],
    lx * m[2] + ly * m[6] + lz * m[10] + m[14],
  ];
}

function polygonAreaXZ(loop, wx, wz) {
  let area = 0;
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % n];
    area += wx[a] * wz[b] - wx[b] * wz[a];
  }
  return Math.abs(area) * 0.5;
}

function simplifyLoop(loop, wx, wy, wz, minDistSq) {
  if (loop.length <= 4) return loop;
  const out = [loop[0]];
  let prev = loop[0];
  for (let i = 1; i < loop.length - 1; i++) {
    const cur = loop[i];
    const dx = wx[cur] - wx[prev];
    const dy = wy[cur] - wy[prev];
    const dz = wz[cur] - wz[prev];
    if (dx * dx + dy * dy + dz * dz >= minDistSq) {
      out.push(cur);
      prev = cur;
    }
  }
  out.push(loop[loop.length - 1]);
  return out.length >= 3 ? out : loop;
}

function buildLineVertices(loops, wx, wy, wz) {
  let segCount = 0;
  for (let i = 0; i < loops.length; i++) {
    const n = loops[i].length;
    if (n >= 2) segCount += n - 1;
  }
  const out = new Float32Array(segCount * 6);
  let ptr = 0;
  for (let i = 0; i < loops.length; i++) {
    const loop = loops[i];
    const n = loop.length;
    if (n < 2) continue;
    for (let k = 0; k < n - 1; k++) {
      const a = loop[k];
      const b = loop[k + 1];
      out[ptr++] = wx[a];
      out[ptr++] = wy[a];
      out[ptr++] = wz[a];
      out[ptr++] = wx[b];
      out[ptr++] = wy[b];
      out[ptr++] = wz[b];
    }
  }
  return out;
}

/**
 * Extrudes true topological open boundary edges (count === 1 across the kept triangles)
 * downward by `depth` meters with mathematically guaranteed outward-facing normals.
 * Encodes `bottomFrac` (0 at top, 1 at bottom) in `normal.y` for smooth slab AO in shader,
 * and also emits the matching bottom rim line segments for crisp dark underside separation.
 */
function buildTopologicalSlabGeometry(triIndices, wx, wy, wz, depth = SLAB_DEPTH, triCentroidsXZ = null) {
  const edgeMap = new Map();
  const addEdge = (u, v, ox, oz) => {
    const a = u < v ? u : v;
    const b = u < v ? v : u;
    const key = a * 1048576 + b;
    const cur = edgeMap.get(key);
    if (!cur) {
      edgeMap.set(key, { u, v, ox, oz, count: 1 });
    } else {
      cur.count++;
    }
  };

  for (let i = 0, ti = 0; i < triIndices.length; i += 3, ti += 2) {
    const a = triIndices[i], b = triIndices[i + 1], c = triIndices[i + 2];
    const area2 = Math.abs(
      (wx[b] - wx[a]) * (wz[c] - wz[a]) - (wz[b] - wz[a]) * (wx[c] - wx[a])
    );
    if (area2 > 1e-4 || !triCentroidsXZ) {
      addEdge(a, b, wx[c], wz[c]);
      addEdge(b, c, wx[a], wz[a]);
      addEdge(c, a, wx[b], wz[b]);
    } else {
      // Collinear fan triangle: use parent polygon centroid so outward slab normal never flips
      const cx = triCentroidsXZ[ti];
      const cz = triCentroidsXZ[ti + 1];
      addEdge(a, b, cx, cz);
      addEdge(b, c, cx, cz);
      addEdge(c, a, cx, cz);
    }
  }

  let segCount = 0;
  for (const e of edgeMap.values()) {
    if (e.count === 1) segCount++;
  }
  if (segCount === 0) {
    return { slabVerts: new Float32Array(0), rimLines: new Float32Array(0) };
  }

  const out = new Float32Array(segCount * 36);
  const rim = new Float32Array(segCount * 6);
  let ptr = 0;
  let rPtr = 0;
  for (const e of edgeMap.values()) {
    if (e.count !== 1) continue;
    const x0 = wx[e.u], y0 = wy[e.u], z0 = wz[e.u];
    const x1 = wx[e.v], y1 = wy[e.v], z1 = wz[e.v];
    const ex = x1 - x0;
    const ez = z1 - z0;
    const len = Math.hypot(ex, ez);
    if (len < 0.04) continue;

    let nx = ez / len;
    let nz = -ex / len;
    // Flip normal if it points toward the interior reference point (opposite vertex or polygon centroid)
    const ix = e.ox - (x0 + x1) * 0.5;
    const iz = e.oz - (z0 + z1) * 0.5;
    if (nx * ix + nz * iz > 0) {
      nx = -nx;
      nz = -nz;
    }

    const y0b = y0 - depth;
    const y1b = y1 - depth;

    // Tri 1: top0, top1, bot1 (normal.y stores bottomFrac: 0 = top, 1 = bottom)
    out[ptr++] = x0; out[ptr++] = y0;  out[ptr++] = z0;  out[ptr++] = nx; out[ptr++] = 0; out[ptr++] = nz;
    out[ptr++] = x1; out[ptr++] = y1;  out[ptr++] = z1;  out[ptr++] = nx; out[ptr++] = 0; out[ptr++] = nz;
    out[ptr++] = x1; out[ptr++] = y1b; out[ptr++] = z1;  out[ptr++] = nx; out[ptr++] = 1; out[ptr++] = nz;
    // Tri 2: top0, bot1, bot0
    out[ptr++] = x0; out[ptr++] = y0;  out[ptr++] = z0;  out[ptr++] = nx; out[ptr++] = 0; out[ptr++] = nz;
    out[ptr++] = x1; out[ptr++] = y1b; out[ptr++] = z1;  out[ptr++] = nx; out[ptr++] = 1; out[ptr++] = nz;
    out[ptr++] = x0; out[ptr++] = y0b; out[ptr++] = z0;  out[ptr++] = nx; out[ptr++] = 1; out[ptr++] = nz;

    // Underside bottom rim edge for crisp dark separation over lower floors
    rim[rPtr++] = x0; rim[rPtr++] = y0b; rim[rPtr++] = z0;
    rim[rPtr++] = x1; rim[rPtr++] = y1b; rim[rPtr++] = z1;
  }

  return {
    slabVerts: ptr === out.length ? out : out.subarray(0, ptr),
    rimLines: rPtr === rim.length ? rim : rim.subarray(0, rPtr),
  };
}

/**
 * Builds world-space 3D triangle meshes (clean vs raw), crisp 3D border lines,
 * exact topological floor slab skirts, 3D AABB, and compact picking arrays for a tile navmesh.
 *
 * "Clean" removes small disconnected prop/crate floor islands (< min(8 m², 25% of largest island))
 * and tiny border/cutout loops (< 8 m²) without altering any shader or color behavior.
 */
export function buildWorldMesh(nav, xform3d, mode = "both") {
  const wantClean = mode !== "raw";
  const wantRaw = mode !== "clean";
  const v = nav.v || [];
  const nv = Math.floor(v.length / 2);
  const vy = nav.vy;
  const hasVy = Array.isArray(vy) && vy.length === nv;

  const wx = new Float32Array(nv);
  const wy = new Float32Array(nv);
  const wz = new Float32Array(nv);

  let sumX = 0, sumY = 0, sumZ = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (let i = 0; i < nv; i++) {
    const lx = v[i * 2];
    const lz = v[i * 2 + 1];
    const ly = hasVy ? vy[i] : 0;
    const p = transformNavVertex(lx, ly, lz, xform3d);
    const x = p[0], y = p[1], z = p[2];
    wx[i] = x;
    wy[i] = y;
    wz[i] = z;
    sumX += x;
    sumY += y;
    sumZ += z;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  // Supports both zero-copy raw packed format (flat `t` + optional `px`) and expanded `p`
  const hasLegacyP = Array.isArray(nav.p);
  const flatTris = !hasLegacyP && Array.isArray(nav.t) ? nav.t : null;
  const flatTriEnd = flatTris ? flatTris.length - (flatTris.length % 3) : 0;
  const polys = hasLegacyP ? nav.p : (Array.isArray(nav.px) ? nav.px : []);

  let triCount = flatTriEnd / 3;
  let ufParent = null;
  let ufFind = null;
  let compArea = null;
  let cleanIslandThresh = 0;

  if (wantClean) {
    // Union-Find connected floor islands so Clean mode cleanly culls tiny prop/crate/railing scraps
    ufParent = new Int32Array(nv);
    for (let i = 0; i < nv; i++) ufParent[i] = i;
    ufFind = (x) => {
      while (ufParent[x] !== x) {
        ufParent[x] = ufParent[ufParent[x]];
        x = ufParent[x];
      }
      return x;
    };
    const ufUnion = (a, b) => {
      const ra = ufFind(a);
      const rb = ufFind(b);
      if (ra !== rb) ufParent[ra] = rb;
    };

    if (flatTris) {
      for (let i = 0; i < flatTriEnd; i += 3) {
        const i0 = flatTris[i];
        ufUnion(i0, flatTris[i + 1]);
        ufUnion(i0, flatTris[i + 2]);
      }
    }
    for (let i = 0; i < polys.length; i++) {
      const poly = polys[i];
      const len = poly.length;
      if (len < 3) continue;
      triCount += len - 2;
      const p0 = poly[0];
      for (let k = 1; k < len; k++) ufUnion(p0, poly[k]);
    }

    compArea = new Map();
    if (flatTris) {
      for (let i = 0; i < flatTriEnd; i += 3) {
        const i0 = flatTris[i], i1 = flatTris[i + 1], i2 = flatTris[i + 2];
        const root = ufFind(i0);
        const x0 = wx[i0], z0 = wz[i0];
        const area = Math.abs((wx[i1] - x0) * (wz[i2] - z0) - (wx[i2] - x0) * (wz[i1] - z0)) * 0.5;
        compArea.set(root, (compArea.get(root) || 0) + area);
      }
    }
    for (let i = 0; i < polys.length; i++) {
      const poly = polys[i];
      if (poly.length < 3) continue;
      const i0 = poly[0];
      const root = ufFind(i0);
      const x0 = wx[i0], z0 = wz[i0];
      let polyArea = 0;
      for (let k = 1; k + 1 < poly.length; k++) {
        const i1 = poly[k], i2 = poly[k + 1];
        polyArea += Math.abs((wx[i1] - x0) * (wz[i2] - z0) - (wx[i2] - x0) * (wz[i1] - z0)) * 0.5;
      }
      compArea.set(root, (compArea.get(root) || 0) + polyArea);
    }

    let maxCompArea = 0;
    for (const a of compArea.values()) {
      if (a > maxCompArea) maxCompArea = a;
    }
    cleanIslandThresh = Math.min(8.0, maxCompArea * 0.25);
  } else {
    for (let i = 0; i < polys.length; i++) {
      const len = polys[i].length;
      if (len >= 3) triCount += len - 2;
    }
  }

  // If clean-only mode would cull every single triangle, keep all triangles (matches "both" fallback)
  let cleanKeptCount = 0;
  if (wantClean && !wantRaw && triCount > 0) {
    if (flatTris) {
      for (let i = 0; i < flatTriEnd; i += 3) {
        if ((compArea.get(ufFind(flatTris[i])) || 0) >= cleanIslandThresh) cleanKeptCount++;
      }
    }
    for (let i = 0; i < polys.length; i++) {
      const poly = polys[i];
      if (poly.length >= 3 && (compArea.get(ufFind(poly[0])) || 0) >= cleanIslandThresh) {
        cleanKeptCount += poly.length - 2;
      }
    }
  }
  const cleanKeepAll = wantClean && !wantRaw && cleanKeptCount === 0;

  const rawTriVerts = wantRaw ? new Float32Array(triCount * 18) : null;
  const rawTriIdx = wantRaw ? new Int32Array(triCount * 3) : null;
  const rawTriCentroidsXZ = wantRaw ? new Float32Array(triCount * 2) : null;
  const pickTris = wantRaw ? new Float32Array(triCount * 9) : null;

  const cleanAllocCount = (wantClean && !wantRaw) ? (cleanKeepAll ? triCount : cleanKeptCount) : 0;
  const cleanTriVertsBuf = (wantClean && !wantRaw) ? new Float32Array(cleanAllocCount * 18) : null;
  const cleanTriIdxBuf = (wantClean && !wantRaw) ? new Int32Array(cleanAllocCount * 3) : null;
  const cleanTriCentroidsBuf = (wantClean && !wantRaw) ? new Float32Array(cleanAllocCount * 2) : null;
  const cleanPickBuf = (wantClean && !wantRaw) ? new Float32Array(cleanAllocCount * 9) : null;

  const cleanTriList = (wantClean && wantRaw) ? [] : null;
  const cleanTriIdxList = (wantClean && wantRaw) ? [] : null;
  const cleanTriCentroidList = (wantClean && wantRaw) ? [] : null;
  const cleanPickList = (wantClean && wantRaw) ? [] : null;

  let vPtr = 0, iPtr = 0, cPtr = 0, pPtr = 0;
  let cvPtr = 0, ciPtr = 0, ccPtr = 0, cpPtr = 0;

  const emitTri = (i0, i1, i2, polyCx, polyCz, keepInClean) => {
    if (!wantRaw && !keepInClean) return;
    const x0 = wx[i0], y0 = wy[i0], z0 = wz[i0];
    const x1 = wx[i1], y1 = wy[i1], z1 = wz[i1];
    const x2 = wx[i2], y2 = wy[i2], z2 = wz[i2];

    const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
    const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-6) {
      const inv = (ny < 0 ? -1 : 1) / len;
      nx *= inv; ny *= inv; nz *= inv;
    } else {
      nx = 0; ny = 1; nz = 0;
    }

    if (wantRaw) {
      rawTriVerts[vPtr++] = x0; rawTriVerts[vPtr++] = y0; rawTriVerts[vPtr++] = z0;
      rawTriVerts[vPtr++] = nx; rawTriVerts[vPtr++] = ny; rawTriVerts[vPtr++] = nz;
      rawTriVerts[vPtr++] = x1; rawTriVerts[vPtr++] = y1; rawTriVerts[vPtr++] = z1;
      rawTriVerts[vPtr++] = nx; rawTriVerts[vPtr++] = ny; rawTriVerts[vPtr++] = nz;
      rawTriVerts[vPtr++] = x2; rawTriVerts[vPtr++] = y2; rawTriVerts[vPtr++] = z2;
      rawTriVerts[vPtr++] = nx; rawTriVerts[vPtr++] = ny; rawTriVerts[vPtr++] = nz;
      rawTriIdx[iPtr++] = i0; rawTriIdx[iPtr++] = i1; rawTriIdx[iPtr++] = i2;
      rawTriCentroidsXZ[cPtr++] = polyCx; rawTriCentroidsXZ[cPtr++] = polyCz;
      pickTris[pPtr++] = x0; pickTris[pPtr++] = y0; pickTris[pPtr++] = z0;
      pickTris[pPtr++] = x1; pickTris[pPtr++] = y1; pickTris[pPtr++] = z1;
      pickTris[pPtr++] = x2; pickTris[pPtr++] = y2; pickTris[pPtr++] = z2;
    }

    if (wantClean && keepInClean) {
      if (cleanTriVertsBuf) {
        cleanTriVertsBuf[cvPtr++] = x0; cleanTriVertsBuf[cvPtr++] = y0; cleanTriVertsBuf[cvPtr++] = z0;
        cleanTriVertsBuf[cvPtr++] = nx; cleanTriVertsBuf[cvPtr++] = ny; cleanTriVertsBuf[cvPtr++] = nz;
        cleanTriVertsBuf[cvPtr++] = x1; cleanTriVertsBuf[cvPtr++] = y1; cleanTriVertsBuf[cvPtr++] = z1;
        cleanTriVertsBuf[cvPtr++] = nx; cleanTriVertsBuf[cvPtr++] = ny; cleanTriVertsBuf[cvPtr++] = nz;
        cleanTriVertsBuf[cvPtr++] = x2; cleanTriVertsBuf[cvPtr++] = y2; cleanTriVertsBuf[cvPtr++] = z2;
        cleanTriVertsBuf[cvPtr++] = nx; cleanTriVertsBuf[cvPtr++] = ny; cleanTriVertsBuf[cvPtr++] = nz;
        cleanTriIdxBuf[ciPtr++] = i0; cleanTriIdxBuf[ciPtr++] = i1; cleanTriIdxBuf[ciPtr++] = i2;
        cleanTriCentroidsBuf[ccPtr++] = polyCx; cleanTriCentroidsBuf[ccPtr++] = polyCz;
        cleanPickBuf[cpPtr++] = x0; cleanPickBuf[cpPtr++] = y0; cleanPickBuf[cpPtr++] = z0;
        cleanPickBuf[cpPtr++] = x1; cleanPickBuf[cpPtr++] = y1; cleanPickBuf[cpPtr++] = z1;
        cleanPickBuf[cpPtr++] = x2; cleanPickBuf[cpPtr++] = y2; cleanPickBuf[cpPtr++] = z2;
      } else {
        cleanTriList.push(
          x0, y0, z0, nx, ny, nz,
          x1, y1, z1, nx, ny, nz,
          x2, y2, z2, nx, ny, nz
        );
        cleanTriIdxList.push(i0, i1, i2);
        cleanTriCentroidList.push(polyCx, polyCz);
        cleanPickList.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
      }
    }
  };

  if (flatTris) {
    for (let i = 0; i < flatTriEnd; i += 3) {
      const i0 = flatTris[i], i1 = flatTris[i + 1], i2 = flatTris[i + 2];
      const keepInClean = wantClean && (cleanKeepAll || (compArea.get(ufFind(i0)) || 0) >= cleanIslandThresh);
      if (!wantRaw && !keepInClean) continue;
      const polyCx = (wx[i0] + wx[i1] + wx[i2]) / 3;
      const polyCz = (wz[i0] + wz[i1] + wz[i2]) / 3;
      emitTri(i0, i1, i2, polyCx, polyCz, keepInClean);
    }
  }

  for (let i = 0; i < polys.length; i++) {
    const poly = polys[i];
    if (poly.length < 3) continue;
    const i0 = poly[0];
    const keepInClean = wantClean && (cleanKeepAll || (compArea.get(ufFind(i0)) || 0) >= cleanIslandThresh);
    if (!wantRaw && !keepInClean) continue;
    let polySumX = 0, polySumZ = 0;
    for (let m = 0; m < poly.length; m++) {
      polySumX += wx[poly[m]];
      polySumZ += wz[poly[m]];
    }
    const polyCx = polySumX / poly.length;
    const polyCz = polySumZ / poly.length;

    for (let k = 1; k + 1 < poly.length; k++) {
      emitTri(i0, poly[k], poly[k + 1], polyCx, polyCz, keepInClean);
    }
  }

  const rawBordersSrc = nav.b || [];
  let cleanRes = null;
  let rawRes = null;
  let cleanPickTris = null;
  let cleanTriCount = 0;
  let cleanSlab = null;
  let hasCleanDiff = false;

  if (wantClean) {
    let cleanTriVerts, cleanTriIdx, cleanTriCentroidsXZ;
    if (cleanTriVertsBuf) {
      cleanTriVerts = cleanTriVertsBuf;
      cleanTriIdx = cleanTriIdxBuf;
      cleanTriCentroidsXZ = cleanTriCentroidsBuf;
      cleanPickTris = cleanPickBuf;
      cleanTriCount = cleanAllocCount;
    } else {
      hasCleanDiff = cleanTriList.length > 0 && cleanTriList.length < rawTriVerts.length;
      cleanTriVerts = hasCleanDiff ? new Float32Array(cleanTriList) : rawTriVerts;
      cleanTriIdx = hasCleanDiff ? cleanTriIdxList : rawTriIdx;
      cleanTriCentroidsXZ = hasCleanDiff ? cleanTriCentroidList : rawTriCentroidsXZ;
      cleanPickTris = hasCleanDiff ? new Float32Array(cleanPickList) : pickTris;
      cleanTriCount = hasCleanDiff ? cleanPickList.length / 9 : triCount;
    }

    const cleanBordersSrc = [];
    for (let i = 0; i < rawBordersSrc.length; i++) {
      const loop = rawBordersSrc[i];
      if (loop.length < 2) continue;
      const rootArea = compArea.size > 0 ? (compArea.get(ufFind(loop[0])) || 0) : Infinity;
      if (rootArea < cleanIslandThresh) continue;
      const isClosed = loop.length >= 4 && loop[0] === loop[loop.length - 1];
      if (isClosed && polygonAreaXZ(loop, wx, wz) < cleanIslandThresh) continue;
      cleanBordersSrc.push(simplifyLoop(loop, wx, wy, wz, 0.45 * 0.45));
    }
    const effectiveClean = cleanBordersSrc.length > 0 ? cleanBordersSrc : rawBordersSrc;

    cleanSlab = buildTopologicalSlabGeometry(cleanTriIdx, wx, wy, wz, SLAB_DEPTH, cleanTriCentroidsXZ);
    cleanRes = {
      triVerts: cleanTriVerts,
      triVertCount: cleanTriVerts.length / 6,
      slabVerts: cleanSlab.slabVerts,
      slabVertCount: cleanSlab.slabVerts.length / 6,
      rimLines: cleanSlab.rimLines,
      lines: buildLineVertices(effectiveClean, wx, wy, wz),
    };
  }

  if (wantRaw) {
    const rawSlab = (wantClean && !hasCleanDiff && cleanSlab)
      ? cleanSlab
      : buildTopologicalSlabGeometry(rawTriIdx, wx, wy, wz, SLAB_DEPTH, rawTriCentroidsXZ);
    rawRes = {
      triVerts: rawTriVerts,
      triVertCount: triCount * 3,
      slabVerts: rawSlab.slabVerts,
      slabVertCount: rawSlab.slabVerts.length / 6,
      rimLines: rawSlab.rimLines,
      lines: buildLineVertices(rawBordersSrc, wx, wy, wz),
    };
  }

  return {
    clean: cleanRes,
    raw: rawRes,
    pickTris,
    triCount: wantRaw ? triCount : 0,
    cleanPickTris,
    cleanTriCount,
    meanCenter: nv > 0 ? [sumX / nv, sumY / nv, sumZ / nv] : [0, 0, 0],
    meanY: nv > 0 ? sumY / nv : 0,
    bounds3d: nv > 0 ? [minX, minY, minZ, maxX, maxY, maxZ] : null,
  };
}

function buildFallbackQuadMesh(rectXZ, y) {
  if (!rectXZ || rectXZ.length < 3) return null;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of rectXZ) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const triCount = rectXZ.length - 2;
  const triVerts = new Float32Array(triCount * 18);
  const pickTris = new Float32Array(triCount * 9);
  const p0 = rectXZ[0];
  let vPtr = 0, pPtr = 0;
  for (let k = 1; k + 1 < rectXZ.length; k++) {
    const p1 = rectXZ[k];
    const p2 = rectXZ[k + 1];
    triVerts[vPtr++] = p0[0]; triVerts[vPtr++] = y; triVerts[vPtr++] = p0[1];
    triVerts[vPtr++] = 0; triVerts[vPtr++] = 1; triVerts[vPtr++] = 0;
    triVerts[vPtr++] = p1[0]; triVerts[vPtr++] = y; triVerts[vPtr++] = p1[1];
    triVerts[vPtr++] = 0; triVerts[vPtr++] = 1; triVerts[vPtr++] = 0;
    triVerts[vPtr++] = p2[0]; triVerts[vPtr++] = y; triVerts[vPtr++] = p2[1];
    triVerts[vPtr++] = 0; triVerts[vPtr++] = 1; triVerts[vPtr++] = 0;

    pickTris[pPtr++] = p0[0]; pickTris[pPtr++] = y; pickTris[pPtr++] = p0[1];
    pickTris[pPtr++] = p1[0]; pickTris[pPtr++] = y; pickTris[pPtr++] = p1[1];
    pickTris[pPtr++] = p2[0]; pickTris[pPtr++] = y; pickTris[pPtr++] = p2[1];
  }
  const lines = new Float32Array(rectXZ.length * 6);
  let lPtr = 0;
  for (let i = 0; i < rectXZ.length; i++) {
    const a = rectXZ[i];
    const b = rectXZ[(i + 1) % rectXZ.length];
    lines[lPtr++] = a[0]; lines[lPtr++] = y; lines[lPtr++] = a[1];
    lines[lPtr++] = b[0]; lines[lPtr++] = y; lines[lPtr++] = b[1];
  }
  const shared = {
    triVerts,
    triVertCount: triCount * 3,
    slabVerts: new Float32Array(0),
    slabVertCount: 0,
    rimLines: new Float32Array(0),
    lines,
  };
  return {
    clean: shared,
    raw: shared,
    pickTris,
    triCount,
    cleanPickTris: pickTris,
    cleanTriCount: triCount,
    meanCenter: [(minX + maxX) * 0.5, y, (minZ + maxZ) * 0.5],
    meanY: y,
    bounds3d: [minX, y - 0.5, minZ, maxX, y + 0.5, maxZ],
    isFallback: true,
  };
}

/**
 * Fast slab test for ray vs 3D AABB [minX, minY, minZ, maxX, maxY, maxZ].
 * Returns entry distance t >= 0 or Infinity on miss.
 */
function rayIntersectsAABB(ox, oy, oz, dx, dy, dz, b) {
  let tmin = -Infinity;
  let tmax = Infinity;

  if (Math.abs(dx) > 1e-8) {
    const inv = 1 / dx;
    let t1 = (b[0] - ox) * inv;
    let t2 = (b[3] - ox) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
  } else if (ox < b[0] || ox > b[3]) {
    return Infinity;
  }

  if (Math.abs(dy) > 1e-8) {
    const inv = 1 / dy;
    let t1 = (b[1] - oy) * inv;
    let t2 = (b[4] - oy) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
  } else if (oy < b[1] || oy > b[4]) {
    return Infinity;
  }

  if (Math.abs(dz) > 1e-8) {
    const inv = 1 / dz;
    let t1 = (b[2] - oz) * inv;
    let t2 = (b[5] - oz) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
  } else if (oz < b[2] || oz > b[5]) {
    return Infinity;
  }

  if (tmax < 0 || tmin > tmax) return Infinity;
  return tmin >= 0 ? tmin : 0;
}

/**
 * Two-sided Möller-Trumbore ray-triangle intersection against packed Float32Array.
 */
function rayIntersectsMesh(ox, oy, oz, dx, dy, dz, pickTris, triCount, maxT) {
  let bestT = maxT;
  const EPS = 1e-6;
  for (let i = 0; i < triCount; i++) {
    const base = i * 9;
    const x0 = pickTris[base], y0 = pickTris[base + 1], z0 = pickTris[base + 2];
    const e1x = pickTris[base + 3] - x0;
    const e1y = pickTris[base + 4] - y0;
    const e1z = pickTris[base + 5] - z0;
    const e2x = pickTris[base + 6] - x0;
    const e2y = pickTris[base + 7] - y0;
    const e2z = pickTris[base + 8] - z0;

    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det > -EPS && det < EPS) continue;

    const invDet = 1 / det;
    const tx = ox - x0, ty = oy - y0, tz = oz - z0;
    const u = (tx * px + ty * py + tz * pz) * invDet;
    if (u < 0 || u > 1) continue;

    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * invDet;
    if (v < 0 || u + v > 1) continue;

    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (t > 0.1 && t < bestT) bestT = t;
  }
  return bestT;
}

// =============================================================================
// Shaders (GLSL ES 3.00 for WebGL2 — single-batch static CAD + height-aware shadows)
// =============================================================================

// =============================================================================
// Procedural Tileable 256x256 Washi Paper + Sumi-e Brush + Kintsugi Gold Texture
// Generated once on GPU init (~2ms), sampled in 1 hardware fetch per fragment.
// R: Mulberry washi fiber & cold-press tooth
// G: Smooth wet-on-wet sumi-e ink wash clouding
// B: Vertical dry-brush sumi strokes (cliff crags & shadow hatching)
// A: Organic kintsugi gold-leaf vein & fleck mask
// =============================================================================
function buildProceduralPaperInkData(size = 256) {
  const data = new Uint8Array(size * size * 4);
  const hash = (ix, iy, period, seed) => {
    const x = ((ix % period) + period) % period;
    const y = ((iy % period) + period) % period;
    let n = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
    n = (n ^ (n >>> 13)) * 1274126177;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  const vNoise = (u, v, freq, seed) => {
    const x = u * freq;
    const y = v * freq;
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const a = hash(ix, iy, freq, seed);
    const b = hash(ix + 1, iy, freq, seed);
    const c = hash(ix, iy + 1, freq, seed);
    const d = hash(ix + 1, iy + 1, freq, seed);
    return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy;
  };

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // R: Washi paper tooth + delicate organic mulberry fibers
      const tooth = vNoise(u, v, 32, 1) * 0.55 + vNoise(u, v, 64, 2) * 0.45;
      const fiberA = vNoise(u * 1.0, v * 0.25, 16, 3);
      const fiberB = vNoise(u * 0.25, v * 1.0, 16, 4);
      const washi = clamp(tooth * 0.65 + Math.abs(fiberA - 0.5) * 0.55 + Math.abs(fiberB - 0.5) * 0.45, 0, 1);

      // G: Multi-octave wet-on-wet sumi-e ink wash
      const w1 = vNoise(u, v, 4, 5);
      const w2 = vNoise(u + w1 * 0.14, v - w1 * 0.12, 8, 6);
      const w3 = vNoise(u, v, 16, 7);
      const wash = clamp(w1 * 0.45 + w2 * 0.37 + w3 * 0.18, 0, 1);

      // B: Vertical dry-brush sumi strokes for rocky cliffs & hatched shadows
      const strokeBroad = vNoise(u, v, 16, 8);
      const strokeVert = vNoise(u, v * 0.25, 32, 9);
      const dryBrush = clamp(strokeBroad * 0.38 + strokeVert * 0.62, 0, 1);

      // A: Ridged kintsugi gold-leaf veins + fine gold dust flecks
      const ridgeSrc = vNoise(u + w1 * 0.18, v + w2 * 0.18, 6, 10);
      const ridge = 1.0 - Math.min(1.0, Math.abs(ridgeSrc - 0.5) * 14.0);
      const fleck = vNoise(u, v, 48, 11) > 0.87 ? 0.85 : 0.0;
      const gold = clamp(ridge * ridge * 0.95 + fleck * 0.55, 0, 1);

      const idx = (y * size + x) * 4;
      data[idx] = Math.round(washi * 255);
      data[idx + 1] = Math.round(wash * 255);
      data[idx + 2] = Math.round(dryBrush * 255);
      data[idx + 3] = Math.round(gold * 255);
    }
  }
  return data;
}

const BACKDROP_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aQuad;
out vec2 vUv;
void main() {
  vUv = aQuad * 0.5 + 0.5;
  gl_Position = vec4(aQuad, 0.9999, 1.0);
}
`;

const BACKDROP_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform vec2 uPanOffset;
uniform sampler2D uPaperTex;
out vec4 outColor;
void main() {
  // Clean warm architectural drafting paper (#f3ecda center -> #ebe1c8 soft edge)
  vec4 pFine = texture(uPaperTex, vUv * vec2(5.2, 3.4));
  vec4 pBroad = texture(uPaperTex, vUv * vec2(1.5, 1.1) + uPanOffset * 0.006);

  vec3 warmPaper = vec3(0.953, 0.925, 0.855);
  vec3 edgePaper = vec3(0.916, 0.878, 0.788);
  vec2 ctr = vUv - 0.5;
  float vig = smoothstep(0.28, 0.90, length(ctr * vec2(1.0, 1.14)));
  vec3 col = mix(warmPaper, edgePaper, vig * 0.68);

  // Subtle fine cold-press drafting paper tooth (clean, zero clutter)
  col *= mix(0.984, 1.012, pFine.r);
  col *= mix(0.990, 1.008, pBroad.g);

  outColor = vec4(col, 1.0);
}
`;

const SHADOW_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 2) in float aItemId;
uniform mat4 uLightMVP;
uniform sampler2D uItemTex;
void main() {
  int id = int(aItemId + 0.5);
  float visible = texelFetch(uItemTex, ivec2(id, 2), 0).a;
  if (visible < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  gl_Position = uLightMVP * vec4(aPos, 1.0);
}
`;

const SHADOW_FS = `#version 300 es
precision mediump float;
void main() {}
`;

const FLOOR_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in float aItemId;
uniform mat4 uMVP;
uniform float uIsSlab;
uniform sampler2D uItemTex;
out vec3 vWorldPos;
out vec3 vNormal;
out vec3 vColor;
out vec3 vStyle; // x: tint, y: highlight, z: alpha
void main() {
  int id = int(aItemId + 0.5);
  vec4 row0 = texelFetch(uItemTex, ivec2(id, 0), 0); // rgb, tint
  vec4 row2 = texelFetch(uItemTex, ivec2(id, 2), 0); // hi, floorAlpha, unused, visible
  if (row2.a < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vWorldPos = aPos;
    vNormal = aNormal;
    vColor = row0.rgb;
    vStyle = vec3(0.0);
    return;
  }
  vWorldPos = aPos;
  vNormal = aNormal;
  vColor = row0.rgb;
  vStyle = vec3(row0.a, row2.r, uIsSlab > 0.5 ? 1.0 : row2.g);
  gl_Position = uMVP * vec4(aPos, 1.0);
}
`;

const FLOOR_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec3 vNormal;
in vec3 vColor;
in vec3 vStyle; // x: tintStrength, y: highlight, z: alpha
uniform vec3 uViewDir;
uniform vec3 uTarget;
uniform float uDepthSpan;
uniform float uIsSlab;      // 0 = floor, 1 = topological extruded floor slab
uniform mat4 uLightMVP;
uniform vec4 uShadowParams; // x: enabled (0 or 1), y: depthBias, z: invShadowSize, w: lightSpanMeters
uniform highp sampler2D uShadowMap;
uniform sampler2D uPaperTex;
out vec4 outColor;

// Height-proportional drop shadow (PCSS-lite):
// Low overhangs cast tight, dark contact shadows; high upper decks cast softer, lighter shadows.
float computeHeightShadow(vec3 worldPos) {
  if (uShadowParams.x < 0.5) return 1.0;
  vec4 lc = uLightMVP * vec4(worldPos, 1.0);
  vec3 uv = lc.xyz * 0.5 + 0.5;
  if (uv.x < 0.002 || uv.x > 0.998 || uv.y < 0.002 || uv.y > 0.998 || uv.z > 0.999) {
    return 1.0;
  }
  float bias = uShadowParams.y;
  float invSize = uShadowParams.z;
  float spanM = uShadowParams.w;
  float refZ = uv.z - bias;

  // 1. Tight blocker search to measure exact overhang height in meters (instant early-out when unoccluded!)
  float sRad = 2.0 * invSize;
  float dC = texture(uShadowMap, uv.xy).r;
  float d1 = texture(uShadowMap, uv.xy + vec2( sRad,  sRad)).r;
  float d2 = texture(uShadowMap, uv.xy + vec2(-sRad,  sRad)).r;
  float d3 = texture(uShadowMap, uv.xy + vec2( sRad, -sRad)).r;
  float d4 = texture(uShadowMap, uv.xy + vec2(-sRad, -sRad)).r;

  float blockerSum = 0.0;
  float blockerCnt = 0.0;
  if (dC < refZ) { blockerSum += dC; blockerCnt += 1.0; }
  if (d1 < refZ) { blockerSum += d1; blockerCnt += 1.0; }
  if (d2 < refZ) { blockerSum += d2; blockerCnt += 1.0; }
  if (d3 < refZ) { blockerSum += d3; blockerCnt += 1.0; }
  if (d4 < refZ) { blockerSum += d4; blockerCnt += 1.0; }

  if (blockerCnt < 0.5) return 1.0;

  float avgBlocker = blockerSum / blockerCnt;
  float dropMeters = max(0.0, (refZ - avgBlocker) * spanM);
  float heightT = clamp(dropMeters / 16.0, 0.0, 1.0);

  // 2. Variable-radius rotated 5-tap PCF: tight under low catwalks, smooth & soft under high balconies
  float pRad = mix(0.65, 2.75, heightT) * invSize;
  float lit = (dC >= refZ ? 0.20 : 0.0);
  lit += (texture(uShadowMap, uv.xy + vec2( pRad,  pRad * 0.45)).r >= refZ ? 0.20 : 0.0);
  lit += (texture(uShadowMap, uv.xy + vec2(-pRad, -pRad * 0.45)).r >= refZ ? 0.20 : 0.0);
  lit += (texture(uShadowMap, uv.xy + vec2(-pRad * 0.45,  pRad)).r >= refZ ? 0.20 : 0.0);
  lit += (texture(uShadowMap, uv.xy + vec2( pRad * 0.45, -pRad)).r >= refZ ? 0.20 : 0.0);

  // 3. Height-proportional contrast: low overhangs cast darker contact shadows, high decks cast airier shadows
  float minLight = mix(0.32, 0.62, heightT);
  return mix(minLight, 1.0, lit);
}

// Single-pass Architectural Technical Illustration + Gouache Wash + Ink Linework
void main() {
  vec3 bg = vec3(0.945, 0.916, 0.844); // Warm architectural drafting paper
  vec3 penInk = vec3(0.095, 0.092, 0.088);
  vec3 tealHi = vec3(0.14, 0.68, 0.63);
  vec3 V = normalize(uViewDir);
  vec3 keyDir = normalize(vec3(0.28, 0.91, 0.31));
  float shadowMul = computeHeightShadow(vWorldPos);

  vec4 paperS = texture(uPaperTex, vWorldPos.xz * 0.035);
  vec4 detailS = texture(uPaperTex, vWorldPos.xz * 0.17);

  vec3 col;
  if (uIsSlab > 0.5) {
    // Crisp Architectural Cutaway Side Slab (shaded darker tone of the room's own gouache pigment)
    float bottomFrac = clamp(vNormal.y, 0.0, 1.0);
    vec3 horizN = vec3(vNormal.x, 0.0, vNormal.z);
    float hLen = length(horizN);
    vec3 N = hLen > 1e-4 ? (horizN / hLen) : vec3(0.0, 0.0, 1.0);

    vec3 sideKey = normalize(vec3(0.64, 0.28, 0.72));
    float sideNdl = max(dot(N, sideKey), 0.0);
    float celBand = smoothstep(0.22, 0.36, sideNdl);

    vec3 baseStone = vec3(0.755, 0.730, 0.678);
    vec3 roomTint = mix(baseStone, vColor, clamp(vStyle.x, 0.0, 0.88));
    // Cool-shaded architectural side face (54% shadow side, 74% lit side)
    vec3 darkSide = roomTint * vec3(0.50, 0.51, 0.54);
    vec3 litSide  = roomTint * vec3(0.72, 0.71, 0.70);
    vec3 slabCol  = mix(darkSide, litSide, celBand) * mix(0.78, 1.0, shadowMul);
    slabCol *= mix(0.95, 1.04, detailS.r);

    // Crisp technical pen top & bottom rim lines
    float topInk = 1.0 - smoothstep(0.0, 0.11, bottomFrac);
    float botInk = smoothstep(0.86, 1.0, bottomFrac);
    col = mix(slabCol, penInk, max(topInk * 0.82, botInk * 0.78));
    col = mix(col, tealHi, vStyle.y * 0.22);
  } else {
    vec3 N = normalize(vNormal);
    if (dot(N, V) < 0.0) N = -N;
    float slopeContrast = 1.0 - abs(N.y);

    // Clean Architectural Gouache Wash on warm stone base (#c4beb1)
    vec3 archStone = vec3(0.770, 0.745, 0.692);
    float washMod = mix(0.95, 1.05, paperS.g);
    vec3 pigment = mix(archStone, vColor, clamp(vStyle.x * washMod, 0.0, 0.88));
    // Subtle cold-press watercolor paper tooth
    pigment *= mix(0.968, 1.026, detailS.r);

    // Clean 3-band technical illustration cel shading
    float ndl = max(dot(N, keyDir), 0.0);
    float litVal = ndl * shadowMul;
    float midBand = smoothstep(0.24, 0.36, litVal);
    float hiBand  = smoothstep(0.78, 0.88, litVal);
    vec3 shadowTint = vec3(0.68, 0.69, 0.73);
    vec3 midTint    = vec3(0.97, 0.965, 0.945);
    vec3 hiTint     = vec3(1.06, 1.05, 1.01);
    vec3 celTint    = mix(shadowTint, midTint, midBand);
    celTint         = mix(celTint, hiTint, hiBand);
    col = pigment * celTint;

    // 1. Crisp Architectural Staircase Treads on sloped ramps & steps
    if (slopeContrast > 0.08) {
      float yCoord = vWorldPos.y * 1.15;
      float sDist = abs(fract(yCoord) - 0.5) / max(fwidth(yCoord), 1e-4);
      float stairInk = (1.0 - clamp(sDist * 0.78, 0.0, 1.0)) * smoothstep(0.08, 0.22, slopeContrast);
      col = mix(col, penInk, stairInk * 0.58);
    }

    // 2. Subtle fine diagonal technical pen-hatching inside deep overhang cast shadows
    if (shadowMul < 0.78) {
      float hCoord = (vWorldPos.x + vWorldPos.z) * 0.62;
      float hDist = abs(fract(hCoord) - 0.5) / max(fwidth(hCoord), 1e-4);
      float hatchLine = (1.0 - clamp(hDist * 0.80, 0.0, 1.0));
      float shadowDepth = smoothstep(0.78, 0.38, shadowMul);
      col = mix(col, penInk, hatchLine * shadowDepth * 0.28);
    }

    // 3. Clean highlight on hover/selection
    col = mix(col, vec3(0.98, 0.99, 0.96), vStyle.y * 0.24);
  }

  // Gentle architectural atmospheric fade for distant rooms
  float depthBehind = max(0.0, dot(uTarget - vWorldPos, V));
  float cue = smoothstep(uDepthSpan * 0.35, uDepthSpan * 1.95, depthBehind) * 0.16;
  col = mix(col, bg, cue);

  outColor = vec4(clamp(col, 0.0, 1.0), vStyle.z);
}
`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in float aItemId;
uniform mat4 uMVP;
uniform float uLineMode; // 0 = crisp technical black ink borders, 2 = cutaway slab underside rims
uniform sampler2D uItemTex;
out vec3 vWorldPos;
out vec4 vColor;
void main() {
  int id = int(aItemId + 0.5);
  vec4 row2 = texelFetch(uItemTex, ivec2(id, 2), 0); // hi, floorAlpha, unused, visible
  if (row2.a < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vWorldPos = aPos;
    vColor = vec4(0.0);
    return;
  }
  if (uLineMode > 1.5) {
    vColor = vec4(0.11, 0.105, 0.10, 0.82);
  } else {
    vec4 row1 = texelFetch(uItemTex, ivec2(id, 1), 0); // edgeRgb, edgeAlpha
    float hi = row2.r;
    // Crisp jet-black technical drafting pen outline (shifts to vivid teal/ink when selected)
    vec3 inkRgb = hi > 0.7 ? vec3(0.06, 0.45, 0.42) : vec3(0.09, 0.088, 0.085);
    vColor = vec4(inkRgb, max(row1.a, 0.94));
  }
  vWorldPos = aPos;
  gl_Position = uMVP * vec4(aPos, 1.0);
}
`;

const LINE_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec4 vColor;
uniform vec3 uViewDir;
uniform vec3 uTarget;
uniform float uDepthSpan;
out vec4 outColor;
void main() {
  vec3 viewDir = normalize(uViewDir);
  float depthBehind = max(0.0, dot(uTarget - vWorldPos, viewDir));
  float cue = smoothstep(uDepthSpan * 0.35, uDepthSpan * 1.9, depthBehind) * 0.22;
  vec3 col = mix(vColor.rgb, vec3(0.945, 0.916, 0.844), cue);
  outColor = vec4(col, vColor.a * (1.0 - cue * 0.25));
}
`;

const GRID_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aQuad;
uniform mat4 uMVP;
uniform vec3 uOrigin;
uniform float uExtent;
out vec3 vWorldPos;
out vec2 vNdc;
void main() {
  vec3 p = vec3(uOrigin.x + aQuad.x * uExtent, uOrigin.y, uOrigin.z + aQuad.y * uExtent);
  vWorldPos = p;
  vec4 clip = uMVP * vec4(p, 1.0);
  vNdc = clip.xy;
  gl_Position = clip;
}
`;

const GRID_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec2 vNdc;
uniform vec3 uOrigin;
uniform vec4 uGridLod;    // x: s0 (fine), y: s1 (mid = 4*s0), z: s2 (coarse = 16*s0), w: frac [0..1]
uniform float uFadeRadius;
uniform float uAlphaScale;
out vec4 outColor;

// Pristine anti-aliased grid line with grazing-angle Moire attenuation
float gridLine(vec2 coord, float stepSize, float linePx) {
  vec2 p = coord / stepSize;
  vec2 fw = max(fwidth(p), vec2(1e-5));
  vec2 d = abs(fract(p - 0.5) - 0.5);
  vec2 px = d / fw;
  float halfW = linePx * 0.5;
  vec2 line = 1.0 - smoothstep(halfW - 0.45, halfW + 0.55, px);
  // Attenuate smoothly as cells compress below ~4px (eliminates orbit shimmer & grazing mush)
  vec2 atten = 1.0 - smoothstep(0.20, 0.50, fw);
  line *= atten;
  return max(line.x, line.y);
}

// Constant-pixel-size architectural '+' registration ticks at major intersections
float crossTick(vec2 coord, float stepSize) {
  vec2 p = coord / stepSize;
  vec2 fw = max(fwidth(p), vec2(1e-5));
  vec2 d = abs(fract(p + 0.5) - 0.5);
  vec2 px = d / fw;
  vec2 atten = 1.0 - smoothstep(0.10, 0.26, fw);
  float armLen = 4.8;
  float armX = (1.0 - smoothstep(0.15, 1.15, px.y)) * (1.0 - smoothstep(armLen - 0.7, armLen + 0.7, px.x));
  float armY = (1.0 - smoothstep(0.15, 1.15, px.x)) * (1.0 - smoothstep(armLen - 0.7, armLen + 0.7, px.y));
  return max(armX, armY) * atten.x * atten.y;
}

void main() {
  float s0 = uGridLod.x;
  float s1 = uGridLod.y;
  float s2 = uGridLod.z;
  float frac = uGridLod.w;
  float t = smoothstep(0.0, 1.0, frac);

  // Continuous C0-matched 4x LOD weights (lines stay 100% locked in world space, zero pop on zoom)
  const float W_MINOR = 0.095;
  const float W_MAJOR = 0.185;
  const float W_CROSS = 0.36;

  float g0 = gridLine(vWorldPos.xz, s0, 0.95) * mix(W_MINOR, 0.0, t);
  float g1 = gridLine(vWorldPos.xz, s1, mix(1.22, 0.95, t)) * mix(W_MAJOR, W_MINOR, t);
  float g2 = gridLine(vWorldPos.xz, s2, 1.22) * mix(0.0, W_MAJOR, t);

  float c1 = crossTick(vWorldPos.xz, s1) * mix(W_CROSS, 0.0, smoothstep(0.0, 0.85, frac));
  float c2 = crossTick(vWorldPos.xz, s2) * mix(0.0, W_CROSS, smoothstep(0.15, 1.0, frac));

  float lineAlpha = max(max(g0, g1), g2);
  float alpha = max(lineAlpha, max(c1, c2));

  // Smooth world-extent boundary fade (prevents any hard quad edge at shallow orbit angles)
  float dist = length(vWorldPos.xz - uOrigin.xz);
  float worldFade = 1.0 - smoothstep(uFadeRadius * 0.55, uFadeRadius, dist);
  // Subtle drafting-sheet outer margin softening
  float edgeFade = 1.0 - smoothstep(0.92, 1.28, length(vNdc * vec2(0.86, 0.94))) * 0.28;

  alpha *= worldFade * edgeFade * uAlphaScale;
  if (alpha < 0.002) discard;
  outColor = vec4(vec3(0.32, 0.29, 0.25), alpha);
}
`;

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader compile failed: ${info}`);
  }
  return sh;
}

function createProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`Program link failed: ${info}`);
  }
  return prog;
}

export class MapCanvasRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{
   *   onSelectRoom?: (idx: number | null) => void,
   *   onSelectCap?: (capIndex: number | null) => void,
   *   onHover?: (hit: object | null, clientX: number, clientY: number) => void,
   *   onViewChange?: (info: { isTopView: boolean, pitchDeg: number, yawDeg: number }) => void,
   * }} callbacks
   */
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;

    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.glDpr = Math.min(window.devicePixelRatio || 1, 1.5);
    this.width = 0;
    this.height = 0;

    // Conservative WebGL2 context (default powerPreference so we never steal GPU clocks from Warframe)
    this.gl = canvas.getContext("webgl2", {
      antialias: true,
      alpha: false,
      depth: true,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "default",
    });

    // Mount lightweight HiDPI 2D overlay canvas for razor-sharp labels, doors, & Exolizers
    this.overlay = document.createElement("canvas");
    this.overlay.className = "map-overlay-canvas";
    this.overlay.setAttribute("aria-hidden", "true");
    if (canvas.parentElement) {
      canvas.parentElement.insertBefore(this.overlay, canvas.nextSibling);
    }
    this.octx = this.overlay.getContext("2d");

    // Camera & objective 3D clarity settings
    this.camSettings = { ...DEFAULT_CAMERA_SETTINGS };
    this.visualSettings = { ...DEFAULT_VISUAL_SETTINGS };

    // Baked overhead GPU shadow map state (re-rendered only when geometry changes; 0ms while idle/moving)
    this._shadowDirty = true;
    this._lightMVP = new Float32Array(16);
    this._shadowBias = 0.004;
    this._shadowSpanM = 40;
    this._shadowReady = false;

    // Single-batch static GPU scene buffers (entire map draws in 4–5 draw calls!)
    this.batches = { clean: null, raw: null };
    this.sceneItems = []; // ordered list of { key, kind, idx, roomIdx, capIdx, isCap, isFallback, itemId, _rawSrc }
    this.itemTexData = new Uint8Array(MAX_BATCH_ITEMS * 3 * 4);

    // Hardware-accelerated 3D Orthographic camera:
    // target (tx, ty, tz) is dead-center; zoom is CSS pixels per world meter.
    // Ground-locked XZ pan + zero-jump center-ray auto-pivot on orbit!
    this.cam = { tx: 0, ty: 0, tz: 0, yaw: 35, pitch: 44, zoom: 2.2 };
    this.goal = { ...this.cam };
    this.target = [0, 0, 0];
    this.layoutMeanY = 0;
    this.savedIsoPitch = 44;
    this._lastNotifiedTop = false;
    this._userMovedSinceLayout = false;
    this._autoTransition = false;
    this.zoomAnchor = null;
    this._lastWheelAnchor = null;
    this._lastWheelMs = 0;
    this.zoomLogVel = 0;
    this._estFrameDt = 1 / 60;

    // Cached current frame View-Projection data for instant picking & overlay sync
    this._frameVP = null;

    // Scene bounds for safe camera clamping & reference framing
    this.layoutBounds = null; // [minX, minY, minZ, maxX, maxY, maxZ]
    this.layoutRadius = 200;

    // Scene data & GPU buffers
    this.spatial = null;
    this.summary = null;
    this.navMap = new Map();
    this.gpuMeshes = new Map(); // key -> { triBuf, triVertCount, cleanLineBuf, cleanLineCount, rawLineBuf, rawLineCount, pickTris, triCount, bounds3d, meanCenter, meanY, isFallback }
    this.worldExoSpawns = [];

    // Interactive state
    this.selectedRoomIdx = null;
    this.selectedCapIdx = null;
    this.hoveredHit = null;

    // Display toggles
    this.options = {
      clean: true,
      doors: true,
      caps: false,
      exos: true,
      labelMode: "named", // "named" | "all" | "off"
    };

    // Pointer / touch / keyboard flight state
    this.drag = null;
    this.activePointers = new Map();
    this.pinchState = null;
    this.heldKeys = new Set();
    this.shiftHeld = false;
    this.altHeld = false;

    // Animation loop state
    this.rafId = 0;
    this.lastFrameMs = 0;

    // HiDPI cached room-label sprites for jitter-free sub-pixel orbit rendering
    this._labelSpriteCache = new Map();
    this._labelSpriteScale = 0;

    this._initGL();
    this._bindEvents();
    this.resize();
  }

  _initGL() {
    const gl = this.gl;
    if (!gl) return;

    this.shadowProg = createProgram(gl, SHADOW_VS, SHADOW_FS);
    this.shadowLoc = {
      uLightMVP: gl.getUniformLocation(this.shadowProg, "uLightMVP"),
      uItemTex: gl.getUniformLocation(this.shadowProg, "uItemTex"),
    };

    // 1024x1024 raw depth texture FBO (~3MB VRAM, baked once per layout in 1 draw call!)
    this.shadowTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, SHADOW_SIZE, SHADOW_SIZE, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.shadowFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    this._shadowReady = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // 512x3 RGBA8 per-room visual lookup texture (6 KB; updated in ~0.005ms on hover/select/color change)
    this.itemTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.itemTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, MAX_BATCH_ITEMS, 3, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.itemTexData);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    // Procedural 256x256 tileable Washi Paper + Sumi-e Brush + Kintsugi Gold texture (TEXTURE2)
    this.paperTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.paperTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, buildProceduralPaperInkData(256));
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.backdropProg = createProgram(gl, BACKDROP_VS, BACKDROP_FS);
    this.backdropLoc = {
      uPanOffset: gl.getUniformLocation(this.backdropProg, "uPanOffset"),
      uPaperTex: gl.getUniformLocation(this.backdropProg, "uPaperTex"),
    };

    this.floorProg = createProgram(gl, FLOOR_VS, FLOOR_FS);
    this.floorLoc = {
      uMVP: gl.getUniformLocation(this.floorProg, "uMVP"),
      uViewDir: gl.getUniformLocation(this.floorProg, "uViewDir"),
      uTarget: gl.getUniformLocation(this.floorProg, "uTarget"),
      uDepthSpan: gl.getUniformLocation(this.floorProg, "uDepthSpan"),
      uIsSlab: gl.getUniformLocation(this.floorProg, "uIsSlab"),
      uLightMVP: gl.getUniformLocation(this.floorProg, "uLightMVP"),
      uShadowParams: gl.getUniformLocation(this.floorProg, "uShadowParams"),
      uShadowMap: gl.getUniformLocation(this.floorProg, "uShadowMap"),
      uItemTex: gl.getUniformLocation(this.floorProg, "uItemTex"),
      uPaperTex: gl.getUniformLocation(this.floorProg, "uPaperTex"),
    };

    this.lineProg = createProgram(gl, LINE_VS, LINE_FS);
    this.lineLoc = {
      uMVP: gl.getUniformLocation(this.lineProg, "uMVP"),
      uLineMode: gl.getUniformLocation(this.lineProg, "uLineMode"),
      uViewDir: gl.getUniformLocation(this.lineProg, "uViewDir"),
      uTarget: gl.getUniformLocation(this.lineProg, "uTarget"),
      uDepthSpan: gl.getUniformLocation(this.lineProg, "uDepthSpan"),
      uItemTex: gl.getUniformLocation(this.lineProg, "uItemTex"),
    };

    this.gridProg = createProgram(gl, GRID_VS, GRID_FS);
    this.gridLoc = {
      uMVP: gl.getUniformLocation(this.gridProg, "uMVP"),
      uOrigin: gl.getUniformLocation(this.gridProg, "uOrigin"),
      uExtent: gl.getUniformLocation(this.gridProg, "uExtent"),
      uGridLod: gl.getUniformLocation(this.gridProg, "uGridLod"),
      uFadeRadius: gl.getUniformLocation(this.gridProg, "uFadeRadius"),
      uAlphaScale: gl.getUniformLocation(this.gridProg, "uAlphaScale"),
    };

    // Static unit quad for procedural GPU floor grid
    this.gridVao = gl.createVertexArray();
    gl.bindVertexArray(this.gridVao);
    this.gridBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1,  1, -1,  1,  1,
      -1, -1,  1,  1, -1,  1,
    ]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  _disposeBatch(b) {
    const gl = this.gl;
    if (!gl || !b) return;
    if (b.triVao) gl.deleteVertexArray(b.triVao);
    if (b.triBuf) gl.deleteBuffer(b.triBuf);
    if (b.fbTriVao) gl.deleteVertexArray(b.fbTriVao);
    if (b.fbTriBuf) gl.deleteBuffer(b.fbTriBuf);
    if (b.slabVao) gl.deleteVertexArray(b.slabVao);
    if (b.slabBuf) gl.deleteBuffer(b.slabBuf);
    if (b.lineVao) gl.deleteVertexArray(b.lineVao);
    if (b.lineBuf) gl.deleteBuffer(b.lineBuf);
    if (b.rimVao) gl.deleteVertexArray(b.rimVao);
    if (b.rimBuf) gl.deleteBuffer(b.rimBuf);
  }

  _disposeGpuMeshes() {
    this._disposeBatch(this.batches.clean);
    if (this.batches.raw && this.batches.raw !== this.batches.clean) {
      this._disposeBatch(this.batches.raw);
    }
    this.batches.clean = null;
    this.batches.raw = null;
    this._builtModes = { clean: false, raw: false };
    this._capsBuilt = false;
    this.sceneItems = [];
    this.gpuMeshes.clear();
  }

  _buildStaticBatch(items, useClean) {
    const gl = this.gl;
    if (!gl || items.length === 0) return null;

    let triVertTotal = 0;
    let fbTriVertTotal = 0;
    let slabVertTotal = 0;
    let lineVertTotal = 0;
    let rimVertTotal = 0;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const src = useClean ? it._cleanSrc : it._rawSrc;
      if (!src) continue;
      if (it.isFallback) fbTriVertTotal += src.triVertCount;
      else triVertTotal += src.triVertCount;
      slabVertTotal += src.slabVertCount;
      lineVertTotal += (src.lines?.length || 0) / 3;
      rimVertTotal += (src.rimLines?.length || 0) / 3;
    }

    const triData = new Float32Array(triVertTotal * 7);
    const fbTriData = new Float32Array(fbTriVertTotal * 7);
    const slabData = new Float32Array(slabVertTotal * 7);
    const lineData = new Float32Array(lineVertTotal * 4);
    const rimData = new Float32Array(rimVertTotal * 4);

    let tp = 0, ftp = 0, sp = 0, lp = 0, rp = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const src = useClean ? it._cleanSrc : it._rawSrc;
      if (!src) continue;
      const id = it.itemId;

      const tv = src.triVerts;
      if (it.isFallback) {
        for (let k = 0; k < tv.length; k += 6) {
          fbTriData[ftp++] = tv[k];     fbTriData[ftp++] = tv[k + 1]; fbTriData[ftp++] = tv[k + 2];
          fbTriData[ftp++] = tv[k + 3]; fbTriData[ftp++] = tv[k + 4]; fbTriData[ftp++] = tv[k + 5];
          fbTriData[ftp++] = id;
        }
      } else {
        for (let k = 0; k < tv.length; k += 6) {
          triData[tp++] = tv[k];     triData[tp++] = tv[k + 1]; triData[tp++] = tv[k + 2];
          triData[tp++] = tv[k + 3]; triData[tp++] = tv[k + 4]; triData[tp++] = tv[k + 5];
          triData[tp++] = id;
        }
      }

      const sv = src.slabVerts;
      for (let k = 0; k < sv.length; k += 6) {
        slabData[sp++] = sv[k];     slabData[sp++] = sv[k + 1]; slabData[sp++] = sv[k + 2];
        slabData[sp++] = sv[k + 3]; slabData[sp++] = sv[k + 4]; slabData[sp++] = sv[k + 5];
        slabData[sp++] = id;
      }

      const lv = src.lines;
      for (let k = 0; k < lv.length; k += 3) {
        lineData[lp++] = lv[k]; lineData[lp++] = lv[k + 1]; lineData[lp++] = lv[k + 2];
        lineData[lp++] = id;
      }

      const rv = src.rimLines;
      for (let k = 0; k < rv.length; k += 3) {
        rimData[rp++] = rv[k]; rimData[rp++] = rv[k + 1]; rimData[rp++] = rv[k + 2];
        rimData[rp++] = id;
      }
    }

    const makePosNormIdVao = (arr) => {
      if (arr.length === 0) return { vao: null, buf: null };
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 28, 12);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 28, 24);
      gl.bindVertexArray(null);
      return { vao, buf };
    };

    const makePosIdVao = (arr) => {
      if (arr.length === 0) return { vao: null, buf: null };
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 16, 12);
      gl.bindVertexArray(null);
      return { vao, buf };
    };

    const triG = makePosNormIdVao(triData);
    const fbTriG = makePosNormIdVao(fbTriData);
    const slabG = makePosNormIdVao(slabData);
    const lineG = makePosIdVao(lineData);
    const rimG = makePosIdVao(rimData);

    return {
      triVao: triG.vao,
      triBuf: triG.buf,
      triVertCount: triVertTotal,
      fbTriVao: fbTriG.vao,
      fbTriBuf: fbTriG.buf,
      fbTriVertCount: fbTriVertTotal,
      slabVao: slabG.vao,
      slabBuf: slabG.buf,
      slabVertCount: slabVertTotal,
      lineVao: lineG.vao,
      lineBuf: lineG.buf,
      lineCount: lineVertTotal,
      rimVao: rimG.vao,
      rimBuf: rimG.buf,
      rimCount: rimVertTotal,
    };
  }

  _ensureModeBuilt(useClean) {
    const modeKey = useClean ? "clean" : "raw";
    if (this._builtModes?.[modeKey] || this.sceneItems.length === 0) return;

    const srcField = useClean ? "_cleanSrc" : "_rawSrc";
    for (let i = 0; i < this.sceneItems.length; i++) {
      const it = this.sceneItems[i];
      const gm = this.gpuMeshes.get(it.key);
      if (it._nav) {
        const mesh = buildWorldMesh(it._nav, it._xform3d, modeKey);
        it[srcField] = mesh[modeKey];
        if (gm) {
          if (useClean) {
            gm.cleanPickTris = mesh.cleanPickTris;
            gm.cleanTriCount = mesh.cleanTriCount;
          } else {
            gm.pickTris = mesh.pickTris;
            gm.triCount = mesh.triCount;
          }
        }
      } else if (it._fbRect) {
        const mesh = buildFallbackQuadMesh(it._fbRect, it._fbY);
        if (mesh) {
          it[srcField] = mesh[modeKey];
          if (gm) {
            if (useClean) {
              gm.cleanPickTris = mesh.cleanPickTris;
              gm.cleanTriCount = mesh.cleanTriCount;
            } else {
              gm.pickTris = mesh.pickTris;
              gm.triCount = mesh.triCount;
            }
          }
        }
      }
    }

    if (this.gl) {
      this.batches[modeKey] = this._buildStaticBatch(this.sceneItems, useClean);
    }
    for (const it of this.sceneItems) it[srcField] = null;
    if (!this._builtModes) this._builtModes = { clean: false, raw: false };
    this._builtModes[modeKey] = true;
  }

  _getActiveBatch(useClean) {
    const modeKey = useClean ? "clean" : "raw";
    if (!this.batches[modeKey] && this.sceneItems.length > 0) {
      this._ensureModeBuilt(useClean);
    }
    return this.batches[modeKey] || this.batches.clean || this.batches.raw;
  }

  _rebuildGpuScene() {
    this._disposeGpuMeshes();
    this._shadowDirty = true;
    if (!this.spatial) return;

    const useClean = Boolean(this.options.clean);
    const modeKey = useClean ? "clean" : "raw";
    const includeCaps = Boolean(this.options.caps);
    this._capsBuilt = includeCaps;

    const items = [];
    let nextId = 0;

    const addItem = (key, meta, mesh, srcRef) => {
      if (!mesh || nextId >= MAX_BATCH_ITEMS) return;
      const itemId = nextId++;
      this.gpuMeshes.set(key, {
        pickTris: mesh.pickTris,
        triCount: mesh.triCount,
        cleanPickTris: mesh.cleanPickTris,
        cleanTriCount: mesh.cleanTriCount,
        bounds3d: mesh.bounds3d,
        meanCenter: mesh.meanCenter,
        meanY: mesh.meanY,
        isFallback: Boolean(mesh.isFallback),
      });
      items.push({
        key,
        itemId,
        ...meta,
        isFallback: Boolean(mesh.isFallback),
        _nav: srcRef.nav || null,
        _xform3d: srcRef.xform3d || null,
        _fbRect: srcRef.fbRect || null,
        _fbY: srcRef.fbY || 0,
        _cleanSrc: useClean ? mesh.clean : null,
        _rawSrc: useClean ? null : mesh.raw,
      });
    };

    for (let i = 0; i < this.spatial.rooms.length; i++) {
      const rm = this.spatial.rooms[i];
      const nav = this.navMap.get(rm.prefab);
      const mesh = nav
        ? buildWorldMesh(nav, rm.xform3d, modeKey)
        : buildFallbackQuadMesh(rm.rectXZ, rm.portalCenter[1]);
      addItem(
        `r:${rm.idx}`,
        { isCap: false, roomPos: i, room: rm, idx: rm.idx },
        mesh,
        nav ? { nav, xform3d: rm.xform3d } : { fbRect: rm.rectXZ, fbY: rm.portalCenter[1] }
      );
    }

    if (includeCaps) {
      for (let ci = 0; ci < this.spatial.caps.length; ci++) {
        const cap = this.spatial.caps[ci];
        if (cap.inaccessible) continue;
        const nav = cap.hasXform && cap.prefab ? this.navMap.get(cap.prefab) : null;
        const mesh = nav
          ? buildWorldMesh(nav, cap.xform3d, modeKey)
          : (cap.hasRect && cap.rectXZ ? buildFallbackQuadMesh(cap.rectXZ, cap.pos[1]) : null);
        addItem(
          `c:${ci}`,
          { isCap: true, capIdx: ci, idx: ci },
          mesh,
          nav ? { nav, xform3d: cap.xform3d } : { fbRect: cap.rectXZ, fbY: cap.pos[1] }
        );
      }
    }

    this.sceneItems = items;
    if (this.gl && items.length > 0) {
      // Upload only the active Clean/Raw batch and immediately free CPU vertex arrays
      this.batches[modeKey] = this._buildStaticBatch(items, useClean);
    }
    for (const it of items) {
      it._cleanSrc = null;
      it._rawSrc = null;
    }
    this._builtModes[modeKey] = true;
  }

  setCameraSettings(patch) {
    if (!patch || typeof patch !== "object") return;
    if (typeof patch.orbitSensitivity === "number" && Number.isFinite(patch.orbitSensitivity)) {
      this.camSettings.orbitSensitivity = clamp(patch.orbitSensitivity, 0.3, 3.0);
    }
    if (typeof patch.zoomSensitivity === "number" && Number.isFinite(patch.zoomSensitivity)) {
      this.camSettings.zoomSensitivity = clamp(patch.zoomSensitivity, 0.3, 3.0);
    }
    if (typeof patch.invertOrbitY === "boolean") {
      this.camSettings.invertOrbitY = patch.invertOrbitY;
    }
  }

  setVisualSettings(patch) {
    if (!patch || typeof patch !== "object") return;
    if (typeof patch.shadows === "boolean") {
      this.visualSettings.shadows = patch.shadows;
      if (patch.shadows) this._shadowDirty = true;
    }
    this.scheduleRender();
  }

  setHeldKey(key, isDown, modifiers = null) {
    if (modifiers) {
      this.shiftHeld = Boolean(modifiers.shiftKey);
      this.altHeld = Boolean(modifiers.altKey);
    }
    if (isDown) {
      if (this.heldKeys.has(key)) return;
      this._userMovedSinceLayout = true;
      this._clearZoomGesture(false);
      this.heldKeys.add(key);
      this.scheduleRender();
    } else {
      this.heldKeys.delete(key);
      if (this.heldKeys.size > 0) this.scheduleRender();
    }
  }

  setModifiers(shiftKey, altKey) {
    this.shiftHeld = Boolean(shiftKey);
    this.altHeld = Boolean(altKey);
  }

  clearHeldKeys() {
    this.heldKeys.clear();
    this.shiftHeld = false;
    this.altHeld = false;
  }

  _effectiveZHalf() {
    return Math.max(Z_HALF, (this.layoutRadius || 0) * 4);
  }

  /**
   * Constructs a parallel world-space 3D orthographic picking ray from CSS pixel (sx, sy).
   */
  _screenToRay(sx, sy, state = this.cam) {
    const b = computeCameraBasis(state.yaw, state.pitch);
    const zHalf = this._effectiveZHalf();
    const invZ = 1 / Math.max(0.05, state.zoom);
    const offR = (sx - this.width * 0.5) * invZ;
    const offU = -(sy - this.height * 0.5) * invZ;
    return {
      ox: state.tx + offR * b.rx + offU * b.ux + b.fx * zHalf,
      oy: state.ty + offR * b.ry + offU * b.uy + b.fy * zHalf,
      oz: state.tz + offR * b.rz + offU * b.uz + b.fz * zHalf,
      dx: -b.fx,
      dy: -b.fy,
      dz: -b.fz,
      zHalf,
      basis: b,
    };
  }

  /**
   * Intersects orthographic screen ray (sx, sy) with horizontal plane y = planeY.
   * Returns null when viewing nearly edge-on (|sin(pitch)| < 0.22).
   */
  _screenToHorizontalPlane(sx, sy, planeY, state = this.cam) {
    const ray = this._screenToRay(sx, sy, state);
    if (Math.abs(ray.dy) < 0.22) return null;
    const t = (planeY - ray.oy) / ray.dy;
    return [ray.ox + ray.dx * t, planeY, ray.oz + ray.dz * t];
  }

  /**
   * Silently snaps target along the center view ray onto the exact room/floor centered on screen.
   * Because orthographic projection is invariant to shifts along `fwd`, literally 0.000px move on
   * screen (zero jump), yet subsequent orbiting rotates cleanly right around the centered room!
   */
  _recenterTargetAlongViewRay() {
    if (!this.spatial) return;
    const b = computeCameraBasis(this.cam.yaw, this.cam.pitch);
    const hit = this._pick3D(this.width * 0.5, this.height * 0.5, this.cam);
    let k = null;

    if (hit) {
      k = (hit.point[0] - this.cam.tx) * b.fx
        + (hit.point[1] - this.cam.ty) * b.fy
        + (hit.point[2] - this.cam.tz) * b.fz;
    } else {
      // Screen center is in an empty gap — project nearest room center onto the view ray
      const maxPerp = Math.max(60, 120 / Math.max(0.2, this.cam.zoom));
      let bestPerpSq = maxPerp * maxPerp;
      let bestAlong = null;
      for (const rm of this.spatial.rooms) {
        const m = this.gpuMeshes.get(`r:${rm.idx}`);
        const c = m ? m.meanCenter : rm.portalCenter;
        const vx = c[0] - this.cam.tx;
        const vy = c[1] - this.cam.ty;
        const vz = c[2] - this.cam.tz;
        const along = vx * b.fx + vy * b.fy + vz * b.fz;
        const perpSq = (vx * vx + vy * vy + vz * vz) - along * along;
        if (perpSq < bestPerpSq) {
          bestPerpSq = perpSq;
          bestAlong = along;
        }
      }
      if (bestAlong !== null) {
        k = bestAlong;
      } else if (Math.abs(b.fy) > 0.34) {
        k = (this.layoutMeanY - this.cam.ty) / b.fy;
      }
    }

    if (k !== null && Number.isFinite(k)) {
      this.cam.tx += k * b.fx;
      this.cam.ty += k * b.fy;
      this.cam.tz += k * b.fz;
      this.goal.tx = this.cam.tx;
      this.goal.ty = this.cam.ty;
      this.goal.tz = this.cam.tz;
      this._clampTargetToBounds();
      this.cam.tx = this.goal.tx;
      this.cam.ty = this.goal.ty;
      this.cam.tz = this.goal.tz;
      this._syncTargetArray();
    }
  }

  /**
   * Exact 3D ray-cast against all rooms & caps. Returns closest hit `{ kind, idx, room|cap, t, point }`.
   */
  _pick3D(sx, sy, state = this.cam) {
    if (!this.spatial) return null;
    const useClean = this.options.clean;
    if (this.sceneItems.length > 0 && !this._builtModes?.[useClean ? "clean" : "raw"]) {
      this._ensureModeBuilt(useClean);
    }
    const ray = this._screenToRay(sx, sy, state);
    let bestT = 2 * ray.zHalf;
    let bestHit = null;

    const testEntry = (kind, idx, obj, mesh) => {
      if (!mesh || !mesh.bounds3d) return;
      const tris = (useClean && mesh.cleanPickTris) ? mesh.cleanPickTris : mesh.pickTris;
      const count = (useClean && mesh.cleanPickTris) ? mesh.cleanTriCount : mesh.triCount;
      if (!tris || count === 0) return;
      const boxT = rayIntersectsAABB(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, mesh.bounds3d);
      if (boxT >= bestT) return;
      const hitT = rayIntersectsMesh(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, tris, count, bestT);
      if (hitT < bestT) {
        bestT = hitT;
        bestHit = {
          kind,
          idx,
          room: kind === "room" ? obj : null,
          cap: kind === "cap" ? obj : null,
          t: hitT,
          point: [
            ray.ox + ray.dx * hitT,
            ray.oy + ray.dy * hitT,
            ray.oz + ray.dz * hitT,
          ],
        };
      }
    };

    for (const rm of this.spatial.rooms) {
      testEntry("room", rm.idx, rm, this.gpuMeshes.get(`r:${rm.idx}`));
    }
    if (this.options.caps) {
      for (let ci = 0; ci < this.spatial.caps.length; ci++) {
        const cap = this.spatial.caps[ci];
        if (cap.inaccessible) continue;
        testEntry("cap", ci, cap, this.gpuMeshes.get(`c:${ci}`));
      }
    }

    return bestHit;
  }

  _watchDevicePixelRatio() {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    if (this._dprMediaQuery && this._dprListener) {
      if (typeof this._dprMediaQuery.removeEventListener === "function") {
        this._dprMediaQuery.removeEventListener("change", this._dprListener);
      } else if (typeof this._dprMediaQuery.removeListener === "function") {
        this._dprMediaQuery.removeListener(this._dprListener);
      }
      this._dprMediaQuery = null;
      this._dprListener = null;
    }
    const dpr = window.devicePixelRatio || 1;
    const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
    if (!mq) return;
    const onDprChange = () => {
      this._watchDevicePixelRatio();
      this.resize();
    };
    this._dprMediaQuery = mq;
    this._dprListener = onDprChange;
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onDprChange, { once: true });
    } else if (typeof mq.addListener === "function") {
      mq.addListener(onDprChange);
    }
  }

  _bindEvents() {
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);
    this._watchDevicePixelRatio();

    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    this.canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.button !== 2 && e.button !== 1) return;
      this.canvas.focus({ preventScroll: true });
      this.canvas.setPointerCapture(e.pointerId);
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      // Two-finger touch pinch / pan
      if (this.activePointers.size === 2) {
        const pts = Array.from(this.activePointers.values());
        this.drag = null;
        this.pinchState = {
          dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
          cx: (pts[0].x + pts[1].x) * 0.5,
          cy: (pts[0].y + pts[1].y) * 0.5,
        };
        return;
      }

      // Orthographic CAD Controls:
      // - Left Drag / Middle Drag: Ground-locked XZ pan (free 3D screen-plane pan when side-on)
      // - Right Drag (or Shift+Drag): Zero-jump center-ray turntable orbit (-90°..+90° pitch)
      let mode = "pan";
      if (e.button === 2 || (e.shiftKey && (e.button === 0 || e.button === 1))) {
        mode = "orbit";
      }

      // Stop any lingering preset/zoom ease right where the viewport is (zero jump on grab)
      this._autoTransition = false;
      this.goal = { ...this.cam };
      this._clearZoomGesture(true);

      if (mode === "orbit") {
        this._recenterTargetAlongViewRay();
      }

      this.drag = {
        pointerId: e.pointerId,
        mode,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        button: e.button,
      };
      this.canvas.style.cursor = mode === "orbit" ? "grabbing" : "move";
    });

    this.canvas.addEventListener("pointermove", (e) => {
      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      // Two-finger pinch zoom + pan
      if (this.activePointers.size === 2 && this.pinchState) {
        this._userMovedSinceLayout = true;
        this._clearZoomGesture(true);
        const pts = Array.from(this.activePointers.values());
        const nextDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const nextCx = (pts[0].x + pts[1].x) * 0.5;
        const nextCy = (pts[0].y + pts[1].y) * 0.5;
        this._panTargetByScreenDelta(nextCx - this.pinchState.cx, nextCy - this.pinchState.cy, true);
        if (this.pinchState.dist > 10 && nextDist > 10) {
          const rect = this.canvas.getBoundingClientRect();
          this._zoomAtScreen(nextCx - rect.left, nextCy - rect.top, nextDist / this.pinchState.dist, true);
        }
        this.pinchState = { dist: nextDist, cx: nextCx, cy: nextCy };
        this.scheduleRender();
        return;
      }

      if (this.drag && this.drag.pointerId === e.pointerId) {
        const dx = e.clientX - this.drag.lastX;
        const dy = e.clientY - this.drag.lastY;
        this.drag.lastX = e.clientX;
        this.drag.lastY = e.clientY;
        if (Math.hypot(e.clientX - this.drag.startX, e.clientY - this.drag.startY) > 4) {
          this.drag.moved = true;
          this._userMovedSinceLayout = true;
        }

        if (this.drag.mode === "orbit") {
          // 1:1 turntable orbit around the viewport floor pivot
          const sens = this.camSettings.orbitSensitivity;
          const ySign = this.camSettings.invertOrbitY ? -1 : 1;
          this.cam.yaw -= dx * 0.098 * sens;
          this.cam.pitch = clamp(this.cam.pitch + dy * 0.084 * sens * ySign, MIN_PITCH, TOP_PITCH);
          this.goal.yaw = this.cam.yaw;
          this.goal.pitch = this.cam.pitch;
          if (Math.abs(this.cam.pitch) < 84) {
            this.savedIsoPitch = this.cam.pitch;
          }
          this._notifyViewChange();
        } else {
          this._panTargetByScreenDelta(dx, dy, true);
        }
        this.scheduleRender();
        return;
      }

      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      // Suppress hover raycasts & tooltip DOM reflows during active scroll-wheel micro-shakes
      const wheelAnchor = this._lastWheelAnchor;
      if (wheelAnchor && (performance.now() - this._lastWheelMs) < ZOOM_HOVER_SUPPRESS_MS &&
          Math.hypot(wheelAnchor.sx - sx, wheelAnchor.sy - sy) < ZOOM_ANCHOR_DEADZONE_PX) {
        return;
      }

      const hit = this._pick3D(sx, sy);
      const changed =
        (hit?.kind !== this.hoveredHit?.kind) ||
        (hit?.idx !== this.hoveredHit?.idx);
      this.hoveredHit = hit;
      this.canvas.style.cursor = hit ? "pointer" : "grab";
      if (changed) this.scheduleRender();
      if (this.callbacks.onHover) {
        this.callbacks.onHover(hit, e.clientX, e.clientY);
      }
    });

    const endDrag = (e) => {
      this.activePointers.delete(e.pointerId);
      if (this.activePointers.size < 2) this.pinchState = null;

      if (!this.drag || this.drag.pointerId !== e.pointerId) return;
      const dragInfo = this.drag;
      this.drag = null;
      this.canvas.style.cursor = this.hoveredHit ? "pointer" : "grab";
      if (e.type === "pointercancel") return;

      const wasClick = !dragInfo.moved && dragInfo.button === 0;

      if (wasClick) {
        const rect = this.canvas.getBoundingClientRect();
        const hit = this._pick3D(e.clientX - rect.left, e.clientY - rect.top);
        if (hit?.kind === "room") {
          this.selectedRoomIdx = hit.idx;
          this.selectedCapIdx = null;
          if (this.callbacks.onSelectRoom) this.callbacks.onSelectRoom(hit.idx);
        } else if (hit?.kind === "cap") {
          this.selectedCapIdx = hit.idx;
          this.selectedRoomIdx = null;
          if (this.callbacks.onSelectCap) this.callbacks.onSelectCap(hit.idx);
        } else {
          this.selectedRoomIdx = null;
          this.selectedCapIdx = null;
          if (this.callbacks.onSelectRoom) this.callbacks.onSelectRoom(null);
        }
        this.scheduleRender();
      }
    };

    this.canvas.addEventListener("pointerup", endDrag);
    this.canvas.addEventListener("pointercancel", endDrag);
    this.canvas.addEventListener("lostpointercapture", (e) => {
      this.activePointers.delete(e.pointerId);
      if (this.drag && this.drag.pointerId === e.pointerId) {
        this.drag = null;
        this.canvas.style.cursor = "";
      }
      if (this.activePointers.size < 2) this.pinchState = null;
    });
    this.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this._contextLost = true;
      this._shadowReady = false;
    });
    this.canvas.addEventListener("webglcontextrestored", () => {
      this._contextLost = false;
      this.batches = { clean: null, raw: null };
      this._initGL();
      this.resize(true);
      if (this.spatial) this._rebuildGpuScene();
      this._shadowDirty = true;
      this.scheduleRender();
    });
    this.canvas.addEventListener("pointerleave", () => {
      if (this.hoveredHit) {
        this.hoveredHit = null;
        this.scheduleRender();
        if (this.callbacks.onHover) this.callbacks.onHover(null, 0, 0);
      }
    });

    // Double-click room or cap to smoothly center & frame it
    this.canvas.addEventListener("dblclick", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const hit = this._pick3D(e.clientX - rect.left, e.clientY - rect.top);
      if (hit?.kind === "room") {
        this.selectedRoomIdx = hit.idx;
        this.selectedCapIdx = null;
        if (this.callbacks.onSelectRoom) this.callbacks.onSelectRoom(hit.idx);
        this.focusRoom(hit.idx);
      } else if (hit?.kind === "cap") {
        this.selectedCapIdx = hit.idx;
        this.selectedRoomIdx = null;
        if (this.callbacks.onSelectCap) this.callbacks.onSelectCap(hit.idx);
        this.focusCap(hit.idx);
      }
    });

    // Smooth pixel-locked cursor zoom
    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      this._userMovedSinceLayout = true;

      let rawDelta = e.deltaY;
      if (e.deltaMode === 1) rawDelta *= 32;
      else if (e.deltaMode === 2) rawDelta *= 320;
      const delta = clamp(rawDelta, -180, 180);
      if (!delta) return;

      const rect = this.canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const sens = this.camSettings.zoomSensitivity * (e.ctrlKey ? 2.2 : 1.0);
      const zoomFactor = Math.exp(-delta * 0.0005075 * sens);
      this._zoomAtScreen(mx, my, zoomFactor, false);
      this.scheduleRender();
    }, { passive: false });
  }

  _clearZoomGesture(resetVelocity = true) {
    this.zoomAnchor = null;
    this._lastWheelAnchor = null;
    if (resetVelocity) this.zoomLogVel = 0;
  }

  _clampTargetToBounds() {
    if (!this.layoutBounds) return;
    const b = this.layoutBounds;
    const padXZ = Math.max(300, this.layoutRadius * 2.0);
    const padY = Math.max(180, this.layoutRadius * 1.2);
    this.goal.tx = clamp(this.goal.tx, b[0] - padXZ, b[3] + padXZ);
    this.goal.ty = clamp(this.goal.ty, b[1] - padY, b[4] + padY);
    this.goal.tz = clamp(this.goal.tz, b[2] - padXZ, b[5] + padXZ);
  }

  /**
   * Captures a hand-shake-stabilized world anchor under (mx, my) on the floor plane
   * (or screen plane when side-on) and smoothly springs `zoom` with 0.0px lateral wobble.
   */
  _zoomAtScreen(mx, my, zoomFactor, direct = false) {
    if (!Number.isFinite(zoomFactor) || zoomFactor <= 0) return;
    if (this._autoTransition) {
      this._autoTransition = false;
      this.goal.tx = this.cam.tx;
      this.goal.ty = this.cam.ty;
      this.goal.tz = this.cam.tz;
      this.goal.zoom = this.cam.zoom;
      this.zoomLogVel = 0;
    } else if (direct && !this.zoomAnchor) {
      this.goal.zoom = this.cam.zoom;
      this.zoomLogVel = 0;
    }
    const nextGoalZoom = clamp(this.goal.zoom * zoomFactor, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(nextGoalZoom - this.goal.zoom) < 1e-6 &&
        Math.abs(this.cam.zoom - nextGoalZoom) < 1e-6) {
      return;
    }

    const now = performance.now();
    this._lastWheelMs = now;
    const groundLocked = Math.abs(this.cam.pitch) >= GROUND_PAN_MIN_PITCH;

    // Reuse the active/recent scroll anchor within a 32px hand-shake deadzone so rolling
    // the wheel in & out with micro-shakes never shifts or jerks the zoom pivot sideways
    let anchor = null;
    const prev = !direct ? (this.zoomAnchor || this._lastWheelAnchor) : null;
    if (prev &&
        prev.groundLocked === groundLocked &&
        (this.zoomAnchor || (now - prev.timeMs) < ZOOM_GESTURE_HOLD_MS) &&
        Math.hypot(prev.sx - mx, prev.sy - my) < ZOOM_ANCHOR_DEADZONE_PX) {
      anchor = prev;
      anchor.timeMs = now;
    } else {
      let worldPt = groundLocked
        ? this._screenToHorizontalPlane(mx, my, this.cam.ty, this.cam)
        : null;
      if (!worldPt) {
        const b = computeCameraBasis(this.cam.yaw, this.cam.pitch);
        const invZ = 1 / Math.max(0.05, this.cam.zoom);
        const offR = (mx - this.width * 0.5) * invZ;
        const offU = -(my - this.height * 0.5) * invZ;
        worldPt = [
          this.cam.tx + offR * b.rx + offU * b.ux,
          this.cam.ty + offU * b.uy,
          this.cam.tz + offR * b.rz + offU * b.uz,
        ];
      }
      anchor = { sx: mx, sy: my, world: worldPt, groundLocked, timeMs: now };
    }

    this.goal.zoom = nextGoalZoom;

    if (direct) {
      this.cam.zoom = this.goal.zoom;
      this._clearZoomGesture(true);
      this._alignTargetToAnchor(anchor);
    } else {
      this.zoomAnchor = anchor;
      this._lastWheelAnchor = anchor;
    }
  }

  _alignTargetToAnchor(anchor) {
    if (!anchor) return;
    if (anchor.groundLocked && Math.abs(this.cam.pitch) >= GROUND_PAN_MIN_PITCH) {
      const nowPt = this._screenToHorizontalPlane(anchor.sx, anchor.sy, anchor.world[1], this.cam);
      if (nowPt) {
        this.goal.tx = this.cam.tx + (anchor.world[0] - nowPt[0]);
        this.goal.tz = this.cam.tz + (anchor.world[2] - nowPt[2]);
        this.goal.ty = this.cam.ty;
        this._clampTargetToBounds();
        this.cam.tx = this.goal.tx;
        this.cam.ty = this.goal.ty;
        this.cam.tz = this.goal.tz;
        this._syncTargetArray();
        return;
      }
    }

    const b = computeCameraBasis(this.cam.yaw, this.cam.pitch);
    const invZ = 1 / Math.max(0.05, this.cam.zoom);
    const offR = (anchor.sx - this.width * 0.5) * invZ;
    const offU = -(anchor.sy - this.height * 0.5) * invZ;
    this.goal.tx = anchor.world[0] - (offR * b.rx + offU * b.ux);
    this.goal.ty = anchor.world[1] - (offU * b.uy);
    this.goal.tz = anchor.world[2] - (offR * b.rz + offU * b.uz);
    this._clampTargetToBounds();
    this.cam.tx = this.goal.tx;
    this.cam.ty = this.goal.ty;
    this.cam.tz = this.goal.tz;
    this._syncTargetArray();
  }

  /**
   * Ground-locked 1:1 horizontal XZ pan when tilted/top-down (never drifts into empty sky!),
   * seamlessly switching to 1:1 screen-plane pan (including vertical Y) when viewing side-on.
   */
  _panTargetByScreenDelta(dx, dy, direct = false) {
    this._clearZoomGesture(direct);
    if (Math.abs(this.cam.pitch) >= GROUND_PAN_MIN_PITCH) {
      const a = this._screenToHorizontalPlane(this.width * 0.5, this.height * 0.5, this.cam.ty, this.cam);
      const b = this._screenToHorizontalPlane(this.width * 0.5 - dx, this.height * 0.5 - dy, this.cam.ty, this.cam);
      if (a && b) {
        this.goal.tx += b[0] - a[0];
        this.goal.tz += b[2] - a[2];
        this._clampTargetToBounds();
        if (direct) {
          this.cam.tx = this.goal.tx;
          this.cam.tz = this.goal.tz;
          this._syncTargetArray();
        }
        return;
      }
    }

    const b = computeCameraBasis(this.cam.yaw, this.cam.pitch);
    const invZ = 1 / Math.max(0.05, this.cam.zoom);
    const wx = -dx * invZ;
    const wy = dy * invZ;
    this.goal.tx += wx * b.rx + wy * b.ux;
    this.goal.ty += wy * b.uy;
    this.goal.tz += wx * b.rz + wy * b.uz;
    this._clampTargetToBounds();
    if (direct) {
      this.cam.tx = this.goal.tx;
      this.cam.ty = this.goal.ty;
      this.cam.tz = this.goal.tz;
      this._syncTargetArray();
    }
  }

  resize(force = false) {
    const parent = this.canvas.parentElement;
    const w = parent ? parent.clientWidth : window.innerWidth;
    const h = parent ? parent.clientHeight : window.innerHeight;
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    // Conservative 1.5x WebGL backing store cap cuts HiDPI fillrate by ~44% while keeping overlay text razor-sharp
    const nextGlDpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const nextW = Math.max(1, w);
    const nextH = Math.max(1, h);

    const glW = Math.max(1, Math.round(nextW * nextGlDpr));
    const glH = Math.max(1, Math.round(nextH * nextGlDpr));
    const ovW = Math.max(1, Math.round(nextW * nextDpr));
    const ovH = Math.max(1, Math.round(nextH * nextDpr));

    if (!force
        && this.canvas.width === glW
        && this.canvas.height === glH
        && this.overlay.width === ovW
        && this.overlay.height === ovH
        && this.width === nextW
        && this.height === nextH
        && this.dpr === nextDpr
        && this.glDpr === nextGlDpr) {
      return;
    }

    this.dpr = nextDpr;
    this.glDpr = nextGlDpr;
    this.width = nextW;
    this.height = nextH;
    this._clearZoomGesture(false);

    this.canvas.width = glW;
    this.canvas.height = glH;
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;

    this.overlay.width = ovW;
    this.overlay.height = ovH;
    this.overlay.style.width = `${this.width}px`;
    this.overlay.style.height = `${this.height}px`;

    if (this.gl) {
      this.gl.viewport(0, 0, glW, glH);
    }

    if (this.spatial || (w > 0 && h > 0)) {
      this.scheduleRender();
    }
  }

  setLayout(spatial, summary, navMap) {
    this.spatial = spatial;
    this.summary = summary;
    this.navMap = navMap || new Map();
    this.selectedRoomIdx = null;
    this.selectedCapIdx = null;
    this.hoveredHit = null;
    this._userMovedSinceLayout = false;

    this._rebuildGpuScene();

    if (spatial) {
      this._rebuildWorldExoSpawns();
      this.fitView(true);
    } else {
      this.worldExoSpawns = [];
      this.scheduleRender();
    }
  }

  clearLayout() {
    if (this.rafId) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.rafId);
      }
      this.rafId = 0;
    }
    this.lastFrameMs = 0;
    this._autoTransition = false;
    this._clearZoomGesture(false);
    this.clearHeldKeys();
    this.drag = null;
    this.activePointers.clear();
    this.pinchState = null;
    this.spatial = null;
    this.summary = null;
    this.navMap = new Map();
    this.worldExoSpawns = [];
    this.selectedRoomIdx = null;
    this.selectedCapIdx = null;
    this.hoveredHit = null;
    this.canvas.style.cursor = "";
    this._disposeGpuMeshes();
    this._shadowDirty = true;
    this.gpuMeshes?.clear();
    this.sceneItems = [];
    this._labelSpriteCache?.clear();
  }

  updateSummary(summary) {
    this.summary = summary;
    this._rebuildWorldExoSpawns();
    this.scheduleRender();
  }

  _rebuildWorldExoSpawns() {
    this.worldExoSpawns = [];
    if (!this.spatial || !this.summary) return;
    const rooms = this.spatial.rooms;
    const roomInfos = this.summary.roomInfos || [];
    for (let i = 0; i < rooms.length; i++) {
      const rm = rooms[i];
      const info = roomInfos[i];
      const pts = info?.exoPoints;
      if (!pts || pts.length === 0 || !rm.xform3d) continue;
      const worldPts = new Array(pts.length);
      for (let k = 0; k < pts.length; k++) {
        const [lx, ly, lz] = pts[k];
        worldPts[k] = transformNavVertex(lx, ly, lz, rm.xform3d);
      }
      this.worldExoSpawns.push({
        roomIdx: rm.idx,
        info,
        points: worldPts,
      });
    }
  }

  _recomputeLayoutBounds() {
    if (!this.spatial || this.spatial.rooms.length === 0) return null;
    let sumY = 0;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const expandBox = (b) => {
      if (b[0] < minX) minX = b[0];
      if (b[1] < minY) minY = b[1];
      if (b[2] < minZ) minZ = b[2];
      if (b[3] > maxX) maxX = b[3];
      if (b[4] > maxY) maxY = b[4];
      if (b[5] > maxZ) maxZ = b[5];
    };
    for (const rm of this.spatial.rooms) {
      const m = this.gpuMeshes.get(`r:${rm.idx}`);
      sumY += m ? m.meanY : rm.origin[1];
      if (m?.bounds3d) expandBox(m.bounds3d);
    }
    if (this.options.caps) {
      for (let ci = 0; ci < this.spatial.caps.length; ci++) {
        const cap = this.spatial.caps[ci];
        if (cap.inaccessible) continue;
        const m = this.gpuMeshes.get(`c:${ci}`);
        if (m?.bounds3d) expandBox(m.bounds3d);
      }
    }
    if (Number.isFinite(minX)) {
      this.layoutBounds = [minX, minY, minZ, maxX, maxY, maxZ];
      this.layoutRadius = Math.max(40, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5);
      this._shadowDirty = true;
    }
    return sumY / this.spatial.rooms.length;
  }

  setNavmeshes(navMap) {
    this.navMap = navMap || new Map();
    this._rebuildGpuScene();

    if (!this._userMovedSinceLayout && this.spatial) {
      this.fitView(true);
    } else {
      const nextMeanY = this._recomputeLayoutBounds();
      if (nextMeanY !== null) {
        this.layoutMeanY = nextMeanY;
      }
      this.scheduleRender();
    }
  }

  setOptions(patch) {
    const prevCaps = this.options.caps;
    if (patch && ("clean" in patch || "caps" in patch)) {
      this._shadowDirty = true;
    }
    Object.assign(this.options, patch);
    if (patch && "caps" in patch && patch.caps !== prevCaps) {
      if (this.options.caps && !this._capsBuilt && this.spatial) {
        this._rebuildGpuScene();
      }
      this._recomputeLayoutBounds();
      if (!this.options.caps) {
        if (this.hoveredHit?.kind === "cap") {
          this.hoveredHit = null;
          this.canvas.style.cursor = "";
          if (this.callbacks.onHover) this.callbacks.onHover(null, 0, 0);
        }
        if (this.selectedCapIdx !== null) {
          this.selectedCapIdx = null;
          if (this.callbacks.onSelectCap) this.callbacks.onSelectCap(null);
        }
      }
    }
    this.scheduleRender();
  }

  selectRoom(idx, centerCamera = false) {
    this.selectedRoomIdx = idx;
    this.selectedCapIdx = null;
    if (centerCamera && idx !== null) {
      this.focusRoom(idx);
      return;
    }
    this.scheduleRender();
  }

  selectCap(capIdx, centerCamera = false) {
    this.selectedCapIdx = capIdx;
    this.selectedRoomIdx = null;
    if (centerCamera && capIdx !== null) {
      this.focusCap(capIdx);
      return;
    }
    this.scheduleRender();
  }

  focusRoom(idx) {
    if (!this.spatial) return;
    const rm = this.spatial.rooms.find((r) => r.idx === idx);
    if (!rm) return;
    const m = this.gpuMeshes.get(`r:${rm.idx}`);
    const b = m?.bounds3d;
    const cx = b ? (b[0] + b[3]) * 0.5 : rm.portalCenter[0];
    const cy = b ? (b[1] + b[4]) * 0.5 : rm.portalCenter[1];
    const cz = b ? (b[2] + b[5]) * 0.5 : rm.portalCenter[2];
    const radius = b
      ? Math.max(12, Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]) * 0.5)
      : 22;
    this._frameSphere(cx, cy, cz, radius);
  }

  focusCap(capIdx) {
    if (!this.spatial || !this.spatial.caps[capIdx]) return;
    const cap = this.spatial.caps[capIdx];
    const m = this.gpuMeshes.get(`c:${capIdx}`);
    const b = m?.bounds3d;
    const cx = b ? (b[0] + b[3]) * 0.5 : cap.centerXZ[0];
    const cy = b ? (b[1] + b[4]) * 0.5 : cap.pos[1];
    const cz = b ? (b[2] + b[5]) * 0.5 : cap.centerXZ[1];
    const radius = b
      ? Math.max(10, Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]) * 0.5)
      : 16;
    this._frameSphere(cx, cy, cz, radius);
  }

  _frameSphere(cx, cy, cz, radiusMeters) {
    this._userMovedSinceLayout = true;
    this._clearZoomGesture(false);
    const availW = Math.max(160, this.width - 140);
    const availH = Math.max(160, this.height - 140);
    const desiredZoom = clamp(Math.min(availW, availH) / Math.max(18, radiusMeters * 2.4), MIN_ZOOM, 16);

    this.goal.tx = cx;
    this.goal.ty = cy;
    this.goal.tz = cz;
    this.goal.zoom = desiredZoom;
    this._autoTransition = true;
    this.scheduleRender();
  }

  isTopView() {
    return this.goal.pitch >= 88.5;
  }

  _notifyViewChange() {
    const isTop = this.isTopView();
    if (isTop !== this._lastNotifiedTop) {
      this._lastNotifiedTop = isTop;
      if (this.callbacks.onViewChange) {
        this.callbacks.onViewChange({
          isTopView: isTop,
          pitchDeg: this.goal.pitch,
          yawDeg: this.goal.yaw,
        });
      }
    }
  }

  toggleTopView() {
    this._clearZoomGesture(false);
    if (this.isTopView()) {
      this.goal.pitch = (Math.abs(this.savedIsoPitch) < 84 && this.savedIsoPitch > 5)
        ? this.savedIsoPitch
        : 44;
    } else {
      if (Math.abs(this.goal.pitch) < 84) this.savedIsoPitch = this.goal.pitch;
      this.goal.pitch = TOP_PITCH;
    }
    this._notifyViewChange();
    this.scheduleRender();
    return this.isTopView();
  }

  setViewPreset(preset) {
    this._clearZoomGesture(false);
    const curYaw = this.goal.yaw;
    if (preset === "top") {
      if (Math.abs(this.goal.pitch) < 84) this.savedIsoPitch = this.goal.pitch;
      this.goal.pitch = TOP_PITCH;
    } else if (preset === "bottom") {
      if (Math.abs(this.goal.pitch) < 84) this.savedIsoPitch = this.goal.pitch;
      this.goal.pitch = MIN_PITCH;
    } else if (preset === "front") {
      this.goal.yaw = curYaw + wrapAngleDelta(curYaw, 0);
      this.goal.pitch = 0;
    } else if (preset === "back") {
      this.goal.yaw = curYaw + wrapAngleDelta(curYaw, 180);
      this.goal.pitch = 0;
    } else if (preset === "right") {
      this.goal.yaw = curYaw + wrapAngleDelta(curYaw, 90);
      this.goal.pitch = 0;
    } else if (preset === "left") {
      this.goal.yaw = curYaw + wrapAngleDelta(curYaw, -90);
      this.goal.pitch = 0;
    } else if (preset === "iso") {
      this.goal.yaw = curYaw + wrapAngleDelta(curYaw, 35);
      this.goal.pitch = 44;
      this.savedIsoPitch = 44;
    }
    this._notifyViewChange();
    this.scheduleRender();
  }

  rotateQuarter(dir = 1) {
    this._clearZoomGesture(false);
    this.goal.yaw += 90 * (dir >= 0 ? 1 : -1);
    this.scheduleRender();
  }

  zoomByFactor(factor) {
    this._clearZoomGesture(false);
    this.goal.zoom = clamp(this.goal.zoom * Math.max(0.1, factor), MIN_ZOOM, MAX_ZOOM);
    this.scheduleRender();
  }

  fitView(instant = false) {
    if (!this.spatial || this.spatial.rooms.length === 0) return;
    this._clearZoomGesture(instant);

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let sumY = 0;
    const roomBoxes = [];

    const expand = (x, y, z) => {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    };

    for (const r of this.spatial.rooms) {
      const m = this.gpuMeshes.get(`r:${r.idx}`);
      sumY += m ? m.meanY : r.origin[1];
      if (m?.bounds3d) {
        const b = m.bounds3d;
        expand(b[0], b[1], b[2]);
        expand(b[3], b[4], b[5]);
        roomBoxes.push(b);
      } else {
        const ry = r.portalCenter[1];
        let rx0 = Infinity, rx1 = -Infinity, rz0 = Infinity, rz1 = -Infinity;
        for (const pt of r.rectXZ) {
          expand(pt[0], ry, pt[1]);
          if (pt[0] < rx0) rx0 = pt[0];
          if (pt[0] > rx1) rx1 = pt[0];
          if (pt[1] < rz0) rz0 = pt[1];
          if (pt[1] > rz1) rz1 = pt[1];
        }
        if (Number.isFinite(rx0)) roomBoxes.push([rx0, ry - 0.5, rz0, rx1, ry + 0.5, rz1]);
      }
    }
    if (this.options.caps) {
      for (let ci = 0; ci < this.spatial.caps.length; ci++) {
        const cap = this.spatial.caps[ci];
        if (cap.inaccessible) continue;
        const m = this.gpuMeshes.get(`c:${ci}`);
        if (m?.bounds3d) {
          const b = m.bounds3d;
          expand(b[0], b[1], b[2]);
          expand(b[3], b[4], b[5]);
          roomBoxes.push(b);
        }
      }
    }

    if (!Number.isFinite(minX) || roomBoxes.length === 0) return;
    this.layoutMeanY = sumY / this.spatial.rooms.length;
    this.layoutBounds = [minX, minY, minZ, maxX, maxY, maxZ];
    this.layoutRadius = Math.max(40, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5);

    const b = computeCameraBasis(this.goal.yaw, this.goal.pitch);
    const hudRect = typeof this.callbacks.getHudObstacleRect === "function"
      ? this.callbacks.getHudObstacleRect()
      : null;
    const fit = computeTightCameraFit(roomBoxes, b, this.width, this.height, hudRect);
    if (!fit) return;

    this.goal.tx = fit.tx;
    this.goal.ty = fit.ty;
    this.goal.tz = fit.tz;
    this.goal.zoom = fit.zoom;

    if (instant) {
      this._autoTransition = false;
      this.cam = { ...this.goal };
      this._syncTargetArray();
    } else {
      this._autoTransition = true;
    }
    this._notifyViewChange();
    this.scheduleRender();
  }

  _syncTargetArray() {
    this.target[0] = this.cam.tx;
    this.target[1] = this.cam.ty;
    this.target[2] = this.cam.tz;
  }

  _applyKeyboardFlight(dt) {
    if (this.heldKeys.size === 0) return false;
    const b = computeCameraBasis(this.goal.yaw, this.goal.pitch);
    const invZ = 1 / Math.max(0.05, this.goal.zoom);
    const speedMul = this.shiftHeld ? 2.4 : (this.altHeld ? 0.32 : 1.0);
    const moveM = 560 * speedMul * dt * invZ;

    let moved = false;
    const forward = (this.heldKeys.has("w") || this.heldKeys.has("arrowup") ? 1 : 0)
      - (this.heldKeys.has("s") || this.heldKeys.has("arrowdown") ? 1 : 0);
    const strafe = (this.heldKeys.has("d") || this.heldKeys.has("arrowright") ? 1 : 0)
      - (this.heldKeys.has("a") || this.heldKeys.has("arrowleft") ? 1 : 0);
    const zoomDir = (this.heldKeys.has("=") || this.heldKeys.has("+") ? 1 : 0)
      - (this.heldKeys.has("-") || this.heldKeys.has("_") ? 1 : 0);

    if (strafe !== 0) {
      this.goal.tx += strafe * moveM * b.rx;
      this.goal.tz += strafe * moveM * b.rz;
      moved = true;
    }

    if (forward !== 0) {
      if (Math.abs(this.goal.pitch) < GROUND_PAN_MIN_PITCH) {
        this.goal.ty += forward * moveM;
      } else {
        const yawRad = this.goal.yaw * DEG_TO_RAD;
        const gFwdX = -Math.sin(yawRad);
        const gFwdZ = Math.cos(yawRad);
        const dirSign = this.goal.pitch < 0 ? -1 : 1;
        this.goal.tx += forward * dirSign * moveM * gFwdX;
        this.goal.tz += forward * dirSign * moveM * gFwdZ;
      }
      moved = true;
    }

    if (zoomDir !== 0) {
      const zoomFactor = Math.exp(zoomDir * 1.65 * speedMul * dt);
      this.goal.zoom = clamp(this.goal.zoom * zoomFactor, MIN_ZOOM, MAX_ZOOM);
      moved = true;
    }

    if (moved) {
      this._autoTransition = false;
      this._clampTargetToBounds();
    }
    return moved;
  }

  _stepCamera(nowMs) {
    let dt;
    if (this.lastFrameMs > 0) {
      const rawDt = (nowMs - this.lastFrameMs) / 1000;
      dt = clamp(rawDt, 0.001, 0.05);
      // Track real monitor refresh interval (60Hz/144Hz/240Hz) so waking from idle never lurches on frame 1
      if (rawDt >= 1 / 360 && rawDt <= 1 / 25) {
        this._estFrameDt = lerp(this._estFrameDt, rawDt, 0.2);
      }
    } else {
      dt = this._estFrameDt;
    }
    this.lastFrameMs = nowMs;

    const keyActive = this._applyKeyboardFlight(dt);
    const alpha = 1 - Math.exp(-16 * dt);

    const c = this.cam;
    const g = this.goal;
    c.yaw = lerp(c.yaw, g.yaw, alpha);
    c.pitch = lerp(c.pitch, g.pitch, alpha);

    // Exact analytical critically-damped spring (zeta=1) on log(zoom):
    // C1 continuous velocity eliminates discrete scroll-wheel jerk & sawtooth pumping with zero overshoot
    const logCur = Math.log(Math.max(0.05, c.zoom));
    const logGoal = Math.log(Math.max(0.05, g.zoom));
    const x0 = logCur - logGoal;
    const v0 = this.zoomLogVel;
    const e = Math.exp(-ZOOM_SPRING_OMEGA * dt);
    const c2 = v0 + ZOOM_SPRING_OMEGA * x0;
    const x1 = (x0 + c2 * dt) * e;
    const v1 = (v0 - c2 * ZOOM_SPRING_OMEGA * dt) * e;
    this.zoomLogVel = v1;
    c.zoom = clamp(Math.exp(logGoal + x1), MIN_ZOOM, MAX_ZOOM);

    if (this.zoomAnchor) {
      this._alignTargetToAnchor(this.zoomAnchor);
    } else {
      c.tx = lerp(c.tx, g.tx, alpha);
      c.ty = lerp(c.ty, g.ty, alpha);
      c.tz = lerp(c.tz, g.tz, alpha);
    }

    const epsPos = Math.max(0.004, 0.05 / Math.max(0.2, c.zoom));
    const zoomSettled = Math.abs(x1) < 0.0004 && Math.abs(v1) < 0.004;
    const settled =
      zoomSettled &&
      Math.abs(c.tx - g.tx) < epsPos &&
      Math.abs(c.ty - g.ty) < epsPos &&
      Math.abs(c.tz - g.tz) < epsPos &&
      Math.abs(c.yaw - g.yaw) < 0.012 &&
      Math.abs(c.pitch - g.pitch) < 0.012;

    if (settled) {
      this._autoTransition = false;
      c.zoom = g.zoom;
      this.zoomLogVel = 0;
      c.yaw = g.yaw;
      c.pitch = g.pitch;
      if (this.zoomAnchor) {
        this._alignTargetToAnchor(this.zoomAnchor);
        this.zoomAnchor = null;
      } else {
        c.tx = g.tx;
        c.ty = g.ty;
        c.tz = g.tz;
      }
    }

    this._syncTargetArray();
    return keyActive || !settled;
  }

  scheduleRender() {
    if (this.rafId) return;
    this.rafId = requestAnimationFrame((nowMs) => {
      this.rafId = 0;
      const needMore = this._stepCamera(nowMs);
      this.render();
      if (needMore) {
        this.scheduleRender();
      } else {
        this.lastFrameMs = 0;
      }
    });
  }

  _roomColorHex(room, info) {
    if (info?.color) return info.color;
    // Give named/Exo landmark rooms distinct architectural gouache washes unless user customized DEFAULT
    if (
      (!room.cat || room.cat === "DEFAULT") &&
      CATEGORY_COLORS.DEFAULT.stroke === DEFAULT_CATEGORY_COLORS.DEFAULT &&
      (info?.callout || (info?.exos !== null && info?.exos !== undefined))
    ) {
      if (ARCH_ROOM_PRESETS[room.name]) return ARCH_ROOM_PRESETS[room.name];
      let h = 0;
      const s = String(room.name || "");
      for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
      return ARCH_ROOM_WASHES[Math.abs(h) % ARCH_ROOM_WASHES.length];
    }
    return (CATEGORY_COLORS[room.cat] || CATEGORY_COLORS.DEFAULT).stroke;
  }

  // Idle floor tint strength by importance: Spawn/Extraction & named landmarks show crisp gouache washes;
  // ordinary connectors recede into warm architectural drafting stone.
  _roomIdleTint(room, info) {
    const catTint = CATEGORY_TINT[room?.cat] ?? CATEGORY_TINT.DEFAULT;
    if (info?.color) return Math.max(0.76, catTint);
    if ((!room?.cat || room.cat === "DEFAULT") && !info?.callout && (info?.exos === null || info?.exos === undefined)) {
      return 0.22;
    }
    return catTint;
  }

  render() {
    const gl = this.gl;
    const vp = buildOrthoViewProjectionMatrix(
      [this.cam.tx, this.cam.ty, this.cam.tz],
      this.cam.yaw,
      this.cam.pitch,
      this.cam.zoom,
      this.width,
      this.height,
      this._effectiveZHalf()
    );
    this._frameVP = vp;

    if (gl) {
      this._renderWebGL(gl, vp);
    }
    this._renderOverlay(vp);
  }

  _updateItemTexture(gl) {
    const items = this.sceneItems;
    if (!items.length) return;

    const data = this.itemTexData;
    const rowStride = MAX_BATCH_ITEMS * 4;
    const roomInfos = this.summary?.roomInfos || [];
    const capInfos = this.summary?.capInfos || [];
    const showCaps = Boolean(this.options.caps);

    const toByte = (v) => clamp(Math.round(v * 255), 0, 255);
    const zoomT = clamp((this.cam.zoom - 2.0) / 7.0, 0, 1);
    const roomIdleEdgeAlpha = lerp(0.50, 0.72, zoomT);
    const capIdleEdgeAlpha = lerp(0.32, 0.44, zoomT);

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const off0 = it.itemId * 4;
      const off1 = rowStride + off0;
      const off2 = rowStride * 2 + off0;

      let rgb, edgeRgb, tint, hi, edgeAlpha, visible;
      if (!it.isCap) {
        const info = roomInfos[it.roomPos] || null;
        const isSelected = this.selectedRoomIdx === it.idx;
        const isHovered = this.hoveredHit?.kind === "room" && this.hoveredHit?.idx === it.idx;
        rgb = hexToRgb01(this._roomColorHex(it.room, info));
        edgeRgb = isSelected ? [0.404, 0.910, 0.875] : (isHovered ? [0.97, 0.98, 0.99] : rgb);
        const idleTint = this._roomIdleTint(it.room, info);
        tint = isSelected ? Math.max(0.34, idleTint) : (isHovered ? Math.max(0.28, idleTint) : idleTint);
        hi = isSelected ? 0.9 : (isHovered ? 0.5 : 0.0);
        edgeAlpha = isSelected || isHovered ? 1.0 : roomIdleEdgeAlpha;
        visible = 1.0;
      } else {
        const info = capInfos[it.capIdx] || null;
        const isSelected = this.selectedCapIdx === it.idx;
        const isHovered = this.hoveredHit?.kind === "cap" && this.hoveredHit?.idx === it.idx;
        rgb = info?.color ? hexToRgb01(info.color) : [0.38, 0.45, 0.54];
        edgeRgb = isSelected ? [0.404, 0.910, 0.875] : (isHovered ? [0.95, 0.97, 0.99] : rgb);
        tint = isSelected ? 0.34 : (isHovered ? 0.28 : (info?.color ? 0.26 : 0.12));
        hi = isSelected ? 0.9 : (isHovered ? 0.5 : 0.0);
        edgeAlpha = isSelected || isHovered ? 1.0 : capIdleEdgeAlpha;
        visible = showCaps ? 1.0 : 0.0;
      }
      const floorAlpha = it.isFallback ? 0.45 : 1.0;

      // Row 0: floor RGB + tint
      data[off0]     = toByte(rgb[0]);
      data[off0 + 1] = toByte(rgb[1]);
      data[off0 + 2] = toByte(rgb[2]);
      data[off0 + 3] = toByte(tint);

      // Row 1: edge RGB + edgeAlpha
      data[off1]     = toByte(edgeRgb[0]);
      data[off1 + 1] = toByte(edgeRgb[1]);
      data[off1 + 2] = toByte(edgeRgb[2]);
      data[off1 + 3] = toByte(edgeAlpha);

      // Row 2: highlight, floorAlpha, unused, visible
      data[off2]     = toByte(hi);
      data[off2 + 1] = toByte(floorAlpha);
      data[off2 + 2] = 0;
      data[off2 + 3] = visible > 0.5 ? 255 : 0;
    }

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.itemTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, MAX_BATCH_ITEMS, 3, gl.RGBA, gl.UNSIGNED_BYTE, data);
  }

  _bakeShadowMap(gl, batch) {
    if (!this._shadowReady || !this.layoutBounds || !batch || !batch.triVao || batch.triVertCount === 0) return;
    const b = this.layoutBounds;

    // Build orthonormal basis aligned with angled overhead SUN_DIR
    const lx = SUN_DIR[0], ly = SUN_DIR[1], lz = SUN_DIR[2];
    const rLen = Math.hypot(ly, lx);
    const rx = ly / rLen, ry = -lx / rLen, rz = 0;
    const ux = ly * rz - lz * ry;
    const uy = lz * rx - lx * rz;
    const uz = lx * ry - ly * rx;

    const xs = [b[0], b[3]], ys = [b[1] - SLAB_DEPTH, b[4]], zs = [b[2], b[5]];
    let minR = Infinity, maxR = -Infinity;
    let minU = Infinity, maxU = -Infinity;
    let minF = Infinity, maxF = -Infinity;
    for (const x of xs) {
      for (const y of ys) {
        for (const z of zs) {
          const pr = x * rx + y * ry + z * rz;
          const pu = x * ux + y * uy + z * uz;
          const pf = x * lx + y * ly + z * lz;
          if (pr < minR) minR = pr; if (pr > maxR) maxR = pr;
          if (pu < minU) minU = pu; if (pu > maxU) maxU = pu;
          if (pf < minF) minF = pf; if (pf > maxF) maxF = pf;
        }
      }
    }

    const padXY = 12;
    const padF = 8;
    minR -= padXY; maxR += padXY;
    minU -= padXY; maxU += padXY;
    minF -= padF;  maxF += padF;

    const invR = 2 / Math.max(1, maxR - minR);
    const invU = 2 / Math.max(1, maxU - minU);
    const spanF = Math.max(8, maxF - minF);
    const invF = -2 / spanF; // larger dot(p, L) -> closer to sun -> ndcZ = -1
    const midR = (minR + maxR) * 0.5;
    const midU = (minU + maxU) * 0.5;
    const midF = (minF + maxF) * 0.5;

    const m = this._lightMVP;
    m[0] = invR * rx; m[1] = invU * ux; m[2] = invF * lx; m[3] = 0;
    m[4] = invR * ry; m[5] = invU * uy; m[6] = invF * ly; m[7] = 0;
    m[8] = invR * rz; m[9] = invU * uz; m[10] = invF * lz; m[11] = 0;
    m[12] = -midR * invR;
    m[13] = -midU * invU;
    m[14] = -midF * invF;
    m[15] = 1;

    this._shadowSpanM = spanF;
    this._shadowBias = clamp(0.65 / spanF, 0.0014, 0.028);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
    gl.colorMask(false, false, false, false);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.8, 2.5);

    gl.useProgram(this.shadowProg);
    gl.uniformMatrix4fv(this.shadowLoc.uLightMVP, false, this._lightMVP);
    gl.uniform1i(this.shadowLoc.uItemTex, 1);

    // Entire layout shadow map rendered in ONE single draw call!
    gl.bindVertexArray(batch.triVao);
    gl.drawArrays(gl.TRIANGLES, 0, batch.triVertCount);

    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.colorMask(true, true, true, true);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this._shadowDirty = false;
  }

  _renderWebGL(gl, vp) {
    if (this._contextLost || gl.isContextLost()) return;
    const { mvp, viewDir, target, zoom } = vp;

    if (!this.spatial) {
      gl.clearColor(0.945, 0.916, 0.844, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      return;
    }

    const vis = this.visualSettings;
    const useClean = this.options.clean;
    const batch = this._getActiveBatch(useClean);
    const depthSpan = Math.max(160, this.layoutRadius * 1.35);

    // Update tiny 6 KB per-room visual lookup texture (bound to TEXTURE1)
    this._updateItemTexture(gl);

    // 0. Bake overhead GPU shadow map ONLY when geometry/clean/caps changed (1 draw call; 0ms while moving!)
    const shadowsEnabled = Boolean(vis.shadows && this._shadowReady && batch && batch.triVertCount > 0);
    if (shadowsEnabled && this._shadowDirty) {
      this._bakeShadowMap(gl, batch);
    }

    gl.clearColor(0.945, 0.916, 0.844, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Bind procedural washi + sumi-e + kintsugi gold texture on TEXTURE2
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.paperTex);

    // 0b. Fullscreen Aged Washi Scroll & Sumi-Mist Backdrop (1 quad, 0.08ms, no depth write, opaque)
    gl.disable(gl.BLEND);
    if (this.backdropProg && this.gridVao) {
      gl.useProgram(this.backdropProg);
      gl.depthMask(false);
      gl.disable(gl.DEPTH_TEST);
      gl.uniform2f(this.backdropLoc.uPanOffset, this.cam.tx * 0.04, this.cam.tz * 0.04);
      gl.uniform1i(this.backdropLoc.uPaperTex, 2);
      gl.bindVertexArray(this.gridVao);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
    }

    if (batch) {
      // 1. Batched Shaded 3D Floors & Extruded Floor Slabs (opaque navmesh geometry, writes depth)
      if ((batch.slabVao && batch.slabVertCount > 0) || (batch.triVao && batch.triVertCount > 0)) {
        gl.useProgram(this.floorProg);
        gl.uniformMatrix4fv(this.floorLoc.uMVP, false, mvp);
        gl.uniform3f(this.floorLoc.uViewDir, viewDir[0], viewDir[1], viewDir[2]);
        gl.uniform3f(this.floorLoc.uTarget, target[0], target[1], target[2]);
        gl.uniform1f(this.floorLoc.uDepthSpan, depthSpan);
        gl.uniformMatrix4fv(this.floorLoc.uLightMVP, false, this._lightMVP);
        gl.uniform4f(
          this.floorLoc.uShadowParams,
          shadowsEnabled ? 1.0 : 0.0,
          this._shadowBias,
          1.0 / SHADOW_SIZE,
          this._shadowSpanM
        );

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
        gl.uniform1i(this.floorLoc.uShadowMap, 0);
        gl.uniform1i(this.floorLoc.uItemTex, 1);
        gl.uniform1i(this.floorLoc.uPaperTex, 2);

        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);

        // 1a. ALL architectural floor slabs (1 draw call)
        if (batch.slabVao && batch.slabVertCount > 0) {
          gl.polygonOffset(1.4, 1.4);
          gl.uniform1f(this.floorLoc.uIsSlab, 1.0);
          gl.bindVertexArray(batch.slabVao);
          gl.drawArrays(gl.TRIANGLES, 0, batch.slabVertCount);
        }

        // 1b. ALL walkable 3D floors with height-aware drop shadows (1 draw call)
        if (batch.triVao && batch.triVertCount > 0) {
          gl.polygonOffset(1.1, 1.1);
          gl.uniform1f(this.floorLoc.uIsSlab, 0.0);
          gl.bindVertexArray(batch.triVao);
          gl.drawArrays(gl.TRIANGLES, 0, batch.triVertCount);
        }
        gl.disable(gl.POLYGON_OFFSET_FILL);
      }

      // 2. Batched Lines: Slab Dark Underside Rims + Visible 1px Borders (2 draw calls!)
      gl.enable(gl.BLEND);
      if ((batch.rimVao && batch.rimCount > 0) || (batch.lineVao && batch.lineCount > 0)) {
        gl.useProgram(this.lineProg);
        gl.uniformMatrix4fv(this.lineLoc.uMVP, false, mvp);
        gl.uniform3f(this.lineLoc.uViewDir, viewDir[0], viewDir[1], viewDir[2]);
        gl.uniform3f(this.lineLoc.uTarget, target[0], target[1], target[2]);
        gl.uniform1f(this.lineLoc.uDepthSpan, depthSpan);
        gl.uniform1i(this.lineLoc.uItemTex, 1);

        // 2a. Crisp dark underside rim lines along slab bottoms (1 draw call)
        if (batch.rimVao && batch.rimCount > 0) {
          gl.depthFunc(gl.LEQUAL);
          gl.uniform1f(this.lineLoc.uLineMode, 2.0);
          gl.bindVertexArray(batch.rimVao);
          gl.drawArrays(gl.LINES, 0, batch.rimCount);
        }

        // 2b. ALL visible 1px architectural borders (1 draw call)
        if (batch.lineVao && batch.lineCount > 0) {
          gl.depthFunc(gl.LEQUAL);
          gl.uniform1f(this.lineLoc.uLineMode, 0.0);
          gl.bindVertexArray(batch.lineVao);
          gl.drawArrays(gl.LINES, 0, batch.lineCount);
        }
      }
    }

    // 3. Procedural architectural drafting grid — sits strictly beneath the lowest floor,
    // continuous 4x log-LOD (zero-pop zoom) & smooth pitch/horizon fade while orbiting
    gl.enable(gl.BLEND);
    const pitchDeg = this.cam.pitch;
    const pitchT = clamp((pitchDeg - 4) / 14, 0, 1);
    const gridAlphaScale = pitchT * pitchT * (3 - 2 * pitchT);
    if (gridAlphaScale > 0.005) {
      const sinPitch = Math.sin(Math.max(4, pitchDeg) * DEG_TO_RAD);
      const visibleSpanM = Math.hypot(this.width, this.height) / Math.max(0.15, zoom);
      const zHalf = vp.zHalf || Z_HALF;
      const planeSpan = visibleSpanM / Math.max(0.18, sinPitch);
      const extent = clamp(planeSpan * 0.80, 500, zHalf * 0.92);
      const fadeRadius = extent * 0.94;
      const gridY = this.layoutBounds ? (this.layoutBounds[1] - 2.0) : (this.layoutMeanY - 2.0);

      // Anchor quad center where the center camera ray hits gridY so orbiting high floors stays centered
      let gx = this.cam.tx;
      let gz = this.cam.tz;
      if (vp.basis && vp.basis.fy > 0.12) {
        const rayT = clamp((gridY - this.cam.ty) / vp.basis.fy, -extent * 0.35, extent * 0.35);
        gx += rayT * vp.basis.fx;
        gz += rayT * vp.basis.fz;
      }

      // Continuous 4x geometric LOD: 5m -> 20m -> 80m -> 320m -> 1280m (spacious architectural drafting scale)
      const baseStep = 5.0;
      const targetWorldStep = 60.0 / Math.max(0.15, zoom);
      const rawLod = Math.log(Math.max(baseStep, targetWorldStep) / baseStep) / Math.LN2 * 0.5;
      const lodLevel = Math.floor(rawLod);
      const lodFrac = rawLod - lodLevel;
      const s0 = baseStep * Math.pow(4, lodLevel);
      const s1 = s0 * 4;
      const s2 = s1 * 4;

      gl.useProgram(this.gridProg);
      gl.depthMask(false);
      gl.depthFunc(gl.LEQUAL);
      gl.uniformMatrix4fv(this.gridLoc.uMVP, false, mvp);
      gl.uniform3f(this.gridLoc.uOrigin, gx, gridY, gz);
      gl.uniform1f(this.gridLoc.uExtent, extent);
      gl.uniform4f(this.gridLoc.uGridLod, s0, s1, s2, lodFrac);
      gl.uniform1f(this.gridLoc.uFadeRadius, fadeRadius);
      gl.uniform1f(this.gridLoc.uAlphaScale, gridAlphaScale);
      gl.bindVertexArray(this.gridVao);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.depthMask(true);
    }

    // 4. Translucent fallback room quads (no depth writes, no shadows — never occlude real rooms)
    if (batch && batch.fbTriVao && batch.fbTriVertCount > 0) {
      gl.useProgram(this.floorProg);
      gl.uniformMatrix4fv(this.floorLoc.uMVP, false, mvp);
      gl.uniform3f(this.floorLoc.uViewDir, viewDir[0], viewDir[1], viewDir[2]);
      gl.uniform3f(this.floorLoc.uTarget, target[0], target[1], target[2]);
      gl.uniform1f(this.floorLoc.uDepthSpan, depthSpan);
      gl.uniformMatrix4fv(this.floorLoc.uLightMVP, false, this._lightMVP);
      gl.uniform4f(this.floorLoc.uShadowParams, 0.0, this._shadowBias, 1.0 / SHADOW_SIZE, this._shadowSpanM);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
      gl.uniform1i(this.floorLoc.uShadowMap, 0);
      gl.uniform1i(this.floorLoc.uItemTex, 1);
      gl.uniform1i(this.floorLoc.uPaperTex, 2);

      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1.1, 1.1);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(false);
      gl.uniform1f(this.floorLoc.uIsSlab, 0.0);
      gl.bindVertexArray(batch.fbTriVao);
      gl.drawArrays(gl.TRIANGLES, 0, batch.fbTriVertCount);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.depthMask(true);
    }

    gl.bindVertexArray(null);
  }

  _renderOverlay(vp) {
    const ctx = this.octx;
    if (!ctx) return;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    if (!this.spatial) return;
    const { mvp, zoom } = vp;
    const w = this.width, h = this.height;
    const doorScale = clamp(zoom / 3.2, 0.7, 1.45);

    // 1. Crisp architectural doorway connectors (non-clickable, toggleable, custom color & shape)
    if (this.options.doors) {
      this._drawDoors(ctx, mvp, w, h, doorScale);
    }

    // 2. Void Cascade Exolizer Spawn Beacons (depth-sorted back-to-front by ndcZ)
    if (this.options.exos && this.worldExoSpawns.length > 0) {
      const exoStyle = CATEGORY_COLORS.EXO || { stroke: "#26d4c8", fill: "rgba(38, 212, 200, 0.34)" };
      const markers = [];
      for (let i = 0; i < this.worldExoSpawns.length; i++) {
        const entry = this.worldExoSpawns[i];
        const isSelected = this.selectedRoomIdx === entry.roomIdx;
        const isHovered = this.hoveredHit?.kind === "room" && this.hoveredHit?.idx === entry.roomIdx;
        for (let k = 0; k < entry.points.length; k++) {
          const pt = entry.points[k];
          const p = projectPoint3D(pt[0], pt[1], pt[2], mvp, w, h);
          if (p[0] < -24 || p[0] > w + 24 || p[1] < -24 || p[1] > h + 24) continue;
          markers.push({ sx: p[0], sy: p[1], ndcZ: p[3], isSelected, isHovered });
        }
      }
      markers.sort((a, b) => b.ndcZ - a.ndcZ);

      const baseR = clamp(2.5 + zoom * 0.34, 2.8, 5.0);
      ctx.save();
      for (const m of markers) {
        const r = m.isSelected || m.isHovered ? baseR + 0.85 : baseR;

        if (m.isSelected || m.isHovered) {
          ctx.beginPath();
          ctx.arc(m.sx, m.sy, r + 2.8, 0, Math.PI * 2);
          ctx.strokeStyle = "#181818";
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }

        ctx.beginPath();
        ctx.arc(m.sx, m.sy, r + 1.35, 0, Math.PI * 2);
        ctx.fillStyle = "#181818";
        ctx.fill();

        ctx.beginPath();
        ctx.arc(m.sx, m.sy, r, 0, Math.PI * 2);
        ctx.fillStyle = m.isSelected ? "#c83b32" : exoStyle.stroke;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(m.sx - r * 0.24, m.sy - r * 0.24, Math.max(0.95, r * 0.30), 0, Math.PI * 2);
        ctx.fillStyle = "#ffffff";
        ctx.fill();
      }
      ctx.restore();
    }

    // 3. Crisp Room Labels (depth-sorted so foreground labels cleanly win)
    if (this.options.labelMode !== "off") {
      this._drawLabels(ctx, mvp, w, h, zoom);
    }
  }

  _drawDoors(ctx, mvp, w, h, doorScale) {
    const baseHex = (CATEGORY_COLORS.DOOR && CATEGORY_COLORS.DOOR.stroke) || DEFAULT_CATEGORY_COLORS.DOOR;
    const baseFill = hexToRgba(baseHex, 0.92);

    ctx.save();
    for (const d of this.spatial.doors) {
      const p = projectPoint3D(d.pos[0], d.pos[1], d.pos[2], mvp, w, h);
      if (p[0] < -20 || p[0] > w + 20 || p[1] < -20 || p[1] > h + 20) continue;
      const isFocus = this.selectedRoomIdx === d.from || this.selectedRoomIdx === d.to;
      const r = (isFocus ? 4.2 : 2.9) * doorScale;
      ctx.beginPath();
      ctx.moveTo(p[0], p[1] - r);
      ctx.lineTo(p[0] + r, p[1]);
      ctx.lineTo(p[0], p[1] + r);
      ctx.lineTo(p[0] - r, p[1]);
      ctx.closePath();
      ctx.lineWidth = isFocus ? 2.3 : 1.8;
      ctx.strokeStyle = "#181310";
      ctx.stroke();
      ctx.fillStyle = isFocus ? "#e5b84b" : baseFill;
      ctx.fill();
    }
    ctx.restore();
  }

  _getLabelSprite(title, customColor, catTag, catColor, isSelected, isHovered, hasCallout) {
    const scale = Math.max(2, Math.min(3, this.dpr || 1));
    if (this._labelSpriteScale !== scale) {
      this._labelSpriteCache.clear();
      this._labelSpriteScale = scale;
    }
    const key = `${title}\0${customColor || ""}\0${catTag || ""}\0${catColor || ""}\0${isSelected ? 1 : 0}\0${isHovered ? 1 : 0}\0${hasCallout ? 1 : 0}`;
    const cached = this._labelSpriteCache.get(key);
    if (cached) return cached;

    if (typeof document === "undefined") return null;

    const titleFont = isSelected || isHovered
      ? "600 11.5px system-ui, -apple-system, Segoe UI, sans-serif"
      : "600 11px system-ui, -apple-system, Segoe UI, sans-serif";

    const mctx = this.octx;
    mctx.font = titleFont;
    const titleW = mctx.measureText(title).width;
    const accentW = customColor ? 3 : 0;
    const padL = 8;
    const padR = 8;
    const catW = catTag ? 12 : 0;
    const totalW = Math.ceil(accentW + padL + catW + titleW + padR);
    const pillH = 20;
    const radius = 4;
    const pad = 2;
    const w = totalW + pad * 2;
    const h = pillH + pad * 2;

    const sc = document.createElement("canvas");
    sc.width = Math.ceil(w * scale);
    sc.height = Math.ceil(h * scale);
    const sctx = sc.getContext("2d");
    if (!sctx) return null;

    sctx.setTransform(scale, 0, 0, scale, 0, 0);
    sctx.textBaseline = "middle";

    const x0 = pad;
    const y0 = pad;
    const textY = y0 + pillH * 0.5 + 0.5;

    // Crisp Architectural Technical Callout Tag with sharp ink border & hard offset shadow
    this._roundRect(sctx, x0 + 2, y0 + 2, totalW, pillH, 2.5);
    sctx.fillStyle = "rgba(24, 24, 24, 0.16)";
    sctx.fill();

    this._roundRect(sctx, x0, y0, totalW, pillH, 2.5);
    sctx.fillStyle = isSelected ? "#ffffff" : "rgba(250, 247, 240, 0.96)";
    sctx.fill();

    if (customColor) {
      sctx.save();
      this._roundRect(sctx, x0, y0, totalW, pillH, 2.5);
      sctx.clip();
      const wash = sctx.createLinearGradient(x0, 0, x0 + Math.min(totalW, 84), 0);
      wash.addColorStop(0, hexToRgba(customColor, 0.18));
      wash.addColorStop(1, hexToRgba(customColor, 0));
      sctx.fillStyle = wash;
      sctx.fillRect(x0, y0, totalW, pillH);
      sctx.fillStyle = customColor;
      sctx.fillRect(x0, y0, accentW, pillH);
      sctx.restore();
    }

    this._roundRect(sctx, x0 + 0.5, y0 + 0.5, totalW - 1, pillH - 1, 2.5);
    sctx.strokeStyle = isSelected ? "#c83b32" : "#1a1a1a";
    sctx.lineWidth = isSelected ? 1.6 : 1.15;
    sctx.stroke();

    let curX = x0 + accentW + padL;
    sctx.textAlign = "left";

    if (catTag) {
      sctx.fillStyle = catColor || "#55504a";
      sctx.font = "700 10px ui-monospace, SFMono-Regular, Consolas, monospace";
      sctx.fillText(catTag, curX, textY);
      curX += catW;
    }

    sctx.fillStyle = isSelected ? "#c83b32" : (hasCallout ? "#181818" : "#3a3733");
    sctx.font = titleFont;
    sctx.fillText(title, curX, textY);

    if (this._labelSpriteCache.size >= 256) {
      this._labelSpriteCache.clear();
    }
    const entry = { canvas: sc, w, h };
    this._labelSpriteCache.set(key, entry);
    return entry;
  }

  _drawLabels(ctx, mvp, w, h, zoom) {
    const rooms = this.spatial.rooms;
    const roomInfos = this.summary?.roomInfos || [];
    const namedOnly = this.options.labelMode === "named";

    const labels = [];
    for (let i = 0; i < rooms.length; i++) {
      const rm = rooms[i];
      const info = roomInfos[i] || null;
      const isSelected = this.selectedRoomIdx === rm.idx;
      const isHovered = this.hoveredHit?.kind === "room" && this.hoveredHit?.idx === rm.idx;
      const hasExoCount = info?.exos !== null && info?.exos !== undefined;
      const hasCustomOrExo = Boolean(info?.callout || info?.color || hasExoCount);

      if (namedOnly) {
        if (!info?.callout && !isSelected) continue;
      } else {
        const isConn = rm.cat === "C" || rm.cat === "L" || rm.cat === "Lg";
        if (isConn && !hasCustomOrExo && !isSelected && !isHovered && zoom < 1.8) {
          continue;
        }
      }

      const mesh = this.gpuMeshes.get(`r:${rm.idx}`);
      const cx3 = mesh ? mesh.meanCenter[0] : rm.portalCenter[0];
      const cy3 = mesh ? mesh.meanY + 1.5 : rm.portalCenter[1];
      const cz3 = mesh ? mesh.meanCenter[2] : rm.portalCenter[2];
      const p = projectPoint3D(cx3, cy3, cz3, mvp, w, h);
      if (p[0] < -120 || p[0] > w + 120 || p[1] < -40 || p[1] > h + 40) continue;

      labels.push({
        rm,
        info,
        isSelected,
        isHovered,
        sx: p[0],
        sy: p[1],
        ndcZ: p[3],
      });
    }

    // Furthest first (larger ndcZ = farther), selected/hovered on top
    labels.sort((a, b) => {
      const pa = a.isSelected ? 2 : (a.isHovered ? 1 : 0);
      const pb = b.isSelected ? 2 : (b.isHovered ? 1 : 0);
      if (pa !== pb) return pa - pb;
      return b.ndcZ - a.ndcZ;
    });

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    for (const lb of labels) {
      const { rm, info, isSelected, isHovered, sx, sy } = lb;
      const title = info?.callout || rm.name;
      const customColor = info?.color || null;
      const catTag = (rm.cat === "S" || rm.cat === "E" || rm.cat === "O") ? rm.cat : null;
      const catColor = catTag ? (CATEGORY_COLORS[catTag]?.badge || "#cbd5e1") : "";

      const sprite = this._getLabelSprite(title, customColor, catTag, catColor, isSelected, isHovered, Boolean(info?.callout));
      if (sprite) {
        ctx.drawImage(sprite.canvas, sx - sprite.w * 0.5, sy - sprite.h * 0.5, sprite.w, sprite.h);
      }
    }
    ctx.restore();
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }
}
