import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { normalizeHexColor } from "../src/room-labels.js";
import { LATEST_WATCHER_VERSION, MIN_WATCHER_VERSION } from "../src/live-bridge.js";
import { CATEGORY_CODES } from "../src/lp-decoder.js";
import {
  CATEGORY_TINT,
  DEFAULT_CATEGORY_COLORS,
  getCategoryColor,
  getRoomColorHex,
  getRoomIdleTint,
} from "../src/renderer-palette.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT, "src");
const DATA_DIR = path.join(ROOT, "data");

const SRC_FILES = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith(".js")).sort();
const INDEX_HTML = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const APP_CSS = fs.readFileSync(path.join(ROOT, "styles", "app.css"), "utf8");

function readSrc(file) {
  return fs.readFileSync(path.join(SRC_DIR, file), "utf8");
}

function readGzJson(filePath) {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf8"));
}

test("HTML DOM IDs are unique, match every getElementById() in src/*.js, and preload every src module", () => {
  const idCounts = new Map();
  for (const m of INDEX_HTML.matchAll(/\bid="([^"]+)"/g)) {
    idCounts.set(m[1], (idCounts.get(m[1]) || 0) + 1);
  }
  const duplicateIds = [...idCounts.entries()].filter(([, c]) => c > 1);
  assert.deepEqual(duplicateIds, [], `Duplicate DOM IDs in index.html: ${JSON.stringify(duplicateIds)}`);

  const missingIds = [];
  for (const file of SRC_FILES) {
    const txt = readSrc(file);
    for (const m of txt.matchAll(/getElementById\(\s*["']([^"']+)["']\s*\)/g)) {
      if (!idCounts.has(m[1])) {
        missingIds.push(`${file}: #${m[1]}`);
      }
    }
  }
  assert.deepEqual(missingIds, [], `getElementById() references missing from index.html: ${missingIds.join(", ")}`);

  const preloaded = new Set(
    [...INDEX_HTML.matchAll(/<link\s+rel="modulepreload"\s+href="\.\/src\/([^"]+)"/g)].map((m) => m[1])
  );
  for (const f of preloaded) {
    assert.ok(fs.existsSync(path.join(SRC_DIR, f)), `Preloaded module missing on disk: src/${f}`);
  }
  for (const f of SRC_FILES) {
    assert.ok(preloaded.has(f), `Module src/${f} is missing <link rel="modulepreload"> in index.html`);
  }
});

