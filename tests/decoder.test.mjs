import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  encodeShareHash,
  extractLayoutEntry,
  extractNodeId,
  parseDirectLpInput,
  parseLogFile,
  parseLogText,
  parseShareHash,
} from "../src/log-parser.js";
import { decodeCustomBase64, decodeLpCode, solveSpatialLayout, computeMainPath } from "../src/lp-decoder.js";
import { predictGuaranteedNavPack, StaticMapStore } from "../src/data-store.js";
import { hexToRgba, RoomLabelStore } from "../src/room-labels.js";
import { buildOrthoViewProjectionMatrix, buildWorldMesh, computeCameraBasis, MapCanvasRenderer, projectPoint3D, wrapAngleDelta } from "../src/renderer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");

function readGzJson(filePath) {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf8"));
}

test("extractNodeId & extractLayoutEntry parse EE.log lines cleanly", () => {
  const nodeLine = "142.100 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)";
  assert.equal(extractNodeId(nodeLine), "SolNode232");

  const lpLine = "143.250 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/ABC123def.lp";
  const parsed = extractLayoutEntry(lpLine);
  assert.deepEqual(parsed, {
    fullPath: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/ABC123def.lp",
    levelPath: "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival",
    region: "Zariman",
    mission: "ZarimanDirectionalSurvival",
    code: "ABC123def",
  });

  // Ignores PlayerShip
  assert.equal(
    extractLayoutEntry("10.000 Sys [Info]: /Lotus/Levels/Proc/PlayerShip/Liset/ABC.lp"),
    null
  );
});

test("parseLogFile streams chunked Blob identically to parseLogText", async () => {
  const sample = [
    "10.100 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)",
    "11.200 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/TestCodeOne.lp",
    "11.201 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/TestCodeOne.lp",
    "50.000 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinTowerDarkSector/TestCodeNoNode.lp",
    "95.500 Sys [Info]: launching level for SolNode100 (/Lotus/Levels/Proc/Grineer/GrineerGalleonSurvival)",
    "96.000 Sys [Info]: /Lotus/Levels/Proc/Grineer/GrineerGalleonSurvival/TestCodeTwo.lp",
  ].join("\r\n");

  const syncRes = parseLogText(sample);
  const asyncRes = await parseLogFile(new Blob([sample]));
  assert.equal(syncRes.runs.length, 3);
  assert.deepEqual(asyncRes.runs, syncRes.runs);
  assert.equal(syncRes.runs[0].nodeId, "SolNode232");
  assert.equal(syncRes.runs[1].nodeId, "");
  assert.equal(syncRes.runs[2].nodeId, "SolNode100");
});

test("decodeCustomBase64 handles unpadded Warframe alphabet", () => {
  const bytes = decodeCustomBase64("AB+-");
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.length, 3);
  assert.equal(decodeCustomBase64("A"), null);
  assert.equal(decodeCustomBase64("A!BC"), null);
});

test("RoomLabelStore supports Cascade callout defaults, local overrides, and JSON export/import", () => {
  const defaults = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "room-defaults.json"), "utf8"));
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
  };

  const store = new RoomLabelStore(defaults, fakeStorage);
  const lp = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival";

  const hangar = store.getRoomInfo(lp, "IntShuttleBay");
  assert.equal(hangar.callout, "Hangar");
  assert.equal(hangar.exos, 5);
  assert.equal(hangar.isCustomized, false);

  // Override default room & name/color an unnamed room
  store.setRoomOverride(lp, "IntShuttleBay", { callout: "Big Hangar", color: "#22C55E" });
  store.setRoomOverride("/Lotus/Levels/Proc/Grineer/GrineerGalleonSurvival", "GrnIntBigRoom", {
    callout: "Main Arena",
    color: "#f43f5e",
  });

  const updated = store.getRoomInfo(lp, "IntShuttleBay");
  assert.equal(updated.callout, "Big Hangar");
  assert.equal(updated.color, "#22c55e");
  assert.equal(updated.isCustomized, true);

  const customGrn = store.getRoomInfo("/Lotus/Levels/Proc/Grineer/GrineerGalleonSurvival", "GrnIntBigRoom");
  assert.equal(customGrn.callout, "Main Arena");
  assert.equal(customGrn.color, "#f43f5e");

  // Export -> Reset -> Import round-trip
  const exported = store.exportJson();
  store.resetAll();
  assert.equal(store.getRoomInfo(lp, "IntShuttleBay").callout, "Hangar");
  assert.equal(store.getRoomInfo(lp, "IntShuttleBay").color, null);
  const importedCount = store.importJson(exported, false);
  assert.equal(importedCount, 2);
  assert.equal(store.getRoomInfo(lp, "IntShuttleBay").callout, "Big Hangar");
  assert.equal(store.getRoomInfo(lp, "IntShuttleBay").color, "#22c55e");
});

test("packed static manifest & level/nav packs are valid and self-consistent", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "manifest.json"), "utf8"));
  assert.ok(manifest.levelCount > 500);
  assert.ok(manifest.navCount > 1000);
  assert.ok(manifest.regions.Zariman);

  const zariman = readGzJson(path.join(DATA_DIR, "levels", manifest.regions.Zariman));
  const cascade = zariman["/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival"];
  assert.ok(cascade);
  assert.ok(Array.isArray(cascade.pl) && cascade.pl[0].length > 0);
});

test("cascade-spawns.json supplies automatic Exo counts & points only on Cascade levels", () => {
  const defaults = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "room-defaults.json"), "utf8"));
  const cascadeSpawns = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "cascade-spawns.json"), "utf8"));
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
  };

  const store = new RoomLabelStore(defaults, fakeStorage, cascadeSpawns);
  const zarimanCascade = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival";
  const tauCasino = "/Lotus/Levels/Proc/TauFornax/CasinoToDocksCascade";
  const tauJunkyard = "/Lotus/Levels/Proc/TauFornax/JunkyardToDocksCascade";
  const tauSurvival = "/Lotus/Levels/Proc/TauFornax/CasinoToJunkyardSurvival";
  const zarimanExt = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalExterminate";

  // Zariman starter room gets automatic Exo count & points; connectors must NOT get automatic Exos
  const hangar = store.getRoomInfo(zarimanCascade, "IntShuttleBay", "/Lotus/Levels/Zariman/IntShuttleBay", "I");
  assert.equal(hangar.exos, 5);
  assert.equal(hangar.exoPoints.length, 5);
  assert.equal(hangar.hasAutoExos, true);

  const tanks = store.getRoomInfo(zarimanCascade, "ConNSJunction02TanksRoom", "/Lotus/Levels/Zariman/ConNSJunction02TanksRoom", "C");
  assert.equal(tanks, null);

  // Even if a room name matches a Cascade spawn entry, connector category ("C") is excluded from auto Exos
  const connGuard = store.getRoomInfo(tauCasino, "IntSkyGangway", "/Lotus/Levels/TauFornax/IntSkyGangway", "C");
  assert.equal(connGuard, null);

  // TauFornax Cascade tilesets automatically receive Exo counts & points
  const docks = store.getRoomInfo(tauCasino, "LandmarkDocks", "/Lotus/Levels/TauFornax/LandmarkDocks");
  assert.equal(docks.exos, 7);
  assert.equal(docks.exoPoints.length, 7);
  assert.equal(docks.isCustomized, false);

  const junkyard = store.getRoomInfo(tauJunkyard, "LandmarkJunkyard", "/Lotus/Levels/TauFornax/LandmarkJunkyard");
  assert.equal(junkyard.exos, 3);
  assert.equal(junkyard.exoPoints.length, 3);

  // Prefab fallback works when levelPath is a Cascade level
  const byPrefab = store.getRoomInfo(tauCasino, "AliasRoomName", "/Lotus/Levels/TauFornax/IntSkyGangway");
  assert.equal(byPrefab.exos, 3);
  assert.equal(byPrefab.exoPoints.length, 3);

  // Non-Cascade levels must NOT receive cascade-spawns.json data (even with matching room names/prefabs)
  const survRoom = store.getRoomInfo(tauSurvival, "IntSkyGangway", "/Lotus/Levels/TauFornax/IntSkyGangway");
  assert.equal(survRoom, null);

  const extHangar = store.getRoomInfo(zarimanExt, "IntShuttleBay", "/Lotus/Levels/Zariman/IntShuttleBay");
  assert.equal(extHangar.callout, "Hangar"); // region sibling callout still works
  assert.equal(extHangar.exos, null);        // Exolizer count does NOT leak onto Exterminate
  assert.equal(extHangar.exoPoints, null);

  // Custom callout overrides keep automatic Exo counts intact from data
  store.setRoomOverride(tauCasino, "LandmarkDocks", { callout: "Docks" });
  assert.equal(store.overrides[tauCasino].LandmarkDocks.exos, undefined);
  assert.equal(store.getRoomInfo(tauCasino, "LandmarkDocks").callout, "Docks");
  assert.equal(store.getRoomInfo(tauCasino, "LandmarkDocks").exos, 7);

  // Reset restores default callout while retaining automatic Exo count
  store.resetRoom(tauCasino, "LandmarkDocks");
  assert.equal(store.getRoomInfo(tauCasino, "LandmarkDocks").callout, "");
  assert.equal(store.getRoomInfo(tauCasino, "LandmarkDocks").exos, 7);
  assert.equal(store.getRoomInfo(tauCasino, "LandmarkDocks").isCustomized, false);

  // End-to-end summarizeLayout check on real decoded layouts
  const summary = store.summarizeLayout({
    levelPath: tauCasino,
    mission: "CasinoToDocksCascade",
    rooms: [
      { idx: 0, cat: "O", name: "LandmarkCasino", prefab: "/Lotus/Levels/TauFornax/LandmarkCasino" },
      { idx: 1, cat: "I", name: "IntSkyGangway", prefab: "/Lotus/Levels/TauFornax/IntSkyGangway" },
      { idx: 2, cat: "O", name: "LandmarkDocks", prefab: "/Lotus/Levels/TauFornax/LandmarkDocks" },
    ],
    caps: [],
    mainPathOrder: [0, 1, 2],
  });
  assert.equal(summary.totalExos, 13);
  assert.equal(summary.hasExoSpawns, true);
  assert.equal(summary.exoSpawnCount, 13);
  assert.equal(summary.isCascadeLevel, true);
});

test("cascade-spawns.json obeys allowedCategories allowlist (zero connectors/links/caps/spawn/extraction)", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "manifest.json"), "utf8"));
  const cascadeSpawns = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "cascade-spawns.json"), "utf8"));
  const defaults = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "room-defaults.json"), "utf8"));
  const navBounds = readGzJson(path.join(DATA_DIR, "nav-bounds.json.gz"));

  const catNames = ["S", "O", "B", "I", "E", "C", "D", "L", "F", "Eg", "Bg", "Og", "Lg", "P", "Sb", "Cm"];

  // 1. Cross-check every room in cascade-spawns.json against the packed level pools
  for (const [levelPath, rooms] of Object.entries(cascadeSpawns.levels)) {
    const allowedCats = cascadeSpawns.allowedCategories?.[levelPath];
    assert.ok(Array.isArray(allowedCats) && allowedCats.length > 0, `Missing allowedCategories for ${levelPath}`);
    for (const forbidden of ["C", "L", "Lg", "P", "S", "E"]) {
      assert.ok(!allowedCats.includes(forbidden), `Forbidden category ${forbidden} in allowedCategories for ${levelPath}`);
    }

    const region = levelPath.split("/")[4];
    const regionData = readGzJson(path.join(DATA_DIR, "levels", manifest.regions[region]));
    const levelDef = regionData[levelPath];
    assert.ok(levelDef, `Missing level definition for ${levelPath}`);

    const allowedRoomNames = new Set();
    for (let pi = 0; pi < levelDef.pl.length; pi++) {
      if (!allowedCats.includes(catNames[pi])) continue;
      for (const it of levelDef.pl[pi]) allowedRoomNames.add(it.s);
    }

    for (const roomName of Object.keys(rooms)) {
      assert.ok(
        allowedRoomNames.has(roomName),
        `Room ${roomName} in cascade-spawns.json (${levelPath}) is not in allowed category pools [${allowedCats.join(",")}]`
      );
    }
  }

  // 2. Regression test on real Zariman Cascade layout containing ConNSJunction02TanksRoom (connector)
  const zarimanData = readGzJson(path.join(DATA_DIR, "levels", manifest.regions.Zariman));
  const lp = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival";
  const lvl = zarimanData[lp];
  const dec = decodeLpCode("LHIY24AVdiCs6FQZsHnMRFgZUAyIQABAAAQBAA", lp, lvl);
  assert.ok(dec.layout, `Decode failed: ${dec.error}`);
  const sp = solveSpatialLayout(dec.layout, lvl, (pf) => navBounds[pf] || null);
  assert.ok(sp.spatial, `Spatial solve failed: ${sp.error}`);

  const store = new RoomLabelStore(defaults, null, cascadeSpawns);
  const sum = store.summarizeLayout(sp.spatial);
  assert.equal(sum.totalExos, 10);

  const tanksIdx = sp.spatial.rooms.findIndex((r) => r.name === "ConNSJunction02TanksRoom");
  assert.ok(tanksIdx >= 0, "Expected ConNSJunction02TanksRoom connector in regression layout");
  assert.equal(sp.spatial.rooms[tanksIdx].cat, "C");
  assert.equal(sum.roomInfos[tanksIdx], null);

  // 3. Runtime allowlist blocks disallowed categories (C/L/Lg/P/S/E) even if a room name matches
  for (const disallowedCat of ["C", "L", "Lg", "P", "S", "E"]) {
    assert.equal(store.getRoomSpawnData(lp, "IntShuttleBay", "/Lotus/Levels/Zariman/IntShuttleBay", disallowedCat), null);
  }
});

