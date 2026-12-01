#!/usr/bin/env python3
"""Upgrade the installed v0.1.1 companion in a disposable, signed-out Chrome profile."""

from contextlib import contextmanager, ExitStack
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
helpers = sessions["helpers"]
wait_for = helpers["wait_for"]
KEEP = "Upgrade-Keep"
MARKER = "Upgrade-Closed"
PROFILE = "upgrade"


def connection(f, previous):
    def connected():
        result = subprocess.run([f.cli, "tabs", "--json"], env=f.env, capture_output=True, timeout=5)
        assert not result.stderr
        payload = json.loads(result.stdout)
        if result.returncode == 1:
            assert payload["error"]["code"] == "not_connected"
            return None
        assert result.returncode == 0
        return next((r["profile_id"] for r in payload["tabs"]
                     if r["title"] == KEEP and r["profile_id"] != previous), None)

    return wait_for(connected, "The installed companion did not reconnect to the open fixture tab")


def quit_chrome(f, browser, window):
    # A regular Chrome quit flushes profile preferences, optional grants and IndexedDB.
    f.desktop.focus_window(window)
    f.desktop.navigate("chrome://quit")
    browser.wait(timeout=15)


@contextmanager
def start_installed(f):
    # Observe Chrome's registered extension on cold startup, without a load-extension flag.
    data = f.root / PROFILE
    args = [f.chrome, "--ozone-platform=x11", "--force-renderer-accessibility", "--no-first-run",
            "--no-default-browser-check", "--disable-background-networking", "--disable-sync",
            "--disable-component-update", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
            f"--user-data-dir={data}", f.page(KEEP)]
    with subprocess.Popen(args, env=dict(f.env, CHROME_USER_DATA_DIR=str(data)), cwd=f.root,
                          start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as browser:
        try:
            fd = helpers["find_host"](browser, f.cli)
            os.close(fd)
            wins = wait_for(lambda: f.desktop.windows(browser.pid), "Missing restarted Chrome window")
            assert len(wins) == 1
            yield browser, wins.pop()
        finally:
            if browser.poll() is None:
                browser.terminate()
                try:
                    browser.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    browser.kill()


def exercise(f, candidate):
    f.env["ACCESSIBILITY_ENABLED"] = "1"
    pyatspi.Registry.getDesktop(0)
    ui = toolbar["ChromeUI"](f.desktop)
    extension = Path(f.env["XDG_DATA_HOME"]) / "chromectl/extension"
    manifest = extension / "manifest.json"
    details = "chrome://extensions/?id=" + sessions["SETTINGS"].split("/")[2]
    browser, window, first_host = f.browser(PROFILE, KEEP, MARKER)
    legacy = json.loads(manifest.read_text())
    assert legacy["version"] == "0.1.1"
    profile = f.tab(KEEP)["profile_id"]
    f.desktop.focus_window(window)
    f.desktop.key("ctrl+t")
    f.desktop.navigate(details)
    ui.enable_developer_mode()
    ui.reload_extension()
    assert helpers["exited"](first_host, 10000)
    profile = connection(f, profile)
    f.select(MARKER, profile, window)
    f.desktop.key("ctrl+w")
    f.settings(profile, window, KEEP, open_tab=True)
    f.error("permission_denied", "--profile", profile, "recent", "--json")
    f.grant(KEEP)
    assert any(row["title"] == MARKER for row in f.recent(profile))
    print("v0.1.1's packaged extension returned the closed fixture tab after a real local grant.", flush=True)

    f.desktop.navigate(details)
    fd = helpers["find_host"](browser, f.cli)
    try:
        # Keep Chrome running. Replace the host atomically, then use the ordinary installer.
        replacement = f.root / "chromectl-new"
        shutil.copy2(candidate, replacement)
        os.replace(replacement, f.cli)
        subprocess.run([f.cli, "install"], env=dict(f.env, CHROME_USER_DATA_DIR=str(f.root / PROFILE)),
                       stdout=subprocess.DEVNULL, check=True, timeout=5)
        current = json.loads(manifest.read_text())
        assert current["key"] == legacy["key"]
        assert tuple(map(int, current["version"].split("."))) > (0, 1, 1)
        ui.reload_extension()
        assert helpers["exited"](fd, 10000)
    finally:
        os.close(fd)

    profile = connection(f, profile)

    def migrated():
        # Chrome can connect the new worker before delivering its update event.
        result = subprocess.run([f.cli, "--profile", profile, "recent", "--json"], env=f.env,
                                capture_output=True, timeout=5)
        assert not result.stderr
        payload = json.loads(result.stdout)
        if result.returncode == 1:
            assert payload["error"]["code"] == "permission_denied"
            return False
        assert result.returncode == 0 and not payload["warnings"]
        return any(row["title"] == MARKER for row in payload["sessions"])

    wait_for(migrated, "The updated extension did not migrate the legacy local grant")
    f.error("permission_denied", "--profile", profile, "synced-tabs", "--json")
    print("Chrome reloaded the replacement in place. The old local grant survived and synced access stayed off.",
          flush=True)
    quit_chrome(f, browser, window)

    with start_installed(f) as (browser, window):
        profile = connection(f, profile)
        f.recent(profile)
        f.error("permission_denied", "--profile", profile, "synced-tabs", "--json")
        f.settings(profile, window, KEEP, open_tab=True)
        f.wait_settings("Recently closed access is on for this profile.")
        f.wait_settings("Synced tab access is off for this profile.")
        ui.click("Enable synced tabs", lambda name: name == "Enable synced tabs")
        f.wait_settings("Synced tab access is on for this profile.")
        ui.click("Disable recently closed tabs and windows", lambda name: name == "Disable recently closed tabs and windows")
        f.wait_settings("Recently closed access is off for this profile.")
        f.error("permission_denied", "--profile", profile, "recent", "--json")
        assert f.command("--profile", profile, "synced-tabs", "--json")["tabs"] == []
        quit_chrome(f, browser, window)

    with start_installed(f) as (browser, window):
        profile = connection(f, profile)
        f.error("permission_denied", "--profile", profile, "recent", "--json")
        assert f.command("--profile", profile, "synced-tabs", "--json")["tabs"] == []
        quit_chrome(f, browser, window)
    print("Cold startups preserved the migrated local-only choice and a later explicit synced-only choice.", flush=True)


if __name__ == "__main__":
    candidate, legacy, chrome = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
    subprocess.run(["gdbus", "call", "--session", "--dest", "org.a11y.Bus", "--object-path", "/org/a11y/bus",
                    "--method", "org.freedesktop.DBus.Properties.Set", "org.a11y.Status", "IsEnabled", "<true>"],
                   check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix="chromectl-upgrade-") as temp, ExitStack() as processes:
        exercise(sessions["Fixture"](Path(temp), legacy, chrome, processes), candidate)
