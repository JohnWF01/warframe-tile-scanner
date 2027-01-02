/**
 * HiDPI 2D overlay canvas renderer for razor-sharp doorway connectors,
 * depth-sorted Void Cascade Exolizer beacons, and cached architectural room callouts.
 */

import { hexToRgba } from "./room-labels.js";
import { clamp, projectPoint3DInto } from "./renderer-geometry.js";
import { CATEGORY_COLORS, DEFAULT_CATEGORY_COLORS } from "./renderer-palette.js";

const _proj = new Float64Array(4);
const TWO_PI = Math.PI * 2;

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

export class MapOverlayRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext("2d") : null;
    this._labelSpriteCache = new Map();
    this._labelSpriteScale = 0;
    this._cachedDoorHex = "";
    this._cachedDoorFill = "";
    this._exoMarkers = [];
    this._labels = [];
  }

  clearCache() {
    this._labelSpriteCache.clear();
  }

  render(state, vp) {
    const ctx = this.ctx;
    if (!ctx) return;

    const { dpr, width, height, spatial, summary, options, worldExoSpawns, worldDoors, gpuMeshes, selectedRoomIdx, hoveredHit } = state;
    const scaleX = (this.canvas && width > 0 && this.canvas.width > 0) ? (this.canvas.width / width) : dpr;
    const scaleY = (this.canvas && height > 0 && this.canvas.height > 0) ? (this.canvas.height / height) : dpr;
    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (!spatial) return;
    const { mvp, zoom } = vp;
    const doorScale = clamp(zoom / 3.2, 0.7, 1.45);

    if (options.doors) {
      this._drawDoors(ctx, worldDoors || spatial.doors, selectedRoomIdx, mvp, width, height, doorScale);
    }

    if (options.exos && worldExoSpawns.length > 0) {
      this._drawExoSpawns(ctx, worldExoSpawns, selectedRoomIdx, hoveredHit, mvp, width, height, zoom);
    }

    if (options.labelMode !== "off") {
      this._drawLabels(ctx, spatial.rooms, summary, gpuMeshes, options.labelMode, selectedRoomIdx, hoveredHit, mvp, width, height, zoom, dpr);
    }
  }

  _drawDoors(ctx, doors, selectedRoomIdx, mvp, w, h, doorScale) {
    const baseHex = (CATEGORY_COLORS.DOOR && CATEGORY_COLORS.DOOR.stroke) || DEFAULT_CATEGORY_COLORS.DOOR;
    if (baseHex !== this._cachedDoorHex) {
      this._cachedDoorHex = baseHex;
      this._cachedDoorFill = hexToRgba(baseHex, 0.92);
    }
    const baseFill = this._cachedDoorFill;
    const baseR = 2.9 * doorScale;
    const focusR = 4.2 * doorScale;

    let hasBase = false;
    let hasFocus = false;
    ctx.save();

    // Pass 1: batch all unfocused doors into a single Canvas2D path (1 stroke + 1 fill)
    ctx.beginPath();
    for (let i = 0; i < doors.length; i++) {
      const d = doors[i];
      if (selectedRoomIdx === d.from || selectedRoomIdx === d.to) {
        hasFocus = true;
        continue;
      }
      projectPoint3DInto(d.pos[0], d.pos[1], d.pos[2], mvp, w, h, _proj);
      const px = _proj[0], py = _proj[1];
      if (px < -20 || px > w + 20 || py < -20 || py > h + 20) continue;
      hasBase = true;
      ctx.moveTo(px, py - baseR);
      ctx.lineTo(px + baseR, py);
      ctx.lineTo(px, py + baseR);
      ctx.lineTo(px - baseR, py);
      ctx.closePath();
    }
    if (hasBase) {
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = "#181310";
      ctx.stroke();
      ctx.fillStyle = baseFill;
      ctx.fill();
    }

    // Pass 2: batch focused doors on top (1 stroke + 1 fill)
    if (hasFocus) {
      let drewFocus = false;
      ctx.beginPath();
      for (let i = 0; i < doors.length; i++) {
        const d = doors[i];
        if (selectedRoomIdx !== d.from && selectedRoomIdx !== d.to) continue;
        projectPoint3DInto(d.pos[0], d.pos[1], d.pos[2], mvp, w, h, _proj);
        const px = _proj[0], py = _proj[1];
        if (px < -20 || px > w + 20 || py < -20 || py > h + 20) continue;
        drewFocus = true;
        ctx.moveTo(px, py - focusR);
        ctx.lineTo(px + focusR, py);
        ctx.lineTo(px, py + focusR);
        ctx.lineTo(px - focusR, py);
        ctx.closePath();
      }
      if (drewFocus) {
        ctx.lineWidth = 2.3;
        ctx.strokeStyle = "#181310";
        ctx.stroke();
        ctx.fillStyle = "#e5b84b";
        ctx.fill();
      }
    }
    ctx.restore();
  }

  _drawExoSpawns(ctx, worldExoSpawns, selectedRoomIdx, hoveredHit, mvp, w, h, zoom) {
    const exoStyle = CATEGORY_COLORS.EXO || { stroke: "#26d4c8", fill: "rgba(38, 212, 200, 0.34)" };
    const markers = this._exoMarkers;
    markers.length = 0;
    let hasFocused = false;

    for (let i = 0; i < worldExoSpawns.length; i++) {
      const entry = worldExoSpawns[i];
      const isSelected = selectedRoomIdx === entry.roomIdx;
      const isHovered = hoveredHit?.kind === "room" && hoveredHit?.idx === entry.roomIdx;
      if (isSelected || isHovered) hasFocused = true;
      const pts = entry.points;
      for (let k = 0; k < pts.length; k++) {
        const pt = pts[k];
        projectPoint3DInto(pt[0], pt[1], pt[2], mvp, w, h, _proj);
        const px = _proj[0], py = _proj[1];
        if (px < -24 || px > w + 24 || py < -24 || py > h + 24) continue;
        markers.push({ sx: px, sy: py, ndcZ: _proj[3], isSelected, isHovered });
      }
    }
    if (markers.length === 0) return;

    const baseR = clamp(2.5 + zoom * 0.34, 2.8, 5.0);
    ctx.save();

    if (!hasFocused) {
      // Fast batched 3-fill path when no room is selected/hovered (99% of orbit/pan/zoom frames)
      const outerR = baseR + 1.35;
      const specOff = baseR * 0.24;
      const specR = Math.max(0.95, baseR * 0.30);

      ctx.beginPath();
      for (let i = 0; i < markers.length; i++) {
        const m = markers[i];
        ctx.moveTo(m.sx + outerR, m.sy);
        ctx.arc(m.sx, m.sy, outerR, 0, TWO_PI);
      }
      ctx.fillStyle = "#181818";
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i < markers.length; i++) {
        const m = markers[i];
        ctx.moveTo(m.sx + baseR, m.sy);
        ctx.arc(m.sx, m.sy, baseR, 0, TWO_PI);
      }
      ctx.fillStyle = exoStyle.stroke;
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i < markers.length; i++) {
        const m = markers[i];
        const hx = m.sx - specOff;
        const hy = m.sy - specOff;
        ctx.moveTo(hx + specR, hy);
        ctx.arc(hx, hy, specR, 0, TWO_PI);
      }
      ctx.fillStyle = "#ffffff";
      ctx.fill();
    } else {
      markers.sort((a, b) => b.ndcZ - a.ndcZ);
      for (let i = 0; i < markers.length; i++) {
        const m = markers[i];
        const r = m.isSelected || m.isHovered ? baseR + 0.85 : baseR;

        if (m.isSelected || m.isHovered) {
          ctx.beginPath();
          ctx.arc(m.sx, m.sy, r + 2.8, 0, TWO_PI);
          ctx.strokeStyle = "#181818";
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }

        ctx.beginPath();
        ctx.arc(m.sx, m.sy, r + 1.35, 0, TWO_PI);
        ctx.fillStyle = "#181818";
        ctx.fill();

        ctx.beginPath();
        ctx.arc(m.sx, m.sy, r, 0, TWO_PI);
        ctx.fillStyle = m.isSelected ? "#c83b32" : exoStyle.stroke;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(m.sx - r * 0.24, m.sy - r * 0.24, Math.max(0.95, r * 0.30), 0, TWO_PI);
        ctx.fillStyle = "#ffffff";
        ctx.fill();
      }
    }
    ctx.restore();
  }

  _getLabelSprite(title, customColor, catTag, catColor, isSelected, isHovered, hasCallout, dpr) {
    const scale = Math.max(2, Math.min(3, Math.ceil((dpr || 1) * 1.5)));
    if (this._labelSpriteScale !== scale) {
      this._labelSpriteCache.clear();
      this._labelSpriteScale = scale;
    }
    const key = `${title}\0${customColor || ""}\0${catTag || ""}\0${catColor || ""}\0${isSelected ? 1 : 0}\0${isHovered ? 1 : 0}\0${hasCallout ? 1 : 0}`;
    const cached = this._labelSpriteCache.get(key);
    if (cached) return cached;

    if (typeof document === "undefined") return null;

    // Consistent typography matching the architectural drafting workspace (never resizes on hover)
    const isLandmark = Boolean(hasCallout || isSelected);
    const titleFont = isLandmark
      ? '700 12.5px "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
      : '600 10.5px "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

    const mctx = this.ctx;
    mctx.font = titleFont;
    const titleW = mctx.measureText(title).width;

    const dotSlot = customColor ? 11 : 0;
    const catBoxW = catTag ? 14 : 0;
    const catGap = catTag ? 5 : 0;
    const contentW = dotSlot + catBoxW + catGap + titleW;

    const padX = isSelected ? 7 : 6;
    const padY = isSelected ? 3 : 5;
    const textH = isLandmark ? 15 : 13;
    const innerW = Math.ceil(contentW + padX * 2);
    const innerH = textH + padY * 2;
    const margin = 4; // Generous transparent gutter for clean bilinear sub-pixel sampling
    const w = innerW + margin * 2;
    const h = innerH + margin * 2;

    const sc = document.createElement("canvas");
    sc.width = Math.ceil(w * scale);
    sc.height = Math.ceil(h * scale);
    const sctx = sc.getContext("2d");
    if (!sctx) return null;

    sctx.setTransform(scale, 0, 0, scale, 0, 0);
    sctx.textBaseline = "middle";
    sctx.textAlign = "left";

    const x0 = margin;
    const y0 = margin;
    const cy = y0 + innerH * 0.5;
    const textY = cy + 0.5;
    let curX = x0 + padX;

    if (isSelected) {
      // Selected room: compact dark architectural ink stamp matching the workspace header language
      const pillH = 20;
      const py = cy - pillH * 0.5;
      roundRectPath(sctx, x0, py, innerW, pillH, 2.5);
      sctx.fillStyle = "rgba(24, 24, 24, 0.94)";
      sctx.fill();

      roundRectPath(sctx, x0 + 0.5, py + 0.5, innerW - 1, pillH - 1, 2.5);
      sctx.strokeStyle = customColor || "#17a598";
      sctx.lineWidth = 1.15;
      sctx.stroke();

      if (customColor) {
        sctx.beginPath();
        sctx.arc(curX + 3.5, cy, 3.0, 0, TWO_PI);
        sctx.fillStyle = customColor;
        sctx.fill();
        curX += dotSlot;
      }

      if (catTag) {
        const tagY = cy - 6.5;
        roundRectPath(sctx, curX, tagY, catBoxW, 13, 2);
        sctx.fillStyle = catColor || "#7ea3b8";
        sctx.fill();
        sctx.fillStyle = "#181818";
        sctx.font = '700 9px "IBM Plex Mono", ui-monospace, SFMono-Regular, Consolas, monospace';
        sctx.textAlign = "center";
        sctx.fillText(catTag, curX + catBoxW * 0.5, textY);
        sctx.textAlign = "left";
        curX += catBoxW + catGap;
      }

      sctx.fillStyle = "#faf7f0";
      sctx.font = titleFont;
      sctx.fillText(title, curX, textY);
    } else {
      // Native cartographic drafting lettering: inked directly onto the plan with a tight
      // warm drafting-paper knockout halo so rooms & geometry stay unobstructed.
      if (customColor) {
        const dx = curX + 3.5;
        sctx.beginPath();
        sctx.arc(dx, cy, 4.9, 0, TWO_PI);
        sctx.fillStyle = "rgba(248, 244, 234, 0.92)";
        sctx.fill();

        sctx.beginPath();
        sctx.arc(dx, cy, 3.5, 0, TWO_PI);
        sctx.fillStyle = "#181818";
        sctx.fill();

        sctx.beginPath();
        sctx.arc(dx, cy, 2.5, 0, TWO_PI);
        sctx.fillStyle = customColor;
        sctx.fill();
        curX += dotSlot;
      }

      if (catTag) {
        const tagY = cy - 6.5;
        roundRectPath(sctx, curX - 1.25, tagY - 1.25, catBoxW + 2.5, 15.5, 2.5);
        sctx.fillStyle = "rgba(248, 244, 234, 0.92)";
        sctx.fill();

        roundRectPath(sctx, curX, tagY, catBoxW, 13, 2);
        sctx.fillStyle = catColor || "#7ea3b8";
        sctx.fill();
        sctx.strokeStyle = "#181818";
        sctx.lineWidth = 1;
        sctx.stroke();

        sctx.fillStyle = "#faf7f0";
        sctx.font = '700 9px "IBM Plex Mono", ui-monospace, SFMono-Regular, Consolas, monospace';
        sctx.textAlign = "center";
        sctx.fillText(catTag, curX + catBoxW * 0.5, textY);
        sctx.textAlign = "left";
        curX += catBoxW + catGap;
      }

      sctx.font = titleFont;
      sctx.lineJoin = "round";
      sctx.lineCap = "round";
      sctx.miterLimit = 2;

      // Pass 1: subtle warm-paper buffer to separate ink lettering from crossing room lines
      if (typeof sctx.strokeText === "function") {
        sctx.strokeStyle = "rgba(245, 240, 227, 0.58)";
        sctx.lineWidth = isLandmark ? 4.4 : 3.6;
        sctx.strokeText(title, curX, textY);

        // Pass 2: tight crisp warm-ivory collar for high contrast without boxy puffiness
        sctx.strokeStyle = "rgba(250, 247, 240, 0.96)";
        sctx.lineWidth = isLandmark ? 2.6 : 2.2;
        sctx.strokeText(title, curX, textY);
      }

      // Pass 3: crisp archival drafting ink glyphs
      sctx.fillStyle = isLandmark ? "#161412" : "#2c2824";
      sctx.fillText(title, curX, textY);

      // Subtle architectural underline rule on hover (zero width/layout shift)
      if (isHovered) {
        const uy = cy + (isLandmark ? 8.5 : 7.5);
        sctx.beginPath();
        sctx.moveTo(curX, uy);
        sctx.lineTo(curX + titleW, uy);
        sctx.strokeStyle = "rgba(250, 247, 240, 0.94)";
        sctx.lineWidth = 3.2;
        sctx.stroke();

        sctx.beginPath();
        sctx.moveTo(curX, uy);
        sctx.lineTo(curX + titleW, uy);
        sctx.strokeStyle = customColor || "#17a598";
        sctx.lineWidth = 1.5;
        sctx.stroke();
      }
    }

    if (this._labelSpriteCache.size >= 256) {
      this._labelSpriteCache.clear();
    }
    const entry = { canvas: sc, w, h };
    this._labelSpriteCache.set(key, entry);
    return entry;
  }

  _drawLabels(ctx, rooms, summary, gpuMeshes, labelMode, selectedRoomIdx, hoveredHit, mvp, w, h, zoom, dpr) {
    const roomInfos = summary?.roomInfos || [];
    const namedOnly = labelMode === "named";

    const labels = this._labels;
    labels.length = 0;
    for (let i = 0; i < rooms.length; i++) {
      const rm = rooms[i];
      const info = roomInfos[i] || null;
      const isSelected = selectedRoomIdx === rm.idx;
      const isHovered = hoveredHit?.kind === "room" && hoveredHit?.idx === rm.idx;
      const hasExoCount = info?.exos !== null && info?.exos !== undefined;
      const hasCustomOrExo = Boolean(info?.callout || info?.color || hasExoCount);

      if (namedOnly) {
        if (!info?.callout && !isSelected) continue;
      } else {
        const isConn = rm.cat === "C" || rm.cat === "L" || rm.cat === "Lg";
        if (isConn && !hasCustomOrExo && !isSelected && !isHovered && zoom < 1.8) {
          continue;
        }
      }

      const mesh = gpuMeshes.get(`r:${rm.idx}`);
      const cx3 = mesh ? mesh.meanCenter[0] : rm.portalCenter[0];
      const cy3 = mesh ? mesh.meanY + 1.5 : rm.portalCenter[1];
      const cz3 = mesh ? mesh.meanCenter[2] : rm.portalCenter[2];
      projectPoint3DInto(cx3, cy3, cz3, mvp, w, h, _proj);
      const px = _proj[0], py = _proj[1];
      if (px < -120 || px > w + 120 || py < -40 || py > h + 40) continue;

      labels.push({
        rm,
        info,
        isSelected,
        isHovered,
        sx: px,
        sy: py,
        ndcZ: _proj[3],
      });
    }
    if (labels.length === 0) return;

    // Furthest first (larger ndcZ = farther), selected/hovered on top
    if (labels.length > 1) {
      labels.sort((a, b) => {
        const pa = a.isSelected ? 2 : (a.isHovered ? 1 : 0);
        const pb = b.isSelected ? 2 : (b.isHovered ? 1 : 0);
        if (pa !== pb) return pa - pb;
        return b.ndcZ - a.ndcZ;
      });
    }

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    for (let i = 0; i < labels.length; i++) {
      const { rm, info, isSelected, isHovered, sx, sy } = labels[i];
      const title = info?.callout || rm.name;
      const customColor = info?.color || null;
      const catTag = (rm.cat === "S" || rm.cat === "E" || rm.cat === "O") ? rm.cat : null;
      const catColor = catTag ? (CATEGORY_COLORS[catTag]?.badge || "#cbd5e1") : "";

      const sprite = this._getLabelSprite(title, customColor, catTag, catColor, isSelected, isHovered, Boolean(info?.callout), dpr);
      if (sprite) {
        // Keep exact sub-pixel coordinates (never Math.round) so labels glide smoothly with WebGL2 geometry
        ctx.drawImage(sprite.canvas, sx - sprite.w * 0.5, sy - sprite.h * 0.5, sprite.w, sprite.h);
      }
    }
    ctx.restore();
  }
}
