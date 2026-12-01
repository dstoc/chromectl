#!/usr/bin/env python3
"""Smoke-test an installed chromectl host with a disposable Linux Chrome for Testing profile."""

import argparse
from contextlib import contextmanager, ExitStack
import json
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import tempfile
import time
from urllib.parse import quote


def descendants(pid):
    """Read child PIDs only in the disposable browser's process tree."""
    # Some Linux kernels omit /proc/PID/task/TID/children. Read only numeric ancestry.
    rows = subprocess.check_output(["ps", "-eo", "pid=,ppid="], text=True).splitlines()
    children = {}
    for row in rows:
        child, parent = map(int, row.split())
        children.setdefault(parent, []).append(child)
    pending = [pid]
    while pending:
        direct = children.get(pending.pop(), [])
        pending.extend(direct)
        yield from direct


def find_host(browser, binary):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if browser.poll() is not None:
            raise SystemExit(f"Browser exited before starting the native host (exit {browser.returncode})")
        for pid in descendants(browser.pid):
            try:
                if Path(f"/proc/{pid}/exe").samefile(binary):
                    fd = os.pidfd_open(pid)
                    try:
                        if Path(f"/proc/{pid}/exe").samefile(binary):
                            return fd
                    except OSError:
                        pass
                    os.close(fd)
            except (FileNotFoundError, PermissionError, ProcessLookupError):
                continue
        time.sleep(0.1)
    raise SystemExit("Browser did not start the installed native host within 20 s")


def exited(fd, timeout_ms):
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    return bool(poll.poll(timeout_ms))


def snapshot(installed, env, args, expected=0):
    result = subprocess.run([installed, *args], env=env, capture_output=True, timeout=5)
    if result.returncode != expected or result.stderr:
        raise AssertionError(f"{args[0]} exited {result.returncode} or wrote diagnostics")
    payload = json.loads(result.stdout)
    if payload["schema_version"] != 1:
        raise AssertionError("Unexpected JSON schema version")
    return payload


def wait_for(check, message):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.1)
    raise AssertionError(message)