test("manifest.navAliases resolves inherited variant room navmeshes to packed base rooms", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "manifest.json"), "utf8"));
  const navBounds = readGzJson(path.join(DATA_DIR, "nav-bounds.json.gz"));
  assert.ok(manifest.navAliases && Object.keys(manifest.navAliases).length >= 200);

  const expectedSamples = [
    ["/Lotus/Levels/TauFornax/CapRoomSkyCradleCascade", "/Lotus/Levels/TauFornax/CapRoomSkyCradle"],
    ["/Lotus/Levels/EntratiLab/CapRoomNarrow01DeadEnd", "/Lotus/Levels/EntratiLab/CapRoomNarrow01"],
    ["/Lotus/Levels/CorpusShipRemastered/SpawnDefenseWindow", "/Lotus/Levels/CorpusShipRemastered/CapLargeWindow"],
    ["/Lotus/Levels/CorpusShipRemastered/DeadEndDefenseShrine", "/Lotus/Levels/CorpusShipRemastered/CapLargeShrine"],
    ["/Lotus/Levels/1999/CapAlleyAlcoveWinterSnow", "/Lotus/Levels/1999/CapAlleyAlcove"],
  ];

  for (const [variant, base] of expectedSamples) {
    assert.equal(manifest.navAliases[variant], base);
    assert.ok(Array.isArray(navBounds[base]) && navBounds[base].length === 4, `Missing navBounds for alias target ${base}`);
  }
});

test("3D camera basis is orthonormal across full -90..+90 pitch and 360 yaw", () => {
  const yaws = [0, 35, 90, 145, 180, 270, -45, 415];
  const pitches = [-90, -60, -20, 0, 20, 46, 89, 90];

  for (const y of yaws) {
    for (const p of pitches) {
      const b = computeCameraBasis(y, p);
      const lenR = Math.hypot(b.rx, b.ry, b.rz);
      const lenU = Math.hypot(b.ux, b.uy, b.uz);
      const lenF = Math.hypot(b.fx, b.fy, b.fz);
      assert.ok(Math.abs(lenR - 1) < 1e-9, `right not unit at (${y},${p})`);
      assert.ok(Math.abs(lenU - 1) < 1e-9, `up not unit at (${y},${p})`);
      assert.ok(Math.abs(lenF - 1) < 1e-9, `camFwd not unit at (${y},${p})`);

      const dotRU = b.rx * b.ux + b.ry * b.uy + b.rz * b.uz;
      const dotRF = b.rx * b.fx + b.ry * b.fy + b.rz * b.fz;
      const dotUF = b.ux * b.fx + b.uy * b.fy + b.uz * b.fz;
      assert.ok(Math.abs(dotRU) < 1e-9, `right·up != 0 at (${y},${p}): ${dotRU}`);
      assert.ok(Math.abs(dotRF) < 1e-9, `right·fwd != 0 at (${y},${p}): ${dotRF}`);
      assert.ok(Math.abs(dotUF) < 1e-9, `up·fwd != 0 at (${y},${p}): ${dotUF}`);
    }
  }

  // Shortest-path angle wrap checks
  assert.equal(wrapAngleDelta(350, 10), 20);
  assert.equal(wrapAngleDelta(10, 350), -20);
  assert.equal(wrapAngleDelta(0, 180), 180);
});

test("WebGL 3D Orthographic View-Projection matrix preserves scale, orders depth, and is invariant along view ray", () => {
  const target = [10, 5, -20];
  const w = 1000, h = 600;
  const zoom = 2.5; // pixels per meter
  const vp = buildOrthoViewProjectionMatrix(target, 0, 0, zoom, w, h);

  // Target itself projects to exact viewport center at ndcZ == 0
  const center = projectPoint3D(target[0], target[1], target[2], vp.mvp, w, h);
  assert.ok(Math.abs(center[0] - w * 0.5) < 1e-4, `center X off: ${center[0]}`);
  assert.ok(Math.abs(center[1] - h * 0.5) < 1e-4, `center Y off: ${center[1]}`);
  assert.ok(Math.abs(center[3]) < 1e-6, `center ndcZ off: ${center[3]}`);

  // +10m in X shifts exactly +25px right, +10m in Y shifts exactly -25px up
  const rightUp = projectPoint3D(20, 15, -20, vp.mvp, w, h);
  assert.ok(Math.abs((rightUp[0] - w * 0.5) - 25) < 1e-4, "+X screen scale mismatch");
  assert.ok(Math.abs((h * 0.5 - rightUp[1]) - 25) < 1e-4, "+Y screen scale mismatch");

  // Parallel orthographic projection: closer point (-Z) has smaller ndcZ but IDENTICAL screen X/Y
  const nearPt = projectPoint3D(20, 15, -60, vp.mvp, w, h);
  const farPt = projectPoint3D(20, 15, 20, vp.mvp, w, h);
  assert.ok(nearPt[3] < center[3] && farPt[3] > center[3], "closer point must have smaller ndcZ");
  assert.ok(Math.abs(nearPt[0] - farPt[0]) < 1e-4, "ortho screen X must be depth-invariant");
  assert.ok(Math.abs(nearPt[1] - farPt[1]) < 1e-4, "ortho screen Y must be depth-invariant");

  // Shifting target along viewDir (auto-pivot recenter) moves 0.000px on screen!
  const vpShifted = buildOrthoViewProjectionMatrix(
    [target[0] + vp.viewDir[0] * 75, target[1] + vp.viewDir[1] * 75, target[2] + vp.viewDir[2] * 75],
    0, 0, zoom, w, h
  );
  const pBefore = projectPoint3D(20, 15, -60, vp.mvp, w, h);
  const pAfter = projectPoint3D(20, 15, -60, vpShifted.mvp, w, h);
  assert.ok(Math.abs(pBefore[0] - pAfter[0]) < 1e-4, "view-ray pivot shift moved X");
  assert.ok(Math.abs(pBefore[1] - pAfter[1]) < 1e-4, "view-ray pivot shift moved Y");
});

test("log-parser handles nested .lp paths, ignores [Warning] lines, and clears stale nodes on Orbiter/non-Proc launches", () => {
  const log = [
    "10.000 Sys [Info]: launching level for SolNode228 (/Lotus/Levels/Proc/TheNewWar/PartOne/PostWarEidolonLandscape)",
    "11.000 Sys [Info]: /Lotus/Levels/Proc/TheNewWar/PartOne/PostWarEidolonLandscape/S0nAEk1JbXiggCBBgA.lp",
    "12.000 Sys [Warning]: Ignoring dep to transient type: /Lotus/Levels/Proc/Orokin/OrokinTowerDarkSector/SpuriousWarn.lp from /Regions/X",
    "15.000 Sys [Info]: /Lotus/Levels/Proc/PlayerShip/Liset/OrbiterCode1234.lp",
    "20.000 Sys [Info]: /Lotus/Levels/Proc/TheNewWar/PartOne/PostWarEidolonLandscape/SecondLoadNoLaunch.lp",
    "25.000 Net [Info]: launching level for ClanNode21 (/Lotus/Levels/Proc/Corpus/CorpusShip.lp)",
    "26.000 Sys [Info]: /Lotus/Levels/Proc/Corpus/CorpusShip/CorpCode1234.lp",
    "30.000 Sys [Info]: launching level for SolNode802 (/Lotus/Levels/DarkSectors/DarkSectorSpawn.level)",
    "31.000 Sys [Info]: /Lotus/Levels/Proc/Corpus/CorpusShip/AfterNonProcLaunch.lp",
  ].join("\r\n");

  const { runs } = parseLogText(log);
  assert.equal(runs.length, 4);
  assert.equal(runs[0].nodeId, "SolNode228");
  assert.equal(runs[0].region, "TheNewWar");
  assert.equal(runs[0].mission, "PostWarEidolonLandscape");
  assert.equal(runs[0].levelPath, "/Lotus/Levels/Proc/TheNewWar/PartOne/PostWarEidolonLandscape");
  assert.equal(runs[1].nodeId, "", "PlayerShip must clear previous activeNode");
  assert.equal(runs[2].nodeId, "ClanNode21", ".lp suffix in launch line must normalize cleanly");
  assert.equal(runs[3].nodeId, "", "non-Proc launch must clear previous activeNode");
});

test("RoomLabelStore & StaticMapStore block prototype pollution and unsafe keys", () => {
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
  };
  const defaults = {
    tilesets: {
      "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival": {
        rooms: { SharedRoom: { callout: "Hangar" } },
      },
    },
  };
  const store = new RoomLabelStore(defaults, fakeStorage);

  // Prototype pollution attempts via importJson & setRoomOverride must be ignored
  store.importJson('{"tilesets":{"__proto__":{"rooms":{"pollutedProp":{"callout":"BAD"}}},"constructor":{"rooms":{"pollutedCtor":{"callout":"BAD"}}}}}', false);
  store.setRoomOverride("__proto__", "pollutedSet", { callout: "BAD" });
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedProp"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "pollutedSet"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(Object, "pollutedCtor"), false);

  // Non-boolean clearCallout ("false") must not wipe a valid callout
  store.importJson('{"tilesets":{"/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival":{"rooms":{"SharedRoom":{"callout":"Custom","clearCallout":"false"}}}}}', false);
  assert.equal(store.getRoomInfo("/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival", "SharedRoom")?.callout, "Custom");

  // Clearing a sibling-inherited callout persists clearCallout cleanly
  const siblingLp = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalExterminate";
  assert.equal(store.getRoomInfo(siblingLp, "SharedRoom")?.callout, "Custom");
  store.setRoomOverride(siblingLp, "SharedRoom", { callout: "" });
  assert.equal(store.getRoomInfo(siblingLp, "SharedRoom")?.callout, "");
  assert.equal(store.getRoomInfo(siblingLp, "SharedRoom")?.isCustomized, true);

  // hexToRgba supports 3-digit shorthand and rejects invalid hex
  assert.equal(hexToRgba("#abc", 0.5), "rgba(170, 187, 204, 0.5)");
  assert.equal(hexToRgba("#-1-2-3", 1), "rgba(148, 163, 184, 1)");

  // StaticMapStore rejects Object.prototype keys
  const mapStore = new StaticMapStore("./data");
  mapStore.nodes = { SolNode232: { name: "Tuvul Commons", planet: "Zariman" } };
  assert.equal(mapStore.getNodeInfo("toString"), null);
  assert.equal(mapStore.getNodeInfo("constructor"), null);
  assert.equal(mapStore.getNodeInfo("SolNode232")?.name, "Tuvul Commons");
});

