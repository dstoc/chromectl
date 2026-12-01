const assert = require("node:assert/strict");
const {execFileSync, spawn} = require("node:child_process");
const {chmodSync, readFileSync} = require("node:fs");
const {test} = require("node:test");
const {runInNewContext} = require("node:vm");
const {binary, origin, send, frames, sandbox} = require("./support/native.cjs");

const consent = require("./support/session-consent.cjs");

const worker = readFileSync(require.resolve("../extension/worker.js"), "utf8");
const version = execFileSync(binary, ["--version"], {encoding: "utf8"}).trim().split(" ")[1];

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    emit(...args) { for (const listener of listeners) listener(...args); },
  };
}

function startWorker(tabs = {}, windows = {}, extra = {}, choices) {
  const timers = new Map();
  const ports = [];
  let nextTimer = 0;
  const runtime = {
    id: consent.sender.id,
    getURL(name) { return new URL(name, consent.popup).href; },
    onMessage: event(),
    onStartup: event(),
    onInstalled: event(),
    getManifest() { return {version, version_name: version}; },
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
  const windowApi = {onFocusChanged: event(), onCreated: event(), onRemoved: event(), ...windows};
  const chrome = {runtime, tabs: {TAB_ID_NONE: -1, ...tabs}, windows: windowApi, permissions: {onRemoved: event(), contains: () => false}, ...extra};
  const store = consent.memoryStore(choices);
  runInNewContext(worker, {
    chrome,
    importScripts(name) { assert.equal(name, "consent.js"); },
    installSessionConsent: invalidate => consent.install(chrome, invalidate, store),
    crypto: require("node:crypto").webcrypto,
    URL, TextEncoder,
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
  function setChoice(scope, enabled) {
    return new Promise(resolve => runtime.onMessage.emit(
      {type: "session-settings", action: "set", scope, enabled}, consent.sender,
      response => { assert.ok(response.choices); resolve(response.choices); },
    ));
  }
  return {runtime, timers, ports, runNextTimer, windowApi, setChoice};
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

function windowRequest(port, id, method = "windows", params = {}, deadline = Date.now() + 2000) {
  port.onMessage.emit({id, protocol_version: 1, method, params, deadline_ms: deadline});
}

function normalWindow(id, focused) {
  return {id, type: "normal", focused};
}

test("window samples request only normal unpopulated windows and distinguish focus intervals", async () => {
  let calls = 0;
  const first = normalWindow(14, true);
  Object.defineProperty(first, "tabs", {get() { throw new Error("read browsing data"); }});
  const rows = [first, normalWindow(20, false)];
  const {ports: [port], windowApi} = startWorker({}, {
    getAll(options) {
      calls++;
      assert.deepEqual(structuredClone(options), {populate: false, windowTypes: ["normal"]});
      return rows;
    },
  });
  acknowledge(port);
  assert.equal(calls, 0);
  windowRequest(port, 2);
  const initial = (await response(port, 2)).result;
  assert.deepEqual(Object.keys(initial).sort(), ["focus_epoch", "windows"]);
  assert.deepEqual(initial.windows.map(row => [Object.keys(row).sort(), row.window_id, row.focused]), [
    [["focused", "key", "window_id"], 14, true], [["focused", "key", "window_id"], 20, false],
  ]);
  assert.notEqual(initial.windows[0].key, initial.windows[1].key);
  windowRequest(port, 3);
  assert.deepEqual((await response(port, 3)).result, initial);
  windowApi.onFocusChanged.emit(-1);
  windowApi.onFocusChanged.emit(20);
  windowApi.onFocusChanged.emit(14);
  assert.equal(calls, 2);
  windowRequest(port, 4);
  const back = (await response(port, 4)).result;
  assert.notEqual(back.focus_epoch, initial.focus_epoch);
  assert.deepEqual(back.windows, initial.windows);
  windowApi.onFocusChanged.emit(-1);
  windowRequest(port, 5);
  assert.notEqual((await response(port, 5)).result.focus_epoch, back.focus_epoch);
});

test("window sizes are optional and resizing preserves the reference and focus epoch", async () => {
  const window = normalWindow(14, true);
  const {ports: [port]} = startWorker({}, {getAll: () => [window]});
  acknowledge(port);
  let id = 2;
  async function observe() {
    windowRequest(port, ++id);
    return (await response(port, id)).result;
  }
  const initial = await observe();
  const [identity] = initial.windows;
  for (const [width, height] of [[960, 640], [1100, 720], [65_535, 1]]) {
    Object.assign(window, {width, height});
    assert.deepEqual(await observe(), {...initial, windows: [{...identity, width, height}]});
  }
  for (const [width, height] of [[null, 720], [960, undefined], ["960", 720], [0, 720],
                                 [960, -1], [960.5, 720], [960, 65_536]]) {
    Object.assign(window, {width, height});
    assert.deepEqual(await observe(), initial);
  }
});

test("window identity ends on removal, reused IDs and connection replacement", async () => {
  const {ports, windowApi, runNextTimer} = startWorker({}, {getAll: () => [normalWindow(14, true)]});
  const [port] = ports;
  acknowledge(port);
  windowRequest(port, 2);
  const initial = (await response(port, 2)).result;
  windowApi.onRemoved.emit(14);
  windowApi.onCreated.emit(normalWindow(14, true));
  windowRequest(port, 3);
  const replacement = (await response(port, 3)).result;
  assert.notEqual(replacement.windows[0].key, initial.windows[0].key);
  assert.notEqual(replacement.focus_epoch, initial.focus_epoch);
  port.onDisconnect.emit();
  runNextTimer();
  acknowledge(ports[1]);
  windowRequest(ports[1], 2);
  const reconnected = (await response(ports[1], 2)).result;
  assert.notEqual(reconnected.windows[0].key, replacement.windows[0].key);
  assert.notEqual(reconnected.focus_epoch, replacement.focus_epoch);
});

test("racing window observations cannot publish across an event or roll back a newer sample", async () => {
  const pending = [];
  const {ports: [port], windowApi, runNextTimer} = startWorker({}, {
    getAll: () => new Promise(resolve => pending.push(resolve)),
  });
  acknowledge(port);
  windowRequest(port, 2);
  windowApi.onFocusChanged.emit(-1);
  pending.shift()([normalWindow(14, true)]);
  assert.equal((await response(port, 2)).error.code, "unavailable");
  windowRequest(port, 3);
  windowRequest(port, 4);
  pending.pop()([]);
  assert.deepEqual((await response(port, 4)).result.windows, []);
  pending.pop()([normalWindow(14, true)]);
  assert.equal((await response(port, 3)).error.code, "unavailable");
  windowRequest(port, 5);
  runNextTimer();
  assert.equal((await response(port, 5)).error.code, "timeout");
  pending.pop()([normalWindow(20, false)]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(port.messages.filter(message => message.id === 5).length, 1);
});

test("invalid or oversized window samples return bounded errors and stuck reads use bounded slots", async () => {
  let raw;
  let calls = 0;
  const {ports: [port], runNextTimer} = startWorker({}, {getAll() { calls++; return raw; }});
  acknowledge(port);
  const invalid = [
    [normalWindow(0, false)], [normalWindow(2, true), normalWindow(2, false)],
    [{id: 2, type: "popup", focused: true}], [normalWindow(2, "private.invalid")], Array(8193),
  ];
  for (const [index, rows] of invalid.entries()) {
    raw = rows;
    windowRequest(port, 2 + index);
    const failure = await response(port, 2 + index);
    assert.equal(failure.error.code, "unavailable");
    assert.doesNotMatch(JSON.stringify(failure), /private\.invalid/);
    assert.ok(JSON.stringify(failure).length < 256);
  }
  raw = new Promise(() => {});
  for (let id = 10; id < 14; id++) {
    windowRequest(port, id);
    runNextTimer();
    assert.equal((await response(port, id)).error.code, "timeout");
  }
  windowRequest(port, 14);
  assert.equal((await response(port, 14)).error.code, "unavailable");
  assert.equal(calls, invalid.length + 4);
});

test("activation receipt uses the tab's current normal window despite denied window focus", async () => {
  const rows = [normalWindow(14, true), normalWindow(20, false)];
  const calls = [];
  const {ports: [port]} = startWorker({
    update(id, options) { calls.push(["activate", id, structuredClone(options)]); return {id, active: true, windowId: 20}; },
  }, {
    getAll: () => rows,
    update(id, options) { calls.push(["focus", id, structuredClone(options)]); throw new Error("denied"); },
  });
  acknowledge(port);
  windowRequest(port, 2);
  const observed = (await response(port, 2)).result;
  windowRequest(port, 3, "focus_window", {tab_id: 55});
  assert.deepEqual((await response(port, 3)).result, {
    tab_activated: true, window_focus_requested: false, window_key: observed.windows[1].key,
  });
  assert.deepEqual(calls, [["activate", 55, {active: true}], ["focus", 20, {focused: true}]]);
});

test("first-use receipts require an exact unpopulated normal window and omit popup identity", async () => {
  let type = "popup";
  let getCalls = 0;
  const {ports: [port]} = startWorker({update: id => ({id, active: true, windowId: 20})}, {
    get(id, options) {
      getCalls++;
      assert.equal(id, 20);
      assert.deepEqual(structuredClone(options), {populate: false, windowTypes: ["normal"]});
      return {id, type};
    },
    update: id => ({id}),
    getAll: () => [normalWindow(20, false)],
  });
  acknowledge(port);
  windowRequest(port, 2, "focus_window", {tab_id: 55});
  assert.deepEqual((await response(port, 2)).result, {
    tab_activated: true, window_focus_requested: true, window_key: null,
  });
  type = "normal";
  windowRequest(port, 3, "focus_window", {tab_id: 55});
  const key = (await response(port, 3)).result.window_key;
  assert.equal(typeof key, "string");
  windowRequest(port, 4);
  assert.equal((await response(port, 4)).result.windows[0].key, key);
  assert.equal(getCalls, 2);
});

test("reused windows during activation or the focus reply cannot receive the old lifetime's receipt", async () => {
  let confirmTab;
  let confirmWindow;
  const {ports: [port], windowApi} = startWorker({
    update: () => new Promise(resolve => { confirmTab = resolve; }),
  }, {
    getAll: () => [normalWindow(20, false)],
    update: () => new Promise(resolve => { confirmWindow = resolve; }),
  });
  acknowledge(port);
  for (const [index, when] of ["activating", "focusing"].entries()) {
    windowRequest(port, 2 + index * 2);
    const observed = await response(port, 2 + index * 2);
    assert.ok(observed.result.windows[0].key);
    windowRequest(port, 3 + index * 2, "focus_window", {tab_id: 55});
    if (when === "activating") windowApi.onRemoved.emit(20);
    confirmTab({id: 55, active: true, windowId: 20});
    await new Promise(resolve => setImmediate(resolve));
    if (when === "focusing") windowApi.onRemoved.emit(20);
    windowApi.onCreated.emit(normalWindow(20, true));
    confirmWindow({id: 20});
    assert.deepEqual((await response(port, 3 + index * 2)).result, {
      tab_activated: true, window_focus_requested: true, window_key: null,
    });
  }
});

test("a delayed exact lookup cannot revive a window absent from an intervening sample", async () => {
  let resolveLookup;
  const {ports: [port]} = startWorker({update: id => ({id, active: true, windowId: 20})}, {
    get: () => new Promise(resolve => { resolveLookup = resolve; }),
    update: id => ({id}),
    getAll: () => [],
  });
  acknowledge(port);
  windowRequest(port, 2, "focus_window", {tab_id: 55});
  await new Promise(resolve => setImmediate(resolve));
  windowRequest(port, 3);
  assert.deepEqual((await response(port, 3)).result.windows, []);
  resolveLookup(normalWindow(20, true));
  assert.deepEqual((await response(port, 2)).result, {
    tab_activated: true, window_focus_requested: true, window_key: null,
  });
});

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
  const fixture = startWorker({}, {}, {permissions, sessions}, {local: true, synced: false});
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
  async function regrant() {
    state.granted = true;
    await fixture.setChoice("local", true);
  }
  return {state, sessions, port, send, call, revoke, regrant, fixture};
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
  const {state, call, revoke, regrant} = startSessions([sessionTab("1")]);
  revoke();
  assert.equal((await call(2, "recent")).error.code, "permission_denied");
  assert.equal((await call(3, "restore", {key: "1"})).error.code, "permission_denied");
  assert.equal(state.listCalls, 0);
  await regrant();
  const [initial] = (await call(4, "recent")).result.sessions;
  revoke();
  await regrant();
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
    const {state, sessions, call, send, port, revoke, regrant} = startSessions([sessionTab("1")]);
    const [{key}] = (await call(2, "recent")).result.sessions;
    let resume;
    sessions.getRecentlyClosed = () => new Promise(resolve => { resume = resolve; });
    send(3, method, method === "recent" ? {} : {key});
    await new Promise(resolve => setImmediate(resolve));
    revoke();
    await regrant();
    resume([sessionTab("1")]);
    assert.equal((await response(port, 3)).error.code, "permission_denied");
    assert.equal((await call(4, "restore", {key})).error.code, "stale_target");
    assert.deepEqual(state.restores, []);
  }
});

test("revocation after restore dispatch preserves Chrome's confirmation and invalidates old keys", async () => {
  const {state, sessions, call, send, port, revoke, regrant} = startSessions([sessionTab("1")]);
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
  await regrant();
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

function foreignDevice(tag, url = "https://example.invalid/selected", title = "Twin") {
  return {deviceName: "Laptop", sessions: [{lastModified: 123, window: {
    sessionId: tag + ".4", tabs: [{sessionId: tag + ".7", title, url}],
  }}]};
}

function startSynced(devices, choices = {local: false, synced: true}) {
  const state = {devices, granted: true, queries: 0, created: []};
  const sessions = {
    getDevices(filter) {
      assert.deepEqual(structuredClone(filter), {maxResults: 25});
      state.queries++;
      return state.devices;
    },
  };
  const tabs = {
    create(params) {
      state.created.push(structuredClone(params));
      return {id: 5};
    },
  };
  const permissions = {
    onRemoved: event(),
    contains: () => state.granted,
    remove: () => { state.granted = false; permissions.onRemoved.emit({permissions: ["sessions"]}); },
  };
  const worker = startWorker(tabs, {}, {sessions, permissions}, choices);
  const [port] = worker.ports;
  acknowledge(port);
  let lastId = 1;
  function send(method, params = {}, activePort = port) {
    const id = ++lastId;
    activePort.onMessage.emit({id, protocol_version: 1, method, params, deadline_ms: Date.now() + 2000});
    return id;
  }
  const call = (method, params, activePort = port) => response(activePort, send(method, params, activePort));
  return {state, sessions, worker, port, call, send};
}

test("synced rows require independent access and distinguish an empty Chrome list from an API failure", async () => {
  const off = startSynced([], {local: true, synced: false});
  assert.equal((await off.call("synced_tabs")).error.code, "permission_denied");
  assert.equal(off.state.queries, 0);
  assert.equal((await off.call("open_synced", {key: "unknown"})).error.code, "permission_denied");
  assert.equal(off.state.queries, 0);

  const on = startSynced([]);
  assert.deepEqual((await on.call("synced_tabs")).result, {tabs: []});
  assert.equal(on.state.queries, 1);
  on.sessions.getDevices = () => { throw Error("secret@example.invalid"); };
  const error = (await on.call("synced_tabs")).error;
  assert.equal(error.code, "unavailable");
  assert.doesNotMatch(error.message, /example/);
  on.state.granted = false;
  assert.equal((await on.call("synced_tabs")).error.code, "permission_denied");
});

test("synced tabs expose only eligible web URLs and open the selected duplicate in the listing profile", async () => {
  const alpha = foreignDevice("alpha", "https://one.invalid/");
  const beta = foreignDevice("beta", "http://two.invalid/?q=2#anchor");
  // Remote IDs need not resemble Chromium session IDs, and tab IDs can repeat in different windows.
  alpha.sessions[0].window.sessionId = "opaque window / A";
  beta.sessions[0].window.sessionId = "opaque window / B";
  alpha.sessions[0].window.tabs[0].sessionId = beta.sessions[0].window.tabs[0].sessionId = "opaque.tab.0";
  const hidden = ["javascript:alert(1)", "chrome://settings", "file:///home/test", "data:text/plain,sample",
    "https://user:password@example.invalid/", "https://@example.invalid/", "https:///example.invalid", "https://[bad", "http://a.invalid/ x"];
  alpha.sessions[0].window.tabs.push(...hidden.map((url, i) => ({sessionId: "alpha." + (20+i), url})));
  const {state, call} = startSynced([alpha, beta]);
  const {tabs} = (await call("synced_tabs")).result;
  assert.equal(tabs.length, 2);
  const [first, second] = tabs;
  assert.notEqual(first.key, second.key);
  const {key, ...display} = second;
  assert.match(key, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.deepEqual(display, {device_name: "Laptop", title: "Twin", url: "http://two.invalid/?q=2#anchor", last_modified_s: 123});
  assert.doesNotMatch(JSON.stringify(tabs), /opaque|alpha\.|beta\.|password|chrome:\//);
  state.devices.reverse();
  assert.deepEqual((await call("open_synced", {key})).result, {opened: true});
  assert.deepEqual(state.created, [{url: display.url, active: true}]);
  assert.equal(state.queries, 2);
  const other = startSynced([alpha, beta]);
  await other.call("synced_tabs");
  assert.equal((await other.call("open_synced", {key})).error.code, "stale_target");
  assert.deepEqual(other.state.created, []);
});

test("synced refs go stale on navigation, disappearance, window move, or reconnection", async () => {
  for (const change of ["navigate", "closed", "move", "unsafe", "reconnect"]) {
    const device = foreignDevice("alpha");
    const {state, call, worker, port} = startSynced([device]);
    const [{key}] = (await call("synced_tabs")).result.tabs;
    const win = device.sessions[0].window;
    let activePort = port;
    if (change === "navigate") win.tabs[0].url += "?changed";
    if (change === "closed") state.devices = [];
    if (change === "move") win.sessionId = "alpha.5";
    if (change === "unsafe") win.tabs[0].url = "file:///tmp/test";
    if (change === "reconnect") {
      port.onDisconnect.emit();
      worker.runNextTimer();
      activePort = worker.ports.at(-1);
      acknowledge(activePort);
    }
    assert.equal((await call("open_synced", {key}, activePort)).error.code, "stale_target", change);
    assert.deepEqual(state.created, []);
  }
});

test("malformed remote identifiers, ambiguous rows and oversized synced snapshots fail the complete profile", async () => {
  const device = foreignDevice("alpha");
  const {call} = startSynced([device]);
  const win = device.sessions[0].window;
  const tab = win.tabs[0];
  for (const id of [undefined, null, "", 17]) {
    tab.sessionId = id;
    assert.equal((await call("synced_tabs")).error.code, "unavailable");
  }
  tab.sessionId = "alpha.7";
  win.tabs.push(tab);
  assert.equal((await call("synced_tabs")).error.code, "unavailable");
  win.tabs.pop();
  tab.title = "界".repeat(360_000);
  assert.equal((await call("synced_tabs")).error.code, "unavailable");
});

test("revoking the synced choice or timing out a pending revalidation prevents local tab creation", async () => {
  for (const condition of ["revoke", "timeout"]) {
    const {state, sessions, call, worker, port, send} = startSynced([foreignDevice("alpha")],
      {local: true, synced: true});
    const [{key}] = (await call("synced_tabs")).result.tabs;
    let finish;
    sessions.getDevices = () => new Promise(resolve => { finish = resolve; });
    const id = send("open_synced", {key});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof finish, "function");
    if (condition === "timeout") worker.runNextTimer();
    else {
      await worker.setChoice("synced", false);
      await worker.setChoice("synced", true);
    }
    finish(state.devices);
    assert.equal((await response(port, id)).error.code, condition === "revoke" ? "permission_denied" : "timeout");
    assert.deepEqual(state.created, []);
    if (condition === "revoke") assert.equal((await call("open_synced", {key})).error.code, "stale_target");
  }
});

test("an older remote snapshot cannot republish a superseded selection", async () => {
  const before = [foreignDevice("alpha")];
  const {sessions, call, send, port, state} = startSynced(before);
  const [{key}] = (await call("synced_tabs")).result.tabs;
  let finish;
  sessions.getDevices = () => new Promise(resolve => { finish = resolve; });
  const id = send("synced_tabs");
  await new Promise(resolve => setImmediate(resolve));
  sessions.getDevices = () => [];
  assert.deepEqual((await call("synced_tabs")).result, {tabs: []});
  finish(before);
  assert.equal((await response(port, id)).error.code, "unavailable");
  assert.equal((await call("open_synced", {key})).error.code, "stale_target");
  assert.deepEqual(state.created, []);
});
