/**
 * Streaming, zero-dependency parser for Warframe EE.log files and raw .lp lines.
 * Extracts mission launch node IDs and procedural level layout (.lp) records.
 */

const NODE_MARKER = "launching level for ";
const NODE_PREFIXES = ["SolNode", "ClanNode", "SettlementNode", "TauNode"];
const LP_MARKER = "/Lotus/Levels/Proc/";
const DARK_SECTOR_LAUNCH_PATH = "/Lotus/Levels/DarkSectors/DarkSectorSpawn.level";
const PLAYERSHIP_MARKER = "/Lotus/Levels/Proc/PlayerShip/";
const SPACE_MARKER = "/Lotus/Levels/Proc/Space/";
const INFO_PROC_MARKER = "Sys [Info]: /Lotus/Levels/Proc/";
const STREAM_PROC_PREFIX = "Sys [Info]: ClientImpl::StreamRegion: ";
const STREAM_PROC_MARKER = `${STREAM_PROC_PREFIX}${LP_MARKER}`;
const STREAM_PREFETCH0_RE = /, prefetch=0(?:,|\s|$)/;
const CLIENT_JOIN_MARKER = "Client joining mission in-progress:";
const CLIENT_LOADED_MARKER = "Sys [Info]: Client loaded ";
const CLIENT_LOADED_SUFFIX = " with MissionInfo:";
const HUB_MISSION_MARKER = "EidolonMP.lua: Hub mission";
const LP_PRIO_SUFFIX_RE = /^: \d+, prio: /;
const LP_VALID_RE = /^\/Lotus\/Levels\/Proc\/[A-Za-z0-9_./+-]+\.lp$/;
const LOG_HEADER_RE = / \[(?:Info|Diag|Warning|Error)\]: /;
const MAX_LINE_CHARS = 65536;
// Any valid UTF-8 byte sequence produces >= ceil(bytes / 3) UTF-16 code units.
const MAX_LINE_BYTES = MAX_LINE_CHARS * 3;
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const YIELD_BUDGET_MS = 32;
const EMPTY_U8 = new Uint8Array(0);

const asciiEncoder = new TextEncoder();
const lineDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const LP_NEEDLE = asciiEncoder.encode(LP_MARKER);
const NODE_NEEDLE = asciiEncoder.encode(NODE_MARKER);
const CLIENT_JOIN_NEEDLE = asciiEncoder.encode(CLIENT_JOIN_MARKER);
const CLIENT_LOADED_NEEDLE = asciiEncoder.encode(CLIENT_LOADED_MARKER);
const HUB_MISSION_NEEDLE = asciiEncoder.encode(HUB_MISSION_MARKER);

function buildForwardSkip(needle) {
  const m = needle.length;
  const skip = new Int32Array(256).fill(m);
  for (let i = 0; i < m - 1; i++) {
    skip[needle[i]] = m - 1 - i;
  }
  return skip;
}

function buildBackwardSkip(needle) {
  const m = needle.length;
  const skip = new Int32Array(256).fill(m);
  for (let i = m - 1; i >= 1; i--) {
    skip[needle[i]] = i;
  }
  return skip;
}

const SCAN_NEEDLES = [
  LP_NEEDLE,
  NODE_NEEDLE,
  CLIENT_JOIN_NEEDLE,
  CLIENT_LOADED_NEEDLE,
  HUB_MISSION_NEEDLE,
];
const SCAN_SKIPS_FWD = SCAN_NEEDLES.map(buildForwardSkip);
const SCAN_SKIPS_BWD = SCAN_NEEDLES.map(buildBackwardSkip);

function findBytesForward(buf, start, end, needle, skip) {
  const m = needle.length;
  const last = m - 1;
  const lastByte = needle[last];
  const limit = end - m;
  let i = start;
  while (i <= limit) {
    const c = buf[i + last];
    if (c === lastByte) {
      let j = last - 1;
      while (j >= 0 && buf[i + j] === needle[j]) j--;
      if (j < 0) return i;
    }
    i += skip[c];
  }
  return -1;
}

function findBytesBackward(buf, start, end, needle, skip) {
  const m = needle.length;
  const firstByte = needle[0];
  let i = end - m;
  while (i >= start) {
    const c = buf[i];
    if (c === firstByte) {
      let j = 1;
      while (j < m && buf[i + j] === needle[j]) j++;
      if (j === m) return i;
    }
    i -= skip[c];
  }
  return -1;
}

// Fast ASCII ".lp" (0x2E 0x6C 0x70) check within buf[start..end)
function hasLpExt(buf, start, end) {
  const limit = end - 2;
  for (let i = start; i < limit; i++) {
    if (buf[i] === 46 && buf[i + 1] === 108 && buf[i + 2] === 112) return true;
  }
  return false;
}

function countNewlines(buf) {
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) count++;
  }
  return count;
}

