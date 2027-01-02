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
const CORNER_DOT_THRESHOLD = 0.57;       // ~55 deg turn between adjacent boundary walls -> vertical corner ink
const CORNER_MIN_EDGE_LEN = 0.35;        // Ignore tiny navmesh teeth (<0.35m) when placing vertical corner ink
const DETAIL_HOLE_AREA_M2 = 14.0;        // Small interior pillar/prop cutouts fade out at far overview zoom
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
 * Projects a 3D world point through a column-major WebGL MVP matrix into CSS screen pixels,
 * writing [sx, sy, clipW, ndcZ] into caller-supplied `out` with zero heap allocations.
 */
export function projectPoint3DInto(x, y, z, mvp, width, height, out) {
  const cx = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
  const cy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
  const cz = mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14];
  const cw = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
  if (cw <= 1e-4) {
    out[0] = NaN;
    out[1] = NaN;
    out[2] = cw;
    out[3] = 2;
    return out;
  }
  const invW = 1 / cw;
  out[0] = (cx * invW * 0.5 + 0.5) * width;
  out[1] = (0.5 - cy * invW * 0.5) * height;
  out[2] = cw;
  out[3] = cz * invW;
  return out;
}

/**
 * Projects a 3D world point through a column-major WebGL MVP matrix into CSS screen pixels.
 * Returns [sx, sy, clipW, ndcZ]. `clipW <= 0` means behind camera.
 */