test("solveSpatialLayout parses doorway width after /Portals/ segment and computes tilted yRange", () => {
  const idMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  // 90-degree X rotation maps local Y -> world Z and local Z -> -world Y
  const tiltedPortal = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 10, 1];
  const levelDef = {
    cl: 0,
    pl: Array.from({ length: 16 }, () => []),
  };
  levelDef.pl[0].push({
    s: "StartRoom",
    pf: "/Lotus/Levels/Test/StartRoom",
    bb: [-5, -2, -5, 0, 5, 2, 5],
    pt: [
      ["/Lotus/Levels/Guild/Portals/Portal9x3m", 0, tiltedPortal],
      ["/Lotus/Levels/Guild/Portals/Portal3x3mInaccessible", 0, idMat],
    ],
  });
  levelDef.pl[4].push({
    s: "EndRoom",
    pf: "/Lotus/Levels/Test/EndRoom",
    bb: [-4, -1, -20, 0, 4, 1, 20],
    pt: [["/Lotus/Levels/Guild/Portals/Portal9x3m", 0, idMat]],
  });
  levelDef.pl[13].push({ s: "Cap3x3", pf: "/Lotus/Levels/Test/Cap3x3", bb: null, pt: [] });

  const decoded = {
    levelPath: "/Lotus/Levels/Proc/Test/TestMission",
    rooms: [
      { idx: 0, pool: 0, cat: "S", name: "StartRoom", parentIdx: -1, parentPortal: -1, childPortal: -1 },
      { idx: 1, pool: 1, cat: "E", name: "EndRoom", parentIdx: 0, parentPortal: 0, childPortal: 0 },
    ],
    caps: [{ room: 0, portal: 1, cap: "Cap3x3" }],
    doors: [{ from: 0, to: 1, fitting: "NONE" }],
  };

  const solved = solveSpatialLayout(decoded, levelDef);
  assert.ok(!solved.error, solved.error);
  assert.equal(solved.spatial.doors[0].width, 9);
  assert.equal(solved.spatial.caps[0].width, 3);
  // Tilted EndRoom local Z [-20, 20] rotates into world Y [-20, 20] (not flat [-1, 1])
  const endY = solved.spatial.rooms[1].yRange;
  assert.ok(endY[1] - endY[0] > 35, `Expected tilted yRange span ~40, got ${JSON.stringify(endY)}`);
  // Tilted EndRoom local Y [-1, 1] rotates into world Z, so footprint must not collapse to zero depth
  assert.ok(solved.spatial.rooms[1].sizeM[1] >= 1.9, `Expected non-zero tilted Z footprint, got ${JSON.stringify(solved.spatial.rooms[1].sizeM)}`);
});

