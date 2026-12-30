/**
 * Streaming, zero-dependency parser for Warframe EE.log files and raw .lp lines.
 * Extracts mission launch node IDs and procedural level layout (.lp) records.
 */

const NODE_MARKER = "launching level for ";
const NODE_PREFIXES = ["SolNode", "ClanNode", "SettlementNode"];
const LP_MARKER = "/Lotus/Levels/Proc/";
const LOG_HEADER_RE = / \[(?:Info|Diag|Warning|Error)\]: /;
const MAX_LINE_CHARS = 65536;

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
 * Parses a mission launch line for a node identifier and its target level path.
 * @param {string} line
 * @returns {{ nodeId: string, levelPath: string } | null}
 */
export function extractNodeLaunch(line) {
  const idx = line.indexOf(NODE_MARKER);
  if (idx === -1) return null;

  const start = idx + NODE_MARKER.length;
  let prefixLen = 0;
  for (const prefix of NODE_PREFIXES) {
    if (line.startsWith(prefix, start)) {
      prefixLen = prefix.length;
      break;
    }
  }
  if (prefixLen === 0) return null;

  let cur = start + prefixLen;
  if (cur >= line.length) return null;
  const firstDigit = line.charCodeAt(cur);
  if (firstDigit < 48 || firstDigit > 57) return null;

  while (cur < line.length) {
    const ch = line.charCodeAt(cur);
    if (ch < 48 || ch > 57) break;
    cur++;
  }

  const baseEnd = cur;
  // Accept Warframe node suffixes (e.g. SolNode177_EliteAlert, SolNode408_Hard, ClanNode2_Alert)
  if (cur < line.length && line.charCodeAt(cur) === 95) {
    cur++;
    while (cur < line.length) {
      const ch = line.charCodeAt(cur);
      const isWord = (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
      if (!isWord) break;
      cur++;
    }
  }

  if (!line.startsWith(" (/Lotus/Levels/Proc/", cur)) return null;
  const nodeId = detachStr(line.slice(start, baseEnd));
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

  // Reject if there's non-log-prefix junk immediately before unless it's a bare path or EE.log Info line.
  if (pos > 0) {
    const before = trimmed.slice(0, pos);
    if (!before.endsWith("Sys [Info]: ") && !before.endsWith(" ") && !before.endsWith("\t")) {
      return null;
    }
  }

  let candidate = trimmed.slice(pos);
  // Stop at whitespace if someone pasted trailing text on the same line
  const ws = candidate.search(/\s/);
  if (ws !== -1) {
    // Only allow trailing text when it's clearly a pasted snippet, not a mid-sentence log message
    if (pos > 0 && trimmed.slice(0, pos).includes("Sys [Info]: ")) return null;
    candidate = candidate.slice(0, ws);
  }

  if (!candidate.endsWith(".lp") || candidate.length < 24 || candidate.length > 4096) return null;

  const rel = candidate.slice(LP_MARKER.length);
  if (rel.startsWith("PlayerShip/")) return null;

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
  let lastLayoutFullPath = "";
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
        lastLayoutNode = "";
        const launch = extractNodeLaunch(rawLine);
        if (launch) {
          activeNode = launch.nodeId;
          activeNodeLevelPath = launch.levelPath;
        } else {
          // Non-Proc level launch (e.g. DarkSectorSpawn.level, relay, hub) invalidates previous node
          activeNode = "";
          activeNodeLevelPath = "";
        }
        return;
      }

      if (rawLine.indexOf(".lp") === -1 || rawLine.indexOf(LP_MARKER) === -1) return;
      // In EE.log files, real layout loads are emitted on "Sys [Info]: /Lotus/Levels/Proc/..."
      if (LOG_HEADER_RE.test(rawLine) && !rawLine.includes("Sys [Info]: /Lotus/Levels/Proc/")) return;

      // Returning to Orbiter (PlayerShip) clears any pending mission launch node and dedupe state
      if (rawLine.includes("/Lotus/Levels/Proc/PlayerShip/")) {
        activeNode = "";
        activeNodeLevelPath = "";
        lastLayoutFullPath = "";
        lastLayoutNode = "";
        return;
      }

      const parsed = extractLayoutEntry(rawLine);
      if (!parsed) return;

      // Only bind activeNode when its launched levelPath matches this .lp's levelPath
      let matchedNode = "";
      if (activeNode && activeNodeLevelPath === parsed.levelPath) {
        matchedNode = activeNode;
      } else if (activeNode && activeNodeLevelPath !== parsed.levelPath) {
        activeNode = "";
        activeNodeLevelPath = "";
      }

      if (lastLayoutFullPath === parsed.fullPath && lastLayoutNode === matchedNode) {
        return;
      }
      lastLayoutFullPath = parsed.fullPath;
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

/**
 * Streams a browser File/Blob in chunks so multi-hundred-MB EE.log files parse fast
 * without keeping the entire log string in memory.
 * @param {File | Blob} file
 * @param {(pct: number) => void} [onProgress]
 */
export async function parseLogFile(file, onProgress) {
  const CHUNK_BYTES = 4 * 1024 * 1024;
  const decoder = new TextDecoder("utf-8");
  const scanner = createLogScanner();
  const total = file.size || 1;
  let offset = 0;
  let leftover = "";
  let skipUntilNewline = false;

  while (offset < file.size) {
    const end = Math.min(offset + CHUNK_BYTES, file.size);
    const buf = await file.slice(offset, end).arrayBuffer();
    const isLast = end >= file.size;
    const decoded = decoder.decode(buf, { stream: !isLast });
    const chunkText = skipUntilNewline ? decoded : leftover + decoded;

    let lineStart = 0;
    let nl = chunkText.indexOf("\n", lineStart);
    if (skipUntilNewline) {
      if (nl === -1) {
        offset = end;
        if (onProgress) onProgress(Math.min(100, Math.round((offset / total) * 100)));
        if (!isLast) await new Promise((r) => setTimeout(r, 0));
        continue;
      }
      skipUntilNewline = false;
      lineStart = nl + 1;
      nl = chunkText.indexOf("\n", lineStart);
    }

    while (nl !== -1) {
      const line = nl > lineStart && chunkText.charCodeAt(nl - 1) === 13
        ? chunkText.slice(lineStart, nl - 1)
        : chunkText.slice(lineStart, nl);
      scanner.feedLine(line);
      lineStart = nl + 1;
      nl = chunkText.indexOf("\n", lineStart);
    }

    const tailLen = chunkText.length - lineStart;
    if (tailLen > MAX_LINE_CHARS) {
      leftover = "";
      skipUntilNewline = true;
    } else {
      leftover = tailLen > 0 ? chunkText.slice(lineStart) : "";
    }
    offset = end;

    if (onProgress) {
      onProgress(Math.min(100, Math.round((offset / total) * 100)));
    }
    // Yield briefly between chunks so UI progress remains responsive on huge logs
    if (!isLast) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  if (leftover.length > 0) {
    scanner.feedLine(leftover.endsWith("\r") ? leftover.slice(0, -1) : leftover);
  }

  return scanner.finish();
}
