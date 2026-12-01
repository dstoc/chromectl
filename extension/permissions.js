const sessions = {permissions: ["sessions"]};
const enable = document.getElementById("enable");
const decline = document.getElementById("decline");
const disable = document.getElementById("disable");
const statusLine = document.getElementById("status");
const notice = document.getElementById("notice");

async function refresh() {
  try {
    const granted = await chrome.permissions.contains(sessions);
    enable.hidden = decline.hidden = granted;
    disable.hidden = !granted;
    statusLine.textContent = `Recently closed access is ${granted ? "on" : "off"} for this profile.`;
  } catch {
    enable.hidden = decline.hidden = true;
    disable.hidden = true;
    statusLine.textContent = "Could not check access. Reopen this popup to try again.";
  }
}

async function change(grant) {
  enable.disabled = decline.disabled = disable.disabled = true;
  notice.textContent = "";
  try {
    const changed = grant ? await chrome.permissions.request(sessions) : await chrome.permissions.remove(sessions);
    if (!changed) notice.textContent = grant ? "Chrome did not grant access." : "Chrome did not remove access.";
  } catch {
    notice.textContent = "Chrome could not change access.";
  }
  await refresh();
  enable.disabled = decline.disabled = disable.disabled = false;
}

enable.addEventListener("click", () => change(true));
decline.addEventListener("click", () => {
  notice.textContent = "No access was requested.";
  return refresh();
});
disable.addEventListener("click", () => change(false));
refresh();
