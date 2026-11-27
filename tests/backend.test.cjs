const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./backend-harness.cjs');

test('polling and snapshots never acquire the write lock; busy writes can be safely retried by any operator', () => {
  const h = createHarness();
  const first = h.call('bootstrap', {}, 'operator-token');
  const lock = h.context.LockService.getScriptLock();
  lock.waitLock();
  try {
    assert.equal(h.call('sync', { revision: first.revision }, 'operator-token').unchanged, true);
    assert.equal(h.call('bootstrap', {}, 'operator-token').ok, true);
    assert.equal(h.call('health').ok, true);
    const busy = h.call('createRecord', { record: { ...h.record('busy-retry'), serviceId: 'svc_15' } }, 'operator-token');
    assert.equal(busy.code, 'SERVER_BUSY');
    assert.equal(h.sheets.get('Records').getLastRow(), 1);
  } finally { lock.releaseLock(); }
  const payload = { record: { ...h.record('busy-retry'), serviceId: 'svc_15' } };
  assert.equal(h.call('createRecord', payload, 'operator-token').ok, true);
  assert.equal(h.call('createRecord', payload, 'operator-token').ok, true);
  assert.equal(h.call('bootstrap').records.length, 1);
});

test('a snapshot spanning a concurrent commit is retried instead of advertising inconsistent data as current', () => {
  const h = createHarness(); const getRecords = h.context.getRecords_;
  let concurrent = true;
  h.context.getRecords_ = () => {
    const records = getRecords();
    if (concurrent) {
      concurrent = false;
      assert.equal(h.call('createRecord', { record: { ...h.record('concurrent'), serviceId: 'svc_15' } }, 'operator-token').ok, true);
    }
    return records;
  };
  assert.equal(h.call('bootstrap').code, 'SERVER_BUSY');
  assert.equal(h.call('bootstrap').records[0].id, 'concurrent');
});

test('readers wait for committed state without acquiring a lock and a failed write clears its marker', () => {
  const h = createHarness();
  h.props.set('PISCINA_WRITE_INFLIGHT', String(Date.now() + 60000));
  const lock = h.context.LockService.getScriptLock();
  lock.waitLock();
  try { assert.equal(h.call('bootstrap').code, 'SERVER_BUSY'); }
  finally { lock.releaseLock(); }
  h.props.set('PISCINA_WRITE_INFLIGHT', '0');
  const revision = h.call('bootstrap').revision;
  assert.equal(h.call('createRecord', { record: {} }).ok, false);
  assert.equal(h.props.get('PISCINA_WRITE_INFLIGHT'), '0');
  assert.notEqual(h.call('bootstrap').revision, revision);
});

test('a terminated write cannot leave devices reporting unchanged forever or blocked until a lease expires', () => {
  const h = createHarness(); const first = h.call('bootstrap');
  h.props.set('PISCINA_WRITE_INFLIGHT', String(Date.now() + 360000));
  h.put('Records', h.record('committed-before-termination'));
  const result = h.call('sync', { revision: first.revision });
  assert.equal(result.ok, true);
  assert.notEqual(result.revision, first.revision);
  assert.equal(result.records[0].id, 'committed-before-termination');
  assert.equal(h.props.get('PISCINA_WRITE_INFLIGHT'), '0');
});

test('only the pinned Walter account may edit or delete, even if another user is an admin', () => {
  const h = createHarness();
  h.put('Records', h.record('one'));
  assert.equal(h.call('bootstrap').user.canManage, true);
  assert.equal(h.call('bootstrap', {}, 'operator-token').users.length, 0);
  for (const [action, data] of Object.entries({ deleteRecord: { id: 'one' }, deleteRecordsBatch: { ids: ['one'], confirmation: 'ELIMINAR' }, updateRecord: { record: { id: 'one', price: 0 } }, saveSection: { section: { name: 'New' } }, deleteSection: { id: 'game_pool' }, saveSettings: { settings: { appName: 'Other' } }, deleteService: { id: 'svc_15' }, createUser: { user: { email: 'new@example.com', password: 'abcde' } } })) {
    assert.match(h.call(action, data, 'operator-token').error, /Walter/, action);
  }
  assert.equal(h.call('updateRecord', { record: { id: 'one', price: 7000, durationMinutes: 20 } }).record.price, 7000);
  h.put('Users', { id: 'impostor', email: 'walter@other.com', role: 'admin', active: true, token: 'impostor-token', tokenExpiresAt: Date.now() + 60000 });
  assert.equal(h.call('bootstrap', {}, 'impostor-token').user.canManage, false);
});

