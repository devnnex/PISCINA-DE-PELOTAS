const { test } = require('node:test');
const assert = require('node:assert/strict');
const token = 'test-relay-token-with-at-least-32-characters';
const subscription = endpoint => ({ endpoint, keys: { auth: 'test', p256dh: 'test' } });

test('push relay authenticates, restricts providers, delivers to all devices and identifies expired subscriptions', async () => {
  const { createPushRelay } = await import('../tools/push-relay.mjs');
  let delivered = 0;
  const server = createPushRelay({ token, send: async s => { if (s.endpoint.endsWith('expired')) throw { statusCode: 410 }; delivered++; } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/push`;
  const payload = { subscriptions: [subscription('https://fcm.googleapis.com/fcm/send/one'), subscription('https://web.push.apple.com/expired')], notification: { title: 'Tiempo terminado', body: 'Juan terminó su tiempo.' } };
  const post = (body, auth = true) => fetch(url, { method: 'POST', headers: auth ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });
  try {
    assert.equal((await post(payload, false)).status, 401);
    assert.equal((await post({ ...payload, subscriptions: [subscription('https://127.0.0.1/private')] })).status, 400);
    assert.equal((await post({ ...payload, subscriptions: [subscription('https://fcm.googleapis.com.attacker.test/x')] })).status, 400);
    assert.equal((await post({ ...payload, subscriptions: [subscription('https://fcm.googleapis.com:444/x')] })).status, 400);
    const result = await (await post(payload)).json();
    assert.equal(delivered, 1); assert.equal(result.sent, 1); assert.equal(result.failed, 0); assert.equal(result.expired.length, 1);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
