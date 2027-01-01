/**
 * HiDPI 2D overlay canvas renderer for razor-sharp doorway connectors,
 * depth-sorted Void Cascade Exolizer beacons, and cached architectural room callouts.
 */

import { hexToRgba } from "./room-labels.js";
import { clamp, projectPoint3D } from "./renderer-geometry.js";
import { CATEGORY_COLORS, DEFAULT_CATEGORY_COLORS } from "./renderer-palette.js";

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
  }

  clearCache() {
    this._labelSpriteCache.clear();
  }

  render(state, vp) {
    const ctx = this.ctx;
    if (!ctx) return;

    const { dpr, width, height, spatial, summary, options, worldExoSpawns, gpuMeshes, selectedRoomIdx, hoveredHit } = state;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (!spatial) return;
    const { mvp, zoom } = vp;
    const doorScale = clamp(zoom / 3.2, 0.7, 1.45);

    if (options.doors) {
      this._drawDoors(ctx, spatial.doors, selectedRoomIdx, mvp, width, height, doorScale);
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
    const baseFill = hexToRgba(baseHex, 0.92);

    ctx.save();
    for (const d of doors) {
      const p = projectPoint3D(d.pos[0], d.pos[1], d.pos[2], mvp, w, h);
      if (p[0] < -20 || p[0] > w + 20 || p[1] < -20 || p[1] > h + 20) continue;
      const isFocus = selectedRoomIdx === d.from || selectedRoomIdx === d.to;
      const r = (isFocus ? 4.2 : 2.9) * doorScale;
      ctx.beginPath();
      ctx.moveTo(p[0], p[1] - r);
      ctx.lineTo(p[0] + r, p[1]);
      ctx.lineTo(p[0], p[1] + r);
      ctx.lineTo(p[0] - r, p[1]);
      ctx.closePath();
      ctx.lineWidth = isFocus ? 2.3 : 1.8;
      ctx.strokeStyle = "#181310";
      ctx.stroke();
      ctx.fillStyle = isFocus ? "#e5b84b" : baseFill;
      ctx.fill();
    }
    ctx.restore();
  }

  _drawExoSpawns(ctx, worldExoSpawns, selectedRoomIdx, hoveredHit, mvp, w, h, zoom) {
    const exoStyle = CATEGORY_COLORS.EXO || { stroke: "#26d4c8", fill: "rgba(38, 212, 200, 0.34)" };
    const markers = [];
    for (let i = 0; i < worldExoSpawns.length; i++) {
      const entry = worldExoSpawns[i];
      const isSelected = selectedRoomIdx === entry.roomIdx;
      const isHovered = hoveredHit?.kind === "room" && hoveredHit?.idx === entry.roomIdx;
      for (let k = 0; k < entry.points.length; k++) {
        const pt = entry.points[k];
        const p = projectPoint3D(pt[0], pt[1], pt[2], mvp, w, h);
        if (p[0] < -24 || p[0] > w + 24 || p[1] < -24 || p[1] > h + 24) continue;
        markers.push({ sx: p[0], sy: p[1], ndcZ: p[3], isSelected, isHovered });
      }
    }
    markers.sort((a, b) => b.ndcZ - a.ndcZ);

    const baseR = clamp(2.5 + zoom * 0.34, 2.8, 5.0);
    ctx.save();
    for (const m of markers) {
      const r = m.isSelected || m.isHovered ? baseR + 0.85 : baseR;

      if (m.isSelected || m.isHovered) {
        ctx.beginPath();
        ctx.arc(m.sx, m.sy, r + 2.8, 0, Math.PI * 2);
        ctx.strokeStyle = "#181818";
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(m.sx, m.sy, r + 1.35, 0, Math.PI * 2);
      ctx.fillStyle = "#181818";
      ctx.fill();

      ctx.beginPath();
      ctx.arc(m.sx, m.sy, r, 0, Math.PI * 2);
      ctx.fillStyle = m.isSelected ? "#c83b32" : exoStyle.stroke;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(m.sx - r * 0.24, m.sy - r * 0.24, Math.max(0.95, r * 0.30), 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
    }
    ctx.restore();
  }

  _getLabelSprite(title, customColor, catTag, catColor, isSelected, isHovered, hasCallout, dpr) {
    const scale = Math.max(2, Math.min(3, dpr || 1));
    if (this._labelSpriteScale !== scale) {
      this._labelSpriteCache.clear();
      this._labelSpriteScale = scale;
    }
    const key = `${title}\0${customColor || ""}\0${catTag || ""}\0${catColor || ""}\0${isSelected ? 1 : 0}\0${isHovered ? 1 : 0}\0${hasCallout ? 1 : 0}`;
    const cached = this._labelSpriteCache.get(key);
    if (cached) return cached;

    if (typeof document === "undefined") return null;

    const titleFont = isSelected || isHovered
      ? "600 11.5px system-ui, -apple-system, Segoe UI, sans-serif"
      : "600 11px system-ui, -apple-system, Segoe UI, sans-serif";

    const mctx = this.ctx;
    mctx.font = titleFont;
    const titleW = mctx.measureText(title).width;
    const accentW = customColor ? 3 : 0;
    const padL = 8;
    const padR = 8;
    const catW = catTag ? 12 : 0;
    const totalW = Math.ceil(accentW + padL + catW + titleW + padR);
    const pillH = 20;
    const pad = 2;
    const w = totalW + pad * 2;
    const h = pillH + pad * 2;

    const sc = document.createElement("canvas");
    sc.width = Math.ceil(w * scale);
    sc.height = Math.ceil(h * scale);
    const sctx = sc.getContext("2d");
    if (!sctx) return null;

    sctx.setTransform(scale, 0, 0, scale, 0, 0);
    sctx.textBaseline = "middle";

    const x0 = pad;
    const y0 = pad;
    const textY = y0 + pillH * 0.5 + 0.5;

    // Crisp Architectural Technical Callout Tag with sharp ink border & hard offset shadow
    roundRectPath(sctx, x0 + 2, y0 + 2, totalW, pillH, 2.5);
    sctx.fillStyle = "rgba(24, 24, 24, 0.16)";
    sctx.fill();

    roundRectPath(sctx, x0, y0, totalW, pillH, 2.5);
    sctx.fillStyle = isSelected ? "#ffffff" : "rgba(250, 247, 240, 0.96)";
    sctx.fill();

    if (customColor) {
      sctx.save();
      roundRectPath(sctx, x0, y0, totalW, pillH, 2.5);
      sctx.clip();
      const wash = sctx.createLinearGradient(x0, 0, x0 + Math.min(totalW, 84), 0);
      wash.addColorStop(0, hexToRgba(customColor, 0.18));
      wash.addColorStop(1, hexToRgba(customColor, 0));
      sctx.fillStyle = wash;
      sctx.fillRect(x0, y0, totalW, pillH);
      sctx.fillStyle = customColor;
      sctx.fillRect(x0, y0, accentW, pillH);
      sctx.restore();
    }

    roundRectPath(sctx, x0 + 0.5, y0 + 0.5, totalW - 1, pillH - 1, 2.5);
    sctx.strokeStyle = isSelected ? "#c83b32" : "#1a1a1a";
    sctx.lineWidth = isSelected ? 1.6 : 1.15;
    sctx.stroke();

    let curX = x0 + accentW + padL;
    sctx.textAlign = "left";

    if (catTag) {
      sctx.fillStyle = catColor || "#55504a";
      sctx.font = "700 10px ui-monospace, SFMono-Regular, Consolas, monospace";
      sctx.fillText(catTag, curX, textY);
      curX += catW;
    }

    sctx.fillStyle = isSelected ? "#c83b32" : (hasCallout ? "#181818" : "#3a3733");
    sctx.font = titleFont;
    sctx.fillText(title, curX, textY);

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

    const labels = [];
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
      const p = projectPoint3D(cx3, cy3, cz3, mvp, w, h);
      if (p[0] < -120 || p[0] > w + 120 || p[1] < -40 || p[1] > h + 40) continue;

      labels.push({
        rm,
        info,
        isSelected,
        isHovered,
        sx: p[0],
        sy: p[1],
        ndcZ: p[3],
      });
    }

    // Furthest first (larger ndcZ = farther), selected/hovered on top
    labels.sort((a, b) => {
      const pa = a.isSelected ? 2 : (a.isHovered ? 1 : 0);
      const pb = b.isSelected ? 2 : (b.isHovered ? 1 : 0);
      if (pa !== pb) return pa - pb;
      return b.ndcZ - a.ndcZ;
    });

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    for (const lb of labels) {
      const { rm, info, isSelected, isHovered, sx, sy } = lb;
      const title = info?.callout || rm.name;
      const customColor = info?.color || null;
      const catTag = (rm.cat === "S" || rm.cat === "E" || rm.cat === "O") ? rm.cat : null;
      const catColor = catTag ? (CATEGORY_COLORS[catTag]?.badge || "#cbd5e1") : "";

      const sprite = this._getLabelSprite(title, customColor, catTag, catColor, isSelected, isHovered, Boolean(info?.callout), dpr);
      if (sprite) {
        ctx.drawImage(sprite.canvas, sx - sprite.w * 0.5, sy - sprite.h * 0.5, sprite.w, sprite.h);
      }
    }
    ctx.restore();
  }
}
