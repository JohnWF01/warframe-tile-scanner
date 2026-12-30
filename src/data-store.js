/**
 * Lazy static data loader for region level pools, tileset navmesh packs,
 * navmesh bounding boxes, Star Chart node names, and default room callouts.
 * Uses native DecompressionStream('gzip') so .json.gz packs work identically
 * on GitHub Pages, local python -m http.server, and Node.js.
 */

import { decodeLpCode, solveSpatialLayout } from "./lp-decoder.js";

function own(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

/**
 * Fetches and decodes a gzip-compressed JSON file.
 * @param {string} url
 */
async function fetchGzipJson(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url} (${res.status})`);
  }
  if (!res.body || typeof DecompressionStream === "undefined") {
    throw new Error("Browser lacks DecompressionStream support");
  }
  const stream = res.body.pipeThrough(new DecompressionStream("gzip"));
  const text = await new Response(stream).text();
  return JSON.parse(text);
}

/**
 * Expands compact packed navmesh format (`t` flat triangles + optional `px`)
 * into `{ v, vy, p, b, bounds, yBounds }` consumed by the 2.5D renderer.
 */
function expandNavmesh(raw) {
  if (!raw) return null;
  const polys = [];
  const flatTris = raw.t;
  if (Array.isArray(flatTris)) {
    for (let i = 0; i + 2 < flatTris.length; i += 3) {
      polys.push([flatTris[i], flatTris[i + 1], flatTris[i + 2]]);
    }
  }
  if (Array.isArray(raw.px)) {
    for (const poly of raw.px) polys.push(poly);
  }
  return {
    v: raw.v || [],
    vy: raw.vy || [],
    p: polys,
    b: raw.b || [],
    bounds: raw.bd || [],
    yBounds: raw.yb || [],
  };
}

export class StaticMapStore {
  /** @param {string} basePath */
  constructor(basePath = "./data") {
    this.basePath = basePath.replace(/\/+$/, "");
    this.manifest = null;
    this._initPromise = null;
    this.nodes = {};
    this.navBounds = {};
    this.roomDefaults = null;
    this.cascadeSpawns = null;

    /** @type {Map<string, Promise<object> | object>} */
    this.regionCache = new Map();
    /** @type {Map<string, Promise<object> | object>} */
    this.navPackCache = new Map();
    /** @type {Map<string, object | null>} */
    this.navExpanded = new Map();
    /** @type {Map<string, object>} */
    this.spatialCache = new Map();
  }

  async init() {
    if (this.manifest) return;
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      const [manifest, nodes, navBounds, roomDefaults, cascadeSpawns] = await Promise.all([
        fetch(`${this.basePath}/manifest.json`).then((r) => {
          if (!r.ok) throw new Error(`manifest.json HTTP ${r.status}`);
          return r.json();
        }),
        fetch(`${this.basePath}/nodes.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
        fetchGzipJson(`${this.basePath}/nav-bounds.json.gz`).catch(() => ({})),
        fetch(`${this.basePath}/room-defaults.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${this.basePath}/cascade-spawns.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      this.manifest = manifest;
      this.nodes = nodes || {};
      this.navBounds = navBounds || {};
      this.roomDefaults = roomDefaults;
      this.cascadeSpawns = cascadeSpawns;
    })().catch((err) => {
      this._initPromise = null;
      throw err;
    });
    return this._initPromise;
  }

  /**
   * Resolves a Star Chart node ID (e.g. "SolNode232") into `{ name, planet }` or null.
   */
  getNodeInfo(nodeId) {
    if (!nodeId || !own(this.nodes, nodeId)) return null;
    return this.nodes[nodeId] || null;
  }

  /**
   * Normalizes a prefab path and follows manifest.navAliases for variant .level tiles
   * (e.g. seasonal 1999 variants, DeadEnd/Defense/Quest/Archon/Cascade caps) that inherit
   * their navmesh from a shared base room.
   */
  resolveNavPrefab(prefab) {
    if (!prefab) return null;
    const clean = prefab.endsWith(".level") ? prefab.slice(0, -6) : prefab;
    const aliases = this.manifest?.navAliases;
    return own(aliases, clean) ? aliases[clean] : clean;
  }

  getNavBounds(prefab) {
    const target = this.resolveNavPrefab(prefab);
    if (!target || !own(this.navBounds, target)) return null;
    return this.navBounds[target] || null;
  }

  async loadRegion(region) {
    await this.init();
    const regions = this.manifest.regions;
    const fname = own(regions, region) ? regions[region] : null;
    if (!fname) return null;

    let entry = this.regionCache.get(region);
    if (!entry) {
      entry = fetchGzipJson(`${this.basePath}/levels/${fname}`).then(
        (data) => {
          this.regionCache.set(region, data);
          return data;
        },
        (err) => {
          this.regionCache.delete(region);
          throw err;
        }
      );
      this.regionCache.set(region, entry);
    }
    return entry;
  }

  /**
   * Decodes and spatially solves a run (`{ region, levelPath, code }`), caching the result.
   */
  async resolveRun(run) {
    const cacheKey = `${run.levelPath}/${run.code}`;
    if (this.spatialCache.has(cacheKey)) {
      return this.spatialCache.get(cacheKey);
    }

    const regionMap = await this.loadRegion(run.region);
    if (!regionMap) {
      return { error: `Unknown tileset region: ${run.region}` };
    }

    const levelDef = own(regionMap, run.levelPath) ? regionMap[run.levelPath] : null;
    if (!levelDef) {
      return { error: `Level definition not found: ${run.levelPath}` };
    }

    const decodedRes = decodeLpCode(run.code, run.levelPath, levelDef);
    if (decodedRes.error) return decodedRes;

    const spatialRes = solveSpatialLayout(
      decodedRes.layout,
      levelDef,
      (pf) => this.getNavBounds(pf)
    );
    if (spatialRes.error) return spatialRes;

    const result = { spatial: spatialRes.spatial };
    this.spatialCache.set(cacheKey, result);
    return result;
  }

  /**
   * Determines which nav pack owns a given tile prefab (after resolving navAliases).
   */
  packKeyForPrefab(prefab) {
    if (!prefab || !this.manifest) return null;
    const target = this.resolveNavPrefab(prefab);
    if (!target) return null;
    const parts = target.replace(/^\/+/, "").split("/");
    const prefix = parts.length >= 3 ? parts.slice(0, 3).join("/") : target;
    const prefixes = this.manifest.navPrefixes;
    return own(prefixes, prefix) ? prefixes[prefix] : null;
  }

  async loadNavPack(packKey) {
    await this.init();
    const navPacks = this.manifest.navPacks;
    const fname = own(navPacks, packKey) ? navPacks[packKey] : null;
    if (!fname) return null;

    let entry = this.navPackCache.get(packKey);
    if (!entry) {
      entry = fetchGzipJson(`${this.basePath}/nav/${fname}`).then(
        (data) => {
          this.navPackCache.set(packKey, data);
          return data;
        },
        (err) => {
          this.navPackCache.delete(packKey);
          throw err;
        }
      );
      this.navPackCache.set(packKey, entry);
    }
    return entry;
  }

  /**
   * Lazily fetches only the navmesh packs required for the prefabs in a spatial layout.
   * Returns a Map<prefab, ExpandedNavmesh> keyed by the room/cap's own prefab path.
   */
  async loadNavmeshesForSpatial(spatial) {
    await this.init();
    const wantedPrefabs = new Set();
    for (const r of spatial.rooms) {
      if (r.prefab) wantedPrefabs.add(r.prefab);
    }
    for (const c of spatial.caps) {
      if (c.prefab && !c.inaccessible) wantedPrefabs.add(c.prefab);
    }

    const neededPacks = new Set();
    for (const pf of wantedPrefabs) {
      const target = this.resolveNavPrefab(pf);
      if (!target || this.navExpanded.has(target)) continue;
      const pk = this.packKeyForPrefab(target);
      if (pk) neededPacks.add(pk);
    }

    if (neededPacks.size > 0) {
      await Promise.allSettled(
        Array.from(neededPacks).map(async (pk) => {
          const pack = await this.loadNavPack(pk);
          if (!pack) return;
          for (const pf of wantedPrefabs) {
            const target = this.resolveNavPrefab(pf);
            if (target && !this.navExpanded.has(target) && own(pack, target)) {
              this.navExpanded.set(target, expandNavmesh(pack[target]));
            }
          }
        })
      );
    }

    const result = new Map();
    for (const pf of wantedPrefabs) {
      const target = this.resolveNavPrefab(pf);
      const nav = (target && this.navExpanded.get(target)) || null;
      if (nav) result.set(pf, nav);
    }
    return result;
  }
}