function concatU8(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function decodeLineBytes(buf, start, end, stripBom) {
  let s = start;
  if (stripBom && end - s >= 3 && buf[s] === 0xEF && buf[s + 1] === 0xBB && buf[s + 2] === 0xBF) {
    s += 3;
  }
  if (end - s > MAX_LINE_BYTES) return null;
  return lineDecoder.decode(buf.subarray(s, end));
}

function scanSingleLineBytes(bytes, stripBom, onLine) {
  let end = bytes.length;
  if (end > 0 && bytes[end - 1] === 13) end--;
  if (end === 0 || end > MAX_LINE_BYTES) return false;
  let matched = false;
  for (let k = 1; k < SCAN_NEEDLES.length; k++) {
    if (findBytesForward(bytes, 0, end, SCAN_NEEDLES[k], SCAN_SKIPS_FWD[k]) !== -1) {
      matched = true;
      break;
    }
  }
  if (!matched && (findBytesForward(bytes, 0, end, LP_NEEDLE, SCAN_SKIPS_FWD[0]) === -1 || !hasLpExt(bytes, 0, end))) {
    return false;
  }
  const line = decodeLineBytes(bytes, 0, end, stripBom);
  return line !== null && onLine(line) === true;
}

function scanRegionForward(buf, regionStart, regionEnd, isFileStart, onLine) {
  const n = SCAN_NEEDLES.length;
  const next = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    next[k] = findBytesForward(buf, regionStart, regionEnd, SCAN_NEEDLES[k], SCAN_SKIPS_FWD[k]);
  }

  for (;;) {
    let hit = -1;
    for (let k = 0; k < n; k++) {
      if (next[k] !== -1 && (hit === -1 || next[k] < hit)) hit = next[k];
    }
    if (hit === -1) return false;

    const prevNl = hit > regionStart ? buf.lastIndexOf(10, hit - 1) : -1;
    const lineStart = prevNl >= regionStart ? prevNl + 1 : regionStart;
    const nextNl = buf.indexOf(10, hit);
    const lineEnd = (nextNl !== -1 && nextNl < regionEnd) ? nextNl : regionEnd;
    const trimmedEnd = (lineEnd > lineStart && buf[lineEnd - 1] === 13) ? lineEnd - 1 : lineEnd;
    let hasMetaOnLine = false;
    for (let k = 1; k < n; k++) {
      if (next[k] !== -1 && next[k] < lineEnd) {
        hasMetaOnLine = true;
        break;
      }
    }

    if (trimmedEnd - lineStart <= MAX_LINE_BYTES && (hasMetaOnLine || hasLpExt(buf, lineStart, trimmedEnd))) {
      const line = decodeLineBytes(buf, lineStart, trimmedEnd, isFileStart && lineStart === 0);
      if (line !== null && onLine(line) === true) return true;
    }

    const pos = lineEnd + 1;
    for (let k = 0; k < n; k++) {
      if (next[k] !== -1 && next[k] < pos) {
        next[k] = pos < regionEnd ? findBytesForward(buf, pos, regionEnd, SCAN_NEEDLES[k], SCAN_SKIPS_FWD[k]) : -1;
      }
    }
  }
}

function scanRegionBackward(buf, regionStart, regionEnd, isFileStart, onLine) {
  const n = SCAN_NEEDLES.length;
  const prev = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    prev[k] = findBytesBackward(buf, regionStart, regionEnd, SCAN_NEEDLES[k], SCAN_SKIPS_BWD[k]);
  }

  for (;;) {
    let hit = -1;
    for (let k = 0; k < n; k++) {
      if (prev[k] !== -1 && prev[k] > hit) hit = prev[k];
    }
    if (hit === -1) return false;

    const prevNl = hit > regionStart ? buf.lastIndexOf(10, hit - 1) : -1;
    const lineStart = prevNl >= regionStart ? prevNl + 1 : regionStart;
    const nextNl = buf.indexOf(10, hit);
    const lineEnd = (nextNl !== -1 && nextNl < regionEnd) ? nextNl : regionEnd;
    const trimmedEnd = (lineEnd > lineStart && buf[lineEnd - 1] === 13) ? lineEnd - 1 : lineEnd;
    let hasMetaOnLine = false;
    for (let k = 1; k < n; k++) {
      if (prev[k] !== -1 && prev[k] >= lineStart) {
        hasMetaOnLine = true;
        break;
      }
    }

    if (trimmedEnd - lineStart <= MAX_LINE_BYTES && (hasMetaOnLine || hasLpExt(buf, lineStart, trimmedEnd))) {
      const line = decodeLineBytes(buf, lineStart, trimmedEnd, isFileStart && lineStart === 0);
      if (line !== null && onLine(line) === true) return true;
    }

    const pos = lineStart > regionStart ? lineStart - 1 : regionStart;
    for (let k = 0; k < n; k++) {
      if (prev[k] !== -1 && prev[k] >= pos) {
        prev[k] = pos > regionStart ? findBytesBackward(buf, regionStart, pos, SCAN_NEEDLES[k], SCAN_SKIPS_BWD[k]) : -1;
      }
    }
  }
}

