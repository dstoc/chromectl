const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir, endianness } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const binary = process.env.CHROMECTL_TEST_BINARY ||
  resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug', 'chromectl');
const origin = 'chrome-extension://fbebcdbjhhaapckapokefcbliemflipo/';
const littleEndian = endianness() === 'LE';

function send(stream, message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  if (littleEndian) header.writeUInt32LE(body.length);
  else header.writeUInt32BE(body.length);
  stream.write(Buffer.concat([header, body]));
}

async function* frames(stream) {
  let bytes = Buffer.alloc(0);
  for await (const chunk of stream) {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length >= 4) {
      const length = littleEndian ? bytes.readUInt32LE() : bytes.readUInt32BE();
      assert.ok(length > 0 && length <= 1024 * 1024);
      if (bytes.length < 4 + length) break;
      yield JSON.parse(bytes.subarray(4, 4 + length));
      bytes = bytes.subarray(4 + length);
    }
  }
  assert.equal(bytes.length, 0);
}

function tab(title, id = 7) {
  return {window_id: 1, tab_id: id, title, url: 'about:blank', active: id === 7,
    last_accessed_ms: id === 7 ? 1234 : null};
}

function page(rows, next = null) {
  return {result: {tabs: rows, next_cursor: next}};
}

function sandbox(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'chromectl-routing-'));
  const env = {HOME: home, XDG_RUNTIME_DIR: home};
  const version = execFileSync(binary, ['--version'], {env, encoding: 'utf8'}).trim().split(' ')[1];
  const hosts = new Set();
  t.after(async () => {
    try {
      await Promise.all(Array.from(hosts, host => host.close()));
    } finally {
      fs.rmSync(home, {recursive: true, force: true});
    }
  });

  function cli(args, code = 0) {
    return new Promise((resolve, reject) => {
      execFile(binary, args, {env, timeout: 4500}, (err, stdout, stderr) => {
        try {
          assert.equal(err?.code ?? 0, code, stderr || stdout || err?.message);
          assert.ok(!err?.killed, 'CLI exceeded its deadline');
          assert.equal(stderr, '');
          const response = JSON.parse(stdout);
          assert.equal(response.schema_version, 1);
          resolve(response);
        } catch (e) { reject(e); }
      });
    });
  }

  async function profile(handle) {
    const before = await cli(['status', '--json']);
    const child = spawn(binary, [origin], {env, stdio: ['pipe', 'pipe', 'pipe']});
    let diagnostics = '';
    child.stderr.on('data', bytes => { diagnostics += bytes; });
    const exit = new Promise(resolve => child.once('close', resolve));
    const incoming = frames(child.stdout);
    let pump;
    const host = {async close() {
      if (!hosts.delete(host)) return;
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      try {
        assert.equal(await exit, 0, diagnostics);
        await pump;
        assert.equal(diagnostics, '');
      } finally { clearTimeout(timer); }
    }};
    hosts.add(host);
    send(child.stdin, {protocol_version: 1, id: 1, method: 'hello', params: {version_name: version}});
    const handshakeTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
    try {
      assert.deepEqual((await incoming.next()).value, {protocol_version: 1, id: 1, result: {connected: true}});
    } finally { clearTimeout(handshakeTimer); }
    pump = (async () => {
      for await (const req of incoming) {
        assert.equal(req.protocol_version, 1);
        handle(req, outcome => send(child.stdin, {protocol_version: 1, id: req.id, ...outcome}));
      }
    })();
    pump.catch(() => {}); // close() reports assertion failures from this peer.
    for (let attempt = 0; attempt < 50; attempt++) {
      const now = await cli(['status', '--json']);
      const added = now.profiles.filter(p => !before.profiles.some(old => old.profile_id === p.profile_id));
      if (added.length === 1) return Object.assign(host, {id: added[0].profile_id});
      await delay(10);
    }
    assert.fail('Native host acknowledged hello but did not appear in status');
  }

  return {cli, profile};
}

module.exports = {page, sandbox, tab};
