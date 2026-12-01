#!/usr/bin/env python3
"""Verify Chrome window observations and the action-time receipt on a private X display."""

from contextlib import ExitStack
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

import pyatspi
from gi.repository import GLib

toolbar = runpy.run_path(str(Path(__file__).with_name("live-toolbar.py")))
sessions = toolbar["sessions"]
wait_for = sessions["wait_for"]


def move_to_new_window(f, title):
    def tab_center():
        nodes = list(pyatspi.Registry.getDesktop(0))
        while nodes:
            node = nodes.pop()
            if node is None:
                continue
            try:
                if node.getRole() == pyatspi.ROLE_PAGE_TAB and title in (node.name or ""):
                    x, y, w, h = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
                    if node.getState().contains(pyatspi.STATE_SHOWING) and w > 0 and h > 0:
                        return x + w // 2, y + h // 2
                nodes.extend(node)
            except (LookupError, RuntimeError, GLib.Error):
                continue
        return None

    x, y = wait_for(tab_center, "Missing synthetic Chrome tab in the tab strip")
    f.desktop.xdo("mousemove", x, y, "click", 3)
    ui = toolbar["ChromeUI"](f.desktop)
    choices = {"move tab to new window", "move tab to another window"}

    def menu_label():
        return next((name for name, role, node, _ in ui.controls()
                     if "menu item" in role and name.lower() in choices
                     and node.getState().contains(pyatspi.STATE_SHOWING)), None)

    label = wait_for(menu_label, "Missing Chrome tab context menu move command")
    ui.click(label, lambda name: name == label)
    if label.lower() == "move tab to another window":
        ui.click("New window submenu item", lambda name: name.lower() == "new window")


def exercise(f):
    f.env["ACCESSIBILITY_ENABLED"] = "1"
    pyatspi.Registry.getDesktop(0)

    with subprocess.Popen(["openbox", "--sm-disable"], env=f.env, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL) as wm:
        try:
            # Wait until the WM owns this X display before either Chrome starts.
            wait_for(lambda: "window id #" in subprocess.check_output(
                ["xprop", "-root", "_NET_SUPPORTING_WM_CHECK"], env=f.env, text=True),
                "The disposable window manager did not start")
            verify_windows(f)
        finally:
            wm.terminate()


