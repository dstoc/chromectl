const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {readFileSync} = require('node:fs');
const {join, resolve} = require('node:path');
const test = require('node:test');
const {page, sandbox, tab} = require('./support/native.cjs');

const read = name => readFileSync(join(__dirname, '..', 'fixtures', 'v1', name), 'utf8');
const specimen = name => JSON.parse(read(name + '.json'));

test('help and usage match the v1 text and exit streams', () => {
  const binary = process.env.CHROMECTL_TEST_BINARY ||
    resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug', 'chromectl');
  const help = read('help.txt');
  for (const [args, status, stdout, stderr] of [
    [['--help'], 0, help, ''], [['--unsupported'], 2, '', help],
  ]) {
    const result = spawnSync(binary, args, {env: {}, encoding: 'utf8', timeout: 4500});
    assert.equal(result.status, status);
    assert.equal(result.stdout, stdout);
    assert.equal(result.stderr, stderr);
  }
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