test('bulk deletion is bounded, confirmed, idempotent, and leaves concurrent arrivals and headers intact', () => {
  const h = createHarness(); const ids = [];
  for (let i = 0; i < 10000; i++) { const id = `r${i}`; ids.push(id); h.put('Records', h.record(id)); }
  h.put('Records', h.record('new-arrival'));
  assert.equal(h.call('deleteRecordsBatch', { ids }).ok, false);
  assert.equal(h.call('deleteRecordsBatch', { ids: [...ids, 'overflow'], confirmation: 'ELIMINAR' }).ok, false);
  const sheet = h.sheets.get('Records'); const writes = sheet.writes;
  const result = h.call('deleteRecordsBatch', { ids, confirmation: 'ELIMINAR' });
  assert.equal(result.deleted.length, 10000); assert.equal(sheet.writes - writes, 1); assert.equal(sheet.clears, 0);
  assert.equal(sheet.values[0][0], 'id'); assert.equal(h.call('bootstrap').records[0].id, 'new-arrival');
  assert.equal(h.call('deleteRecordsBatch', { ids, confirmation: 'ELIMINAR' }).missing.length, 10000);
  assert.equal(h.call('deleteRecordsBatch', { ids: ['new-arrival'], confirmation: 'ELIMINAR' }).deleted.length, 1);
  assert.equal(sheet.getLastRow(), 1);
  assert.equal(sheet.clears, 1);
});

test('a protected game can be really deleted without a PIN while historic records remain', () => {
  const h = createHarness();
  h.call('saveSection', { section: { id: 'cars', name: 'Carros', active: false, password: 'forgotten' } });
  h.put('Records', h.record('historic', 'cars'));
  assert.equal(h.call('verifySectionPassword', { id: 'cars', password: '' }).valid, true);
  assert.equal(h.call('deleteSection', { id: 'cars' }).sections.some(s => s.id === 'cars'), false);
  assert.equal(h.call('bootstrap').records[0].sectionName, 'Carros');
  assert.equal(h.call('deleteSection', { id: 'game_pool' }).sections.length, 0);
  assert.equal(h.call('bootstrap').sections.length, 0);
});

test('Walter may replace or clear a forgotten game PIN without receiving the stored hash', () => {
  const h = createHarness();
  const result = h.call('saveSection', { section: { id: 'cars', name: 'Carros', password: '1234' } });
  assert.equal(result.sections.find(s => s.id === 'cars').hasPassword, true);
  assert.equal('passwordHash' in result.sections[0], false);
  h.call('saveSection', { section: { id: 'cars', name: 'Carros', clearPassword: true } });
  assert.equal(h.call('verifySectionPassword', { id: 'cars', password: '' }, 'operator-token').valid, true);
});

test('revision polling skips records reads until another device changes data', () => {
  const h = createHarness(); h.put('Records', h.record('one'));
  const first = h.call('bootstrap'); const sheet = h.sheets.get('Records'); const reads = sheet.reads;
  assert.equal(h.call('sync', { revision: first.revision }).unchanged, true);
  assert.equal(sheet.reads, reads);
  h.call('deleteRecord', { id: 'one' });
  const result = h.call('sync', { revision: first.revision }, 'operator-token');
  assert.notEqual(result.revision, first.revision); assert.equal(result.records.length, 0);
});

test('simultaneous logins for one account remain valid; logout revokes only one session', () => {
  const h = createHarness(); const login = () => h.call('login', { email: 'walter@example.com', password: 'password123' });
  const a = login(); const b = login();
  assert.notEqual(a.token, b.token);
  assert.equal(h.call('bootstrap', {}, a.token).ok, true); assert.equal(h.call('bootstrap', {}, b.token).ok, true);
  h.call('logout', {}, a.token);
  assert.equal(h.call('bootstrap', {}, a.token).code, 'AUTH_REQUIRED');
  assert.equal(h.call('bootstrap', {}, b.token).ok, true);
});

test('password changes revoke other sessions and preserve the current device with a new token', () => {
  const h = createHarness(); const b = h.call('login', { email: 'walter@example.com', password: 'password123' });
  const change = h.call('changeOwnPassword', { currentPassword: 'password123', newPassword: 'newPassword' });
  assert.equal(change.ok, true); assert.equal(h.call('bootstrap', {}, change.token).ok, true);
  assert.equal(h.call('bootstrap', {}, b.token).code, 'AUTH_REQUIRED');
  assert.equal(h.call('bootstrap').code, 'AUTH_REQUIRED');
});

