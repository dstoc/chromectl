const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {readFileSync} = require('node:fs');
const {join, resolve} = require('node:path');
const test = require('node:test');
const {page, sandbox, tab} = require('./support/native.cjs');

const fixture = name => readFileSync(join(__dirname, '..', 'fixtures', 'v1', name), 'utf8');
function verify(name, actual) {
  assert.deepEqual(actual, JSON.parse(fixture(name + '.json')));
}

test('invalid recent and restore commands print the usage text on stderr', () => {
  const binary = process.env.CHROMECTL_TEST_BINARY ||
    resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug', 'chromectl');
  for (const args of [['restore'], ['restore', '--json'], ['restore', 'a', 'b'], ['recent', '--other']]) {
    const out = spawnSync(binary, args, {env: {}, encoding: 'utf8', timeout: 4500});
    assert.equal(out.status, 2);
    assert.equal(out.stdout, '');
    assert.equal(out.stderr, fixture('help.txt'));
  }
});

// Both peers have the same local Chrome session ID and issue the same private key.
// This makes a request sent to the wrong connection actionable in the fixture.
async function attach(profile, kind) {
  const key = 'd0be403d-9770-446f-b5cf-343e0bfd3cd1';
  const item = kind === 'tab'
    ? {key, kind, last_modified_s: 1700000001, title: 'Notebook', url: 'about:blank#notebook', tab_count: 1}
    : {key, kind, last_modified_s: 1700000000, title: null, url: null, tab_count: 2};
  const state = {entries: [], granted: true, silent: false, restorations: []};
  const host = await profile((req, reply) => {
    if (req.method === 'tabs') return reply(page([tab('Open tab')]));
    assert.ok(['recent', 'restore'].includes(req.method));
    const fail = code => reply({error: {code, message: 'Synthetic Chrome peer refusal.'}});
    if (!state.granted) return fail('permission_denied');
    if (state.silent) return;
    if (req.method === 'recent') {
      assert.deepEqual(req.params, {});
      return reply({result: {sessions: state.entries}});
    }
    if (req.params.key !== item.key || !state.entries.length) return fail('stale_target');
    state.restorations.push('7');
    state.entries = [];
    reply({result: {restored: true, kind}});
  });
  return {host, state, item};
}

test('session snapshots, permissions and exact restore match the v1 specimens', async t => {
  const {cli, profile} = sandbox(t);
  const recent = ['recent', '--json'];
  verify('not_connected', await cli(recent, 1));
  const a = await attach(profile, 'tab');
  verify('recent-empty', await cli(recent));
  a.state.entries = [a.item];
  const b = await attach(profile, 'window');
  b.state.entries = [b.item];

  const list = await cli(recent);
  const ref = new Map(list.sessions.map(row => [row.kind, row.session_ref]));
  assert.equal(ref.size, 2);
  for (const value of ref.values()) assert.ok(typeof value === 'string' && value.length > 0);
  assert.notEqual(ref.get('tab'), ref.get('window'));

  // Match this run's opaque IDs to the corresponding rows in the two-profile specimen.
  function verifySnapshot(name, actual) {
    const examples = JSON.parse(fixture('recent.json')).sessions;
    const ids = new Map([['tab', a.host.id], ['window', b.host.id]].map(([kind, id]) =>
      [id, examples.find(row => row.kind === kind).profile_id]));
    verify(name, {...actual, sessions: actual.sessions.map(row => {
      const example = examples.find(s => s.kind === row.kind);
      assert.equal(row.session_ref, ref.get(row.kind));
      return {...row, profile_id: ids.get(row.profile_id), session_ref: example.session_ref};
    }), warnings: actual.warnings.map(row => ({...row, profile_id: ids.get(row.profile_id)}))});
  }
  verifySnapshot('recent', list);
  const onlyB = ['--profile', b.host.id, ...recent];
  assert.deepEqual((await cli(onlyB)).sessions, list.sessions.filter(row => row.kind === 'window'));
  b.state.silent = true;
  const [partial, timeout] = await Promise.all([cli(recent), cli(onlyB, 1)]);
  verifySnapshot('recent-partial', partial);
  verify('timeout', timeout);
  b.state.silent = false;

  b.state.granted = false;
  const mixed = await cli(recent);
  verifySnapshot('recent-mixed-permission', mixed);
  a.state.entries = [];
  assert.deepEqual(await cli(recent), {...mixed, sessions: []});
  a.state.entries = [a.item];
  verify('recent-permission-denied', await cli(onlyB, 1));
  verify('restore-permission-denied', await cli(['restore', ref.get('window')], 1));
  assert.deepEqual(b.state.restorations, []);
  a.state.granted = false;
  verify('recent-permission-denied', await cli(recent, 1));
  const oldTab = ref.get('tab');
  const oldWindow = ref.get('window');
  for (const owner of [a, b]) {
    owner.item.key = randomUUID();
    owner.state.granted = true;
  }
  verify('restore-stale-target', await cli(['restore', oldWindow], 1));
  verify('restore-stale-target', await cli(['restore', oldTab], 1));
  const refreshed = await cli(recent);
  for (const row of refreshed.sessions) {
    assert.notEqual(ref.get(row.kind), row.session_ref);
    ref.set(row.kind, row.session_ref);
  }

  const open = await cli(['--profile', a.host.id, 'tabs', '--json']);
  for (const malformed of ['7', open.tabs[0].tab_ref]) {
    verify('restore-stale-target', await cli(['restore', malformed], 1));
  }
  verify('stale_target', await cli(['focus', ref.get('tab')], 1));
  assert.deepEqual(a.state.restorations, []);
  assert.deepEqual(b.state.restorations, []);
  verify('restore-tab', await cli(['restore', ref.get('tab')]));
  assert.deepEqual(a.state.restorations, ['7']);
  assert.deepEqual(b.state.restorations, []);
  verify('restore-window', await cli(['restore', ref.get('window'), '--json']));
  assert.deepEqual(b.state.restorations, ['7']);
  verify('restore-stale-target', await cli(['restore', ref.get('tab')], 1));

  await a.host.close();
  const replacement = await attach(profile, 'tab');
  replacement.item.key = a.item.key;
  replacement.state.entries = [replacement.item];
  verify('restore-stale-target', await cli(['restore', ref.get('tab')], 1));
  assert.deepEqual(replacement.state.restorations, []);
  assert.deepEqual(b.state.restorations, ['7']);
});