test("Subpath portability & static asset hygiene: all local URLs are ./-relative, exist on disk, and zero third-party scripts", () => {
  // 1. Every local ./ asset referenced in index.html must exist on disk
  const missingAssets = [];
  for (const m of INDEX_HTML.matchAll(/\b(?:href|src)="(\.\/[^"?#]+)(?:[?#][^"]*)?"/g)) {
    const rel = m[1].slice(2);
    if (!fs.existsSync(path.join(ROOT, rel))) {
      missingAssets.push(m[1]);
    }
  }
  assert.deepEqual(missingAssets, [], `Broken local asset links in index.html: ${missingAssets.join(", ")}`);

  // 2. Zero root-absolute local URLs (/src/, /styles/, /data/, /favicon, /watcher.pyw)
  const rootAbsRe = /\b(?:href|src|fetch\()\s*["'](\/(?:src|styles|data|favicon|apple-touch-icon|site\.webmanifest|watcher\.pyw)[^"']*)["']/g;
  assert.deepEqual([...INDEX_HTML.matchAll(rootAbsRe)].map((m) => m[1]), [], "Root-absolute URL found in index.html");
  for (const file of SRC_FILES) {
    const txt = readSrc(file);
    const bad = [...txt.matchAll(rootAbsRe)].map((m) => `${file}: ${m[1]}`);
    assert.deepEqual(bad, [], `Root-absolute asset URL in ${file}`);
  }

  // 3. Zero external <script src="http..."> tags and zero inline on*= event handlers in index.html
  const extScripts = [...INDEX_HTML.matchAll(/<script\b[^>]*\bsrc=["'](https?:\/\/[^"']+)["']/gi)].map((m) => m[1]);
  assert.deepEqual(extScripts, [], `Third-party scripts are forbidden: ${extScripts.join(", ")}`);

  const inlineHandlers = [...INDEX_HTML.matchAll(/\s(on[a-z]+)=["']/gi)].map((m) => m[1]);
  assert.deepEqual(inlineHandlers, [], `Inline HTML event handlers are forbidden: ${inlineHandlers.join(", ")}`);

  // 4. site.webmanifest icon paths must be ./-relative and exist
  const webmanifest = JSON.parse(fs.readFileSync(path.join(ROOT, "site.webmanifest"), "utf8"));
  for (const icon of webmanifest.icons || []) {
    assert.ok(typeof icon.src === "string" && icon.src.startsWith("./"), `Webmanifest icon must be ./-relative: ${icon.src}`);
    assert.ok(fs.existsSync(path.join(ROOT, icon.src.slice(2))), `Webmanifest icon missing: ${icon.src}`);
  }
});

test("Security invariants: zero eval/Function/document.write, audited innerHTML inventory, and try/catch-guarded storage", () => {
  // Explicit audited count of .innerHTML assignments per src file so any new site triggers review
  const ALLOWED_INNER_HTML_COUNTS = {
    "main.js": 3,
    "ui.js": 7,
  };

  for (const file of SRC_FILES) {
    const txt = readSrc(file);
    assert.equal(/\beval\s*\(/.test(txt), false, `Forbidden eval() in ${file}`);
    assert.equal(/\bnew\s+Function\s*\(/.test(txt), false, `Forbidden new Function() in ${file}`);
    assert.equal(/\bdocument\.write\s*\(/.test(txt), false, `Forbidden document.write() in ${file}`);

    const innerHits = txt.match(/\.innerHTML\s*=/g) || [];
    const expectedCount = ALLOWED_INNER_HTML_COUNTS[file] || 0;
    assert.equal(
      innerHits.length,
      expectedCount,
      `Unexpected .innerHTML assignment count in ${file}: found ${innerHits.length}, expected ${expectedCount}. Verify escaping before updating the allowlist.`
    );

    // Every direct localStorage / sessionStorage access must live inside a try { ... } block
    const storageRe = /\b(?:localStorage|sessionStorage)\b/g;
    let m;
    while ((m = storageRe.exec(txt)) !== null) {
      // Skip comments & string literals referencing storage names
      const lineStart = txt.lastIndexOf("\n", m.index) + 1;
      const linePrefix = txt.slice(lineStart, m.index);
      if (linePrefix.includes("//") || linePrefix.trimStart().startsWith("*")) continue;

      // Walk backwards tracking brace depth to confirm an enclosing `try {`
      let depth = 0;
      let inTry = false;
      for (let i = m.index - 1; i >= 0; i--) {
        const ch = txt[i];
        if (ch === "}") {
          depth++;
        } else if (ch === "{") {
          if (depth === 0) {
            const beforeBrace = txt.slice(Math.max(0, i - 16), i).trimEnd();
            if (/\btry$/.test(beforeBrace)) {
              inTry = true;
              break;
            }
          } else {
            depth--;
          }
        }
      }
      const lineNo = txt.slice(0, m.index).split("\n").length;
      assert.ok(inTry, `Unguarded ${m[0]} access at src/${file}:${lineNo} (must be inside try/catch)`);
    }
  }
});

test("CSS custom properties in styles/app.css are all defined or explicitly JS-managed", () => {
  const JS_MANAGED_VARS = new Set(["--exo-color", "--r-accent", "--hud-ambient"]);
  const defined = new Set([...APP_CSS.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
  const used = [...new Set([...APP_CSS.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  const undefinedVars = used.filter((v) => !defined.has(v) && !JS_MANAGED_VARS.has(v));
  assert.deepEqual(undefinedVars, [], `Undefined CSS custom properties in styles/app.css: ${undefinedVars.join(", ")}`);

  // Guard against ResizeObserver feedback loops: .topbar must never size itself using
  // --topbar-h, which src/main.js writes inline from .topbar's measured height.
  const topbarRules = [...APP_CSS.matchAll(/(?:^|[}\s])\.topbar\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(topbarRules.length > 0, "Expected at least one .topbar rule in styles/app.css");
  for (const body of topbarRules) {
    assert.equal(
      /\b(?:min-|max-)?height\s*:[^;]*var\(\s*--topbar-h\b/.test(body),
      false,
      ".topbar height must not reference --topbar-h (ResizeObserver feedback loop on narrow->desktop resize)"
    );
  }
});

test("Static data/ packs are internally consistent (manifest, levels, navPacks, navBounds, aliases, nodes, defaults, cascade-spawns)", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "manifest.json"), "utf8"));
  const navBounds = readGzJson(path.join(DATA_DIR, "nav-bounds.json.gz"));
  const nodes = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "nodes.json"), "utf8"));
  const roomDefaults = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "room-defaults.json"), "utf8"));
  const cascadeSpawns = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "cascade-spawns.json"), "utf8"));

  const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

  // 1. Every region & navPack referenced by manifest exists on disk and decompresses cleanly
  let totalLevels = 0;
  const allLevelPaths = new Set();
  for (const [region, fname] of Object.entries(manifest.regions)) {
    const full = path.join(DATA_DIR, "levels", fname);
    assert.ok(fs.existsSync(full), `Missing level pack for region ${region}: ${fname}`);
    const data = readGzJson(full);
    const keys = Object.keys(data);
    assert.ok(keys.length > 0, `Empty level pack: ${fname}`);
    totalLevels += keys.length;
    for (const lp of keys) allLevelPaths.add(lp);
  }
  assert.equal(totalLevels, manifest.levelCount, `manifest.levelCount (${manifest.levelCount}) != actual (${totalLevels})`);

  for (const [pack, fname] of Object.entries(manifest.navPacks)) {
    const full = path.join(DATA_DIR, "nav", fname);
    assert.ok(fs.existsSync(full), `Missing nav pack ${pack}: ${fname}`);
    assert.ok(fs.statSync(full).size > 20, `Truncated nav pack: ${fname}`);
  }

  for (const [prefix, pack] of Object.entries(manifest.navPrefixes)) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(manifest.navPacks, pack),
      `navPrefixes["${prefix}"] points to missing navPack "${pack}"`
    );
  }

  for (const [variant, target] of Object.entries(manifest.navAliases)) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(navBounds, target),
      `navAliases["${variant}"] points to target missing from nav-bounds: ${target}`
    );
  }

  // 2. nodes.json keys & shapes
  for (const [k, v] of Object.entries(nodes)) {
    assert.equal(UNSAFE_KEYS.has(k), false, `Unsafe key in nodes.json: ${k}`);
    assert.ok(v && typeof v.name === "string" && v.name.length > 0, `Invalid node entry for ${k}`);
  }

  // 3. room-defaults.json colors & keys
  for (const [lp, entry] of Object.entries(roomDefaults.tilesets || {})) {
    assert.equal(UNSAFE_KEYS.has(lp), false, `Unsafe tileset key in room-defaults.json: ${lp}`);
    for (const [room, info] of Object.entries(entry.rooms || {})) {
      assert.equal(UNSAFE_KEYS.has(room), false, `Unsafe room key in room-defaults.json: ${room}`);
      if (info.color != null) {
        assert.ok(normalizeHexColor(info.color), `Invalid default hex color for ${lp}/${room}: ${info.color}`);
      }
    }
  }

  // 4. cascade-spawns.json levels exist and all spawn coordinates are finite 3D vectors
  for (const [lp, rooms] of Object.entries(cascadeSpawns.levels || {})) {
    assert.ok(allLevelPaths.has(lp), `cascade-spawns.json references unknown level: ${lp}`);
    for (const [room, info] of Object.entries(rooms)) {
      assert.ok(Array.isArray(info.points) && info.points.length > 0, `Empty spawn points for ${lp}/${room}`);
      for (const pt of info.points) {
        assert.ok(
          Array.isArray(pt) && pt.length === 3 && pt.every(Number.isFinite),
          `Non-finite spawn point in ${lp}/${room}: ${JSON.stringify(pt)}`
        );
      }
    }
  }
});

