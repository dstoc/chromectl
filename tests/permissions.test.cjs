const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const consent = require('./support/session-consent.cjs');

const extension = path.join(__dirname, '../extension');
const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json')));
const html = fs.readFileSync(path.join(extension, manifest.action.default_popup), 'utf8');
const script = fs.readFileSync(path.join(extension, 'permissions.js'), 'utf8');
const bothOff = {local: false, synced: false};

function worker(granted, store = consent.memoryStore()) {
  const listeners = {};
  const calls = [];
  const invalidated = [];
  const runtime = {
    id: consent.sender.id,
    getURL: name => new URL(name, consent.popup).href,
    onMessage: {addListener(cb) { listeners.message = cb; }},
    sendMessage: message => new Promise(resolve => listeners.message(message, consent.sender, resolve)),
  };
  const permissions = {
    contains: async () => granted,
    request: async value => { assert.deepEqual([...value.permissions], ['sessions']); calls.push('request'); granted = true; return true; },
    remove: async value => {
      assert.deepEqual([...value.permissions], ['sessions']);
      calls.push('remove');
      granted = false;
      listeners.removed(value);
      return true;
    },
    onRemoved: {addListener(cb) { listeners.removed = cb; }},
  };
  const service = consent.install({runtime, permissions}, scope => invalidated.push(scope), store);
  return {runtime, permissions, calls, service, invalidated, listeners, store};
}

async function openPopup({runtime, permissions}) {
  const nodes = {};
  for (const match of html.matchAll(/<(button|p) id="([^"]+)"([^>]*)>/g)) {
    nodes[match[2]] = {
      hidden: match[3].includes('hidden'),
      disabled: false,
      addEventListener(name, callback) { this[name] = callback; },
    };
  }
  const document = {
    getElementById: id => nodes[id],
    querySelectorAll: () => Object.values(nodes).filter(element => element.click),
  };
  vm.runInNewContext(script, {chrome: {runtime, permissions}, document});
  await new Promise(resolve => setImmediate(resolve));
  return nodes;
}

test('fresh consent is off and legacy Chrome consent selects only local sessions after upgrade', async () => {
  assert.deepEqual(manifest.optional_permissions, ['sessions']);
  assert.match(html, /Read your browsing history on all your signed-in devices\./);
  assert.match(html, /list and focus live tabs with access turned off/);
  assert.match(html, /Choose each feature separately/);
  assert.match(html, /<script src="permissions\.js" defer><\/script>/);
  for (const legacy of [false, true]) {
    const w = worker(legacy);
    const ui = await openPopup(w);
    assert.equal(ui.status.textContent, `Recently closed access is ${legacy ? 'on' : 'off'} for this profile.`);
    assert.equal(ui['synced-status'].textContent, 'Synced tab access is off for this profile.');
    await ui['synced-decline'].click();
    assert.equal(ui.notice.textContent, 'No access was requested.');
    assert.deepEqual(w.calls, []);
    assert.deepEqual(await w.store.read(), {local: legacy, synced: false});
  }
});

test('enable and revoke each scope independently; drop the Chrome grant after the last opt-out', async () => {
  const w = worker(false);
  const ui = await openPopup(w);
  const enable = ui['synced-enable'].click();
  assert.deepEqual(w.calls, ['request']); // User activation is still available here.
  await enable;
  assert.equal(await w.service.enabled('local'), false);
  assert.equal(await w.service.enabled('synced'), true);
  assert.equal(ui['synced-disable'].hidden, false);
  assert.deepEqual(await w.store.read(), {local: false, synced: true});
  const restarted = worker(true, w.store);
  assert.equal(await restarted.service.enabled('local'), false);
  assert.equal(await restarted.service.enabled('synced'), true);
  await ui.enable.click();
  await ui['synced-disable'].click();
  assert.deepEqual(await w.store.read(), {local: true, synced: false});
  assert.deepEqual(w.calls, ['request', 'request']);
  await ui.disable.click();
  assert.deepEqual(w.calls, ['request', 'request', 'remove']);
  assert.deepEqual(await w.store.read(), bothOff);
});

test('an external revoke invalidates both scopes and old choices stay off after a new grant', async () => {
  const w = worker(true, consent.memoryStore({local: true, synced: true}));
  const ui = await openPopup(w);
  await w.permissions.remove({permissions: ['sessions']});
  assert.deepEqual(w.invalidated, ['local', 'synced']);
  await w.permissions.request({permissions: ['sessions']});
  assert.equal(await w.service.enabled('local'), false);
  assert.equal(await w.service.enabled('synced'), false);
  await ui.enable.click();
  assert.deepEqual(await w.store.read(), {local: true, synced: false});
});

test('a denied grant or unavailable preference store keeps the feature off', async () => {
  const w = worker(false);
  const ui = await openPopup(w);
  w.permissions.request = async () => false;
  await ui.enable.click();
  assert.equal(ui.notice.textContent, 'Chrome did not grant access.');
  assert.deepEqual(await w.store.read(), bothOff);
  const broken = worker(true, {read() { throw Error('database unavailable'); }});
  const unavailable = await openPopup(broken);
  assert.match(unavailable.status.textContent, /Could not check access/);
  assert.ok(unavailable.enable.hidden && unavailable['synced-enable'].hidden);
  assert.equal(await broken.service.enabled('local'), false);
});

test('only a top-level installed permissions page can change feature settings', async () => {
  const w = worker(true, consent.memoryStore(bothOff));
  for (const sender of [{...consent.sender, id: 'different-extension'},
    {...consent.sender, url: 'https://example.invalid/'},
    {...consent.sender, url: consent.popup + '?unexpected'},
    {...consent.sender, frameId: 1}]) {
    assert.equal(w.listeners.message({type: 'session-settings', action: 'set', scope: 'synced', enabled: true},
      sender, () => assert.fail('untrusted sender received a reply')), false);
  }
  assert.equal(await w.service.enabled('synced'), false);
});

test('concurrent popup changes retain independent choices in a single record', async () => {
  const w = worker(true, consent.memoryStore(bothOff));
  const [left, right] = await Promise.all([openPopup(w), openPopup(w)]);
  await Promise.all([left.enable.click(), right['synced-enable'].click()]);
  assert.deepEqual(await w.store.read(), {local: true, synced: true});
  await Promise.all([left.disable.click(), right['synced-disable'].click()]);
  assert.deepEqual(await w.store.read(), bothOff);
  assert.equal(w.calls.filter(call => call === 'remove').length, 1);
});

test('revocation during a settings write cannot revive the pending grant', async () => {
  const backing = consent.memoryStore(bothOff);
  let writing;
  let finish;
  const started = new Promise(resolve => { writing = resolve; });
  const store = {
    read: backing.read,
    async write(value) {
      if (value.synced) {
        writing();
        await new Promise(resolve => { finish = resolve; });
      }
      await backing.write(value);
    },
  };
  const w = worker(false, store);
  const ui = await openPopup(w);
  const enabling = ui['synced-enable'].click();
  await started;
  await w.permissions.remove({permissions: ['sessions']});
  assert.deepEqual(w.invalidated, ['local', 'synced']);
  finish();
  await enabling;
  assert.equal(await w.service.enabled('synced'), false);
  assert.deepEqual(await store.read(), bothOff);
  assert.equal(ui['synced-status'].textContent, 'Synced tab access is off for this profile.');
});
