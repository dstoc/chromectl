const assert = require('node:assert/strict');
const {execFile, execFileSync} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const {join} = require('node:path');
const test = require('node:test');
const {binary, frames, sandbox, send} = require('./support/native.cjs');

const version = execFileSync(binary, ['--version'], {encoding: 'utf8'}).trim().split(' ')[1];
const precedence = version.split('+')[0];
const core = precedence.split('-')[0];
const [major, minor, patch] = core.split('.').map(Number);
const older = patch > 0 ? `${major}.${minor}.${patch - 1}` : `${core}-0`;
const newer = `${major}.${minor}.${10 ** String(patch).length}`;

function run(env, args) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, {env, timeout: 4500}, (error, stdout, stderr) => {
      if (error && !Number.isInteger(error.code)) return reject(error);
      resolve({code: error?.code ?? 0, stdout, stderr});
    });
  });
}

function reply(version) {
  return {protocol_version: 1, id: 1, result: {profile_label: null, connection_version: version}};
}

async function peer(t, env, number, respond) {
  const id = number.toString(16).padStart(32, '0');
  const directory = join(env.XDG_RUNTIME_DIR, 'chromectl');
  const path = join(directory, id + '.sock');
  fs.mkdirSync(directory, {mode: 0o700, recursive: true});
  const server = net.createServer(async socket => {
    const {value} = await frames(socket).next();
    send(socket, respond(value));
    socket.end();
  });
  server.listen(path);
  await once(server, 'listening');
  fs.chmodSync(path, 0o600);
  t.after(() => new Promise(resolve => server.close(resolve)));
  return id;
}

function jsonStatus(ids) {
  const profiles = ids.map(profile_id => ({profile_id, profile_label: null}));
  return {code: 0, stdout: JSON.stringify({schema_version: 1, profiles, warnings: []}) + '\n', stderr: ''};
}

test('human status diagnoses an older live version and filters by profile', async t => {
  const {env} = sandbox(t);
  const old = await peer(t, env, 1, req => {
    if (req.method === 'tabs') {
      return {protocol_version: 1, id: 1, result: {tabs: [], next_cursor: null, connection_version: older}};
    }
    return reply(older);
  });
  const contemporary = [version, `${precedence}+build.4`, newer];
  const ids = [old];
  for (const running of contemporary) {
    ids.push(await peer(t, env, ids.length + 1, () => reply(running)));
  }
  const status = await run(env, ['status']);
  assert.equal(status.code, 0);
  assert.equal(status.stdout, ids.join('\n') + '\n');
  const lines = status.stderr.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  for (const expected of [old, older, `chromectl ${version}`, 'chromectl install', 'Reload']) {
    assert.ok(lines[0].includes(expected), `missing ${expected} in ${lines[0]}`);
  }
  assert.match(lines[0], /older/i);
  assert.deepEqual(await run(env, ['status', '--json']), jsonStatus(ids));
  for (const id of ids.slice(1)) {
    assert.deepEqual(await run(env, ['--profile', id, 'status']), {code: 0, stdout: id + '\n', stderr: ''});
  }
  assert.deepEqual(await run(env, ['--profile', old, 'status', '--json']), jsonStatus([old]));
  assert.deepEqual(await run(env, ['--profile', old, 'tabs']), {code: 0, stdout: '', stderr: ''});

  const prerelease = `${precedence === core ? core : older}-rc.3+build.12`;
  const preId = await peer(t, env, ids.length + 1, () => reply(prerelease));
  const preStatus = await run(env, ['--profile', preId, 'status']);
  assert.equal(preStatus.code, 0);
  assert.match(preStatus.stderr, /older/i);
  assert.ok(preStatus.stderr.includes(prerelease));
});

test('missing and malformed status metadata do not identify an older connection', async t => {
  const {env} = sandbox(t);
  const samples = [undefined, null, 1, '0.01.0', '0.0.0\ninjected', '0.0.0-' + 'x'.repeat(160)];
  const ids = [];
  for (const sample of samples) {
    ids.push(await peer(t, env, ids.length + 1, () => reply(sample)));
  }
  const status = await run(env, ['status']);
  assert.equal(status.code, 0);
  assert.equal(status.stdout, ids.join('\n') + '\n');
  assert.doesNotMatch(status.stderr, /older|newer|out of date|mismatch|injected|xxxx/i);
  for (const line of status.stderr.trimEnd().split('\n').filter(Boolean)) {
    assert.match(line, /version.*unavailable/i);
    if (line.includes('chromectl install')) assert.match(line, /if you upgraded/i);
  }
  assert.deepEqual(await run(env, ['status', '--json']), jsonStatus(ids));
});

test('a failed or inaccessible status response cannot trigger an upgrade hint', async t => {
  const {env} = sandbox(t);
  const wrongId = await peer(t, env, 1, () => ({...reply(older), id: 7}));
  const apiError = await peer(t, env, 2, () => ({
    protocol_version: 1, id: 1, error: {code: 'permission_denied', message: 'Denied.', connection_version: older},
  }));
  const invalidLabel = await peer(t, env, 3, () => ({...reply(older), result: {connection_version: older}}));
  const publicSocket = await peer(t, env, 4, () => reply(older));
  fs.chmodSync(join(env.XDG_RUNTIME_DIR, 'chromectl', publicSocket + '.sock'), 0o666);
  for (const id of [wrongId, apiError, invalidLabel]) {
    const status = await run(env, ['--profile', id, 'status']);
    assert.equal(status.code, 1);
    assert.equal(status.stdout, '');
    assert.doesNotMatch(status.stderr, /older|chromectl install|Reload|version unavailable/i);
    const json = await run(env, ['--profile', id, 'status', '--json']);
    assert.equal(json.code, 1);
    assert.equal(json.stderr, '');
    assert.deepEqual(JSON.parse(json.stdout), {
      schema_version: 1, error: {code: 'unavailable', message: 'The Chrome profile could not complete the request.'},
    });
  }
  assert.deepEqual(await run(env, ['--profile', publicSocket, 'status']), {
    code: 0, stdout: 'No connected Chrome profiles.\n', stderr: '',
  });
});

test('private status on a live native host reports its handshaken version', async t => {
  const {env, profile} = sandbox(t);
  const host = await profile(() => assert.fail('status must be answered by the native host'));
  const socket = net.createConnection(join(env.XDG_RUNTIME_DIR, 'chromectl', host.id + '.sock'));
  try {
    await once(socket, 'connect');
    send(socket, {protocol_version: 1, id: 1, method: 'status', params: {}, deadline_ms: Date.now() + 2000});
    const response = await frames(socket).next();
    assert.deepEqual(response.value, reply(version));
  } finally {
    socket.destroy();
  }
});
