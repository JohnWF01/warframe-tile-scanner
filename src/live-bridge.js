/**
 * Secure Live EE.log bridge client: parses #live=<port>.<token> handoff,
 * persists credentials in same-origin localStorage so new tabs auto-detect a
 * background watcher silently, tracks per-tab live/paused state in sessionStorage,
 * validates all payloads from 127.0.0.1 as untrusted input, and manages long-polling.
 */

export const LATEST_WATCHER_VERSION = 5;
export const MIN_WATCHER_VERSION = 5;

const CREDS_KEY = "wfts.live.v1";
const TAB_MODE_KEY = "wfts.live.tab.v1";
const LP_MARKER = "/Lotus/Levels/Proc/";
const PLAYERSHIP_MARKER = "/Lotus/Levels/Proc/PlayerShip/";
const SPACE_MARKER = "/Lotus/Levels/Proc/Space/";
const LP_VALID_RE = /^\/Lotus\/Levels\/Proc\/[A-Za-z0-9_./+-]+\.lp$/;
const NODE_RAW_RE = /^[A-Za-z0-9_]{1,64}$/;
const NODE_BASE_RE = /^((?:SolNode|ClanNode|SettlementNode|TauNode)\d{1,6})(?:_[A-Za-z0-9_]+)?$/;
const CRED_PAIR_RE = /^(\d{4,5})\.([A-Za-z0-9_-]{16,64})$/;
const MAX_LP_LEN = 4096;
const INITIAL_RETRY_MS = [350, 1000];
const BACKOFF_MS = [1000, 2000, 4000, 5000];
const LOCAL_NET_PERM_NAMES = ["loopback-network", "local-network-access"];

function defaultIsFramed() {
  try {
    return typeof window !== "undefined" && window.top !== window.self;
  } catch {
    return true;
  }
}

function defaultCredsStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function defaultTabStorage() {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function defaultPermissions() {
  try {
    return typeof navigator !== "undefined" && navigator.permissions ? navigator.permissions : null;
  } catch {
    return null;
  }
}

function defaultStorageEvents() {
  try {
    return typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
  } catch {
    return null;
  }
}

function parseCredPair(raw) {
  if (typeof raw !== "string") return null;
  const m = CRED_PAIR_RE.exec(raw.trim());
  if (!m) return null;
  const port = Number(m[1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { port, token: m[2] };
}

/**
 * Normalizes a raw Warframe node token (e.g. "SolNode177_EliteAlert" -> "SolNode177").
 * Returns "" for null, unrecognized, or unsafe keys.
 * @param {unknown} rawNode
 * @returns {string}
 */
export function normalizeLiveNodeId(rawNode) {
  if (typeof rawNode !== "string" || !NODE_RAW_RE.test(rawNode)) return "";
  const m = NODE_BASE_RE.exec(rawNode);
  return m ? m[1] : "";
}

/**
 * Validates an untrusted /state JSON payload from the local watcher.
 * @param {unknown} data
 * @returns {{ v: number, seq: number, lp: string | null, node: string } | null}
 */
export function validateLivePayload(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const seq = data.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return null;

  let v = 0;
  if (data.v !== undefined) {
    if (typeof data.v !== "number" || !Number.isSafeInteger(data.v) || data.v < 0) return null;
    v = data.v;
  }

  let lp = null;
  if (data.lp !== null && data.lp !== undefined) {
    if (typeof data.lp !== "string" || data.lp.length < 24 || data.lp.length > MAX_LP_LEN) return null;
    if (!LP_VALID_RE.test(data.lp)) return null;
    if (
      data.lp.includes("..")
      || data.lp.includes("//")
      || data.lp.startsWith(PLAYERSHIP_MARKER)
      || data.lp.startsWith(SPACE_MARKER)
    ) return null;
    const parts = data.lp.slice(LP_MARKER.length).split("/");
    if (parts.length < 3 || parts.some((p) => !p) || parts[parts.length - 1].length <= 3) return null;
    lp = data.lp;
  }

  let node = "";
  if (data.node !== null && data.node !== undefined) {
    if (typeof data.node !== "string" || !NODE_RAW_RE.test(data.node)) return null;
    node = normalizeLiveNodeId(data.node);
  }

  return { v, seq, lp, node };
}

/**
 * Parses `live=<port>.<token>` from a URL hash string and returns the cleaned hash
 * (preserving other params like `lp=` and `node=`). Refuses if framed.
 * @param {string} hash
 * @param {{ isFramed?: boolean }} [options]
 * @returns {{ port: number, token: string, cleanedHash: string } | null}
 */
export function parseLiveFragment(hash, options = {}) {
  const isFramed = options.isFramed !== undefined ? Boolean(options.isFramed) : defaultIsFramed();
  if (isFramed || typeof hash !== "string" || !hash) return null;

  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!body) return null;

  let found = null;
  const kept = [];
  for (const part of body.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawVal = eq === -1 ? "" : part.slice(eq + 1);
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      // keep rawKey
    }
    if (key === "live") {
      if (!found) {
        let val = rawVal;
        try {
          val = decodeURIComponent(rawVal);
        } catch {
          val = "";
        }
        found = parseCredPair(val);
      }
      continue;
    }
    kept.push(part);
  }

  if (!found) return null;
  return {
    port: found.port,
    token: found.token,
    cleanedHash: kept.length > 0 ? `#${kept.join("&")}` : "",
  };
}

/**
 * Parses a pasted connect input: full URL with #live=..., #live=<port>.<token>,
 * live=<port>.<token>, or bare <port>.<token>.
 * @param {string} input
 * @returns {{ port: number, token: string } | null}
 */
export function parseConnectInput(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 512) return null;

  const direct = parseCredPair(trimmed);
  if (direct) return direct;

  const hashIdx = trimmed.indexOf("#");
  if (hashIdx !== -1) {
    const parsed = parseLiveFragment(trimmed.slice(hashIdx), { isFramed: false });
    return parsed ? { port: parsed.port, token: parsed.token } : null;
  }

  if (trimmed.startsWith("live=")) {
    const parsed = parseLiveFragment(`#${trimmed}`, { isFramed: false });
    return parsed ? { port: parsed.port, token: parsed.token } : null;
  }

  return null;
}