test("Watcher version parity: watcher.pyw WATCHER_VERSION matches src/live-bridge.js LATEST_WATCHER_VERSION", () => {
  const watcherSrc = fs.readFileSync(path.join(ROOT, "watcher.pyw"), "utf8");
  const m = watcherSrc.match(/^WATCHER_VERSION\s*=\s*(\d+)\b/m);
  assert.ok(m, "Could not find WATCHER_VERSION = <int> in watcher.pyw");
  const pyVersion = Number(m[1]);
  assert.ok(Number.isInteger(pyVersion) && pyVersion >= MIN_WATCHER_VERSION, `Invalid watcher.pyw version: ${pyVersion}`);
  assert.equal(
    pyVersion,
    LATEST_WATCHER_VERSION,
    `watcher.pyw WATCHER_VERSION (${pyVersion}) != src/live-bridge.js LATEST_WATCHER_VERSION (${LATEST_WATCHER_VERSION})`
  );
});

test("Renderer overlay invariant: cached label sprites draw at exact sub-pixel coordinates without integer rounding", () => {
  const overlaySrc = readSrc("renderer-overlay.js");
  const drawCalls = [...overlaySrc.matchAll(/ctx\.drawImage\s*\(([^)]*)\)/g)].map((m) => m[1]);
  assert.ok(drawCalls.length > 0, "Expected at least one ctx.drawImage(...) call in src/renderer-overlay.js");
  for (const args of drawCalls) {
    assert.equal(
      /\bMath\.(?:round|floor|ceil|trunc)\s*\(/.test(args) || /\|\s*0\b/.test(args),
      false,
      `ctx.drawImage(${args}) must not snap label coordinates to integer pixels (causes 1px stair-step jitter during zoom/orbit)`
    );
  }
});