test("log-parser accepts suffixed node IDs, resets dedupe across Orbiter, strips BOM, and resists slash ReDoS", () => {
  const slashes = "/".repeat(30000);
  const t0 = performance.now();
  const log = [
    "\uFEFF10.500 Sys [Info]: launching level for SolNode177_EliteAlert (/Lotus/Levels/Proc/Grineer/GrineerGalleonDisruption)",
    "11.500 Sys [Info]: /Lotus/Levels/Proc/Grineer/GrineerGalleonDisruption/Aeg.lp",
    "15.000 Sys [Info]: /Lotus/Levels/Proc/PlayerShip/Liset/Orbiter1234.lp",
    "20.000 Sys [Info]: launching level for SolNode177_EliteAlert (/Lotus/Levels/Proc/Grineer/GrineerGalleonDisruption)",
    "21.000 Sys [Info]: /Lotus/Levels/Proc/Grineer/GrineerGalleonDisruption/Aeg.lp",
    `22.000 Sys [Info]: launching level for SolNode408_Hard (/Lotus/Levels/Proc/${slashes}x)`,
    "23.000 Sys [Info]: launching level for ClanNode2_Alert (/Lotus/Levels/Proc/Orokin/OrokinTowerDefense)",
    "24.000 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinTowerDefense/Bcd.lp",
  ].join("\n");
  const { runs } = parseLogText(log);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 500, `Expected linear launch-path trim without ReDoS, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(runs.length, 3);
  assert.equal(runs[0].nodeId, "SolNode177");
  assert.equal(runs[1].nodeId, "SolNode177", "Same layout after PlayerShip must emit a second run");
  assert.equal(runs[1].logTimeSec, 21);
  assert.equal(runs[2].nodeId, "ClanNode2");
});

test("RoomLabelStore preserves sibling defaults on color-only edits, supports clearColor, and supports partial patches", () => {
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
  };
  const defaults = {
    tilesets: {
      "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival": {
        rooms: { IntShuttleBay: { callout: "Hangar" } },
      },
    },
  };
  const store = new RoomLabelStore(defaults, fakeStorage);
  const surv = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival";
  const ext = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalExterminate";
  const corr = "/Lotus/Levels/Proc/Zariman/ZarimanCorruption";

  // Coloring an inherited-default room on a sibling mission keeps the inherited callout
  store.setRoomOverride(ext, "IntShuttleBay", { callout: "Hangar", color: "#ff0000" });
  assert.equal(store.getRoomInfo(ext, "IntShuttleBay")?.callout, "Hangar");
  assert.equal(store.getRoomInfo(ext, "IntShuttleBay")?.color, "#ff0000");

  // A third sibling mission still inherits BOTH the default callout and sibling color
  assert.equal(store.getRoomInfo(corr, "IntShuttleBay")?.callout, "Hangar");
  assert.equal(store.getRoomInfo(corr, "IntShuttleBay")?.color, "#ff0000");

  // Clicking Default color on the third sibling overrides inherited sibling color back to null
  store.setRoomOverride(corr, "IntShuttleBay", { callout: "Hangar", color: null });
  assert.equal(store.getRoomInfo(corr, "IntShuttleBay")?.color, null);
  assert.equal(store.getRoomInfo(corr, "IntShuttleBay")?.callout, "Hangar");

  // Clearing callout locally on Exterminate does not wipe callout on Survival or Corruption
  store.setRoomOverride(ext, "IntShuttleBay", { callout: "", color: "#ff0000" });
  assert.equal(store.getRoomInfo(ext, "IntShuttleBay")?.callout, "");
  assert.equal(store.getRoomInfo(surv, "IntShuttleBay")?.callout, "Hangar");
  assert.equal(store.getRoomInfo(corr, "IntShuttleBay")?.callout, "Hangar");

  // Partial patch updates only the provided field
  store.setRoomOverride(surv, "IntShuttleBay", { callout: "Bay" });
  store.setRoomOverride(surv, "IntShuttleBay", { color: "#22c55e" });
  assert.equal(store.getRoomInfo(surv, "IntShuttleBay")?.callout, "Bay");
  assert.equal(store.getRoomInfo(surv, "IntShuttleBay")?.color, "#22c55e");
});

test("computeMainPath finds nearest reachable extraction and decodeLpCode retries alternate fitting mode", () => {
  const { pathOrder } = computeMainPath([
    { idx: 0, cat: "S", parentIdx: -1 },
    { idx: 1, cat: "I", parentIdx: 0 },
    { idx: 2, cat: "E", parentIdx: -1 }, // disconnected first E
    { idx: 3, cat: "I", parentIdx: 1 },
    { idx: 4, cat: "E", parentIdx: 3 },
    { idx: 5, cat: "E", parentIdx: 1 }, // shorter reachable E
  ]);
  assert.deepEqual(pathOrder, [0, 1, 5]);

  const tauPack = readGzJson(path.join(DATA_DIR, "levels", "TauFornax.json.gz"));
  const levelPath = "/Lotus/Levels/Proc/TauFornax/CasinoToDocksNightWalk";
  const levelDef = tauPack[levelPath];
  assert.ok(levelDef, "Expected TauFornax CasinoToDocksNightWalk level definition");
  const decoded = decodeLpCode("BBwvGxEoTLEEMAnoAJHkehoHlEAIABAAIBA", levelPath, levelDef);
  assert.ok(!decoded.error, decoded.error);
  assert.equal(decoded.layout.rooms.length, 12);

  // GrineerGalleonRescue has 16 intro cinematics encoded in 4 bits (exact power-of-2 width)
  const grineerPack = readGzJson(path.join(DATA_DIR, "levels", "Grineer.json.gz"));
  const rescuePath = "/Lotus/Levels/Proc/Grineer/GrineerGalleonRescue";
  const rescueDec = decodeLpCode("coEIBFUrlXQSkywECJBBy2srkdFF8gAAQUIKEBlAgAIIAA", rescuePath, grineerPack[rescuePath]);
  assert.ok(!rescueDec.error, rescueDec.error);
  assert.equal(rescueDec.layout.rooms.length, 16);
});

test("parseLogFile latestOnly reverse scan matches full scan across tiny chunk boundaries, duplicates, Orbiter resets, and aborts", async () => {
  const sameRun = (a, b) => {
    assert.equal(a?.nodeId, b?.nodeId);
    assert.equal(a?.fullPath, b?.fullPath);
    assert.equal(a?.levelPath, b?.levelPath);
    assert.equal(a?.region, b?.region);
    assert.equal(a?.mission, b?.mission);
    assert.equal(a?.code, b?.code);
    assert.equal(a?.logTimeSec, b?.logTimeSec);
  };

  const cases = [
    // Normal launch + duplicate .lp (must preserve first timestamp of the duplicate)
    [
      "\uFEFF10.100 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)",
      "11.200 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/CodeOne1234.lp",
      "11.900 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/CodeOne1234.lp",
    ].join("\r\n"),
    // Orbiter reset between launch and subsequent .lp
    [
      "10.000 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)",
      "11.000 Sys [Info]: /Lotus/Levels/Proc/PlayerShip/Liset/Orbiter1234.lp",
      "12.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/AfterOrbiter1234.lp",
    ].join("\n"),
    // Mismatched launch levelPath before latest .lp
    [
      "10.000 Sys [Info]: launching level for SolNode100 (/Lotus/Levels/Proc/Grineer/GrineerGalleonSurvival)",
      "11.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Mismatch1234.lp",
    ].join("\n"),
    // Intervening different procedural level clears earlier active node
    [
      "10.000 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)",
      "11.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/First1234.lp",
      "12.000 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinTowerDefense/Other1234.lp",
      "13.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/Second1234.lp",
    ].join("\n"),
    // Oversized line (>65536 chars) followed by valid mission
    [
      "0.001 Sys [Info]: " + "X".repeat(70000),
      "20.000 Sys [Info]: launching level for SolNode177_EliteAlert (/Lotus/Levels/Proc/Corpus/CorpusShipCapture)",
      "21.500 Sys [Info]: /Lotus/Levels/Proc/Corpus/CorpusShipCapture/ValidAfterHugeLine.lp",
    ].join("\n"),
    // No runs at all (lineCount must still match exactly)
    "line1\nline2\nline3",
    // Exact MAX_LINE_CHARS (65536) with double-CR (\r\r\n) must be skipped consistently (length 65537 > 65536)
    [
      "10.000 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)" + " ".repeat(65536 - 105) + "\r\r",
      "11.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/DoubleCrCheck.lp",
    ].join("\n"),
    // BOM-only file
    "\uFEFF",
    // Empty file
    "",
  ];

  for (const sample of cases) {
    const truth = parseLogText(sample);
    const expectedLast = truth.runs.length > 0 ? truth.runs[truth.runs.length - 1] : null;
    const blob = new Blob([sample]);
    for (const chunkBytes of [29, 128, 4096]) {
      const fwd = await parseLogFile(blob, null, { chunkBytes });
      assert.deepEqual(fwd.runs, truth.runs);
      assert.equal(fwd.lineCount, truth.lineCount);

      const rev = await parseLogFile(blob, null, { latestOnly: true, chunkBytes });
      assert.equal(rev.runs.length, expectedLast ? 1 : 0);
      const actualLast = rev.runs.length > 0 ? rev.runs[0] : null;
      sameRun(actualLast, expectedLast);
      if (truth.runs.length === 0) {
        assert.equal(rev.lineCount, truth.lineCount);
      }
    }
  }

  // AbortSignal cancels scanning cleanly
  const bigFiller = new Blob(["filler line without markers\n".repeat(4000)]);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => parseLogFile(bigFiller, null, { latestOnly: true, signal: ac.signal }),
    (err) => err?.name === "AbortError"
  );

  const acMid = new AbortController();
  await assert.rejects(
    () => parseLogFile(bigFiller, () => acMid.abort(), { latestOnly: true, chunkBytes: 1024, signal: acMid.signal }),
    (err) => err?.name === "AbortError"
  );
});

test("log-parser parses client/host-migration prio lines, TauNode launches, exact reverse lineCount, and linear dotless scans", async () => {
  // 1. Client-side & host-migration FSM::LoadLevel prio lines (no bare .lp line)
  const clientLog = [
    "10.000 Sys [Info]: FSM::LoadLevel",
    "10.001 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinMoonSurvivalVoidEclipse/ClientCode1234.lp: 0, prio: 1, layer: 0, (0, 0, 0, 1), autonomous: 0",
    "11.500 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinMoonSurvivalVoidEclipse/ClientCode1234.lp(4294967295) finished loading resources, connect mode=0",
    // Host log that prints both bare .lp and prio line must deduplicate to a single run
    "20.000 Script [Info]: ThemedSquadOverlay.lua: Lobby::Host_StartMatch: launching level for TauNode155_Hard (/Lotus/Levels/Proc/TauHighMoon/HMFloraDefense)",
    "20.500 Sys [Info]: /Lotus/Levels/Proc/TauHighMoon/HMFloraDefense/HostTauCode5678.lp",
    "20.501 Sys [Info]: /Lotus/Levels/Proc/TauHighMoon/HMFloraDefense/HostTauCode5678.lp: 0, prio: 1, layer: 0, (0, 0, 0, 1), autonomous: 0",
    // Host migration to a new client prio-only layout
    "95.000 Sys [Info]: FSM::LoadLevel",
    "95.001 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/MigratedCode99.lp: 1, prio: 0, layer: 0, (-1, 0, 0, 1), autonomous: 1",
  ].join("\n") + "\n";

  const full = parseLogText(clientLog);
  assert.equal(full.runs.length, 3);
  assert.equal(full.runs[0].code, "ClientCode1234");
  assert.equal(full.runs[0].nodeId, "");
  assert.equal(full.runs[1].code, "HostTauCode5678");
  assert.equal(full.runs[1].nodeId, "TauNode155");
  assert.equal(full.runs[2].code, "MigratedCode99");
  assert.equal(full.runs[2].nodeId, "");

  // Reverse latestOnly scan parity across tiny chunk boundaries
  const rev = await parseLogFile(new Blob([clientLog]), null, { latestOnly: true, chunkBytes: 37 });
  assert.equal(rev.runs.length, 1);
  assert.equal(rev.runs[0].code, "MigratedCode99");
  assert.equal(rev.runs[0].fullPath, "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/MigratedCode99.lp");

  // Direct extractLayoutEntry also accepts pasted prio line and rejects finished-loading line
  assert.equal(
    extractLayoutEntry("10.001 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinMoonSurvivalVoidEclipse/ClientCode1234.lp: 0, prio: 1, layer: 0")?.code,
    "ClientCode1234"
  );
  assert.equal(
    extractLayoutEntry("11.500 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinMoonSurvivalVoidEclipse/ClientCode1234.lp(4294967295) finished loading resources"),
    null
  );

  // 2. parseLogFileReverse returns exact lineCount when scanning to byte 0 without early stop
  const fullReadLog = "filler line\n".repeat(50)
    + "51.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/OnlyRun1234.lp\n";
  const revFull = await parseLogFile(new Blob([fullReadLog]), null, { latestOnly: true, chunkBytes: 128 });
  assert.equal(revFull.runs.length, 1);
  assert.equal(revFull.lineCount, 51);

  // 3. Linear-time hasLpExt scan on repeated dotless /Lotus/Levels/Proc/ lines
  const dotless = "    levelOverride=/Lotus/Levels/Proc/Orokin/OrokinTowerDerelictCapture\n".repeat(6000);
  const t0 = performance.now();
  const dotlessRes = await parseLogFile(new Blob([dotless]), null, { latestOnly: true });
  const elapsedMs = performance.now() - t0;
  assert.equal(dotlessRes.runs.length, 0);
  assert.ok(elapsedMs < 250, `dotless scan took too long (${elapsedMs.toFixed(1)}ms)`);
});

test("decodeLpCode handles quest EOF exit fittings, zero-padded tails, pl[14] validation, and portal width variants", () => {
  const navBounds = readGzJson(path.join(DATA_DIR, "nav-bounds.json.gz"));
  const getNavBounds = (pf) => navBounds[pf] || null;
  const orokinPack = readGzJson(path.join(DATA_DIR, "levels", "Orokin.json.gz"));
  const grineerPack = readGzJson(path.join(DATA_DIR, "levels", "Grineer.json.gz"));
  const duviriPack = readGzJson(path.join(DATA_DIR, "levels", "Duviri.json.gz"));
  const entratiPack = readGzJson(path.join(DATA_DIR, "levels", "EntratiLab.json.gz"));

  // 1. Quest layouts omitting the final exit-edge fitting decode and solve cleanly
  const moonLp = "/Lotus/Levels/Proc/Orokin/Quests/MoonQuestOrokinPortalOutpost";
  const moonDec = decodeLpCode("AZGkhfHQBXAw8ORoUoRUgpsYc5jHA3I2kkiI", moonLp, orokinPack[moonLp]);
  assert.ok(moonDec.layout, `MoonQuest failed: ${moonDec.error}`);
  assert.equal(moonDec.layout.rooms.length, 16);
  assert.equal(moonDec.layout.doors.length, 15);
  assert.equal(moonDec.layout.doors[14].fitting, "NONE");
  assert.equal(solveSpatialLayout(moonDec.layout, orokinPack[moonLp], getNavBounds).spatial.rooms.length, 16);

  const fortLp = "/Lotus/Levels/Proc/Grineer/Quests/GrineerFortressIntroWarWithinQuest";
  const fortDec = decodeLpCode("AiYQzkmCGlWGlI-pm22wRIkg", fortLp, grineerPack[fortLp]);
  assert.ok(fortDec.layout, `WarWithin failed: ${fortDec.error}`);
  assert.equal(fortDec.layout.rooms.length, 11);
  assert.equal(fortDec.layout.doors.length, 10);
  assert.equal(solveSpatialLayout(fortDec.layout, grineerPack[fortLp], getNavBounds).spatial.rooms.length, 11);

  // 2. Duviri quest with extra all-zero trailing padding bytes decodes cleanly, while non-zero tail is rejected
  const duvLp = "/Lotus/Levels/Proc/Duviri/Quests/DuviriQuestM1Start";
  const duvDec = decodeLpCode("Z0cJRhUOMDCJTVWtTrnGBP4YayBwbLwjTjYYa4igAAAAAA", duvLp, duviriPack[duvLp]);
  assert.ok(duvDec.layout, `DuviriQuest failed: ${duvDec.error}`);
  assert.equal(duvDec.layout.rooms.length, 11);
  assert.equal(solveSpatialLayout(duvDec.layout, duviriPack[duvLp], getNavBounds).spatial.rooms.length, 11);

  const duvBad = decodeLpCode("Z0cJRhUOMDCJTVWtTrnGBP4YayBwbLwjTjYYa4igAAAAAQ", duvLp, duviriPack[duvLp]);
  assert.ok(duvBad.error);

  // 3. pl[14] (bdBits > 0) accepts valid bd index + zero pad, rejects non-zero trailing garbage
  const oceanLp = "/Lotus/Levels/Proc/Grineer/Quests/GrineerOceanSpyMoonQuest";
  const oceanOk = decodeLpCode("aYLiCEWlHGoDBlb3r+MABgA", oceanLp, grineerPack[oceanLp]);
  assert.ok(oceanOk.layout, `GrineerOcean valid failed: ${oceanOk.error}`);
  const oceanCorrupt = decodeLpCode("aYLiCEWlHGoDBlb3r+MABn8", oceanLp, grineerPack[oceanLp]);
  assert.ok(oceanCorrupt.error, "Corrupted non-zero trailing bits in pl[14] layout should be rejected");

  // 4. parsePortalWidth handles non-Portal<W>x width-bearing doorway names (e.g. HubRearChamber8x13m)
  const entratiLp = "/Lotus/Levels/Proc/EntratiLab/EntratiSecretLabNecralisk";
  const entratiDec = decodeLpCode("CUUZEjFEIQgA", entratiLp, entratiPack[entratiLp]);
  assert.ok(entratiDec.layout);
  const entratiSpatial = solveSpatialLayout(entratiDec.layout, entratiPack[entratiLp], getNavBounds).spatial;
  assert.ok(entratiSpatial.doors.some((d) => d.width === 8), "Expected 8m doorway width from HubRearChamber8x13m / StreamToLandscape8x16m");
});

test("renderer supports dynamic open-world zHalf, focus+wheel zoom interruption, far-plane pick cap, and low-DPR resize", async () => {
  // 1. Dynamic zHalf keeps large open-world coordinates inside [-1, 1] ndcZ
  const vpLarge = buildOrthoViewProjectionMatrix([0, 2200, 0], 35, 44, 0.3, 1280, 720, 6800);
  const proj = projectPoint3D(1600, 0, 1600, vpLarge.mvp, 1280, 720);
  assert.ok(Math.abs(proj[3]) < 1, `Expected |ndcZ| < 1 with expanded zHalf, got ${proj[3]}`);
  assert.equal(vpLarge.zHalf, 6800);

  // 2. Unit-test MapCanvasRenderer methods with a minimal headless DOM/canvas shim
  const { MapCanvasRenderer } = await import("../src/renderer.js");
  const listeners = new Map();
  const fakeCanvas = {
    width: 0,
    height: 0,
    style: {},
    parentElement: {
      clientWidth: 0,
      clientHeight: 0,
      insertBefore() {},
    },
    getContext() { return null; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720 }; },
    setPointerCapture() {},
  };
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevPerf = globalThis.performance;
  let selectedRoomCalls = 0;
  try {
    globalThis.window = { innerWidth: 1280, innerHeight: 720, devicePixelRatio: 0.25 };
    globalThis.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        style: {},
        className: "",
        setAttribute() {},
        getContext: () => null,
      }),
    };
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    globalThis.requestAnimationFrame = () => 1;

    const r = new MapCanvasRenderer(fakeCanvas, {
      onSelectRoom: () => { selectedRoomCalls++; },
    });
    // Low DPR (0.25) on hidden 0x0 stage still clamps backing stores to >= 1x1
    assert.ok(fakeCanvas.width >= 1 && fakeCanvas.height >= 1);
    assert.ok(r.overlay.width >= 1 && r.overlay.height >= 1);

    // clearLayout() disposes state and cancels RAF cleanly without throwing
    r.rafId = 42;
    r.spatial = { rooms: [] };
    r.heldKeys.add("w");
    r.clearLayout();
    assert.equal(r.rafId, 0);
    assert.equal(r.spatial, null);
    assert.equal(r.heldKeys.size, 0);

    // _frameSphere uses MIN_ZOOM (0.2) instead of 0.5 for huge open-world rooms
    r.width = 1280;
    r.height = 720;
    r.layoutRadius = 1700;
    r._frameSphere(0, 0, 0, 1600);
    assert.ok(r.goal.zoom < 0.5 && r.goal.zoom >= 0.2, `Expected zoom in [0.2, 0.5), got ${r.goal.zoom}`);

    // Wheel-out right after _frameSphere zooms out from cam.zoom instead of jumping toward uncommitted goal.zoom
    r.cam = { tx: 0, ty: 0, tz: 0, yaw: 35, pitch: 44, zoom: 2.2 };
    r.goal = { ...r.cam };
    r._frameSphere(200, 0, 200, 20);
    assert.ok(r.goal.zoom > 10);
    r._zoomAtScreen(640, 360, 0.95, false);
    assert.ok(r.goal.zoom < 2.2, `Expected wheel-out to decrease zoom below 2.2, got ${r.goal.zoom}`);

    // _pick3D rejects far-clipped geometry beyond 2 * _effectiveZHalf()
    r.cam = { tx: 0, ty: 0, tz: 0, yaw: 0, pitch: 90, zoom: 1.0 };
    r.layoutRadius = 100; // _effectiveZHalf() = 2500 -> far clip at y = -2500
    r.spatial = { rooms: [{ idx: 0, portalCenter: [0, -3000, 0] }], caps: [] };
    r.gpuMeshes.set("r:0", {
      bounds3d: [-10, -3001, -10, 10, -2999, 10],
      pickTris: new Float32Array([-10, -3000, -10, 10, -3000, -10, 0, -3000, 10]),
      triCount: 1,
    });
    assert.equal(r._pick3D(640, 360, r.cam), null);

    // pointercancel does not fire room selection click
    r.drag = { pointerId: 1, mode: "pan", startX: 10, startY: 10, lastX: 10, lastY: 10, moved: false, button: 0 };
    listeners.get("pointercancel")({ type: "pointercancel", pointerId: 1, clientX: 10, clientY: 10 });
    assert.equal(selectedRoomCalls, 0);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.performance = prevPerf;
  }
});

test("RoomLabelStore preserves sibling-inherited colors across callout edits, normalizes default colors, and strips BOM on import", () => {
  const surv = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival";
  const ext = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalExterminate";
  const defaults = {
    tilesets: {
      [surv]: {
        rooms: {
          IntShuttleBay: { callout: "Hangar" },
          UnsafeColorRoom: { callout: "Bad", color: "#ff0000;background:url(evil)" },
        },
      },
    },
  };
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, v),
  };

  const store = new RoomLabelStore(defaults, fakeStorage);
  store.setRoomOverride(ext, "IntShuttleBay", { color: "#ff0000" });
  assert.equal(store.getRoomInfo(surv, "IntShuttleBay")?.color, "#ff0000");

  // Editing callout on default tileset room must preserve sibling-inherited color
  store.setRoomOverride(surv, "IntShuttleBay", { callout: "Big Hangar", color: "#ff0000" });
  const after = store.getRoomInfo(surv, "IntShuttleBay");
  assert.equal(after?.callout, "Big Hangar");
  assert.equal(after?.color, "#ff0000");

  // Default-pack invalid colors are rejected via normalizeHexColor
  assert.equal(store.getRoomInfo(surv, "UnsafeColorRoom")?.color, null);

  // UTF-8 BOM-prefixed JSON imports cleanly
  const imported = store.importJson('\uFEFF{"schemaVersion":1,"tilesets":{"/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival":{"IntPark":{"callout":"Park","color":"#22c55e"}}}}', true);
  assert.equal(imported, 1);
  assert.equal(store.getRoomInfo(surv, "IntPark")?.callout, "Park");

  // rejectEmpty prevents replacing saved edits with empty/unrecognized JSON
  assert.throws(
    () => store.importJson('{"foo":1}', false, { rejectEmpty: true }),
    /No valid custom rooms/
  );
  assert.equal(store.getRoomInfo(surv, "IntPark")?.callout, "Park");
});

test("predictGuaranteedNavPack has zero false-positive violations across all static level definitions", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "manifest.json"), "utf8"));
  const navBounds = readGzJson(path.join(DATA_DIR, "nav-bounds.json.gz"));
  const own = (o, k) => Boolean(o && Object.prototype.hasOwnProperty.call(o, k));
  const resolveNav = (pf) => {
    if (!pf) return null;
    const clean = pf.endsWith(".level") ? pf.slice(0, -6) : pf;
    return own(manifest.navAliases, clean) ? manifest.navAliases[clean] : clean;
  };
  const packFor = (pf) => {
    const t = resolveNav(pf);
    if (!t || !own(navBounds, t)) return null;
    const parts = t.replace(/^\/+/, "").split("/");
    const pref = parts.length >= 3 ? parts.slice(0, 3).join("/") : t;
    return own(manifest.navPrefixes, pref) ? manifest.navPrefixes[pref] : null;
  };

  assert.equal(predictGuaranteedNavPack({ region: "Space", mission: "Anything", levelPath: "/Lotus/Levels/Proc/Space/Anything" }, manifest), null);
  assert.equal(predictGuaranteedNavPack({ region: "Photobooth", mission: "Zariman", levelPath: "/Lotus/Levels/Proc/Photobooth/Zariman" }, manifest), null);

  let checked = 0;
  let predicted = 0;
  for (const [region, fname] of Object.entries(manifest.regions)) {
    const levels = readGzJson(path.join(DATA_DIR, "levels", fname));
    for (const [levelPath, def] of Object.entries(levels)) {
      checked++;
      const mission = levelPath.split("/").pop();
      const pred = predictGuaranteedNavPack({ region, mission, levelPath }, manifest);
      if (!pred) continue;
      predicted++;
      assert.ok(own(manifest.navPacks, pred), `Predicted pack ${pred} must exist in manifest.navPacks`);
      const pl0 = def.pl?.[0] || [];
      assert.ok(pl0.length > 0, `Predicted level ${levelPath} must have non-empty spawn pool pl[0]`);
      for (const entry of pl0) {
        const pk = packFor(entry?.pf);
        assert.equal(pk, pred, `Spawn tile ${entry?.pf} in ${levelPath} resolved to ${pk}, expected ${pred}`);
      }
    }
  }
  assert.ok(checked >= 800, `Expected >=800 static levels, got ${checked}`);
  assert.ok(predicted >= 300, `Expected >=300 predicted levels, got ${predicted}`);
});

test("StaticMapStore filters absent prefabs via navBounds, supports sync peek, defers caps, and surfaces pack errors", async () => {
  const { Readable } = await import("node:stream");
  const prevFetch = globalThis.fetch;
  const fetchedUrls = [];
  let failOutpostOnce = false;

  globalThis.fetch = async (url) => {
    const rel = String(url).replace(/^\.\/data\//, "");
    fetchedUrls.push(rel);
    if (failOutpostOnce && rel === "nav/Outpost.json.gz") {
      failOutpostOnce = false;
      return new Response("Server Error", { status: 503 });
    }
    const full = path.join(DATA_DIR, rel);
    if (!fs.existsSync(full)) return new Response("Not Found", { status: 404 });
    const buf = fs.readFileSync(full);
    return new Response(Readable.toWeb(Readable.from([buf])), { status: 200 });
  };

  try {
    const store = new StaticMapStore("./data");
    await store.init();
    assert.equal(store._hasNavBounds, true);

    // 1. Absent cap prefab (/Lotus/Levels/Outpost/CrpDefenseExit) must NOT fetch Outpost.json.gz
    const fakeSpatial = {
      rooms: [{ prefab: "/Lotus/Levels/Zariman/HubMissionsElevator" }],
      caps: [{ prefab: "/Lotus/Levels/Outpost/CrpDefenseExit", inaccessible: false }],
    };
    assert.equal(store.peekNavmeshesForSpatial(fakeSpatial, { includeCaps: false }), null);
    const nav1 = await store.loadNavmeshesForSpatial(fakeSpatial, { includeCaps: true });
    assert.ok(nav1.has("/Lotus/Levels/Zariman/HubMissionsElevator"));
    assert.equal(nav1.has("/Lotus/Levels/Outpost/CrpDefenseExit"), false);
    assert.equal(fetchedUrls.includes("nav/Outpost.json.gz"), false, "navBounds guard must skip absent cap pack");

    // 2. Sync peek hits immediately on warm cache
    const peeked = store.peekNavmeshesForSpatial(fakeSpatial, { includeCaps: true });
    assert.ok(peeked instanceof Map);
    assert.equal(peeked.size, 1);

    // 3. Deferred caps skip real cap-only pack until includeCaps: true, and pack errors surface without poisoning cache
    const capSpatial = {
      rooms: [{ prefab: "/Lotus/Levels/Zariman/HubMissionsElevator" }],
      caps: [{ prefab: "/Lotus/Levels/Outpost/CrpCapRoom5x3", inaccessible: false }],
    };
    assert.ok(store.peekNavmeshesForSpatial(capSpatial, { includeCaps: false }) instanceof Map);
    assert.equal(store.peekNavmeshesForSpatial(capSpatial, { includeCaps: true }), null);

    failOutpostOnce = true;
    const errors = [];
    const partial = await store.loadNavmeshesForSpatial(capSpatial, {
      includeCaps: true,
      onPackError: (packs) => errors.push(...packs),
    });
    assert.deepEqual(errors, ["Outpost"]);
    assert.equal(partial.has("/Lotus/Levels/Outpost/CrpCapRoom5x3"), false);
    assert.equal(store.navAbsent.has("/Lotus/Levels/Outpost/CrpCapRoom5x3"), false, "Transient errors must not poison navAbsent");

    // Retry succeeds cleanly
    const recovered = await store.loadNavmeshesForSpatial(capSpatial, { includeCaps: true });
    assert.ok(recovered.has("/Lotus/Levels/Outpost/CrpCapRoom5x3"));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("buildWorldMesh zero-copy raw & single-mode output matches expanded both-mode bit-for-bit", () => {
  const idMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const samples = [
    ["Zariman.json.gz", "/Lotus/Levels/Zariman/HubMissionsElevator"],
    ["1999.json.gz", "/Lotus/Levels/1999/CapAlleyAlcove"],
    ["OrokinMoon.json.gz", "/Lotus/Levels/OrokinMoon/MoonIntOrrery"],
  ];
  for (const [packFile, key] of samples) {
    const pack = readGzJson(path.join(DATA_DIR, "nav", packFile));
    const raw = pack[key];
    assert.ok(raw, `Missing ${key} in ${packFile}`);
    const polys = [];
    if (Array.isArray(raw.t)) {
      for (let i = 0; i + 2 < raw.t.length; i += 3) polys.push([raw.t[i], raw.t[i + 1], raw.t[i + 2]]);
    }
    if (Array.isArray(raw.px)) for (const p of raw.px) polys.push(p);
    const expanded = { v: raw.v || [], vy: raw.vy || [], p: polys, b: raw.b || [] };

    const ref = buildWorldMesh(expanded, idMat, "both");
    const cOnly = buildWorldMesh(raw, idMat, "clean");
    const rOnly = buildWorldMesh(raw, idMat, "raw");

    assert.deepEqual(cOnly.clean.triVerts, ref.clean.triVerts);
    assert.deepEqual(cOnly.clean.slabVerts, ref.clean.slabVerts);
    assert.deepEqual(cOnly.clean.lines, ref.clean.lines);
    assert.deepEqual(cOnly.cleanPickTris, ref.cleanPickTris);
    assert.equal(cOnly.cleanTriCount, ref.cleanTriCount);
    assert.equal(cOnly.raw, null);

    assert.deepEqual(rOnly.raw.triVerts, ref.raw.triVerts);
    assert.deepEqual(rOnly.raw.slabVerts, ref.raw.slabVerts);
    assert.deepEqual(rOnly.raw.lines, ref.raw.lines);
    assert.deepEqual(rOnly.pickTris, ref.pickTris);
    assert.equal(rOnly.triCount, ref.triCount);
    assert.equal(rOnly.clean, null);
  }
});

test("StaticMapStore persists .json.gz packs in Cache API with stale-while-revalidate and self-heals corrupt entries", async () => {
  const { Readable } = await import("node:stream");
  const prevFetch = globalThis.fetch;
  const prevCaches = globalThis.caches;

  const disk = new Map();
  const fakeCache = {
    async match(key) {
      const entry = disk.get(String(key));
      if (!entry) return undefined;
      return new Response(Readable.toWeb(Readable.from([entry.buf])), {
        status: 200,
        headers: entry.headers,
      });
    },
    async put(key, res) {
      const buf = Buffer.from(await res.arrayBuffer());
      const headers = {};
      if (res.headers.get("etag")) headers.etag = res.headers.get("etag");
      if (res.headers.get("last-modified")) headers["last-modified"] = res.headers.get("last-modified");
      disk.set(String(key), { buf, headers });
    },
    async delete(key) {
      return disk.delete(String(key));
    },
  };

  let currentEtag = '"v1"';
  let zarimanPayload = { "/Lotus/Levels/Zariman/HubMissionsElevator": { v: [0, 0, 1, 0, 0, 1], t: [0, 1, 2], b: [] } };
  const requests = [];

  globalThis.caches = {
    async open() { return fakeCache; },
  };
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    const inm = init?.headers?.["If-None-Match"] || null;
    requests.push({ url: s, inm });
    if (s.endsWith("/manifest.json")) {
      return new Response(JSON.stringify({
        version: 1,
        regions: { Zariman: "Zariman.json.gz" },
        navPacks: { Zariman: "Zariman.json.gz" },
        navPrefixes: { "Lotus/Levels/Zariman": "Zariman" },
        navAliases: {},
      }), { status: 200 });
    }
    if (s.endsWith("/nav/Zariman.json.gz")) {
      if (inm && inm === currentEtag) {
        return new Response(null, { status: 304 });
      }
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(zarimanPayload)));
      return new Response(Readable.toWeb(Readable.from([gz])), {
        status: 200,
        headers: { etag: currentEtag },
      });
    }
    if (s.endsWith("/nav-bounds.json.gz")) {
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ "/Lotus/Levels/Zariman/HubMissionsElevator": [-1, -1, 1, 1] })));
      return new Response(Readable.toWeb(Readable.from([gz])), { status: 200, headers: { etag: '"nb1"' } });
    }
    return new Response("{}", { status: 200 });
  };

  try {
    // 1. Cold session fetches from network and populates Cache API
    const store1 = new StaticMapStore("./data");
    await store1.init();
    const pack1 = await store1.loadNavPack("Zariman");
    assert.ok(pack1["/Lotus/Levels/Zariman/HubMissionsElevator"]);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(disk.has("./data/nav/Zariman.json.gz"), "Expected Zariman pack cached on disk");

    // 2. Fresh session serves from Cache API immediately and revalidates in background with If-None-Match -> 304
    requests.length = 0;
    const store2 = new StaticMapStore("./data");
    await store2.init();
    const pack2 = await store2.loadNavPack("Zariman");
    assert.ok(pack2["/Lotus/Levels/Zariman/HubMissionsElevator"]);
    await new Promise((r) => setTimeout(r, 20));
    const revalReq = requests.find((r) => r.url.endsWith("/nav/Zariman.json.gz"));
    assert.equal(revalReq?.inm, '"v1"', "Expected conditional If-None-Match background revalidation");

    // 3. When server publishes a new ETag, background revalidation updates disk cache for next session
    currentEtag = '"v2"';
    zarimanPayload = { "/Lotus/Levels/Zariman/HubMissionsElevator": { v: [0, 0, 2, 0, 0, 2], t: [0, 1, 2], b: [] } };
    // Reset revalidation dedupe by providing a fresh cache wrapper around the same disk map
    globalThis.caches = { async open() { return { ...fakeCache }; } };
    const store3 = new StaticMapStore("./data");
    await store3.init();
    const pack3 = await store3.loadNavPack("Zariman");
    assert.deepEqual(pack3["/Lotus/Levels/Zariman/HubMissionsElevator"].v, [0, 0, 1, 0, 0, 1]);
    await new Promise((r) => setTimeout(r, 30));
    const store4 = new StaticMapStore("./data");
    await store4.init();
    const pack4 = await store4.loadNavPack("Zariman");
    assert.deepEqual(pack4["/Lotus/Levels/Zariman/HubMissionsElevator"].v, [0, 0, 2, 0, 0, 2]);

    // 4. Corrupt cached bytes self-heal by deleting corrupt entry and refetching from network
    disk.set("./data/nav/Zariman.json.gz", { buf: Buffer.from("not-valid-gzip"), headers: { etag: '"bad"' } });
    const store5 = new StaticMapStore("./data");
    await store5.init();
    const pack5 = await store5.loadNavPack("Zariman");
    assert.deepEqual(pack5["/Lotus/Levels/Zariman/HubMissionsElevator"].v, [0, 0, 2, 0, 0, 2]);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.caches = prevCaches;
  }
});

test("log-parser parses ClientImpl::StreamRegion (prefetch=0 only), client nodeIds, and EidolonMP hub launches with full/reverse parity", async () => {
  // 1. StreamRegion prefetch=0 accepted; prefetch=1 ignored; deduped with prio line
  const streamOnlyLog = [
    '10.000 Sys [Info]: /Lotus/Levels/Proc/PlayerShip/AeAg.lp',
    '50.000 Sys [Info]: Client loaded {"name":"SolNode802","quest":""} with MissionInfo:',
    '55.000 Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Grineer/GrineerAsteroid/PREFETCH1.lp, layer=500, autonomous=0, prefetch=1, priority=low, 4 root types to stream',
    '58.416 Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Orokin/OrokinTowerDarkSector/AfQA.lp, layer=512, autonomous=0, prefetch=0, priority=high, 9 root types to stream',
    '225.386 Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Infestation/InfestedCorpusShipDarkSector/E2lg.lp, layer=513, autonomous=0, prefetch=0, priority=high, 12 root types to stream',
  ].join("\n");
  const fullStream = parseLogText(streamOnlyLog);
  assert.equal(fullStream.runs.length, 2);
  assert.equal(fullStream.runs[0].code, "AfQA");
  assert.equal(fullStream.runs[0].nodeId, "SolNode802");
  assert.equal(fullStream.runs[1].code, "E2lg");
  assert.equal(fullStream.runs[1].nodeId, "");
  const revStream = await parseLogFile(new Blob([streamOnlyLog]), null, { latestOnly: true, chunkBytes: 96 });
  assert.equal(revStream.runs.length, 1);
  assert.equal(revStream.runs[0].code, "E2lg");
  assert.equal(revStream.runs[0].nodeId, "");

  // 2. Lobby client: .lp arrives BEFORE Client loaded ... with MissionInfo: (backfill + reverse parity)
  const lobbyClientLog = [
    '100.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/CQ2sBQpAAI2sBQIAAA.lp: 0, prio: 1, layer: 1, (0, 0, 0, 1), autonomous: 0',
    '100.100 Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/CQ2sBQpAAI2sBQIAAA.lp, layer=1, autonomous=0, prefetch=0, priority=high, 8 root types to stream',
    '104.500 Sys [Info]: Client loaded {"difficulty":"","voidTier":"VoidT5","quest":"","name":"SolNode232_ActiveMission"} with MissionInfo:',
  ].join("\n");
  const fullLobby = parseLogText(lobbyClientLog);
  assert.equal(fullLobby.runs.length, 1);
  assert.equal(fullLobby.runs[0].nodeId, "SolNode232");
  const revLobby = await parseLogFile(new Blob([lobbyClientLog]), null, { latestOnly: true, chunkBytes: 80 });
  assert.equal(revLobby.runs.length, 1);
  assert.equal(revLobby.runs[0].nodeId, "SolNode232");

  // 3. ESO Zone 2 (Client joining + prio + StreamRegion + Client loaded) -> Zone 3 (StreamRegion):
  //    Zone 2's post-.lp Client loaded must NOT leak onto Zone 3 in reverse scan.
  const esoTransitionLog = [
    '1358.404 Script [Info]: ThemedSquadOverlay.lua: LoadLevelMsg received. Client joining mission in-progress: {"name":"SolNode802","quest":""}',
    '1359.180 Sys [Info]: /Lotus/Levels/Proc/Infestation/InfestedCorpusShipDarkSector/E2lg.lp: 1, prio: 1, layer: 513, (500, 500, 500, 1), autonomous: 0',
    '1359.351 Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Infestation/InfestedCorpusShipDarkSector/E2lg.lp, layer=513, autonomous=0, prefetch=0, priority=high, 12 root types to stream',
    '1364.218 Sys [Info]: Client loaded {"name":"SolNode802","quest":""} with MissionInfo:',
    '1443.483 Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Corpus/CorpusGasCityDarkSector/C8KM.lp, layer=514, autonomous=0, prefetch=0, priority=high, 14 root types to stream',
  ].join("\n");
  const fullEso = parseLogText(esoTransitionLog);
  assert.equal(fullEso.runs.length, 2);
  assert.equal(fullEso.runs[0].code, "E2lg");
  assert.equal(fullEso.runs[0].nodeId, "SolNode802");
  assert.equal(fullEso.runs[1].code, "C8KM");
  assert.equal(fullEso.runs[1].nodeId, "");
  const revEso = await parseLogFile(new Blob([esoTransitionLog]), null, { latestOnly: true, chunkBytes: 80 });
  assert.equal(revEso.runs.length, 1);
  assert.equal(revEso.runs[0].code, "C8KM");
  assert.equal(revEso.runs[0].nodeId, "");

  // 4. Aborted Client loaded after PlayerShip must NOT leak backward onto previous mission
  const abortedAfterShip = [
    '100.000 Sys [Info]: /Lotus/Levels/Proc/Corpus/CorpusShipCapture/AAAABBBB.lp: 0, prio: 1, layer: 1',
    '200.000 Sys [Info]: /Lotus/Levels/Proc/PlayerShip/AeAg.lp',
    '210.000 Sys [Info]: Client loaded {"name":"SolNode999","quest":""} with MissionInfo:',
  ].join("\n");
  const fullAborted = parseLogText(abortedAfterShip);
  assert.equal(fullAborted.runs.length, 1);
  assert.equal(fullAborted.runs[0].nodeId, "");
  const revAborted = await parseLogFile(new Blob([abortedAfterShip]), null, { latestOnly: true, chunkBytes: 64 });
  assert.equal(revAborted.runs.length, 1);
  assert.equal(revAborted.runs[0].nodeId, "");

  // 5. EidolonMP.lua hub elevator launches (prefixed node accepted; non-prefixed bounty clears prior node)
  const hubLog = [
    '561.327 Script [Info]: EidolonMP.lua: Hub missionSolNode231_Hard',
    '561.715 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalExterminate/LDT5MjfB4VMSV3Q.lp',
    '8196.915 Script [Info]: EidolonMP.lua: Hub missionJunkyardQuestBountyA',
    '8199.644 Sys [Info]: /Lotus/Levels/Proc/TauFornax/JunkyardToCasinoRacket/CBBQvwtS8VgcUy7A.lp',
    '10967.953 Script [Info]: EidolonMP.lua: Hub missionTauNode123_Hard',
    '10970.693 Sys [Info]: /Lotus/Levels/Proc/TauFornax/JunkyardToCasinoSpy/DFCEINOwdEIQqcEi.lp',
  ].join("\n");
  const fullHub = parseLogText(hubLog);
  assert.equal(fullHub.runs.length, 3);
  assert.equal(fullHub.runs[0].nodeId, "SolNode231");
  assert.equal(fullHub.runs[1].nodeId, "");
  assert.equal(fullHub.runs[2].nodeId, "TauNode123");
  const revHub = await parseLogFile(new Blob([hubLog]), null, { latestOnly: true, chunkBytes: 64 });
  assert.equal(revHub.runs.length, 1);
  assert.equal(revHub.runs[0].code, "DFCEINOwdEIQqcEi");
  assert.equal(revHub.runs[0].nodeId, "TauNode123");

  // 5. Archwing Space missions are skipped cleanly (same boundary semantics as PlayerShip)
  const spaceLog = [
    "1.000 Sys [Info]: launching level for SolNode232 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)",
    "2.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/GroundRun1234.lp",
    "3.000 Sys [Info]: launching level for SolNode907 (/Lotus/Levels/Proc/Space/SpaceGrineerInterceptionProcLevel)",
    "4.000 Sys [Info]: /Lotus/Levels/Proc/Space/SpaceGrineerInterceptionProcLevel/WgwP39zptA.lp",
  ].join("\n") + "\n";
  assert.equal(extractLayoutEntry("/Lotus/Levels/Proc/Space/SpaceGrineerInterceptionProcLevel/WgwP39zptA.lp"), null);
  const fullSpace = parseLogText(spaceLog);
  assert.equal(fullSpace.runs.length, 1);
  assert.equal(fullSpace.runs[0].code, "GroundRun1234");
  assert.equal(fullSpace.runs[0].nodeId, "SolNode232");
  const revSpace = await parseLogFile(new Blob([spaceLog]), null, { latestOnly: true, chunkBytes: 64 });
  assert.equal(revSpace.runs.length, 1);
  assert.equal(revSpace.runs[0].code, "GroundRun1234");
  assert.equal(revSpace.runs[0].nodeId, "SolNode232");
});

test("StaticMapStore.loadNavmeshesForSpatial emits onProgress immediately for already-cached packs on multi-pack layouts", async () => {
  const { Readable } = await import("node:stream");
  const prevFetch = globalThis.fetch;
  let releaseSecondPack = null;
  const secondPackGate = new Promise((r) => { releaseSecondPack = r; });

  globalThis.fetch = async (url) => {
    const rel = String(url).replace(/^\.\/data\//, "");
    if (rel === "nav/Outpost.json.gz") {
      await secondPackGate;
    }
    const full = path.join(DATA_DIR, rel);
    if (!fs.existsSync(full)) return new Response("Not Found", { status: 404 });
    const buf = fs.readFileSync(full);
    return new Response(Readable.toWeb(Readable.from([buf])), { status: 200 });
  };

  try {
    const store = new StaticMapStore("./data");
    await store.init();
    // Warm Zariman pack first
    await store.loadNavPack("Zariman");

    const multiPackSpatial = {
      rooms: [
        { prefab: "/Lotus/Levels/Zariman/HubMissionsElevator" },
        { prefab: "/Lotus/Levels/Outpost/CrpCapRoom5x3" },
      ],
      caps: [],
    };
    const snapshots = [];
    const loadPromise = store.loadNavmeshesForSpatial(multiPackSpatial, {
      includeCaps: false,
      onProgress(partial) {
        snapshots.push(new Set(partial.keys()));
      },
    });
    // Allow microtasks for init() + synchronous cache-seed onProgress before Outpost resolves
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(snapshots.length, 1, "Expected immediate onProgress snapshot for RAM-cached Zariman pack");
    assert.ok(snapshots[0].has("/Lotus/Levels/Zariman/HubMissionsElevator"));
    assert.equal(snapshots[0].has("/Lotus/Levels/Outpost/CrpCapRoom5x3"), false);

    releaseSecondPack();
    const finalMap = await loadPromise;
    assert.ok(finalMap.has("/Lotus/Levels/Zariman/HubMissionsElevator"));
    assert.ok(finalMap.has("/Lotus/Levels/Outpost/CrpCapRoom5x3"));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("renderer resizes on devicePixelRatio matchMedia change", async () => {
  // Mixed-DPI monitor move triggers matchMedia change -> resize() updates backing stores and re-arms query
  const { MapCanvasRenderer } = await import("../src/renderer.js");
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const queries = [];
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
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    globalThis.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        style: {},
        className: "",
        setAttribute() {},
        getContext: () => null,
      }),
    };
    globalThis.window = {
      innerWidth: 1000,
      innerHeight: 600,
      devicePixelRatio: 1,
      matchMedia(query) {
        const entry = { query, listeners: [] };
        queries.push(entry);
        return {
          matches: true,
          addEventListener(type, fn) {
            if (type === "change") entry.listeners.push(fn);
          },
          removeEventListener(type, fn) {
            if (type === "change") entry.listeners = entry.listeners.filter((f) => f !== fn);
          },
        };
      },
    };

    const renderer = new MapCanvasRenderer(fakeCanvas);
    assert.equal(fakeCanvas.width, 1000);
    assert.equal(renderer.overlay.width, 1000);
    assert.equal(queries.length, 1);
    assert.equal(queries[0].query, "(resolution: 1dppx)");

    // Simulate dragging window to a 200% HiDPI monitor without changing CSS dimensions
    globalThis.window.devicePixelRatio = 2;
    for (const fn of [...queries[0].listeners]) fn();

    assert.equal(fakeCanvas.width, 2000); // sharp native 2.0x glDpr (zero CSS upscaling)
    assert.equal(renderer.overlay.width, 2000); // sharp 2.0x overlay dpr
    assert.equal(queries.length, 2);
    assert.equal(queries[1].query, "(resolution: 2dppx)");
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test("encodeShareHash, parseShareHash, and parseDirectLpInput round-trip compact share URLs cleanly", () => {
  const lpPath = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/LHARJtAFkiAEToSBONtPQXYHZjMCcRACEAAhAEA.lp";
  const lpWithPlus = "/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/LHJoo4AVlCEhZCTmQ6L+pAJgKCbEyiAAIAgCEAA.lp";

  // Compact share hash with all node prefixes & without node
  const hSol = encodeShareHash(lpWithPlus, "SolNode232");
  assert.equal(hSol, "Zariman/ZarimanDirectionalSurvival/LHJoo4AVlCEhZCTmQ6L+pAJgKCbEyiAAIAgCEAA.s232");
  assert.deepEqual(parseShareHash(`#${hSol}`)?.nodeId, "SolNode232");
  assert.equal(parseShareHash(`#${hSol}`)?.entry.fullPath, lpWithPlus);

  assert.equal(parseShareHash(`#${encodeShareHash(lpPath, "ClanNode2")}`)?.nodeId, "ClanNode2");
  assert.equal(parseShareHash(`#${encodeShareHash(lpPath, "SettlementNode14")}`)?.nodeId, "SettlementNode14");
  assert.equal(parseShareHash(`#${encodeShareHash(lpPath, "TauNode104")}`)?.nodeId, "TauNode104");

  const hNoNode = encodeShareHash(lpPath, "");
  assert.equal(hNoNode, "Zariman/ZarimanDirectionalSurvival/LHARJtAFkiAEToSBONtPQXYHZjMCcRACEAAhAEA");
  assert.equal(parseShareHash(`#${hNoNode}`)?.nodeId, "");
  assert.equal(parseShareHash(`#${hNoNode}`)?.entry.fullPath, lpPath);

  // Coexists with &live=<port>.<token>
  const withLive = parseShareHash(`#${hSol}&live=51234.abcdef123456`);
  assert.equal(withLive?.entry.fullPath, lpWithPlus);
  assert.equal(withLive?.nodeId, "SolNode232");

  // Bare path (and wrapped in backticks/quotes)
  const bare = parseDirectLpInput(`  \`${lpPath}\`  `);
  assert.equal(bare?.entry.fullPath, lpPath);
  assert.equal(bare?.nodeId, "");

  // Full compact share URL pasted into input or Ctrl+V (including Discord/Markdown wrappers)
  const shareUrl = `https://johnwf01.github.io/warframe-tile-scanner/#${hSol}`;
  const fromUrl = parseDirectLpInput(shareUrl);
  assert.equal(fromUrl?.entry.fullPath, lpWithPlus);
  assert.equal(fromUrl?.nodeId, "SolNode232");

  const fromMarkdown = parseDirectLpInput(`[cascade map](${shareUrl})`);
  assert.equal(fromMarkdown?.entry.fullPath, lpWithPlus);
  assert.equal(fromMarkdown?.nodeId, "SolNode232");

  const fromAngle = parseDirectLpInput(`<${shareUrl}>`);
  assert.equal(fromAngle?.entry.fullPath, lpWithPlus);
  assert.equal(fromAngle?.nodeId, "SolNode232");

  // Multi-line EE.log snippet picks LATEST layout (not first), supports Hub/Client nodes, and >200 lines
  const multiMissionSnippet = [
    "100.100 Sys [Info]: launching level for SolNode231 (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)",
    `101.200 Sys [Info]: ${lpPath}`,
    ...Array.from({ length: 220 }, (_, i) => `${110 + i}.000 Sys [Info]: unrelated filler line ${i}`),
    "400.000 Script [Info]: EidolonMP.lua: Hub mission SolNode232",
    `401.500 Sys [Info]: ${lpWithPlus}`,
  ].join("\n");
  const fromMulti = parseDirectLpInput(multiMissionSnippet);
  assert.equal(fromMulti?.entry.fullPath, lpWithPlus);
  assert.equal(fromMulti?.nodeId, "SolNode232");

  // Multi-line EE.log snippet with Client loaded late node matches parseLogText
  const clientLoadedSnippet = [
    `500.000 Sys [Info]: ${lpPath}`,
    '501.000 Sys [Info]: Client loaded {"name":"SolNode231"} with MissionInfo:',
  ].join("\n");
  const fromClientLoaded = parseDirectLpInput(clientLoadedSnippet);
  assert.equal(fromClientLoaded?.entry.fullPath, lpPath);
  assert.equal(fromClientLoaded?.nodeId, "SolNode231");

  // Unrelated clipboard text & invalid hashes (including corrupted code chars) return null cleanly
  assert.equal(parseShareHash(`#${hSol})`), null);
  assert.equal(parseShareHash("#live=51234.abcdef"), null);
  assert.equal(parseShareHash("#PlayerShip/Liset/ABC"), null);
  assert.equal(parseDirectLpInput("hello world"), null);
  assert.equal(parseDirectLpInput("https://example.com/#foo=bar"), null);
  assert.equal(parseDirectLpInput(""), null);
});