export function projectPoint3D(x, y, z, mvp, width, height) {
  const out = [0, 0, 0, 0];
  return projectPoint3DInto(x, y, z, mvp, width, height, out);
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
    const ax = accX[v], ay = accY[v], az = accZ[v];
    const len = Math.sqrt(ax * ax + ay * ay + az * az);
    if (len > 1e-6) {
      const inv = 1 / len;
      accX[v] = ax * inv; accY[v] = ay * inv; accZ[v] = az * inv;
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
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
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
 * 2. `lines`: major architectural top contours (main room perimeter & large openings — crisp at all zooms)
 * 3. `detailLines`: small interior prop/pillar cutout outlines & rims (< 14 m², fade in smoothly on zoom-in)
 * 4. `cornerLines`: real >= 55 deg vertical slab corners (fade in smoothly on zoom-in, zero far-view collisions)
 * 5. `rimLines`: major slab underside rims
 * 6. `triEdgeDist`: exact perpendicular world-meter distance to open boundary edges per triangle vertex
 */
function buildTopologicalArchitecture(triIndices, wx, wy, wz, nv, depth = SLAB_DEPTH, triCentroidsXZ = null) {
  const nIdx = triIndices.length;
  if (nIdx < 3) {
    return {
      slabVerts: new Float32Array(0),
      lines: new Float32Array(0),
      detailLines: new Float32Array(0),
      cornerLines: new Float32Array(0),
      rimLines: new Float32Array(0),
      triEdgeDist: new Float32Array(0),
    };
  }

  // Flat open-addressed power-of-2 edge hash table (load <= 0.5, zero JS objects, zero GC)
  let cap = 16;
  const minCap = nIdx * 2;
  while (cap < minCap) cap <<= 1;
  const mask = cap - 1;

  const htU = new Int32Array(cap);
  htU.fill(-1);
  const htV = new Int32Array(cap);
  const htOx = new Float32Array(cap);
  const htOz = new Float32Array(cap);
  const htCount = new Uint16Array(cap);
  const triEdgeSlots = new Int32Array(nIdx);

  const insertEdge = (a, b, ox, oz) => {
    const u = a < b ? a : b;
    const v = a < b ? b : a;
    let slot = (Math.imul(u, 73856093) ^ Math.imul(v, 19349663)) & mask;
    while (true) {
      const eu = htU[slot];
      if (eu === -1) {
        htU[slot] = u;
        htV[slot] = v;
        htOx[slot] = ox;
        htOz[slot] = oz;
        htCount[slot] = 1;
        return slot;
      }
      if (eu === u && htV[slot] === v) {
        htCount[slot]++;
        return slot;
      }
      slot = (slot + 1) & mask;
    }
  };

  for (let i = 0, ti = 0; i + 2 < nIdx; i += 3, ti += 2) {
    const a = triIndices[i], b = triIndices[i + 1], c = triIndices[i + 2];
    const wxa = wx[a], wza = wz[a];
    const wxb = wx[b], wzb = wz[b];
    const wxc = wx[c], wzc = wz[c];
    const area2 = Math.abs((wxb - wxa) * (wzc - wza) - (wzb - wza) * (wxc - wxa));
    if (area2 > 1e-4 || !triCentroidsXZ) {
      triEdgeSlots[i]     = insertEdge(a, b, wxc, wzc);
      triEdgeSlots[i + 1] = insertEdge(b, c, wxa, wza);
      triEdgeSlots[i + 2] = insertEdge(c, a, wxb, wzb);
    } else {
      const cx = triCentroidsXZ[ti];
      const cz = triCentroidsXZ[ti + 1];
      triEdgeSlots[i]     = insertEdge(a, b, cx, cz);
      triEdgeSlots[i + 1] = insertEdge(b, c, cx, cz);
      triEdgeSlots[i + 2] = insertEdge(c, a, cx, cz);
    }
  }

  // Count valid open boundary edges in one flat scan
  let numOpen = 0;
  for (let s = 0; s < cap; s++) {
    if (htCount[s] !== 1) continue;
    const u = htU[s], v = htV[s];
    const dx = wx[v] - wx[u];
    const dz = wz[v] - wz[u];
    if (dx * dx + dz * dz >= 0.0016) numOpen++;
  }

  // Pack open edges & build flat linked-list vertex adjacency (zero Maps/Arrays)
  const openU = new Int32Array(numOpen);
  const openV = new Int32Array(numOpen);
  const openOx = new Float32Array(numOpen);
  const openOz = new Float32Array(numOpen);
  const openLen = new Float32Array(numOpen);
  const openDetail = new Uint8Array(numOpen);

  const vertHead = new Int32Array(nv);
  vertHead.fill(-1);
  const adjEdge = new Int32Array(numOpen * 2);
  const adjNext = new Int32Array(numOpen * 2);

  let oe = 0;
  let adjPtr = 0;
  for (let s = 0; s < cap; s++) {
    if (htCount[s] !== 1) continue;
    const u = htU[s], v = htV[s];
    const dx = wx[v] - wx[u];
    const dz = wz[v] - wz[u];
    const lenSq = dx * dx + dz * dz;
    if (lenSq < 0.0016) continue;
    openU[oe] = u;
    openV[oe] = v;
    openOx[oe] = htOx[s];
    openOz[oe] = htOz[s];
    openLen[oe] = Math.sqrt(lenSq);

    adjEdge[adjPtr] = oe;
    adjNext[adjPtr] = vertHead[u];
    vertHead[u] = adjPtr++;

    adjEdge[adjPtr] = oe;
    adjNext[adjPtr] = vertHead[v];
    vertHead[v] = adjPtr++;
    oe++;
  }

  // Trace closed boundary loops using flat scratch buffers (zero heap objects)
  const visited = new Uint8Array(numOpen);
  const loopEdgePool = new Int32Array(numOpen);
  const loopStarts = new Int32Array(numOpen);
  const loopLens = new Int32Array(numOpen);
  const loopAreas = new Float32Array(numOpen);
  let poolPtr = 0;
  let loopCount = 0;
  let maxLoopArea = 0;

  for (let startIdx = 0; startIdx < numOpen; startIdx++) {
    if (visited[startIdx]) continue;
    visited[startIdx] = 1;
    const startPool = poolPtr;
    loopEdgePool[poolPtr++] = startIdx;

    const startV = openU[startIdx];
    let prevV = startV;
    let curV = openV[startIdx];
    let a2 = wx[prevV] * wz[curV] - wx[curV] * wz[prevV];
    let segCount = 1;
    let closed = false;

    while (true) {
      if (curV === startV) {
        closed = true;
        break;
      }
      let nextIdx = -1;
      for (let p = vertHead[curV]; p !== -1; p = adjNext[p]) {
        const cand = adjEdge[p];
        if (!visited[cand]) {
          nextIdx = cand;
          break;
        }
      }
      if (nextIdx === -1) break;
      visited[nextIdx] = 1;
      loopEdgePool[poolPtr++] = nextIdx;
      prevV = curV;
      curV = openU[nextIdx] === curV ? openV[nextIdx] : openU[nextIdx];
      a2 += wx[prevV] * wz[curV] - wx[curV] * wz[prevV];
      segCount++;
    }

    let areaXZ = Infinity;
    if (closed && segCount >= 3) {
      areaXZ = Math.abs(a2) * 0.5;
      if (areaXZ > maxLoopArea) maxLoopArea = areaXZ;
    }
    loopStarts[loopCount] = startPool;
    loopLens[loopCount] = poolPtr - startPool;
    loopAreas[loopCount] = areaXZ;
    loopCount++;
  }

  const detailThresh = Math.min(DETAIL_HOLE_AREA_M2, maxLoopArea * 0.45);
  let detailEdgeCount = 0;
  for (let i = 0; i < loopCount; i++) {
    const area = loopAreas[i];
    if (area < detailThresh) {
      const start = loopStarts[i];
      const end = start + loopLens[i];
      for (let k = start; k < end; k++) {
        openDetail[loopEdgePool[k]] = 1;
      }
      detailEdgeCount += end - start;
    }
  }
  const majorEdgeCount = numOpen - detailEdgeCount;

  // Exact-sized output buffers (zero dynamic JS Array resizing/copying)
  const slabOut = new Float32Array(numOpen * 36);
  const majorLines = new Float32Array(majorEdgeCount * 6);
  const rimLines = new Float32Array(majorEdgeCount * 6);
  const detailLines = new Float32Array(detailEdgeCount * 12);

  // Flat corner detection arrays (zero Maps/Arrays)
  const vNormCount = new Uint8Array(nv);
  const vNorm0x = new Float32Array(nv);
  const vNorm0z = new Float32Array(nv);
  const vIsCorner = new Uint8Array(nv);
  let cornerCount = 0;

  let sPtr = 0, mPtr = 0, rPtr = 0, dPtr = 0;
  for (let i = 0; i < numOpen; i++) {
    const u = openU[i], v = openV[i];
    const len = openLen[i];
    const x0 = wx[u], y0 = wy[u], z0 = wz[u];
    const x1 = wx[v], y1 = wy[v], z1 = wz[v];
    const ex = x1 - x0;
    const ez = z1 - z0;

    let nx = ez / len;
    let nz = -ex / len;
    const ix = openOx[i] - (x0 + x1) * 0.5;
    const iz = openOz[i] - (z0 + z1) * 0.5;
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

    if (openDetail[i]) {
      detailLines[dPtr++] = x0; detailLines[dPtr++] = y0;  detailLines[dPtr++] = z0;
      detailLines[dPtr++] = x1; detailLines[dPtr++] = y1;  detailLines[dPtr++] = z1;
      detailLines[dPtr++] = x0; detailLines[dPtr++] = y0b; detailLines[dPtr++] = z0;
      detailLines[dPtr++] = x1; detailLines[dPtr++] = y1b; detailLines[dPtr++] = z1;
    } else {
      majorLines[mPtr++] = x0; majorLines[mPtr++] = y0;  majorLines[mPtr++] = z0;
      majorLines[mPtr++] = x1; majorLines[mPtr++] = y1;  majorLines[mPtr++] = z1;
      rimLines[rPtr++] = x0;   rimLines[rPtr++] = y0b;   rimLines[rPtr++] = z0;
      rimLines[rPtr++] = x1;   rimLines[rPtr++] = y1b;   rimLines[rPtr++] = z1;
    }

    if (len >= CORNER_MIN_EDGE_LEN) {
      const cu = vNormCount[u];
      if (cu === 0) {
        vNorm0x[u] = nx;
        vNorm0z[u] = nz;
        vNormCount[u] = 1;
      } else {
        if (!vIsCorner[u] && (cu >= 2 || (vNorm0x[u] * nx + vNorm0z[u] * nz) < CORNER_DOT_THRESHOLD)) {
          vIsCorner[u] = 1;
          cornerCount++;
        }
        if (cu < 255) vNormCount[u] = cu + 1;
      }

      const cv = vNormCount[v];
      if (cv === 0) {
        vNorm0x[v] = nx;
        vNorm0z[v] = nz;
        vNormCount[v] = 1;
      } else {
        if (!vIsCorner[v] && (cv >= 2 || (vNorm0x[v] * nx + vNorm0z[v] * nz) < CORNER_DOT_THRESHOLD)) {
          vIsCorner[v] = 1;
          cornerCount++;
        }
        if (cv < 255) vNormCount[v] = cv + 1;
      }
    }
  }

  const cornerLines = new Float32Array(cornerCount * 6);
  let cPtr = 0;
  if (cornerCount > 0) {
    for (let vIdx = 0; vIdx < nv; vIdx++) {
      if (!vIsCorner[vIdx]) continue;
      const vx = wx[vIdx], vy = wy[vIdx], vz = wz[vIdx];
      cornerLines[cPtr++] = vx; cornerLines[cPtr++] = vy;         cornerLines[cPtr++] = vz;
      cornerLines[cPtr++] = vx; cornerLines[cPtr++] = vy - depth; cornerLines[cPtr++] = vz;
    }
  }

  // Exact per-triangle barycentric altitudes using cached edge slots (ZERO hash lookups!)
  const triEdgeDist = new Float32Array(nIdx * 3);
  for (let i = 0, dp = 0; i + 2 < nIdx; i += 3, dp += 9) {
    const b01 = htCount[triEdgeSlots[i]] === 1;
    const b12 = htCount[triEdgeSlots[i + 1]] === 1;
    const b20 = htCount[triEdgeSlots[i + 2]] === 1;

    if (!b01 && !b12 && !b20) {
      triEdgeDist[dp]     = NO_EDGE_DIST; triEdgeDist[dp + 1] = NO_EDGE_DIST; triEdgeDist[dp + 2] = NO_EDGE_DIST;
      triEdgeDist[dp + 3] = NO_EDGE_DIST; triEdgeDist[dp + 4] = NO_EDGE_DIST; triEdgeDist[dp + 5] = NO_EDGE_DIST;
      triEdgeDist[dp + 6] = NO_EDGE_DIST; triEdgeDist[dp + 7] = NO_EDGE_DIST; triEdgeDist[dp + 8] = NO_EDGE_DIST;
      continue;
    }

    const i0 = triIndices[i], i1 = triIndices[i + 1], i2 = triIndices[i + 2];
    const x0 = wx[i0], y0 = wy[i0], z0 = wz[i0];
    const x1 = wx[i1], y1 = wy[i1], z1 = wz[i1];
    const x2 = wx[i2], y2 = wy[i2], z2 = wz[i2];

    const e01x = x1 - x0, e01y = y1 - y0, e01z = z1 - z0;
    const e02x = x2 - x0, e02y = y2 - y0, e02z = z2 - z0;
    const cx = e01y * e02z - e01z * e02y;
    const cy = e01z * e02x - e01x * e02z;
    const cz = e01x * e02y - e01y * e02x;
    const area2 = Math.sqrt(cx * cx + cy * cy + cz * cz);

    let h2 = NO_EDGE_DIST;
    if (b01) {
      const l = Math.sqrt(e01x * e01x + e01y * e01y + e01z * e01z);
      h2 = area2 / (l > 1e-4 ? l : 1e-4);
    }
    let h0 = NO_EDGE_DIST;
    if (b12) {
      const dx12 = x2 - x1, dy12 = y2 - y1, dz12 = z2 - z1;
      const l = Math.sqrt(dx12 * dx12 + dy12 * dy12 + dz12 * dz12);
      h0 = area2 / (l > 1e-4 ? l : 1e-4);
    }
    let h1 = NO_EDGE_DIST;
    if (b20) {
      const l = Math.sqrt(e02x * e02x + e02y * e02y + e02z * e02z);
      h1 = area2 / (l > 1e-4 ? l : 1e-4);
    }

    triEdgeDist[dp]     = b01 ? 0 : NO_EDGE_DIST;
    triEdgeDist[dp + 1] = b12 ? h0 : NO_EDGE_DIST;
    triEdgeDist[dp + 2] = b20 ? 0 : NO_EDGE_DIST;
    triEdgeDist[dp + 3] = b01 ? 0 : NO_EDGE_DIST;
    triEdgeDist[dp + 4] = b12 ? 0 : NO_EDGE_DIST;
    triEdgeDist[dp + 5] = b20 ? h1 : NO_EDGE_DIST;
    triEdgeDist[dp + 6] = b01 ? h2 : NO_EDGE_DIST;
    triEdgeDist[dp + 7] = b12 ? 0 : NO_EDGE_DIST;
    triEdgeDist[dp + 8] = b20 ? 0 : NO_EDGE_DIST;
  }

  return {
    slabVerts: slabOut,
    lines: majorLines,
    detailLines,
    cornerLines,
    rimLines,
    triEdgeDist,
  };
}

function computeUsedVertexMetrics(triIdx, wx, wy, wz, nv) {
  if (!triIdx || triIdx.length === 0 || nv <= 0) return null;
  const seen = new Uint8Array(nv);
  let count = 0;
  let sumX = 0, sumY = 0, sumZ = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < triIdx.length; i++) {
    const idx = triIdx[i];
    if (idx >= nv || seen[idx]) continue;
    seen[idx] = 1;
    count++;
    const x = wx[idx], y = wy[idx], z = wz[idx];
    sumX += x; sumY += y; sumZ += z;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (count === 0) return null;
  return {
    bounds3d: [minX, minY, minZ, maxX, maxY, maxZ],
    meanCenter: [sumX / count, sumY / count, sumZ / count],
    meanY: sumY / count,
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

  const m0 = xform3d[0], m1 = xform3d[1], m2 = xform3d[2];
  const m4 = xform3d[4], m5 = xform3d[5], m6 = xform3d[6];
  const m8 = xform3d[8], m9 = xform3d[9], m10 = xform3d[10];
  const m12 = xform3d[12], m13 = xform3d[13], m14 = xform3d[14];

  for (let i = 0; i < nv; i++) {
    const lx = v[i * 2];
    const lz = v[i * 2 + 1];
    const ly = hasVy ? vy[i] : 0;
    const x = lx * m0 + ly * m4 + lz * m8 + m12;
    const y = lx * m1 + ly * m5 + lz * m9 + m13;
    const z = lx * m2 + ly * m6 + lz * m10 + m14;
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

    compArea = new Float32Array(nv);
    if (flatTris) {
      for (let i = 0; i < flatTriEnd; i += 3) {
        const i0 = flatTris[i], i1 = flatTris[i + 1], i2 = flatTris[i + 2];
        const root = ufFind(i0);
        const x0 = wx[i0], z0 = wz[i0];
        compArea[root] += Math.abs((wx[i1] - x0) * (wz[i2] - z0) - (wx[i2] - x0) * (wz[i1] - z0)) * 0.5;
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
      compArea[root] += polyArea;
    }

    let maxCompArea = 0;
    for (let i = 0; i < nv; i++) {
      if (compArea[i] > maxCompArea) maxCompArea = compArea[i];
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
        if (compArea[ufFind(flatTris[i])] >= cleanIslandThresh) cleanKeptCount++;
      }
    }
    for (let i = 0; i < polys.length; i++) {
      const poly = polys[i];
      if (poly.length >= 3 && compArea[ufFind(poly[0])] >= cleanIslandThresh) {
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
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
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
      const keepInClean = wantClean && (cleanKeepAll || compArea[ufFind(i0)] >= cleanIslandThresh);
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
    const keepInClean = wantClean && (cleanKeepAll || compArea[ufFind(i0)] >= cleanIslandThresh);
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
  let cleanMetrics = null;
  let rawMetrics = null;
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

    // Extract topology from kept triangles before slope normal smoothing
    cleanArch = buildTopologicalArchitecture(cleanTriIdx, wx, wy, wz, nv, SLAB_DEPTH, cleanTriCentroidsXZ);
    smoothMeshNormals(cleanTriVerts, cleanTriIdx, nv);
    cleanMetrics = computeUsedVertexMetrics(cleanTriIdx, wx, wy, wz, nv);

    cleanRes = {
      triVerts: cleanTriVerts,
      triEdgeDist: cleanArch.triEdgeDist,
      triVertCount: cleanTriVerts.length / 6,
      slabVerts: cleanArch.slabVerts,
      slabVertCount: cleanArch.slabVerts.length / 6,
      rimLines: cleanArch.rimLines,
      lines: cleanArch.lines,
      detailLines: cleanArch.detailLines,
      cornerLines: cleanArch.cornerLines,
      bounds3d: cleanMetrics?.bounds3d || null,
      meanCenter: cleanMetrics?.meanCenter || null,
      meanY: cleanMetrics?.meanY ?? null,
    };
  }

  if (wantRaw) {
    let rawArch;
    if (wantClean && !hasCleanDiff && cleanArch) {
      rawArch = cleanArch;
      rawMetrics = cleanMetrics;
    } else {
      rawArch = buildTopologicalArchitecture(rawTriIdx, wx, wy, wz, nv, SLAB_DEPTH, rawTriCentroidsXZ);
      smoothMeshNormals(rawTriVerts, rawTriIdx, nv);
      rawMetrics = computeUsedVertexMetrics(rawTriIdx, wx, wy, wz, nv);
    }
    rawRes = {
      triVerts: rawTriVerts,
      triEdgeDist: rawArch.triEdgeDist,
      triVertCount: triCount * 3,
      slabVerts: rawArch.slabVerts,
      slabVertCount: rawArch.slabVerts.length / 6,
      rimLines: rawArch.rimLines,
      lines: rawArch.lines,
      detailLines: rawArch.detailLines,
      cornerLines: rawArch.cornerLines,
      bounds3d: rawMetrics?.bounds3d || null,
      meanCenter: rawMetrics?.meanCenter || null,
      meanY: rawMetrics?.meanY ?? null,
    };
  }

  const activeMetrics = (wantClean ? cleanMetrics : rawMetrics) || cleanMetrics || rawMetrics;

  return {
    clean: cleanRes,
    raw: rawRes,
    pickTris,
    triCount: wantRaw ? triCount : 0,
    cleanPickTris,
    cleanTriCount,
    meanCenter: activeMetrics ? activeMetrics.meanCenter : (nv > 0 ? [sumX / nv, sumY / nv, sumZ / nv] : [0, 0, 0]),
    meanY: activeMetrics ? activeMetrics.meanY : (nv > 0 ? sumY / nv : 0),
    bounds3d: activeMetrics ? activeMetrics.bounds3d : (nv > 0 ? [minX, minY, minZ, maxX, maxY, maxZ] : null),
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
    detailLines: new Float32Array(0),
    cornerLines: new Float32Array(0),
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

const BVH_LEAF_MAX = 8;
const _bvhStack = new Int32Array(128);

/**
 * Builds a compact flat-array binary BVH for O(log N) 3D ray picking.
 * Reorders `pickTris` in-place so every leaf's triangles occupy a contiguous cache-friendly slice.
 */
export function buildMeshBVH(pickTris, triCount) {
  if (!pickTris || triCount <= 32) return null;

  const centroids = new Float32Array(triCount * 3);
  const triBounds = new Float32Array(triCount * 6);
  const order = new Int32Array(triCount);
  for (let i = 0; i < triCount; i++) {
    order[i] = i;
    const b = i * 9;
    const x0 = pickTris[b], y0 = pickTris[b + 1], z0 = pickTris[b + 2];
    const x1 = pickTris[b + 3], y1 = pickTris[b + 4], z1 = pickTris[b + 5];
    const x2 = pickTris[b + 6], y2 = pickTris[b + 7], z2 = pickTris[b + 8];
    const c = i * 3;
    centroids[c]     = (x0 + x1 + x2) * (1 / 3);
    centroids[c + 1] = (y0 + y1 + y2) * (1 / 3);
    centroids[c + 2] = (z0 + z1 + z2) * (1 / 3);
    const tb = i * 6;
    triBounds[tb]     = x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2);
    triBounds[tb + 1] = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
    triBounds[tb + 2] = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
    triBounds[tb + 3] = x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2);
    triBounds[tb + 4] = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
    triBounds[tb + 5] = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);
  }

  const maxNodes = Math.max(4, triCount * 2);
  const bounds = new Float32Array(maxNodes * 6);
  const meta = new Int32Array(maxNodes * 2); // internal: [left, right]; leaf: [-(start+1), count]
  let nodeCount = 0;

  const buildNode = (start, end) => {
    const idx = nodeCount++;
    const count = end - start;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

    for (let i = start; i < end; i++) {
      const ti = order[i];
      const tb = ti * 6;
      if (triBounds[tb] < minX) minX = triBounds[tb];
      if (triBounds[tb + 1] < minY) minY = triBounds[tb + 1];
      if (triBounds[tb + 2] < minZ) minZ = triBounds[tb + 2];
      if (triBounds[tb + 3] > maxX) maxX = triBounds[tb + 3];
      if (triBounds[tb + 4] > maxY) maxY = triBounds[tb + 4];
      if (triBounds[tb + 5] > maxZ) maxZ = triBounds[tb + 5];
      const c = ti * 3;
      const cx = centroids[c], cy = centroids[c + 1], cz = centroids[c + 2];
      if (cx < cMinX) cMinX = cx; if (cx > cMaxX) cMaxX = cx;
      if (cy < cMinY) cMinY = cy; if (cy > cMaxY) cMaxY = cy;
      if (cz < cMinZ) cMinZ = cz; if (cz > cMaxZ) cMaxZ = cz;
    }

    const nb = idx * 6;
    bounds[nb] = minX; bounds[nb + 1] = minY; bounds[nb + 2] = minZ;
    bounds[nb + 3] = maxX; bounds[nb + 4] = maxY; bounds[nb + 5] = maxZ;

    if (count <= BVH_LEAF_MAX) {
      meta[idx * 2] = -(start + 1);
      meta[idx * 2 + 1] = count;
      return idx;
    }

    const ex = cMaxX - cMinX;
    const ey = cMaxY - cMinY;
    const ez = cMaxZ - cMinZ;
    let axis = 0;
    let split = (cMinX + cMaxX) * 0.5;
    if (ey > ex && ey >= ez) {
      axis = 1;
      split = (cMinY + cMaxY) * 0.5;
    } else if (ez > ex && ez > ey) {
      axis = 2;
      split = (cMinZ + cMaxZ) * 0.5;
    }

    let lo = start;
    let hi = end - 1;
    while (lo <= hi) {
      if (centroids[order[lo] * 3 + axis] < split) {
        lo++;
      } else {
        const tmp = order[lo];
        order[lo] = order[hi];
        order[hi] = tmp;
        hi--;
      }
    }

    let mid = lo;
    if (mid <= start || mid >= end) {
      mid = (start + end) >> 1;
    }

    const left = buildNode(start, mid);
    const right = buildNode(mid, end);
    meta[idx * 2] = left;
    meta[idx * 2 + 1] = right;
    return idx;
  };

  buildNode(0, triCount);

  // Reorder pickTris in-place into BVH leaf order so every leaf is a linear L1-cache sweep
  const reordered = new Float32Array(triCount * 9);
  for (let i = 0; i < triCount; i++) {
    const src = order[i] * 9;
    const dst = i * 9;
    reordered[dst]     = pickTris[src];
    reordered[dst + 1] = pickTris[src + 1];
    reordered[dst + 2] = pickTris[src + 2];
    reordered[dst + 3] = pickTris[src + 3];
    reordered[dst + 4] = pickTris[src + 4];
    reordered[dst + 5] = pickTris[src + 5];
    reordered[dst + 6] = pickTris[src + 6];
    reordered[dst + 7] = pickTris[src + 7];
    reordered[dst + 8] = pickTris[src + 8];
  }
  pickTris.set(reordered);

  return {
    bounds: bounds.subarray(0, nodeCount * 6),
    meta: meta.subarray(0, nodeCount * 2),
  };
}

function slabHitDist(ox, oy, oz, invDx, invDy, invDz, dxZero, dyZero, dzZero, bounds, nb, maxT) {
  let tmin = -Infinity;
  let tmax = maxT;

  if (!dxZero) {
    let t1 = (bounds[nb] - ox) * invDx;
    let t2 = (bounds[nb + 3] - ox) * invDx;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
  } else if (ox < bounds[nb] || ox > bounds[nb + 3]) {
    return Infinity;
  }

  if (!dyZero) {
    let t1 = (bounds[nb + 1] - oy) * invDy;
    let t2 = (bounds[nb + 4] - oy) * invDy;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
  } else if (oy < bounds[nb + 1] || oy > bounds[nb + 4]) {
    return Infinity;
  }

  if (!dzZero) {
    let t1 = (bounds[nb + 2] - oz) * invDz;
    let t2 = (bounds[nb + 5] - oz) * invDz;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
  } else if (oz < bounds[nb + 2] || oz > bounds[nb + 5]) {
    return Infinity;
  }

  if (tmax < 0 || tmin > tmax) return Infinity;
  return tmin >= 0 ? tmin : 0;
}

/**
 * Iterative front-to-back BVH ray-mesh intersection (zero allocations per ray).
 */
export function rayIntersectsBVH(ox, oy, oz, dx, dy, dz, pickTris, bvh, maxT) {
  const { bounds, meta } = bvh;
  const dxZero = Math.abs(dx) <= 1e-8;
  const dyZero = Math.abs(dy) <= 1e-8;
  const dzZero = Math.abs(dz) <= 1e-8;
  const invDx = dxZero ? 0 : 1 / dx;
  const invDy = dyZero ? 0 : 1 / dy;
  const invDz = dzZero ? 0 : 1 / dz;

  let bestT = maxT;
  const rootT = slabHitDist(ox, oy, oz, invDx, invDy, invDz, dxZero, dyZero, dzZero, bounds, 0, bestT);
  if (rootT >= bestT) return bestT;

  const EPS = 1e-6;
  let sp = 0;
  _bvhStack[sp++] = 0;

  while (sp > 0) {
    const nodeIdx = _bvhStack[--sp];
    const m0 = meta[nodeIdx * 2];
    const m1 = meta[nodeIdx * 2 + 1];

    if (m0 < 0) {
      const start = -m0 - 1;
      const end = start + m1;
      for (let i = start; i < end; i++) {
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
      continue;
    }

    const tL = slabHitDist(ox, oy, oz, invDx, invDy, invDz, dxZero, dyZero, dzZero, bounds, m0 * 6, bestT);
    const tR = slabHitDist(ox, oy, oz, invDx, invDy, invDz, dxZero, dyZero, dzZero, bounds, m1 * 6, bestT);
    if (tL < bestT) {
      if (tR < bestT) {
        if (tL < tR) {
          _bvhStack[sp++] = m1;
          _bvhStack[sp++] = m0;
        } else {
          _bvhStack[sp++] = m0;
          _bvhStack[sp++] = m1;
        }
      } else {
        _bvhStack[sp++] = m0;
      }
    } else if (tR < bestT) {
      _bvhStack[sp++] = m1;
    }
  }
  return bestT;
}
