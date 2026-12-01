const HOST = "dev.dstoc.chromectl";
const PROTOCOL_VERSION = 1;
const HELLO_ID = 1;
const INITIAL_RETRY_MS = 250;
const MAX_RETRY_MS = 16_000;
const HANDSHAKE_TIMEOUT_MS = 3_000;
// Send the confirmed activation outcome before the host stops waiting for it.
const FOCUS_REPLY_MARGIN_MS = 50;
const SNAPSHOT_TTL_MS = 5_000;
const MAX_SNAPSHOTS = 4;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
// Reserve room for the native response envelope and continuation token.
const PAGE_BYTES = 1024 * 1024 - 256;

let currentPort;
let currentSessions;
let currentWindows;
let retryTimer;
let retryDelay = INITIAL_RETRY_MS;

class RequestError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function validId(id) {
  return Number.isInteger(id) && id > 0 && id <= 0x7fffffff;
}

function snapshotPages(tabs, deadline) {
  const pages = [[]];
  let size = 0;
  let total = 0;
  const encoder = new TextEncoder();
  for (const tab of tabs) {
    if (Date.now() >= deadline) throw new RequestError("timeout", "Tab query timed out.");
    // Chrome can include non-actionable entries such as a DevTools window.
    if (tab.id === undefined || tab.id === chrome.tabs.TAB_ID_NONE) continue;
    const title = tab.title ?? "";
    const url = tab.url ?? "";
    const lastAccessed = tab.lastAccessed == null ? null : Math.trunc(tab.lastAccessed);
    if (!validId(tab.id) || !validId(tab.windowId) || typeof tab.active !== "boolean" ||
        typeof title !== "string" || typeof url !== "string" ||
        (lastAccessed !== null && (typeof tab.lastAccessed !== "number" ||
         !Number.isSafeInteger(lastAccessed) || lastAccessed < 0))) {
      throw new RequestError("unavailable", "Chrome returned an invalid tab.");
    }
    if (url.length + title.length > PAGE_BYTES) {
      throw new RequestError("unavailable", "Tab exceeds the native message limit.");
    }
    const item = {
      tab_id: tab.id, window_id: tab.windowId, title, url,
      active: tab.active, last_accessed_ms: lastAccessed,
    };
    const bytes = encoder.encode(JSON.stringify(item)).length + 1;
    if (bytes > PAGE_BYTES) {
      throw new RequestError("unavailable", "Tab exceeds the native message limit.");
    }
    total += bytes;
    if (total > MAX_SNAPSHOT_BYTES) {
      throw new RequestError("unavailable", "Tab snapshot exceeds the size limit.");
    }
    if (size + bytes > PAGE_BYTES) {
      pages.push([]);
      size = 0;
    }
    pages.at(-1).push(item);
    size += bytes;
  }
  return pages.reverse();
}

// Each cursor belongs to one snapshot on this native port and can be consumed once.
class TabReader {
  cursors = new Map();
  pending = 0;
  closed = false;

  close() {
    this.closed = true;
    for (const snapshot of this.cursors.values()) clearTimeout(snapshot.timer);
    this.cursors.clear();
  }

  async read(cursor) {
    let snapshot;
    if (cursor === null) {
      if (this.pending + this.cursors.size >= MAX_SNAPSHOTS) {
        throw new RequestError("unavailable", "Too many active tab snapshots.");
      }
      const deadline = Date.now() + SNAPSHOT_TTL_MS;
      this.pending++;
      // A stuck browser call still occupies a slot after the caller times out.
      const query = Promise.resolve().then(() => chrome.tabs.query({}))
        .finally(() => { this.pending--; });
      let timer;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new RequestError("timeout", "Tab query timed out.")), SNAPSHOT_TTL_MS);
        });
        const tabs = await Promise.race([query, timeout]);
        if (this.closed) throw new RequestError("unavailable", "Profile disconnected.");
        snapshot = {pages: snapshotPages(tabs, deadline), deadline};
      } finally {
        clearTimeout(timer);
      }
    } else {
      snapshot = this.cursors.get(cursor);
      if (!snapshot) throw new RequestError("unavailable", "Tab snapshot expired.");
      this.cursors.delete(cursor);
      clearTimeout(snapshot.timer);
    }
    const remaining = snapshot.deadline - Date.now();
    if (remaining <= 0) throw new RequestError("timeout", "Tab snapshot timed out.");
    const tabs = snapshot.pages.pop();
    let next_cursor = null;
    if (snapshot.pages.length) {
      next_cursor = crypto.randomUUID();
      snapshot.timer = setTimeout(() => this.cursors.delete(next_cursor), remaining);
      this.cursors.set(next_cursor, snapshot);
    }
    return {tabs, next_cursor};
  }
}

