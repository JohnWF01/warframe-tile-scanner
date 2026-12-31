/**
 * Lazy static data loader for region level pools, tileset navmesh packs,
 * navmesh bounding boxes, Star Chart node names, and default room callouts.
 * Uses native DecompressionStream('gzip') so .json.gz packs work identically
 * on GitHub Pages, local python -m http.server, and Node.js.
 */

import { decodeLpCode, solveSpatialLayout } from "./lp-decoder.js";

const MAX_SPATIAL_CACHE = 32;
const DATA_CACHE_NAME = "wf-tile-scanner-data-v1";

let _dataCacheApi = null;
let _dataCachePromise = null;
const _revalidatedByCache = new WeakMap();

async function openDataCache() {
  const api = typeof caches !== "undefined" && caches && typeof caches.open === "function"
    ? caches
    : null;
  if (!api) return null;
  if (api !== _dataCacheApi) {
    _dataCacheApi = api;
    _dataCachePromise = api.open(DATA_CACHE_NAME).catch(() => null);
  }
  return _dataCachePromise;
}

async function decodeGzipResponse(res) {
  if (!res.body || typeof DecompressionStream === "undefined") {
    throw new Error("Browser lacks DecompressionStream support");
  }
  const stream = res.body.pipeThrough(new DecompressionStream("gzip"));
  const text = await new Response(stream).text();
  return JSON.parse(text);
}

function revalidateCachedGzip(cache, url, etag, lastMod) {
  let seen = _revalidatedByCache.get(cache);
  if (!seen) {
    seen = new Set();
    _revalidatedByCache.set(cache, seen);
  }
  if (seen.has(url)) return;
  seen.add(url);

  const headers = {};
  if (etag) headers["If-None-Match"] = etag;
  else if (lastMod) headers["If-Modified-Since"] = lastMod;

  Promise.resolve()
    .then(() => fetch(url, { cache: "no-cache", headers }))
    .then(async (res) => {
      if (!res || res.status === 304 || res.status !== 200 || !res.ok) return;
      const nextEtag = res.headers?.get?.("etag") || null;
      if (etag && nextEtag && nextEtag === etag) return;
      const clone = res.clone();
      // Validate gzip + JSON before overwriting a known-good disk cache entry
      await decodeGzipResponse(res);
      await cache.put(url, clone);
    })
    .catch(() => {});
}

const UNIFORM_SPAWN_REGIONS = Object.freeze({
  CivilianHubs: "CivilianHubs",
  DuviriMITW: "DuviriMITW",
  ErisMortem: "ErisMortem",
  LastWish: "LastWishDefense",
  MummyQuest: "GrineerSettlement",
  TauHighMoon: "TauHighMoon",
  TauPrologue: "TauPrologue",
  TheWarWithinRemaster: "TheWarWithinRemaster",
  Tutorial: "AwakeningRemaster",
  Zariman: "Zariman",
});