test('disabling and re-enabling an operator does not resurrect a revoked session', () => {
  const h = createHarness(); const token = h.call('login', { email: 'operator@example.com', password: 'password123' }).token;
  h.call('setUserAccess', { id: 'operator-id', active: false }); h.call('setUserAccess', { id: 'operator-id', active: true });
  assert.equal(h.call('bootstrap', {}, token).code, 'AUTH_REQUIRED');
});

test('physical blank rows do not change the target of record updates and deletes', () => {
  const h = createHarness(); const sheet = h.sheets.get('Records');
  sheet.appendRow(Array(sheet.getLastColumn()).fill('')); h.put('Records', h.record('one'));
  sheet.values.splice(1, 0, Array(sheet.getLastColumn()).fill(''));
  assert.equal(h.call('updateRecord', { record: { id: 'one', price: 42 } }).record.price, 42);
  assert.equal(h.call('deleteRecord', { id: 'one' }).ok, true); assert.equal(h.call('bootstrap').records.length, 0);
});

test('retries do not duplicate new records and invalid numeric edits are rejected', () => {
  const h = createHarness(); const record = { ...h.record('retry'), serviceId: 'svc_15' };
  assert.equal(h.call('createRecord', { record }).ok, true); assert.equal(h.call('createRecord', { record }).ok, true);
  assert.equal(h.call('bootstrap').records.length, 1);
  assert.equal(h.call('updateRecord', { record: { id: 'retry', price: 'NaN' } }).ok, false);
});

test('editing a stale record cannot overwrite changes committed by another device', () => {
  const h = createHarness(); const record = { ...h.record('conflict'), updatedAt: 1 }; h.put('Records', record);
  const newer = h.call('updateRecord', { record: { id: 'conflict', expectedUpdatedAt: 1, price: 9000 } });
  assert.equal(newer.ok, true);
  const stale = h.call('updateRecord', { record: { id: 'conflict', expectedUpdatedAt: 1, price: 0 } });
  assert.equal(stale.code, 'CONFLICT'); assert.equal(h.call('bootstrap').records[0].price, 9000);
});

test('Walter can edit account details without transferring ownership or allowing duplicate emails', () => {
  const h = createHarness(); h.call('bootstrap');
  assert.equal(h.call('updateUser', { user: { id: 'operator-id', email: 'new@example.com' } }, 'operator-token').ok, false);
  assert.equal(h.call('updateUser', { user: { id: 'operator-id', email: 'walter@example.com' } }).ok, false);
  assert.equal(h.call('updateUser', { user: { id: 'walter-id', email: 'owner@example.com' } }).updatedUser.canManage, true);
  assert.equal(h.call('bootstrap').user.canManage, true);
});

test('push delivery deduplicates a deadline, allows a changed deadline, and does not lock registrations during network work', () => {
  const h = createHarness();
  h.props.set('WEB_PUSH_RELAY_URL', 'https://relay.example.com/push'); h.props.set('WEB_PUSH_RELAY_TOKEN', 'token');
  const record = { ...h.record('expired'), startTime: Date.now() - 900000, endTime: Date.now() - 5000 };
  h.put('Records', record);
  h.call('savePushSubscription', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/test', keys: { auth: 'key', p256dh: 'key' } } });
  let sends = 0;
  h.context.UrlFetchApp.fetch = () => {
    sends++;
    assert.equal(h.call('createRecord', { record: { ...h.record('while-pushing'), serviceId: 'svc_15' } }).ok, true);
    return { getResponseCode: () => 200, getContentText: () => '{"sent":1,"failed":0}' };
  };
  assert.equal(h.call('sendExpiredPushAlerts').sent, 1);
  assert.equal(h.call('sendExpiredPushAlerts').sent, 0); assert.equal(sends, 1);
  h.call('updateRecord', { record: { id: 'expired', endTime: Date.now() - 1000 } });
  assert.equal(h.call('sendExpiredPushAlerts').sent, 1); assert.equal(sends, 2);
});

test('failed or partial push deliveries stay eligible for retry', () => {
  const h = createHarness(); h.props.set('WEB_PUSH_RELAY_URL', 'https://relay.example.com/push');
  h.put('Records', { ...h.record('expired'), startTime: Date.now() - 900000, endTime: Date.now() - 1000 });
  h.call('savePushSubscription', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/test', keys: { auth: 'key', p256dh: 'key' } } });
  h.context.UrlFetchApp.fetch = () => ({ getResponseCode: () => 200, getContentText: () => '{"sent":0,"failed":1}' });
  assert.equal(h.call('sendExpiredPushAlerts').relayReady, false);
  assert.equal(h.call('sendExpiredPushAlerts').pending, 1);
  assert.equal(h.context.getPushEligibleExpiredRecords_([]).length, 1);
});
