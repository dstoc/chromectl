const scopes = {
  local: {
    title: "Recently closed access",
    status: document.getElementById("status"),
    enable: document.getElementById("enable"),
    decline: document.getElementById("decline"),
    disable: document.getElementById("disable"),
  },
  synced: {
    title: "Synced tab access",
    status: document.getElementById("synced-status"),
    enable: document.getElementById("synced-enable"),
    decline: document.getElementById("synced-decline"),
    disable: document.getElementById("synced-disable"),
  },
};
const notice = document.getElementById("notice");

async function settings(action, change = {}) {
  const response = await chrome.runtime.sendMessage({type: "session-settings", action, ...change});
  if (response?.error || !response?.choices) throw Error("Settings unavailable.");
  return response;
}

async function refresh() {
  let state;
  try { state = await settings("read"); } catch {}
  if (state?.unsavedRevocation) {
    notice.textContent = "Access is blocked for now, but the change could not be saved. Reopen this popup to retry before restarting Chrome.";
  }
  for (const [scope, ui] of Object.entries(scopes)) {
    const enabled = state?.choices[scope];
    ui.enable.hidden = ui.decline.hidden = enabled !== false;
    ui.disable.hidden = enabled !== true;
    ui.status.textContent = typeof enabled === "boolean"
      ? `${ui.title} is ${enabled ? "on" : "off"} for this profile.`
      : "Could not check access. Reopen this popup to try again.";
  }
}

async function change(scope, enabled) {
  for (const button of document.querySelectorAll("button")) button.disabled = true;
  notice.textContent = "";
  try {
    // Keep request() in the click handler's user gesture, even on the first grant.
    if (enabled && !await chrome.permissions.request({permissions: ["sessions"]})) {
      notice.textContent = "Chrome did not grant access.";
    } else {
      await settings("set", {scope, enabled});
    }
  } catch {
    notice.textContent = "Could not change access.";
  }
  await refresh();
  for (const button of document.querySelectorAll("button")) button.disabled = false;
}

for (const [scope, ui] of Object.entries(scopes)) {
  ui.enable.addEventListener("click", () => change(scope, true));
  ui.disable.addEventListener("click", () => change(scope, false));
  ui.decline.addEventListener("click", () => {
    notice.textContent = "No access was requested.";
    return refresh();
  });
}
refresh();
