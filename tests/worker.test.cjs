const assert = require("node:assert/strict");
const {execFileSync, spawn} = require("node:child_process");
const {chmodSync, readFileSync} = require("node:fs");
const {test} = require("node:test");
const {runInNewContext} = require("node:vm");
const {binary, origin, send, frames, sandbox} = require("./support/native.cjs");

const worker = readFileSync(require.resolve("../extension/worker.js"), "utf8");
const version = execFileSync(binary, ["--version"], {encoding: "utf8"}).trim().split(" ")[1];

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    emit(message) { for (const listener of listeners) listener(message); },
  };
}

function startWorker(tabs = {}, windows = {}, extra = {}) {
  const timers = new Map();
  const ports = [];
  let nextTimer = 0;
  const runtime = {
    onStartup: event(),
    onInstalled: event(),
    getManifest() { return {version_name: version}; },
    connectNative(host) {
      assert.equal(host, "dev.dstoc.chromectl");
      const port = {
        onDisconnect: event(),
        onMessage: event(),
        messages: [],
        postMessage(message) { this.messages.push(structuredClone(message)); },
        disconnect() { this.closed = true; },
      };
      ports.push(port);
      return port;
    },
  };
  runInNewContext(worker, {
    chrome: {runtime, tabs: {TAB_ID_NONE: -1, ...tabs}, windows, permissions: {onRemoved: event()}, ...extra},
    crypto: require("node:crypto").webcrypto,
    TextEncoder,
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, {callback, delay});
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  function runNextTimer() {
    assert.equal(timers.size, 1);
    const [[id, {delay, callback}]] = timers;
    timers.delete(id);
    callback();
    return delay;
  }
  return {runtime, timers, ports, runNextTimer};
}

function acknowledge(port) {
  const [hello] = port.messages;
  port.onMessage.emit({protocol_version: 1, id: hello.id, result: {connected: true}});
}

test("one native connection survives startup and install events", () => {
  const {ports, runtime, timers} = startWorker();
  runtime.onStartup.emit();
  runtime.onInstalled.emit();
  assert.equal(ports.length, 1);
  assert.deepEqual(ports[0].messages, [{
    protocol_version: 1, id: 1, method: "hello", params: {version_name: version},
  }]);
  acknowledge(ports[0]);
  assert.equal(timers.size, 0);
});

test("failed connections back off, a matching handshake resets the delay", () => {
  const {ports, runNextTimer} = startWorker();
  const delays = [];
  for (let attempt = 0; attempt < 9; ++attempt) {
    ports.at(-1).onDisconnect.emit();
    delays.push(runNextTimer());
  }
  assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, 8000, 16000, 16000, 16000]);
  acknowledge(ports.at(-1));
  ports.at(-1).onDisconnect.emit();
  assert.equal(runNextTimer(), 250);
});

test("native registration failures preserve the worker's retry backoff", async t => {
  const {env} = sandbox(t);
  chmodSync(env.XDG_RUNTIME_DIR, 0o755);
  const {ports, runNextTimer} = startWorker();
  const delays = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = ports.at(-1);
    const host = spawn(binary, [origin], {env, timeout: 2000});
    const exited = new Promise(resolve => host.once("close", resolve));
    let diagnostics = "";
    host.stderr.on("data", bytes => { diagnostics += bytes; });
    send(host.stdin, port.messages[0]);
    host.stdin.end();
    for await (const reply of frames(host.stdout)) port.onMessage.emit(reply);
    assert.equal(await exited, 1);
    assert.match(diagnostics, /runtime directory/);
    port.onDisconnect.emit();
    delays.push(runNextTimer());
  }
  assert.deepEqual(delays, [250, 500, 1000]);
});

test("invalid or missing acknowledgements close the port and reconnect", () => {
  const {ports, runNextTimer, timers} = startWorker();
  const [first] = ports;
  first.onMessage.emit({protocol_version: 1, id: 2, result: {connected: true}});
  assert.equal(first.closed, true);
  runNextTimer();
  first.onDisconnect.emit();
  assert.equal(timers.size, 1);
  assert.equal(runNextTimer(), 3000);
  assert.equal(ports[1].closed, true);
  runNextTimer();
  acknowledge(ports[2]);
  assert.equal(timers.size, 0);
});

function tab(id, overrides = {}) {
  return {id, windowId: 10, url: "about:blank", title: "Example", active: false, ...overrides};
}

