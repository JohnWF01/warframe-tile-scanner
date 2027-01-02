/**
 * Pure JavaScript procedural layout (.lp) bitstream decoder and 3D spatial transform solver.
 * Handles custom unpadded base64, portal-matched rigid-body placement, root centering,
 * walkable footprints, doors, caps, and Spawn -> Extraction shortest path calculation.
 */

export const CATEGORY_CODES = [
  "S", "O", "B", "I", "E", "C", "D", "L",
  "F", "Eg", "Bg", "Og", "Lg", "P", "Sb", "Cm",
];

const IDENTITY_4X4 = [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
];

const ROT_Y_180 = [
  -1, 0, 0, 0,
   0, 1, 0, 0,
   0, 0, -1, 0,
   0, 0, 0, 1,
];

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

function bitsRequired(count) {
  if (count <= 1) return 0;
  let v = (count - 1) >>> 0;
  let bits = 0;
  while (v > 0) {
    bits++;
    v >>>= 1;
  }
  return bits;
}

function roundScaled(val, scale) {
  return Math.round(val * scale) / scale;
}

/**
 * Banker's rounding (round half to even).
 */
function roundHalfEven(val) {
  const f = Math.floor(val);
  const frac = val - f;
  if (frac > 0.5) return f + 1;
  if (frac < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function matMul4(a, b) {
  const out = new Array(16);
  for (let r = 0; r < 4; r++) {
    const r4 = r * 4;
    for (let c = 0; c < 4; c++) {
      out[r4 + c] =
        a[r4] * b[c] +
        a[r4 + 1] * b[4 + c] +
        a[r4 + 2] * b[8 + c] +
        a[r4 + 3] * b[12 + c];
    }
  }
  return out;
}

function matInvertRigid(m) {
  const r00 = m[0], r01 = m[4], r02 = m[8];
  const r10 = m[1], r11 = m[5], r12 = m[9];
  const r20 = m[2], r21 = m[6], r22 = m[10];
  const tx = m[12], ty = m[13], tz = m[14];
  return [
    r00, r01, r02, 0,
    r10, r11, r12, 0,
    r20, r21, r22, 0,
    -(tx * r00 + ty * r10 + tz * r20),
    -(tx * r01 + ty * r11 + tz * r21),
    -(tx * r02 + ty * r12 + tz * r22),
    1,
  ];
}

function buildInitialRotationMatrix(deg) {
  if (!deg || deg.length < 3) return IDENTITY_4X4.slice();
  if (Math.abs(deg[0]) < 1e-6 && Math.abs(deg[1]) < 1e-6 && Math.abs(deg[2]) < 1e-6) {
    return IDENTITY_4X4.slice();
  }
  const rx = deg[0] * DEG_TO_RAD;
  const ry = deg[1] * DEG_TO_RAD;
  const rz = deg[2] * DEG_TO_RAD;
  const sx = Math.sin(rx), cx = Math.cos(rx);
  const sy = Math.sin(ry), cy = Math.cos(ry);
  const sz = Math.sin(rz), cz = Math.cos(rz);
  return [
    cz * cx + sz * sy * sx, cy * sz, sz * sy * cx - cz * sx, 0,
    cz * sy * sx - cx * sz, cz * cy, cz * sy * cx + sz * sx, 0,
    cy * sx, -sy, cy * cx, 0,
    0, 0, 0, 1,
  ];
}

function transformPoint3(x, y, z, m) {
  return [
    roundScaled(x * m[0] + y * m[4] + z * m[8] + m[12], 1000),
    roundScaled(x * m[1] + y * m[5] + z * m[9] + m[13], 1000),
    roundScaled(x * m[2] + y * m[6] + z * m[10] + m[14], 1000),
  ];
}

function extractXformXZ(m) {
  return [
    roundScaled(m[0], 100000), roundScaled(m[2], 100000),
    roundScaled(m[8], 100000), roundScaled(m[10], 100000),
    roundScaled(m[12], 1000), roundScaled(m[14], 1000),
  ];
}

function parsePortalWidth(kind) {
  if (!kind) return 5;
  const slash = kind.lastIndexOf("/");
  const leaf = slash >= 0 ? kind.slice(slash + 1) : kind;
  const m = /Portal(\d+)x/.exec(leaf) || /(\d+)x\d+m\b/i.exec(leaf);
  if (m) {
    const width = Number(m[1]);
    if (width > 0) return width;
  }
  return 5;
}

/**
 * Decodes custom unpadded base64 alphabet (`A-Za-z0-9+-`) into a Uint8Array.
 * @param {string} code
 * @returns {Uint8Array | null}
 */
export function decodeCustomBase64(code) {
  if (!code || typeof code !== "string") return null;
  const pad = (4 - (code.length % 4)) % 4;
  if (pad === 3) return null;

  const valOf = (ch) => {
    if (ch >= 65 && ch <= 90) return ch - 65;        // A-Z
    if (ch >= 97 && ch <= 122) return 26 + ch - 97;  // a-z
    if (ch >= 48 && ch <= 57) return 52 + ch - 48;   // 0-9
    if (ch === 43) return 62;                        // +
    if (ch === 45) return 63;                        // -
    return -1;
  };

  const out = new Uint8Array(Math.floor((code.length * 3) / 4));
  let wi = 0;
  for (let i = 0; i < code.length; i += 4) {
    const rem = code.length - i;
    const v0 = valOf(code.charCodeAt(i));
    const v1 = rem > 1 ? valOf(code.charCodeAt(i + 1)) : -1;
    if (v0 < 0 || v1 < 0) return null;

    const has2 = rem > 2;
    const has3 = rem > 3;
    const v2 = has2 ? valOf(code.charCodeAt(i + 2)) : 0;
    const v3 = has3 ? valOf(code.charCodeAt(i + 3)) : 0;
    if (v2 < 0 || v3 < 0) return null;

    const word = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[wi++] = (word >>> 16) & 0xff;
    if (has2) out[wi++] = (word >>> 8) & 0xff;
    if (has3) out[wi++] = word & 0xff;
  }
  return out.subarray(0, wi);
}

class BitStream {
  /** @param {Uint8Array} bytes */
  constructor(bytes) {
    this.bytes = bytes;
    this.totalBits = bytes.length * 8;
    this.cursor = 0;
  }

  read(count) {
    if (count === 0) return 0;
    if (count < 0 || count > 31 || this.cursor + count > this.totalBits) return null;
    let value = 0;
    for (let i = 0; i < count; i++) {
      const bitIdx = this.cursor++;
      const byte = this.bytes[bitIdx >>> 3];
      const bit = (byte >>> (7 - (bitIdx & 7))) & 1;
      value = (value << 1) | bit;
    }
    return value >>> 0;
  }

  remaining() {
    return this.totalBits - this.cursor;
  }

  tailIsZero() {
    for (let i = this.cursor; i < this.totalBits; i++) {
      const byte = this.bytes[i >>> 3];
      if (((byte >>> (7 - (i & 7))) & 1) !== 0) return false;
    }
    return true;
  }
}

function decodeBitStream(code, levelPath, bytes, levelDef, gidLookup, useCustomFittings) {
  const bs = new BitStream(bytes);
  const btRaw = bs.read(3);
  if (btRaw === null) return { error: "Truncated layout header" };

  const btBits = btRaw + 1;
  const sentinel = ((1 << btBits) - 1) >>> 0;
  const spawnPool = levelDef.pl[0] || [];
  if (spawnPool.length === 0) return { error: "Level pool has no spawn tiles" };

  const spawnIdx = bs.read(bitsRequired(spawnPool.length));
  if (spawnIdx === null || spawnIdx >= spawnPool.length) {
    return { error: "Spawn tile index out of range" };
  }

  const spawnItem = spawnPool[spawnIdx];
  const placed = [{
    idx: 0,
    cat: CATEGORY_CODES[0],
    item: spawnItem,
    open: new Array(Math.max(0, spawnItem.np)).fill(true),
    parentIdx: -1,
    parentPortal: -1,
    childPortal: -1,
  }];
  const edges = [];

  while (true) {
    const hasBacktrack = bs.read(1);
    if (hasBacktrack === null) return { error: "Unexpected EOF in room graph" };

    let backtrack = 0;
    if (hasBacktrack !== 0) {
      const val = bs.read(btBits);
      if (val === null) return { error: "Unexpected EOF in backtrack field" };
      if (val === sentinel) break;
      backtrack = val + 1;
    }

    const parentIdx = placed.length - 1 - backtrack;
    if (parentIdx < 0 || parentIdx >= placed.length) {
      return { error: "Backtrack parent index out of range" };
    }

    const parentRoom = placed[parentIdx];
    const parentPortal = bs.read(bitsRequired(parentRoom.item.np));
    if (parentPortal === null || parentPortal >= parentRoom.item.np) {
      return { error: "Parent portal index out of range" };
    }

    const gid = bs.read(levelDef.gb);
    if (gid === null) return { error: "Unexpected EOF reading tile gid" };

    const found = gidLookup.get(gid);
    if (!found) return { error: `Unknown tile gid ${gid}` };

    const { catIndex, item: childItem } = found;
    const childPortal = bs.read(bitsRequired(childItem.np));
    if (childPortal === null || childPortal >= childItem.np) {
      return { error: "Child portal index out of range" };
    }

    if (placed.length >= 512) {
      return { error: "Tile count exceeds safety limit" };
    }

    const childIdx = placed.length;
    const childOpen = new Array(Math.max(0, childItem.np)).fill(true);
    parentRoom.open[parentPortal] = false;
    childOpen[childPortal] = false;

    placed.push({
      idx: childIdx,
      cat: CATEGORY_CODES[catIndex],
      item: childItem,
      open: childOpen,
      parentIdx,
      parentPortal,
      childPortal,
    });
    edges.push({ from: parentIdx, fromPortal: parentPortal, to: childIdx, toPortal: childPortal });
  }

  // Remaining open portals -> Caps (pool 13), skipping paired multi-entrance portals (flags & 0xFF === 4)
  const capPool = levelDef.pl[13] || [];
  const capBits = bitsRequired(capPool.length);
  const caps = [];
  for (const rm of placed) {
    const portals = rm.item.pt || [];
    for (let pi = 0; pi < rm.open.length; pi++) {
      if (!rm.open[pi]) continue;
      if (pi < portals.length && ((portals[pi][1] & 0xff) === 4)) continue;
      const capIdx = bs.read(capBits);
      if (capIdx === null || capIdx >= capPool.length) {
        return { error: "Cap index out of range" };
      }
      caps.push({ room: rm.idx, portal: pi, cap: capPool[capIdx].s });
    }
  }

  // Closed portals -> Door fittings (pools 8..12)
  const doors = [];
  let doorHitEof = false;
  for (const edge of edges) {
    let poolIndex = 8;
    if (useCustomFittings) {
      const mode = bs.read(3);
      if (mode === null) return { error: "Unexpected EOF reading door fitting mode" };
      if (mode > 4) return { error: "Invalid fitting pool mode" };
      poolIndex = mode === 0 ? 8 : mode + 8;
    }
    const fitPool = levelDef.pl[poolIndex] || [];
    const fitBits = bitsRequired(fitPool.length + 1);
    if (!useCustomFittings && fitBits > 0 && bs.remaining() < fitBits) {
      // Some quest layouts omit the final exit-edge fitting, leaving only zero byte-padding
      if (doors.length === edges.length - 1 && bs.remaining() < 8 && bs.tailIsZero()) {
        doors.push({ from: edge.from, to: edge.to, fitting: "NONE" });
        doorHitEof = true;
        break;
      }
      return { error: "Fitting index out of range" };
    }
    const fitIdx = bs.read(fitBits);
    if (fitIdx === null || fitIdx > fitPool.length) {
      return { error: "Fitting index out of range" };
    }
    doors.push({
      from: edge.from,
      to: edge.to,
      fitting: fitIdx < fitPool.length ? fitPool[fitIdx].s : "NONE",
    });
  }

  // Intro cinematic (pool 15 + NONE sentinel; some power-of-2 pools omit the sentinel bit)
  const cinPool = levelDef.pl[15] || [];
  const cinStartCursor = bs.cursor;
  const cinBitsPlus = bitsRequired(cinPool.length + 1);
  const cinBitsExact = bitsRequired(cinPool.length);
  const bdPool = levelDef.pl[14] || [];
  const bdBits = bitsRequired(bdPool.length);

  const isTailValid = () => {
    const r = bs.remaining();
    if (bdBits === 0) return bs.tailIsZero();
    if (r < bdBits || r >= 8 + bdBits) return false;
    const saved = bs.cursor;
    const bdIdx = bs.read(bdBits);
    const ok = bdIdx !== null && bdIdx < bdPool.length && bs.tailIsZero();
    bs.cursor = saved;
    return ok;
  };

  let cinIdx = (doorHitEof && bs.remaining() < cinBitsPlus && bs.tailIsZero())
    ? cinPool.length
    : bs.read(cinBitsPlus);

  if ((cinIdx === null || cinIdx > cinPool.length || !isTailValid()) && cinBitsExact < cinBitsPlus) {
    bs.cursor = cinStartCursor;
    const altIdx = bs.read(cinBitsExact);
    if (altIdx !== null && altIdx < cinPool.length && isTailValid()) {
      cinIdx = altIdx;
    } else {
      bs.cursor = cinStartCursor;
      cinIdx = (doorHitEof && bs.remaining() < cinBitsPlus && bs.tailIsZero())
        ? cinPool.length
        : bs.read(cinBitsPlus);
    }
  }
  if (cinIdx === null || cinIdx > cinPool.length) {
    return { error: "Cinematic index out of range" };
  }
  const cinematic = cinIdx < cinPool.length ? cinPool[cinIdx].s : "NONE";

  const rem = bs.remaining();
  if (bdBits === 0) {
    if (!bs.tailIsZero()) {
      return { error: "Non-zero trailing bits in layout bitstream" };
    }
  } else if (rem >= 8 + bdBits) {
    return { error: "Excess trailing bits in layout bitstream" };
  } else if (!isTailValid()) {
    return { error: "Non-zero trailing bits in layout bitstream" };
  }

  return {
    layout: {
      code,
      levelPath,
      cinematic,
      remainingBits: rem,
      rooms: placed.map((rm) => ({
        idx: rm.idx,
        cat: rm.cat,
        name: rm.item.s,
        prefab: rm.item.pf,
        gid: rm.item.g,
        parentIdx: rm.parentIdx,
        parentPortal: rm.parentPortal,
        childPortal: rm.childPortal,
        openPortals: rm.open.reduce((acc, isOpen, i) => (isOpen ? (acc.push(i), acc) : acc), []),
      })),
      doors,
      caps,
    },
  };
}

/**
 * Decodes an .lp layout code against a compact level pool definition.
 */
export function decodeLpCode(code, levelPath, levelDef) {
  const bytes = decodeCustomBase64(code);
  if (!bytes) return { error: "Invalid layout base64 string" };

  const gidLookup = new Map();
  for (let catIndex = 1; catIndex < 8; catIndex++) {
    const pool = levelDef.pl[catIndex] || [];
    for (const item of pool) {
      gidLookup.set(item.g, { catIndex, item });
    }
  }

  if (levelDef.cl === 0 || levelDef.cl === 1) {
    const primary = decodeBitStream(code, levelPath, bytes, levelDef, gidLookup, levelDef.cl === 1);
    if (primary.layout) return primary;
    const fallback = decodeBitStream(code, levelPath, bytes, levelDef, gidLookup, levelDef.cl !== 1);
    return fallback.layout ? fallback : primary;
  }

  const attemptA = decodeBitStream(code, levelPath, bytes, levelDef, gidLookup, false);
  if (attemptA.layout && attemptA.layout.remainingBits < 8) return attemptA;
  const attemptB = decodeBitStream(code, levelPath, bytes, levelDef, gidLookup, true);
  if (attemptB.layout && (!attemptA.layout || attemptB.layout.remainingBits < 8)) {
    return attemptB;
  }
  return attemptA.layout ? attemptA : attemptB;
}

function buildRectFromBounds(x0, z0, x1, z1, ym, worldMat, y0 = ym, y1 = ym) {
  const isTilted = Math.abs(worldMat[1]) > 1e-4 || Math.abs(worldMat[9]) > 1e-4;
  if (isTilted && y0 !== y1) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const lx of [x0, x1]) {
      for (const ly of [y0, y1]) {
        for (const lz of [z0, z1]) {
          const p = transformPoint3(lx, ly, lz, worldMat);
          if (p[0] < minX) minX = p[0];
          if (p[0] > maxX) maxX = p[0];
          if (p[2] < minZ) minZ = p[2];
          if (p[2] > maxZ) maxZ = p[2];
        }
      }
    }
    const rect = [
      [minX, minZ],
      [maxX, minZ],
      [maxX, maxZ],
      [minX, maxZ],
    ];
    const center = transformPoint3((x0 + x1) * 0.5, ym, (z0 + z1) * 0.5, worldMat);
    return {
      rect,
      center,
      size: [roundScaled(maxX - minX, 10), roundScaled(maxZ - minZ, 10)],
    };
  }

  const p0 = transformPoint3(x0, ym, z0, worldMat);
  const p1 = transformPoint3(x1, ym, z0, worldMat);
  const p2 = transformPoint3(x1, ym, z1, worldMat);
  const p3 = transformPoint3(x0, ym, z1, worldMat);
  const rect = [
    [p0[0], p0[2]],
    [p1[0], p1[2]],
    [p2[0], p2[2]],
    [p3[0], p3[2]],
  ];
  const center = transformPoint3((x0 + x1) * 0.5, ym, (z0 + z1) * 0.5, worldMat);
  const size = [
    roundScaled(Math.hypot(rect[1][0] - rect[0][0], rect[1][1] - rect[0][1]), 10),
    roundScaled(Math.hypot(rect[3][0] - rect[0][0], rect[3][1] - rect[0][1]), 10),
  ];
  return { rect, center, size };
}