function createAbortError() {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function checkAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

// Detaches short extracted strings from multi-MB parent chunk slices in V8.
function detachStr(s) {
  return s ? s.split("").join("") : "";
}

function normalizeLaunchLevelPath(raw) {
  let p = raw.trim();
  let end = p.length;
  while (end > 0 && p.charCodeAt(end - 1) === 47) end--;
  if (end !== p.length) p = p.slice(0, end);
  if (p.endsWith(".lp")) {
    p = p.slice(0, -3);
  }
  return p;
}

/**
 * Extracts leading EE.log timestamp in seconds (e.g. "142.851 Sys [Info]: ...") if present.
 * @param {string} line
 * @returns {number | null}
 */
function parseLogSeconds(line) {
  let i = 0;
  const len = line.length;
  while (i < len && line.charCodeAt(i) === 32) i++;
  const start = i;
  let seenDot = false;
  while (i < len) {
    const ch = line.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      i++;
    } else if (ch === 46 && !seenDot) {
      seenDot = true;
      i++;
    } else {
      break;
    }
  }
  if (!seenDot || i === start || i >= len || line.charCodeAt(i) !== 32) return null;
  const secs = Number(line.slice(start, i));
  return Number.isFinite(secs) ? secs : null;
}

/**
 * Extracts a prefixed Warframe node ID (SolNode / ClanNode / SettlementNode / TauNode + digits)
 * starting at `start`, returning its base node ID and the end index after any optional `_suffix`.
 * @param {string} text
 * @param {number} start
 * @returns {{ nodeId: string, cur: number } | null}
 */
