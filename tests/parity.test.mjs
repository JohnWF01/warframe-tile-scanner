import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  encodeShareHash,
  parseDirectLpInput,
  parseLogFile,
  parseLogText,
  parseShareHash,
} from "../src/log-parser.js";
import { normalizeLiveNodeId, validateLivePayload } from "../src/live-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function createRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function findPython() {
  for (const cmd of ["python3", "python"]) {
    const res = spawnSync(cmd, ["--version"], { encoding: "utf8" });
    if (res.status === 0) return cmd;
  }
  return null;
}

const REGIONS_MISSIONS = [
  ["Zariman", "ZarimanDirectionalSurvival"],
  ["Zariman", "ZarimanDirectionalExterminate"],
  ["Grineer", "GrineerGalleonDisruption"],
  ["Corpus", "CorpusShipCapture"],
  ["Orokin", "OrokinTowerDarkSector"],
  ["Infestation", "InfestedCorpusShipDarkSector"],
  ["TauFornax", "CasinoToDocksCascade"],
  ["TauFornax", "CasinoHub"],
  ["TauHighMoon", "HMFloraDefense"],
  ["TheNewWar/PartOne", "PostWarEidolonLandscape"],
];

const NODE_BASES = [
  "SolNode232",
  "SolNode177",
  "SolNode802",
  "ClanNode2",
  "SettlementNode12",
  "TauNode104",
  "TauNode155",
];

const NODE_SUFFIXES = ["", "_Hard", "_EliteAlert", "_Alert", "_ActiveMission"];

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+-";

function randomCode(rng) {
  const len = randInt(rng, 8, 22);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += B64_CHARS[Math.floor(rng() * B64_CHARS.length)];
  }
  return out;
}

function randomPrefixedNode(rng) {
  return `${pick(rng, NODE_BASES)}${pick(rng, NODE_SUFFIXES)}`;
}

/**
 * Generates a realistic + adversarial synthetic EE.log covering every event type
 * supported by both src/log-parser.js and watcher.pyw:
 *   - launching level (Proc, .lp suffix, non-Proc, non-prefixed node)
 *   - bare Sys [Info]: .lp, client/host-migration prio .lp, StreamRegion prefetch=0/1
 *   - Client joining mission in-progress JSON, retroactive/pre-stream Client loaded JSON
 *   - EidolonMP.lua Hub mission (prefixed node + non-prefixed bounty)
 *   - PlayerShip & Archwing Space resets
 *   - [Warning] / finished-loading / noise lines, BOM, CRLF vs LF
 */
