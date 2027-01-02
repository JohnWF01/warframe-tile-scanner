/**
 * Architectural gouache / technical drafting color palette & room-tint helpers
 * shared between the WebGL2 renderer, 2D overlay, and UI settings panels.
 */

import { hexToRgba, normalizeHexColor } from "./room-labels.js";

export const DEFAULT_CAMERA_SETTINGS = {
  orbitSensitivity: 1.0,
  zoomSensitivity: 1.0,
  invertOrbitY: false,
};

export const DEFAULT_VISUAL_SETTINGS = {
  shadows: true, // Crisp overhead architectural cast shadows from upper decks onto lower floors
};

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
  DOOR: "#d63838",    // Crisp vermilion-red diamond with technical ink outline
};

export const CATEGORY_COLORS = {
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
  DOOR: { stroke: "#d63838", fill: "rgba(214, 56, 56, 0.96)", badge: "#d63838" },
};

export const CATEGORY_TINT = {
  S: 0.86,
  E: 0.88,
  O: 0.84,
  B: 0.84,
  D: 0.72,
  DEFAULT: 0.80,
  C: 0.22,
  L: 0.22,
  Lg: 0.22,
};

let _categoryColorsVersion = 0;

export function getCategoryColorsVersion() {
  return _categoryColorsVersion;
}

export function getCategoryColor(cat) {
  return (CATEGORY_COLORS[cat] || CATEGORY_COLORS.DEFAULT).stroke;
}

export function applyCategoryColors(customColors = {}) {
  _categoryColorsVersion++;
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

export function hexToRgb01(hex) {
  const clean = String(hex || "").replace("#", "");
  if (clean.length !== 6) return [0.58, 0.64, 0.72];
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)
    ? [r, g, b]
    : [0.58, 0.64, 0.72];
}

function hexNib(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/**
 * Zero-allocation hex color parser writing 3 RGB bytes directly into a Uint8Array.
 */
export function writeHexRgbBytes(hex, out, offset) {
  if (typeof hex === "string") {
    const start = hex.charCodeAt(0) === 35 ? 1 : 0;
    if (hex.length - start === 6) {
      const r0 = hexNib(hex.charCodeAt(start));
      const r1 = hexNib(hex.charCodeAt(start + 1));
      const g0 = hexNib(hex.charCodeAt(start + 2));
      const g1 = hexNib(hex.charCodeAt(start + 3));
      const b0 = hexNib(hex.charCodeAt(start + 4));
      const b1 = hexNib(hex.charCodeAt(start + 5));
      if ((r0 | r1 | g0 | g1 | b0 | b1) >= 0) {
        out[offset] = (r0 << 4) | r1;
        out[offset + 1] = (g0 << 4) | g1;
        out[offset + 2] = (b0 << 4) | b1;
        return;
      }
    }
  }
  out[offset] = 148;
  out[offset + 1] = 163;
  out[offset + 2] = 184;
}

export function getRoomColorHex(room, info) {
  if (info?.color) return info.color;
  return (CATEGORY_COLORS[room.cat] || CATEGORY_COLORS.DEFAULT).stroke;
}

// Idle floor tint strength by importance: Spawn/Extraction & named landmarks show crisp gouache washes;
// ordinary connectors recede into warm architectural drafting stone.
export function getRoomIdleTint(room, info) {
  const catTint = CATEGORY_TINT[room?.cat] ?? CATEGORY_TINT.DEFAULT;
  if (info?.color) return Math.max(0.76, catTint);
  const isDefaultCat = !room?.cat || room.cat === "DEFAULT" || !CATEGORY_COLORS[room.cat];
  if (isDefaultCat && !info?.callout && (info?.exos === null || info?.exos === undefined)) {
    return 0.22;
  }
  return catTint;
}