// Each row contains an int32, a UUID and a boolean. Even 8192 rows fit one native frame.
const MAX_WINDOWS = 8192;
const NORMAL_WINDOWS = {populate: false, windowTypes: ["normal"]};

class WindowObserver {
  keys = new Map();
  focusEpoch = crypto.randomUUID();
  topology = {};
  lastFocus;
  pending = 0;
  sequence = 0;
  lastRead = 0;

  focusChanged() {
    // Rotate even on repeated IDs and WINDOW_ID_NONE. A→B→A is a new interval.
    this.focusEpoch = crypto.randomUUID();
    this.lastFocus = undefined;
  }

  lifetimeChanged(id) {
    this.keys.delete(id);
    this.topology = {};
    this.focusChanged();
  }

  async query(call) {
    if (this.pending >= MAX_SNAPSHOTS) throw new RequestError("unavailable", "Too many window queries.");
    this.pending++;
    try {
      return await call();
    } finally {
      // A browser call still occupies a slot if the caller has already timed out.
      this.pending--;
    }
  }

  async read(params, deadline) {
    if (!params || Array.isArray(params) || typeof params !== "object" || Object.keys(params).length ||
        !Number.isSafeInteger(deadline)) throw new RequestError("unavailable", "Invalid window query.");
    const remaining = deadline - Date.now();
    const timeout = new RequestError("timeout", "Window query timed out.");
    if (remaining <= 0) throw timeout;
    const epoch = this.focusEpoch;
    const sequence = ++this.sequence;
    let timer;
    try {
      const expires = new Promise((_, reject) => { timer = setTimeout(() => reject(timeout), remaining); });
      const raw = await Promise.race([this.query(() => chrome.windows.getAll(NORMAL_WINDOWS)), expires]);
      if (currentWindows !== this || this.focusEpoch !== epoch || sequence < this.lastRead) {
        throw new RequestError("unavailable", "Windows changed during observation.");
      }
      if (!Array.isArray(raw) || raw.length > MAX_WINDOWS) {
        throw new RequestError("unavailable", "Invalid window list.");
      }
      const keys = new Map();
      const windows = [];
      const focusedIds = [];
      for (const window of raw) {
        if (window?.type !== "normal" || !validId(window.id) || keys.has(window.id) ||
            typeof window.focused !== "boolean") throw new RequestError("unavailable", "Invalid normal window.");
        const key = this.keys.get(window.id) ?? crypto.randomUUID();
        keys.set(window.id, key);
        windows.push({window_id: window.id, key, focused: window.focused});
        if (window.focused) focusedIds.push(window.id);
      }
      if (Date.now() >= deadline) throw timeout;
      const focus = focusedIds.sort((a, b) => a - b).join(",");
      // A query can see a change before its Chrome event arrives.
      if (this.lastFocus !== undefined) {
        const membershipChanged = keys.size !== this.keys.size || [...keys.keys()].some(id => !this.keys.has(id));
        if (membershipChanged) this.topology = {};
        if (membershipChanged || this.lastFocus !== focus) this.focusChanged();
      }
      this.lastFocus = focus;
      this.keys = keys;
      this.lastRead = sequence;
      return {focus_epoch: this.focusEpoch, windows};
    } finally {
      clearTimeout(timer);
    }
  }

  async actionKey(id, topology, expires) {
    if (this.topology !== topology) return null;
    const known = this.keys.get(id);
    if (known) return known;
    const lastRead = this.lastRead;
    // The activated tab can belong to a popup or to a window never sampled by this client.
    try {
      const window = await Promise.race([this.query(() => chrome.windows.get(id, NORMAL_WINDOWS)), expires]);
      if (window?.type !== "normal" || window.id !== id || currentWindows !== this ||
          this.topology !== topology || this.keys.size >= MAX_WINDOWS) return null;
      // A later full sample already established whether this exact window exists.
      if (this.lastRead !== lastRead) return this.keys.get(id) ?? null;
      const key = this.keys.get(id) ?? crypto.randomUUID();
      this.keys.set(id, key);
      return key;
    } catch {
      return null;
    }
  }
}