function generateSyntheticLog(seed, caseIndex) {
  const rng = createRng(seed ^ Math.imul(caseIndex + 1, 0x9E3779B1));
  const eol = rng() < 0.5 ? "\r\n" : "\n";
  const hasBom = rng() < 0.25;
  const eventCount = randInt(rng, 4, 22);

  let curLevel = pick(rng, REGIONS_MISSIONS);
  let curCode = randomCode(rng);
  let tSec = 10;
  const lines = [];

  for (let i = 0; i < eventCount; i++) {
    tSec += randInt(rng, 1, 45);
    const ts = `${tSec}.${String(randInt(rng, 0, 999)).padStart(3, "0")}`;

    // Sprinkle unrelated filler lines between events (including multi-byte UTF-8 and occasional >66KB lines)
    if (rng() < 0.45) {
      const fillerRoll = rng();
      if (fillerRoll < 0.04) {
        lines.push(`${ts} Net [Info]: ${"X".repeat(66000)}`);
      } else if (fillerRoll < 0.25) {
        lines.push(`${ts} Chat [Info]: squad — 日本語 / кириллица / café ping=${randInt(rng, 5, 120)}ms`);
      } else {
        lines.push(`${ts} Net [Info]: Heartbeat ping=${randInt(rng, 5, 120)}ms`);
      }
    }

    const r = rng();
    if (r < 0.16) {
      // Host mission launch (occasionally non-Proc or non-prefixed node or .lp suffix)
      curLevel = pick(rng, REGIONS_MISSIONS);
      curCode = randomCode(rng);
      const levelPath = `/Lotus/Levels/Proc/${curLevel[0]}/${curLevel[1]}`;
      const sub = rng();
      if (sub < 0.15) {
        lines.push(`${ts} Sys [Info]: launching level for SolNode802 (/Lotus/Levels/DarkSectors/DarkSectorSpawn.level)`);
      } else if (sub < 0.28) {
        lines.push(`${ts} Sys [Info]: launching level for EarthHUB_HUB (${levelPath})`);
      } else {
        const suffixLp = rng() < 0.2 ? ".lp" : "";
        lines.push(`${ts} Script [Info]: Lobby::Host_StartMatch: launching level for ${randomPrefixedNode(rng)} (${levelPath}${suffixLp})`);
      }
    } else if (r < 0.34) {
      // Bare Sys [Info] .lp (possibly reusing curLevel/curCode to test deduplication)
      if (rng() < 0.35) {
        curLevel = pick(rng, REGIONS_MISSIONS);
        curCode = randomCode(rng);
      } else if (rng() < 0.5) {
        curCode = randomCode(rng);
      }
      lines.push(`${ts} Sys [Info]: /Lotus/Levels/Proc/${curLevel[0]}/${curLevel[1]}/${curCode}.lp`);
    } else if (r < 0.50) {
      // Client / host-migration prio .lp line
      if (rng() < 0.35) {
        curLevel = pick(rng, REGIONS_MISSIONS);
        curCode = randomCode(rng);
      } else if (rng() < 0.5) {
        curCode = randomCode(rng);
      }
      lines.push(`${ts} Sys [Info]: /Lotus/Levels/Proc/${curLevel[0]}/${curLevel[1]}/${curCode}.lp: ${randInt(rng, 0, 2)}, prio: ${randInt(rng, 0, 1)}, layer: ${randInt(rng, 0, 514)}, (0, 0, 0, 1), autonomous: 0`);
    } else if (r < 0.64) {
      // ClientImpl::StreamRegion (prefetch=0 active vs prefetch=1 ignored)
      if (rng() < 0.35) {
        curLevel = pick(rng, REGIONS_MISSIONS);
        curCode = randomCode(rng);
      }
      const prefetch = rng() < 0.7 ? 0 : 1;
      lines.push(`${ts} Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/${curLevel[0]}/${curLevel[1]}/${curCode}.lp, layer=512, autonomous=0, prefetch=${prefetch}, priority=high, 9 root types to stream`);
    } else if (r < 0.72) {
      // Client joining in-progress JSON (standard node or hub + hubMission)
      const roll = rng();
      if (roll < 0.2) {
        lines.push(`${ts} Script [Info]: ThemedSquadOverlay.lua: LoadLevelMsg received. Client joining mission in-progress: {"name":"FornaxCasinoHub_HUB","hubMission":"${randomPrefixedNode(rng)}","quest":""}`);
      } else {
        const node = roll < 0.8 ? randomPrefixedNode(rng) : "HubBountyNoPrefix";
        lines.push(`${ts} Script [Info]: ThemedSquadOverlay.lua: LoadLevelMsg received. Client joining mission in-progress: {"name":"${node}","quest":""}`);
      }
    } else if (r < 0.80) {
      // Client loaded with MissionInfo (retroactive backfill or pre-stream pending node)
      const roll = rng();
      if (roll < 0.2) {
        lines.push(`${ts} Sys [Info]: Client loaded {"difficulty":"","name":"FornaxJunkyardHub2_HUB","hubMission":"${randomPrefixedNode(rng)}","quest":""} with MissionInfo:`);
      } else {
        const node = roll < 0.85 ? randomPrefixedNode(rng) : "UnknownZone";
        lines.push(`${ts} Sys [Info]: Client loaded {"difficulty":"","name":"${node}","quest":""} with MissionInfo:`);
      }
    } else if (r < 0.86) {
      // EidolonMP.lua Hub mission (prefixed node vs unprefixed bounty)
      const node = rng() < 0.65 ? randomPrefixedNode(rng) : "JunkyardQuestBountyA";
      const sp = rng() < 0.5 ? "" : " ";
      lines.push(`${ts} Script [Info]: EidolonMP.lua: Hub mission${sp}${node}`);
    } else if (r < 0.93) {
      // Orbiter / Archwing Space reset
      if (rng() < 0.6) {
        lines.push(`${ts} Sys [Info]: /Lotus/Levels/Proc/PlayerShip/Liset/${randomCode(rng)}.lp`);
      } else {
        const spCode = randomCode(rng);
        if (rng() < 0.5) {
          lines.push(`${ts} Sys [Info]: /Lotus/Levels/Proc/Space/SpaceGrineerInterceptionProcLevel/${spCode}.lp`);
        } else {
          lines.push(`${ts} Sys [Info]: ClientImpl::StreamRegion: /Lotus/Levels/Proc/Space/SpaceCorpusExterminate/${spCode}.lp, layer=1, autonomous=0, prefetch=0, priority=high`);
        }
      }
    } else {
      // Decoys that BOTH parsers must ignore ([Warning], finished loading, malformed)
      const decoy = pick(rng, [
        `${ts} Sys [Warning]: Ignoring dep: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/${randomCode(rng)}.lp`,
        `${ts} Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/${curCode}.lp(4294967295) finished loading resources, connect mode=0`,
        `${ts} Sys [Info]: Client loaded {"name":"SolNode232"} without expected suffix`,
        `${ts} Sys [Info]: /Lotus/Levels/Proc/Zariman/../Evil/${randomCode(rng)}.lp`,
      ]);
      lines.push(decoy);
    }
  }

  const text = (hasBom ? "\uFEFF" : "") + lines.join(eol) + eol;
  const rawBytes = Buffer.from(text, "utf8");
  const chunkBytes = pick(rng, [41, 79, 137, 257, 521]);
  const revChunkBytes = pick(rng, [67, 131, 263, 523]);
  // Pick a split point for mid-session startup (often right inside a line, with no trailing \n)
  const splitOffset = rawBytes.length > 16 ? randInt(rng, 1, rawBytes.length - 1) : 0;

  return {
    caseIndex,
    text,
    chunkBytes,
    revChunkBytes,
    splitOffset,
  };
}

