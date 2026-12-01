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

async function focusTab(port, params, deadline) {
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
    if (currentPort !== port || !validId(tab.windowId) || Date.now() >= actionDeadline) return result;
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
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function respond(port, tabReader, message) {
  const reply = {protocol_version: PROTOCOL_VERSION, id: message.id};
  try {
    const cursor = message.params?.cursor;
    if (message.method === "focus") {
      reply.result = await focusTab(port, message.params, message.deadline_ms);
    } else if (message.method === "tabs" && (cursor === null || typeof cursor === "string")) {
      reply.result = await tabReader.read(cursor);
    } else {
      throw new RequestError("unavailable", "Unsupported native request.");
    }
  } catch (error) {
    // Chrome's error messages may contain browsing data.
    reply.error = error instanceof RequestError
      ? {code: error.code, message: error.message}
      : {code: "unavailable", message: "Chrome tab query failed."};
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
  let ready = false;
  const tabReader = new TabReader();

  function finish() {
    if (currentPort !== port) return;
    currentPort = undefined;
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
connect();