export function loadLiveSession(storage = defaultCredsStorage()) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(CREDS_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object") return null;
    return parseCredPair(`${obj.port}.${obj.token}`);
  } catch {
    return null;
  }
}

export function saveLiveSession(creds, storage = defaultCredsStorage()) {
  if (!storage || !creds) return false;
  const valid = parseCredPair(`${creds.port}.${creds.token}`);
  if (!valid) return false;
  try {
    storage.setItem(CREDS_KEY, JSON.stringify(valid));
    return true;
  } catch {
    return false;
  }
}

export function clearLiveSession(storage = defaultCredsStorage(), expectedCreds = null) {
  if (!storage) return;
  try {
    if (expectedCreds) {
      const current = loadLiveSession(storage);
      if (current && (current.port !== expectedCreds.port || current.token !== expectedCreds.token)) {
        return;
      }
    }
    storage.removeItem(CREDS_KEY);
  } catch {
    // ignore
  }
}

/** @returns {"live" | "paused" | null} */
export function getLiveTabMode(storage = defaultTabStorage()) {
  if (!storage) return null;
  try {
    const v = storage.getItem(TAB_MODE_KEY);
    return v === "live" || v === "paused" ? v : null;
  } catch {
    return null;
  }
}

/** @param {"live" | "paused" | null} mode */
export function setLiveTabMode(mode, storage = defaultTabStorage()) {
  if (!storage) return;
  try {
    if (mode === "live" || mode === "paused") {
      storage.setItem(TAB_MODE_KEY, mode);
    } else {
      storage.removeItem(TAB_MODE_KEY);
    }
  } catch {
    // ignore
  }
}

export class LiveBridge {
  /**
   * @param {{
   *   onStatus?: (state: { status: string, detail: string, watcherVersion: number | null, updateAvailable: boolean, latestVersion: number, port: number | null, canReconnect: boolean, lastPort: number | null }) => void,
   *   onMission?: (mission: { lp: string, node: string, seq: number }) => void,
   *   fetchImpl?: typeof fetch,
   *   storage?: Storage | null,
   *   tabStorage?: Storage | null,
   *   permissions?: { query: (desc: { name: string }) => Promise<any> } | null,
   *   initialRetryMs?: number[],
   * }} [options]
   */
  constructor(options = {}) {
    this.onStatus = typeof options.onStatus === "function" ? options.onStatus : () => {};
    this.onMission = typeof options.onMission === "function" ? options.onMission : () => {};
    this.fetchImpl = options.fetchImpl || ((...args) => fetch(...args));
    this.storage = options.storage !== undefined ? options.storage : defaultCredsStorage();
    this.tabStorage = options.tabStorage !== undefined ? options.tabStorage : defaultTabStorage();
    this.permissions = options.permissions !== undefined ? options.permissions : defaultPermissions();
    this.storageEvents = options.storageEvents !== undefined ? options.storageEvents : defaultStorageEvents();
    this.isFramed = typeof options.isFramed === "function" ? options.isFramed : defaultIsFramed;
    this.initialRetryMs = Array.isArray(options.initialRetryMs) ? options.initialRetryMs : INITIAL_RETRY_MS;

    this.status = "idle";
    this.detail = "";
    this.watcherVersion = null;
    this.updateAvailable = false;
    this.port = null;
    this.token = null;
    this.lastCreds = null;
    this.seq = -1;
    this.everConnected = false;
    this.silentOnFail = false;
    this.initialRetryIdx = 0;
    this.retryableError = false;
    this.backoffIdx = 0;
    this.lastDeliveredSeq = -1;
    this.runId = 0;
    this.controller = null;
    this.retryTimer = null;
    this._permStatus = null;
    this._permWatching = false;
    this._onStorage = (e) => this._handleStorageEvent(e);
    if (this.storageEvents && typeof this.storageEvents.addEventListener === "function") {
      this.storageEvents.addEventListener("storage", this._onStorage);
    }
  }

