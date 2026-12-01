const HOST = "dev.dstoc.chromectl";
const PROTOCOL_VERSION = 1;
const HELLO_ID = 1;
const INITIAL_RETRY_MS = 250;
const MAX_RETRY_MS = 16_000;
const HANDSHAKE_TIMEOUT_MS = 3_000;

let currentPort;
let retryTimer;
let retryDelay = INITIAL_RETRY_MS;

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

  function finish() {
    if (currentPort !== port) return;
    currentPort = undefined;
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
    if (ready || message?.protocol_version !== PROTOCOL_VERSION ||
        message.id !== HELLO_ID || message.result?.connected !== true) {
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