def verify_windows(f):
    a, a_win, _ = f.browser("alpha", "A-Keep", "A-Move")
    f.browser("beta", "B-Keep")
    keep, target, beta = (f.tab(name) for name in ("A-Keep", "A-Move", "B-Keep"))
    alpha = keep["profile_id"]
    assert alpha == target["profile_id"] != beta["profile_id"]

    def activate(xid):
        f.desktop.xdo("windowactivate", "--sync", xid)
        assert f.desktop.xdo("getactivewindow") == xid

    def all_profiles():
        result = subprocess.run([f.cli, "windows", "--json"], env=f.env, capture_output=True, timeout=5)
        assert not result.stderr
        out = json.loads(result.stdout)
        assert out["schema_version"] == 1
        if result.returncode == 1:
            assert out["error"]["code"] == "unavailable"
            return {}
        assert result.returncode == 0
        if out["warnings"]:
            # A focus event can legitimately invalidate a read in progress.
            assert all(w["code"] == "unavailable" for w in out["warnings"])
            return {}
        return {profile["profile_id"]: profile for profile in out["profiles"]}

    def original_focused():
        profiles = all_profiles()
        if not profiles:
            return None
        source = profiles[alpha]
        if any(w["focused"] for w in profiles[beta["profile_id"]]["windows"]):
            return None
        assert {w["window_id"] for w in profiles[beta["profile_id"]]["windows"]} == {beta["window_id"]}
        return source if any(w["focused"] and w["window_id"] == keep["window_id"]
                             for w in source["windows"]) else None

    activate(a_win)
    baseline = wait_for(original_focused, "Chrome did not report Alpha focused and Beta unfocused")
    original = next(w["window_ref"] for w in baseline["windows"] if w["window_id"] == target["window_id"])
    print("Both profiles were connected; Beta reported no focused window while Alpha had focus.", flush=True)

    move_to_new_window(f, "A-Move")
    added = wait_for(lambda: f.desktop.windows(a.pid) - {a_win}, "Chrome did not create the second Alpha window")
    assert len(added) == 1
    moved_win = added.pop()
    activate(moved_win)

    def moved():
        row = f.tab("A-Move", alpha)
        return row if row["window_id"] != target["window_id"] else None

    moved_tab = wait_for(moved, "Chrome did not move the original tab")
    assert moved_tab["tab_id"] == target["tab_id"] and moved_tab["tab_ref"] == target["tab_ref"]
    f.desktop.key("ctrl+t")
    f.desktop.navigate(f.page("A-DestinationDecoy"))
    assert f.tab("A-DestinationDecoy", alpha)["window_id"] == moved_tab["window_id"]
    assert not f.tab("A-Move", alpha)["active"]

    activate(a_win)
    def settled():
        first, second = original_focused(), original_focused()
        return second if first and second and first["focus_epoch"] == second["focus_epoch"] else None

    before = wait_for(settled, "Consecutive unchanged observations did not agree on Alpha's focus epoch")
    by_id = {w["window_id"]: w["window_ref"] for w in before["windows"]}
    destination = by_id[moved_tab["window_id"]]
    assert original == by_id[keep["window_id"]] != destination

    def client_size():
        output = f.desktop.xdo("getwindowgeometry", "--shell", a_win)
        geometry = dict(line.split("=", 1) for line in output.splitlines())
        return int(geometry["WIDTH"]), int(geometry["HEIGHT"])

    # Query Openbox's decorations separately from the Chrome client geometry.
    frame = subprocess.check_output(["xprop", "-id", a_win, "-notype", "_NET_FRAME_EXTENTS"],
                                    env=f.env, text=True, timeout=5)
    extents = frame.partition(" = ")[2]
    left, right, top, bottom = map(int, extents.split(",")) if extents else (0, 0, 0, 0)
    previous_offset = None
    for width, height in ((760, 620), (940, 500)):
        f.desktop.xdo("windowsize", a_win, width, height)
        wait_for(lambda: client_size() == (width, height), "X11 did not apply the requested Chrome client size")

        def observed_size():
            profile = original_focused()
            if not profile:
                return None
            assert profile["focus_epoch"] == before["focus_epoch"], "Resize changed the focus epoch"
            window = next(w for w in profile["windows"] if w["window_id"] == keep["window_id"])
            assert window["window_ref"] == original, "Resize changed the window reference"
            size = window.get("width"), window.get("height")
            if size in ((width, height), (width + left + right, height + top + bottom)):
                return size
            return None

        actual = wait_for(observed_size, f"Chrome dimensions did not match the {width} x {height} X11 window")
        offset = actual[0] - width, actual[1] - height
        if previous_offset is not None:
            assert offset == previous_offset, "The Chrome and X11 resize deltas differed"
        previous_offset = offset
        print(f"X11 client {width} x {height}, Chrome outer {actual[0]} x {actual[1]}. "
              "Window reference and focus epoch stayed equal.", flush=True)

    # There is no observation request between these two X11 focus transitions.
    activate(moved_win)
    activate(a_win)

    def changed():
        after = original_focused()
        return after if after and after["focus_epoch"] != before["focus_epoch"] else None

    after = wait_for(changed, "Alpha's focus epoch missed an away-and-back transition")
    assert {w["window_id"]: w["window_ref"] for w in after["windows"]} == by_id
    print("A1–A2–A1 changed the focus epoch and preserved both live window references.", flush=True)

    receipt = f.command("focus", target["tab_ref"], "--window-receipt", "--json")
    assert receipt["tab_activated"] and receipt["activated_window_ref"] == destination
    assert f.tab("A-Move", alpha)["active"] and not f.tab("A-DestinationDecoy", alpha)["active"]
    assert f.tab("B-Keep", beta["profile_id"])["active"]
    print("Focusing the pre-move tab reference returned the destination window and activated the exact tab.", flush=True)

    activate(moved_win)
    f.desktop.key("ctrl+shift+w")

    def destination_closed():
        profile = all_profiles().get(alpha)
        return profile and [w["window_ref"] for w in profile["windows"]] == [original]

    wait_for(destination_closed, "Closing the destination did not retire its window reference")


if __name__ == "__main__":
    subprocess.run(["gdbus", "call", "--session", "--dest", "org.a11y.Bus", "--object-path", "/org/a11y/bus",
                    "--method", "org.freedesktop.DBus.Properties.Set", "org.a11y.Status", "IsEnabled", "<true>"],
                   check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix="chromectl-windows-") as temp, ExitStack() as processes:
        exercise(sessions["Fixture"](Path(temp), Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), processes))
