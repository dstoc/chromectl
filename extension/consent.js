// Only the extension worker reads or writes these two profile-local choices.
const SESSIONS_GRANT = {permissions: ["sessions"]};
const scopes = ["local", "synced"];

function sessionPreferenceStore() {
  let opening;
  function database() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const request = indexedDB.open("chromectl-settings", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("settings");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      }).catch(error => { opening = undefined; throw error; });
    }
    return opening;
  }
  async function transact(mode, operation) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("settings", mode);
      const request = operation(transaction.objectStore("settings"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error || new Error("Settings transaction aborted."));
    });
  }
  return {
    read: () => transact("readonly", store => store.get("sessions")),
    write: choices => transact("readwrite", store => store.put(choices, "sessions")),
  };
}

function installSessionConsent(invalidate, store = sessionPreferenceStore()) {
  let pending = Promise.resolve();
  let choices;
  let hasSettings = false;
  let unsavedRevocation = false;
  let revision = 0;
  const off = {local: false, synced: false};
  // Only a grant that predates this worker can migrate on an extension update.
  const initialGrant = (async () => chrome.permissions.contains(SESSIONS_GRANT))().catch(() => false);

  function serialize(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  async function save(next) {
    await store.write(next);
    choices = next;
    hasSettings = true;
    unsavedRevocation = false;
  }

  function restrict(next) {
    // Deny immediately even if the write fails. Later reads retry the write.
    choices = next;
    hasSettings = true;
    unsavedRevocation = true;
  }

  async function retryRevocation() {
    if (unsavedRevocation) {
      try { await save(choices); } catch { /* Keep the in-memory restriction. */ }
    }
  }

  async function read() {
    if (choices === undefined) {
      const saved = await store.read();
      hasSettings = saved !== undefined;
      if (scopes.every(scope => typeof saved?.[scope] === "boolean")) {
        choices = {local: saved.local, synced: saved.synced};
      } else {
        // A cold read of a missing record grants nothing. Leave it absent so
        // a genuine upgrade event can still migrate if a read arrived first.
        choices = off;
      }
    }
    const granted = await chrome.permissions.contains(SESSIONS_GRANT);
    if (!granted && (choices.local || choices.synced)) {
      for (const scope of scopes) invalidate(scope);
      restrict(off);
    }
    await retryRevocation();
    return granted;
  }

  chrome.permissions.onRemoved.addListener(change => {
    if (!change.permissions?.includes("sessions")) return;
    revision++;
    for (const scope of scopes) invalidate(scope);
    serialize(async () => {
      restrict(off);
      await retryRevocation();
    }).catch(() => {});
  });

  // These are the pre-split manifest versions that could grant local sessions.
  // An unpacked reload can also report "update" with an identical version.
  const localOnlyVersions = ["0.0.0.1", "0.1.0", "0.1.1"];
  chrome.runtime.onInstalled.addListener(details => {
    if (details?.reason !== "update" || !localOnlyVersions.includes(details.previousVersion) ||
        localOnlyVersions.includes(chrome.runtime.getManifest().version)) return;
    const atRevision = revision;
    serialize(async () => {
      if (await initialGrant && await read() && !hasSettings && revision === atRevision) {
        await save({local: true, synced: false});
      }
    }).catch(() => {});
  });

  async function settings(message, atRevision) {
    const granted = await read();
    if (revision !== atRevision) throw Error("Permission changed.");
    if (message.action !== "read") {
      const {scope, enabled} = message;
      if (message.action !== "set" || !scopes.includes(scope) || typeof enabled !== "boolean") {
        throw Error("Invalid permission setting.");
      }
      if (enabled) {
        if (!granted) throw Error("Chrome permission unavailable.");
        if (!choices[scope]) await save({...choices, [scope]: true});
      } else {
        invalidate(scope);
        restrict({...choices, [scope]: false});
        await retryRevocation();
        if (!choices.local && !choices.synced && granted) {
          const removed = await chrome.permissions.remove(SESSIONS_GRANT);
          if (!removed && await chrome.permissions.contains(SESSIONS_GRANT)) throw Error("Chrome retained permission.");
        }
      }
    }
    return {choices, unsavedRevocation};
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("permissions.html") ||
        (sender.frameId !== undefined && sender.frameId !== 0) || message?.type !== "session-settings") {
      return false;
    }
    const atRevision = revision;
    serialize(() => settings(message, atRevision)).then(
      result => sendResponse(result), () => sendResponse({error: true}),
    );
    return true;
  });

  serialize(read).catch(() => {});
  return {
    async enabled(scope) {
      const atRevision = revision;
      try {
        return await serialize(async () => await read() && revision === atRevision && choices[scope] === true);
      } catch { return false; }
    },
  };
}
