const assert = require('node:assert/strict');
const test = require('node:test');
const {page, sandbox, tab} = require('./support/native.cjs');

test('list paged results independently for two profiles with overlapping Chrome IDs', async t => {
  const {cli, profile} = sandbox(t);
  assert.deepEqual(await cli(['status', '--json']), {schema_version: 1, profiles: [], warnings: []});
  assert.equal((await cli(['tabs', '--json'], 1)).error.code, 'not_connected');
  const first = await profile((req, reply) => {
    assert.equal(req.method, 'tabs');
    if (req.params.cursor === null) reply(page([tab('first')], 'next page'));
    else {
      assert.equal(req.params.cursor, 'next page');
      reply(page([tab('second page', 9)]));
    }
  });
  const second = await profile((req, reply) => {
    assert.deepEqual(req.params, {cursor: null});
    reply(page([tab('other profile')]));
  });

  const list = await cli(['tabs', '--json']);
  assert.deepEqual(list.warnings, []);
  assert.equal(list.tabs.length, 3);
  const refs = new Set();
  for (const [row, owner] of [[tab('first'), first], [tab('second page', 9), first], [tab('other profile'), second]]) {
    const match = list.tabs.find(item => item.title === row.title);
    assert.ok(match);
    assert.equal(typeof match.tab_ref, 'string');
    assert.deepEqual(match, {...row, tab_ref: match.tab_ref, profile_id: owner.id, profile_label: null});
    refs.add(match.tab_ref);
  }
  assert.equal(refs.size, 3);
  const filtered = await cli(['--profile', second.id, 'tabs', '--json']);
  assert.deepEqual(filtered.tabs, list.tabs.filter(row => row.profile_id === second.id));
  await first.close();
  const status = await cli(['status', '--json']);
  assert.deepEqual(status, {schema_version: 1, profiles: [{profile_id: second.id, profile_label: null}], warnings: []});
});

test('deliver out-of-order extension replies to their originating CLI processes', {timeout: 5000}, async t => {
  const {cli, profile} = sandbox(t);
  let firstArrived;
  const started = new Promise(resolve => { firstArrived = resolve; });
  const requests = [];
  const host = await profile((req, reply) => {
    requests.push({id: req.id, reply});
    if (requests.length === 1) firstArrived();
    else {
      assert.notEqual(req.id, requests[0].id);
      reply(page([tab('second caller')]));
      requests[0].reply(page([tab('first caller')]));
    }
  });
  const args = ['--profile', host.id, 'tabs', '--json'];
  const first = cli(args);
  await Promise.race([started, first.then(() => assert.fail('first caller exited before its request arrived'))]);
  const results = await Promise.all([first, cli(args)]);
  assert.deepEqual(results.map(r => r.tabs[0].title), ['first caller', 'second caller']);
});

test('silent profiles share one deadline and preserve both healthy results', async t => {
  const {cli, profile} = sandbox(t);
  const slow = await profile(() => {});
  const otherSlow = await profile(() => {});
  for (const name of ['alpha', 'beta']) {
    await profile((req, reply) => reply(page([tab(name)])));
  }
  const start = performance.now();
  const [partial, onlySlow] = await Promise.all([
    cli(['tabs', '--json']),
    cli(['--profile', slow.id, 'tabs', '--json'], 1),
  ]);
  assert.deepEqual(partial.tabs.map(row => row.title).sort(), ['alpha', 'beta']);
  assert.ok(performance.now() - start < 3500, 'a second silent profile multiplied the deadline');
  assert.deepEqual(partial.warnings.map(w => w.profile_id).sort(), [slow.id, otherSlow.id].sort());
  assert.ok(partial.warnings.every(w => w.code === 'timeout'));
  assert.equal(onlySlow.error.code, 'timeout');
});
