/**
 * Pure 3D orthographic math, camera projection/framing, Möller-Trumbore ray picking,
 * and topological navmesh architecture generation (zero DOM/WebGL dependencies).
 *
 * Architectural geometry guarantees:
 * - Top ink outlines, extruded slabs, underside rims, and vertical slab corner creases
 *   are all derived from the exact same topological open boundary edges (zero shortcut lines).
 * - Flat horizontal floors stay strictly flat-normal (zero Gouraud "dent" shading), while
 *   sloped ramps smooth cleanly across curved faces.
 * - Interior dihedral creases highlight ramp/step transitions automatically.
 * - Per-triangle barycentric boundary altitudes supply exact meter-scale edge distances
 *   for razor-sharp architectural gouache edge pooling at any zoom level.
 */

export const DEG_TO_RAD = Math.PI / 180;
export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 32;
export const Z_HALF = 2500;
export const SLAB_DEPTH = 1.45;

const FLAT_NORMAL_Y_THRESHOLD = 0.985;   // ~10 deg from horizontal: protect flat floors from normal bleed
const CREASE_DOT_THRESHOLD = 0.94;       // ~20 deg bend between adjacent triangles -> subtle interior crease
const CORNER_DOT_THRESHOLD = 0.78;       // ~38.7 deg turn between adjacent boundary walls -> vertical corner ink
const NO_EDGE_DIST = 99.0;

export function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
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

      if (fullRight - hRight >= 180) {
        candidates.push(fitBox(hRight, fullTop, fullRight, fullBottom));
      }
      if (fullBottom - hBottom >= 180) {
        candidates.push(fitBox(fullLeft, hBottom, fullRight, fullBottom));
      }

      if (candidates.length > 0) {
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

export function transformNavVertex(lx, ly, lz, m) {
  return [
    lx * m[0] + ly * m[4] + lz * m[8] + m[12],
    lx * m[1] + ly * m[5] + lz * m[9] + m[13],
    lx * m[2] + ly * m[6] + lz * m[10] + m[14],
  ];
}

/**
 * Flat-floor-protected, area-weighted crease-aware vertex normal smoothing.
 * - Flat horizontal floor triangles (ny >= 0.985) stay strictly flat [0, 1, 0],
 *   completely eliminating Gouraud "dented tin" shading blobs across flat decks.
 * - Sloped ramps & basins smooth cleanly across neighboring slopes (dot >= 0.80)
 *   while preserving crisp creases along steep stairs and ledges.
 */
function smoothMeshNormals(triVerts, triIdx, nv) {
  if (!triVerts || !triIdx || nv <= 0) return;
  const nIdx = triIdx.length;
  if (nIdx < 3) return;
  const accX = new Float32Array(nv);
  const accY = new Float32Array(nv);
  const accZ = new Float32Array(nv);

  // Only accumulate normals from sloped triangles so flat decks never bleed into or absorb slope tilts
  for (let t = 0; t + 2 < nIdx; t += 3) {
    const b = t * 6;
    const fny = triVerts[b + 4];
    if (fny >= FLAT_NORMAL_Y_THRESHOLD) continue;

    const x0 = triVerts[b],      y0 = triVerts[b + 1],  z0 = triVerts[b + 2];
    const x1 = triVerts[b + 6],  y1 = triVerts[b + 7],  z1 = triVerts[b + 8];
    const x2 = triVerts[b + 12], y2 = triVerts[b + 13], z2 = triVerts[b + 14];
    const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
    const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
    let cx = e1y * e2z - e1z * e2y;
    let cy = e1z * e2x - e1x * e2z;
    let cz = e1x * e2y - e1y * e2x;
    if (cy < 0) { cx = -cx; cy = -cy; cz = -cz; }
    const i0 = triIdx[t], i1 = triIdx[t + 1], i2 = triIdx[t + 2];
    accX[i0] += cx; accY[i0] += cy; accZ[i0] += cz;
    accX[i1] += cx; accY[i1] += cy; accZ[i1] += cz;
    accX[i2] += cx; accY[i2] += cy; accZ[i2] += cz;
  }

  const hasSmooth = new Uint8Array(nv);
  for (let v = 0; v < nv; v++) {
    const len = Math.hypot(accX[v], accY[v], accZ[v]);
    if (len > 1e-6) {
      const inv = 1 / len;
      accX[v] *= inv; accY[v] *= inv; accZ[v] *= inv;
      hasSmooth[v] = 1;
    }
  }

  for (let k = 0; k < nIdx; k++) {
    const off = k * 6 + 3;
    const fnx = triVerts[off], fny = triVerts[off + 1], fnz = triVerts[off + 2];
    if (fny >= FLAT_NORMAL_Y_THRESHOLD) {
      // Snap nearly-horizontal flat floors strictly upright for uniform architectural gouache fills
      triVerts[off] = 0;
      triVerts[off + 1] = 1;
      triVerts[off + 2] = 0;
      continue;
    }
    const v = triIdx[k];
    if (!hasSmooth[v]) continue;
    const snx = accX[v], sny = accY[v], snz = accZ[v];
    if (fnx * snx + fny * sny + fnz * snz >= 0.80) {
      const nx = fnx * 0.14 + snx * 0.86;
      const ny = fny * 0.14 + sny * 0.86;
      const nz = fnz * 0.14 + snz * 0.86;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-6) {
        const inv = 1 / len;
        triVerts[off] = nx * inv;
        triVerts[off + 1] = ny * inv;
        triVerts[off + 2] = nz * inv;
      }
    }
  }
}