function request(port, id, cursor = null) {
  port.onMessage.emit({id, protocol_version: 1, method: "tabs", params: {cursor}});
}

async function response(port, id) {
  await new Promise((resolve) => setImmediate(resolve));
  const reply = port.messages.find(message => message.id === id);
  assert.ok(reply, `missing response for ${id}`);
  assert.equal(reply.protocol_version, 1);
  return reply;
}

test("pages preserve one query's exact rows while the browser changes", async () => {
  const title = "ü".repeat(290_000);
  let rows = [tab(9, {title}), tab(11, {title, lastAccessed: 1947.9}), tab(-1)];
  let count = 0;
  const {ports: [port], timers} = startWorker({query() { count++; return rows; }});
  acknowledge(port);
  request(port, 2);
  const first = (await response(port, 2)).result;
  assert.equal(first.tabs.length, 1);
  assert.equal(first.tabs[0].tab_id, 9);
  assert.equal(first.tabs[0].last_accessed_ms, null);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 1024 * 1024);
  assert.equal(typeof first.next_cursor, "string");
  rows[1].title = "modified";
  rows = [tab(15)];
  request(port, 3, first.next_cursor);
  const second = (await response(port, 3)).result;
  assert.equal(second.next_cursor, null);
  assert.deepEqual(second.tabs, [{
    tab_id: 11, window_id: 10, title, url: "about:blank", active: false, last_accessed_ms: 1947,
  }]);
  request(port, 4, first.next_cursor);
  assert.equal((await response(port, 4)).error.code, "unavailable");
  assert.equal(count, 1);
  assert.equal(timers.size, 0);
});

test("concurrent queries reply to their own callers and omit Chrome diagnostics", async () => {
  const pending = [];
  const {ports: [port]} = startWorker({query: () => new Promise(resolve => pending.push(resolve))});
  acknowledge(port);
  request(port, 2);
  request(port, 3);
  await new Promise(resolve => setImmediate(resolve));
  pending[1]([tab(33)]);
  pending[0]([tab(0)]);
  assert.equal((await response(port, 3)).result.tabs[0].tab_id, 33);
  assert.equal((await response(port, 2)).error.code, "unavailable");

  const broken = startWorker({query() { throw new Error("https://sensitive.invalid/"); }}).ports[0];
  acknowledge(broken);
  request(broken, 10);
  const failure = await response(broken, 10);
  assert.equal(failure.error.code, "unavailable");
  assert.doesNotMatch(JSON.stringify(failure), /sensitive/);
});

test("expired cursors and disconnected profile connections release cached rows", async () => {
  const title = "a".repeat(600_000);
  const fixture = startWorker({query: () => [tab(1, {title}), tab(2, {title})]});
  const [port] = fixture.ports;
  acknowledge(port);
  request(port, 2);
  const cursor = (await response(port, 2)).result.next_cursor;
  fixture.runNextTimer();
  request(port, 3, cursor);
  assert.equal((await response(port, 3)).error.code, "unavailable");
  request(port, 4);
  const nextCursor = (await response(port, 4)).result.next_cursor;
  port.onDisconnect.emit();
  fixture.runNextTimer();
  const replacement = fixture.ports[1];
  acknowledge(replacement);
  request(replacement, 5, nextCursor);
  assert.equal((await response(replacement, 5)).error.code, "unavailable");
  assert.equal(fixture.timers.size, 0);
});

test("slow queries time out and oversize rows return a bounded error", async () => {
  const slow = startWorker({query: () => new Promise(() => {})});
  const [port] = slow.ports;
  acknowledge(port);
  request(port, 2);
  slow.runNextTimer();
  assert.equal((await response(port, 2)).error.code, "timeout");
  const huge = startWorker({query: () => [tab(1, {title: "界".repeat(360_000)})]}).ports[0];
  acknowledge(huge);
  request(huge, 2);
  const reply = await response(huge, 2);
  assert.equal(reply.error.code, "unavailable");
  assert.ok(JSON.stringify(reply).length < 256);
});

function focus(port, id, params = {tab_id: 55}, deadline = Date.now() + 2000) {
  port.onMessage.emit({protocol_version: 1, id, method: "focus", params, deadline_ms: deadline});
}

