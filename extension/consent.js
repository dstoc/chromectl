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
  let revision = 0;
  let resetNeeded = false;
  const off = {local: false, synced: false};

  function serialize(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  async function save(next) {
    await store.write(next);
    choices = next;
  }

  async function reset() {
    await save(off);
    resetNeeded = false;
  }

  async function read() {
    const granted = await chrome.permissions.contains(SESSIONS_GRANT);
    if (resetNeeded) await reset();
    if (choices === undefined) {
      const saved = await store.read();
      if (saved === undefined) {
        // Only the local feature existed before these preferences. The popup
        // completes this migration before offering its first permission request.
        await save({local: granted, synced: false});
      } else if (scopes.every(scope => typeof saved?.[scope] === "boolean")) {
        choices = saved;
      } else {
        await save(off);
      }
    }
    if (!granted && (choices.local || choices.synced)) {
      for (const scope of scopes) invalidate(scope);
      resetNeeded = true;
      await reset();
    }
    return granted;
  }

  chrome.permissions.onRemoved.addListener(change => {
    if (!change.permissions?.includes("sessions")) return;
    revision++;
    resetNeeded = true;
    for (const scope of scopes) invalidate(scope);
    serialize(reset).catch(() => {});
  });

  async function settings(message, atRevision) {
    const granted = await read();
    if (revision !== atRevision) throw Error("Permission changed.");
    if (message.action === "read") return choices;
    const {scope, enabled} = message;
    if (message.action !== "set" || !scopes.includes(scope) || typeof enabled !== "boolean") {
      throw Error("Invalid permission setting.");
    }
    if (enabled && !granted) throw Error("Chrome permission unavailable.");
    if (choices[scope] !== enabled) {
      if (!enabled) invalidate(scope);
      await save({...choices, [scope]: enabled});
    }
    if (!enabled && !choices.local && !choices.synced && granted) {
      const removed = await chrome.permissions.remove(SESSIONS_GRANT);
      if (!removed && await chrome.permissions.contains(SESSIONS_GRANT)) throw Error("Chrome retained permission.");
    }
    return choices;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("permissions.html") ||
        (sender.frameId !== undefined && sender.frameId !== 0) || message?.type !== "session-settings") {
      return false;
    }
    const atRevision = revision;
    serialize(() => settings(message, atRevision)).then(
      result => sendResponse({choices: result}), () => sendResponse({error: true}),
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