/**
 * Single topological pass over kept triangles that produces 100% geometrically locked:
 * 1. `slabVerts`: extruded cutaway side walls along open boundary edges (`count === 1`)
 * 2. `lines`: primary architectural ink lines (exact top boundary contours + sharp vertical slab corners)
 * 3. `rimLines`: dark underside rim along slab bottoms
 * 4. `creaseLines`: subtle interior dihedral creases where ramps/steps bend (`count === 2`, dot < 0.94)
 * 5. `triEdgeDist`: exact perpendicular world-meter distance to open boundary edges per triangle vertex
 */
function buildTopologicalArchitecture(triVerts, triIndices, wx, wy, wz, depth = SLAB_DEPTH, triCentroidsXZ = null) {
  const nIdx = triIndices.length;
  if (nIdx < 3) {
    return {
      slabVerts: new Float32Array(0),
      lines: new Float32Array(0),
      rimLines: new Float32Array(0),
      creaseLines: new Float32Array(0),
      triEdgeDist: new Float32Array(0),
    };
  }

  const edgeMap = new Map();
  const edgeKey = (u, v) => (u < v ? u * 1048576 + v : v * 1048576 + u);
  const addEdge = (u, v, ox, oz, triIdxNum) => {
    const key = edgeKey(u, v);
    const cur = edgeMap.get(key);
    if (!cur) {
      edgeMap.set(key, { u, v, ox, oz, count: 1, t0: triIdxNum, t1: -1 });
    } else {
      cur.count++;
      if (cur.count === 2) cur.t1 = triIdxNum;
    }
  };

  for (let i = 0, ti = 0, tNum = 0; i + 2 < nIdx; i += 3, ti += 2, tNum++) {
    const a = triIndices[i], b = triIndices[i + 1], c = triIndices[i + 2];
    const area2 = Math.abs(
      (wx[b] - wx[a]) * (wz[c] - wz[a]) - (wz[b] - wz[a]) * (wx[c] - wx[a])
    );
    if (area2 > 1e-4 || !triCentroidsXZ) {
      addEdge(a, b, wx[c], wz[c], tNum);
      addEdge(b, c, wx[a], wz[a], tNum);
      addEdge(c, a, wx[b], wz[b], tNum);
    } else {
      const cx = triCentroidsXZ[ti];
      const cz = triCentroidsXZ[ti + 1];
      addEdge(a, b, cx, cz, tNum);
      addEdge(b, c, cx, cz, tNum);
      addEdge(c, a, cx, cz, tNum);
    }
  }

  let openCount = 0;
  let creaseCount = 0;
  for (const e of edgeMap.values()) {
    if (e.count === 1) {
      openCount++;
    } else if (e.count === 2 && e.t1 >= 0) {
      const o0 = e.t0 * 18 + 3;
      const o1 = e.t1 * 18 + 3;
      const dot =
        triVerts[o0] * triVerts[o1] +
        triVerts[o0 + 1] * triVerts[o1 + 1] +
        triVerts[o0 + 2] * triVerts[o1 + 2];
      if (dot < CREASE_DOT_THRESHOLD) {
        const dx = wx[e.v] - wx[e.u];
        const dy = wy[e.v] - wy[e.u];
        const dz = wz[e.v] - wz[e.u];
        if (dx * dx + dy * dy + dz * dz >= 0.0625) { // >= 0.25m edge length
          e.isCrease = true;
          creaseCount++;
        }
      }
    }
  }

  const slabOut = new Float32Array(openCount * 36);
  const rimOut = new Float32Array(openCount * 6);
  const topLineList = [];
  const creaseOut = new Float32Array(creaseCount * 6);
  const vertNormals = new Map(); // vertexIdx -> flat array [nx0, nz0, nx1, nz1, ...]

  let sPtr = 0;
  let rPtr = 0;
  let cPtr = 0;

  for (const e of edgeMap.values()) {
    if (e.count === 1) {
      const x0 = wx[e.u], y0 = wy[e.u], z0 = wz[e.u];
      const x1 = wx[e.v], y1 = wy[e.v], z1 = wz[e.v];
      const ex = x1 - x0;
      const ez = z1 - z0;
      const len = Math.hypot(ex, ez);
      if (len < 0.04) continue;

      let nx = ez / len;
      let nz = -ex / len;
      const ix = e.ox - (x0 + x1) * 0.5;
      const iz = e.oz - (z0 + z1) * 0.5;
      if (nx * ix + nz * iz > 0) {
        nx = -nx;
        nz = -nz;
      }

      const y0b = y0 - depth;
      const y1b = y1 - depth;

      // Tri 1 & 2: extruded vertical cutaway slab wall (normal.y encodes bottomFrac 0..1)
      slabOut[sPtr++] = x0; slabOut[sPtr++] = y0;  slabOut[sPtr++] = z0; slabOut[sPtr++] = nx; slabOut[sPtr++] = 0; slabOut[sPtr++] = nz;
      slabOut[sPtr++] = x1; slabOut[sPtr++] = y1;  slabOut[sPtr++] = z1; slabOut[sPtr++] = nx; slabOut[sPtr++] = 0; slabOut[sPtr++] = nz;
      slabOut[sPtr++] = x1; slabOut[sPtr++] = y1b; slabOut[sPtr++] = z1; slabOut[sPtr++] = nx; slabOut[sPtr++] = 1; slabOut[sPtr++] = nz;

      slabOut[sPtr++] = x0; slabOut[sPtr++] = y0;  slabOut[sPtr++] = z0; slabOut[sPtr++] = nx; slabOut[sPtr++] = 0; slabOut[sPtr++] = nz;
      slabOut[sPtr++] = x1; slabOut[sPtr++] = y1b; slabOut[sPtr++] = z1; slabOut[sPtr++] = nx; slabOut[sPtr++] = 1; slabOut[sPtr++] = nz;
      slabOut[sPtr++] = x0; slabOut[sPtr++] = y0b; slabOut[sPtr++] = z0; slabOut[sPtr++] = nx; slabOut[sPtr++] = 1; slabOut[sPtr++] = nz;

      // Exact top ink border locked 1:1 to slab top edge
      topLineList.push(x0, y0, z0, x1, y1, z1);

      // Exact underside rim locked 1:1 to slab bottom edge
      rimOut[rPtr++] = x0; rimOut[rPtr++] = y0b; rimOut[rPtr++] = z0;
      rimOut[rPtr++] = x1; rimOut[rPtr++] = y1b; rimOut[rPtr++] = z1;

      let nu = vertNormals.get(e.u);
      if (!nu) { nu = []; vertNormals.set(e.u, nu); }
      nu.push(nx, nz);

      let nvList = vertNormals.get(e.v);
      if (!nvList) { nvList = []; vertNormals.set(e.v, nvList); }
      nvList.push(nx, nz);
    } else if (e.isCrease) {
      creaseOut[cPtr++] = wx[e.u]; creaseOut[cPtr++] = wy[e.u]; creaseOut[cPtr++] = wz[e.u];
      creaseOut[cPtr++] = wx[e.v]; creaseOut[cPtr++] = wy[e.v]; creaseOut[cPtr++] = wz[e.v];
    }
  }

  // Emit crisp vertical architectural ink lines at sharp slab corners
  for (const [vIdx, nList] of vertNormals.entries()) {
    const count = nList.length >> 1;
    if (count < 2) continue;
    let isCorner = count > 2;
    if (!isCorner) {
      const dot = nList[0] * nList[2] + nList[1] * nList[3];
      isCorner = dot < CORNER_DOT_THRESHOLD;
    }
    if (isCorner) {
      const vx = wx[vIdx], vy = wy[vIdx], vz = wz[vIdx];
      topLineList.push(vx, vy, vz, vx, vy - depth, vz);
    }
  }

  // Exact per-triangle barycentric altitudes to open boundary edges (3 floats per triangle vertex)
  const triEdgeDist = new Float32Array(nIdx * 3);
  for (let i = 0, dp = 0; i + 2 < nIdx; i += 3, dp += 9) {
    const i0 = triIndices[i], i1 = triIndices[i + 1], i2 = triIndices[i + 2];
    const b01 = edgeMap.get(edgeKey(i0, i1))?.count === 1;
    const b12 = edgeMap.get(edgeKey(i1, i2))?.count === 1;
    const b20 = edgeMap.get(edgeKey(i2, i0))?.count === 1;

    if (!b01 && !b12 && !b20) {
      triEdgeDist[dp]     = NO_EDGE_DIST; triEdgeDist[dp + 1] = NO_EDGE_DIST; triEdgeDist[dp + 2] = NO_EDGE_DIST;
      triEdgeDist[dp + 3] = NO_EDGE_DIST; triEdgeDist[dp + 4] = NO_EDGE_DIST; triEdgeDist[dp + 5] = NO_EDGE_DIST;
      triEdgeDist[dp + 6] = NO_EDGE_DIST; triEdgeDist[dp + 7] = NO_EDGE_DIST; triEdgeDist[dp + 8] = NO_EDGE_DIST;
      continue;
    }

    const x0 = wx[i0], y0 = wy[i0], z0 = wz[i0];
    const x1 = wx[i1], y1 = wy[i1], z1 = wz[i1];
    const x2 = wx[i2], y2 = wy[i2], z2 = wz[i2];

    const e01x = x1 - x0, e01y = y1 - y0, e01z = z1 - z0;
    const e02x = x2 - x0, e02y = y2 - y0, e02z = z2 - z0;
    const cx = e01y * e02z - e01z * e02y;
    const cy = e01z * e02x - e01x * e02z;
    const cz = e01x * e02y - e01y * e02x;
    const area2 = Math.hypot(cx, cy, cz);

    const h2 = b01 ? area2 / Math.max(1e-4, Math.hypot(e01x, e01y, e01z)) : NO_EDGE_DIST;
    const h0 = b12 ? area2 / Math.max(1e-4, Math.hypot(x2 - x1, y2 - y1, z2 - z1)) : NO_EDGE_DIST;
    const h1 = b20 ? area2 / Math.max(1e-4, Math.hypot(e02x, e02y, e02z)) : NO_EDGE_DIST;

    // Vertex 0: on e01 and e20, distance h0 to opposite e12
    triEdgeDist[dp]     = b01 ? 0 : NO_EDGE_DIST;
    triEdgeDist[dp + 1] = b12 ? h0 : NO_EDGE_DIST;
    triEdgeDist[dp + 2] = b20 ? 0 : NO_EDGE_DIST;
    // Vertex 1: on e01 and e12, distance h1 to opposite e20
    triEdgeDist[dp + 3] = b01 ? 0 : NO_EDGE_DIST;
    triEdgeDist[dp + 4] = b12 ? 0 : NO_EDGE_DIST;
    triEdgeDist[dp + 5] = b20 ? h1 : NO_EDGE_DIST;
    // Vertex 2: on e12 and e20, distance h2 to opposite e01
    triEdgeDist[dp + 6] = b01 ? h2 : NO_EDGE_DIST;
    triEdgeDist[dp + 7] = b12 ? 0 : NO_EDGE_DIST;
    triEdgeDist[dp + 8] = b20 ? 0 : NO_EDGE_DIST;
  }

  return {
    slabVerts: sPtr === slabOut.length ? slabOut : slabOut.subarray(0, sPtr),
    lines: new Float32Array(topLineList),
    rimLines: rPtr === rimOut.length ? rimOut : rimOut.subarray(0, rPtr),
    creaseLines: cPtr === creaseOut.length ? creaseOut : creaseOut.subarray(0, cPtr),
    triEdgeDist,
  };
}