  get isActive() {
    return this.status === "connecting" || this.status === "connected" || this.status === "reconnecting";
  }

  get isProbing() {
    return this.silentOnFail && (this.controller !== null || this.retryTimer !== null);
  }

  get canReconnect() {
    return Boolean(this.lastCreds && this.status === "idle" && !this.isProbing);
  }

  getState() {
    return {
      status: this.status,
      detail: this.detail,
      watcherVersion: this.watcherVersion,
      updateAvailable: this.updateAvailable,
      latestVersion: LATEST_WATCHER_VERSION,
      port: this.port,
      canReconnect: this.canReconnect,
      lastPort: this.lastCreds ? this.lastCreds.port : null,
    };
  }

  _emit(status, detail = "") {
    this.status = status;
    this.detail = detail;
    this.onStatus(this.getState());
  }

  _cancelInFlight() {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
  }

  async _ensurePermissionWatch() {
    if (this._permWatching || !this.permissions || typeof this.permissions.query !== "function") return;
    this._permWatching = true;
    for (const name of LOCAL_NET_PERM_NAMES) {
      try {
        const ps = await this.permissions.query({ name });
        if (!ps) continue;
        this._permStatus = ps;
        const onChange = () => this._onPermissionChange(ps);
        if (typeof ps.addEventListener === "function") {
          ps.addEventListener("change", onChange);
        } else {
          ps.onchange = onChange;
        }
        return;
      } catch {
        // Permission name unsupported in this browser; try next alias
      }
    }
  }