function parsePrefixedNodeAt(text, start) {
  let prefixLen = 0;
  for (const prefix of NODE_PREFIXES) {
    if (text.startsWith(prefix, start)) {
      prefixLen = prefix.length;
      break;
    }
  }
  if (prefixLen === 0) return null;

  let cur = start + prefixLen;
  if (cur >= text.length) return null;
  const firstDigit = text.charCodeAt(cur);
  if (firstDigit < 48 || firstDigit > 57) return null;

  while (cur < text.length) {
    const ch = text.charCodeAt(cur);
    if (ch < 48 || ch > 57) break;
    cur++;
  }

  const baseEnd = cur;
  // Accept Warframe node suffixes (e.g. SolNode177_EliteAlert, SolNode408_Hard, ClanNode2_Alert)
  if (cur < text.length && text.charCodeAt(cur) === 95) {
    cur++;
    while (cur < text.length) {
      const ch = text.charCodeAt(cur);
      const isWord = (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
      if (!isWord) break;
      cur++;
    }
  }

  return { nodeId: detachStr(text.slice(start, baseEnd)), cur };
}

function parseExactPrefixedNode(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const parsed = parsePrefixedNodeAt(raw, 0);
  return parsed && parsed.cur === raw.length ? parsed.nodeId : null;
}

function isDarkSectorLevelPath(levelPath) {
  return typeof levelPath === "string" && levelPath.endsWith("DarkSector");
}

function isHubLevelPath(levelPath) {
  return typeof levelPath === "string" && levelPath.endsWith("Hub");
}

function matchesActiveNodeLevel(activeLevel, levelPath) {
  return activeLevel === levelPath
    || (activeLevel === DARK_SECTOR_LAUNCH_PATH && isDarkSectorLevelPath(levelPath));
}

function extractClientMissionJsonNode(line, afterIdx, requireLoadedSuffix) {
  const b0 = line.indexOf("{", afterIdx);
  if (b0 === -1) return null;
  let b1 = -1;
  if (requireLoadedSuffix) {
    const sIdx = line.indexOf(CLIENT_LOADED_SUFFIX, b0);
    if (sIdx <= b0 || line.charCodeAt(sIdx - 1) !== 125) return null;
    b1 = sIdx - 1;
  } else {
    b1 = line.lastIndexOf("}");
  }
  if (b1 <= b0 || b1 - b0 > 8192) return null;
  let obj;
  try {
    obj = JSON.parse(line.slice(b0, b1 + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  return parseExactPrefixedNode(obj.name) || parseExactPrefixedNode(obj.hubMission);
}

function extractHubMissionNode(line) {
  const idx = line.indexOf(HUB_MISSION_MARKER);
  if (idx === -1) return null;
  const raw = line.slice(idx + HUB_MISSION_MARKER.length).trim();
  if (!raw) return null;
  const parsed = parsePrefixedNodeAt(raw, 0);
  return parsed && parsed.cur === raw.length ? parsed.nodeId : null;
}

function isSupportedProcLogLine(rawLine) {
  return rawLine.includes(INFO_PROC_MARKER)
    || (rawLine.includes(STREAM_PROC_MARKER) && STREAM_PREFETCH0_RE.test(rawLine));
}

/**
 * Parses a mission launch line for a node identifier and its target level path.
 * @param {string} line
 * @returns {{ nodeId: string, levelPath: string } | null}
 */
export function extractNodeLaunch(line) {
  const idx = line.indexOf(NODE_MARKER);
  if (idx === -1) return null;

  const parsed = parsePrefixedNodeAt(line, idx + NODE_MARKER.length);
  if (!parsed) return null;
  const { nodeId, cur } = parsed;

  if (line.startsWith(` (${DARK_SECTOR_LAUNCH_PATH})`, cur)) {
    return { nodeId, levelPath: DARK_SECTOR_LAUNCH_PATH };
  }
  if (!line.startsWith(" (/Lotus/Levels/Proc/", cur)) return null;
  const pathStart = cur + 2; // skip " ("
  const pathEnd = line.indexOf(")", pathStart);
  const rawPath = pathEnd !== -1 ? line.slice(pathStart, pathEnd) : line.slice(pathStart).trim();
  if (rawPath.length > 4096) return null;
  const levelPath = detachStr(normalizeLaunchLevelPath(rawPath));
  if (!levelPath.startsWith(LP_MARKER)) return null;
  return { nodeId, levelPath };
}

/**
 * Parses a mission launch line for a node identifier (SolNodeXXX / ClanNodeXXX / SettlementNodeXXX).
 * @param {string} line
 * @returns {string | null}
 */
export function extractNodeId(line) {
  return extractNodeLaunch(line)?.nodeId ?? null;
}

/**
 * Parses a procedural layout line containing `/Lotus/Levels/Proc/<Region>/<Mission>/<code>.lp`.
 * Accepts both full EE.log lines and bare pasted `.lp` paths.
 * @param {string} line
 * @returns {{ fullPath: string, levelPath: string, region: string, mission: string, code: string } | null}
 */
export function extractLayoutEntry(line) {
  const trimmed = line.trim();
  const pos = trimmed.indexOf(LP_MARKER);
  if (pos === -1) return null;

  let isStreamRegion = false;
  // Reject if there's non-log-prefix junk immediately before unless it's a bare path or EE.log Info line.
  if (pos > 0) {
    const before = trimmed.slice(0, pos);
    isStreamRegion = before.endsWith(STREAM_PROC_PREFIX);
    if (!before.endsWith("Sys [Info]: ") && !isStreamRegion && !before.endsWith(" ") && !before.endsWith("\t")) {
      return null;
    }
  }

  let candidate = trimmed.slice(pos);
  if (isStreamRegion) {
    // Only accept active region streams (prefetch=0), ignoring background town/landscape preloads (prefetch=1).
    if (!STREAM_PREFETCH0_RE.test(candidate)) return null;
    const comma = candidate.indexOf(".lp, ");
    if (comma === -1) return null;
    candidate = candidate.slice(0, comma + 3);
  } else {
    // Stop at whitespace if someone pasted trailing text on the same line,
    // or strip FSM::LoadLevel client/host-migration ": <idx>, prio: ..." suffix.
    const ws = candidate.search(/\s/);
    if (ws !== -1) {
      if (ws > 4 && candidate.startsWith(".lp:", ws - 4) && LP_PRIO_SUFFIX_RE.test(candidate.slice(ws - 1))) {
        candidate = candidate.slice(0, ws - 1);
      } else {
        // Only allow trailing text when it's clearly a pasted snippet, not a mid-sentence log message
        if (pos > 0 && trimmed.slice(0, pos).includes("Sys [Info]: ")) return null;
        candidate = candidate.slice(0, ws);
      }
    }
  }

  if (
    !candidate.endsWith(".lp")
    || candidate.length < 24
    || candidate.length > 4096
    || !LP_VALID_RE.test(candidate)
    || candidate.includes("..")
    || candidate.includes("//")
  ) return null;

  const rel = candidate.slice(LP_MARKER.length);
  if (rel.startsWith("PlayerShip/") || rel.startsWith("Space/")) return null;

  const parts = rel.split("/");
  if (parts.length < 3 || parts.some((p) => !p)) return null;

  const region = parts[0];
  const codeFile = parts[parts.length - 1];
  const mission = parts[parts.length - 2];
  if (codeFile.length <= 3) return null;

  const code = codeFile.slice(0, -3);
  const levelDir = parts.slice(0, -1).join("/");
  return {
    fullPath: detachStr(candidate),
    levelPath: detachStr(`${LP_MARKER}${levelDir}`),
    region: detachStr(region),
    mission: detachStr(mission),
    code: detachStr(code),
  };
}

/**
 * Creates a stateful line scanner that accumulates runs from sequential log lines.
 */
export function createLogScanner() {
  let activeNode = "";
  let activeNodeLevelPath = "";
  let pendingNode = "";
  let lastLayoutFullPath = "";
  let lastLayoutLevelPath = "";
  let lastLayoutNode = "";
  let lineCount = 0;
  /** @type {Array<{ id: number, nodeId: string, fullPath: string, levelPath: string, region: string, mission: string, code: string, logTimeSec: number | null }>} */
  const runs = [];

  return {
    feedLine(rawLine) {
      lineCount++;
      if (rawLine.length > MAX_LINE_CHARS) return;
      if (rawLine.includes(NODE_MARKER)) {
        lastLayoutFullPath = "";
        lastLayoutLevelPath = "";
        lastLayoutNode = "";
        pendingNode = "";
        const launch = extractNodeLaunch(rawLine);
        if (launch) {
          activeNode = launch.nodeId;
          activeNodeLevelPath = launch.levelPath;
        } else {
          // Non-Proc level launch (e.g. relay, hub, quest level) invalidates previous node
          activeNode = "";
          activeNodeLevelPath = "";
        }
        return;
      }

      if (rawLine.includes(CLIENT_JOIN_MARKER)) {
        const idx = rawLine.indexOf(CLIENT_JOIN_MARKER);
        lastLayoutFullPath = "";
        lastLayoutLevelPath = "";
        lastLayoutNode = "";
        activeNode = "";
        activeNodeLevelPath = "";
        pendingNode = extractClientMissionJsonNode(rawLine, idx + CLIENT_JOIN_MARKER.length, false) || "";
        return;
      }

      if (rawLine.includes(HUB_MISSION_MARKER)) {
        lastLayoutFullPath = "";
        lastLayoutLevelPath = "";
        lastLayoutNode = "";
        activeNode = "";
        activeNodeLevelPath = "";
        pendingNode = extractHubMissionNode(rawLine) || "";
        return;
      }

      if (rawLine.includes(CLIENT_LOADED_MARKER) && rawLine.includes(CLIENT_LOADED_SUFFIX)) {
        const idx = rawLine.indexOf(CLIENT_LOADED_MARKER);
        const loadedNode = extractClientMissionJsonNode(rawLine, idx + CLIENT_LOADED_MARKER.length, true);
        if (!loadedNode) return;
        if (lastLayoutFullPath && !lastLayoutNode && !isHubLevelPath(lastLayoutLevelPath) && runs.length > 0) {
          lastLayoutNode = loadedNode;
          runs[runs.length - 1].nodeId = loadedNode;
        } else if (!lastLayoutFullPath && !activeNode) {
          pendingNode = loadedNode;
        }
        return;
      }

      if (rawLine.indexOf(".lp") === -1 || rawLine.indexOf(LP_MARKER) === -1) return;
      // In EE.log files, real layout loads are emitted on "Sys [Info]: /Lotus/Levels/Proc/..."
      // or active "Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/..., prefetch=0".
      if (LOG_HEADER_RE.test(rawLine) && !isSupportedProcLogLine(rawLine)) return;

      // Returning to Orbiter (PlayerShip) or entering unsupported Archwing Space clears pending node and dedupe state
      if (rawLine.includes(PLAYERSHIP_MARKER) || rawLine.includes(SPACE_MARKER)) {
        activeNode = "";
        activeNodeLevelPath = "";
        pendingNode = "";
        lastLayoutFullPath = "";
        lastLayoutLevelPath = "";
        lastLayoutNode = "";
        return;
      }

      const parsed = extractLayoutEntry(rawLine);
      if (!parsed) return;

      // Only bind activeNode when its launched levelPath matches this .lp's levelPath
      // (or DarkSectorSpawn.level matching *DarkSector Onslaught zones);
      // otherwise consume one-shot pendingNode (from client join / hub elevator / pre-stream Client loaded).
      let matchedNode = "";
      if (activeNode && matchesActiveNodeLevel(activeNodeLevelPath, parsed.levelPath)) {
        matchedNode = activeNode;
      } else {
        if (activeNode && !matchesActiveNodeLevel(activeNodeLevelPath, parsed.levelPath)) {
          activeNode = "";
          activeNodeLevelPath = "";
        }
        if (pendingNode) {
          if (!isHubLevelPath(parsed.levelPath)) {
            matchedNode = pendingNode;
          }
          pendingNode = "";
        }
      }

      // Preserve node on duplicate emissions of the same .lp (e.g. prio line + StreamRegion)
      if (!matchedNode && parsed.fullPath === lastLayoutFullPath) {
        matchedNode = lastLayoutNode;
      }

      if (lastLayoutFullPath === parsed.fullPath && lastLayoutNode === matchedNode) {
        return;
      }
      lastLayoutFullPath = parsed.fullPath;
      lastLayoutLevelPath = parsed.levelPath;
      lastLayoutNode = matchedNode;

      runs.push({
        id: runs.length + 1,
        nodeId: matchedNode,
        fullPath: parsed.fullPath,
        levelPath: parsed.levelPath,
        region: parsed.region,
        mission: parsed.mission,
        code: parsed.code,
        logTimeSec: parseLogSeconds(rawLine),
      });
    },
    finish() {
      return { runs, lineCount };
    },
  };
}

/**
 * Parses an entire log text string synchronously (useful for unit tests & pasted snippets).
 * @param {string} text
 */
export function parseLogText(text) {
  const scanner = createLogScanner();
  let start = text.length > 0 && text.charCodeAt(0) === 0xFEFF ? 1 : 0;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = len;
    const line = end > start && text.charCodeAt(end - 1) === 13
      ? text.slice(start, end - 1)
      : text.slice(start, end);
    scanner.feedLine(line);
    start = end + 1;
  }
  return scanner.finish();
}

async function parseLogFileReverse(file, onProgress, signal, chunkBytes) {
  const total = file.size;
  if (total === 0) {
    if (onProgress) onProgress(100);
    return { runs: [], lineCount: 0 };
  }

  let targetLevelPath = null;
  let lastTargetIdx = -1;
  const collectedLines = [];
  let stopped = false;

  const onReverseLine = (rawLine) => {
    if (rawLine.length > MAX_LINE_CHARS) return false;
    if (rawLine.includes(NODE_MARKER) || rawLine.includes(CLIENT_JOIN_MARKER) || rawLine.includes(HUB_MISSION_MARKER)) {
      if (targetLevelPath !== null) {
        collectedLines.push(rawLine);
        stopped = true;
        return true;
      }
      // Any post-mission Client loaded collected after a later launch/join belongs to that unloaded attempt.
      collectedLines.length = 0;
      return false;
    }

    if (rawLine.includes(CLIENT_LOADED_MARKER) && rawLine.includes(CLIENT_LOADED_SUFFIX)) {
      collectedLines.push(rawLine);
      return false;
    }

    if (rawLine.indexOf(".lp") === -1 || rawLine.indexOf(LP_MARKER) === -1) return false;
    if (LOG_HEADER_RE.test(rawLine) && !isSupportedProcLogLine(rawLine)) return false;

    if (rawLine.includes(PLAYERSHIP_MARKER) || rawLine.includes(SPACE_MARKER)) {
      if (targetLevelPath !== null) {
        stopped = true;
        return true;
      }
      collectedLines.length = 0;
      return false;
    }

    const parsed = extractLayoutEntry(rawLine);
    if (!parsed) return false;

    if (targetLevelPath === null) {
      targetLevelPath = parsed.levelPath;
      collectedLines.push(rawLine);
      lastTargetIdx = collectedLines.length - 1;
      return false;
    }

    if (parsed.levelPath === targetLevelPath
        || (isDarkSectorLevelPath(targetLevelPath) && isDarkSectorLevelPath(parsed.levelPath))) {
      collectedLines.push(rawLine);
      lastTargetIdx = collectedLines.length - 1;
      return false;
    }

    // Any Client loaded lines collected between this earlier mission's .lp and targetLevelPath
    // belonged to the earlier mission (post-.lp backfill), not to targetLevelPath.
    if (lastTargetIdx !== -1) {
      collectedLines.length = lastTargetIdx + 1;
    }
    stopped = true;
    return true;
  };

  let offset = total;
  let curChunk = Math.min(chunkBytes, 256 * 1024);
  let rightTail = EMPTY_U8;
  let rightTailOversized = false;
  let newlineCount = 0;
  let lastByteOfFile = -1;
  let lastYield = performance.now();

  while (offset > 0 && !stopped) {
    checkAborted(signal);
    const start = Math.max(0, offset - curChunk);
    const chunk = new Uint8Array(await file.slice(start, offset).arrayBuffer());
    checkAborted(signal);

    if (offset === total && chunk.length > 0) {
      lastByteOfFile = chunk[chunk.length - 1];
    }

    const lastNl = chunk.lastIndexOf(10);
    if (lastNl === -1) {
      if (!rightTailOversized && chunk.length + rightTail.length <= MAX_LINE_BYTES) {
        rightTail = rightTail.length > 0 ? concatU8(chunk, rightTail) : chunk.slice();
      } else {
        rightTail = EMPTY_U8;
        rightTailOversized = true;
      }
      if (start === 0 && !rightTailOversized && rightTail.length > 0) {
        scanSingleLineBytes(rightTail, true, onReverseLine);
      }
    } else {
      if (!rightTailOversized) {
        const tailStart = lastNl + 1;
        const straddleLen = (chunk.length - tailStart) + rightTail.length;
        if (straddleLen > 0 && straddleLen <= MAX_LINE_BYTES) {
          const lineBytes = rightTail.length > 0
            ? concatU8(chunk.subarray(tailStart), rightTail)
            : chunk.subarray(tailStart);
          scanSingleLineBytes(lineBytes, false, onReverseLine);
        }
      }

      if (!stopped) {
        if (start === 0) {
          if (lastNl > 0) {
            scanRegionBackward(chunk, 0, lastNl, true, onReverseLine);
          }
          rightTail = EMPTY_U8;
          rightTailOversized = false;
        } else {
          const firstNl = chunk.indexOf(10);
          if (firstNl < lastNl) {
            scanRegionBackward(chunk, firstNl + 1, lastNl, false, onReverseLine);
          }
          if (!stopped) {
            if (firstNl > MAX_LINE_BYTES) {
              rightTail = EMPTY_U8;
              rightTailOversized = true;
            } else if (firstNl > 0) {
              rightTail = chunk.slice(0, firstNl);
              rightTailOversized = false;
            } else {
              rightTail = EMPTY_U8;
              rightTailOversized = false;
            }
          }
        }
      }
    }

    if (!stopped) {
      newlineCount += countNewlines(chunk);
    }

    offset = start;
    curChunk = Math.min(chunkBytes, curChunk * 2);
    if (onProgress) {
      const pct = stopped ? 100 : Math.min(100, Math.round(((total - offset) / total) * 100));
      onProgress(pct);
    }

    if (offset > 0 && !stopped && performance.now() - lastYield >= YIELD_BUDGET_MS) {
      await new Promise((r) => setTimeout(r, 0));
      checkAborted(signal);
      lastYield = performance.now();
    }
  }

  const lineCount = newlineCount + (lastByteOfFile === 10 ? 0 : 1);
  if (collectedLines.length === 0) {
    return { runs: [], lineCount };
  }

  const scanner = createLogScanner();
  for (let i = collectedLines.length - 1; i >= 0; i--) {
    scanner.feedLine(collectedLines[i]);
  }
  const { runs } = scanner.finish();
  const latestRun = runs.length > 0 ? runs[runs.length - 1] : null;
  return { runs: latestRun ? [latestRun] : [], lineCount };
}

/**
 * Streams a browser File/Blob in chunks using byte-level marker scanning so multi-GB
 * EE.log files parse in constant memory. When `options.latestOnly` is true, scans
 * backwards from EOF and stops as soon as the latest mission and its node launch are found
 * (returning at most that latest run; `lineCount` is exact when no runs are found and partial
 * when scanning stops early).
 * @param {File | Blob} file
 * @param {(pct: number) => void} [onProgress]
 * @param {{ latestOnly?: boolean, signal?: AbortSignal, chunkBytes?: number }} [options]
 */
export async function parseLogFile(file, onProgress, options = {}) {
  const signal = options?.signal ?? null;
  const latestOnly = Boolean(options?.latestOnly);
  const chunkBytes = Math.max(1, Math.floor(options?.chunkBytes || DEFAULT_CHUNK_BYTES));

  checkAborted(signal);
  const total = file.size;
  if (total === 0) {
    if (onProgress) onProgress(100);
    return { runs: [], lineCount: 0 };
  }
  if (total === 3) {
    const head = new Uint8Array(await file.slice(0, 3).arrayBuffer());
    checkAborted(signal);
    if (head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF) {
      if (onProgress) onProgress(100);
      return { runs: [], lineCount: 0 };
    }
  }
  if (latestOnly) {
    return parseLogFileReverse(file, onProgress, signal, chunkBytes);
  }

  const scanner = createLogScanner();
  const feedLine = (line) => {
    scanner.feedLine(line);
    return false;
  };

  let offset = 0;
  let leftTail = EMPTY_U8;
  let leftTailOversized = false;
  let leftTailAtFileStart = true;
  let newlineCount = 0;
  let lastByte = -1;
  let lastYield = performance.now();

  while (offset < total) {
    checkAborted(signal);
    const end = Math.min(offset + chunkBytes, total);
    const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    checkAborted(signal);

    if (chunk.length > 0) {
      lastByte = chunk[chunk.length - 1];
      newlineCount += countNewlines(chunk);
    }

    const firstNl = chunk.indexOf(10);
    if (firstNl === -1) {
      if (!leftTailOversized && leftTail.length + chunk.length <= MAX_LINE_BYTES) {
        leftTail = leftTail.length > 0 ? concatU8(leftTail, chunk) : chunk.slice();
      } else {
        leftTail = EMPTY_U8;
        leftTailOversized = true;
      }
    } else {
      if (!leftTailOversized) {
        const straddleLen = leftTail.length + firstNl;
        if (straddleLen > 0 && straddleLen <= MAX_LINE_BYTES) {
          const lineBytes = leftTail.length > 0
            ? concatU8(leftTail, chunk.subarray(0, firstNl))
            : chunk.subarray(0, firstNl);
          scanSingleLineBytes(lineBytes, leftTailAtFileStart, feedLine);
        }
      }
      leftTail = EMPTY_U8;
      leftTailOversized = false;
      leftTailAtFileStart = false;

      const lastNl = chunk.lastIndexOf(10);
      if (firstNl < lastNl) {
        scanRegionForward(chunk, firstNl + 1, lastNl, false, feedLine);
      }

      const tailStart = lastNl + 1;
      const tailLen = chunk.length - tailStart;
      if (tailLen > MAX_LINE_BYTES) {
        leftTail = EMPTY_U8;
        leftTailOversized = true;
      } else if (tailLen > 0) {
        leftTail = chunk.slice(tailStart);
        leftTailOversized = false;
      }
    }

    offset = end;
    if (onProgress) {
      onProgress(Math.min(100, Math.round((offset / total) * 100)));
    }
    if (offset < total && performance.now() - lastYield >= YIELD_BUDGET_MS) {
      await new Promise((r) => setTimeout(r, 0));
      checkAborted(signal);
      lastYield = performance.now();
    }
  }

  if (!leftTailOversized && leftTail.length > 0) {
    scanSingleLineBytes(leftTail, leftTailAtFileStart, feedLine);
  }

  const { runs } = scanner.finish();
  const lineCount = newlineCount + (lastByte === 10 ? 0 : 1);
  return { runs, lineCount };
}

const SHORT_NODE_TO_PREFIX = {
  s: "SolNode",
  c: "ClanNode",
  m: "SettlementNode",
  t: "TauNode",
};
const NODE_PREFIX_TO_SHORT = {
  SolNode: "s",
  ClanNode: "c",
  SettlementNode: "m",
  TauNode: "t",
};
const SHORT_NODE_SUFFIX_RE = /\.([scmt])(\d+)$/;
const SHARE_CODE_RE = /^[A-Za-z0-9+-]+$/;
const LEADING_WRAP_RE = /^[\s"'`(<[]+/;
const TRAILING_WRAP_RE = /[\s"'`)\]>,;!?]+$/;

function stripWrapperPunctuation(text) {
  return text.replace(LEADING_WRAP_RE, "").replace(TRAILING_WRAP_RE, "").trim();
}

/**
 * Encodes a procedural `.lp` path and optional node ID into a compact, readable URL hash body
 * without leading `#`, e.g. `Zariman/ZarimanDirectionalSurvival/<code>.s232`.
 * @param {string} fullPath
 * @param {string} [nodeId]
 * @returns {string}
 */
export function encodeShareHash(fullPath, nodeId = "") {
  const entry = typeof fullPath === "string" ? extractLayoutEntry(fullPath) : null;
  if (!entry) return "";
  const rel = entry.fullPath.slice(LP_MARKER.length, -3); // strip /Lotus/Levels/Proc/ and .lp
  let nodeTag = "";
  if (typeof nodeId === "string" && nodeId) {
    const parsedNode = parsePrefixedNodeAt(nodeId, 0);
    if (parsedNode && parsedNode.cur === nodeId.length) {
      for (const [prefix, short] of Object.entries(NODE_PREFIX_TO_SHORT)) {
        if (parsedNode.nodeId.startsWith(prefix)) {
          nodeTag = `.${short}${parsedNode.nodeId.slice(prefix.length)}`;
          break;
        }
      }
    }
  }
  return `${rel}${nodeTag}`;
}

/**
 * Parses a compact share hash (`#Region/Mission/<code>` or `#Region/Mission/<code>.s232`)
 * into a validated layout entry and optional node ID.
 * @param {string} hashStr
 * @returns {{ entry: { fullPath: string, levelPath: string, region: string, mission: string, code: string }, nodeId: string } | null}
 */
export function parseShareHash(hashStr) {
  if (typeof hashStr !== "string") return null;
  const body = hashStr.startsWith("#") ? hashStr.slice(1) : hashStr;
  if (!body || body.length > MAX_LINE_CHARS) return null;

  for (const rawPart of body.split("&")) {
    if (!rawPart || rawPart.includes("=")) continue;
    let decoded = rawPart;
    try {
      decoded = decodeURIComponent(rawPart);
    } catch {
      // keep rawPart
    }
    const clean = decoded.replace(/^\/+/, "");
    const lastSlash = clean.lastIndexOf("/");
    if (lastSlash <= 0 || lastSlash === clean.length - 1) continue;

    let pathPart = clean;
    let nodeId = "";
    const lastSeg = clean.slice(lastSlash + 1);
    const suffixMatch = SHORT_NODE_SUFFIX_RE.exec(lastSeg);
    if (suffixMatch) {
      const prefix = SHORT_NODE_TO_PREFIX[suffixMatch[1]];
      if (prefix) {
        nodeId = `${prefix}${suffixMatch[2]}`;
        pathPart = clean.slice(0, clean.length - suffixMatch[0].length);
      }
    }

    const candidate = `${LP_MARKER}${pathPart.endsWith(".lp") ? pathPart : `${pathPart}.lp`}`;
    const entry = extractLayoutEntry(candidate);
    if (entry && SHARE_CODE_RE.test(entry.code)) {
      return { entry, nodeId };
    }
  }
  return null;
}

function parseSingleLineLpOrShare(rawLine) {
  const unwrapped = stripWrapperPunctuation(rawLine);
  if (!unwrapped) return null;

  const direct = extractLayoutEntry(unwrapped);
  if (direct) {
    return { entry: direct, nodeId: "" };
  }

  const hashIdx = unwrapped.indexOf("#");
  if (hashIdx !== -1) {
    const hashCandidate = unwrapped.slice(hashIdx).replace(TRAILING_WRAP_RE, "");
    const fromShare = parseShareHash(hashCandidate);
    if (fromShare) return fromShare;
  }

  return null;
}

/**
 * Parses direct user-pasted layout input:
 * - bare `/Lotus/Levels/Proc/<Region>/<Mission>/<code>.lp` paths (with optional quotes/backticks)
 * - EE.log lines or multi-line EE.log snippets (via the full log scanner, picking latest layout & node)
 * - compact share URLs or `#Region/Mission/<code>(.s232)` fragments (including wrapped Markdown/chat links)
 * @param {string} rawText
 * @returns {{ entry: { fullPath: string, levelPath: string, region: string, mission: string, code: string }, nodeId: string } | null}
 */
export function parseDirectLpInput(rawText) {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > MAX_LINE_CHARS) return null;

  if (trimmed.includes("\n") || trimmed.includes("\r")) {
    const lines = trimmed.split(/\r?\n/);
    // Reuse the full EE.log scanner so multi-line snippets match parseLogFile (Hub/Client nodes, resets, latest run)
    const scanner = createLogScanner();
    for (let i = 0; i < lines.length; i++) {
      scanner.feedLine(lines[i]);
    }
    const { runs } = scanner.finish();
    if (runs.length > 0) {
      const latest = runs[runs.length - 1];
      return {
        entry: {
          fullPath: latest.fullPath,
          levelPath: latest.levelPath,
          region: latest.region,
          mission: latest.mission,
          code: latest.code,
        },
        nodeId: latest.nodeId || "",
      };
    }
    // Fallback for multi-line pastes of share URLs or wrapped bare .lp paths
    for (let i = lines.length - 1; i >= 0; i--) {
      const found = parseSingleLineLpOrShare(lines[i]);
      if (found) return found;
    }
    return null;
  }

  return parseSingleLineLpOrShare(trimmed);
}
