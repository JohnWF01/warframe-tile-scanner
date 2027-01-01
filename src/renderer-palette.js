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
  DOOR: "#faf6ec",    // Crisp ivory diamond with technical ink outline
};

// Curated clean warm anime/architectural gouache washes for distinct named landmark rooms
// (used only when no custom room color or custom DEFAULT category color is set)
export const ARCH_ROOM_WASHES = [
  "#8dbdb2", // Fresh celadon-mint (e.g. Park)
  "#78a6c8", // Crisp sky-cerulean (e.g. Brig)
  "#d29965", // Warm sunlit terracotta-apricot (e.g. Amphi)
  "#929ec6", // Clean periwinkle-indigo
  "#a3b880", // Warm sunlit sage
];

export const ARCH_ROOM_PRESETS = {
  IntPark: "#8dbdb2",
  IntParkB: "#8dbdb2",
  IntParkC: "#8dbdb2",
  IntCellBlockA: "#78a6c8",
  IntAmphitheatre: "#d29965",
  IntShuttleBay: "#78a6c8",
  IntSchool: "#d29965",
  IntHydroponics: "#8dbdb2",
  IntCargoBay: "#a3b880",
  IntLivingQuarters: "#929ec6",
  IntIndoctrinationHall: "#d29965",
  IntMelicaLab: "#929ec6",
  IntLunaroCourt: "#78a6c8",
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
  DOOR: { stroke: "#faf6ec", fill: "rgba(250, 246, 236, 0.96)", badge: "#faf6ec" },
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

export function getCategoryColor(cat) {
  return (CATEGORY_COLORS[cat] || CATEGORY_COLORS.DEFAULT).stroke;
}

export function applyCategoryColors(customColors = {}) {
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

export function getRoomColorHex(room, info) {
  if (info?.color) return info.color;
  // Give named/Exo landmark rooms distinct architectural gouache washes unless user customized DEFAULT
  if (
    (!room.cat || room.cat === "DEFAULT") &&
    CATEGORY_COLORS.DEFAULT.stroke === DEFAULT_CATEGORY_COLORS.DEFAULT &&
    (info?.callout || (info?.exos !== null && info?.exos !== undefined))
  ) {
    if (ARCH_ROOM_PRESETS[room.name]) return ARCH_ROOM_PRESETS[room.name];
    let h = 0;
    const s = String(room.name || "");
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return ARCH_ROOM_WASHES[Math.abs(h) % ARCH_ROOM_WASHES.length];
  }
  return (CATEGORY_COLORS[room.cat] || CATEGORY_COLORS.DEFAULT).stroke;
}

// Idle floor tint strength by importance: Spawn/Extraction & named landmarks show crisp gouache washes;
// ordinary connectors recede into warm architectural drafting stone.
export function getRoomIdleTint(room, info) {
  const catTint = CATEGORY_TINT[room?.cat] ?? CATEGORY_TINT.DEFAULT;
  if (info?.color) return Math.max(0.76, catTint);
  if ((!room?.cat || room.cat === "DEFAULT") && !info?.callout && (info?.exos === null || info?.exos === undefined)) {
    return 0.22;
  }
  return catTint;
}