/**
 * Runs watcher.pyw (LogScanner + LogWatcher.scan_initial + LogWatcher.poll_once)
 * in a SINGLE Python process using an in-memory virtual file (ZERO disk writes).
 */
function runPythonWatcherBatch(pythonCmd, cases) {
  const pyScript = `
import builtins, io, importlib.machinery, importlib.util, json, os, sys, threading
from types import SimpleNamespace

repo_root = sys.argv[1]
watcher_path = os.path.join(repo_root, "watcher.pyw")
loader = importlib.machinery.SourceFileLoader("watcher_parity_mod", watcher_path)
spec = importlib.util.spec_from_loader(loader.name, loader)
watcher = importlib.util.module_from_spec(spec)
loader.exec_module(watcher)

VIRTUAL_PATH = "<virtual-ee-log>"

class VirtualFileEnv:
    def __init__(self):
        self.data = b""
        self.ino = 1
        self.birth_ns = 1000
        self._orig_stat = watcher.os.stat
        self._orig_open = builtins.open

    def __enter__(self):
        env = self
        def fake_stat(p, *a, **kw):
            if p == VIRTUAL_PATH:
                return SimpleNamespace(st_size=len(env.data), st_ino=env.ino, st_ctime_ns=env.birth_ns, st_birthtime_ns=env.birth_ns)
            return env._orig_stat(p, *a, **kw)
        def fake_open(p, mode="r", *a, **kw):
            if p == VIRTUAL_PATH:
                return io.BytesIO(env.data)
            return env._orig_open(p, mode, *a, **kw)
        watcher.os.stat = fake_stat
        builtins.open = fake_open
        return self

    def __exit__(self, *exc):
        watcher.os.stat = self._orig_stat
        builtins.open = self._orig_open

cases = json.loads(sys.stdin.read())
results = []

with VirtualFileEnv() as venv:
    ev_stop = threading.Event()
    for c in cases:
        raw = c["text"].encode("utf-8")
        chunk_sz = max(1, int(c["chunkBytes"]))
        rev_sz = max(1, int(c["revChunkBytes"]))
        split_off = max(0, min(len(raw), int(c["splitOffset"])))

        # Mode A: Live streaming from byte 0 in tiny chunks via LogWatcher.poll_once()
        venv.ino += 1
        venv.birth_ns += 1000
        venv.data = b""
        st_stream = watcher.LiveState(ev_stop)
        lw_stream = watcher.LogWatcher(VIRTUAL_PATH, st_stream, ev_stop, quiet=True)
        stream_events = []
        orig_apply = lw_stream._apply
        def cap_apply(event, _orig=orig_apply, _st=st_stream, _buf=stream_events):
            before = _st.seq
            _orig(event)
            if _st.seq > before:
                _buf.append({
                    "v": watcher.WATCHER_VERSION,
                    "seq": _st.seq,
                    "lp": _st.lp,
                    "node": _st.node,
                    "retro": bool(event and event[0] == "client_loaded"),
                })
        lw_stream._apply = cap_apply
        lw_stream.scan_initial()
        for off in range(0, len(raw), chunk_sz):
            venv.data = raw[:off + chunk_sz]
            lw_stream.poll_once()

        # Mode B: Full-log scan_initial() with tiny REVERSE_CHUNK_BYTES
        orig_rev = watcher.REVERSE_CHUNK_BYTES
        watcher.REVERSE_CHUNK_BYTES = rev_sz
        try:
            venv.ino += 1
            venv.birth_ns += 1000
            venv.data = raw
            st_init = watcher.LiveState(ev_stop)
            lw_init = watcher.LogWatcher(VIRTUAL_PATH, st_init, ev_stop, quiet=True)
            lw_init.scan_initial()
            init_final = {"v": watcher.WATCHER_VERSION, "seq": st_init.seq, "lp": st_init.lp, "node": st_init.node}

            # Mode C: Mid-log split-EOF scan_initial() + live poll_once() continuation to EOF
            venv.ino += 1
            venv.birth_ns += 1000
            venv.data = raw[:split_off]
            st_split = watcher.LiveState(ev_stop)
            lw_split = watcher.LogWatcher(VIRTUAL_PATH, st_split, ev_stop, quiet=True)
            lw_split.scan_initial()
            split_init = {"v": watcher.WATCHER_VERSION, "seq": st_split.seq, "lp": st_split.lp, "node": st_split.node}
            for off in range(split_off, len(raw), chunk_sz):
                venv.data = raw[:off + chunk_sz]
                lw_split.poll_once()
            split_final = {"v": watcher.WATCHER_VERSION, "seq": st_split.seq, "lp": st_split.lp, "node": st_split.node}
        finally:
            watcher.REVERSE_CHUNK_BYTES = orig_rev

        results.append({
            "caseIndex": c["caseIndex"],
            "streamEvents": stream_events,
            "initFinal": init_final,
            "splitInit": split_init,
            "splitFinal": split_final,
        })

sys.stdout.write(json.dumps(results))
`;

  const proc = spawnSync(pythonCmd, ["-c", pyScript, ROOT], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(proc.status, 0, `Python parity worker failed (exit ${proc.status}):\n${proc.stderr}`);
  return JSON.parse(proc.stdout);
}

/**
 * Collapses watcher live emissions using the same in-place retroactive node-backfill
 * rule that src/main.js applies when Client loaded fills in the node for the active .lp.
 * Also validates every raw watcher payload through real src/live-bridge.js validateLivePayload().
 */
function normalizeWatcherStream(rawEvents) {
  const runs = [];
  for (const raw of rawEvents) {
    const validated = validateLivePayload(raw);
    assert.ok(validated, `watcher.pyw emitted payload rejected by live-bridge.js: ${JSON.stringify(raw)}`);
    assert.ok(validated.lp, `watcher.pyw emitted null lp on seq ${raw.seq}`);
    const prev = runs[runs.length - 1];
    if (raw.retro && prev && prev.fullPath === validated.lp && !prev.nodeId && validated.node) {
      prev.nodeId = validated.node;
    } else {
      runs.push({ fullPath: validated.lp, nodeId: validated.node });
    }
  }
  return runs;
}

function normalizeWatcherFinal(rawFinal) {
  const validated = validateLivePayload(rawFinal);
  assert.ok(validated, `watcher.pyw final state rejected by live-bridge.js: ${JSON.stringify(rawFinal)}`);
  if (!validated.lp) return null;
  return { fullPath: validated.lp, nodeId: validated.node };
}

test("4-way parser/watcher/live-bridge fuzz simulation: JS forward, JS reverse, Python live stream, Python scan_initial + split-EOF", async () => {
  const pythonCmd = findPython();
  assert.ok(pythonCmd, "Python 3 is required to run cross-language watcher parity simulation");

  const SEED = 0x57465453; // "WFTS"
  const CASE_COUNT = 240;
  const cases = Array.from({ length: CASE_COUNT }, (_, i) => generateSyntheticLog(SEED, i));

  // Add explicit edge-case logs (empty, BOM-only, PlayerShip-only, Space-only, traversal/non-prefixed decoys)
  cases.push(
    { caseIndex: CASE_COUNT, text: "", chunkBytes: 31, revChunkBytes: 31, splitOffset: 0 },
    { caseIndex: CASE_COUNT + 1, text: "\uFEFF", chunkBytes: 31, revChunkBytes: 31, splitOffset: 1 },
    {
      caseIndex: CASE_COUNT + 2,
      text: "1.000 Sys [Info]: /Lotus/Levels/Proc/PlayerShip/Liset/Orbiter1234.lp\n2.000 Sys [Info]: /Lotus/Levels/Proc/Space/SpaceGrineerInterceptionProcLevel/Space1234.lp\n",
      chunkBytes: 29,
      revChunkBytes: 29,
      splitOffset: 45,
    },
    {
      caseIndex: CASE_COUNT + 3,
      text: [
        "1.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/../Evil/Traversal1234.lp",
        "2.000 Sys [Info]: launching level for EarthHUB_HUB (/Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival)",
        '3.000 Sys [Info]: Client loaded {"name":"SolNode232_Hard","quest":""} with MissionInfo:',
        "4.000 Sys [Info]: /Lotus/Levels/Proc/Zariman/ZarimanDirectionalSurvival/ValidAfterHub1234.lp",
      ].join("\n") + "\n",
      chunkBytes: 37,
      revChunkBytes: 43,
      splitOffset: 260,
    },
  );

  // Execute all Python watcher modes in a single in-memory subprocess (zero disk writes)
  const pyResults = runPythonWatcherBatch(pythonCmd, cases);
  assert.equal(pyResults.length, cases.length);

  let totalRunsVerified = 0;
  let totalWithRuns = 0;

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const py = pyResults[i];
    const diag = () => `seed=0x${SEED.toString(16)} case=${i} chunk=${c.chunkBytes} revChunk=${c.revChunkBytes} split=${c.splitOffset}\n--- LOG ---\n${c.text}`;

    // 1. JS forward ground truth (parseLogText)
    const jsFull = parseLogText(c.text);
    const expectedRuns = jsFull.runs.map((r) => ({ fullPath: r.fullPath, nodeId: r.nodeId }));
    const expectedLast = expectedRuns.length > 0 ? expectedRuns[expectedRuns.length - 1] : null;
    if (expectedRuns.length > 0) {
      totalWithRuns++;
      totalRunsVerified += expectedRuns.length;
    }

    // 2. JS chunked forward + reverse latestOnly (parseLogFile)
    const blob = new Blob([c.text]);
    const jsChunkedFwd = await parseLogFile(blob, null, { chunkBytes: c.chunkBytes });
    assert.deepEqual(
      jsChunkedFwd.runs.map((r) => ({ fullPath: r.fullPath, nodeId: r.nodeId })),
      expectedRuns,
      `JS chunked forward mismatch (${diag()})`
    );

    const jsRev = await parseLogFile(blob, null, { latestOnly: true, chunkBytes: c.revChunkBytes });
    const jsRevLast = jsRev.runs.length > 0
      ? { fullPath: jsRev.runs[0].fullPath, nodeId: jsRev.runs[0].nodeId }
      : null;
    assert.deepEqual(jsRevLast, expectedLast, `JS reverse latestOnly mismatch (${diag()})`);

    // 3. Python watcher live chunked stream -> LiveBridge validateLivePayload
    const pyStreamRuns = normalizeWatcherStream(py.streamEvents);
    assert.deepEqual(pyStreamRuns, expectedRuns, `Python live stream mismatch (${diag()})`);

    // 4. Python watcher full-log scan_initial() with tiny REVERSE_CHUNK_BYTES
    const pyInitLast = normalizeWatcherFinal(py.initFinal);
    assert.deepEqual(pyInitLast, expectedLast, `Python scan_initial mismatch (${diag()})`);

    // 5. Python watcher mid-log split-EOF scan_initial() + live poll_once() continuation to EOF
    const pySplitFinal = normalizeWatcherFinal(py.splitFinal);
    assert.deepEqual(pySplitFinal, expectedLast, `Python split-EOF continuation mismatch (${diag()})`);

    // Verify prefix scan_initial() agrees with JS on the completed-lines prefix before splitOffset
    const rawBuf = Buffer.from(c.text, "utf8");
    const prefixBuf = rawBuf.subarray(0, c.splitOffset);
    const lastNl = prefixBuf.lastIndexOf(0x0A);
    const completedPrefixText = lastNl === -1 ? "" : prefixBuf.subarray(0, lastNl + 1).toString("utf8");
    const jsPrefixRuns = parseLogText(completedPrefixText).runs;
    const expectedPrefixLast = jsPrefixRuns.length > 0
      ? { fullPath: jsPrefixRuns[jsPrefixRuns.length - 1].fullPath, nodeId: jsPrefixRuns[jsPrefixRuns.length - 1].nodeId }
      : null;
    const pySplitInit = normalizeWatcherFinal(py.splitInit);
    assert.deepEqual(pySplitInit, expectedPrefixLast, `Python split-EOF initial state mismatch (${diag()})`);
  }

  assert.ok(totalWithRuns >= 120, `Expected >=120 fuzz cases with runs, got ${totalWithRuns}`);
  assert.ok(totalRunsVerified >= 400, `Expected >=400 total runs verified across 4 engines, got ${totalRunsVerified}`);
});