def run(browser_path, binary, root):
    # A unique copy identifies this host even if other CLI processes are running.
    installed = root / "chromectl"
    shutil.copy2(binary, installed)
    env = {"PATH": os.defpath, "LANG": "C.UTF-8"}
    for key in ("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME"):
        directory = root / key.lower()
        directory.mkdir(mode=0o700)
        env[key] = str(directory)
    extension = Path(env["XDG_DATA_HOME"]) / "chromectl/extension"

    def browser_command(profile, title):
        content = quote(f"<title>{title}</title>")
        return [
            browser_path, "--headless", "--no-first-run", "--no-default-browser-check",
            "--disable-background-networking", "--disable-component-update", "--disable-sync",
            "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server",
            f"--user-data-dir={root / profile}", f"--load-extension={extension}",
            f"data:text/html,{content}",
        ]

    @contextmanager
    def start_browser(profile, title):
        # Independent user-data roots let us stop and restart just one profile.
        browser_env = dict(env, CHROME_USER_DATA_DIR=str(root / profile))
        subprocess.run([installed, "install"], env=browser_env, check=True, timeout=10,
                       stdout=subprocess.DEVNULL)
        with subprocess.Popen(browser_command(profile, title), env=browser_env, cwd=root,
                              start_new_session=True, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL) as browser:
            try:
                yield browser
            finally:
                if browser.poll() is None:
                    browser.terminate()
                    try:
                        browser.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        os.killpg(browser.pid, signal.SIGKILL)

    def find_tabs(*titles):
        def lookup():
            payload = snapshot(installed, env, ["tabs", "--json"])
            if payload["warnings"]:
                return None
            tabs = {tab["title"]: tab for tab in payload["tabs"]}
            return tabs if all(title in tabs for title in titles) else None
        return wait_for(lookup, "Expected synthetic tabs were missing")

    def host_after_handshake(browser, stack):
        host = find_host(browser, installed)
        stack.callback(os.close, host)
        # A mismatched protocol or binary makes the worker disconnect within 3 seconds.
        if exited(host, 4000):
            raise AssertionError("Native connection did not survive its handshake")
        return host

    with ExitStack() as handles, ExitStack() as processes:
        browser_a = processes.enter_context(start_browser("alpha", "Synthetic Alpha"))
        host_a = host_after_handshake(browser_a, handles)
        print("Chrome launched the installed host and kept the connection open.")

        # Ask Chrome's existing disposable instance to open a second tab.
        # The command targets only its own user-data directory.
        alpha_env = dict(env, CHROME_USER_DATA_DIR=str(root / "alpha"))
        subprocess.run(browser_command("alpha", "Synthetic Second"), env=alpha_env, cwd=root,
                       check=True, timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        browser_b = processes.enter_context(start_browser("beta", "Synthetic Beta"))
        host_b = host_after_handshake(browser_b, handles)
        tabs = find_tabs("Synthetic Alpha", "Synthetic Second", "Synthetic Beta")
        alpha, beta = tabs["Synthetic Alpha"], tabs["Synthetic Beta"]
        assert alpha["profile_id"] != beta["profile_id"]
        status = snapshot(installed, env, ["status", "--json"])
        assert {row["profile_id"] for row in status["profiles"]} == {alpha["profile_id"], beta["profile_id"]}
        for row in (alpha, beta):
            selected = snapshot(installed, env, ["--profile", row["profile_id"], "tabs", "--json"])
            assert {t["profile_id"] for t in selected["tabs"]} == {row["profile_id"]}
            assert row["tab_ref"] in {t["tab_ref"] for t in selected["tabs"]}
        print("Both disposable profiles returned their own tabs.")

        second = tabs["Synthetic Second"]
        assert alpha["window_id"] == second["window_id"]
        assert not alpha["active"] and second["active"]
        focus = snapshot(installed, env, ["focus", alpha["tab_ref"], "--json"])
        assert focus["tab_activated"] is True and focus["window_focus_requested"] is True
        assert focus["warnings"] == []
        focused = find_tabs("Synthetic Alpha", "Synthetic Second", "Synthetic Beta")
        assert focused["Synthetic Alpha"]["tab_ref"] == alpha["tab_ref"]
        assert focused["Synthetic Alpha"]["active"] and not focused["Synthetic Second"]["active"]
        assert focused["Synthetic Beta"]["tab_ref"] == beta["tab_ref"] and focused["Synthetic Beta"]["active"]
        print("Chrome activated the selected tab and acknowledged the window-focus request.")

        signal.pidfd_send_signal(host_a, signal.SIGTERM)
        if not exited(host_a, 5000):
            raise AssertionError("The first host did not exit")
        replacement = host_after_handshake(browser_a, handles)
        after = find_tabs("Synthetic Alpha", "Synthetic Beta")
        assert after["Synthetic Alpha"]["tab_ref"] != alpha["tab_ref"]
        assert after["Synthetic Beta"]["tab_ref"] == beta["tab_ref"]
        print("The worker reconnected with a fresh tab reference.")
        # The same tabs are alive. The old reference must not activate one.
        alternate = find_tabs("Synthetic Second")["Synthetic Second"]["tab_ref"]
        assert snapshot(installed, env, ["focus", alternate])["tab_activated"] is True
        stale = snapshot(installed, env, ["focus", alpha["tab_ref"], "--json"], expected=1)
        assert stale["error"]["code"] == "stale_target"
        unchanged = find_tabs("Synthetic Alpha", "Synthetic Second", "Synthetic Beta")
        assert not unchanged["Synthetic Alpha"]["active"] and unchanged["Synthetic Second"]["active"]
        assert unchanged["Synthetic Beta"]["active"]
        print("The expired reference returned stale_target and preserved both active tabs.")

        browser_a.terminate()
        browser_a.wait(timeout=10)
        assert exited(replacement, 5000)
        remaining = snapshot(installed, env, ["tabs", "--json"])
        assert {t["profile_id"] for t in remaining["tabs"]} == {beta["profile_id"]}
        print("Closing one browser disconnected its host and preserved the other profile.")

        with start_browser("alpha", "Synthetic Alpha") as restarted:
            host = host_after_handshake(restarted, handles)
            fresh = find_tabs("Synthetic Alpha", "Synthetic Beta")
            assert fresh["Synthetic Alpha"]["tab_ref"] != after["Synthetic Alpha"]["tab_ref"]
            assert fresh["Synthetic Beta"]["tab_ref"] == beta["tab_ref"]
        assert exited(host, 5000)
        browser_b.terminate()
        browser_b.wait(timeout=10)
        assert exited(host_b, 5000)
    result = snapshot(installed, env, ["tabs", "--json"], expected=1)
    assert result["error"]["code"] == "not_connected"
    print("The last browser disconnected and tabs reported not_connected.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("chromectl", type=Path, help="chromectl executable")
    parser.add_argument("browser", type=Path, help="Chrome for Testing or Chromium executable")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="chromectl-live-") as temp:
        run(args.browser.resolve(strict=True), args.chromectl.resolve(strict=True), Path(temp))
