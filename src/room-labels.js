/**
 * Room callout & metadata store: starter Void Cascade callouts, automatic Exolizer
 * spawn lookup, localStorage override layer, JSON import/export, and layout summary.
 */

export function hexToRgba(hex, alpha) {
  const norm = normalizeHexColor(hex);
  if (!norm) return `rgba(148, 163, 184, ${alpha})`;
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function normalizeHexColor(raw) {
  const s = String(raw || "").trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    return `#${s}`.toLowerCase();
  }
  return null;
}

const STORAGE_KEY = "wf_layout_scanner_overrides_v1";
const DEFAULT_CASCADE_SPAWN_CATEGORIES = new Set(["O", "B", "I"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeKey(key) {
  return typeof key === "string" && key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

function own(obj, key) {
  return Boolean(obj && isSafeKey(key) && Object.prototype.hasOwnProperty.call(obj, key));
}

function getDefaultStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function normalizeLevelPath(path) {
  if (!path) return "";
  let p = path.trim().replace(/\/+$/, "");
  if (p.endsWith(".lp")) {
    const idx = p.lastIndexOf("/");
    if (idx > 0) p = p.slice(0, idx);
  }
  return p;
}

function getRegionPrefix(levelPath) {
  const norm = normalizeLevelPath(levelPath);
  const idx = norm.lastIndexOf("/");
  return idx > 0 ? norm.slice(0, idx) : norm;
}

function isConnectorCategory(cat) {
  return cat === "C" || cat === "L" || cat === "Lg";
}

function sanitizeRoomRecord(rec) {
  if (!rec || typeof rec !== "object") return null;
  const out = {};
  if (typeof rec.callout === "string" && rec.callout.trim()) {
    out.callout = rec.callout.trim();
  }
  if (typeof rec.color === "string") {
    const hex = normalizeHexColor(rec.color);
    if (hex) out.color = hex;
  }
  // Explicit boolean clear allows overriding a default/inherited callout or color back to empty/default
  if (!out.callout && rec.clearCallout === true) out.clearCallout = true;
  if (!out.color && rec.clearColor === true) out.clearColor = true;
  return Object.keys(out).length > 0 ? out : null;
}

export class RoomLabelStore {
  /**
   * @param {object | null} defaultData
   * @param {Storage | null} [storage]
   * @param {object | null} [cascadeSpawns]
   */
  constructor(
    defaultData = null,
    storage = undefined,
    cascadeSpawns = null
  ) {
    this.defaults = (defaultData && defaultData.tilesets) ? defaultData.tilesets : {};
    this.storage = storage === undefined ? getDefaultStorage() : storage;
    this.cascadeSpawns = cascadeSpawns && typeof cascadeSpawns === "object" ? cascadeSpawns : null;
    /** @type {Record<string, Record<string, object>>} */
    this.overrides = this._loadOverrides();
    this.listeners = new Set();
  }

  /**
   * Hydrates bundled default room callouts and Cascade spawn tables once async init completes.
   */
  setDefaults(defaultData = null, cascadeSpawns = null) {
    this.defaults = (defaultData && defaultData.tilesets) ? defaultData.tilesets : {};
    this.cascadeSpawns = cascadeSpawns && typeof cascadeSpawns === "object" ? cascadeSpawns : null;
  }

  /**
   * Returns true if the given level path is a Void Cascade tileset with bundled Exo spawns.
   */
  isCascadeLevel(levelPath) {
    const normLp = normalizeLevelPath(levelPath);
    return Boolean(
      normLp &&
      this.cascadeSpawns?.levels &&
      Object.prototype.hasOwnProperty.call(this.cascadeSpawns.levels, normLp)
    );
  }

  /**
   * Looks up bundled Exolizer spawn data (`{ count, points }`) for a room.
   * Enforces both the Cascade level list and per-level allowed room categories
   * (e.g. `I`/`B` on Zariman, `O`/`B`/`I` on Tau Cascade) so Connectors (`C`),
   * Links (`L`/`Lg`), Caps (`P`), Spawn (`S`), and Extraction (`E`) never receive
   * automatic Exolizer counts or spawn markers.
   */
  getRoomSpawnData(levelPath, roomName, prefab = null, category = null) {
    const normLp = normalizeLevelPath(levelPath);
    if (!normLp || !this.cascadeSpawns?.levels) return null;
    if (!Object.prototype.hasOwnProperty.call(this.cascadeSpawns.levels, normLp)) return null;

    if (category) {
      const allowedList = this.cascadeSpawns.allowedCategories?.[normLp];
      const isAllowed = Array.isArray(allowedList)
        ? allowedList.includes(category)
        : DEFAULT_CASCADE_SPAWN_CATEGORIES.has(category);
      if (!isAllowed) return null;
    }

    const levelSpawns = this.cascadeSpawns.levels[normLp];
    if (levelSpawns && roomName && Object.prototype.hasOwnProperty.call(levelSpawns, roomName)) {
      return levelSpawns[roomName];
    }
    if (prefab && this.cascadeSpawns.prefabs) {
      const cleanPf = prefab.endsWith(".level") ? prefab.slice(0, -6) : prefab;
      if (Object.prototype.hasOwnProperty.call(this.cascadeSpawns.prefabs, cleanPf)) {
        return this.cascadeSpawns.prefabs[cleanPf];
      }
    }
    return null;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(meta = null) {
    for (const fn of this.listeners) fn(meta);
  }

  _loadOverrides() {
    if (!this.storage) return Object.create(null);
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return Object.create(null);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return Object.create(null);
      const src = parsed.tilesets && typeof parsed.tilesets === "object" ? parsed.tilesets : parsed;
      const clean = Object.create(null);
      for (const [lp, rooms] of Object.entries(src)) {
        const normLp = normalizeLevelPath(lp);
        if (!isSafeKey(normLp) || !rooms || typeof rooms !== "object") continue;
        const roomMap = rooms.rooms && typeof rooms.rooms === "object" ? rooms.rooms : rooms;
        const cleanRooms = Object.create(null);
        for (const [name, rec] of Object.entries(roomMap)) {
          if (!isSafeKey(name)) continue;
          const s = sanitizeRoomRecord(rec);
          if (s) cleanRooms[name] = s;
        }
        if (Object.keys(cleanRooms).length > 0) clean[normLp] = cleanRooms;
      }
      return clean;
    } catch {
      return Object.create(null);
    }
  }

  _saveOverrides() {
    if (!this.storage) return;
    try {
      const payload = { schemaVersion: 1, tilesets: this.overrides };
      this.storage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore quota errors gracefully
    }
  }

  _findRegionSibling(normLp, roomName) {
    const regionPrefix = getRegionPrefix(normLp);
    let siblingCallout = null;
    let siblingColor = null;
    let siblingDef = null;
    for (const [lp, rooms] of Object.entries(this.overrides)) {
      if (lp !== normLp && getRegionPrefix(lp) === regionPrefix && own(rooms, roomName)) {
        const rec = rooms[roomName];
        if (siblingCallout === null && rec.callout) siblingCallout = rec.callout;
        if (siblingColor === null && rec.color) siblingColor = rec.color;
        if (siblingCallout !== null && siblingColor !== null) break;
      }
    }
    for (const [lp, ts] of Object.entries(this.defaults)) {
      if (lp !== normLp && getRegionPrefix(lp) === regionPrefix && own(ts?.rooms, roomName)) {
        siblingDef = ts.rooms[roomName];
        break;
      }
    }
    return { siblingDef, siblingCallout, siblingColor };
  }

  /**
   * Resolves a room's effective metadata (callout, color, exos, exoPoints) by merging
   * starter defaults, bundled Void Cascade spawn data, and the user's localStorage overrides.
   */
  getRoomInfo(levelPath, roomName, prefab = null, category = null) {
    const normLp = normalizeLevelPath(levelPath);
    if (!isSafeKey(normLp) || !isSafeKey(roomName)) return null;

    const exactDef = own(this.defaults, normLp) && own(this.defaults[normLp]?.rooms, roomName)
      ? this.defaults[normLp].rooms[roomName]
      : null;
    const exactOvr = own(this.overrides, normLp) && own(this.overrides[normLp], roomName)
      ? this.overrides[normLp][roomName]
      : null;
    const spawnData = this.getRoomSpawnData(normLp, roomName, prefab, category);

    // Check region sibling defaults & overrides whenever callout or color is not pinned locally
    const defColor = normalizeHexColor(exactDef?.color);
    const needSiblingCallout = !exactOvr?.clearCallout && exactOvr?.callout === undefined && !exactDef?.callout;
    const needSiblingColor = !exactOvr?.clearColor && exactOvr?.color === undefined && !defColor;
    const sibling = (needSiblingCallout || needSiblingColor)
      ? this._findRegionSibling(normLp, roomName)
      : { siblingDef: null, siblingCallout: null, siblingColor: null };

    const baseDef = exactDef || sibling.siblingDef || null;
    const hasSiblingOvr = Boolean(sibling.siblingCallout || sibling.siblingColor);
    if (!baseDef && !exactOvr && !hasSiblingOvr && !spawnData) return null;

    const inheritedCallout = exactDef?.callout ?? sibling.siblingCallout ?? sibling.siblingDef?.callout ?? "";
    const inheritedColor = defColor
      ?? normalizeHexColor(sibling.siblingColor)
      ?? normalizeHexColor(sibling.siblingDef?.color)
      ?? null;

    const callout = exactOvr?.clearCallout ? "" : (exactOvr?.callout ?? inheritedCallout);
    const color = exactOvr?.clearColor ? null : (exactOvr?.color ?? inheritedColor);
    const autoExos = spawnData && Number.isInteger(spawnData.count) ? spawnData.count : null;
    const baseExos = exactDef && typeof exactDef.exos === "number" && Number.isFinite(exactDef.exos)
      ? exactDef.exos
      : null;
    const exos = autoExos ?? baseExos;
    const exoPoints = spawnData && Array.isArray(spawnData.points) && spawnData.points.length > 0
      ? spawnData.points
      : null;

    if (!callout && !color && exos === null && !exoPoints && !exactOvr) return null;

    return {
      callout,
      color,
      exos,
      exoPoints,
      hasDefault: Boolean(exactDef || spawnData),
      hasAutoExos: autoExos !== null,
      isCustomized: Boolean(exactOvr),
      inheritedFromRegion: !exactDef && !exactOvr && !spawnData && Boolean(sibling.siblingDef || hasSiblingOvr),
    };
  }

  /**
   * Saves a user override for a room on a specific tileset.
   * @param {string} levelPath
   * @param {string} roomName
   * @param {{ callout?: string, color?: string | null }} patch
   * @param {{ liveColor?: boolean }} [meta]
   */
  setRoomOverride(levelPath, roomName, patch, meta = null) {
    const normLp = normalizeLevelPath(levelPath);
    if (!isSafeKey(normLp) || !isSafeKey(roomName)) return;

    const exactDef = own(this.defaults, normLp) && own(this.defaults[normLp]?.rooms, roomName)
      ? this.defaults[normLp].rooms[roomName]
      : null;
    const exactOvr = own(this.overrides, normLp) && own(this.overrides[normLp], roomName)
      ? this.overrides[normLp][roomName]
      : null;
    const sibling = this._findRegionSibling(normLp, roomName);
    const baseCallout = exactDef?.callout ?? sibling.siblingCallout ?? sibling.siblingDef?.callout ?? "";
    const baseColor = normalizeHexColor(exactDef?.color)
      ?? normalizeHexColor(sibling.siblingColor)
      ?? normalizeHexColor(sibling.siblingDef?.color)
      ?? null;
    const currentCallout = exactOvr?.clearCallout ? "" : (exactOvr?.callout ?? baseCallout);
    const currentColor = exactOvr?.clearColor ? null : (exactOvr?.color ?? baseColor);
    const rec = {};

    const nextCallout = patch.callout === undefined ? currentCallout : (patch.callout || "").trim();
    if (nextCallout) {
      if (nextCallout !== baseCallout) rec.callout = nextCallout;
    } else if (baseCallout) {
      rec.clearCallout = true;
    }

    const nextColor = patch.color === undefined
      ? currentColor
      : (patch.color ? normalizeHexColor(patch.color) : null);
    if (nextColor) {
      if (nextColor !== baseColor) rec.color = nextColor;
    } else if (baseColor) {
      rec.clearColor = true;
    }

    if (Object.keys(rec).length === 0) {
      this.resetRoom(normLp, roomName, meta);
      return;
    }

    if (!own(this.overrides, normLp)) this.overrides[normLp] = Object.create(null);
    this.overrides[normLp][roomName] = rec;
    this._saveOverrides();
    this._emit(meta);
  }

  resetRoom(levelPath, roomName, meta = null) {
    const normLp = normalizeLevelPath(levelPath);
    if (!isSafeKey(normLp) || !isSafeKey(roomName)) return;
    if (own(this.overrides, normLp) && own(this.overrides[normLp], roomName)) {
      delete this.overrides[normLp][roomName];
      if (Object.keys(this.overrides[normLp]).length === 0) {
        delete this.overrides[normLp];
      }
      this._saveOverrides();
      this._emit(meta);
    }
  }

  resetAll() {
    this.overrides = Object.create(null);
    this._saveOverrides();
    this._emit();
  }

  overrideCount() {
    let count = 0;
    for (const rooms of Object.values(this.overrides)) {
      count += Object.keys(rooms).length;
    }
    return count;
  }

  exportJson() {
    return JSON.stringify({ schemaVersion: 1, tilesets: this.overrides }, null, 2);
  }

  importJson(rawText, merge = true, opts = null) {
    const cleanText = typeof rawText === "string" && rawText.charCodeAt(0) === 0xFEFF
      ? rawText.slice(1)
      : rawText;
    const parsed = JSON.parse(cleanText);
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Invalid JSON structure");
    }
    const src = parsed.tilesets && typeof parsed.tilesets === "object" ? parsed.tilesets : parsed;
    const next = Object.create(null);
    if (merge) {
      for (const [lp, rooms] of Object.entries(this.overrides)) {
        if (!isSafeKey(lp) || !rooms || typeof rooms !== "object") continue;
        const copyRooms = Object.create(null);
        for (const [name, rec] of Object.entries(rooms)) {
          if (isSafeKey(name) && rec) copyRooms[name] = { ...rec };
        }
        if (Object.keys(copyRooms).length > 0) next[lp] = copyRooms;
      }
    }
    let imported = 0;

    for (const [lp, rooms] of Object.entries(src)) {
      const normLp = normalizeLevelPath(lp);
      if (!isSafeKey(normLp) || !rooms || typeof rooms !== "object") continue;
      const roomMap = rooms.rooms && typeof rooms.rooms === "object" ? rooms.rooms : rooms;
      if (!own(next, normLp)) next[normLp] = Object.create(null);
      for (const [name, rec] of Object.entries(roomMap)) {
        if (!isSafeKey(name)) continue;
        const clean = sanitizeRoomRecord(rec);
        if (clean) {
          next[normLp][name] = clean;
          imported++;
        }
      }
      if (Object.keys(next[normLp]).length === 0) delete next[normLp];
    }

    if (opts?.rejectEmpty && imported === 0) {
      throw new Error("No valid custom rooms found in JSON");
    }

    this.overrides = next;
    this._saveOverrides();
    this._emit();
    return imported;
  }

  /**
   * Produces an objective Layout Breakdown summary for a SpatialLayout:
   * - Per-room resolved callouts, colors, and automatic Exolizer spawns
   * - Route stats (total tiles, S->E hops, connectors)
   * - Total Exolizers when present
   */
  summarizeLayout(spatial) {
    const rooms = Array.isArray(spatial?.rooms) ? spatial.rooms : [];
    const caps = Array.isArray(spatial?.caps) ? spatial.caps : [];
    const roomInfos = [];
    const capInfos = [];
    let connectorCount = 0;
    let totalExos = 0;
    let hasExos = false;
    let exoSpawnCount = 0;
    let namedCount = 0;

    for (const rm of rooms) {
      const info = this.getRoomInfo(spatial.levelPath, rm.name, rm.prefab, rm.cat);
      roomInfos.push(info);
      if (isConnectorCategory(rm.cat)) connectorCount++;

      if (info?.callout) namedCount++;
      if (typeof info?.exos === "number" && Number.isFinite(info.exos)) {
        totalExos += info.exos;
        hasExos = true;
      }
      if (info?.exoPoints?.length) {
        exoSpawnCount += info.exoPoints.length;
      }
    }

    for (const cap of caps) {
      capInfos.push(this.getRoomInfo(spatial.levelPath, cap.name, cap.prefab, "P"));
    }

    const pathLen = Array.isArray(spatial?.mainPathOrder) ? spatial.mainPathOrder.length : 0;

    return {
      namedCount,
      totalTiles: rooms.length,
      mainPathTiles: pathLen,
      connectorCount,
      totalExos: hasExos ? totalExos : null,
      hasExoSpawns: exoSpawnCount > 0,
      exoSpawnCount,
      isCascadeLevel: this.isCascadeLevel(spatial?.levelPath),
      roomInfos,
      capInfos,
    };
  }
}
