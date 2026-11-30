const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { chromium } = require('playwright');
const { createHarness } = require('./backend-harness.cjs');
let browser, server, origin;
const root = path.join(__dirname, '..');
before(async () => {
  browser = await chromium.launch({ headless: true });
  server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
    fs.readFile(file, (error, contents) => {
      if (error) { res.writeHead(404).end(); return; }
      const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.mp3': 'audio/mpeg' }[path.extname(file)] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type }); res.end(contents);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  fs.mkdirSync(path.join(root, 'test-results'), { recursive: true });
});
after(async () => { await browser?.close(); await new Promise(resolve => server?.close(resolve)); });

async function loginScreen(h, { mobile = false, notifications = false } = {}) {
  const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  if (notifications) {
    const client = crypto.createECDH('prime256v1'); client.generateKeys();
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/browser-test', keys: { p256dh: client.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
    await context.addInitScript(({ pushEnabled, subscription }) => {
    window.testNotifications = [];
    let currentSubscription = null;
    const registration = { active: true, showNotification: async (title, options) => { window.testNotifications.push({ title, ...options }); }, pushManager: {
      getSubscription: async () => currentSubscription,
      subscribe: async options => { currentSubscription = { ...subscription, options, toJSON: () => subscription, unsubscribe: async () => { currentSubscription = null; return true; } }; return currentSubscription; }
    } };
    if (pushEnabled) Object.defineProperty(window, 'PushManager', { value: class {} });
    else delete window.PushManager;
    Object.defineProperty(navigator, 'serviceWorker', { value: { register: async () => registration, ready: Promise.resolve(registration), getRegistration: async () => registration, addEventListener() {} } });
    class TestNotification {
      static permission = 'default';
      static async requestPermission() { TestNotification.permission = 'granted'; return 'granted'; }
      constructor() { throw new Error('Mobile notifications must use the service worker'); }
    }
    Object.defineProperty(window, 'Notification', { value: TestNotification });
    }, { pushEnabled: notifications === 'push', subscription });
  }
  await context.route('https://script.google.com/**', async route => {
    const payload = JSON.parse(route.request().postData() || '{}');
    const override = h.beforeRequest ? await h.beforeRequest(payload) : null;
    const result = override || h.call(payload.action, payload, payload.token);
    if (h.beforeResponse && await h.beforeResponse(payload, result) === 'abort') { await route.abort(); return; }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(result), headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await context.route(/https:\/\/(?:fonts\.|unpkg\.)/, route => route.abort());
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  return { page, context, errors };
}

async function device(h, options = {}) {
  const { page, context, errors } = await loginScreen(h, options);
  const { operator = false } = options;
  await page.locator('#login-email').fill(operator ? 'operator@example.com' : 'walter@example.com');
  await page.locator('#login-password').fill('password123');
  await page.locator('#login-submit').click();
  await page.waitForFunction(() => document.body.classList.contains('is-authenticated'));
  await page.waitForFunction(() => appState.records.length > 0 || appState.sections.some(s => s.id === 'cars'));
  await page.locator('[data-target="admin-view"]').click();
  return { page, context, errors };
}

function fixture(count = 125) {
  const h = createHarness();
  h.call('saveSection', { section: { id: 'cars', name: 'PISCINA DE CARROS', active: false, password: 'forgotten' } });
  for (let i = 0; i < count; i++) h.put('Records', h.record(`r${i}`));
  return h;
}

async function submitLogin(page, password = 'password123') {
  await page.locator('#login-email').fill('operator@example.com');
  await page.locator('#login-password').fill(password);
  await page.locator('#login-submit').click();
}

test('slow login shows animated balls, blocks duplicate submissions and ignores an older health response', async () => {
  const h = fixture(1);
  let releaseLogin, releaseHealth, attempts = 0;
  const loginGate = new Promise(resolve => { releaseLogin = resolve; });
  const healthGate = new Promise(resolve => { releaseHealth = resolve; });
  h.beforeRequest = async payload => {
    if (payload.action === 'health') { await healthGate; return { ok: true, needsSetup: true }; }
    if (payload.action === 'login') { attempts++; await loginGate; }
  };
  const { page, context, errors } = await loginScreen(h);
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await submitLogin(page);
    await page.locator('#global-loader').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#login-submit').isDisabled(), true);
    assert.equal(await page.locator('#login-form').getAttribute('aria-busy'), 'true');
    assert.equal(await page.locator('.loader-playground span').count(), 5);
    assert.equal(await page.locator('.loader-playground span').first().evaluate(el => getComputedStyle(el).animationName), 'poolBounce');
    await page.locator('#login-form').evaluate(form => form.dispatchEvent(new Event('submit', { cancelable: true })));
    await page.screenshot({ path: path.join(root, 'test-results', 'login-loader-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(root, 'test-results', 'login-loader-mobile.png') });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await page.locator('.loader-playground span').first().evaluate(el => getComputedStyle(el).animationName), 'none');
    releaseLogin();
    await page.locator('#global-loader').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.body.classList.contains('is-authenticated'));
    releaseHealth();
    await page.waitForFunction(() => pendingMutations === 0);
    assert.equal(attempts, 1);
    assert.equal(await page.evaluate(() => appState.needsSetup), false);
    assert.equal(await page.locator('#login-error').textContent(), '');
    assert.deepEqual(errors, []);
  } finally { releaseLogin(); releaseHealth(); await context.close(); }
});

test('a lost login response recovers once and opens the app without a connection warning', async () => {
  const h = fixture(1); let attempts = 0;
  h.beforeResponse = payload => payload.action === 'login' && ++attempts === 1 ? 'abort' : null;
  const { page, context, errors } = await loginScreen(h);
  try {
    await submitLogin(page);
    await page.waitForFunction(() => document.body.classList.contains('is-authenticated'));
    await page.locator('#global-loader').waitFor({ state: 'hidden' });
    assert.equal(attempts, 2);
    assert.equal(await page.locator('#login-error').textContent(), '');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('repeated network failures stop with a neutral notice and retain credentials for a successful retry', async () => {
  const h = fixture(1); let attempts = 0;
  h.beforeResponse = payload => { if (payload.action === 'login') { attempts++; return 'abort'; } };
  const { page, context, errors } = await loginScreen(h);
  try {
    await submitLogin(page);
    await page.waitForFunction(() => document.getElementById('login-error').textContent.includes('La conexión'));
    assert.equal(attempts, 2);
    assert.equal(await page.locator('#login-password').inputValue(), 'password123');
    assert.equal(await page.locator('#login-submit').isEnabled(), true);
    assert.equal(await page.locator('#login-form').getAttribute('aria-busy'), 'false');
    assert.equal(await page.locator('#global-loader').isVisible(), false);
    assert.equal(await page.evaluate(() => pendingMutations), 0);
    h.beforeResponse = null;
    await page.locator('#login-submit').click();
    await page.waitForFunction(() => document.body.classList.contains('is-authenticated'));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('offline login gives device guidance and invalid credentials stay actionable without automatic retries', async () => {
  const h = fixture(1); let attempts = 0;
  h.beforeRequest = payload => { if (payload.action === 'login') attempts++; };
  const { page, context, errors } = await loginScreen(h);
  try {
    await context.setOffline(true);
    await submitLogin(page);
    await page.waitForFunction(() => document.getElementById('login-error').textContent.includes('Wi-Fi o datos'));
    assert.equal(attempts, 0);
    await context.setOffline(false);
    await submitLogin(page, 'incorrecta');
    await page.waitForFunction(() => document.getElementById('login-error').textContent.includes('correo y contraseña'));
    assert.equal(attempts, 1);
    assert.equal(await page.locator('#global-loader').isVisible(), false);
    await submitLogin(page);
    await page.waitForFunction(() => document.body.classList.contains('is-authenticated'));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('login timeouts release the loader after one recovery attempt and keep technical errors out of the notice', async () => {
  const h = fixture(1);
  const { page, context, errors } = await loginScreen(h);
  try {
    await page.evaluate(() => {
      const originalFetch = window.fetch;
      const originalSetTimeout = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => originalSetTimeout(callback, delay === 18000 ? 25 : delay === 7000 ? 5 : delay, ...args);
      window.loginAttempts = 0;
      window.fetch = (url, options) => {
        if (options?.body && JSON.parse(options.body).action === 'login') {
          window.loginAttempts++;
          return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Timed out', 'AbortError')), { once: true }));
        }
        return originalFetch(url, options);
      };
    });
    await submitLogin(page);
    await page.waitForFunction(() => document.getElementById('login-error').textContent.includes('La conexión'));
    assert.equal(await page.evaluate(() => window.loginAttempts), 2);
    assert.match(await page.locator('#loader-message').textContent(), /Seguimos preparando/);
    assert.equal(await page.locator('#global-loader').isVisible(), false);
    assert.equal(await page.locator('#login-submit').isEnabled(), true);
    assert.equal(await page.locator('#login-password').inputValue(), 'password123');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('an interrupted settings write is not replayed and uses a neutral operation notice', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h);
  let attempts = 0;
  h.beforeResponse = payload => { if (payload.action === 'saveSettings') { attempts++; return 'abort'; } };
  try {
    await page.evaluate(async () => {
      try { await apiRequest('saveSettings', { settings: { appName: 'Cambio de prueba' } }); }
      catch (error) { showRequestNotice(error, 'Cambio pendiente'); }
    });
    await page.locator('#system-modal').waitFor({ state: 'visible' });
    assert.equal(attempts, 1);
    assert.match(await page.locator('#system-modal').textContent(), /Conexión en pausa/);
    assert.match(await page.locator('#system-modal').textContent(), /La conexión/);
    assert.equal(await page.locator('#system-modal.is-danger').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('desktop and mobile panels replace content at the same position, keep edits during sync, and avoid horizontal overflow', async () => {
  const h = fixture(); const { page, context, errors } = await device(h);
  await page.locator('#admin-tab-brand').click();
  const top = (await page.locator('#admin-pane-brand').boundingBox()).y;
  await page.locator('#admin-tab-games').click();
  assert.equal((await page.locator('#admin-pane-games').boundingBox()).y, top);
  assert.equal(await page.locator('.admin-pane:visible').count(), 1);
  await page.locator('#section-name').fill('Nombre en edición');
  h.call('saveSettings', { settings: { appName: 'Nuevo negocio' } });
  await page.evaluate(() => syncLiveState());
  assert.equal(await page.locator('#section-name').inputValue(), 'Nombre en edición');
  await page.locator('#admin-section-tabs .section-tab').filter({ hasText: 'CARROS' }).click();
  assert.equal(await page.locator('#admin-current-section-label').textContent(), 'PISCINA DE CARROS');
  await page.screenshot({ path: path.join(root, 'test-results', 'admin-games-desktop.png'), fullPage: true });
  await page.locator('#admin-tab-history').click();
  await page.locator('#history-scope').selectOption('all');
  assert.equal(await page.locator('#history-list .history-item').count(), 40);
  await page.screenshot({ path: path.join(root, 'test-results', 'admin-history-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#admin-tab-games').click();
  const overflow = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(el => { const box = el.getBoundingClientRect(); return box.width > 0 && box.right > window.innerWidth + 1 && getComputedStyle(el).position !== 'fixed'; }).map(el => ({ tag: el.tagName, id: el.id, class: el.className, right: el.getBoundingClientRect().right })).slice(0, 12));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, JSON.stringify(overflow));
  await page.screenshot({ path: path.join(root, 'test-results', 'admin-games-mobile.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await context.close();
});

test('select all spans every history page; typed confirmation protects deletion and concurrent arrivals survive', async () => {
  const h = fixture(); const { page, context, errors } = await device(h);
  await page.locator('#history-select-all').check();
  assert.match(await page.locator('#history-selected-count').textContent(), /^125 seleccionados/);
  await page.locator('#history-delete-selected').click();
  const confirm = page.locator('#system-modal-actions .btn-danger');
  assert.equal(await confirm.isDisabled(), true);
  await page.locator('.destructive-confirm-input').fill('ELIMINAR');
  assert.equal(await confirm.isEnabled(), true);
  h.put('Records', h.record('new-arrival'));
  await confirm.click();
  await page.waitForFunction(() => !appState.deletingRecords && appState.records.every(r => r.id === 'new-arrival'));
  await page.evaluate(() => syncLiveState());
  await page.waitForFunction(() => appState.records.some(r => r.id === 'new-arrival'));
  assert.equal(h.call('bootstrap').records.length, 1);
  assert.deepEqual(errors, []);
  await context.close();
});

test('edits, record deletions and game deletions appear on another device; operators lack management controls', async () => {
  const h = fixture(3); const a = await device(h); const b = await device(h, { operator: true });
  assert.equal(await b.page.locator('#admin-tab-games').isVisible(), false);
  assert.equal(await b.page.locator('.history-delete-btn').count(), 0);
  await a.page.locator('#history-list .history-print-btn[aria-label="Editar registro"]').first().click();
  const editId = await a.page.locator('#edit-id').inputValue();
  await a.page.locator('#edit-kid-name').fill('Nombre actualizado');
  await a.page.locator('#edit-price').fill('12500');
  await a.page.locator('#edit-kid-form button[type="submit"]').click();
  await a.page.waitForFunction(() => pendingMutations === 0);
  await b.page.evaluate(() => syncLiveState());
  assert.equal(await b.page.locator('#history-list').getByText('Nombre actualizado', { exact: false }).count(), 1);
  await a.page.evaluate(id => { void deleteHistoryRecord(id); }, editId);
  await a.page.locator('#system-modal-actions .btn-danger').click();
  await a.page.waitForFunction(() => pendingMutations === 0 && appState.records.length === 2);
  await b.page.evaluate(() => syncLiveState());
  assert.equal(await b.page.locator('#history-list').getByText('Nombre actualizado', { exact: false }).count(), 0);
  await a.page.locator('#admin-tab-games').click();
  await a.page.locator('.section-item').filter({ hasText: 'PISCINA DE CARROS' }).getByRole('button', { name: 'Eliminar sección' }).click();
  await a.page.locator('#system-modal-actions .btn-danger').click();
  await a.page.waitForFunction(() => pendingMutations === 0 && appState.sections.length === 1);
  await b.page.evaluate(() => syncLiveState());
  assert.equal(await b.page.evaluate(() => appState.sections.length), 1);
  assert.deepEqual(a.errors, []); assert.deepEqual(b.errors, []);
  await a.context.close();
  await b.context.close();
});

test('a stale sync response cannot resurrect a record deleted while the response was in flight', async () => {
  const h = fixture(2); const { page, context, errors } = await device(h);
  await page.evaluate(() => { clearTimeout(liveSyncTimer); });
  let release; let captured;
  const responseCaptured = new Promise(resolve => { captured = resolve; });
  h.beforeResponse = async (payload, result) => {
    if (payload.action === 'sync' && !release) {
      result.unchanged = false; result.records = h.call('bootstrap').records;
      await new Promise(resolve => { release = resolve; captured(); });
    }
  };
  const sync = page.evaluate(() => syncLiveState());
  await responseCaptured;
  await page.locator('.history-delete-btn').first().click();
  await page.locator('#system-modal-actions .btn-danger').click();
  await page.waitForFunction(() => pendingMutations === 0 && appState.records.length === 1);
  release(); await sync;
  assert.equal(await page.evaluate(() => appState.records.length), 1);
  assert.deepEqual(errors, []);
  await context.close();
});

test('opted-in devices receive upcoming and expired alerts through the service worker, including other games', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h, { notifications: true, mobile: true });
  await page.locator('[data-target="home-view"]').click();
  await page.locator('#notification-toggle-btn').click();
  await page.waitForFunction(() => appState.notificationsEnabled);
  await page.evaluate(() => {
    appState.records[0].sectionId = 'cars';
    appState.records[0].sectionName = 'Carros';
    appState.records[0].endTime = Date.now() + 1200;
    appState.soonAlerted.clear(); appState.alertedIds.clear();
  });
  await page.waitForFunction(() => window.testNotifications.some(n => n.title === 'El tiempo está por terminar'));
  await page.waitForFunction(() => window.testNotifications.some(n => n.title === 'Tiempo terminado'));
  assert.match(await page.evaluate(() => window.testNotifications.find(n => n.title === 'Tiempo terminado').body), /Carros/);
  assert.deepEqual(errors, []);
  await context.close();
});

test('10,000 records render a bounded history without exceeding browser storage', async () => {
  const h = fixture(10000); const { page, context, errors } = await device(h);
  await page.waitForFunction(() => appState.records.length === 10000);
  const duration = await page.evaluate(() => { const start = performance.now(); updateAdminDashboard('all'); return performance.now() - start; });
  assert.equal(await page.locator('#history-list .history-item').count(), 40);
  assert.ok(duration < 1500, `Rendering 40 of 10,000 rows took ${duration} ms`);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem(APP_CACHE_KEY)).records.length), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test('activating alerts subscribes the device to the integrated server and shows complete readiness', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h, { notifications: 'push' });
  await page.locator('[data-target="home-view"]').click();
  await page.locator('#notification-toggle-btn').click();
  await page.waitForFunction(() => backgroundNotificationsReady && pushReady);
  assert.match(await page.locator('#notification-toggle-btn').textContent(), /Alertas completas/);
  assert.equal(h.context.getActivePushSubscriptions_().length, 1); assert.equal(h.triggers.length, 1);
  await page.locator('#notification-toggle-btn').click();
  await page.waitForFunction(() => !appState.notificationsEnabled && !pushReady);
  assert.equal(h.context.getActivePushSubscriptions_().length, 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test('user cards are symmetric and their centered dialogs show details and save edits', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h);
  await page.locator('#admin-tab-users').click();
  const cards = await page.locator('.user-profile-card').all();
  assert.equal(cards.length, 2);
  const boxes = await Promise.all(cards.map(card => card.boundingBox()));
  assert.equal(boxes[0].width, boxes[1].width);
  await cards[1].getByRole('button', { name: 'Ver información' }).click();
  const dialog = page.locator('#user-dialog');
  await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))));
  const box = await dialog.boundingBox();
  assert.ok(Math.abs(box.x + box.width / 2 - 720) < 2);
  assert.ok(Math.abs(box.y + box.height / 2 - 500) < 2, JSON.stringify(box));
  assert.equal(await dialog.locator('.user-detail-grid > div').count(), 4);
  await dialog.getByRole('button', { name: 'Editar información' }).click();
  await page.locator('#user-email').fill('nuevo@example.com');
  await page.locator('#user-form [type="submit"]').click();
  await page.waitForFunction(() => !document.getElementById('user-dialog').open);
  assert.equal(h.call('bootstrap').users.some(u => u.email === 'nuevo@example.com'), true);
  await page.locator('#new-user-btn').click();
  await page.locator('#user-email').fill('equipo@example.com');
  await page.locator('#user-password').fill('clave1234');
  await page.locator('#user-form [type="submit"]').click();
  await page.waitForFunction(() => !document.getElementById('user-dialog').open);
  assert.equal(h.call('bootstrap').users.some(u => u.email === 'equipo@example.com'), true);
  await page.screenshot({ path: path.join(root, 'test-results', 'users-premium-desktop.png'), fullPage: true });
  await page.locator('.user-profile-card').first().getByRole('button', { name: 'Ver información' }).click();
  await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))));
  await page.screenshot({ path: path.join(root, 'test-results', 'user-dialog-premium.png') });
  assert.deepEqual(errors, []); await context.close();
});

test('record editor distributes fields in two columns on desktop and tablet and one on mobile', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h);
  await page.locator('.history-print-btn[aria-label="Editar registro"]').first().click();
  for (const width of [1440, 820, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    const name = await page.locator('#edit-kid-name').boundingBox();
    const parent = await page.locator('#edit-parent-name').boundingBox();
    if (width >= 700) { assert.equal(name.y, parent.y); assert.ok(parent.x > name.x); }
    else { assert.equal(name.x, parent.x); assert.ok(parent.y > name.y); }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (width === 1440) await page.screenshot({ path: path.join(root, 'test-results', 'record-editor-desktop.png') });
  }
  assert.deepEqual(errors, []); await context.close();
});

test('granted notification permission restores automatically after reload without another permission request', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h, { notifications: 'push' });
  await context.addInitScript(() => {
    Notification.permission = 'granted';
    Notification.requestPermission = async () => { throw new Error('Permission should not be requested again'); };
  });
  await page.evaluate(() => localStorage.removeItem(NOTIFICATION_PREF_KEY));
  await page.reload();
  await page.waitForFunction(() => backgroundNotificationsReady && pushReady);
  assert.equal(await page.evaluate(() => localStorage.getItem(NOTIFICATION_PREF_KEY)), 'true');
  assert.deepEqual(errors, []); await context.close();
});

test('a published update waits for drafts then reloads automatically and restores the current panel', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h);
  await page.locator('#admin-tab-tariffs').click();
  await page.locator('#service-name').fill('Tarifa en edición');
  await context.route('**/version.json', route => route.fulfill({ contentType: 'application/json', body: '{"version":"test-new-release"}' }));
  await page.evaluate(async () => { lastAppInteraction = 0; await checkAppVersion(); });
  assert.equal(await page.locator('#service-name').inputValue(), 'Tarifa en edición');
  assert.equal(await page.evaluate(() => appUpdateVersion), 'test-new-release');
  await page.evaluate(() => { resetServiceForm(); lastAppInteraction = 0; });
  await Promise.all([page.waitForEvent('framenavigated'), page.evaluate(() => applyPendingAppUpdate()).catch(() => {})]);
  await page.waitForFunction(() => document.body.classList.contains('is-authenticated') && appState.adminPanel === 'tariffs');
  assert.equal(await page.locator('#admin-pane-tariffs').isVisible(), true);
  assert.deepEqual(errors, []); await context.close();
});

async function fillRegistration(page, name = 'Ingreso de prueba') {
  await page.locator('[data-target="home-view"]').click();
  await page.locator('#add-kid-btn').click();
  await page.locator('#kid-name').fill(name);
  await page.locator('#parent-name').fill('Responsable');
  await page.locator('#parent-phone').fill('3001234567');
}

test('operators can register while the server is busy; retries keep one ID and never duplicate the payment', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h, { operator: true, mobile: true });
  const ids = [];
  h.beforeRequest = payload => {
    if (payload.action !== 'createRecord') return;
    ids.push(payload.record.id);
    if (ids.length < 3) return { ok: false, code: 'SERVER_BUSY', error: 'Servidor ocupado' };
  };
  await fillRegistration(page);
  await page.locator('#add-kid-form button[type="submit"]').click();
  await page.waitForFunction(() => appState.records.some(r => r.kidName === 'Ingreso de prueba'), null, { timeout: 15000 });
  assert.equal(new Set(ids).size, 1);
  assert.equal(ids.length, 3);
  assert.equal(h.call('bootstrap').records.filter(r => r.kidName === 'Ingreso de prueba').length, 1);
  await page.locator('#reg-form-container').waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []); await context.close();
});

test('a committed registration with a lost response retries safely instead of creating a second record', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h, { operator: true });
  let attempts = 0;
  h.beforeResponse = payload => {
    if (payload.action === 'createRecord' && ++attempts === 1) return 'abort';
  };
  await fillRegistration(page, 'Respuesta perdida');
  await page.locator('#add-kid-form button[type="submit"]').click();
  await page.waitForFunction(() => appState.records.some(r => r.kidName === 'Respuesta perdida'), null, { timeout: 15000 });
  assert.equal(attempts, 2);
  assert.equal(h.call('bootstrap').records.filter(r => r.kidName === 'Respuesta perdida').length, 1);
  assert.deepEqual(errors, []); await context.close();
});

test('a rejected registration keeps its fields and ID through reload so the operator can retry', async () => {
  const h = fixture(1); const { page, context, errors } = await device(h, { operator: true });
  h.beforeRequest = payload => payload.action === 'createRecord' ? { ok: false, error: 'No se pudo validar la tarifa', code: 'REQUEST_FAILED' } : null;
  await fillRegistration(page, 'Borrador conservado');
  await page.locator('#add-kid-form button[type="submit"]').click();
  await page.waitForFunction(() => document.getElementById('system-modal').style.display === 'flex');
  assert.equal(await page.locator('#kid-name').inputValue(), 'Borrador conservado');
  const id = await page.evaluate(() => JSON.parse(addKidForm.dataset.pendingRecord).id);
  await page.reload();
  await page.waitForFunction(() => document.body.classList.contains('is-authenticated') && regFormContainer.classList.contains('open'));
  assert.equal(await page.locator('#kid-name').inputValue(), 'Borrador conservado');
  assert.equal(await page.locator('#parent-phone').inputValue(), '3001234567');
  assert.equal(await page.evaluate(() => JSON.parse(addKidForm.dataset.pendingRecord).id), id);
  h.beforeRequest = null;
  await page.locator('#add-kid-form button[type="submit"]').click();
  await page.waitForFunction(id => appState.records.some(r => r.id === id), id);
  assert.equal(h.call('bootstrap').records.filter(r => r.id === id).length, 1);
  assert.deepEqual(errors, []); await context.close();
});

test('restoring granted notifications is silent and repeated focus events do not resubscribe', async () => {
  const h = fixture(1);
  h.context.ScriptApp.newTrigger = () => { throw new Error('Google permission required'); };
  const { page, context, errors } = await device(h, { notifications: 'push' });
  await page.locator('[data-target="home-view"]').click();
  await page.locator('#notification-toggle-btn').click();
  await page.waitForFunction(() => pushReady);
  let requests = 0;
  h.beforeRequest = payload => { if (['getPushConfig', 'savePushSubscription'].includes(payload.action)) requests++; };
  await page.evaluate(async () => {
    for (let i = 0; i < 5; i++) document.dispatchEvent(new Event('visibilitychange'));
    await restorePushSubscription();
  });
  assert.equal(requests, 0);
  await page.evaluate(() => restorePushSubscription(true));
  assert.equal(requests, 2);
  assert.equal(await page.locator('.app-toast:visible').count(), 0);
  assert.deepEqual(errors, []); await context.close();
});

test('active countdowns do not delay an automatic update and keep their original deadlines after reload', async () => {
  const h = fixture(3); const { page, context, errors } = await device(h, { operator: true });
  const deadlines = h.call('bootstrap').records.map(r => [r.id, r.endTime]);
  await page.evaluate(() => {
    appState.alertedIds.add('already-alerted'); appState.soonAlerted.add('already-soon');
    appState.selectionMode = true; appState.selectedExpiredIds.add('r0');
  });
  await context.route('**/version.json', route => route.fulfill({ contentType: 'application/json', body: '{"version":"active-timer-release"}' }));
  await Promise.all([
    page.waitForEvent('framenavigated'),
    page.evaluate(async () => { lastAppInteraction = 0; await checkAppVersion(); }).catch(() => {})
  ]);
  await page.waitForFunction(() => document.body.classList.contains('is-authenticated') && appState.records.length === 3 && appState.alertedIds.has('already-alerted'));
  assert.deepEqual(await page.evaluate(() => appState.records.map(r => [r.id, r.endTime])), deadlines);
  assert.equal(await page.evaluate(() => appState.records.every(r => r.isActive && r.endTime > Date.now())), true);
  assert.equal(await page.evaluate(() => appState.soonAlerted.has('already-soon') && appState.selectedExpiredIds.has('r0')), true);
  assert.deepEqual(errors, []); await context.close();
});
