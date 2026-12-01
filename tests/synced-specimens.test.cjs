const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');
const {sandbox, page, tab} = require('./support/native.cjs');

const specimen = name => JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'v1', name + '.json')));
function verify(name, actual) {
  assert.deepEqual(actual, specimen(name));
}

test('synced tabs select one issuing profile despite colliding device names and keys', async t => {
  const {cli, profile} = sandbox(t);
  const listArgs = ['synced-tabs', '--json'];
  verify('not_connected', await cli(listArgs, 1));
  // Each peer uses the same key. Only the selected connection may open it.
  const key = '75a05e75-878e-4f58-bc4a-656089c14665';
  async function attach(url, time) {
    const state = {mode: 'enabled', tabs: [], opened: []};
    const row = {key, device_name: 'Phone', title: 'Notebook', url, last_modified_s: time};
    const host = await profile((req, reply) => {
      if (req.method === 'tabs') return reply(page([tab('Local')]));
      if (req.method === 'recent') {
        return reply({result: {sessions: [{key, kind: 'tab', last_modified_s: time, title: 'Local', url, tab_count: 1}]}});
      }
      assert.ok(['synced_tabs', 'open_synced'].includes(req.method));
      assert.ok(Number.isSafeInteger(req.deadline_ms));
      if (state.mode === 'denied') return reply({error: {code: 'permission_denied', message: 'Disabled.'}});
      if (state.mode === 'silent') return;
      if (req.method === 'synced_tabs') {
        assert.deepEqual(req.params, {});
        return reply({result: {tabs: state.tabs}});
      }
      assert.deepEqual(req.params, {key});
      state.opened.push(url);
      reply({result: {opened: true}});
    });
    return {state, row, host};
  }
  const first = await attach('https://example.org/alpha', 1700000002);
  verify('synced-tabs-empty', await cli(listArgs));
  first.state.tabs = [first.row];
  const second = await attach('https://example.org/beta', 1700000001);
  second.state.tabs = [second.row];

  const full = await cli(listArgs);
  assert.deepEqual(full.tabs.map(row => row.profile_id), [first.host.id, second.host.id]);
  const [a, b] = full.tabs;
  assert.ok(typeof a.synced_tab_ref === 'string' && typeof b.synced_tab_ref === 'string');
  assert.notEqual(a.synced_tab_ref, b.synced_tab_ref);
  function verifySnapshot(name, data) {
    const rows = specimen('synced-tabs').tabs;
    const examples = new Map([[a.profile_id, rows[0]], [b.profile_id, rows[1]]]);
    verify(name, {...data, tabs: data.tabs.map(row => {
      const expected = examples.get(row.profile_id);
      assert.equal(row.synced_tab_ref, row.profile_id === a.profile_id ? a.synced_tab_ref : b.synced_tab_ref);
      return {...row, synced_tab_ref: expected.synced_tab_ref, profile_id: expected.profile_id};
    }), warnings: data.warnings.map(w => ({...w, profile_id: examples.get(w.profile_id).profile_id}))});
  }
  verifySnapshot('synced-tabs', full);
  assert.deepEqual(await cli(['--profile', b.profile_id, ...listArgs]), {...full, tabs: [b]});

  const {tabs: [live]} = await cli(['--profile', a.profile_id, 'tabs', '--json']);
  const {sessions: [closed]} = await cli(['--profile', a.profile_id, 'recent', '--json']);
  for (const wrong of [live.tab_ref, closed.session_ref, a.url, key]) {
    verify('open-synced-stale', await cli(['open-synced', wrong], 1));
  }
  verify('stale_target', await cli(['focus', a.synced_tab_ref], 1));
  verify('restore-stale-target', await cli(['restore', a.synced_tab_ref], 1));
  verify('open-synced', await cli(['open-synced', a.synced_tab_ref, '--json']));
  assert.deepEqual(first.state.opened, [a.url]);
  assert.deepEqual(second.state.opened, []);

  second.state.mode = 'denied';
  verifySnapshot('synced-tabs-mixed-permission', await cli(listArgs));
  verify('synced-tabs-permission-denied', await cli(['open-synced', b.synced_tab_ref], 1));
  second.state.mode = 'silent';
  const [partial, timeout] = await Promise.all([
    cli(listArgs), cli(['--profile', b.profile_id, ...listArgs], 1),
  ]);
  verifySnapshot('synced-tabs-partial', partial);
  verify('timeout', timeout);
  first.state.mode = second.state.mode = 'denied';
  verify('synced-tabs-permission-denied', await cli(listArgs, 1));


  await first.host.close();
  const replacement = await attach(a.url, a.last_modified_s);
  replacement.state.tabs = [replacement.row];
  verify('open-synced-stale', await cli(['open-synced', a.synced_tab_ref], 1));
  assert.deepEqual(replacement.state.opened, []);
});

test('malformed synced results cannot become actionable rows', async t => {
  const {cli, profile} = sandbox(t);
  const good = {key: '75a05e75-878e-4f58-bc4a-656089c14665', device_name: 'Phone',
    title: '', url: 'https://example.org/', last_modified_s: 100};
  let rows;
  await profile((req, reply) => reply({result: {tabs: rows}}));
  for (const invalid of [{key: '7'}, {last_modified_s: -1}, {last_modified_s: 2 ** 53}, {device_name: null},
    {title: null}, {url: 'file:///etc/example'}, {url: 'https://user@example.org/'}, {url: 'https:///path'}]) {
    rows = [{...good, ...invalid}];
    verify('unavailable', await cli(['synced-tabs', '--json'], 1));
  }
  rows = [good, good];
  verify('unavailable', await cli(['synced-tabs', '--json'], 1));
});
