const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const {page, sandbox, tab} = require('./support/native.cjs');

const specimen = name => JSON.parse(readFileSync(join(__dirname, '../fixtures/v1', name + '.json')));
const firstEpoch = '30dd7ec3-4d41-474e-9f95-c17a10bb7a33';
const secondEpoch = 'ed39a839-6904-4100-a383-2856f65508d9';
const firstKey = '77dbc1be-e398-431a-a885-a2964c815ac8';
const secondKey = 'ef009125-8417-42c1-a7d9-92606231414d';
const firstWindow = {window_id: 7, key: firstKey, focused: true};
const secondWindow = {window_id: 9, key: secondKey, focused: false};

test('windows and opt-in focus receipts share window identity within one connection', async t => {
  const {cli, profile} = sandbox(t);
  const windows = ['windows', '--json'];
  assert.deepEqual(await cli(windows, 1), specimen('not_connected'));
  let dimensions = {};
  let key = secondKey;
  let requested = true;
  const host = await profile((request, reply) => {
    switch (request.method) {
      case 'windows':
        assert.deepEqual(request.params, {});
        assert.ok(Number.isSafeInteger(request.deadline_ms));
        return reply({result: {
          focus_epoch: firstEpoch,
          windows: [secondWindow, {...firstWindow, ...dimensions, title: "private fixture", url: "about:blank"}],
        }});
      case 'tabs':
        return reply(page([{...tab('Synthetic'), window_id: 7}]));
      case 'focus_window':
        assert.deepEqual(request.params, {tab_id: 7});
        return reply({result: {tab_activated: true, window_focus_requested: requested, window_key: key}});
      default: assert.fail(request.method);
    }
  });
  let silent = false;
  const other = await profile((request, reply) => {
    assert.equal(request.method, 'windows');
    if (!silent) reply({result: {focus_epoch: secondEpoch, windows: [{...firstWindow, focused: false}]}});
  });
  const snapshot = await cli(windows);
  const example = specimen('windows');
  const ids = new Map();
  const refs = new Map();
  for (const observed of snapshot.profiles) {
    const expected = example.profiles.find(p => p.focus_epoch === observed.focus_epoch);
    assert.ok(expected);
    ids.set(observed.profile_id, expected.profile_id);
    for (const row of observed.windows) {
      assert.equal(typeof row.window_ref, 'string');
      assert.ok(!refs.has(row.window_ref), 'window references must distinguish connections and windows');
      refs.set(row.window_ref, expected.windows.find(w => w.window_id === row.window_id).window_ref);
    }
  }
  function normalize(snapshot) {
    return {...snapshot, profiles: snapshot.profiles.map(p => ({
      ...p, profile_id: ids.get(p.profile_id),
      windows: p.windows.map(w => ({...w, window_ref: refs.get(w.window_ref)})),
    })).sort((a, b) => a.profile_id.localeCompare(b.profile_id)),
    warnings: snapshot.warnings.map(w => ({...w, profile_id: ids.get(w.profile_id)}))};
  }
  assert.deepEqual(normalize(snapshot), example);
  dimensions = {width: 1280, height: 720};
  assert.deepEqual(normalize(await cli(windows)), specimen('windows-with-dimensions'));

  const {tabs} = await cli(['tabs', '--json', '--profile', host.id]);
  const action = ['focus', tabs[0].tab_ref, '--window-receipt', '--json'];
  const receipt = await cli(action);
  assert.deepEqual(await cli(['focus', '--window-receipt', tabs[0].tab_ref]), receipt);
  const newlyContainingWindow = snapshot.profiles.find(p => p.profile_id === host.id).windows[1];
  assert.equal(receipt.activated_window_ref, newlyContainingWindow.window_ref);
  assert.deepEqual({...receipt, activated_window_ref: refs.get(receipt.activated_window_ref)},
    specimen('focus-window-receipt'));
  for (key of [null, 'malformed', 123, undefined]) {
    assert.deepEqual(await cli(action), specimen('focus-window-receipt-unknown'));
  }

  requested = 'malformed';
  assert.deepEqual(await cli(action, 1), specimen('unavailable'));

  silent = true;
  dimensions = {};
  const partial = await cli(windows);
  assert.equal(partial.warnings[0].profile_id, other.id);
  assert.deepEqual(normalize(partial), specimen('windows-partial'));
  await host.close();
  assert.deepEqual(await cli(action, 1), specimen('stale_target'));
});

test('an empty observation remains a success when another profile sends invalid window metadata', async t => {
  const {cli, profile} = sandbox(t);
  const windows = ['windows', '--json'];
  const empty = await profile((_, reply) => reply({result: {focus_epoch: firstEpoch, windows: []}}));
  let observation;
  const invalid = await profile((_, reply) => reply({result: observation}));
  for (observation of [
    {focus_epoch: null, windows: []},
    {focus_epoch: secondEpoch, windows: [firstWindow, firstWindow]},
    {focus_epoch: secondEpoch, windows: [firstWindow, {...secondWindow, key: firstKey}]},
    {focus_epoch: secondEpoch, windows: [{...firstWindow, key: 'untrusted'}]},
    {focus_epoch: secondEpoch, windows: [{...firstWindow, window_id: 0}]},
    {focus_epoch: secondEpoch, windows: [{...firstWindow, focused: 'yes'}]},
  ]) {
    const list = await cli(windows);
    assert.deepEqual(list.profiles, [{profile_id: empty.id, focus_epoch: firstEpoch, windows: []}]);
    assert.equal(list.warnings[0].profile_id, invalid.id);
    assert.equal(list.warnings[0].code, 'unavailable');
  }
});

test('optional window dimensions must form a pair of positive 16-bit integers', async t => {
  const {cli, profile} = sandbox(t);
  let dimensions = {};
  await profile((_, reply) => reply({result: {
    focus_epoch: firstEpoch, windows: [{...firstWindow, ...dimensions}],
  }}));
  const args = ['windows', '--json'];
  const plain = await cli(args);
  for (dimensions of [
    {width: 800}, {height: 600}, {width: null, height: 600},
    {width: 0, height: 600}, {width: 800, height: -1}, {width: 800, height: 1.5},
    {width: '800', height: 600}, {width: 800, height: false},
    {width: 65536, height: 600}, {width: 800, height: 65536},
  ]) {
    assert.deepEqual(await cli(args), plain);
  }
  const expectedWindow = plain.profiles[0].windows[0];
  dimensions = {width: 1, height: 65535};
  const snapshot = await cli(args);
  assert.deepEqual(snapshot, {...plain, profiles: [{
    ...plain.profiles[0], windows: [{...expectedWindow, ...dimensions}],
  }]});
});