async function focusTab(port, params, deadline, observer) {
  const tabId = params?.tab_id;
  if (!validId(tabId) || Object.keys(params).length !== 1 || !Number.isSafeInteger(deadline)) {
    throw new RequestError("unavailable", "Invalid focus request.");
  }
  const timeout = new RequestError("timeout", "Tab activation timed out.");
  const actionDeadline = deadline - FOCUS_REPLY_MARGIN_MS;
  const remaining = actionDeadline - Date.now();
  if (remaining <= 0) throw timeout;
  let timer;
  const expires = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeout), remaining);
  });
  const topology = observer?.topology;
  try {
    let tab;
    try {
      tab = await Promise.race([chrome.tabs.update(tabId, {active: true}), expires]);
    } catch (error) {
      if (error === timeout) throw timeout;
      if (error?.message === `No tab with id: ${tabId}.`) {
        throw new RequestError("stale_target", "The target tab is no longer open.");
      }
      throw new RequestError("unavailable", "Chrome could not activate the tab.");
    }
    if (!tab) throw new RequestError("stale_target", "The target tab is no longer open.");
    if (tab.id !== tabId || tab.active !== true) {
      throw new RequestError("unavailable", "Chrome did not confirm tab activation.");
    }
    const result = {tab_activated: true, window_focus_requested: false};
    if (observer) result.window_key = null;
    if (currentPort !== port || !validId(tab.windowId) || Date.now() >= actionDeadline) return result;
    const key = observer?.actionKey(tab.windowId, topology, expires);
    try {
      const window = await Promise.race([
        chrome.windows.update(tab.windowId, {focused: true}),
        expires,
      ]);
      // Chrome acknowledged this window request. Keyboard delivery depends on the compositor.
      result.window_focus_requested = window?.id === tab.windowId;
    } catch {
      // Preserve the completed tab activation on a denied or timed out window request.
    }
    if (observer) {
      const candidate = await key;
      if (observer.topology === topology && observer.keys.get(tab.windowId) === candidate) {
        result.window_key = candidate;
      }
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

const SESSIONS_PERMISSION = {permissions: ["sessions"]};
const MAX_RECENT = 25;

function permissionDenied() {
  return new RequestError("permission_denied", "Recently closed sessions are disabled for this profile.");
}

function staleSession() {
  return new RequestError("stale_target", "This recently closed entry is no longer available.");
}

function localEntries(sessions) {
  if (!Array.isArray(sessions) || sessions.length > MAX_RECENT) {
    throw new RequestError("unavailable", "Invalid recently closed list.");
  }
  const entries = [];
  const ids = new Set();
  for (const session of sessions) {
    const kind = session.tab ? "tab" : "window";
    const item = session[kind];
    if (!item) continue; // Unsupported group or split.
    const id = item.sessionId;
    // Chromium forms local session IDs from positive int32s. Synced IDs have a device prefix.
    if (typeof id !== "string" || !/^[1-9][0-9]{0,9}$/.test(id) || !validId(Number(id))) continue;
    if (ids.has(id) || (session.tab && session.window)) {
      throw new RequestError("unavailable", "Ambiguous recently closed entry.");
    }
    ids.add(id);
    entries.push({id, kind, item, modified: session.lastModified});
  }
  return entries;
}

class LocalSessions {
  // Keep only identities on this port. Each successful snapshot replaces the map.
  refs = new Map();
  epoch = 0;
  sequence = 0;
  lastChange = 0;
  pending = 0;

  revoke() {
    this.epoch++;
    this.refs.clear();
  }

  forget(ref) {
    if (this.refs.get(ref.id) === ref) {
      this.refs.delete(ref.id);
      this.lastChange = ++this.sequence;
    }
  }

  snapshot(entries) {
    const refs = new Map();
    const sessions = [];
    let bytes = 0;
    const encoder = new TextEncoder();
    for (const {id, kind, item, modified} of entries) {
      const previous = this.refs.get(id);
      const ref = previous?.kind === kind ? previous : {id, kind, key: crypto.randomUUID(), claimed: false};
      refs.set(id, ref);
      if (ref.claimed) continue;
      const title = kind === "tab" ? item.title ?? null : null;
      const url = kind === "tab" ? item.url ?? null : null;
      const count = kind === "tab" ? 1 : Array.isArray(item.tabs) && item.tabs.length;
      if (!Number.isSafeInteger(modified) || modified < 0 || !Number.isSafeInteger(count) || count < 1 ||
          (title !== null && typeof title !== "string") || (url !== null && typeof url !== "string")) {
        throw new RequestError("unavailable", "Chrome returned an invalid recently closed entry.");
      }
      const row = {key: ref.key, kind, last_modified_s: modified, title, url, tab_count: count};
      if ((title?.length ?? 0) + (url?.length ?? 0) > PAGE_BYTES ||
          (bytes += encoder.encode(JSON.stringify(row)).length + 1) > PAGE_BYTES) {
        throw new RequestError("unavailable", "Recently closed list exceeds the native message limit.");
      }
      sessions.push(row);
    }
    this.refs = refs;
    return {sessions};
  }

  async run(method, params, deadline) {
    if (!Number.isSafeInteger(deadline) || !params || typeof params !== "object" ||
        (method === "recent" ? Object.keys(params).length !== 0 :
          typeof params.key !== "string" || Object.keys(params).length !== 1)) {
      throw new RequestError("unavailable", "Invalid session request.");
    }
    if (this.pending >= MAX_SNAPSHOTS) throw new RequestError("unavailable", "Too many session requests.");
    const epoch = this.epoch;
    const timeout = new RequestError("timeout", "Session request timed out.");
    let expired = false;
    const checkConnectionAndDeadline = () => {
      if (currentSessions !== this) throw staleSession();
      if (expired || Date.now() >= deadline) throw timeout;
    };
    const check = () => {
      if (epoch !== this.epoch) throw permissionDenied();
      checkConnectionAndDeadline();
    };
    const checkPermission = async () => {
      check();
      const granted = await chrome.permissions.contains(SESSIONS_PERMISSION);
      check();
      if (!granted) {
        this.revoke();
        throw permissionDenied();
      }
    };
    const perform = async () => {
      await checkPermission();
      check();
      const ref = method === "restore" && [...this.refs.values()].find(target => target.key === params.key);
      if (method === "restore" && (!ref || ref.claimed)) throw staleSession();
      const sequence = ++this.sequence;
      let raw;
      try {
        raw = await chrome.sessions.getRecentlyClosed({maxResults: MAX_RECENT});
      } catch {
        await checkPermission();
        throw new RequestError("unavailable", "Chrome could not list recently closed sessions.");
      }
      await checkPermission();
      check();
      const entries = localEntries(raw);
      if (method === "recent") {
        // An older read cannot revive references after a newer list or restore.
        if (sequence < this.lastChange &&
            (entries.length !== this.refs.size || entries.some(({id, kind}) => {
              const ref = this.refs.get(id);
              return !ref || ref.kind !== kind || ref.claimed;
            }))) {
          throw new RequestError("unavailable", "Recently closed list changed.");
        }
        this.lastChange = Math.max(this.lastChange, sequence);
        const result = this.snapshot(entries);
        check();
        return result;
      }
      if (ref !== this.refs.get(ref.id) || ref.claimed) throw staleSession();
      if (!entries.some(entry => entry.id === ref.id && entry.kind === ref.kind)) {
        this.forget(ref);
        throw staleSession();
      }
      check();
      // Claim before dispatch. A missed reply can still mean that Chrome restored the entry.
      ref.claimed = true;
      this.lastChange = ++this.sequence;
      let restored;
      try {
        restored = await chrome.sessions.restore(ref.id);
      } catch (error) {
        await checkPermission();
        if (error?.message === `Invalid session id: "${ref.id}".`) {
          this.forget(ref);
          throw staleSession();
        }
        // These checks occur before Chrome calls RestoreEntryById. A fresh list can issue a new key.
        if (["There are no browser windows to restore the session.", "Unable to determine live tab context.",
             "Tabs cannot be edited right now (user may be dragging a tab)."].includes(error?.message)) {
          this.forget(ref);
        }
        throw new RequestError("unavailable", "Chrome could not confirm session restore.");
      }
      if (!validId(restored?.[ref.kind]?.id) || (restored.tab && restored.window)) {
        await checkPermission();
        throw new RequestError("unavailable", "Chrome could not confirm session restore.");
      }
      // The grant covered dispatch. Acknowledge only the outcome and the kind already selected.
      checkConnectionAndDeadline();
      return {restored: true, kind: ref.kind};
    };
    check();
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(timeout); }, deadline - Date.now());
    });
    this.pending++;
    try {
      return await Promise.race([perform().finally(() => { this.pending--; }), limit]);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function respond(port, tabReader, message) {
  const reply = {protocol_version: PROTOCOL_VERSION, id: message.id};
  try {
    const cursor = message.params?.cursor;
    if (message.method === "focus" || message.method === "focus_window") {
      const observer = message.method === "focus_window" ? currentWindows : undefined;
      reply.result = await focusTab(port, message.params, message.deadline_ms, observer);
    } else if (message.method === "windows") {
      const observer = currentWindows;
      const result = await observer.read(message.params, message.deadline_ms);
      if (result.focus_epoch !== observer.focusEpoch) {
        throw new RequestError("unavailable", "Windows changed during observation.");
      }
      reply.result = result;
    } else if (message.method === "recent" || message.method === "restore") {
      const sessions = currentSessions;
      const epoch = sessions.epoch;
      const result = await sessions.run(message.method, message.params, message.deadline_ms);
      if (message.method === "recent" && epoch !== sessions.epoch) throw permissionDenied();
      reply.result = result;
    } else if (message.method === "tabs" && (cursor === null || typeof cursor === "string")) {
      reply.result = await tabReader.read(cursor);
    } else {
      throw new RequestError("unavailable", "Unsupported native request.");
    }
  } catch (error) {
    // Chrome's error messages may contain browsing data.
    reply.error = error instanceof RequestError
      ? {code: error.code, message: error.message}
      : {code: "unavailable", message: "Chrome could not complete the request."};
  }
  if (currentPort === port) port.postMessage(reply);
}

function scheduleRetry() {
  if (retryTimer !== undefined) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    connect();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
}

function connect() {
  if (currentPort || retryTimer !== undefined) return;
  let port;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch {
    scheduleRetry();
    return;
  }
  currentPort = port;
  currentSessions = new LocalSessions();
  currentWindows = new WindowObserver();
  let ready = false;
  const tabReader = new TabReader();

  function finish() {
    if (currentPort !== port) return;
    currentPort = undefined;
    currentSessions.revoke();
    currentSessions = undefined;
    currentWindows = undefined;
    tabReader.close();
    clearTimeout(handshakeTimer);
    scheduleRetry();
  }

  function close() {
    port.disconnect();
    // Chrome only sends onDisconnect to the other end of a local disconnect.
    finish();
  }

  const handshakeTimer = setTimeout(close, HANDSHAKE_TIMEOUT_MS);
  port.onDisconnect.addListener(() => {
    // Reading lastError handles Chrome's diagnostic for an unavailable host.
    void chrome.runtime.lastError;
    finish();
  });
  port.onMessage.addListener((message) => {
    if (currentPort !== port) return;
    if (message?.protocol_version !== PROTOCOL_VERSION || !Number.isSafeInteger(message.id) || message.id <= 0) {
      close();
      return;
    }
    if (ready) {
      respond(port, tabReader, message).catch(close);
      return;
    }
    if (message.id !== HELLO_ID || message.result?.connected !== true) {
      close();
      return;
    }
    ready = true;
    clearTimeout(handshakeTimer);
    retryDelay = INITIAL_RETRY_MS;
  });
  try {
    port.postMessage({
      protocol_version: PROTOCOL_VERSION,
      id: HELLO_ID,
      method: "hello",
      params: {version_name: chrome.runtime.getManifest().version_name},
    });
  } catch {
    close();
  }
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.windows.onCreated.addListener(window => currentWindows?.lifetimeChanged(window.id));
chrome.windows.onRemoved.addListener(id => currentWindows?.lifetimeChanged(id));
chrome.windows.onFocusChanged.addListener(() => currentWindows?.focusChanged());
chrome.permissions.onRemoved.addListener(change => {
  if (change.permissions?.includes("sessions")) currentSessions?.revoke();
});
connect();