function buildFallbackFootprint(item, cat, worldMat) {
  const bb = item.bb;
  if (!bb || bb.length < 7) {
    const p = [roundScaled(worldMat[12], 1000), roundScaled(worldMat[14], 1000)];
    return {
      rect: [p, p, p, p],
      center: [p[0], roundScaled(worldMat[13], 1000), p[1]],
      size: [0, 0],
    };
  }

  const ym = (bb[1] + bb[5]) * 0.5;
  const portals = item.pt || [];
  if (portals.length === 0) {
    return buildRectFromBounds(bb[0], bb[2], bb[4], bb[6], ym, worldMat, bb[1], bb[5]);
  }

  let pminX = portals[0][2][12], pmaxX = pminX;
  let pminZ = portals[0][2][14], pmaxZ = pminZ;
  for (let i = 1; i < portals.length; i++) {
    const m = portals[i][2];
    if (m[12] < pminX) pminX = m[12];
    if (m[12] > pmaxX) pmaxX = m[12];
    if (m[14] < pminZ) pminZ = m[14];
    if (m[14] > pmaxZ) pmaxZ = m[14];
  }

  let padX = 75, padZ = 75;
  if (cat === "C" || cat === "L") {
    if (portals.length === 2) {
      padX = (pmaxX - pminX) > 10 ? 2 : 13;
      padZ = (pmaxZ - pminZ) > 10 ? 2 : 13;
    } else {
      padX = padZ = 18;
    }
  } else if (cat === "P") {
    padX = padZ = item.s.includes("DeadEnd") ? 45 : 16;
  } else if (portals.length <= 1) {
    padX = padZ = 90;
  }

  let x0 = Math.max(bb[0], pminX - padX);
  let x1 = Math.min(bb[4], pmaxX + padX);
  let z0 = Math.max(bb[2], pminZ - padZ);
  let z1 = Math.min(bb[6], pmaxZ + padZ);
  if (x1 < x0) { x0 = bb[0]; x1 = bb[4]; }
  if (z1 < z0) { z0 = bb[2]; z1 = bb[6]; }

  return buildRectFromBounds(x0, z0, x1, z1, ym, worldMat, bb[1], bb[5]);
}