  _onPermissionChange(ps) {
    if (!ps || ps.state !== "granted") return;
    if (this.status === "error" && this.retryableError && this.port && this.token) {
      this.retry();
      return;
    }
    if (this.status === "connecting" && this.retryTimer !== null && this.port && this.token) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this._poll(this.runId);
    }
  }

  _isPermissionDenied() {
    return this._permStatus?.state === "denied";
  }

  _isPermissionPrompt() {
    return this._permStatus?.state === "prompt";
  }

  _getDifferentStoredCreds(refCreds = null) {
    const stored = loadLiveSession(this.storage);
    if (!stored) return null;
    if (refCreds && stored.port === refCreds.port && stored.token === refCreds.token) {
      return null;
    }
    return stored;
  }

  _tryPivotToFreshCreds(refCreds, silentOnFail) {
    const fresh = this._getDifferentStoredCreds(refCreds);
    if (!fresh) return false;
    this.connect(fresh, { persist: false, silentOnFail });
    return true;
  }

  _handleStorageEvent(e) {
    if (e && e.key !== null && e.key !== undefined && e.key !== CREDS_KEY) return;
    if (this.isFramed()) return;
    const stored = loadLiveSession(this.storage);
    if (!stored) {
      if (this.status === "idle" && !this.isProbing && this.lastCreds) {
        this.setAvailableCreds(null);
      } else if (this.status === "error" && this.retryableError) {
        this.port = null;
        this.token = null;
        this.lastCreds = null;
        this.retryableError = false;
        this._emit("idle", "");
      }
      return;
    }
    const current = this.port && this.token ? { port: this.port, token: this.token } : null;
    const isDifferent = !current || stored.port !== current.port || stored.token !== current.token;
    if (!isDifferent) return;

    if (this.status === "connecting" || this.status === "reconnecting" || this.status === "error") {
      this.connect(stored, { persist: false, silentOnFail: false });
    } else if (this.isProbing) {
      this.connect(stored, { persist: false, silentOnFail: true });
    } else if (this.status === "idle") {
      this.setAvailableCreds(stored);
    }
  }

  setAvailableCreds(creds) {
    const valid = creds ? parseCredPair(`${creds.port}.${creds.token}`) : null;
    this.lastCreds = valid;
    if (this.status === "idle") {
      this._emit("idle", "");
    }
  }

  connect(creds, { persist = true, silentOnFail = false } = {}) {
    if (this.isFramed()) {
      if (!silentOnFail) this._emit("error", "Live Mode is disabled inside an embedded frame.");
      return false;
    }
    const valid = creds ? parseCredPair(`${creds.port}.${creds.token}`) : null;
    if (!valid) {
      if (!silentOnFail) this._emit("error", "Invalid connect link.");
      return false;
    }

    this._cancelInFlight();
    const myRun = ++this.runId;
    this.port = valid.port;
    this.token = valid.token;
    this.lastCreds = { port: valid.port, token: valid.token };
    this.seq = -1;
    this.lastDeliveredSeq = -1;
    this.everConnected = false;
    this.silentOnFail = Boolean(silentOnFail);
    this.initialRetryIdx = 0;
    this.retryableError = false;
    this.backoffIdx = 0;
    this.watcherVersion = null;
    this.updateAvailable = false;

    if (persist) {
      saveLiveSession(valid, this.storage);
    }
    if (!this.silentOnFail) {
      this._ensurePermissionWatch();
      this._emit("connecting", "Connecting to local watcher…");
    }
    this._poll(myRun);
    return true;
  }

  retry() {
    const stored = loadLiveSession(this.storage);
    const creds = stored || (this.port && this.token ? { port: this.port, token: this.token } : null);
    if (creds) {
      return this.connect(creds, { persist: false, silentOnFail: false });
    }
    return false;
  }

  reconnect() {
    const stored = loadLiveSession(this.storage);
    const creds = stored || this.lastCreds;
    if (creds) {
      return this.connect(creds, { persist: !stored, silentOnFail: false });
    }
    return false;
  }

  disconnect({ forget = false } = {}) {
    const activeCreds = this.port && this.token ? { port: this.port, token: this.token } : this.lastCreds;
    this.runId++;
    this._cancelInFlight();
    this.port = null;
    this.token = null;
    this.seq = -1;
    this.lastDeliveredSeq = -1;
    this.everConnected = false;
    this.silentOnFail = false;
    this.initialRetryIdx = 0;
    this.retryableError = false;
    this.backoffIdx = 0;
    this.watcherVersion = null;
    this.updateAvailable = false;
    if (forget) {
      if (activeCreds) {
        clearLiveSession(this.storage, activeCreds);
      }
      const preserved = loadLiveSession(this.storage);
      this.lastCreds = preserved;
      setLiveTabMode(null, this.tabStorage);
    } else {
      setLiveTabMode("paused", this.tabStorage);
    }
    this._emit("idle", "");
  }

  _scheduleNext(myRun, delayMs) {
    if (myRun !== this.runId) return;
    if (delayMs <= 0) {
      this._poll(myRun);
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (myRun === this.runId) this._poll(myRun);
    }, delayMs);
  }

  async _poll(myRun) {
    if (myRun !== this.runId) return;
    const pollCreds = { port: this.port, token: this.token };
    const ac = new AbortController();
    this.controller = ac;
    const url = `http://127.0.0.1:${pollCreds.port}/state?after=${this.seq}`;
    const startedAt = Date.now();

    let missionToDeliver = null;
    let nextDelay = null;

    try {
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers: { "X-Live-Token": pollCreds.token },
        cache: "no-store",
        signal: ac.signal,
      });
      if (myRun !== this.runId) {
        if (this.controller === ac) this.controller = null;
        return;
      }

      if (res.status === 401 || res.status === 403) {
        if (this.controller === ac) this.controller = null;
        if (this._tryPivotToFreshCreds(pollCreds, this.silentOnFail && !this.everConnected)) {
          return;
        }
        clearLiveSession(this.storage, pollCreds);
        setLiveTabMode(null, this.tabStorage);
        this.port = null;
        this.token = null;
        this.lastCreds = null;
        if (this.silentOnFail && !this.everConnected) {
          this.silentOnFail = false;
          this._emit("idle", "");
          return;
        }
        this._emit("error", "Session expired — open watcher.pyw again.");
        return;
      }

      if (!res.ok) {
        if (this.controller === ac) this.controller = null;
        const httpErr = new Error(`HTTP ${res.status}`);
        httpErr.status = res.status;
        throw httpErr;
      }

      const raw = await res.json();
      if (this.controller === ac) this.controller = null;
      if (myRun !== this.runId) return;

      const payload = validateLivePayload(raw);
      if (!payload) {
        clearLiveSession(this.storage, pollCreds);
        setLiveTabMode(null, this.tabStorage);
        this.port = null;
        this.token = null;
        this.lastCreds = null;
        if (this.silentOnFail && !this.everConnected) {
          this.silentOnFail = false;
          this._emit("idle", "");
          return;
        }
        this._emit("error", "Unexpected response from local watcher.");
        return;
      }

      const prevStatus = this.status;
      const prevDetail = this.detail;
      const prevVersion = this.watcherVersion;
      const prevUpdate = this.updateAvailable;

      this.watcherVersion = payload.v;
      if (payload.v < MIN_WATCHER_VERSION) {
        clearLiveSession(this.storage, pollCreds);
        setLiveTabMode(null, this.tabStorage);
        this.port = null;
        this.token = null;
        this.lastCreds = null;
        this._emit("error", `watcher v${payload.v} is outdated — download the latest watcher.pyw.`);
        return;
      }

      this.updateAvailable = payload.v < LATEST_WATCHER_VERSION;
      this.everConnected = true;
      this.silentOnFail = false;
      this.initialRetryIdx = 0;
      this.retryableError = false;
      this.backoffIdx = 0;
      this.seq = payload.seq;
      if (prevStatus !== "connected") {
        setLiveTabMode("live", this.tabStorage);
      }

      const waitingMsg = payload.lp ? "Watching EE.log" : "Watching EE.log (waiting for mission…)";
      if (
        prevStatus !== "connected"
        || prevDetail !== waitingMsg
        || prevVersion !== this.watcherVersion
        || prevUpdate !== this.updateAvailable
      ) {
        this._emit("connected", waitingMsg);
      }

      if (payload.lp && payload.seq !== this.lastDeliveredSeq) {
        this.lastDeliveredSeq = payload.seq;
        missionToDeliver = { lp: payload.lp, node: payload.node, seq: payload.seq };
      }

      // Guard against tight loop if watcher responds instantly without blocking
      const elapsed = Date.now() - startedAt;
      nextDelay = elapsed < 100 ? 150 : 0;
    } catch (err) {
      if (this.controller === ac) this.controller = null;
      if (err?.name === "AbortError" || myRun !== this.runId) return;

      if (!this.everConnected) {
        if (this._tryPivotToFreshCreds(pollCreds, this.silentOnFail)) {
          return;
        }
        if (this.silentOnFail) {
          if (this.initialRetryIdx < this.initialRetryMs.length) {
            const delay = this.initialRetryMs[this.initialRetryIdx++];
            this._scheduleNext(myRun, delay);
            return;
          }
          // Transient 503 means watcher is running but busy — keep saved creds for 1-click Reconnect
          if (err?.status !== 503) {
            clearLiveSession(this.storage, pollCreds);
            setLiveTabMode(null, this.tabStorage);
            this.lastCreds = null;
          }
          this.port = null;
          this.token = null;
          this.silentOnFail = false;
          this._emit("idle", "");
          return;
        }
        if (this._isPermissionDenied()) {
          this.retryableError = true;
          this._emit(
            "error",
            "Local network access is blocked — allow it in browser site settings, then click Retry."
          );
          return;
        }
        if (this.initialRetryIdx < this.initialRetryMs.length) {
          const delay = this.initialRetryMs[this.initialRetryIdx++];
          this._scheduleNext(myRun, delay);
          return;
        }
        this.retryableError = true;
        this._emit(
          "error",
          this._isPermissionPrompt()
            ? "Click Retry to allow local network access (make sure watcher.pyw is running)."
            : "Cannot reach watcher — make sure watcher.pyw is running and click Retry."
        );
        return;
      }

      if (this._tryPivotToFreshCreds(pollCreds, false)) {
        return;
      }

      const delay = BACKOFF_MS[Math.min(this.backoffIdx, BACKOFF_MS.length - 1)];
      this.backoffIdx = Math.min(this.backoffIdx + 1, BACKOFF_MS.length - 1);
      this._emit("reconnecting", "Reconnecting to watcher…");
      this._scheduleNext(myRun, delay);
      return;
    }

    if (missionToDeliver) {
      try {
        Promise.resolve(this.onMission(missionToDeliver)).catch(() => {});
      } catch {
        // Never let UI/render errors masquerade as watcher transport failures
      }
    }
    if (nextDelay !== null) {
      this._scheduleNext(myRun, nextDelay);
    }
  }
}
