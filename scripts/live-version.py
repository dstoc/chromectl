#!/usr/bin/env python3
"""Compare the current CLI with real old Chrome connections across install and Reload."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile

import pyatspi

toolbar = runpy.run_path(str(Path(__file__).with_name("live-toolbar.py")))
sessions = toolbar["sessions"]
wait_for = sessions["wait_for"]
RELEASE = "0.1.2"
STAGED = "0.0.42"


def replace_executable(f, binary):
    replacement = f.root / "chromectl-next"
    shutil.copy2(binary, replacement)
    os.replace(replacement, f.cli)


def verify_status(f, connections, expected, cli_version):
    snapshot = f.command("status", "--json")
    assert snapshot == {
        "schema_version": 1,
        "profiles": [{"profile_id": profile, "profile_label": None} for profile in sorted(connections)],
        "warnings": [],
    }
    result = subprocess.run([f.cli, "status"], env=f.env, capture_output=True, text=True, timeout=5, check=True)
    assert result.stdout.splitlines() == sorted(connections)
    lines = result.stderr.splitlines()
    assert all(any(profile in line for profile in connections) for line in lines)
    for profile in connections:
        found = [line for line in lines if profile in line]
        evidence = expected.get(profile)
        if evidence == "unknown":
            assert len(found) == 1 and "version unavailable" in found[0].lower()
            assert "older" not in found[0].lower() and RELEASE not in found[0]
        elif evidence:
            assert len(found) == 1
            assert "older" in found[0].lower()
            assert all(word in found[0] for word in (evidence, cli_version, "chromectl install", "Reload"))
        else:
            assert not found


def activate_tab(f, profile):
    choices = f.command("--profile", profile, "tabs", "--json")
    assert not choices["warnings"]
    target = next(tab for tab in choices["tabs"] if not tab["active"])
    assert f.command("focus", target["tab_ref"], "--json") == {
        "schema_version": 1, "tab_activated": True, "window_focus_requested": True, "warnings": [],
    }
    assert f.tab(target["title"], profile)["active"]
    f.error("permission_denied", "--profile", profile, "recent", "--json")


def reload_profile(f, window, keep, old_host):
    before = f.tab(keep)
    f.select(keep, before["profile_id"], window)
    f.desktop.key("ctrl+t")
    details = "chrome://extensions/?id=" + sessions["SETTINGS"].split("/")[2]
    f.desktop.navigate(details)
    ui = toolbar["ChromeUI"](f.desktop)
    ui.enable_developer_mode()
    ui.reload_extension()
    assert sessions["helpers"]["exited"](old_host, 10000)

    def reconnected():
        return next((r for r in f.tabs() if r["title"] == keep and r["profile_id"] != before["profile_id"]), None)

    after = wait_for(reconnected, "Reload did not connect the updated companion")
    assert (after["window_id"], after["tab_id"]) == (before["window_id"], before["tab_id"])
    f.desktop.key("ctrl+w")
    wait_for(lambda: all(r["url"] != details for r in f.tabs()), "The Chrome extension details tab did not close")
    return after["profile_id"]


def exercise(f, candidate, staged):
    f.env["ACCESSIBILITY_ENABLED"] = "1"
    pyatspi.Registry.getDesktop(0)
    assert subprocess.check_output([f.cli, "--version"], env=f.env, text=True).strip() == f"chromectl {RELEASE}"
    assert subprocess.check_output([staged, "--version"], env=f.env, text=True).strip() == f"chromectl {STAGED}"
    cli_version = subprocess.check_output([candidate, "--version"], env=f.env, text=True).split()[1]
    assert cli_version not in (STAGED, RELEASE)
    manifest = Path(f.env["XDG_DATA_HOME"]) / "chromectl/extension/manifest.json"

    _, win_a, host_a = f.browser("release", "Release-Keep", "Release-Second")
    alpha = f.tab("Release-Keep")["profile_id"]
    assert json.loads(manifest.read_text())["version_name"] == RELEASE
    legacy = "unknown"  # v0.1.2 does not return a version in its private status response.
    replace_executable(f, candidate)
    verify_status(f, {alpha}, {alpha: legacy}, cli_version)
    activate_tab(f, alpha)
    print("The current CLI queried the running official v0.1.2 connection before install.", flush=True)

    # Give a second Chrome profile a version-reporting worker and matching host.
    # Keep Alpha's live v0.1.2 process running while replacing the executable by rename.
    replace_executable(f, staged)
    _, win_b, host_b = f.browser("staged", "Staged-Keep", "Staged-Second")
    beta = f.tab("Staged-Keep")["profile_id"]
    assert json.loads(manifest.read_text())["version_name"] == STAGED
    replace_executable(f, candidate)
    both_old = {alpha: legacy, beta: STAGED}
    verify_status(f, {alpha, beta}, both_old, cli_version)
    activate_tab(f, beta)
    print("Human status identified the version-reporting older connection after the CLI changed.", flush=True)

    for profile_root in ("release", "staged"):
        subprocess.run([f.cli, "install"], env=dict(f.env, CHROME_USER_DATA_DIR=str(f.root / profile_root)),
                       stdout=subprocess.DEVNULL, timeout=5, check=True)
    assert json.loads(manifest.read_text())["version_name"] == cli_version
    assert not sessions["helpers"]["exited"](host_a, 0) and not sessions["helpers"]["exited"](host_b, 0)
    verify_status(f, {alpha, beta}, both_old, cli_version)
    print("Installing the candidate on disk preserved both running connections and their status.", flush=True)

    alpha_new = reload_profile(f, win_a, "Release-Keep", host_a)
    verify_status(f, {alpha_new, beta}, {beta: STAGED}, cli_version)
    activate_tab(f, alpha_new)
    beta_new = reload_profile(f, win_b, "Staged-Keep", host_b)
    verify_status(f, {alpha_new, beta_new}, {}, cli_version)
    activate_tab(f, beta_new)
    print("Each Chrome Reload cleared the diagnostic for its own profile. JSON and tab activation stayed clean.",
          flush=True)


if __name__ == "__main__":
    candidate, legacy, staged, chrome = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
    subprocess.run(["gdbus", "call", "--session", "--dest", "org.a11y.Bus", "--object-path", "/org/a11y/bus",
                    "--method", "org.freedesktop.DBus.Properties.Set", "org.a11y.Status", "IsEnabled", "<true>"],
                   check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix="chromectl-live-version-") as temp, ExitStack() as processes:
        exercise(sessions["Fixture"](Path(temp), legacy, chrome, processes), candidate, staged)
