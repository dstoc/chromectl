const assert = require('node:assert/strict');
const test = require('node:test');
const {page, sandbox, tab} = require('./support/native.cjs');

test('focus only the selected live connection and distinguish window request failure', async t => {
  const {cli, profile} = sandbox(t);
  const focused = [];
  const peer = (name, canFocus) => profile((req, reply) => {
    if (req.method === 'tabs') return reply(page([tab(name)]));
    assert.equal(req.method, 'focus');
    assert.deepEqual(req.params, {tab_id: 7});
    focused.push(name);
    reply({result: {tab_activated: true, window_focus_requested: canFocus}});
  });
  const a = await peer('a', true);
  const b = await peer('b', false);
  const {tabs} = await cli(['tabs', '--json']);
  const refFor = id => tabs.find(tab => tab.profile_id === id).tab_ref;
  const full = await cli(['focus', refFor(a.id)]);
  assert.equal(full.tab_activated, true);
  assert.equal(full.window_focus_requested, true);
  assert.deepEqual(full.warnings, []);
  const partial = await cli(['focus', refFor(b.id), '--json']);
  assert.equal(partial.tab_activated, true);
  assert.equal(partial.window_focus_requested, false);
  assert.equal(partial.warnings.length, 1);
  assert.equal(partial.warnings[0].code, 'window_focus_failed');
  assert.equal(partial.warnings[0].profile_id, b.id);
  assert.deepEqual(focused, ['a', 'b']);

  await a.close();
  const replacement = await peer('new a', true);
  assert.notEqual(replacement.id, a.id);
  assert.equal((await cli(['focus', refFor(a.id)], 1)).error.code, 'stale_target');
  assert.deepEqual(focused, ['a', 'b']);
  await replacement.close();
  await b.close();
  assert.equal((await cli(['focus', refFor(a.id)], 1)).error.code, 'stale_target');
});

test('a tab closed within the same connection returns stale_target', async t => {
  const {cli, profile} = sandbox(t);
  await profile((req, reply) => {
    if (req.method === 'tabs') return reply(page([tab('closed after listing')]));
    assert.equal(req.method, 'focus');
    reply({error: {code: 'stale_target', message: 'Tab was closed.'}});
  });
  const {tabs} = await cli(['tabs', '--json']);
  const failed = await cli(['focus', tabs[0].tab_ref, '--json'], 1);
  assert.equal(failed.error.code, 'stale_target');
});