test("Share-hash & direct paste property fuzz: encodeShareHash <-> parseShareHash <-> parseDirectLpInput round-trip", () => {
  const rng = createRng(0x53484152);
  const wrappers = [
    (u) => u,
    (u) => `  \`${u}\`  `,
    (u) => `<${u}>`,
    (u) => `[run](${u})`,
    (u) => `"${u}"`,
    (u) => `${u}&live=51234.AbCdEfGh12345678_-xy`,
  ];

  for (let i = 0; i < 200; i++) {
    const [region, mission] = pick(rng, REGIONS_MISSIONS);
    const code = randomCode(rng);
    const fullPath = `/Lotus/Levels/Proc/${region}/${mission}/${code}.lp`;
    const rawNode = rng() < 0.75 ? randomPrefixedNode(rng) : "";
    const expectedNode = normalizeLiveNodeId(rawNode);

    const hash = encodeShareHash(fullPath, rawNode);
    assert.ok(hash.length > 0, `encodeShareHash failed for ${fullPath} / ${rawNode}`);

    const parsed = parseShareHash(`#${hash}`);
    assert.equal(parsed?.entry.fullPath, fullPath);
    assert.equal(parsed?.nodeId, expectedNode);

    const url = `https://johnwf01.github.io/warframe-tile-scanner/#${hash}`;
    const wrapped = pick(rng, wrappers)(url);
    const pasted = parseDirectLpInput(wrapped);
    assert.equal(pasted?.entry.fullPath, fullPath, `parseDirectLpInput failed for ${wrapped}`);
    assert.equal(pasted?.nodeId, expectedNode, `parseDirectLpInput node mismatch for ${wrapped}`);
  }
});