test("buildWorldMesh locks outlines to slabs, protects flat floor normals, and emits corners, creases & edge distances", () => {
  const idMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  // 10m x 4m flat deck (y=0) joined seamlessly to a ~26.6 deg sloped ramp rising to y=2m
  // Includes a close vertex notch (0.3m apart) that previously triggered simplifyLoop corner shortcuts.
  const nav = {
    v: [
      0, 0,   // 0: flat SW
      10, 0,  // 1: flat SE
      10, 4,  // 2: flat/ramp hinge E
      0, 4,   // 3: flat/ramp hinge W
      0, 8,   // 4: ramp NW (y=2)
      10, 8,  // 5: ramp NE (y=2)
      0.2, 0, // 6: tight 0.2m notch vertex along SW edge
    ],
    vy: [0, 0, 0, 0, 2, 2, 0],
    t: [
      0, 6, 3,   // flat left sliver
      6, 1, 2,   // flat main tri A
      6, 2, 3,   // flat main tri B
      3, 2, 5,   // sloped ramp tri A
      3, 5, 4,   // sloped ramp tri B
    ],
    b: [[0, 1, 2, 5, 4, 3, 0]], // Intentionally coarser than mesh to confirm topology wins
  };

  const mesh = buildWorldMesh(nav, idMat, "clean");
  const c = mesh.clean;
  assert.ok(c.triVertCount === 15);
  assert.equal(c.triEdgeDist.length, c.triVertCount * 3);

  // 1. Flat deck triangles (first 3 triangles = 9 verts) must keep strictly upright [0, 1, 0] normals
  //    despite sharing the hinge vertices (2, 3) with the 26.6 deg sloped ramp
  for (let i = 0; i < 9; i++) {
    const off = i * 6 + 3;
    assert.equal(c.triVerts[off], 0, `Flat floor vertex ${i} nx should be 0`);
    assert.equal(c.triVerts[off + 1], 1, `Flat floor vertex ${i} ny should be 1`);
    assert.equal(c.triVerts[off + 2], 0, `Flat floor vertex ${i} nz should be 0`);
  }

  // 2. Open floors must emit zero interior wireframe diagonal crease lines
  assert.equal(c.creaseLines, undefined, "Interior wireframe creaseLines should not be emitted");

  // 3. Top borders in c.lines must match slab top edges 1:1 (including the 0.2m notch),
  //    and vertical slab corners should appear only on real >= 55 deg corners (>= 0.35m edges), not micro-notches
  const quant = (x, y, z) => `${Math.round(x * 100)},${Math.round(y * 100)},${Math.round(z * 100)}`;
  const segKey = (x0, y0, z0, x1, y1, z1) => {
    const a = quant(x0, y0, z0);
    const b = quant(x1, y1, z1);
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  };
  const slabTopEdges = new Set();
  for (let i = 0; i < c.slabVerts.length; i += 36) {
    // Each slab quad starts with Tri 1: top0 (0..2), top1 (6..8)
    slabTopEdges.add(segKey(
      c.slabVerts[i], c.slabVerts[i + 1], c.slabVerts[i + 2],
      c.slabVerts[i + 6], c.slabVerts[i + 7], c.slabVerts[i + 8]
    ));
  }
  let topLineMatches = 0;
  for (let i = 0; i < c.lines.length; i += 6) {
    const x0 = c.lines[i], y0 = c.lines[i + 1], z0 = c.lines[i + 2];
    const x1 = c.lines[i + 3], y1 = c.lines[i + 4], z1 = c.lines[i + 5];
    assert.ok(slabTopEdges.has(segKey(x0, y0, z0, x1, y1, z1)), "Top outline segment must match an exact slab top edge");
    topLineMatches++;
  }
  assert.equal(topLineMatches, slabTopEdges.size, "Every slab top edge must have a matching top ink outline");
  // The 0.2m notch on SW skips corner-tagging; the other 3 major 90-deg corners emit vertical corner ink lines in cornerLines
  let verticalCorners = 0;
  for (let i = 0; i < c.cornerLines.length; i += 6) {
    const x0 = c.cornerLines[i], y0 = c.cornerLines[i + 1], z0 = c.cornerLines[i + 2];
    const x1 = c.cornerLines[i + 3], y1 = c.cornerLines[i + 4], z1 = c.cornerLines[i + 5];
    assert.ok(Math.hypot(x1 - x0, z1 - z0) < 1e-4 && Math.abs(y1 - y0) > 1.0, "cornerLines must be vertical slab corners");
    verticalCorners++;
  }
  assert.equal(verticalCorners, 3, `Expected 3 real >= 0.35m rectangular vertical corners (excluding 0.2m notch), got ${verticalCorners}`);

  // 4. Exact per-triangle boundary distances must be finite, non-negative, and never all-zero on opposite vertices
  for (let i = 0; i < c.triEdgeDist.length; i++) {
    assert.ok(Number.isFinite(c.triEdgeDist[i]) && c.triEdgeDist[i] >= 0);
  }
  // Check that at least one opposite vertex has altitude ~4m (deck width) rather than 0
  let maxFiniteAlt = 0;
  for (let i = 0; i < c.triEdgeDist.length; i++) {
    if (c.triEdgeDist[i] < 50 && c.triEdgeDist[i] > maxFiniteAlt) maxFiniteAlt = c.triEdgeDist[i];
  }
  assert.ok(maxFiniteAlt >= 3.5, `Expected exact perpendicular deck altitude >= 3.5m, got ${maxFiniteAlt}`);
});

