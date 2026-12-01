importScripts("consent.js");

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
let currentSynced;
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

// Even with two five-digit dimensions per row, 8192 windows fit one native frame.
const MAX_WINDOWS = 8192;
const NORMAL_WINDOWS = {populate: false, windowTypes: ["normal"]};

function validDimension(value) {
  return Number.isInteger(value) && value > 0 && value <= 65_535;
}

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
        const row = {window_id: window.id, key, focused: window.focused};
        if (validDimension(window.width) && validDimension(window.height)) {
          row.width = window.width;
          row.height = window.height;
        }
        windows.push(row);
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

const sessionConsent = installSessionConsent(scope => {
  if (scope === "local") currentSessions?.revoke();
  if (scope === "synced") currentSynced?.revoke();
});
const MAX_SESSION_RESULTS = 25;

function permissionDenied() {
  return new RequestError("permission_denied", "Recently closed sessions are disabled for this profile.");
}

function staleSession() {
  return new RequestError("stale_target", "This recently closed entry is no longer available.");
}

function localEntries(sessions) {
  if (!Array.isArray(sessions) || sessions.length > MAX_SESSION_RESULTS) {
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

// Both session features check their own grant before each Chrome read and action.
// A Chrome request that outlives the caller still occupies its concurrency slot.
async function withSessionAccess(owner, scope, deadline, operation) {
  if (owner.pending >= MAX_SNAPSHOTS) throw new RequestError("unavailable", "Too many session requests.");
  const epoch = owner.epoch;
  const port = currentPort;
  const denied = scope === "local" ? permissionDenied : syncedDenied;
  const timeout = new RequestError("timeout", "Session request timed out.");
  let expired = false;
  const checkConnectionAndDeadline = () => {
    if (currentPort !== port) throw scope === "local" ? staleSession() : staleSyncedTab();
    if (expired || Date.now() >= deadline) throw timeout;
  };
  const check = () => {
    if (owner.epoch !== epoch) throw denied();
    checkConnectionAndDeadline();
  };
  const checkPermission = async () => {
    check();
    const granted = await sessionConsent.enabled(scope);
    check();
    if (!granted) {
      owner.revoke();
      throw denied();
    }
  };
  const perform = async () => {
    await checkPermission();
    check();
    return operation({check, checkPermission, checkConnectionAndDeadline});
  };
  check();
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(timeout); }, deadline - Date.now());
  });
  owner.pending++;
  try {
    return await Promise.race([perform().finally(() => { owner.pending--; }), limit]);
  } finally {
    clearTimeout(timer);
  }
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
    return withSessionAccess(this, "local", deadline, async ({check, checkPermission, checkConnectionAndDeadline}) => {
      const ref = method === "restore" && [...this.refs.values()].find(target => target.key === params.key);
      if (method === "restore" && (!ref || ref.claimed)) throw staleSession();
      const sequence = ++this.sequence;
      let raw;
      try {
        raw = await chrome.sessions.getRecentlyClosed({maxResults: MAX_SESSION_RESULTS});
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
    });
  }
}

function syncedDenied() {
  return new RequestError("permission_denied", "Synced tabs are disabled for this profile.");
}

function staleSyncedTab() {
  return new RequestError("stale_target", "This synced tab is no longer available.");
}

