#!/usr/bin/env python3
"""Verify independent synced-tab consent in two signed-out, offline Chrome profiles."""

from contextlib import ExitStack
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import time

import pyatspi

toolbar = runpy.run_path(str(Path(__file__).with_name("live-toolbar.py")))
sessions = toolbar["sessions"]
wait_for = sessions["wait_for"]


def exercise(f):
    f.env["ACCESSIBILITY_ENABLED"] = "1"
    pyatspi.Registry.getDesktop(0)
    _, a_win, _ = f.browser("alpha", "Signed-out-Alpha")
    _, b_win, _ = f.browser("beta", "Signed-out-Beta")
    alpha = f.tab("Signed-out-Alpha")["profile_id"]
    beta = f.tab("Signed-out-Beta")["profile_id"]
    assert alpha != beta
    ui = toolbar["ChromeUI"](f.desktop)

    def click(label):
        # Only one settings tab is open on the private accessibility bus.
        ui.click(label, lambda name: name == label)

    def close_settings(profile, window):
        f.desktop.focus_window(window)
        f.desktop.key("ctrl+w")
        wait_for(lambda: not any(row["profile_id"] == profile and row["url"] == sessions["SETTINGS"]
                                 for row in f.tabs()), "The settings tab did not close")

    def denied(profile, command):
        f.error("permission_denied", "--profile", profile, command, "--json")

    def enabled(profile, command):
        result = subprocess.run([f.cli, "--profile", profile, command, "--json"],
                                env=f.env, capture_output=True, timeout=5)
        assert not result.stderr
        data = json.loads(result.stdout)
        assert data["schema_version"] == 1
        if result.returncode == 0:
            assert not data["warnings"]
            if command == "synced-tabs":
                assert data["tabs"] == []
            else:
                assert isinstance(data["sessions"], list)
            return True
        assert result.returncode == 1 and data["error"]["code"] == "permission_denied"
        return False

    def grant(profile, command, button):
        click(button)
        native = False
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if enabled(profile, command):
                print(f"{command} enabled; native confirmation action required: {native}.", flush=True)
                return
            if not native:
                native = f.desktop.allow_prompt()
            time.sleep(0.1)
        raise AssertionError(f"{command} did not become available")

    def mixed(denied_profile):
        result = f.command("synced-tabs", "--json")
        assert result["tabs"] == []
        assert [(w["profile_id"], w["code"]) for w in result["warnings"]] == [(denied_profile, "permission_denied")]

    f.error("permission_denied", "synced-tabs", "--json")
    for profile in (alpha, beta):
        denied(profile, "synced-tabs")
        denied(profile, "recent")
    f.settings(alpha, a_win, "Signed-out-Alpha", open_tab=True)
    f.wait_settings("Synced tab access is off for this profile.")
    click("Keep synced access off")
    f.wait_settings("No access was requested.")
    denied(alpha, "synced-tabs")
    grant(alpha, "synced-tabs", "Enable synced tabs")
    f.wait_settings("Synced tab access is on for this profile.")
    denied(alpha, "recent")
    denied(beta, "synced-tabs")
    mixed(beta)
    grant(alpha, "recent", "Enable recently closed tabs and windows")
    close_settings(alpha, a_win)
    print("A signed-out grant returned an empty synced list. Alpha's choice left Beta denied.", flush=True)

    f.settings(beta, b_win, "Signed-out-Beta", open_tab=True)
    grant(beta, "synced-tabs", "Enable synced tabs")
    denied(beta, "recent")
    close_settings(beta, b_win)

    f.settings(alpha, a_win, "Signed-out-Alpha", open_tab=True)
    f.wait_settings("Synced tab access is on for this profile.")
    click("Disable synced tabs")
    f.wait_settings("Synced tab access is off for this profile.")
    denied(alpha, "synced-tabs")
    assert enabled(alpha, "recent") and enabled(beta, "synced-tabs")
    mixed(alpha)
    print("Revoking Alpha's synced access preserved its recent access and Beta's synced access.", flush=True)


if __name__ == "__main__":
    subprocess.run(["gdbus", "call", "--session", "--dest", "org.a11y.Bus", "--object-path", "/org/a11y/bus",
                    "--method", "org.freedesktop.DBus.Properties.Set", "org.a11y.Status", "IsEnabled", "<true>"],
                   check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix="chromectl-synced-") as temp, ExitStack() as processes:
        exercise(sessions["Fixture"](Path(temp), Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), processes))