test("buildMeshBVH / rayIntersectsBVH matches brute-force rayIntersectsMesh across oblique & axis-aligned rays", async () => {
  const { buildMeshBVH, rayIntersectsBVH, rayIntersectsMesh, projectPoint3DInto } = await import("../src/renderer-geometry.js");
  const { applyCategoryColors, getCategoryColorsVersion, writeHexRgbBytes } = await import("../src/renderer-palette.js");

  // Multi-deck 8x8 grid (2 stacked layers = 256 triangles > 32 BVH threshold)
  const tris = [];
  for (const yBase of [0, 6.5]) {
    for (let gx = 0; gx < 8; gx++) {
      for (let gz = 0; gz < 8; gz++) {
        const x0 = gx * 4, z0 = gz * 4;
        const x1 = x0 + 4, z1 = z0 + 4;
        const yTilt = yBase + (gx === 3 ? 1.2 : 0);
        tris.push(x0, yBase, z0, x1, yTilt, z0, x1, yTilt, z1);
        tris.push(x0, yBase, z0, x1, yTilt, z1, x0, yBase, z1);
      }
    }
  }
  const triCount = tris.length / 9;
  const bruteTris = new Float32Array(tris);
  const bvhTris = new Float32Array(tris);
  const bvh = buildMeshBVH(bvhTris, triCount);
  assert.ok(bvh && bvh.bounds.length > 0 && bvh.meta.length > 0, "BVH should be constructed for 256-tri mesh");

  // Test oblique rays, strict vertical top-down rays (dx=dz=0), and misses
  const testRays = [
    [16, 50, 16, 0, -1, 0],
    [14, 50, 18, 0, -1, 0],
    [-20, 40, -20, 0.5, -0.7, 0.51],
    [50, 40, 50, -0.45, -0.8, -0.39],
    [100, 50, 100, 0, -1, 0], // miss
    [16, 3.2, -10, 0, 0, 1],  // horizontal between decks (miss)
  ];
  for (let gx = -1; gx <= 9; gx++) {
    for (let gz = -1; gz <= 9; gz++) {
      const len = Math.hypot(0.32, -0.88, 0.35);
      testRays.push([gx * 3.7 - 12, 42, gz * 3.7 - 12, 0.32 / len, -0.88 / len, 0.35 / len]);
    }
  }

  for (const [ox, oy, oz, dx, dy, dz] of testRays) {
    const tBrute = rayIntersectsMesh(ox, oy, oz, dx, dy, dz, bruteTris, triCount, 5000);
    const tBvh = rayIntersectsBVH(ox, oy, oz, dx, dy, dz, bvhTris, bvh, 5000);
    assert.ok(
      Math.abs(tBrute - tBvh) < 1e-4,
      `BVH mismatch for ray (${ox},${oy},${oz})->(${dx},${dy},${dz}): brute=${tBrute}, bvh=${tBvh}`
    );
  }

  // Zero-alloc projection parity
  const vp = buildOrthoViewProjectionMatrix([10, 2, -5], 35, 44, 2.5, 1280, 720);
  const pArr = projectPoint3D(14, 6, -2, vp.mvp, 1280, 720);
  const pBuf = new Float64Array(4);
  projectPoint3DInto(14, 6, -2, vp.mvp, 1280, 720, pBuf);
  for (let i = 0; i < 4; i++) assert.ok(Math.abs(pArr[i] - pBuf[i]) < 1e-9);

  // Zero-alloc hex byte parser & palette version counter
  const out = new Uint8Array(6);
  writeHexRgbBytes("#7ea3b8", out, 0);
  assert.deepEqual([...out.slice(0, 3)], [0x7e, 0xa3, 0xb8]);
  writeHexRgbBytes("bad", out, 3);
  assert.deepEqual([...out.slice(3, 6)], [148, 163, 184]);
  const vBefore = getCategoryColorsVersion();
  applyCategoryColors({});
  assert.equal(getCategoryColorsVersion(), vBefore + 1);
});