test("focus targets the exact live tab and uses its current window", async () => {
  const calls = [];
  const {ports: [port], timers} = startWorker({
    update(id, options) {
      calls.push(["tab", id, structuredClone(options)]);
      return {id, active: true, windowId: 82};
    },
  }, {
    update(id, options) {
      calls.push(["window", id, structuredClone(options)]);
      return {id, focused: false};
    },
  });
  acknowledge(port);
  focus(port, 2);
  assert.deepEqual((await response(port, 2)).result, {tab_activated: true, window_focus_requested: true});
  assert.deepEqual(calls, [["tab", 55, {active: true}], ["window", 82, {focused: true}]]);
  assert.equal(timers.size, 0);
});

test("closed, invalid and unconfirmed tabs never trigger a window request", async () => {
  let windowCalls = 0;
  let updates = 0;
  const outcomes = [
    new Error("No tab with id: 55."), undefined,
    new Error("Chrome rejected an operation at https://sensitive.invalid/"),
    {id: 56, active: true, windowId: 3}, {id: 55, active: false, windowId: 3},
  ];
  const {ports: [port]} = startWorker({
    update() {
      const outcome = outcomes[updates++];
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  }, {update() { windowCalls++; }});
  acknowledge(port);
  for (const [index, expected] of ["stale_target", "stale_target", "unavailable", "unavailable", "unavailable"].entries()) {
    const id = index + 2;
    focus(port, id);
    const reply = await response(port, id);
    assert.equal(reply.error.code, expected);
    assert.doesNotMatch(JSON.stringify(reply), /sensitive/);
  }
  focus(port, 10, {tab_id: 0});
  focus(port, 11, {tab_id: 55, window_id: 3});
  focus(port, 12, {tab_id: 55}, 1);
  assert.equal((await response(port, 10)).error.code, "unavailable");
  assert.equal((await response(port, 11)).error.code, "unavailable");
  assert.equal((await response(port, 12)).error.code, "timeout");
  assert.equal(updates, 5);
  assert.equal(windowCalls, 0);
});

test("a denied window request preserves successful tab activation", async () => {
  const {ports: [port]} = startWorker({
    update: id => ({id, active: true, windowId: 4}),
  }, {update() { throw new Error("denied"); }});
  acknowledge(port);
  focus(port, 2);
  assert.deepEqual((await response(port, 2)).result, {tab_activated: true, window_focus_requested: false});
});

test("a stalled window request returns confirmed activation before the host deadline", async () => {
  let windowCalls = 0;
  const fixture = startWorker({
    update: id => ({id, active: true, windowId: 4}),
  }, {update() { windowCalls++; return new Promise(() => {}); }});
  const [port] = fixture.ports;
  acknowledge(port);
  focus(port, 2, {tab_id: 55}, Date.now() + 2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(windowCalls, 1);
  const timeout = fixture.runNextTimer();
  assert.ok(timeout > 0 && timeout <= 1950);
  assert.deepEqual((await response(port, 2)).result, {tab_activated: true, window_focus_requested: false});
});

test("late activation cannot focus a window after disconnect or timeout", async () => {
  for (const reason of ["disconnect", "timeout"]) {
    let finishUpdate;
    let windowCalls = 0;
    const fixture = startWorker({
      update: () => new Promise(resolve => { finishUpdate = resolve; }),
    }, {update() { windowCalls++; }});
    const [port] = fixture.ports;
    acknowledge(port);
    focus(port, 2);
    if (reason === "disconnect") port.onDisconnect.emit();
    else fixture.runNextTimer();
    finishUpdate({id: 55, active: true, windowId: 13});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(windowCalls, 0);
    if (reason === "timeout") assert.equal((await response(port, 2)).error.code, "timeout");
    else assert.equal(port.messages.length, 1);
  }
});

function sessionTab(id, extra = {}) {
  return {lastModified: 10, tab: {sessionId: id, title: "tab", url: "about:blank", ...extra}};
}

function sessionWindow(id) {
  return {lastModified: 11, window: {sessionId: id, tabs: [sessionTab("13").tab, sessionTab("14").tab]}};
}

function startSessions(rows) {
  const state = {granted: true, rows, listCalls: 0, restores: []};
  const permissions = {
    onRemoved: event(),
    contains(value) {
      assert.deepEqual(structuredClone(value), {permissions: ["sessions"]});
      return state.granted;
    },
  };
  const sessions = {
    getRecentlyClosed(filter) {
      state.listCalls++;
      assert.deepEqual(structuredClone(filter), {maxResults: 25});
      return state.rows;
    },
    restore(id) {
      state.restores.push(id);
      return state.restored;
    },
  };
  const fixture = startWorker({}, {}, {permissions, sessions});
  const [port] = fixture.ports;
  acknowledge(port);
  function send(id, method, params = {}, deadline = Date.now() + 2000, activePort = port) {
    activePort.onMessage.emit({protocol_version: 1, id, method, params, deadline_ms: deadline});
  }
  async function call(id, method, params) {
    send(id, method, params);
    return response(port, id);
  }
  function revoke() {
    state.granted = false;
    permissions.onRemoved.emit({permissions: ["sessions"]});
  }
  return {state, sessions, port, send, call, revoke, fixture};
}

test("recent lists exact top-level local tab and window identities", async () => {
  const {state, call} = startSessions([
    sessionTab("1", {title: "", url: undefined}), sessionWindow("2"), sessionTab("other.8"), {group: {}},
  ]);
  const {sessions} = (await call(2, "recent")).result;
  assert.equal(sessions.length, 2);
  const [tab, win] = sessions;
  assert.match(tab.key, /^[a-f0-9-]{36}$/);
  assert.notEqual(tab.key, win.key);
  assert.deepEqual(tab, {key: tab.key, title: "", url: null, kind: "tab", last_modified_s: 10, tab_count: 1});
  assert.deepEqual(win, {key: win.key, title: null, url: null, kind: "window", last_modified_s: 11, tab_count: 2});
  assert.deepEqual((await call(3, "recent")).result.sessions, sessions);
  for (const [index, key] of ["2", "13", "other.8"].entries()) {
    assert.equal((await call(4 + index, "restore", {key})).error.code, "stale_target");
  }
  state.restored = {window: {id: 200, tabs: []}};
  assert.deepEqual((await call(8, "restore", {key: win.key})).result, {restored: true, kind: "window"});
  assert.deepEqual(state.restores, ["2"]);
});

test("sessions require an active grant and a fresh exact match before restoring", async () => {
  const {state, call, revoke} = startSessions([sessionTab("1")]);
  revoke();
  assert.equal((await call(2, "recent")).error.code, "permission_denied");
  assert.equal((await call(3, "restore", {key: "1"})).error.code, "permission_denied");
  assert.equal(state.listCalls, 0);
  state.granted = true;
  const [initial] = (await call(4, "recent")).result.sessions;
  revoke();
  state.granted = true;
  assert.equal((await call(5, "restore", {key: initial.key})).error.code, "stale_target");
  const [tab] = (await call(6, "recent")).result.sessions;
  assert.notEqual(initial.key, tab.key);
  state.rows = [sessionWindow("1")];
  assert.equal((await call(7, "restore", {key: tab.key})).error.code, "stale_target");
  const [win] = (await call(8, "recent")).result.sessions;
  state.rows = [];
  assert.equal((await call(9, "restore", {key: win.key})).error.code, "stale_target");
  assert.deepEqual(state.restores, []);
});

test("concurrent restores dispatch the exact Chrome session ID at most once", async () => {
  const {state, call, send, port, sessions} = startSessions([sessionTab("1")]);
  const [tab] = (await call(2, "recent")).result.sessions;
  const waiting = [];
  sessions.restore = id => {
    state.restores.push(id);
    return new Promise(resolve => waiting.push(resolve));
  };
  const {key} = tab;
  send(3, "restore", {key});
  send(4, "restore", {key});
  // Allow both workers to reach revalidation; only the first can dispatch.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state.restores, ["1"]);
  waiting[0]({tab: {id: 7}});
  const replies = await Promise.all([response(port, 3), response(port, 4)]);
  assert.deepEqual(replies.find(r => r.result)?.result, {restored: true, kind: "tab"});
  assert.equal(replies.find(r => r.error)?.error.code, "stale_target");
  assert.equal((await call(5, "restore", {key})).error.code, "stale_target");
});

test("revocation and regrant during a list cannot publish old rows or dispatch restore", async () => {
  for (const method of ["recent", "restore"]) {
    const {state, sessions, call, send, port, revoke} = startSessions([sessionTab("1")]);
    const [{key}] = (await call(2, "recent")).result.sessions;
    let resume;
    sessions.getRecentlyClosed = () => new Promise(resolve => { resume = resolve; });
    send(3, method, method === "recent" ? {} : {key});
    await new Promise(resolve => setImmediate(resolve));
    revoke();
    state.granted = true;
    resume([sessionTab("1")]);
    assert.equal((await response(port, 3)).error.code, "permission_denied");
    assert.equal((await call(4, "restore", {key})).error.code, "stale_target");
    assert.deepEqual(state.restores, []);
  }
});

test("revocation after restore dispatch preserves Chrome's confirmation and invalidates old keys", async () => {
  const {state, sessions, call, send, port, revoke} = startSessions([sessionTab("1")]);
  const [{key}] = (await call(2, "recent")).result.sessions;
  let confirm;
  sessions.restore = id => {
    state.restores.push(id);
    return new Promise(resolve => { confirm = resolve; });
  };
  send(3, "restore", {key});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state.restores, ["1"]);
  revoke();
  assert.equal((await call(4, "recent")).error.code, "permission_denied");
  confirm({tab: {id: 7, title: "Private title", url: "https://private.invalid/"}});
  assert.deepEqual((await response(port, 3)).result, {restored: true, kind: "tab"});
  state.granted = true;
  assert.equal((await call(5, "restore", {key})).error.code, "stale_target");
  assert.deepEqual(state.restores, ["1"]);
});

test("pending old snapshots cannot reissue a consumed ref", async () => {
  const {state, sessions, call, send, port} = startSessions([sessionTab("1")]);
  const [{key}] = (await call(2, "recent")).result.sessions;
  state.restored = {tab: {id: 54}};
  let resume;
  const healthy = sessions.getRecentlyClosed;
  sessions.getRecentlyClosed = () => new Promise(resolve => { resume = resolve; });
  send(3, "recent");
  await new Promise(resolve => setImmediate(resolve));
  sessions.getRecentlyClosed = healthy;
  assert.equal((await call(4, "restore", {key})).result.restored, true);
  resume(state.rows);
  assert.equal((await response(port, 3)).error.code, "unavailable");
  assert.deepEqual((await call(5, "recent")).result.sessions, []);
  assert.deepEqual(state.restores, ["1"]);
});

test("oversized lists and Chrome failures omit private diagnostics", async () => {
  const {state, sessions, call} = startSessions([sessionTab("1", {title: "界".repeat(360_000)})]);
  assert.equal((await call(2, "recent")).error.code, "unavailable");
  state.rows = [sessionTab("1")];
  let [{key}] = (await call(3, "recent")).result.sessions;
  sessions.restore = () => { throw new Error('Invalid session id: "1".'); };
  assert.equal((await call(4, "restore", {key})).error.code, "stale_target");
  state.rows = [sessionTab("2")];
  [{key}] = (await call(5, "recent")).result.sessions;
  sessions.restore = () => { throw new Error("https://private.invalid/"); };
  const reply = await call(6, "restore", {key});
  assert.equal(reply.error.code, "unavailable");
  assert.doesNotMatch(JSON.stringify(reply), /private/);
});

test("a tab-strip edit lock consumes the old reference and permits a fresh selection", async () => {
  const {state, sessions, call} = startSessions([sessionTab("1")]);
  const [{key}] = (await call(2, "recent")).result.sessions;
  sessions.restore = () => {
    throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
  };
  assert.equal((await call(3, "restore", {key})).error.code, "unavailable");
  const [fresh] = (await call(4, "recent")).result.sessions;
  assert.notEqual(key, fresh.key);
  assert.equal((await call(5, "restore", {key})).error.code, "stale_target");
  assert.deepEqual(state.restores, []);
});

test("a disconnected port or expired request cannot initiate a restore after revalidation", async () => {
  for (const reason of ["disconnect", "timeout"]) {
    const {state, sessions, call, send, port, fixture} = startSessions([sessionTab("1")]);
    const [{key}] = (await call(2, "recent")).result.sessions;
    let resume;
    sessions.getRecentlyClosed = () => new Promise(resolve => { resume = resolve; });
    send(3, "restore", {key});
    await new Promise(resolve => setImmediate(resolve));
    if (reason === "disconnect") port.onDisconnect.emit();
    else fixture.runNextTimer();
    resume(state.rows);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(state.restores, []);
    if (reason === "timeout") assert.equal((await response(port, 3)).error.code, "timeout");
    else {
      fixture.runNextTimer();
      const next = fixture.ports[1];
      acknowledge(next);
      send(4, "restore", {key}, Date.now() + 2000, next);
      assert.equal((await response(next, 4)).error.code, "stale_target");
    }
  }
});