/**
 * Computes shortest tile path from Spawn (room 0) to the nearest reachable Extraction ("E") tile.
 * Returns a Set of room indices on the path and the ordered index array.
 */
export function computeMainPath(rooms) {
  const n = rooms.length;
  if (n === 0) return { pathOrder: [], pathSet: new Set() };

  const adj = Array.from({ length: n }, () => []);
  const byIdx = new Map();
  const goalPositions = new Set();
  rooms.forEach((r, pos) => {
    byIdx.set(r.idx, pos);
    if (r.cat === "E") goalPositions.add(pos);
  });
  if (goalPositions.size === 0) return { pathOrder: [], pathSet: new Set() };

  for (const r of rooms) {
    if (r.parentIdx >= 0 && byIdx.has(r.parentIdx)) {
      const a = byIdx.get(r.idx);
      const b = byIdx.get(r.parentIdx);
      adj[a].push(b);
      adj[b].push(a);
    }
  }

  const startPos = byIdx.get(rooms[0].idx);
  const prev = new Int32Array(n).fill(-1);
  const visited = new Uint8Array(n);
  const queue = [startPos];
  visited[startPos] = 1;
  let reachedGoal = -1;

  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    if (goalPositions.has(cur)) {
      reachedGoal = cur;
      break;
    }
    for (const nb of adj[cur]) {
      if (!visited[nb]) {
        visited[nb] = 1;
        prev[nb] = cur;
        queue.push(nb);
      }
    }
  }

  if (reachedGoal === -1) return { pathOrder: [], pathSet: new Set() };

  const pathOrder = [];
  for (let cur = reachedGoal; cur !== -1; cur = prev[cur]) {
    pathOrder.push(rooms[cur].idx);
  }
  pathOrder.reverse();
  return { pathOrder, pathSet: new Set(pathOrder) };
}