test("log-parser preserves host Sanctuary Onslaught DarkSectorSpawn node across zones without leaking to non-DarkSector", async () => {
  const log = [
    "10.000 Sys [Info]: launching level for SolNode802 (/Lotus/Levels/DarkSectors/DarkSectorSpawn.level)",
    "15.000 Sys [Info]: /Lotus/Levels/Proc/Grineer/GrineerAsteroidDarkSector/G0QA1111.lp",
    "45.000 Sys [Info]: /Lotus/Levels/Proc/Corpus/CorpusShipDarkSector/C0QA2222.lp",
    "75.000 Sys [Info]: /Lotus/Levels/Proc/Orokin/OrokinTowerDarkSector/O0QA3333.lp",
    "95.000 Sys [Info]: /Lotus/Levels/Proc/Hub/RelayStationHubTwoB/R0QA4444.lp",
  ].join("\n");

  const full = parseLogText(log);
  assert.equal(full.runs.length, 4);
  assert.equal(full.runs[0].nodeId, "SolNode802");
  assert.equal(full.runs[1].nodeId, "SolNode802");
  assert.equal(full.runs[2].nodeId, "SolNode802");
  assert.equal(full.runs[3].nodeId, "", "DarkSectorSpawn node must not leak onto non-DarkSector Relay/mission");

  // Reverse latestOnly scan must agree on multi-zone DarkSector runs
  const zone3Log = log.split("\n").slice(0, 4).join("\n");
  const blob = new Blob([zone3Log]);
  const rev = await parseLogFile(blob, null, { latestOnly: true, chunkBytes: 128 });
  assert.equal(rev.runs.length, 1);
  assert.equal(rev.runs[0].fullPath, "/Lotus/Levels/Proc/Orokin/OrokinTowerDarkSector/O0QA3333.lp");
  assert.equal(rev.runs[0].nodeId, "SolNode802");
});