test("Renderer ink invariant: architectural outlines use anti-aliased instanced quads instead of aliased gl.LINES", () => {
  const rendererSrc = readSrc("renderer.js");
  assert.equal(
    /\bgl\.LINES\b/.test(rendererSrc),
    false,
    "src/renderer.js must not draw raw gl.LINES (causes binary aliased pixel-popping on ANGLE/D3D11 during zoom)"
  );
  assert.ok(
    /drawArraysInstanced\s*\(\s*gl\.TRIANGLE_STRIP/.test(rendererSrc),
    "src/renderer.js should render architectural ink lines via instanced anti-aliased TRIANGLE_STRIP quads"
  );
});

test("Renderer palette invariant: non-connector rooms always receive full gouache tint regardless of callout/exo metadata", () => {
  const CONNECTOR_CATS = new Set(["C", "L", "Lg"]);
  // Every placed room category emitted by decodeLpCode (CATEGORY_CODES[0..7]) plus Lg and fallbacks
  const placedCats = [...CATEGORY_CODES.slice(0, 8), "Lg"];

  for (const cat of placedCats) {
    const bareTint = getRoomIdleTint({ cat }, null);
    const namedTint = getRoomIdleTint({ cat }, { callout: "Named Room" });
    const exoTint = getRoomIdleTint({ cat }, { callout: "Named Room", exos: 3 });
    const coloredTint = getRoomIdleTint({ cat }, { color: "#38bdf8" });

    assert.equal(
      bareTint,
      namedTint,
      `Category "${cat}" idle tint must not drop when unnamed (got bare=${bareTint}, named=${namedTint})`
    );
    assert.equal(
      bareTint,
      exoTint,
      `Category "${cat}" idle tint must not depend on Exolizer counts (got bare=${bareTint}, exo=${exoTint})`
    );
    assert.ok(
      coloredTint >= 0.76,
      `Category "${cat}" with a custom per-room color must keep high tint (>= 0.76), got ${coloredTint}`
    );

    if (CONNECTOR_CATS.has(cat)) {
      assert.ok(
        bareTint <= 0.30,
        `Connector category "${cat}" should stay subtly tinted (<= 0.30), got ${bareTint}`
      );
    } else {
      assert.ok(
        bareTint >= 0.70,
        `Non-connector room category "${cat}" must render with full gouache tint (>= 0.70), got ${bareTint}`
      );
    }
  }

  // Intermediate ("I") rooms across non-Cascade tilesets must match DEFAULT room color & tint
  assert.equal(getRoomColorHex({ cat: "I" }, null), getCategoryColor("DEFAULT"));
  assert.equal(getRoomIdleTint({ cat: "I" }, null), CATEGORY_TINT.DEFAULT);

  // Prototype-pollution / missing category keys safely fall back to DEFAULT
  for (const badCat of [undefined, null, "", "DEFAULT", "__proto__", "constructor", "toString"]) {
    assert.equal(getCategoryColor(badCat), DEFAULT_CATEGORY_COLORS.DEFAULT);
    assert.equal(getRoomIdleTint({ cat: badCat }, null), CATEGORY_TINT.DEFAULT);
  }
});
