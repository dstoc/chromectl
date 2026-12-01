const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {test} = require("node:test");
const {runInNewContext} = require("node:vm");

const worker = readFileSync(require.resolve("../extension/worker.js"), "utf8");

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    emit(message) { for (const listener of listeners) listener(message); },
  };
}

function startWorker() {
  const timers = new Map();
  const ports = [];
  let nextTimer = 0;
  const runtime = {
    onStartup: event(),
    onInstalled: event(),
    getManifest() { return {version_name: "0.1.0"}; },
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
    chrome: {runtime},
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
    protocol_version: 1, id: 1, method: "hello", params: {version_name: "0.1.0"},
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