function own(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

/**
 * Predicts a nav pack guaranteed to be required by Room 0 (spawn) before the region
 * level pool finishes downloading. Strictly conservative: verified 0 false positives
 * across all static level definitions so prefetching never wastes bandwidth.
 * @param {{ region?: string, mission?: string, levelPath?: string }} run
 * @param {object} manifest
 * @returns {string | null}
 */
export function predictGuaranteedNavPack(run, manifest) {
  if (!run || !manifest || !own(manifest.regions, run.region)) return null;
  const region = run.region;
  const mission = run.mission || "";
  const levelPath = run.levelPath || "";
  let pack = null;

  if (own(UNIFORM_SPAWN_REGIONS, region)) {
    pack = UNIFORM_SPAWN_REGIONS[region];
  } else if (
    region === "Vania"
    && !levelPath.includes("/Quest/")
    && !levelPath.includes("/PlayableDemo/")
    && !mission.includes("Simulacrum")
  ) {
    pack = "1999";
  } else if (
    region === "EntratiLab"
    && !mission.includes("Prologue")
    && !mission.includes("Quest")
    && !mission.includes("SecretLab")
  ) {
    pack = "EntratiLab";
  } else if (region === "TauFornax" && !levelPath.includes("/Quest/")) {
    pack = "TauFornax";
  } else if (region === "Corpus") {
    if (mission.startsWith("CorpusGas")) pack = "CorpusGasCityRemaster";
    else if (mission.startsWith("CorpusIcePlanet")) pack = "CorpusIcePlanet";
    else if (mission.startsWith("CorpusOutpost")) pack = "Outpost";
    else if (mission.startsWith("CorpusShip")) pack = "CorpusShipRemastered";
  } else if (region === "Grineer") {
    if (mission.startsWith("GrineerAsteroid")) pack = "GrineerAsteroidRelight";
    else if (mission.startsWith("GrineerForest")) pack = "GrineerForestRemastered";
    else if (mission.startsWith("GrineerFortress")) pack = "GrineerFortress";
    else if (mission.startsWith("GrineerGalleon") && !mission.includes("Relight")) pack = "GrineerGalleon";
    else if (mission.startsWith("GrineerOceanDefense")) pack = "GrineerOceanRelight";
    else if (mission.startsWith("GrineerOcean")) pack = "GrineerOcean";
    else if (mission.startsWith("GrineerSettlement")) pack = "GrineerSettlement";
    else if (mission.startsWith("GrineerShipyards")) pack = "GrineerShipyards";
  } else if (region === "Orokin") {
    if (mission.startsWith("OrokinMoon")) pack = "OrokinMoon";
    else if (mission.startsWith("OrokinTowerDerelict") && !mission.includes("IcePortal")) pack = "OrokinDerelict";
    else if (mission.startsWith("OrokinTower") && !mission.startsWith("OrokinTowerDerelict")) pack = "Orokin";
  } else if (region === "Infestation") {
    if (mission.startsWith("InfestedCorpusShip")) pack = "InfestedCorpus";
    else if (mission.startsWith("InfestedMicroplanet")) pack = "InfestedMicroplanet";
    else if (mission.startsWith("InfestedOrokin")) pack = "InfestedOrokin";
  }

  return pack && own(manifest.navPacks, pack) ? pack : null;
}

/**
 * Fetches and decodes a gzip-compressed JSON file with persistent Cache API
 * stale-while-revalidate (instant disk reads on repeat sessions, background ETag/304 refresh).
 * @param {string} url
 * @param {{ bypassCache?: boolean }} [options]
 */
async function fetchGzipJson(url, { bypassCache = false } = {}) {
  const cache = await openDataCache();
  if (cache && !bypassCache) {
    try {
      const cached = await cache.match(url);
      if (cached && cached.ok) {
        const etag = cached.headers?.get?.("etag") || null;
        const lastMod = cached.headers?.get?.("last-modified") || null;
        try {
          const data = await decodeGzipResponse(cached);
          revalidateCachedGzip(cache, url, etag, lastMod);
          return data;
        } catch {
          cache.delete(url).catch(() => {});
        }
      }
    } catch {
      // Fall through to network fetch
    }
  }

  const res = await fetch(url, bypassCache ? { cache: "no-cache" } : undefined);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url} (${res.status})`);
  }
  const clone = cache && res.status === 200 && typeof res.clone === "function" ? res.clone() : null;
  const data = await decodeGzipResponse(res);
  if (cache && clone) {
    cache.put(url, clone).catch(() => {});
  }
  return data;
}

export class StaticMapStore {
  /** @param {string} basePath */
  constructor(basePath = "./data") {
    this.basePath = basePath.replace(/\/+$/, "");
    this.manifest = null;
    this._initPromise = null;
    this.nodes = {};
    this.navBounds = {};
    this._hasNavBounds = false;
    this.roomDefaults = null;
    this.cascadeSpawns = null;

    /** @type {Map<string, Promise<object> | object>} */
    this.regionCache = new Map();
    /** @type {Map<string, Promise<object> | object>} */
    this.navPackCache = new Map();
    /** @type {Set<string>} Confirmed-absent targets from successfully loaded nav packs */
    this.navAbsent = new Set();
    /** @type {Map<string, object>} Bounded LRU cache of solved spatial layouts */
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
        fetchGzipJson(`${this.basePath}/nav-bounds.json.gz`).catch(() => null),
        fetch(`${this.basePath}/room-defaults.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${this.basePath}/cascade-spawns.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      this.manifest = manifest;
      this.nodes = nodes || {};
      this._hasNavBounds = Boolean(navBounds && typeof navBounds === "object" && Object.keys(navBounds).length > 0);
      this.navBounds = this._hasNavBounds ? navBounds : {};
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

  /**
   * Kicks off a guaranteed-needed nav pack download in parallel with loadRegion().
   * Safe no-op if manifest is not loaded yet, pack is already cached/in-flight, or unknown.
   */
  prefetchNavForRun(run) {
    if (!this.manifest) return null;
    const pk = predictGuaranteedNavPack(run, this.manifest);
    if (!pk) return null;
    if (!this.navPackCache.has(pk)) {
      this.loadNavPack(pk).catch(() => {});
    }
    return pk;
  }

  async loadRegion(region, { bypassCache = false } = {}) {
    await this.init();
    const regions = this.manifest.regions;
    const fname = own(regions, region) ? regions[region] : null;
    if (!fname) return null;

    let entry = bypassCache ? null : this.regionCache.get(region);
    if (!entry) {
      entry = fetchGzipJson(`${this.basePath}/levels/${fname}`, { bypassCache }).then(
        (data) => {
          this.regionCache.set(region, data);
          return data;
        },
        (err) => {
          if (this.regionCache.get(region) === entry) this.regionCache.delete(region);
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
      const hit = this.spatialCache.get(cacheKey);
      this.spatialCache.delete(cacheKey);
      this.spatialCache.set(cacheKey, hit);
      return hit;
    }

    let regionMap = await this.loadRegion(run.region);
    if (!regionMap) {
      return { error: `Unknown tileset region: ${run.region}` };
    }

    let levelDef = own(regionMap, run.levelPath) ? regionMap[run.levelPath] : null;
    if (!levelDef && typeof caches !== "undefined") {
      try {
        regionMap = await this.loadRegion(run.region, { bypassCache: true });
        levelDef = regionMap && own(regionMap, run.levelPath) ? regionMap[run.levelPath] : null;
      } catch {
        // Keep original not-found error if refresh fails offline
      }
    }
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
    if (this.spatialCache.size >= MAX_SPATIAL_CACHE) {
      const oldest = this.spatialCache.keys().next().value;
      if (oldest !== undefined) this.spatialCache.delete(oldest);
    }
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

  _collectWantedPrefabs(spatial, includeCaps) {
    const wanted = new Set();
    if (!spatial) return wanted;
    for (const r of spatial.rooms) {
      if (r.prefab) wanted.add(r.prefab);
    }
    if (includeCaps) {
      for (const c of spatial.caps) {
        if (c.prefab && !c.inaccessible) wanted.add(c.prefab);
      }
    }
    return wanted;
  }

  /**
   * Synchronously returns a Map<prefab, RawNavmesh> if every required nav pack for this
   * layout is already resolved in memory; returns null if any pack must still be fetched.
   */
  peekNavmeshesForSpatial(spatial, { includeCaps = true } = {}) {
    if (!this.manifest || !spatial) return null;
    const wantedPrefabs = this._collectWantedPrefabs(spatial, includeCaps);
    const result = new Map();

    for (const pf of wantedPrefabs) {
      const target = this.resolveNavPrefab(pf);
      if (!target) continue;
      if (this._hasNavBounds && !own(this.navBounds, target)) continue;
      if (this.navAbsent.has(target)) continue;

      const pk = this.packKeyForPrefab(target);
      if (!pk) continue;
      const pack = this.navPackCache.get(pk);
      if (!pack || typeof pack.then === "function") return null;

      if (own(pack, target)) {
        result.set(pf, pack[target]);
      } else {
        this.navAbsent.add(target);
      }
    }
    return result;
  }

  /**
   * Lazily fetches only the navmesh packs required for the prefabs in a spatial layout.
   * Returns a Map<prefab, RawNavmesh> keyed by the room/cap's own prefab path.
   */
  async loadNavmeshesForSpatial(spatial, { includeCaps = true, onProgress = null, onPackError = null } = {}) {
    await this.init();
    const wantedPrefabs = this._collectWantedPrefabs(spatial, includeCaps);
    const result = new Map();
    const neededByPack = new Map();

    for (const pf of wantedPrefabs) {
      const target = this.resolveNavPrefab(pf);
      if (!target) continue;
      if (this._hasNavBounds && !own(this.navBounds, target)) continue;
      if (this.navAbsent.has(target)) continue;

      const pk = this.packKeyForPrefab(target);
      if (!pk) continue;
      const cached = this.navPackCache.get(pk);
      if (cached && typeof cached.then !== "function") {
        if (own(cached, target)) {
          result.set(pf, cached[target]);
        } else {
          this.navAbsent.add(target);
        }
        continue;
      }
      let list = neededByPack.get(pk);
      if (!list) {
        list = [];
        neededByPack.set(pk, list);
      }
      list.push([pf, target]);
    }

    if (neededByPack.size > 0) {
      if (result.size > 0 && typeof onProgress === "function") {
        onProgress(new Map(result));
      }
      const failedPacks = [];
      const tasks = Array.from(neededByPack.entries()).map(async ([pk, entries]) => {
        try {
          const pack = await this.loadNavPack(pk);
          if (!pack) return;
          let added = 0;
          for (const [pf, target] of entries) {
            if (own(pack, target)) {
              result.set(pf, pack[target]);
              added++;
            } else {
              this.navAbsent.add(target);
            }
          }
          if (added > 0 && typeof onProgress === "function") {
            onProgress(new Map(result));
          }
        } catch (err) {
          failedPacks.push(pk);
          if (typeof console !== "undefined" && console.warn) {
            console.warn(`[data-store] Failed to load nav pack ${pk}:`, err?.message || err);
          }
        }
      });
      await Promise.all(tasks);
      if (failedPacks.length > 0 && typeof onPackError === "function") {
        onPackError(failedPacks);
      }
    }

    return result;
  }
}
