#!/usr/bin/env python3
"""Smoke-test an installed chromectl host with a disposable Linux Chrome for Testing profile."""

import argparse
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import tempfile
import time


def descendants(pid):
    """Read child PIDs only in the disposable browser's process tree."""
    pending = [pid]
    seen = {pid}
    while pending:
        parent = pending.pop()
        for children in Path(f"/proc/{parent}/task").glob("*/children"):
            try:
                pids = children.read_text().split()
            except (FileNotFoundError, PermissionError, ProcessLookupError):
                continue
            for value in pids:
                child = int(value)
                if child not in seen:
                    seen.add(child)
                    pending.append(child)
                    yield child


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


def run(browser_path, binary, root):
    # A unique copy identifies this host even if other CLI processes are running.
    installed = root / "chromectl"
    shutil.copy2(binary, installed)
    env = {"PATH": os.defpath, "LANG": "C.UTF-8"}
    for key in ("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME", "CHROME_USER_DATA_DIR"):
        directory = root / key.lower()
        directory.mkdir(mode=0o700)
        env[key] = str(directory)
    subprocess.run([installed, "install"], env=env, check=True, timeout=10, stdout=subprocess.DEVNULL)
    extension = Path(env["XDG_DATA_HOME"]) / "chromectl/extension"
    args = [
        browser_path, "--headless", "--no-first-run", "--no-default-browser-check",
        "--disable-background-networking", "--disable-component-update", "--disable-sync",
        "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server",
        f"--user-data-dir={env['CHROME_USER_DATA_DIR']}", f"--load-extension={extension}",
        "about:blank",
    ]
    with subprocess.Popen(args, env=env, cwd=root, start_new_session=True,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as browser:
        handles = []
        try:
            host = find_host(browser, installed)
            handles.append(host)
            # A mismatched protocol or binary makes the worker disconnect within 3 seconds.
            if exited(host, 4000):
                raise SystemExit("First native connection did not survive its handshake")
            print("Chrome launched the installed host and kept the connection open.")
            signal.pidfd_send_signal(host, signal.SIGTERM)
            if not exited(host, 5000):
                raise SystemExit("The selected host did not exit")
            replacement = find_host(browser, installed)
            handles.append(replacement)
            if exited(replacement, 4000):
                raise SystemExit("Replacement native connection did not survive its handshake")
            print("The worker reconnected after its host exited.")
            browser.terminate()
            browser.wait(timeout=10)
            if not exited(replacement, 5000):
                raise SystemExit("Native host remained alive after Chrome exited")
            print("The replacement host exited when Chrome disconnected.")
        finally:
            for fd in handles:
                os.close(fd)
            if browser.poll() is None:
                os.killpg(browser.pid, signal.SIGKILL)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("chromectl", type=Path, help="chromectl executable")
    parser.add_argument("browser", type=Path, help="Chrome for Testing or Chromium executable")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="chromectl-live-") as temp:
        run(args.browser.resolve(strict=True), args.chromectl.resolve(strict=True), Path(temp))
