// Admin → Messages: a message that is off must not leave by any route.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const sw = require('../msg91/switches');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

function fakeStore(value = {}) {
  const db = { value };
  sw.init({ load: async () => JSON.parse(JSON.stringify(db.value)), save: async (id, e) => { db.value[id] = e; } });
  return db;
}

test('everything is on until it is switched off, and only that one goes off', async () => {
  fakeStore();
  assert.ok(await sw.isOn('renewal'));
  await sw.setSwitch('renewal', false, 'admin');
  assert.strictEqual(await sw.isOn('renewal'), false);
  assert.ok(await sw.isOn('receipt'));
  assert.strictEqual((await sw.gate('renewal')).success, false);
  assert.strictEqual(await sw.gate('receipt'), null);
  await sw.setSwitch('renewal', true, 'admin');
  assert.strictEqual(await sw.gate('renewal'), null);
  assert.ok(await sw.onSince('renewal') > 0);
});

test('the outer kind wins: a receipt on the renewal template is still a receipt', async () => {
  fakeStore({ renewal: { off: true } });
  const template = async () => (await sw.gate('renewal')) || 'sent';
  assert.strictEqual(await sw.wrap('receipt', template)(), 'sent');
  assert.strictEqual((await template()).off, 'renewal');
  fakeStore({ receipt: { off: true } });
  assert.strictEqual((await sw.wrap('receipt', template)()).off, 'receipt');
  assert.strictEqual(await template(), 'sent');
});

test('important messages need a confirmation; reset codes cannot be switched off', async () => {
  fakeStore();
  await assert.rejects(sw.setSwitch('dose', false, 'admin'), e => e.needsConfirm === true);
  assert.ok(await sw.isOn('dose'));
  await sw.setSwitch('dose', false, 'admin', true);
  assert.strictEqual(await sw.isOn('dose'), false);
  await assert.rejects(sw.setSwitch('otp', false, 'admin', true));
  await assert.rejects(sw.setSwitch('nonsense', false, 'admin', true));
  assert.ok(await sw.isOn('otp'));
});

test('settings that cannot be read: health messages go out, promotions wait', async () => {
  sw.init({ load: async () => { throw new Error('db down'); }, save: async () => {} });
  assert.ok(await sw.isOn('dose'));
  assert.strictEqual(await sw.isOn('ad'), false);
});

test('every function that calls MSG91 asks the switch first', () => {
  const src = read('server.js');
  for (const part of src.split(/\n(?=async function )/).slice(1)) {
    const body = part.split(/\n}\n/)[0];
    if (!body.includes('whatsapp-outbound-message/')) continue;
    assert.match(body.split('\n')[1], /msgSwitch\.gate\(/, body.split('\n')[0]);
  }
  assert.strictEqual(src.match(/fetch\('https:\/\/api\.msg91\.com[^']*outbound/g).length, src.split(/\n(?=async function )/).filter(p => p.split(/\n}\n/)[0].includes('whatsapp-outbound-message/')).length);
});

test('every plain message says which switch it belongs to', () => {
  const src = read('server.js');
  const wrapped = new Set([...src.matchAll(/^(\w+) = msgSwitch\.wrap\('(\w+)'/gm)].map(m => { assert.ok(sw.ITEMS.has(m[2]), m[2]); return m[1]; }));
  const allowed = new Set([...wrapped, 'sendAs', 'sendWhatsAppFree', 'handleLeadSignupStep']); // the last one is only reached through handleLeadReply
  let fn = '';
  src.split('\n').forEach((l, i) => {
    const h = l.match(/^(?:async )?function (\w+)|^(app\.\w+\(.{0,60})|^(cron\.schedule)/); if (h) fn = h[1] || h[2] || h[3];
    if (/^\s*\/\//.test(l) || /^(async )?function/.test(l) || !/\b(sendWhatsAppFree|sendMsg91Document)\(/.test(l)) return;
    assert.ok(allowed.has(fn) || /msgSwitch\.typed\(/.test(l), `server.js:${i + 1} in ${fn}`);
  });
  assert.ok(!/(?<!=> )D\.sendWhatsAppFree\(/.test(read('ivf/routes.js')));
  for (const [, id] of [...src.matchAll(/sendAs\('(\w+)'|typed\('(\w+)'/g), ...read('ivf/routes.js').matchAll(/\bsay\('(\w+)'|typed\('(\w+)'|isOn\('(\w+)'/g)].map(m => [0, m.slice(1).find(Boolean)])) assert.ok(id === 'test' || sw.ITEMS.has(id), id);
});