test("log-parser falls back to client JSON hubMission and never binds pending node onto *Hub", async () => {
  const log = [
    '10.000 Script [Info]: ThemedSquadOverlay.lua: LoadLevelMsg received. Client joining mission in-progress: {"name":"FornaxCasinoHub_HUB","hubMission":"TauNode104_Hard"}',
    "12.000 Sys [Info]: /Lotus/Levels/Proc/TauFornax/CasinoToDocksCascade/BByoX4eiETMJ.lp: 2, prio: 1, layer: 255, (0, 0, 0, 1)",
    '14.000 Sys [Info]: Client loaded {"name":"FornaxCasinoHub_HUB","hubMission":"TauNode104_Hard"} with MissionInfo:',
    '50.000 Script [Info]: ThemedSquadOverlay.lua: LoadLevelMsg received. Client joining mission in-progress: {"name":"FornaxJunkyardHub2_HUB","hubMission":"TauNode123"}',
    "90.000 Sys [Info]: /Lotus/Levels/Proc/TauFornax/CasinoHub/AT82gAA.lp",
  ].join("\n");

  const full = parseLogText(log);
  assert.equal(full.runs.length, 2);
  assert.equal(full.runs[0].nodeId, "TauNode104");
  assert.equal(full.runs[1].nodeId, "", "Stale hubMission pendingNode must not bind onto *Hub");

  const missionOnly = log.split("\n").slice(0, 3).join("\n");
  const rev = await parseLogFile(new Blob([missionOnly]), null, { latestOnly: true, chunkBytes: 128 });
  assert.equal(rev.runs.length, 1);
  assert.equal(rev.runs[0].nodeId, "TauNode104");
});

test("decodeLpCode retries custom-fitting bitstream when undefined cl leaves >= 8 trailing bits", () => {
  const grineerPack = readGzJson("data/levels/Grineer.json.gz");
  const levelPath = "/Lotus/Levels/Proc/Grineer/GrineerForestExcavation";
  const levelDef = grineerPack[levelPath];
  assert.ok(levelDef, "GrineerForestExcavation definition must exist");

  const r1 = decodeLpCode("MsItWoNEbMClANVK9a7bcHCEAQgAAAAA", levelPath, levelDef);
  assert.ok(r1.layout, r1.error);
  assert.equal(r1.layout.remainingBits, 0);
  assert.equal(r1.layout.cinematic, "EarthRegion");
  assert.ok(r1.layout.doors.every((d) => d.fitting !== "NONE"), "Custom-fitting doors must not decode as NONE");

  const r2 = decodeLpCode("IlAcaoSgYUUJCDNkL3EWv262WEAQAAAAAAAA", levelPath, levelDef);
  assert.ok(r2.layout, r2.error);
  assert.equal(r2.layout.remainingBits, 2);
  assert.equal(r2.layout.cinematic, "EarthRegion");
  assert.ok(r2.layout.doors.every((d) => d.fitting !== "NONE"));
});

test("buildWorldMesh computes per-mode bounds from kept triangles only (excluding clean-dropped islands)", () => {
  const railjackNav = readGzJson("data/nav/Railjack.json.gz");
  const nav = railjackNav["/Lotus/Levels/Railjack/GrineerRadarShip/AsteroidRadarInteriorBridge"];
  assert.ok(nav, "AsteroidRadarInteriorBridge navmesh must exist");
  const idMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

  const cleanMesh = buildWorldMesh(nav, idMat, "clean");
  const rawMesh = buildWorldMesh(nav, idMat, "raw");
  assert.ok(cleanMesh.bounds3d[4] < 4.0, `Clean maxY should exclude 28.6m floating junk (got ${cleanMesh.bounds3d[4]})`);
  assert.ok(rawMesh.bounds3d[4] > 28.0, `Raw maxY should retain raw vertices (got ${rawMesh.bounds3d[4]})`);
});

test("MapCanvasRenderer guards 3-finger touch pinch and clears wheel zoom velocity on keyboard zoom", () => {
  const listeners = new Map();
  const fakeCanvas = {
    width: 1000,
    height: 600,
    style: {},
    parentElement: { getBoundingClientRect: () => ({ width: 1000, height: 600, left: 0, top: 0 }), appendChild() {}, insertBefore() {} },
    getBoundingClientRect: () => ({ width: 1000, height: 600, left: 0, top: 0 }),
    getContext: () => null,
    focus() {},
    setPointerCapture() {},
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener() {},
  };
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  globalThis.window = { devicePixelRatio: 1, matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {}, requestAnimationFrame: () => 0, cancelAnimationFrame() {} };
  globalThis.document = { createElement: () => ({ width: 1000, height: 600, style: {}, className: "", setAttribute() {}, getContext: () => null }) };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  let selectedCalls = 0;
  try {
    const r = new MapCanvasRenderer(fakeCanvas, { onSelectRoom: () => { selectedCalls++; } });
    r.width = 1000; r.height = 600;
    r._pick3D = () => ({ kind: "room", idx: 0 });
    r.cam = { tx: 0, ty: 0, tz: 0, yaw: 45, pitch: 44, zoom: 2 };
    r.goal = { ...r.cam };
    r.layoutBounds = [-200, -50, -200, 200, 50, 200];

    // 1. 3-finger touch during pinch must not create drag, fire phantom click, or jump zoom
    const down = listeners.get("pointerdown");
    const move = listeners.get("pointermove");
    const up = listeners.get("pointerup");
    down({ button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    down({ button: 0, pointerId: 2, clientX: 200, clientY: 100 });
    down({ button: 0, pointerId: 3, clientX: 500, clientY: 300 });
    assert.equal(r.drag, null, "3rd finger must not start single-finger drag");
    move({ pointerId: 1, clientX: 150, clientY: 100 });
    up({ type: "pointerup", pointerId: 3, clientX: 500, clientY: 300 });
    assert.equal(selectedCalls, 0, "Lifting 3rd finger must not fire phantom room click");
    const zoomBefore = r.cam.zoom;
    move({ pointerId: 1, clientX: 151, clientY: 100 });
    assert.ok(Math.abs(r.cam.zoom - zoomBefore) < 0.05, `Pinch re-baseline must avoid zoom jump (before=${zoomBefore}, after=${r.cam.zoom})`);

    // 2. Keyboard '-' zoom immediately after wheel zoom-in must decrease zoom on first step
    r.cam.zoom = 2; r.goal.zoom = 2; r.zoomLogVel = 0;
    for (let i = 0; i < 6; i++) {
      r._zoomAtScreen(500, 300, Math.exp(180 * 0.0005075), false);
      r._stepCamera(1000 + i * 16);
    }
    const preZoom = r.cam.zoom;
    r.setHeldKey("-", true, {});
    assert.equal(r.zoomLogVel, 0, "Pressing '-' must clear leftover wheel zoomLogVel");
    assert.equal(r.goal.zoom, r.cam.zoom, "Pressing '-' must sync goal.zoom to current zoom");
    r._stepCamera(1200);
    assert.ok(r.cam.zoom < preZoom, `Keyboard '-' must zoom out immediately (pre=${preZoom}, after=${r.cam.zoom})`);

    // 3. Elevated outdoor portal doors snap down onto the connected rooms' walkable floor surface
    const grnPack = readGzJson("data/levels/Grineer.json.gz");
    const navBounds = readGzJson("data/nav-bounds.json.gz");
    const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "manifest.json"), "utf8"));
    const levelPath = "/Lotus/Levels/Proc/Grineer/GrineerForestExcavation";
    const levelDef = grnPack[levelPath];
    const dec = decodeLpCode("MsItWoNEbMClANVK9a7bcHCEAQgAAAAA", levelPath, levelDef);
    const sp = solveSpatialLayout(dec.layout, levelDef, (pf) => navBounds[manifest.navAliases?.[pf] || pf] || null).spatial;
    const navMap = new Map();
    const packCache = new Map();
    for (const rm of sp.rooms) {
      const target = manifest.navAliases?.[rm.prefab] || rm.prefab;
      const prefix = target.replace(/^\/+/, "").split("/").slice(0, 3).join("/");
      const packKey = manifest.navPrefixes[prefix];
      const fname = packKey && manifest.navPacks[packKey];
      if (!fname) continue;
      if (!packCache.has(fname)) packCache.set(fname, readGzJson(path.join(DATA_DIR, "nav", fname)));
      const pack = packCache.get(fname);
      if (pack[target]) navMap.set(rm.prefab, pack[target]);
    }
    r.setLayout(sp, null, navMap);
    assert.equal(r.worldDoors.length, sp.doors.length);
    const d0RawY = sp.doors[0].pos[1];
    const d0SnapY = r.worldDoors[0].pos[1];
    assert.ok(d0RawY - d0SnapY > 10, `Outdoor canyon portal door should snap down onto floor (raw=${d0RawY}, snapped=${d0SnapY})`);
    assert.ok(Math.abs(d0SnapY - 25.6) < 1.0, `Snapped door Y should hover ~1.25m above walkable floor (~25.6m, got ${d0SnapY})`);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});
