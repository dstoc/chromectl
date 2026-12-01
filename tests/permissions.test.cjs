const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const extension = path.join(__dirname, '../extension');
const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json')));
const html = fs.readFileSync(path.join(extension, manifest.action.default_popup), 'utf8');
const script = fs.readFileSync(path.join(extension, 'permissions.js'), 'utf8');

async function openPopup(granted = false, behavior = {}) {
  const calls = [];
  const nodes = new Map();
  for (const match of html.matchAll(/<(button|p) id="([^"]+)"([^>]*)>/g)) {
    nodes.set(match[2], {
      hidden: match[3].includes('hidden'),
      disabled: false,
      addEventListener(name, callback) { this[name] = callback; },
    });
  }
  const permissions = {};
  for (const method of ['contains', 'request', 'remove']) {
    permissions[method] = async ({permissions}) => {
      assert.deepEqual([...permissions], ['sessions']);
      calls.push(method);
      if (behavior[method]) return behavior[method]();
      if (method === 'contains') return granted;
      granted = method === 'request';
      return true;
    };
  }
  vm.runInNewContext(script, {chrome: {permissions}, document: {getElementById: id => nodes.get(id)}});
  await new Promise(resolve => setImmediate(resolve));
  return {calls, enable: nodes.get('enable'), decline: nodes.get('decline'), disable: nodes.get('disable'),
    status: nodes.get('status'), notice: nodes.get('notice')};
}

test('the popup discloses the combined warning and reads the grant without requesting it', async () => {
  assert.deepEqual(manifest.optional_permissions, ['sessions']);
  assert.ok(html.includes('Read your browsing history on all your signed-in devices.'));
  assert.ok(html.includes('reads only local sessions'));
  assert.ok(html.includes('list and focus live tabs with access turned off'));
  assert.match(html, /<script src="permissions\.js" defer><\/script>/);
  for (const granted of [false, true]) {
    const {calls, status, enable, decline, disable} = await openPopup(granted);
    assert.deepEqual(calls, ['contains']);
    assert.equal(status.textContent, `Recently closed access is ${granted ? 'on' : 'off'} for this profile.`);
    assert.equal(enable.hidden, granted);
    assert.equal(decline.hidden, granted);
    assert.equal(disable.hidden, !granted);
  }
});

test('declining keeps local recent access off without a permission request', async () => {
  const {calls, decline, status, notice} = await openPopup();
  await decline.click();
  assert.deepEqual(calls, ['contains', 'contains']);
  assert.equal(status.textContent, 'Recently closed access is off for this profile.');
  assert.equal(notice.textContent, 'No access was requested.');
});

test('enable requests immediately on click and disable revokes the optional grant', async () => {
  const {calls, enable, disable, status} = await openPopup();
  const granting = enable.click();
  assert.deepEqual(calls, ['contains', 'request']);
  assert.ok(enable.disabled && disable.disabled);
  await granting;
  assert.deepEqual(calls, ['contains', 'request', 'contains']);
  assert.equal(status.textContent, 'Recently closed access is on for this profile.');
  assert.ok(enable.hidden && !disable.hidden && !disable.disabled);
  await disable.click();
  assert.deepEqual(calls, ['contains', 'request', 'contains', 'remove', 'contains']);
  assert.equal(status.textContent, 'Recently closed access is off for this profile.');
  assert.ok(!enable.hidden && disable.hidden && !enable.disabled);
});

test('denial and errors report the outcome and refresh the actual grant', async () => {
  for (const [granted, method, result, message] of [
    [false, 'request', () => false, 'Chrome did not grant access.'],
    [true, 'remove', () => false, 'Chrome did not remove access.'],
    [false, 'request', () => { throw Error('synthetic failure'); }, 'Chrome could not change access.'],
  ]) {
    const ui = await openPopup(granted, {[method]: result});
    await (granted ? ui.disable : ui.enable).click();
    assert.deepEqual(ui.calls, ['contains', method, 'contains']);
    assert.equal(ui.notice.textContent, message);
    assert.equal(ui.enable.hidden, granted);
    assert.equal(ui.disable.hidden, !granted);
  }
  const failedCheck = await openPopup(false, {contains: () => { throw Error('synthetic failure'); }});
  assert.ok(failedCheck.enable.hidden && failedCheck.decline.hidden && failedCheck.disable.hidden);
  assert.match(failedCheck.status.textContent, /Could not check access/);
});
