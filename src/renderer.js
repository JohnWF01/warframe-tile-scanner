/**
 * Hardware-accelerated 3D WebGL2 Orthographic CAD renderer.
 * Orchestrates static GPU batching, baked hardware-bilinear cel cast shadows,
 * ground-locked pan/orbit/zoom camera controls, and the synced HiDPI 2D overlay.
 *
 * Modular architecture:
 * - ./renderer-palette.js  : color palette, room tints, and default camera/visual settings
 * - ./renderer-geometry.js : 3D math, picking, and topological navmesh/slab/outline/crease builder
 * - ./renderer-shaders.js  : GLSL ES 3.00 shaders & WebGL2 program helpers
 * - ./renderer-overlay.js  : HiDPI 2D canvas overlay for doors, Exolizers, and room callouts
 */

import {
  DEFAULT_CAMERA_SETTINGS,
  DEFAULT_CATEGORY_COLORS,
  DEFAULT_VISUAL_SETTINGS,
  applyCategoryColors,
  getCategoryColor,
  getCategoryColorsVersion,
  getRoomColorHex,
  getRoomIdleTint,
  writeHexRgbBytes,
} from "./renderer-palette.js";
import {
  DEG_TO_RAD,
  MAX_ZOOM,
  MIN_ZOOM,
  SLAB_DEPTH,
  Z_HALF,
  buildFallbackQuadMesh,
  buildMeshBVH,
  buildOrthoViewProjectionMatrix,
  buildWorldMesh,
  clamp,
  computeCameraBasis,
  computeTightCameraFit,
  lerp,
  projectPoint3D,
  rayIntersectsAABB,
  rayIntersectsBVH,
  rayIntersectsMesh,
  transformNavVertex,
  wrapAngleDelta,
} from "./renderer-geometry.js";
import {
  BACKDROP_FS,
  BACKDROP_VS,
  FLOOR_FS,
  FLOOR_VS,
  GRID_FS,
  GRID_VS,
  LINE_FS,
  LINE_VS,
  SHADOW_FS,
  SHADOW_VS,
  createProgram,
} from "./renderer-shaders.js";
import { MapOverlayRenderer } from "./renderer-overlay.js";

// Re-export public API so existing imports from "./renderer.js" remain stable
export {
  DEFAULT_CAMERA_SETTINGS,
  DEFAULT_CATEGORY_COLORS,
  DEFAULT_VISUAL_SETTINGS,
  applyCategoryColors,
  buildOrthoViewProjectionMatrix,
  buildWorldMesh,
  computeCameraBasis,
  computeTightCameraFit,
  getCategoryColor,
  projectPoint3D,
  wrapAngleDelta,
};

const TOP_PITCH = 90;
const MIN_PITCH = -90;
const GROUND_PAN_MIN_PITCH = 20;
const ZOOM_SPRING_OMEGA = 24;       // Critically damped log-zoom frequency (rad/s): C1 silky, zero overshoot, crisp stop
const ZOOM_ANCHOR_DEADZONE_PX = 32; // Absorbs human hand micro-shakes while rolling the scroll wheel
const ZOOM_GESTURE_HOLD_MS = 450;   // Keeps the same anchor across brief pauses when scrolling in & out
const ZOOM_HOVER_SUPPRESS_MS = 160; // Prevents 1000Hz micro-shake hover raycasts & tooltip flicker mid-scroll

