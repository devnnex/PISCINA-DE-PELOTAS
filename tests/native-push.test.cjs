const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const ece = require('http_ece');
const { createHarness } = require('./backend-harness.cjs');

function clientSubscription(suffix = 'test') {
  const client = crypto.createECDH('prime256v1'); client.generateKeys();
  const auth = crypto.randomBytes(16);
  return { client, auth, subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${suffix}`, keys: { p256dh: client.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } } };
}

test('push configuration initializes private keys and exactly one background trigger without blocking bootstrap', () => {
  const h = createHarness();
  assert.equal(h.triggers.length, 0);
  h.call('bootstrap');
  assert.equal(h.triggers.length, 0);
  const config = h.call('getPushConfig');
  assert.equal(config.transport, 'native'); assert.equal(config.backgroundReady, true); assert.equal(config.relayReady, true);
  assert.equal(h.triggers.length, 1); assert.ok(config.publicKey);
  assert.equal(h.props.get('WEB_PUSH_RELAY_URL'), undefined);
  assert.equal(config.privateKey, undefined); assert.equal(JSON.stringify(config).includes(h.props.get('NATIVE_WEB_PUSH_PRIVATE_KEY')), false);
  h.call('bootstrap'); h.call('getPushConfig'); h.context.activarNotificaciones();
  assert.equal(h.triggers.length, 1); assert.equal(h.call('getPushConfig').publicKey, config.publicKey);
  assert.equal(h.call('health').notificationVersion, 2);
});

test('missing Google trigger permissions do not break the app or falsely report background readiness', () => {
  const h = createHarness();
  let attempts = 0;
  h.context.ScriptApp.newTrigger = () => { attempts++; throw new Error('ScriptApp permission required'); };
  assert.equal(h.call('bootstrap').ok, true);
  const config = h.call('getPushConfig');
  assert.equal(config.backgroundReady, false); assert.ok(config.publicKey); assert.match(config.setupError, /autorizar/);
  assert.equal(h.props.has('PISCINA_PUSH_TRIGGER_ID'), false);
  h.call('getPushConfig'); h.call('bootstrap'); h.call('getPushConfig');
  assert.equal(attempts, 1);
  h.context.ScriptApp.getProjectTriggers = () => [{ getHandlerFunction: () => 'checkExpiredAndPush', getUniqueId: () => 'authorized-trigger' }];
  assert.equal(h.context.activarNotificaciones().backgroundReady, true);
  assert.equal(h.call('getPushConfig').backgroundReady, true);
});

test('standalone Apps Script bundle creates RFC 8291 messages decryptable by an independent implementation and valid VAPID JWTs', () => {
  const h = createHarness(); const config = h.call('getPushConfig');
  // The harness provides no Node Buffer, WebCrypto or TextEncoder to code.gs.
  assert.equal(h.context.Buffer, undefined); assert.equal(h.context.crypto, undefined); assert.equal(h.context.TextEncoder, undefined);
  const { client, auth, subscription } = clientSubscription();
  const payload = { title: 'Tiempo terminado', body: 'María terminó su tiempo 🧸', tag: 'expired-one', url: './index.html' };
  const keys = { publicKey: config.publicKey, privateKey: h.props.get('NATIVE_WEB_PUSH_PRIVATE_KEY') };
  const request = h.context.nativePushRequest_(subscription, payload, keys, {});
  const decrypted = ece.decrypt(Buffer.from(request.payload), { version: 'aes128gcm', privateKey: client, authSecret: auth });
  assert.deepEqual(JSON.parse(decrypted.toString('utf8')), payload);
  assert.equal(request.headers['Content-Encoding'], 'aes128gcm'); assert.equal(request.followRedirects, false);
  const jwt = /vapid t=([^,]+)/.exec(request.headers.Authorization)[1];
  const [header, claims, signature] = jwt.split('.');
  const pub = Buffer.from(config.publicKey, 'base64url');
  const jwk = { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') };
  assert.equal(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), true);
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).aud, 'https://fcm.googleapis.com');
  const again = h.context.nativePushRequest_(subscription, payload, keys, {});
  assert.notDeepEqual(request.payload.slice(0, 86), again.payload.slice(0, 86));
});

test('the scheduled server function sends encrypted notifications with no open clients and retires expired devices', () => {
  const h = createHarness(); h.call('getPushConfig');
  const a = clientSubscription('one'); const b = clientSubscription('expired');
  h.call('savePushSubscription', { subscription: a.subscription }); h.call('savePushSubscription', { subscription: b.subscription });
  h.put('Records', { ...h.record('closed-app'), startTime: Date.now() - 900000, endTime: Date.now() - 1000 });
  let requests;
  h.context.UrlFetchApp.fetchAll = batch => { requests = batch; return batch.map((_, index) => ({ getResponseCode: () => index ? 410 : 201 })); };
  const result = h.context.checkExpiredAndPush();
  assert.equal(result.sent, 1); assert.equal(result.relayReady, true); assert.equal(requests.length, 2);
  const message = JSON.parse(ece.decrypt(Buffer.from(requests[0].payload), { version: 'aes128gcm', privateKey: a.client, authSecret: a.auth }).toString());
  assert.equal(message.title, 'Tiempo terminado');
  assert.equal(h.context.getActivePushSubscriptions_().length, 1);
  assert.equal(h.context.checkExpiredAndPush().sent, 0);
});

test('native push failures are retryable and arbitrary endpoints are never fetched', () => {
  const h = createHarness(); h.call('getPushConfig'); const { subscription } = clientSubscription();
  h.call('savePushSubscription', { subscription });
  h.put('Records', { ...h.record('retry'), startTime: Date.now() - 900000, endTime: Date.now() - 1000 });
  h.context.UrlFetchApp.fetchAll = () => [{ getResponseCode: () => 503 }];
  assert.equal(h.context.checkExpiredAndPush().relayReady, false);
  assert.equal(h.context.getPushEligibleExpiredRecords_([]).length, 1);
  const keys = { publicKey: h.props.get('NATIVE_WEB_PUSH_PUBLIC_KEY'), privateKey: h.props.get('NATIVE_WEB_PUSH_PRIVATE_KEY') };
  assert.throws(() => h.context.nativePushRequest_({ ...subscription, endpoint: 'https://127.0.0.1/private' }, {}, keys, {}), /Proveedor/);
});