/**
 * Solves exact 3D world transforms for all rooms, doors, and caps in a decoded layout.
 * @param {object} decoded
 * @param {object} levelDef
 * @param {(prefab: string) => number[] | null} [getNavBounds]
 */
export function solveSpatialLayout(decoded, levelDef, getNavBounds = null) {
  if (!decoded || !decoded.rooms || decoded.rooms.length === 0) {
    return { error: "Decoded layout has no rooms" };
  }

  const byCatGid = new Map();
  const byCatShort = new Map();
  const capsByShort = new Map();
  const fittingsByShort = new Map();

  for (let ci = 0; ci < 8; ci++) {
    for (const it of (levelDef.pl[ci] || [])) {
      byCatGid.set(`${ci}:${it.g}`, it);
    }
  }
  for (let ci = 0; ci < 16; ci++) {
    for (const it of (levelDef.pl[ci] || [])) {
      byCatShort.set(`${ci}:${it.s}`, it);
    }
  }
  for (let ci = 8; ci <= 12; ci++) {
    for (const it of (levelDef.pl[ci] || [])) {
      if (!fittingsByShort.has(it.s)) fittingsByShort.set(it.s, it);
    }
  }
  for (const it of (levelDef.pl[13] || [])) {
    capsByShort.set(it.s, it);
  }

  const doorFittingMap = new Map();
  for (const d of decoded.doors) {
    doorFittingMap.set(`${d.from}:${d.to}`, d.fitting);
  }

  const itemByRoom = new Map();
  for (const rm of decoded.rooms) {
    const ci = CATEGORY_CODES.indexOf(rm.cat);
    const found = (ci >= 0 && (byCatGid.get(`${ci}:${rm.gid}`) || byCatShort.get(`${ci}:${rm.name}`))) || null;
    if (!found) return { error: `Missing tile definition for ${rm.name}` };
    itemByRoom.set(rm.idx, found);
  }

  // 1. Place rooms relative to tile 0
  const worldMats = new Map();
  worldMats.set(0, buildInitialRotationMatrix(levelDef.ir));

  for (let i = 1; i < decoded.rooms.length; i++) {
    const rm = decoded.rooms[i];
    const pItem = itemByRoom.get(rm.parentIdx);
    const cItem = itemByRoom.get(rm.idx);
    const pPortals = pItem?.pt || [];
    const cPortals = cItem?.pt || [];
    if (!pItem || !cItem || rm.parentPortal < 0 || rm.parentPortal >= pPortals.length ||
        rm.childPortal < 0 || rm.childPortal >= cPortals.length) {
      return { error: `Portal mismatch placing room ${rm.name}` };
    }
    const mp = pPortals[rm.parentPortal][2];
    const mc = cPortals[rm.childPortal][2];
    const placed = matMul4(matMul4(matInvertRigid(mc), ROT_Y_180), matMul4(mp, worldMats.get(rm.parentIdx)));
    worldMats.set(rm.idx, placed);
  }

  // 2. Compute layout root transform (streaming connector anchor OR midpoint centering)
  let anchorMat = null;
  const pmin = [Infinity, Infinity, Infinity];
  const pmax = [-Infinity, -Infinity, -Infinity];

  const recordPlacement = (mat, isStreamingConnector) => {
    if (isStreamingConnector && !anchorMat) anchorMat = mat;
    for (let a = 0; a < 3; a++) {
      const v = mat[12 + a];
      if (v < pmin[a]) pmin[a] = v;
      if (v > pmax[a]) pmax[a] = v;
    }
  };

  for (const rm of decoded.rooms) {
    recordPlacement(worldMats.get(rm.idx), Boolean(itemByRoom.get(rm.idx).sc));
  }
  for (const cap of decoded.caps) {
    const rItem = itemByRoom.get(cap.room);
    const portals = rItem?.pt || [];
    if (!rItem || cap.portal < 0 || cap.portal >= portals.length) continue;
    const wp = matMul4(portals[cap.portal][2], worldMats.get(cap.room));
    const capItem = capsByShort.get(cap.cap);
    if (capItem) {
      const cp = capItem.pt || [];
      const cw = cp.length > 0 ? matMul4(matMul4(matInvertRigid(cp[0][2]), ROT_Y_180), wp) : wp;
      recordPlacement(cw, Boolean(capItem.sc));
    } else {
      recordPlacement(wp, false);
    }
  }
  for (const rm of decoded.rooms) {
    if (rm.parentIdx < 0 || rm.parentPortal < 0) continue;
    const fname = doorFittingMap.get(`${rm.parentIdx}:${rm.idx}`);
    if (!fname || fname === "NONE") {
      recordPlacement(IDENTITY_4X4, false);
      continue;
    }
    const fit = fittingsByShort.get(fname);
    if (fit) {
      const fPortals = fit.pt || [];
      if (fPortals.length === 1) {
        const pd = itemByRoom.get(rm.parentIdx).pt[rm.parentPortal];
        const wp = matMul4(pd[2], worldMats.get(rm.parentIdx));
        const flip = ((pd[1] & 0xff) === 7) && ((fPortals[0][1] & 0xff) === 7);
        const fw = matMul4(matMul4(matInvertRigid(fPortals[0][2]), flip ? ROT_Y_180 : IDENTITY_4X4), wp);
        recordPlacement(fw, Boolean(fit.sc));
      } else {
        recordPlacement(IDENTITY_4X4, Boolean(fit.sc));
      }
    }
  }

  let rootMat = IDENTITY_4X4.slice();
  if (anchorMat) {
    rootMat = matInvertRigid(anchorMat);
  } else if (Number.isFinite(pmin[0]) && Number.isFinite(pmax[0])) {
    for (let a = 0; a < 3; a++) {
      const off = -roundHalfEven((pmin[a] + pmax[a]) * 0.5);
      rootMat[12 + a] = off === 0 ? 0 : off;
    }
  }

  for (const [idx, m] of worldMats.entries()) {
    worldMats.set(idx, matMul4(m, rootMat));
  }

  // 3. Emit SpatialRoom, SpatialDoor, SpatialCap records
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  let wminX = Infinity, wminZ = Infinity, wmaxX = -Infinity, wmaxZ = -Infinity;

  const expandAll = (x, z) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  };
  const expandWalk = (x, z) => {
    if (x < wminX) wminX = x;
    if (x > wmaxX) wmaxX = x;
    if (z < wminZ) wminZ = z;
    if (z > wmaxZ) wmaxZ = z;
  };

  const rooms = [];
  const doors = [];

  for (const rm of decoded.rooms) {
    const w = worldMats.get(rm.idx);
    const item = itemByRoom.get(rm.idx);
    const bb = item.bb;
    const origin = [roundScaled(w[12], 1000), roundScaled(w[13], 1000), roundScaled(w[14], 1000)];

    let center = origin;
    let yRange = [origin[1], origin[1]];
    if (bb && bb.length >= 7) {
      center = transformPoint3((bb[0] + bb[4]) * 0.5, (bb[1] + bb[5]) * 0.5, (bb[2] + bb[6]) * 0.5, w);
      let minY = Infinity;
      let maxY = -Infinity;
      for (const lx of [bb[0], bb[4]]) {
        for (const ly of [bb[1], bb[5]]) {
          for (const lz of [bb[2], bb[6]]) {
            const wy = lx * w[1] + ly * w[5] + lz * w[9] + w[13];
            if (wy < minY) minY = wy;
            if (wy > maxY) maxY = wy;
          }
        }
      }
      yRange = [roundScaled(minY, 100), roundScaled(maxY, 100)];
      const rawFp = buildRectFromBounds(bb[0], bb[2], bb[4], bb[6], (bb[1] + bb[5]) * 0.5, w, bb[1], bb[5]);
      for (const pt of rawFp.rect) expandAll(pt[0], pt[1]);
    } else {
      expandAll(origin[0], origin[2]);
    }

    const navBd = getNavBounds ? getNavBounds(item.pf) : null;
    let footprint;
    if (navBd && navBd.length === 4) {
      const hasBb = bb && bb.length >= 7;
      const ym = hasBb ? (bb[1] + bb[5]) * 0.5 : 0;
      footprint = buildRectFromBounds(navBd[0], navBd[1], navBd[2], navBd[3], ym, w, hasBb ? bb[1] : ym, hasBb ? bb[5] : ym);
    } else {
      footprint = buildFallbackFootprint(item, rm.cat, w);
    }
    for (const pt of footprint.rect) expandWalk(pt[0], pt[1]);

    const portalPts = [];
    for (const pd of (item.pt || [])) {
      const wp = matMul4(pd[2], w);
      const p3 = [roundScaled(wp[12], 1000), roundScaled(wp[13], 1000), roundScaled(wp[14], 1000)];
      portalPts.push(p3);
      expandAll(p3[0], p3[2]);
      expandWalk(p3[0], p3[2]);
    }

    let doorFitting = "";
    if (rm.parentIdx >= 0 && rm.parentPortal >= 0) {
      doorFitting = doorFittingMap.get(`${rm.parentIdx}:${rm.idx}`) || "";
      const pWorld = worldMats.get(rm.parentIdx);
      const pd = itemByRoom.get(rm.parentIdx).pt[rm.parentPortal];
      const wp = matMul4(pd[2], pWorld);
      doors.push({
        from: rm.parentIdx,
        fromPortal: rm.parentPortal,
        to: rm.idx,
        toPortal: rm.childPortal,
        pos: [roundScaled(wp[12], 1000), roundScaled(wp[13], 1000), roundScaled(wp[14], 1000)],
        tangentXZ: [roundScaled(wp[0], 10000), roundScaled(wp[2], 10000)],
        normalXZ: [roundScaled(wp[8], 10000), roundScaled(wp[10], 10000)],
        width: parsePortalWidth(pd[0]),
        fitting: doorFitting,
      });
    }

    rooms.push({
      idx: rm.idx,
      cat: rm.cat,
      name: rm.name,
      prefab: item.pf,
      parentIdx: rm.parentIdx,
      parentPortal: rm.parentPortal,
      childPortal: rm.childPortal,
      doorFitting,
      origin,
      center,
      portalCenter: footprint.center,
      yawDeg: roundScaled(Math.atan2(w[2], w[0]) * RAD_TO_DEG, 10),
      yRange,
      sizeM: footprint.size,
      rectXZ: footprint.rect,
      xformXZ: extractXformXZ(w),
      xform3d: w.map((x) => roundScaled(x, 100000)),
      portalPts,
    });
  }

  const caps = [];
  for (const c of decoded.caps) {
    const rItem = itemByRoom.get(c.room);
    const portals = rItem?.pt || [];
    if (!rItem || c.portal < 0 || c.portal >= portals.length) continue;
    const pd = portals[c.portal];
    const wp = matMul4(pd[2], worldMats.get(c.room));
    const pos = [roundScaled(wp[12], 1000), roundScaled(wp[13], 1000), roundScaled(wp[14], 1000)];
    const inaccessible = c.cap.includes("Inaccessible");

    const sc = {
      room: c.room,
      portal: c.portal,
      name: c.cap,
      prefab: "",
      inaccessible,
      pos,
      centerXZ: [pos[0], pos[2]],
      tangentXZ: [roundScaled(wp[0], 10000), roundScaled(wp[2], 10000)],
      normalXZ: [roundScaled(wp[8], 10000), roundScaled(wp[10], 10000)],
      width: parsePortalWidth(pd[0]),
      hasRect: false,
      rectXZ: null,
      hasXform: false,
      xformXZ: null,
      xform3d: null,
    };

    const capItem = capsByShort.get(c.cap);
    if (capItem) {
      const cp = capItem.pt || [];
      const cw = cp.length > 0 ? matMul4(matMul4(matInvertRigid(cp[0][2]), ROT_Y_180), wp) : wp;
      sc.prefab = capItem.pf;
      sc.hasXform = true;
      sc.xformXZ = extractXformXZ(cw);
      sc.xform3d = cw.map((x) => roundScaled(x, 100000));

      const navBd = getNavBounds ? getNavBounds(capItem.pf) : null;
      if (navBd && navBd.length === 4) {
        const hasBb = capItem.bb && capItem.bb.length >= 7;
        const ym = hasBb ? (capItem.bb[1] + capItem.bb[5]) * 0.5 : 0;
        const fp = buildRectFromBounds(navBd[0], navBd[1], navBd[2], navBd[3], ym, cw, hasBb ? capItem.bb[1] : ym, hasBb ? capItem.bb[5] : ym);
        sc.hasRect = true;
        sc.rectXZ = fp.rect;
        sc.centerXZ = [fp.center[0], fp.center[2]];
      } else if (capItem.bb && capItem.bb.length >= 7) {
        const fp = buildFallbackFootprint(capItem, "P", cw);
        sc.hasRect = true;
        sc.rectXZ = fp.rect;
        sc.centerXZ = [fp.center[0], fp.center[2]];
      }

      if (sc.hasRect && !sc.inaccessible) {
        for (const pt of sc.rectXZ) {
          expandAll(pt[0], pt[1]);
          expandWalk(pt[0], pt[1]);
        }
      }
    }
    caps.push(sc);
  }

  if (!Number.isFinite(minX)) { minX = maxX = minZ = maxZ = 0; }
  if (!Number.isFinite(wminX)) { wminX = minX; wmaxX = maxX; wminZ = minZ; wmaxZ = maxZ; }

  const { pathOrder, pathSet } = computeMainPath(rooms);
  const slash = decoded.levelPath.lastIndexOf("/");
  const mission = slash >= 0 ? decoded.levelPath.slice(slash + 1) : decoded.levelPath;

  return {
    spatial: {
      code: decoded.code,
      levelPath: decoded.levelPath,
      mission,
      cinematic: decoded.cinematic,
      remainingBits: decoded.remainingBits,
      bounds: [minX, minZ, maxX, maxZ],
      walkBounds: [wminX, wminZ, wmaxX, wmaxZ],
      rooms,
      doors,
      caps,
      mainPathOrder: pathOrder,
      mainPathSet: pathSet,
    },
  };
}