const SHADOW_SIZE_MAX = 4096;
const MAX_BATCH_ITEMS = 1024;
// Slightly angled overhead sun (~24 deg off vertical) so overhanging decks cast clear architectural shadows
const SUN_LEN = Math.hypot(0.28, 0.91, 0.31);
const SUN_DIR = [0.28 / SUN_LEN, 0.91 / SUN_LEN, 0.31 / SUN_LEN];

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
    this.glDpr = Math.min(window.devicePixelRatio || 1, 2);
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
    this._overlayRenderer = new MapOverlayRenderer(this.overlay);
    this.octx = this._overlayRenderer.ctx;
    this._labelSpriteCache = this._overlayRenderer._labelSpriteCache;

    // Camera & objective 3D clarity settings
    this.camSettings = { ...DEFAULT_CAMERA_SETTINGS };
    this.visualSettings = { ...DEFAULT_VISUAL_SETTINGS };

    // Baked overhead GPU shadow map state (baked once per layout; 0ms while zooming/panning/orbiting)
    this._shadowDirty = true;
    this._shadowSize = 2048;
    this._lightMVP = new Float32Array(16);
    this._shadowBias = 0.015;
    this._shadowSpanM = 40;
    this._shadowReady = false;

    // Single-batch static GPU scene buffers (entire map draws in ~6 draw calls)
    this.batches = { clean: null, raw: null };
    this.sceneItems = [];
    this.itemTexData = new Uint8Array(MAX_BATCH_ITEMS * 3 * 4);
    this._itemTexDirty = true;
    this._itemBoundsDirty = true;
    this._lastPaletteVersion = -1;
    this._lastCursor = "";
    this._canvasRect = null;

    // Hardware-accelerated 3D Orthographic camera:
    // target (tx, ty, tz) is dead-center; zoom is CSS pixels per world meter.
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
    this.gpuMeshes = new Map();
    this.worldExoSpawns = [];
    this.worldDoors = [];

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

    this._initGL();
    this._bindEvents();
    this.resize();

    // Invalidate label sprite cache once web fonts (Inter / IBM Plex Mono) finish loading
    if (typeof document !== "undefined" && document.fonts && typeof document.fonts.ready?.then === "function") {
      document.fonts.ready.then(() => {
        if (this._overlayRenderer) {
          this._overlayRenderer.clearCache();
          if (this.spatial) this.scheduleRender();
        }
      });
    }
  }

  _initGL() {
    const gl = this.gl;
    if (!gl) return;

    this.shadowProg = createProgram(gl, SHADOW_VS, SHADOW_FS);
    this.shadowLoc = {
      uLightMVP: gl.getUniformLocation(this.shadowProg, "uLightMVP"),
      uItemTex: gl.getUniformLocation(this.shadowProg, "uItemTex"),
    };

    // Static high-res hardware-bilinear depth comparison FBO (baked once per layout in 1 draw call)
    const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
    this._shadowSize = maxTexSize >= SHADOW_SIZE_MAX ? SHADOW_SIZE_MAX : Math.min(2048, maxTexSize);
    this.shadowTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, this._shadowSize, this._shadowSize, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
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

    // 1024x3 RGBA8 per-room visual lookup texture (12 KB; updated in ~0.005ms on hover/select/color change)
    this.itemTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.itemTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, MAX_BATCH_ITEMS, 3, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.itemTexData);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.backdropProg = createProgram(gl, BACKDROP_VS, BACKDROP_FS);

    this.floorProg = createProgram(gl, FLOOR_VS, FLOOR_FS);
    this.floorLoc = {
      uMVP: gl.getUniformLocation(this.floorProg, "uMVP"),
      uViewDir: gl.getUniformLocation(this.floorProg, "uViewDir"),
      uIsSlab: gl.getUniformLocation(this.floorProg, "uIsSlab"),
      uLayoutY: gl.getUniformLocation(this.floorProg, "uLayoutY"),
      uLightMVP: gl.getUniformLocation(this.floorProg, "uLightMVP"),
      uShadowParams: gl.getUniformLocation(this.floorProg, "uShadowParams"),
      uShadowMap: gl.getUniformLocation(this.floorProg, "uShadowMap"),
      uItemTex: gl.getUniformLocation(this.floorProg, "uItemTex"),
    };

    this.lineProg = createProgram(gl, LINE_VS, LINE_FS);
    this.lineLoc = {
      uMVP: gl.getUniformLocation(this.lineProg, "uMVP"),
      uViewport: gl.getUniformLocation(this.lineProg, "uViewport"),
      uLineMode: gl.getUniformLocation(this.lineProg, "uLineMode"),
      uLineAlpha: gl.getUniformLocation(this.lineProg, "uLineAlpha"),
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

    // Static unit quad for backdrop & procedural GPU floor grid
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

    // Default generic value for location 3 (aEdgeDistMm) when slab VAO does not bind an edge-dist buffer
    gl.vertexAttrib3f(3, 65535.0, 65535.0, 65535.0);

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
    if (b.slabIbo) gl.deleteBuffer(b.slabIbo);
    if (b.rimVao) gl.deleteVertexArray(b.rimVao);
    if (b.detailLineVao) gl.deleteVertexArray(b.detailLineVao);
    if (b.cornerLineVao) gl.deleteVertexArray(b.cornerLineVao);
    if (b.majorLineVao) gl.deleteVertexArray(b.majorLineVao);
    if (b.lineBuf) gl.deleteBuffer(b.lineBuf);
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
    let slabQuadTotal = 0;
    let majorLineVertTotal = 0;
    let detailLineVertTotal = 0;
    let cornerLineVertTotal = 0;
    let rimVertTotal = 0;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const src = useClean ? it._cleanSrc : it._rawSrc;
      if (!src) continue;
      if (it.isFallback) fbTriVertTotal += src.triVertCount;
      else triVertTotal += src.triVertCount;
      slabQuadTotal += (src.slabVertCount / 6) | 0;
      majorLineVertTotal += (src.lines?.length || 0) / 3;
      detailLineVertTotal += (src.detailLines?.length || 0) / 3;
      cornerLineVertTotal += (src.cornerLines?.length || 0) / 3;
      rimVertTotal += (src.rimLines?.length || 0) / 3;
    }

    // Compressed Floor & Fallback vertices (24 bytes/vert vs 40 bytes/vert — 40% less VRAM & bandwidth):
    //   [0..11]  aPos        : 3 x float32
    //   [12..15] aNormal     : 3 x int8 normalized + 1B pad
    //   [16..17] aItemId     : 1 x uint16
    //   [18..23] aEdgeDistMm : 3 x uint16 (millimeters, 0..65.535m)
    const triRaw = new ArrayBuffer(triVertTotal * 24);
    const triF32 = new Float32Array(triRaw);
    const triI8 = new Int8Array(triRaw);
    const triU16 = new Uint16Array(triRaw);

    const fbRaw = new ArrayBuffer(fbTriVertTotal * 24);
    const fbF32 = new Float32Array(fbRaw);
    const fbI8 = new Int8Array(fbRaw);
    const fbU16 = new Uint16Array(fbRaw);

    // Indexed compressed Slab quads (4 verts x 20B + 6 indices vs 6 verts x 28B — ~45% smaller & 33% fewer VS calls):
    //   [0..11]  aPos    : 3 x float32
    //   [12..15] aNormal : 3 x int8 normalized (nx, bottomFrac, nz) + 1B pad
    //   [16..19] aItemId : 1 x uint16 + 2B pad
    const slabVertTotal = slabQuadTotal * 4;
    const slabIndexCount = slabQuadTotal * 6;
    const slabRaw = new ArrayBuffer(slabVertTotal * 20);
    const slabF32 = new Float32Array(slabRaw);
    const slabI8 = new Int8Array(slabRaw);
    const slabU16 = new Uint16Array(slabRaw);
    const slabUseU32 = slabVertTotal > 65535;
    const slabIndices = slabUseU32 ? new Uint32Array(slabIndexCount) : new Uint16Array(slabIndexCount);

    // Unified Line VBO: [rim | detail | corner | major] in a single VAO (eliminates 3 VAO binds/frame)
    const rimStart = 0;
    const detailStart = rimStart + rimVertTotal;
    const cornerStart = detailStart + detailLineVertTotal;
    const majorStart = cornerStart + cornerLineVertTotal;
    const totalLineVerts = majorStart + majorLineVertTotal;
    const lineData = new Float32Array(totalLineVerts * 4);

    const packNorm = (v) => {
      const n = Math.round(v * 127);
      return n < -127 ? -127 : (n > 127 ? 127 : n);
    };
    const packMm = (d) => {
      if (d <= 0) return 0;
      const mm = Math.round(d * 1000);
      return mm >= 65535 ? 65535 : mm;
    };

    let tvi = 0, ftvi = 0, svi = 0, si = 0;
    let rp = rimStart * 4, dlp = detailStart * 4, clp = cornerStart * 4, lp = majorStart * 4;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const src = useClean ? it._cleanSrc : it._rawSrc;
      if (!src) continue;
      const id = it.itemId;

      const tv = src.triVerts;
      const ed = src.triEdgeDist;
      if (it.isFallback) {
        for (let k = 0, dk = 0; k < tv.length; k += 6, dk += 3) {
          const fOff = ftvi * 6;
          const bOff = ftvi * 24 + 12;
          const uOff = ftvi * 12 + 8;
          fbF32[fOff]     = tv[k];
          fbF32[fOff + 1] = tv[k + 1];
          fbF32[fOff + 2] = tv[k + 2];
          fbI8[bOff]      = packNorm(tv[k + 3]);
          fbI8[bOff + 1]  = packNorm(tv[k + 4]);
          fbI8[bOff + 2]  = packNorm(tv[k + 5]);
          fbU16[uOff]     = id;
          fbU16[uOff + 1] = ed ? packMm(ed[dk]) : 65535;
          fbU16[uOff + 2] = ed ? packMm(ed[dk + 1]) : 65535;
          fbU16[uOff + 3] = ed ? packMm(ed[dk + 2]) : 65535;
          ftvi++;
        }
      } else {
        for (let k = 0, dk = 0; k < tv.length; k += 6, dk += 3) {
          const fOff = tvi * 6;
          const bOff = tvi * 24 + 12;
          const uOff = tvi * 12 + 8;
          triF32[fOff]     = tv[k];
          triF32[fOff + 1] = tv[k + 1];
          triF32[fOff + 2] = tv[k + 2];
          triI8[bOff]      = packNorm(tv[k + 3]);
          triI8[bOff + 1]  = packNorm(tv[k + 4]);
          triI8[bOff + 2]  = packNorm(tv[k + 5]);
          triU16[uOff]     = id;
          triU16[uOff + 1] = ed ? packMm(ed[dk]) : 65535;
          triU16[uOff + 2] = ed ? packMm(ed[dk + 1]) : 65535;
          triU16[uOff + 3] = ed ? packMm(ed[dk + 2]) : 65535;
          tvi++;
        }
      }

      // Deduplicate each 6-vertex slab quad [t0, t1, b1, t0, b1, b0] -> 4 indexed vertices
      const sv = src.slabVerts;
      for (let k = 0; k + 35 < sv.length; k += 36) {
        const bv = svi;
        const nx = packNorm(sv[k + 3]);
        const nz = packNorm(sv[k + 5]);

        // v0 = t0 (k + 0), v1 = t1 (k + 6), v2 = b1 (k + 12), v3 = b0 (k + 30)
        const vOffs0 = k, vOffs1 = k + 6, vOffs2 = k + 12, vOffs3 = k + 30;
        let fOff = svi * 5, bOff = svi * 20 + 12, uOff = svi * 10 + 8;
        slabF32[fOff] = sv[vOffs0]; slabF32[fOff + 1] = sv[vOffs0 + 1]; slabF32[fOff + 2] = sv[vOffs0 + 2];
        slabI8[bOff] = nx; slabI8[bOff + 1] = 0; slabI8[bOff + 2] = nz; slabU16[uOff] = id; svi++;

        fOff = svi * 5; bOff = svi * 20 + 12; uOff = svi * 10 + 8;
        slabF32[fOff] = sv[vOffs1]; slabF32[fOff + 1] = sv[vOffs1 + 1]; slabF32[fOff + 2] = sv[vOffs1 + 2];
        slabI8[bOff] = nx; slabI8[bOff + 1] = 0; slabI8[bOff + 2] = nz; slabU16[uOff] = id; svi++;

        fOff = svi * 5; bOff = svi * 20 + 12; uOff = svi * 10 + 8;
        slabF32[fOff] = sv[vOffs2]; slabF32[fOff + 1] = sv[vOffs2 + 1]; slabF32[fOff + 2] = sv[vOffs2 + 2];
        slabI8[bOff] = nx; slabI8[bOff + 1] = 127; slabI8[bOff + 2] = nz; slabU16[uOff] = id; svi++;

        fOff = svi * 5; bOff = svi * 20 + 12; uOff = svi * 10 + 8;
        slabF32[fOff] = sv[vOffs3]; slabF32[fOff + 1] = sv[vOffs3 + 1]; slabF32[fOff + 2] = sv[vOffs3 + 2];
        slabI8[bOff] = nx; slabI8[bOff + 1] = 127; slabI8[bOff + 2] = nz; slabU16[uOff] = id; svi++;

        slabIndices[si++] = bv;
        slabIndices[si++] = bv + 1;
        slabIndices[si++] = bv + 2;
        slabIndices[si++] = bv;
        slabIndices[si++] = bv + 2;
        slabIndices[si++] = bv + 3;
      }

      const rv = src.rimLines;
      for (let k = 0; k < rv.length; k += 3) {
        lineData[rp++] = rv[k]; lineData[rp++] = rv[k + 1]; lineData[rp++] = rv[k + 2];
        lineData[rp++] = id;
      }

      const dlv = src.detailLines;
      if (dlv) {
        for (let k = 0; k < dlv.length; k += 3) {
          lineData[dlp++] = dlv[k]; lineData[dlp++] = dlv[k + 1]; lineData[dlp++] = dlv[k + 2];
          lineData[dlp++] = id;
        }
      }

      const clv = src.cornerLines;
      if (clv) {
        for (let k = 0; k < clv.length; k += 3) {
          lineData[clp++] = clv[k]; lineData[clp++] = clv[k + 1]; lineData[clp++] = clv[k + 2];
          lineData[clp++] = id;
        }
      }

      const lv = src.lines;
      for (let k = 0; k < lv.length; k += 3) {
        lineData[lp++] = lv[k]; lineData[lp++] = lv[k + 1]; lineData[lp++] = lv[k + 2];
        lineData[lp++] = id;
      }
    }

    const makeFloorVao = (bufBytes, count) => {
      if (count === 0) return { vao: null, buf: null };
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, bufBytes, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.BYTE, true, 24, 12);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 1, gl.UNSIGNED_SHORT, false, 24, 16);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribPointer(3, 3, gl.UNSIGNED_SHORT, false, 24, 18);
      gl.bindVertexArray(null);
      return { vao, buf };
    };

    const makeSlabVao = (bufBytes, idxArr) => {
      if (idxArr.length === 0) return { vao: null, buf: null, ibo: null };
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, bufBytes, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.BYTE, true, 20, 12);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 1, gl.UNSIGNED_SHORT, false, 20, 16);
      const ibo = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idxArr, gl.STATIC_DRAW);
      gl.bindVertexArray(null);
      return { vao, buf, ibo };
    };

    const makeInstancedLineSliceVao = (buf, startVert, vertCount) => {
      const segCount = (vertCount / 2) | 0;
      if (!buf || segCount <= 0) return null;
      const baseByteOffset = startVert * 16;
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      // Each instance reads one segment [p0(12B), id0(4B), p1(12B), id1(4B)] = 32 bytes
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, baseByteOffset);
      gl.vertexAttribDivisor(0, 1);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 32, baseByteOffset + 12);
      gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 32, baseByteOffset + 16);
      gl.vertexAttribDivisor(2, 1);
      gl.bindVertexArray(null);
      return vao;
    };

    const triG = makeFloorVao(triRaw, triVertTotal);
    const fbTriG = makeFloorVao(fbRaw, fbTriVertTotal);
    const slabG = makeSlabVao(slabRaw, slabIndices);

    let lineBuf = null;
    if (lineData.length > 0) {
      lineBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
      gl.bufferData(gl.ARRAY_BUFFER, lineData, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }

    return {
      triVao: triG.vao,
      triBuf: triG.buf,
      triVertCount: triVertTotal,
      fbTriVao: fbTriG.vao,
      fbTriBuf: fbTriG.buf,
      fbTriVertCount: fbTriVertTotal,
      slabVao: slabG.vao,
      slabBuf: slabG.buf,
      slabIbo: slabG.ibo,
      slabIndexCount,
      slabIndexType: slabUseU32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
      lineBuf,
      rimVao: makeInstancedLineSliceVao(lineBuf, rimStart, rimVertTotal),
      rimSegCount: (rimVertTotal / 2) | 0,
      detailLineVao: makeInstancedLineSliceVao(lineBuf, detailStart, detailLineVertTotal),
      detailLineSegCount: (detailLineVertTotal / 2) | 0,
      cornerLineVao: makeInstancedLineSliceVao(lineBuf, cornerStart, cornerLineVertTotal),
      cornerLineSegCount: (cornerLineVertTotal / 2) | 0,
      majorLineVao: makeInstancedLineSliceVao(lineBuf, majorStart, majorLineVertTotal),
      majorLineSegCount: (majorLineVertTotal / 2) | 0,
    };
  }

  _syncModeBounds(useClean) {
    for (const gm of this.gpuMeshes.values()) {
      const b = useClean ? (gm.cleanBounds3d || gm.rawBounds3d) : (gm.rawBounds3d || gm.cleanBounds3d);
      const mc = useClean ? (gm.cleanMeanCenter || gm.rawMeanCenter) : (gm.rawMeanCenter || gm.cleanMeanCenter);
      const my = useClean ? (gm.cleanMeanY ?? gm.rawMeanY) : (gm.rawMeanY ?? gm.cleanMeanY);
      if (b) gm.bounds3d = b;
      if (mc) gm.meanCenter = mc;
      if (my !== null && my !== undefined) gm.meanY = my;
    }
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
            gm.cleanBvh = null;
            gm.cleanBounds3d = mesh.clean?.bounds3d || mesh.bounds3d;
            gm.cleanMeanCenter = mesh.clean?.meanCenter || mesh.meanCenter;
            gm.cleanMeanY = mesh.clean?.meanY ?? mesh.meanY;
          } else {
            gm.pickTris = mesh.pickTris;
            gm.triCount = mesh.triCount;
            gm.rawBvh = null;
            gm.rawBounds3d = mesh.raw?.bounds3d || mesh.bounds3d;
            gm.rawMeanCenter = mesh.raw?.meanCenter || mesh.meanCenter;
            gm.rawMeanY = mesh.raw?.meanY ?? mesh.meanY;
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
              gm.cleanBvh = null;
              gm.cleanBounds3d = mesh.bounds3d;
              gm.cleanMeanCenter = mesh.meanCenter;
              gm.cleanMeanY = mesh.meanY;
            } else {
              gm.pickTris = mesh.pickTris;
              gm.triCount = mesh.triCount;
              gm.rawBvh = null;
              gm.rawBounds3d = mesh.bounds3d;
              gm.rawMeanCenter = mesh.meanCenter;
              gm.rawMeanY = mesh.meanY;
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
    this._syncModeBounds(Boolean(this.options.clean));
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
    this._itemTexDirty = true;
    this._itemBoundsDirty = true;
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
      const gm = {
        pickTris: mesh.pickTris,
        triCount: mesh.triCount,
        cleanPickTris: mesh.cleanPickTris,
        cleanTriCount: mesh.cleanTriCount,
        cleanBvh: null,
        rawBvh: null,
        cleanBounds3d: useClean ? (mesh.clean?.bounds3d || mesh.bounds3d) : null,
        cleanMeanCenter: useClean ? (mesh.clean?.meanCenter || mesh.meanCenter) : null,
        cleanMeanY: useClean ? (mesh.clean?.meanY ?? mesh.meanY) : null,
        rawBounds3d: useClean ? null : (mesh.raw?.bounds3d || mesh.bounds3d),
        rawMeanCenter: useClean ? null : (mesh.raw?.meanCenter || mesh.meanCenter),
        rawMeanY: useClean ? null : (mesh.raw?.meanY ?? mesh.meanY),
        bounds3d: mesh.bounds3d,
        meanCenter: mesh.meanCenter,
        meanY: mesh.meanY,
        isFallback: Boolean(mesh.isFallback),
      };
      this.gpuMeshes.set(key, gm);
      items.push({
        key,
        itemId,
        mesh: gm,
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
      this.batches[modeKey] = this._buildStaticBatch(items, useClean);
    }
    for (const it of items) {
      it._cleanSrc = null;
      it._rawSrc = null;
    }
    this._builtModes[modeKey] = true;
    this._rebuildWorldDoors();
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
      const isZoomKey = key === "+" || key === "=" || key === "-" || key === "_";
      this._clearZoomGesture(isZoomKey);
      if (isZoomKey) {
        this.goal.zoom = this.cam.zoom;
      }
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
      const useCleanPick = Boolean(useClean && mesh.cleanPickTris);
      const tris = useCleanPick ? mesh.cleanPickTris : mesh.pickTris;
      const count = useCleanPick ? mesh.cleanTriCount : mesh.triCount;
      if (!tris || count === 0) return;
      const boxT = rayIntersectsAABB(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, mesh.bounds3d);
      if (boxT >= bestT) return;

      let hitT;
      if (count > 32) {
        let bvh = useCleanPick ? mesh.cleanBvh : mesh.rawBvh;
        if (!bvh) {
          bvh = buildMeshBVH(tris, count);
          if (useCleanPick) mesh.cleanBvh = bvh;
          else mesh.rawBvh = bvh;
        }
        hitT = bvh
          ? rayIntersectsBVH(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, tris, bvh, bestT)
          : rayIntersectsMesh(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, tris, count, bestT);
      } else {
        hitT = rayIntersectsMesh(ray.ox, ray.oy, ray.oz, ray.dx, ray.dy, ray.dz, tris, count, bestT);
      }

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

    const items = this.sceneItems;
    if (items.length > 0) {
      const showCaps = Boolean(this.options.caps);
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.isCap) {
          if (!showCaps) continue;
          const cap = this.spatial.caps[it.capIdx];
          if (cap && !cap.inaccessible) testEntry("cap", it.capIdx, cap, it.mesh);
        } else {
          testEntry("room", it.idx, it.room, it.mesh);
        }
      }
    } else {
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

  _setCursor(next) {
    if (this._lastCursor !== next) {
      this._lastCursor = next;
      this.canvas.style.cursor = next;
    }
  }

  _refreshCanvasRect() {
    this._canvasRect = this.canvas.getBoundingClientRect();
    return this._canvasRect;
  }

  _bindEvents() {
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas.parentElement || this.canvas);
    this._watchDevicePixelRatio();

    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    this.canvas.addEventListener("pointerenter", () => this._refreshCanvasRect());

    this.canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.button !== 2 && e.button !== 1) return;
      this._refreshCanvasRect();
      this.canvas.focus({ preventScroll: true });
      this.canvas.setPointerCapture(e.pointerId);
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.activePointers.size >= 2) {
        this.drag = null;
        if (this.activePointers.size === 2) {
          const pts = Array.from(this.activePointers.values());
          this.pinchState = {
            dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
            cx: (pts[0].x + pts[1].x) * 0.5,
            cy: (pts[0].y + pts[1].y) * 0.5,
          };
        } else {
          this.pinchState = null;
        }
        return;
      }

      let mode = "pan";
      if (e.button === 2 || (e.shiftKey && (e.button === 0 || e.button === 1))) {
        mode = "orbit";
      }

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
      this._setCursor(mode === "orbit" ? "grabbing" : "move");
    });

    this.canvas.addEventListener("pointermove", (e) => {
      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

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

      const rect = this._canvasRect || this._refreshCanvasRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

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
      this._setCursor(hit ? "pointer" : "grab");
      if (changed) {
        this._itemTexDirty = true;
        this.scheduleRender();
      }
      if (this.callbacks.onHover) {
        this.callbacks.onHover(hit, e.clientX, e.clientY);
      }
    });

    const rebaselinePinch = () => {
      if (this.activePointers.size === 2) {
        const pts = Array.from(this.activePointers.values());
        this.pinchState = {
          dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
          cx: (pts[0].x + pts[1].x) * 0.5,
          cy: (pts[0].y + pts[1].y) * 0.5,
        };
      } else {
        this.pinchState = null;
      }
    };

    const endDrag = (e) => {
      this.activePointers.delete(e.pointerId);
      rebaselinePinch();

      if (!this.drag || this.drag.pointerId !== e.pointerId) return;
      const dragInfo = this.drag;
      this.drag = null;
      this._setCursor(this.hoveredHit ? "pointer" : "grab");
      if (e.type === "pointercancel") return;

      const wasClick = !dragInfo.moved && dragInfo.button === 0;
      if (wasClick) {
        const rect = this._refreshCanvasRect();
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
        this._itemTexDirty = true;
        this.scheduleRender();
      }
    };

    this.canvas.addEventListener("pointerup", endDrag);
    this.canvas.addEventListener("pointercancel", endDrag);
    this.canvas.addEventListener("lostpointercapture", (e) => {
      this.activePointers.delete(e.pointerId);
      if (this.drag && this.drag.pointerId === e.pointerId) {
        this.drag = null;
        this._setCursor("");
      }
      rebaselinePinch();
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
      this._itemTexDirty = true;
      this._itemBoundsDirty = true;
      this.scheduleRender();
    });
    this.canvas.addEventListener("pointerleave", () => {
      if (this.hoveredHit) {
        this.hoveredHit = null;
        this._itemTexDirty = true;
        this.scheduleRender();
        if (this.callbacks.onHover) this.callbacks.onHover(null, 0, 0);
      }
    });

    this.canvas.addEventListener("dblclick", (e) => {
      const rect = this._refreshCanvasRect();
      const hit = this._pick3D(e.clientX - rect.left, e.clientY - rect.top);
      if (hit?.kind === "room") {
        this.selectedRoomIdx = hit.idx;
        this.selectedCapIdx = null;
        this._itemTexDirty = true;
        if (this.callbacks.onSelectRoom) this.callbacks.onSelectRoom(hit.idx);
        this.focusRoom(hit.idx);
      } else if (hit?.kind === "cap") {
        this.selectedCapIdx = hit.idx;
        this.selectedRoomIdx = null;
        this._itemTexDirty = true;
        if (this.callbacks.onSelectCap) this.callbacks.onSelectCap(hit.idx);
        this.focusCap(hit.idx);
      }
    });

    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      this._userMovedSinceLayout = true;

      let rawDelta = e.deltaY;
      if (e.deltaMode === 1) rawDelta *= 32;
      else if (e.deltaMode === 2) rawDelta *= 320;
      const delta = clamp(rawDelta, -180, 180);
      if (!delta) return;

      const rect = this._refreshCanvasRect();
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
    const nextGlDpr = Math.min(window.devicePixelRatio || 1, 2);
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
    this._canvasRect = null;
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
    this.worldDoors = [];
    this.selectedRoomIdx = null;
    this.selectedCapIdx = null;
    this.hoveredHit = null;
    this._setCursor("");
    this._disposeGpuMeshes();
    this._shadowDirty = true;
    this._itemTexDirty = true;
    this._itemBoundsDirty = true;
    this.gpuMeshes?.clear();
    this.sceneItems = [];
    this._overlayRenderer?.clearCache();
  }

  updateSummary(summary) {
    this.summary = summary;
    this._itemTexDirty = true;
    this._rebuildWorldExoSpawns();
    this.scheduleRender();
  }

  _snapDoorY(door) {
    const px = door.pos[0], py = door.pos[1], pz = door.pos[2];
    const mA = this.gpuMeshes.get(`r:${door.from}`);
    const mB = this.gpuMeshes.get(`r:${door.to}`);
    const useClean = Boolean(this.options.clean);
    const getTris = (gm) => {
      if (!gm || gm.isFallback) return null;
      const tris = useClean ? (gm.cleanPickTris || gm.pickTris) : (gm.pickTris || gm.cleanPickTris);
      const count = useClean
        ? (gm.cleanPickTris ? gm.cleanTriCount : gm.triCount)
        : (gm.pickTris ? gm.triCount : gm.cleanTriCount);
      return tris && count > 0 ? { tris, count } : null;
    };
    const pairs = [getTris(mA), getTris(mB)].filter(Boolean);
    if (pairs.length === 0) return py;

    // Place door markers cleanly at doorway chest height (~1.25m) above the seam floor
    // so they never sit buried inside the slab gap nor float 15m up on tall outdoor portals.
    const DOOR_HOVER_Y = 1.25;

    // 1. Direct downward raycast from py + 1.5 hits the highest floor directly beneath the portal center
    const startY = py + 1.5;
    let bestT = Infinity;
    for (let k = 0; k < pairs.length; k++) {
      const t = rayIntersectsMesh(px, startY, pz, 0, -1, 0, pairs[k].tris, pairs[k].count, 30);
      if (Number.isFinite(t) && t < bestT) bestT = t;
    }
    if (bestT < 30) return (startY - bestT) + DOOR_HOVER_Y;

    // 2. Prefer near-doorway floor vertices (<= 6m XZ, within 4.5m below portal) so multi-deck
    //    lower floors underneath a doorway never pull the marker down; fall back to <= 8m XZ / 30m
    //    drop for tall outdoor canyon portals.
    let nearY = null;
    let nearDist2 = Infinity;
    let farY = null;
    let farScore = Infinity;
    for (let k = 0; k < pairs.length; k++) {
      const tris = pairs[k].tris;
      for (let i = 0; i < tris.length; i += 3) {
        const vx = tris[i], vy = tris[i + 1], vz = tris[i + 2];
        const dy = py - vy;
        if (dy < -1.5 || dy > 30) continue;
        const dx = vx - px, dz = vz - pz;
        const xz2 = dx * dx + dz * dz;
        if (dy <= 4.5 && xz2 <= 36 && xz2 < nearDist2) {
          nearDist2 = xz2;
          nearY = vy;
        }
        if (xz2 <= 64) {
          const score = Math.sqrt(xz2) + Math.max(0, dy) * 0.25;
          if (score < farScore) {
            farScore = score;
            farY = vy;
          }
        }
      }
    }
    const floorY = nearY !== null ? nearY : farY;
    return floorY !== null ? floorY + DOOR_HOVER_Y : py;
  }

  _rebuildWorldDoors() {
    const doors = this.spatial?.doors;
    if (!doors || doors.length === 0) {
      this.worldDoors = [];
      return;
    }
    this.worldDoors = doors.map((d) => {
      const snappedY = this._snapDoorY(d);
      return snappedY === d.pos[1]
        ? d
        : { ...d, pos: [d.pos[0], snappedY, d.pos[2]] };
    });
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
      this._itemBoundsDirty = true;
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
    const prevClean = this.options.clean;
    if (patch && ("clean" in patch || "caps" in patch)) {
      this._shadowDirty = true;
      this._itemTexDirty = true;
    }
    Object.assign(this.options, patch);
    if (patch && "clean" in patch && patch.clean !== prevClean && this.spatial) {
      this._ensureModeBuilt(Boolean(this.options.clean));
      this._syncModeBounds(Boolean(this.options.clean));
      this._rebuildWorldDoors();
      const nextMeanY = this._recomputeLayoutBounds();
      if (nextMeanY !== null) this.layoutMeanY = nextMeanY;
    }
    if (patch && "caps" in patch && patch.caps !== prevCaps) {
      if (this.options.caps && !this._capsBuilt && this.spatial) {
        this._rebuildGpuScene();
      }
      this._recomputeLayoutBounds();
      if (!this.options.caps) {
        if (this.hoveredHit?.kind === "cap") {
          this.hoveredHit = null;
          this._setCursor("");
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
    this._itemTexDirty = true;
    if (centerCamera && idx !== null) {
      this.focusRoom(idx);
      return;
    }
    this.scheduleRender();
  }

  selectCap(capIdx, centerCamera = false) {
    this.selectedCapIdx = capIdx;
    this.selectedRoomIdx = null;
    this._itemTexDirty = true;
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
    this._itemBoundsDirty = true;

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

    // Exact analytical critically-damped spring (zeta=1) on log(zoom)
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

    const glDpr = this.glDpr || 1;
    const maxPhysDim = Math.max(1000, this.width, this.height) * glDpr;
    const epsPos = 0.015 / Math.max(0.2, c.zoom * glDpr);
    const epsAngle = (0.02 / maxPhysDim) / DEG_TO_RAD;
    const epsZoom = 0.025 / maxPhysDim;
    const epsZoomVel = epsZoom * ZOOM_SPRING_OMEGA;
    const zoomSettled = Math.abs(x1) < epsZoom && Math.abs(v1) < epsZoomVel;
    const settled =
      zoomSettled &&
      Math.abs(c.tx - g.tx) < epsPos &&
      Math.abs(c.ty - g.ty) < epsPos &&
      Math.abs(c.tz - g.tz) < epsPos &&
      Math.abs(c.yaw - g.yaw) < epsAngle &&
      Math.abs(c.pitch - g.pitch) < epsAngle;

    if (settled) {
      this._autoTransition = false;
      this.zoomLogVel = 0;
      if (this.zoomAnchor) {
        // Freehand wheel zoom: absorb sub-pixel residual into goal instead of snapping cam
        // so 1px ink lines and MSAA coverage never subtly twitch when zooming stops.
        g.zoom = c.zoom;
        g.tx = c.tx;
        g.ty = c.ty;
        g.tz = c.tz;
        this.zoomAnchor = null;
      } else {
        c.zoom = g.zoom;
        c.tx = g.tx;
        c.ty = g.ty;
        c.tz = g.tz;
      }
      c.yaw = g.yaw;
      c.pitch = g.pitch;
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

  get _labelSpriteScale() {
    return this._overlayRenderer ? this._overlayRenderer._labelSpriteScale : 0;
  }

  _drawLabels(ctx, mvp, w, h, zoom) {
    if (!this._overlayRenderer || !this.spatial) return;
    this._overlayRenderer._drawLabels(
      ctx,
      this.spatial.rooms,
      this.summary,
      this.gpuMeshes,
      this.options.labelMode,
      this.selectedRoomIdx,
      this.hoveredHit,
      mvp,
      w,
      h,
      zoom,
      this.dpr
    );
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
    this._overlayRenderer.render(this, vp);
  }

  _updateItemTexture(gl) {
    const items = this.sceneItems;
    const count = items.length;
    if (!count) return;

    const palVer = getCategoryColorsVersion();
    const boundsDirty = this._itemBoundsDirty;
    if (!this._itemTexDirty && !boundsDirty && palVer === this._lastPaletteVersion) {
      return;
    }

    const data = this.itemTexData;
    const rowStride = MAX_BATCH_ITEMS * 4;
    const roomInfos = this.summary?.roomInfos || [];
    const capInfos = this.summary?.capInfos || [];
    const showCaps = Boolean(this.options.caps);

    const toByte = (v) => clamp(Math.round(v * 255), 0, 255);
    const layoutMinY = this.layoutBounds ? this.layoutBounds[1] : this.layoutMeanY - 10;
    const layoutMaxY = this.layoutBounds ? this.layoutBounds[4] : this.layoutMeanY + 10;
    const invLayoutSpanY = 1 / Math.max(1e-3, layoutMaxY - layoutMinY);

    for (let i = 0; i < count; i++) {
      const it = items[i];
      const off0 = it.itemId * 4;
      const off2 = rowStride * 2 + off0;

      let tint, hi, visible;
      if (!it.isCap) {
        const info = roomInfos[it.roomPos] || null;
        const isSelected = this.selectedRoomIdx === it.idx;
        const isHovered = this.hoveredHit?.kind === "room" && this.hoveredHit?.idx === it.idx;
        writeHexRgbBytes(getRoomColorHex(it.room, info), data, off0);
        const idleTint = getRoomIdleTint(it.room, info);
        tint = isSelected ? Math.max(0.34, idleTint) : (isHovered ? Math.max(0.28, idleTint) : idleTint);
        hi = isSelected ? 0.9 : (isHovered ? 0.5 : 0.0);
        visible = 1.0;
      } else {
        const info = capInfos[it.capIdx] || null;
        const isSelected = this.selectedCapIdx === it.idx;
        const isHovered = this.hoveredHit?.kind === "cap" && this.hoveredHit?.idx === it.idx;
        if (info?.color) {
          writeHexRgbBytes(info.color, data, off0);
        } else {
          data[off0] = 97;
          data[off0 + 1] = 115;
          data[off0 + 2] = 138;
        }
        tint = isSelected ? 0.34 : (isHovered ? 0.28 : (info?.color ? 0.26 : 0.12));
        hi = isSelected ? 0.9 : (isHovered ? 0.5 : 0.0);
        visible = showCaps ? 1.0 : 0.0;
      }
      data[off0 + 3] = toByte(tint);

      if (boundsDirty) {
        const off1 = rowStride + off0;
        const b = it.mesh?.bounds3d;
        const rMinN = b ? clamp((b[1] - layoutMinY) * invLayoutSpanY, 0, 1) : 0;
        const rMaxN = b ? clamp((b[4] - layoutMinY) * invLayoutSpanY, 0, 1) : 1;
        const uMin = Math.round(rMinN * 65535);
        const uMax = Math.round(rMaxN * 65535);
        data[off1]     = (uMin >> 8) & 255;
        data[off1 + 1] = uMin & 255;
        data[off1 + 2] = (uMax >> 8) & 255;
        data[off1 + 3] = uMax & 255;
      }

      data[off2]     = toByte(hi);
      data[off2 + 1] = it.isFallback ? 115 : 255;
      data[off2 + 2] = 0;
      data[off2 + 3] = visible > 0.5 ? 255 : 0;
    }

    // Upload only the active `count` columns via Core WebGL2 UNPACK_ROW_LENGTH (zero copy, ~90x fewer bytes)
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.itemTex);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, MAX_BATCH_ITEMS);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, count, 3, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);

    this._itemTexDirty = false;
    this._itemBoundsDirty = false;
    this._lastPaletteVersion = palVer;
  }

  _bakeShadowMap(gl, batch) {
    if (!this._shadowReady || !this.layoutBounds || !batch || !batch.triVao || batch.triVertCount === 0) return;
    const b = this.layoutBounds;
    const shadowSize = this._shadowSize || 2048;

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
    const invF = -2 / spanF;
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
    // 1.45m vertical overhang threshold prevents all slope/navmesh self-shadowing while keeping upper-deck shadows sharp
    this._shadowBias = clamp(1.45 / spanF, 0.0005, 0.055);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.viewport(0, 0, shadowSize, shadowSize);
    gl.colorMask(false, false, false, false);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.4, 2.0);

    gl.useProgram(this.shadowProg);
    gl.uniformMatrix4fv(this.shadowLoc.uLightMVP, false, this._lightMVP);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.itemTex);
    gl.uniform1i(this.shadowLoc.uItemTex, 1);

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
    const { mvp, viewDir, zoom } = vp;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.945, 0.916, 0.844, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    if (!this.spatial) return;

    const vis = this.visualSettings;
    const useClean = this.options.clean;
    const batch = this._getActiveBatch(useClean);

    this._updateItemTexture(gl);

    const shadowsEnabled = Boolean(vis.shadows && this._shadowReady && batch && batch.triVertCount > 0);
    if (shadowsEnabled && this._shadowDirty) {
      this._bakeShadowMap(gl, batch);
    }

    const smooth01 = (t) => t * t * (3 - 2 * t);
    const closeT = smooth01(clamp((zoom - 1.5) / 1.8, 0, 1));
    const shadowSize = this._shadowSize || 2048;

    // 1. Batched Shaded 3D Cutaway Slabs & Walkable Floors FIRST (opaque, hardware MSAA, populates depth buffer
    //    so hardware early-Z rejects 100% of covered room pixels during backdrop & drafting grid passes)
    gl.disable(gl.BLEND);
    if (batch && ((batch.slabVao && batch.slabIndexCount > 0) || (batch.triVao && batch.triVertCount > 0))) {
      gl.useProgram(this.floorProg);
      gl.uniformMatrix4fv(this.floorLoc.uMVP, false, mvp);
      gl.uniform3f(this.floorLoc.uViewDir, viewDir[0], viewDir[1], viewDir[2]);
      gl.uniform2f(
        this.floorLoc.uLayoutY,
        this.layoutBounds ? this.layoutBounds[1] : this.layoutMeanY - 10,
        this.layoutBounds ? this.layoutBounds[4] : this.layoutMeanY + 10
      );
      gl.uniformMatrix4fv(this.floorLoc.uLightMVP, false, this._lightMVP);
      gl.uniform4f(
        this.floorLoc.uShadowParams,
        shadowsEnabled ? 1.0 : 0.0,
        this._shadowBias,
        1.0 / shadowSize,
        this._shadowSpanM
      );

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.itemTex);
      gl.uniform1i(this.floorLoc.uShadowMap, 0);
      gl.uniform1i(this.floorLoc.uItemTex, 1);

      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);

      // 1a. Indexed extruded cutaway slabs (clean 2-band shading, zero fake halo)
      if (batch.slabVao && batch.slabIndexCount > 0) {
        gl.polygonOffset(1.5, 1.5);
        gl.uniform1f(this.floorLoc.uIsSlab, 1.0);
        gl.bindVertexArray(batch.slabVao);
        gl.drawElements(gl.TRIANGLES, batch.slabIndexCount, batch.slabIndexType, 0);
      }

      // 1b. Walkable 3D floors (pure gouache + exact edge pooling + per-room pit depth + silky static shadows)
      if (batch.triVao && batch.triVertCount > 0) {
        gl.polygonOffset(1.1, 1.1);
        gl.uniform1f(this.floorLoc.uIsSlab, 0.0);
        gl.bindVertexArray(batch.triVao);
        gl.drawArrays(gl.TRIANGLES, 0, batch.triVertCount);
      }
      gl.disable(gl.POLYGON_OFFSET_FILL);
    }

    // 2. Crisp Warm Architectural Drafting Paper Backdrop (far plane + DEPTH_TEST = 0% room overdraw!)
    if (this.backdropProg && this.gridVao) {
      gl.useProgram(this.backdropProg);
      gl.depthMask(false);
      gl.depthFunc(gl.LEQUAL);
      gl.bindVertexArray(this.gridVao);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    // 3. Continuous 4x geometric log-LOD drafting grid (early-Z skipped under opaque rooms)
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

      let gx = this.cam.tx;
      let gz = this.cam.tz;
      if (vp.basis && vp.basis.fy > 0.12) {
        const rayT = clamp((gridY - this.cam.ty) / vp.basis.fy, -extent * 0.35, extent * 0.35);
        gx += rayT * vp.basis.fx;
        gz += rayT * vp.basis.fz;
      }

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
    }

    // 4. Zoom-Adaptive Anti-Aliased Architectural Ink Linework (instanced screen-space quads)
    if (batch && batch.lineBuf) {
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(this.lineLoc.uMVP, false, mvp);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.itemTex);
      gl.uniform1i(this.lineLoc.uItemTex, 1);
      gl.depthMask(false);
      gl.depthFunc(gl.LEQUAL);

      const glW = this.canvas.width;
      const glH = this.canvas.height;
      const dprScale = this.glDpr || 1;
      const majorWidthPx = lerp(0.95, 1.15, closeT) * dprScale;
      const secondaryWidthPx = lerp(0.82, 0.96, closeT) * dprScale;
      const depthBiasNdc = 0.28 / Math.max(Z_HALF, vp.zHalf || Z_HALF);

      const detailAlpha = smooth01(clamp((zoom - 1.7) / 1.6, 0, 1)) * 0.92;
      const cornerAlpha = smooth01(clamp((zoom - 2.0) / 1.6, 0, 1)) * 0.90;
      const rimAlpha = lerp(0.30, 0.86, closeT);
      const majorAlpha = lerp(0.76, 0.96, closeT);

      // 4a. Major slab underside rim lines (soft at overview zoom so 2px slabs never double-ink)
      if (batch.rimVao && batch.rimSegCount > 0) {
        gl.uniform4f(this.lineLoc.uViewport, glW, glH, secondaryWidthPx, depthBiasNdc);
        gl.uniform1f(this.lineLoc.uLineMode, 2.0);
        gl.uniform1f(this.lineLoc.uLineAlpha, rimAlpha);
        gl.bindVertexArray(batch.rimVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.rimSegCount);
      }

      // 4b. Small interior pillar/prop cutout outlines (fade out completely at far overview zoom)
      if (detailAlpha > 0.01 && batch.detailLineVao && batch.detailLineSegCount > 0) {
        gl.uniform4f(this.lineLoc.uViewport, glW, glH, secondaryWidthPx, depthBiasNdc);
        gl.uniform1f(this.lineLoc.uLineMode, 0.0);
        gl.uniform1f(this.lineLoc.uLineAlpha, detailAlpha);
        gl.bindVertexArray(batch.detailLineVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.detailLineSegCount);
      }

      // 4c. Real vertical slab corner ink lines (fade in cleanly as slabs grow taller on screen)
      if (cornerAlpha > 0.01 && batch.cornerLineVao && batch.cornerLineSegCount > 0) {
        gl.uniform4f(this.lineLoc.uViewport, glW, glH, secondaryWidthPx, depthBiasNdc);
        gl.uniform1f(this.lineLoc.uLineMode, 0.0);
        gl.uniform1f(this.lineLoc.uLineAlpha, cornerAlpha);
        gl.bindVertexArray(batch.cornerLineVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.cornerLineSegCount);
      }

      // 4d. Primary outer silhouettes & major architectural openings
      if (batch.majorLineVao && batch.majorLineSegCount > 0) {
        gl.uniform4f(this.lineLoc.uViewport, glW, glH, majorWidthPx, depthBiasNdc);
        gl.uniform1f(this.lineLoc.uLineMode, 0.0);
        gl.uniform1f(this.lineLoc.uLineAlpha, majorAlpha);
        gl.bindVertexArray(batch.majorLineVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.majorLineSegCount);
      }
    }

    // 5. Translucent fallback room quads (no depth writes, no shadows)
    if (batch && batch.fbTriVao && batch.fbTriVertCount > 0) {
      gl.useProgram(this.floorProg);
      gl.uniformMatrix4fv(this.floorLoc.uMVP, false, mvp);
      gl.uniform3f(this.floorLoc.uViewDir, viewDir[0], viewDir[1], viewDir[2]);
      gl.uniform2f(
        this.floorLoc.uLayoutY,
        this.layoutBounds ? this.layoutBounds[1] : this.layoutMeanY - 10,
        this.layoutBounds ? this.layoutBounds[4] : this.layoutMeanY + 10
      );
      gl.uniformMatrix4fv(this.floorLoc.uLightMVP, false, this._lightMVP);
      gl.uniform4f(this.floorLoc.uShadowParams, 0.0, this._shadowBias, 1.0 / shadowSize, this._shadowSpanM);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.itemTex);
      gl.uniform1i(this.floorLoc.uShadowMap, 0);
      gl.uniform1i(this.floorLoc.uItemTex, 1);

      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1.1, 1.1);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(false);
      gl.uniform1f(this.floorLoc.uIsSlab, 0.0);
      gl.bindVertexArray(batch.fbTriVao);
      gl.drawArrays(gl.TRIANGLES, 0, batch.fbTriVertCount);
      gl.disable(gl.POLYGON_OFFSET_FILL);
    }

    gl.depthMask(true);
    gl.bindVertexArray(null);
  }
}