function openableUrl(value) {
  if (typeof value !== "string" || !/^https?:\/\/[^@/?#]+(?:[/?#]|$)/i.test(value) ||
      /[\s\\\u0000-\u001f\u007f]/.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

class SyncedTabs {
  // Keep identities only while this port has synced consent. The URL is part of the selection.
  refs = new Map();
  epoch = 0;
  sequence = 0;
  applied = 0;
  pending = 0;

  revoke() {
    this.epoch++;
    this.refs.clear();
  }

  snapshot(devices, check) {
    const invalid = () => new RequestError("unavailable", "Chrome returned an invalid synced tab list.");
    const tooLarge = () => new RequestError("unavailable", "Synced tab list exceeds the size limit.");
    const refs = new Map();
    const identities = new Set();
    const tabs = [];
    const encoder = new TextEncoder();
    let bytes = 0;
    let visited = 0;
    let identitySize = 0;
    const visit = () => {
      check();
      if (++visited > 65_536) throw tooLarge();
    };
    if (!Array.isArray(devices)) throw invalid();
    for (const device of devices) {
      visit();
      if (typeof device?.deviceName !== "string" || !Array.isArray(device.sessions)) throw invalid();
      for (const session of device.sessions) {
        visit();
        const win = session?.window;
        const windowId = win?.sessionId;
        if (typeof windowId !== "string" || !windowId || !Array.isArray(win.tabs) ||
            !Number.isSafeInteger(session.lastModified) || session.lastModified < 0) throw invalid();
        for (const tab of win.tabs) {
          visit();
          const tabId = tab?.sessionId;
          if (typeof tabId !== "string" || !tabId) throw invalid();
          // IDs are opaque. Include their retained size even for non-openable entries.
          identitySize += windowId.length + tabId.length;
          if (identitySize > PAGE_BYTES) throw tooLarge();
          const identity = JSON.stringify([windowId, tabId]);
          if (identities.has(identity)) throw invalid();
          identities.add(identity);
          if (typeof tab.url === "string" && tab.url.length > PAGE_BYTES) throw tooLarge();
          if (!openableUrl(tab.url)) continue;
          const title = tab.title ?? "";
          if (typeof title !== "string") throw invalid();
          if (device.deviceName.length + title.length + tab.url.length > PAGE_BYTES) throw tooLarge();
          let ref = this.refs.get(identity);
          if (ref?.url !== tab.url) {
            ref = {identity, url: tab.url, key: crypto.randomUUID()};
          }
          const row = {key: ref.key, device_name: device.deviceName, title, url: tab.url,
                       last_modified_s: session.lastModified};
          bytes += encoder.encode(JSON.stringify(row)).length + 1;
          if (bytes > PAGE_BYTES) throw tooLarge();
          refs.set(identity, ref);
          tabs.push(row);
        }
      }
    }
    check();
    this.refs = refs;
    return {tabs};
  }

  async run(method, params, deadline) {
    if (!Number.isSafeInteger(deadline) || !params || Array.isArray(params) || typeof params !== "object" ||
        (method === "synced_tabs" ? Object.keys(params).length !== 0 :
          typeof params.key !== "string" || Object.keys(params).length !== 1)) {
      throw new RequestError("unavailable", "Invalid synced tab request.");
    }
    return withSessionAccess(this, "synced", deadline, async ({check, checkPermission, checkConnectionAndDeadline}) => {
      const selected = method === "open_synced" && [...this.refs.values()].find(ref => ref.key === params.key);
      if (method === "open_synced" && !selected) throw staleSyncedTab();
      const sequence = ++this.sequence;
      let devices;
      try {
        devices = await chrome.sessions.getDevices({maxResults: MAX_SESSION_RESULTS});
      } catch {
        await checkPermission();
        throw new RequestError("unavailable", "Chrome could not list synced tabs.");
      }
      await checkPermission();
      check();
      if (sequence < this.applied) throw new RequestError("unavailable", "Synced tab list changed.");
      const result = this.snapshot(devices, check);
      this.applied = sequence;
      if (method === "synced_tabs") return result;
      if (this.refs.get(selected.identity) !== selected) throw staleSyncedTab();
      check();
      const created = await chrome.tabs.create({url: selected.url, active: true});
      checkConnectionAndDeadline();
      if (!validId(created?.id)) throw new RequestError("unavailable", "Chrome did not confirm the new tab.");
      return {opened: true};
    });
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
    } else if (message.method === "synced_tabs" || message.method === "open_synced") {
      const synced = currentSynced;
      const epoch = synced.epoch;
      const result = await synced.run(message.method, message.params, message.deadline_ms);
      if (message.method === "synced_tabs" && epoch !== synced.epoch) throw syncedDenied();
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
  currentSynced = new SyncedTabs();
  let ready = false;
  const tabReader = new TabReader();

  function finish() {
    if (currentPort !== port) return;
    currentPort = undefined;
    currentSessions.revoke();
    currentSessions = undefined;
    currentWindows = undefined;
    currentSynced.revoke();
    currentSynced = undefined;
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
connect();
