#!/usr/bin/env python3
"""Exercise Chrome's Extensions toolbar and chromectl's action popup in a fresh Xvfb."""

from collections import Counter
from contextlib import ExitStack
import json
import os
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

    def click(self, label, match):
        evidence = Counter()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            evidence.clear()
            for name, role, node, _ in self.controls():
                # Report only fixture-related labels if diagnostics are needed.
                safe = any(s in name.lower() for s in ("extension", "chromectl", "recently closed", "access off"))
                evidence[(role, name[:90] if safe else "(other)")] += 1
                if match(name):
                    try:
                        x, y, w, h = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
                    except (LookupError, RuntimeError, GLib.Error):
                        continue
                    if w > 0 and h > 0 and x + w // 2 >= 0 and y + h // 2 >= 0:
                        self.desktop.xdo("mousemove", x + w // 2, y + h // 2, "click", 1)
                        return
            time.sleep(0.1)
        raise AssertionError(f"Missing {label}; disposable controls: {dict(evidence)}")

    def web_control(self, label, element_id):
        evidence = set()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            for name, role, node, document in self.controls():
                if not document or name != label:
                    continue
                attributes = dict(a.split(":", 1) for a in node.getAttributes() if ":" in a)
                control_id = attributes.get("id", "")
                showing = node.getState().contains(pyatspi.STATE_SHOWING)
                evidence.add((control_id, role, showing))
                if control_id == element_id and showing:
                    return node
            time.sleep(0.1)
        raise AssertionError(f"Missing visible {element_id} control: {sorted(evidence)}")

    def activate(self, node):
        actions = node.queryAction()
        names = [actions.getName(i) for i in range(actions.nActions)]
        for i, action in enumerate(names):
            if action in {"press", "click", "check", "toggle", "doDefault"} and actions.doAction(i):
                return action
        raise AssertionError(f"No default activation for {node.name}: {names}")

    def enable_developer_mode(self):
        # A command-line extension becomes an ordinary unpacked extension on
        # its first UI reload. Chrome requires Developer mode for the latter.
        toggle = self.web_control("Developer mode", "devMode")

        def enabled():
            state = toggle.getState()
            return state.contains(pyatspi.STATE_CHECKED) or state.contains(pyatspi.STATE_PRESSED)

        before = enabled()
        if not before:
            self.activate(toggle)
        wait_for(enabled, "Chrome's Developer mode toggle stayed off")
        print(f"Disposable profile Developer mode was {'on' if before else 'off'} and is now on.", flush=True)

    def reload_extension(self):
        # Chrome also has a native page Reload command. Select the WebUI's
        # extension-specific button by its accessible role, name and HTML ID.
        node = self.web_control("Reload", "dev-reload-button")
        action = self.activate(node)
        print(f"Activated the visible unpacked extension Reload control ({action}).", flush=True)


def exercise(f):
    # Start accessibility before Chrome starts, as a desktop screen reader would.
    pyatspi.Registry.getDesktop(0)
    f.env["ACCESSIBILITY_ENABLED"] = "1"
    browser, window, _ = f.browser("toolbar", "Toolbar-Keep")
    ui = ChromeUI(f.desktop)

    def show_popup(state):
        f.desktop.focus_window(window)
        ui.click("Extensions toolbar button", lambda n: n in {"Extensions", "Extensions menu"}
                 or (n.startswith("Extensions ") and n.endswith("Select to open menu")))
        ui.click("chromectl action in Extensions menu",
                 lambda n: n == "chromectl" or n.startswith(("chromectl\n", "chromectl,")))
        def popup_text():
            text = f.desktop.page_text()
            return text if f"Recently closed access is {state} for this profile." in text else None

        text = wait_for(popup_text, "Toolbar popup was not displayed")
        normalized = " ".join(text.split())
        assert "Read your browsing history on all your signed-in devices." in normalized
        assert "permission includes access to synced sessions." in normalized
        assert "Choose each feature separately for this profile." in normalized
        assert "Enable synced tabs to list tabs Chrome has already synced from other devices" in normalized
        assert "and open a selected tab locally." in normalized
        assert {tab["title"] for tab in f.tabs()} == {"Toolbar-Keep"}

    f.error("permission_denied", "recent", "--json")
    show_popup("off")
    ui.click("Keep access off", lambda n: n == "Keep access off")
    f.wait_settings("No access was requested.")
    f.error("permission_denied", "recent", "--json")
    print("Chrome's toolbar popup disclosed the permission; Keep access off left it denied.", flush=True)

    profile = f.tab("Toolbar-Keep")["profile_id"]
    ui.click("Enable recently closed tabs and windows", lambda n: n == "Enable recently closed tabs and windows")
    native = False
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        r = subprocess.run([f.cli, "--profile", profile, "recent", "--json"], env=f.env,
                           capture_output=True, timeout=5)
        if r.returncode == 0:
            assert not r.stderr and isinstance(json.loads(r.stdout)["sessions"], list)
            print(f"Granted through the toolbar popup. Native confirmation action required: {native}.", flush=True)
            break
        assert r.returncode == 1 and not r.stderr
        assert json.loads(r.stdout)["error"]["code"] == "permission_denied"
        if not native:
            native = f.desktop.allow_prompt()
        time.sleep(0.1)
    else:
        raise AssertionError("Enabling access through the toolbar popup did not grant sessions")

    f.desktop.key("Escape")
    show_popup("on")
    ui.click("Disable recently closed tabs and windows", lambda n: n == "Disable recently closed tabs and windows")
    f.wait_settings("Recently closed access is off for this profile.")
    profile = f.tab("Toolbar-Keep")["profile_id"]
    f.error("permission_denied", "--profile", profile, "recent", "--json")
    print("Revoked access through the toolbar and verified the profile was denied.", flush=True)

    # Reload the extension through its Chrome details page, leaving the same tab open.
    keep = f.tab("Toolbar-Keep")
    f.desktop.key("Escape")
    f.desktop.key("ctrl+t")
    extension_id = sessions["SETTINGS"].split("/")[2]
    details = f"chrome://extensions/?id={extension_id}"
    f.desktop.navigate(details)
    wait_for(lambda: any(row["url"] == details for row in f.tabs()), "Missing extension details")
    ui.enable_developer_mode()
    f.error("permission_denied", "--profile", profile, "recent", "--json")
    old_host = sessions["helpers"]["find_host"](browser, f.cli)
    try:
        ui.reload_extension()
        assert sessions["helpers"]["exited"](old_host, 10000), "Reload left the original native host running"
    finally:
        os.close(old_host)
    print("The original native host exited after extension Reload.", flush=True)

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

    show_popup("off")


if __name__ == "__main__":
    subprocess.run(["gdbus", "call", "--session", "--dest", "org.a11y.Bus",
                    "--object-path", "/org/a11y/bus", "--method", "org.freedesktop.DBus.Properties.Set",
                    "org.a11y.Status", "IsEnabled", "<true>"], check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix="chromectl-toolbar-") as temp, ExitStack() as processes:
        exercise(sessions["Fixture"](Path(temp), Path(sys.argv[1]).resolve(),
                                     Path(sys.argv[2]).resolve(), processes))
