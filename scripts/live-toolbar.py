#!/usr/bin/env python3
"""Exercise Chrome's Extensions toolbar and chromectl's action popup in a fresh Xvfb."""

from collections import Counter
from contextlib import ExitStack
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import time

from gi.repository import GLib
import pyatspi

sessions = runpy.run_path(str(Path(__file__).with_name("live-sessions.py")))
wait_for = sessions["wait_for"]


class ChromeUI:
    """Match native controls or popup buttons on this test's private accessibility bus."""

    def __init__(self, desktop):
        self.desktop = desktop

    def controls(self):
        stack = [(node, False) for node in pyatspi.Registry.getDesktop(0)]
        while stack:
            node, document = stack.pop()
            if node is None:
                continue
            try:
                name = node.name or ""
                role = node.getRoleName()
                document = document or role.startswith("document")
                if name and ("button" in role or "menu item" in role or role == "switch"):
                    yield name, role, node, document
                stack.extend((child, document) for child in node)
            except (LookupError, RuntimeError, GLib.Error):
                continue

    def click(self, label, match, *, web_only=False):
        evidence = Counter()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            evidence.clear()
            for name, role, node, document in self.controls():
                # Report only fixture-related labels if diagnostics are needed.
                safe = any(s in name.lower() for s in ("extension", "chromectl", "recently closed", "access off"))
                evidence[(role, name[:90] if safe else "(other)")] += 1
                if match(name) and (document or not web_only):
                    try:
                        x, y, w, h = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
                    except (LookupError, RuntimeError, GLib.Error):
                        continue
                    if w > 0 and h > 0 and x + w // 2 >= 0 and y + h // 2 >= 0:
                        self.desktop.xdo("mousemove", x + w // 2, y + h // 2, "click", 1)
                        return
            time.sleep(0.1)
        raise AssertionError(f"Missing {label}; disposable controls: {dict(evidence)}")


def exercise(f):
    # Start accessibility before Chrome starts, as a desktop screen reader would.
    pyatspi.Registry.getDesktop(0)
    f.env["ACCESSIBILITY_ENABLED"] = "1"
    browser, window, _ = f.browser("toolbar", "Toolbar-Keep")
    ui = ChromeUI(f.desktop)

    def show_popup(window):
        f.desktop.focus_window(window)
        ui.click("Extensions toolbar button", lambda n: n in {"Extensions", "Extensions menu"}
                 or (n.startswith("Extensions ") and n.endswith("Select to open menu")))
        ui.click("chromectl action in Extensions menu",
                 lambda n: n == "chromectl" or n.startswith(("chromectl\n", "chromectl,")))
        def popup_text():
            text = f.desktop.page_text()
            return text if "Recently closed access is off for this profile." in text else None

        text = wait_for(popup_text, "Toolbar popup was not displayed")
        normalized = " ".join(text.split())
        assert "Read your browsing history on all your signed-in devices." in normalized
        assert "permission includes access to synced sessions." in normalized
        assert "chromectl reads only local sessions when you run a command." in normalized
        assert {tab["title"] for tab in f.tabs()} == {"Toolbar-Keep"}

    f.error("permission_denied", "recent", "--json")
    show_popup(window)
    ui.click("Keep access off", lambda n: n == "Keep access off")
    f.wait_settings("No access was requested.")
    f.error("permission_denied", "recent", "--json")
    print("Chrome's toolbar popup disclosed the permission; Keep access off left it denied.", flush=True)

    # Reload the extension through its Chrome details page, leaving the same tab open.
    keep = f.tab("Toolbar-Keep")
    f.desktop.key("Escape")
    f.desktop.key("ctrl+t")
    extension_id = sessions["SETTINGS"].split("/")[2]
    details = f"chrome://extensions/?id={extension_id}"
    f.desktop.navigate(details)
    wait_for(lambda: any(row["url"] == details for row in f.tabs()), "Missing extension details")
    ui.click("unpacked extension Reload", lambda n: n == "Reload", web_only=True)

    def reconnected():
        result = subprocess.run([f.cli, "tabs", "--json"], env=f.env, capture_output=True, timeout=5)
        payload = json.loads(result.stdout)
        if result.returncode == 1 and payload.get("error", {}).get("code") == "not_connected":
            return None
        assert result.returncode == 0 and not result.stderr
        for row in payload["tabs"]:
            if row["title"] == "Toolbar-Keep" and row["profile_id"] != keep["profile_id"]:
                assert (row["tab_id"], row["window_id"]) == (keep["tab_id"], keep["window_id"])
                return row["profile_id"]
        return None

    profile = wait_for(reconnected, "Extension Reload did not start a new profile connection")
    assert browser.poll() is None
    f.error("permission_denied", "--profile", profile, "recent", "--json")
    f.desktop.key("ctrl+w")
    wait_for(lambda: [r["title"] for r in f.tabs()] == ["Toolbar-Keep"], "Extension details did not close")
    print("Chrome reloaded the unpacked extension in place; the same live tab remained and sessions stayed off.", flush=True)

    show_popup(window)
    ui.click("Enable recently closed tabs and windows", lambda n: n == "Enable recently closed tabs and windows")
    native = False
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        r = subprocess.run([f.cli, "--profile", profile, "recent", "--json"], env=f.env,
                           capture_output=True, timeout=5)
        if r.returncode == 0:
            assert not r.stderr and isinstance(json.loads(r.stdout)["sessions"], list)
            print(f"Granted through the toolbar popup. Native confirmation action required: {native}.", flush=True)
            return
        assert r.returncode == 1 and not r.stderr
        assert json.loads(r.stdout)["error"]["code"] == "permission_denied"
        if not native:
            native = f.desktop.allow_prompt()
        time.sleep(0.1)
    raise AssertionError("Enabling access through the toolbar popup did not grant sessions")


if __name__ == "__main__":
    subprocess.run(["gdbus", "call", "--session", "--dest", "org.a11y.Bus",
                    "--object-path", "/org/a11y/bus", "--method", "org.freedesktop.DBus.Properties.Set",
                    "org.a11y.Status", "IsEnabled", "<true>"], check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix="chromectl-toolbar-") as temp, ExitStack() as processes:
        exercise(sessions["Fixture"](Path(temp), Path(sys.argv[1]).resolve(),
                                     Path(sys.argv[2]).resolve(), processes))
