#!/usr/bin/env python3
"""Verify per-profile session consent and exact restoration on a disposable X display."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
import time

import pyatspi
from gi.repository import GLib

helpers = runpy.run_path(str(Path(__file__).with_name("live-native.py")))
wait_for = helpers["wait_for"]
SETTINGS = "chrome-extension://fbebcdbjhhaapckapokefcbliemflipo/permissions.html"
ENABLE = "Enable recently closed tabs and windows"
DISABLE = "Disable recently closed tabs and windows"


class Desktop:
    def __init__(self, env):
        self.env = env

    def xdo(self, *args):
        return subprocess.check_output(["xdotool", *map(str, args)], env=self.env,
                                       timeout=5, text=True).strip()

    def key(self, keys):
        self.xdo("key", "--clearmodifiers", keys)

    def focus_window(self, wid):
        self.xdo("windowraise", wid)
        self.xdo("windowfocus", "--sync", wid)

    def navigate(self, url):
        self.key("ctrl+l")
        self.xdo("type", "--clearmodifiers", "--delay", 1, url)
        self.key("Return")

    def windows(self, pid):
        p = subprocess.run(["xdotool", "search", "--onlyvisible", "--pid", str(pid)],
                           capture_output=True, env=self.env, timeout=3, text=True)
        if p.returncode not in (0, 1):
            raise RuntimeError("Could not find the fixture browser's X windows")
        return set(p.stdout.split())

    def button(self, pid, names):
        # The test starts its own accessibility bus. Only inspect this browser's UI.
        apps = pyatspi.Registry.getDesktop(0)
        nodes = [app for app in apps if app is not None and app.get_process_id() == pid]
        while nodes:
            node = nodes.pop()
            try:
                if (node.getRole() == pyatspi.ROLE_PUSH_BUTTON and node.name in names
                        and node.getState().contains(pyatspi.STATE_SHOWING)
                        and node.getState().contains(pyatspi.STATE_SENSITIVE)):
                    x, y, w, h = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
                    if x >= 0 and y >= 0 and w > 0 and h > 0:
                        return x + w // 2, y + h // 2
                nodes.extend(child for child in node if child is not None)
            except (GLib.Error, LookupError, RuntimeError):
                continue
        return None

    def click(self, pid, name):
        point = wait_for(lambda: self.button(pid, {name}), f"Missing control: {name}")
        self.xdo("mousemove", *point, "click", 1)


class Fixture:
    def __init__(self, root, cli, chrome, processes):
        self.root = root
        self.cli = root / "chromectl"
        shutil.copy2(cli, self.cli)
        self.chrome = chrome
        self.processes = processes
        self.env = {k: os.environ[k] for k in ("DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS")}
        self.env.update(PATH=os.defpath, LANG="C.UTF-8", NO_AT_BRIDGE="0")
        for name in ("HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"):
            path = root / name.lower()
            path.mkdir(mode=0o700)
            self.env[name] = str(path)
        self.desktop = Desktop(self.env)

    def command(self, *args, expected=0):
        result = subprocess.run([self.cli, *args], env=self.env, capture_output=True, timeout=5)
        if result.returncode != expected or result.stderr:
            raise AssertionError(f"{args[0]} returned {result.returncode}, expected {expected}")
        payload = json.loads(result.stdout)
        assert payload["schema_version"] == 1
        return payload

    def error(self, code, *args):
        assert self.command(*args, expected=1)["error"]["code"] == code

    def page(self, name):
        path = self.root / f"{name}.html"
        path.write_text(f"<!doctype html><title>{name}</title>")
        return path.as_uri()

    def browser(self, name, *pages):
        user_data = self.root / name
        env = dict(self.env, CHROME_USER_DATA_DIR=str(user_data))
        subprocess.run([self.cli, "install"], env=env, stdout=subprocess.DEVNULL, check=True, timeout=5)
        extension = Path(env["XDG_DATA_HOME"]) / "chromectl/extension"
        args = [self.chrome, "--ozone-platform=x11", "--force-renderer-accessibility",
                "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
                "--disable-sync", "--disable-component-update", "--no-proxy-server",
                "--host-resolver-rules=MAP * ~NOTFOUND", f"--user-data-dir={user_data}",
                f"--load-extension={extension}", *[self.page(p) for p in pages]]
        proc = subprocess.Popen(args, env=env, cwd=self.root, start_new_session=True,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def stop():
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait()
        self.processes.callback(stop)
        fd = helpers["find_host"](proc, self.cli)
        self.processes.callback(os.close, fd)
        wid = wait_for(lambda: self.desktop.windows(proc.pid), "Missing X window")
        assert len(wid) == 1
        return proc, wid.pop(), fd

    def tabs(self):
        return self.command("tabs", "--json")["tabs"]

    def tab(self, title, profile=None):
        def find():
            rows = [r for r in self.tabs() if r["title"] == title and
                    (profile is None or r["profile_id"] == profile)]
            assert len(rows) <= 1
            return rows[0] if rows else None
        return wait_for(find, f"Missing fixture tab {title}")

    def select(self, title, profile, wid):
        assert self.command("focus", self.tab(title, profile)["tab_ref"])["tab_activated"]
        self.desktop.focus_window(wid)

    def recent(self, profile):
        return self.command("--profile", profile, "recent", "--json")["sessions"]

    def settings(self, profile, wid, keep, open_tab=False):
        self.select(keep if open_tab else "chromectl permissions", profile, wid)
        if open_tab:
            self.desktop.key("ctrl+t")
            self.desktop.navigate(SETTINGS)
            self.tab("chromectl permissions", profile)

    def grant(self, proc, keep, cancel_first=False):
        self.desktop.click(proc.pid, ENABLE)
        deadline = time.monotonic() + 15
        prompted = False
        while time.monotonic() < deadline:
            profile = self.tab(keep)["profile_id"]
            result = subprocess.run([self.cli, "--profile", profile, "recent", "--json"], env=self.env,
                                    capture_output=True, timeout=5)
            payload = json.loads(result.stdout)
            if result.returncode == 0:
                assert "sessions" in payload and not result.stderr
                print("Granted through extension UI; native prompt observed:", prompted, flush=True)
                return
            assert payload["error"]["code"] == "permission_denied"
            if not prompted:
                point = self.desktop.button(proc.pid, {"Allow", "Allow permissions", "Add permissions"})
                if point:
                    if cancel_first:
                        self.desktop.key("Escape")
                        wait_for(lambda: self.desktop.button(proc.pid, {ENABLE}), "Cancel did not return to settings")
                        self.error("permission_denied", "--profile", profile, "recent", "--json")
                        print("Canceled Chrome's native permission prompt; access remained off.", flush=True)
                        self.desktop.click(proc.pid, ENABLE)
                        cancel_first = False
                        continue
                    self.desktop.xdo("mousemove", *point, "click", 1)
                    prompted = True
            time.sleep(0.1)
        raise AssertionError("Access remained off after using the grant controls")


def exercise(f):
    a, a_window, a_host = f.browser("alpha", "A-Keep", "Twin", "A-Decoy")
    b, b_window, _ = f.browser("beta", "B-Keep", "Twin")
    alpha, beta = f.tab("A-Keep")["profile_id"], f.tab("B-Keep")["profile_id"]
    assert alpha != beta and f.tab("Twin", alpha) and f.tab("Twin", beta)
    f.error("permission_denied", "recent", "--json")
    f.settings(alpha, a_window, "A-Keep", open_tab=True)
    f.desktop.click(a.pid, "Keep access off")
    f.error("permission_denied", "--profile", alpha, "recent", "--json")
    assert f.tab("A-Keep", alpha)
    f.grant(a, "A-Keep", cancel_first=True)
    alpha = f.tab("A-Keep")["profile_id"]
    mixed = f.command("recent", "--json")
    assert [(w["profile_id"], w["code"]) for w in mixed["warnings"]] == [(beta, "permission_denied")]
    print("Listing live tabs works with access off. Decline and per-profile grant verified.", flush=True)

    for profile, wid in ((alpha, a_window), (beta, b_window)):
        f.select("Twin", profile, wid)
        f.desktop.key("ctrl+w")
        wait_for(lambda: not any(r["profile_id"] == profile and r["title"] == "Twin"
                                 for r in f.tabs()), "Twin did not close")
    f.settings(beta, b_window, "B-Keep", open_tab=True)
    f.grant(b, "B-Keep")
    beta = f.tab("B-Keep")["profile_id"]

    def entry(profile, title=None):
        def matching():
            if title is None:
                rows = [r for r in f.recent(profile) if r["kind"] == "window" and r["tab_count"] == 2]
            else:
                rows = [r for r in f.recent(profile) if r["kind"] == "tab" and r["title"] == title]
            assert len(rows) <= 1
            return rows[0]["session_ref"] if rows else None
        return wait_for(matching, "Missing recently closed fixture entry")

    tab_ref = entry(alpha, "Twin")
    b_ref = entry(beta, "Twin")
    assert tab_ref != b_ref
    f.select("A-Keep", alpha, a_window)
    old_windows = f.desktop.windows(a.pid)
    f.desktop.key("ctrl+n")
    added = wait_for(lambda: f.desktop.windows(a.pid) - old_windows, "Missing second Alpha window")
    assert len(added) == 1
    f.desktop.focus_window(added.pop())
    f.desktop.navigate(f.page("A-Left"))
    left = f.tab("A-Left", alpha)
    f.desktop.key("ctrl+t")
    f.desktop.navigate(f.page("A-Right"))
    assert left["window_id"] == f.tab("A-Right", alpha)["window_id"] != f.tab("A-Keep", alpha)["window_id"]
    f.desktop.key("ctrl+shift+w")
    window_ref = entry(alpha)
    f.select("A-Decoy", alpha, a_window)
    f.desktop.key("ctrl+w")
    decoy = entry(alpha, "A-Decoy")

    def topology():
        return sorted((r["profile_id"], r["window_id"], r["url"]) for r in f.tabs())

    def restore(ref, kind):
        out = f.command("restore", ref, "--json")
        assert out == {"schema_version": 1, "restored": True, "kind": kind}

    def stale(ref):
        before = topology()
        f.error("stale_target", "restore", ref, "--json")
        assert topology() == before

    before_beta = [r for r in topology() if r[0] == beta]
    restore(tab_ref, "tab")
    assert f.tab("Twin", alpha)
    assert [r for r in topology() if r[0] == beta] == before_beta
    assert b_ref == entry(beta, "Twin") and window_ref == entry(alpha)
    stale(tab_ref)
    restore(window_ref, "window")
    left = f.tab("A-Left", alpha)
    assert left["window_id"] == f.tab("A-Right", alpha)["window_id"] != f.tab("A-Keep", alpha)["window_id"]
    assert [r for r in topology() if r[0] == beta] == before_beta and decoy == entry(alpha, "A-Decoy")
    stale(window_ref)
    print("Exact tab/window restores preserved the other profile and newest decoy; consumed refs are stale.", flush=True)

    signal.pidfd_send_signal(a_host, signal.SIGTERM)
    new_alpha = wait_for(lambda: next((r["profile_id"] for r in f.tabs() if r["title"] == "A-Keep"
                         and r["profile_id"] != alpha), None), "Alpha did not reconnect")
    stale(decoy)
    old_decoy = entry(new_alpha, "A-Decoy")
    f.settings(new_alpha, a_window, "A-Keep")
    f.desktop.click(a.pid, DISABLE)
    wait_for(lambda: f.desktop.button(a.pid, {ENABLE}), "Permission did not turn off")
    denied_profile = f.tab("A-Keep")["profile_id"]
    f.error("permission_denied", "--profile", denied_profile, "recent", "--json")
    f.error("permission_denied" if new_alpha == denied_profile else "stale_target", "restore", old_decoy)
    f.grant(a, "A-Keep")
    stale(old_decoy)
    assert entry(f.tab("A-Keep")["profile_id"], "A-Decoy") != old_decoy
    restore(b_ref, "tab")
    assert f.tab("Twin", beta)
    print("Reconnect and revocation invalidated old refs. Beta restored its own Twin.", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="chromectl-sessions-") as temp, ExitStack() as processes:
        exercise(Fixture(Path(temp), Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), processes))
