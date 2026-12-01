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
        stack = list(pyatspi.Registry.getDesktop(0))
        while stack:
            node = stack.pop()
            if node is None:
                continue
            try:
                name = node.name or ""
                role = node.getRoleName()
                if name and ("button" in role or "menu item" in role):
                    yield name, role, node
                stack.extend(node)
            except (LookupError, RuntimeError, GLib.Error):
                continue

    def click(self, label, match):
        evidence = Counter()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            evidence.clear()
            for name, role, node in self.controls():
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


def exercise(f):
    # Start accessibility before Chrome starts, as a desktop screen reader would.
    pyatspi.Registry.getDesktop(0)
    f.env["ACCESSIBILITY_ENABLED"] = "1"
    browser, window, _ = f.browser("toolbar", "Toolbar-Keep")
    ui = ChromeUI(f.desktop)

    def show_popup(window):
        f.desktop.focus_window(window)
        ui.click("Extensions toolbar button", lambda n: n == "Extensions" or n.startswith("Extensions:"))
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

    # Loading the same unpacked extension on normal profile restart must not grant it.
    browser.terminate()
    browser.wait(timeout=10)
    _, window, _ = f.browser("toolbar", "Toolbar-Keep")
    profile = f.tab("Toolbar-Keep")["profile_id"]
    f.error("permission_denied", "--profile", profile, "recent", "--json")
    print("The restarted profile loaded the companion with permission still off.", flush=True)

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