/**
 * Builds world-space 3D triangle meshes (clean vs raw), exact topological 3D border & corner lines,
 * interior dihedral ramp creases, floor slab skirts, 3D AABB, and compact picking arrays.
 *
 * "Clean" removes small disconnected prop/crate floor islands (< min(8 m², 25% of largest island))
 * while keeping outlines and slabs 100% geometrically synchronized.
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

  let cleanRes = null;
  let rawRes = null;
  let cleanPickTris = null;
  let cleanTriCount = 0;
  let cleanArch = null;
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

    // Extract topology & interior creases from raw face normals BEFORE slope normal smoothing
    cleanArch = buildTopologicalArchitecture(cleanTriVerts, cleanTriIdx, wx, wy, wz, SLAB_DEPTH, cleanTriCentroidsXZ);
    smoothMeshNormals(cleanTriVerts, cleanTriIdx, nv);

    cleanRes = {
      triVerts: cleanTriVerts,
      triEdgeDist: cleanArch.triEdgeDist,
      triVertCount: cleanTriVerts.length / 6,
      slabVerts: cleanArch.slabVerts,
      slabVertCount: cleanArch.slabVerts.length / 6,
      rimLines: cleanArch.rimLines,
      lines: cleanArch.lines,
      creaseLines: cleanArch.creaseLines,
    };
  }

  if (wantRaw) {
    let rawArch;
    if (wantClean && !hasCleanDiff && cleanArch) {
      rawArch = cleanArch;
    } else {
      rawArch = buildTopologicalArchitecture(rawTriVerts, rawTriIdx, wx, wy, wz, SLAB_DEPTH, rawTriCentroidsXZ);
      smoothMeshNormals(rawTriVerts, rawTriIdx, nv);
    }
    rawRes = {
      triVerts: rawTriVerts,
      triEdgeDist: rawArch.triEdgeDist,
      triVertCount: triCount * 3,
      slabVerts: rawArch.slabVerts,
      slabVertCount: rawArch.slabVerts.length / 6,
      rimLines: rawArch.rimLines,
      lines: rawArch.lines,
      creaseLines: rawArch.creaseLines,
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

export function buildFallbackQuadMesh(rectXZ, y) {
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
  const triEdgeDist = new Float32Array(triCount * 9);
  triEdgeDist.fill(NO_EDGE_DIST);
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
    triEdgeDist,
    triVertCount: triCount * 3,
    slabVerts: new Float32Array(0),
    slabVertCount: 0,
    rimLines: new Float32Array(0),
    lines,
    creaseLines: new Float32Array(0),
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
export function rayIntersectsAABB(ox, oy, oz, dx, dy, dz, b) {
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
export function rayIntersectsMesh(ox, oy, oz, dx, dy, dz, pickTris, triCount, maxT) {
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
