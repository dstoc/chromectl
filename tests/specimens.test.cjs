const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {readFileSync, readdirSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const {binary, page, sandbox, tab} = require('./support/native.cjs');

const read = name => readFileSync(join(__dirname, '..', 'fixtures', 'v1', name), 'utf8');
const specimen = name => JSON.parse(read(name + '.json'));

test('root help matches the published specimen', () => {
  const out = spawnSync(binary, ['--help'], {env: {}, encoding: 'utf8', timeout: 4500});
  assert.equal(out.status, 0);
  assert.equal(out.stdout, read('help.txt'));
  assert.equal(out.stderr, '');
});

test('help leaves the install directory and connected profile alone', async t => {
  const {env, profile} = sandbox(t);
  const host = await profile(() => assert.fail('help sent a request to Chrome'));
  const before = readdirSync(env.HOME);
  for (const args of [['install', '--help'], ['tabs', '-h'], ['focus', host.id + '.1', '--help']]) {
    const out = spawnSync(binary, args, {env, encoding: 'utf8', timeout: 4500});
    assert.equal(out.status, 0);
    assert.equal(out.stderr, '');
    assert.ok(out.stdout.includes('Usage: chromectl ' + args[0]));
  }
  assert.deepEqual(readdirSync(env.HOME), before);
});

test('v1 specimens match CLI snapshots and operational errors', async t => {
  const {cli, profile} = sandbox(t);
  assert.deepEqual(await cli(['status', '--json']), specimen('status-empty'));
  assert.deepEqual(await cli(['tabs', '--json'], 1), specimen('not_connected'));

  await profile((req, reply) => reply(page([tab('Reference')])));
  let mode = 'healthy';
  const second = await profile((req, reply) => {
    if (mode === 'healthy') reply(page([tab('Notes'), tab('Archive', 8)]));
    if (mode === 'unavailable') reply({error: {code: 'unavailable', message: 'Fixture peer failed.'}});
  });
  const list = await cli(['tabs', '--json']);
  const expected = specimen('tabs');
  // Associate opaque values with the same synthetic tab observed in each run.
  const profileIds = new Map();
  const tabRefs = new Map();
  for (const row of list.tabs) {
    const example = expected.tabs.find(tab => tab.title === row.title);
    assert.ok(example);
    profileIds.set(row.profile_id, example.profile_id);
    tabRefs.set(row.tab_ref, example.tab_ref);
  }
  function normalize(rows) {
    return rows.map(row => {
      const copy = {...row, profile_id: profileIds.get(row.profile_id)};
      if ('tab_ref' in row) copy.tab_ref = tabRefs.get(row.tab_ref);
      return copy;
    }).sort((a, b) => a.profile_id.localeCompare(b.profile_id));
  }
  assert.deepEqual({...list, tabs: normalize(list.tabs)}, expected);
  const status = await cli(['status', '--json']);
  assert.deepEqual({...status, profiles: normalize(status.profiles)}, specimen('status-connected'));

  mode = 'silent';
  const [partial, timeout] = await Promise.all([
    cli(['tabs', '--json']), cli(['--profile', second.id, 'tabs', '--json'], 1),
  ]);
  assert.deepEqual({...partial, tabs: normalize(partial.tabs), warnings: normalize(partial.warnings)},
    specimen('tabs-partial'));
  assert.deepEqual(timeout, specimen('timeout'));
  mode = 'unavailable';
  assert.deepEqual(await cli(['--profile', second.id, 'tabs', '--json'], 1), specimen('unavailable'));
});

test('v1 focus specimens distinguish the Chrome outcomes and a disconnected target', async t => {
  const {cli, profile} = sandbox(t);
  let canFocusWindow = true;
  const host = await profile((req, reply) => {
    if (req.method === 'tabs') return reply(page([tab('Reference')]));
    assert.equal(req.method, 'focus');
    reply({result: {tab_activated: true, window_focus_requested: canFocusWindow}});
  });
  const {tabs: [target]} = await cli(['tabs', '--json']);
  assert.deepEqual(await cli(['focus', target.tab_ref]), specimen('focus'));
  canFocusWindow = false;
  const partial = await cli(['focus', target.tab_ref, '--json']);
  const expected = specimen('focus-partial');
  const example = specimen('tabs').tabs.find(row => row.title === target.title);
  assert.equal(expected.warnings[0].profile_id, example.profile_id);
  expected.warnings[0].profile_id = target.profile_id;
  assert.deepEqual(partial, expected);
  await host.close();
  assert.deepEqual(await cli(['focus', target.tab_ref], 1), specimen('stale_target'));
});
