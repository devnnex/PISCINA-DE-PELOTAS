const SHEETS = {
  users: 'Users',
  records: 'Records',
  services: 'Services',
  sections: 'Sections',
  settings: 'Settings',
  pushSubscriptions: 'PushSubscriptions',
  sessions: 'Sessions'
};

const SESSION_HOURS = 12;
let SETUP_READY = false;
const READ_ACTIONS = ['health', 'bootstrap', 'sync', 'listUsers', 'verifySectionPassword'];
const STATE_ACTIONS = ['createRecord', 'updateRecord', 'finishRecord', 'finishRecordsBatch', 'deleteRecord', 'deleteRecordsBatch', 'createUser', 'updateUser', 'setUserAccess', 'deleteUser', 'resetUserPassword', 'changeOwnPassword', 'saveSettings', 'saveService', 'deleteService', 'saveSection', 'deleteSection'];

function serverBusy_() {
  const error = new Error('El servidor está atendiendo otro registro. Reintentando…');
  error.code = 'SERVER_BUSY';
  return error;
}

function acquireWriteLock_(lock) {
  if (!lock.tryLock(800)) throw serverBusy_();
}

function stateWriteInFlight_() {
  const props = PropertiesService.getScriptProperties();
  if (!Number(props.getProperty('PISCINA_WRITE_INFLIGHT') || 0)) return false;
  const lock = LockService.getScriptLock();
  // Never wait behind a writer. If no writer owns the lock, recover a marker
  // left by an execution Google terminated before its finally block ran.
  if (!lock.tryLock(1)) return true;
  try {
    if (Number(props.getProperty('PISCINA_WRITE_INFLIGHT') || 0)) {
      bumpRevision_();
      props.setProperty('PISCINA_WRITE_INFLIGHT', '0');
    }
    return false;
  } finally { lock.releaseLock(); }
}

function ensureRequestSetup_() {
  if (SETUP_READY) return;
  if (PropertiesService.getScriptProperties().getProperty('PISCINA_SETUP_SEEDED_V5') === 'true') {
    SETUP_READY = true;
    return;
  }
  const lock = LockService.getScriptLock();
  acquireWriteLock_(lock);
  try { setup_(); SpreadsheetApp.flush(); }
  finally { lock.releaseLock(); }
}

function stateRevision_() {
  return PropertiesService.getScriptProperties().getProperty('PISCINA_REVISION') || 'initial';
}

function bumpRevision_() {
  SpreadsheetApp.flush();
  PropertiesService.getScriptProperties().setProperty('PISCINA_REVISION', Utilities.getUuid());
}

function ownerId_() {
  const props = PropertiesService.getScriptProperties();
  const saved = props.getProperty('WALTER_USER_ID');
  if (saved) return saved;
  const matches = getUsers_().filter(u => String(u.email).trim().toLowerCase().split('@')[0] === 'walter');
  if (matches.length !== 1) return '';
  props.setProperty('WALTER_USER_ID', String(matches[0].id));
  return String(matches[0].id);
}

function canManage_(user) {
  return !!user && String(user.id) === ownerId_();
}

function snapshot_(user) {
  return { ok: true, apiVersion: 5, needsSetup: false, revision: stateRevision_(), user: publicUser_(user), records: getRecords_(), users: canManage_(user) ? getUsers_().map(publicUser_) : [], settings: getSettings_(), services: getServices_(), sections: getSections_() };
}

function doGet(e) {
  return handleRequest_(e);
}

function doPost(e) {
  return handleRequest_(e);
}

function handleRequest_(e) {
  const lock = LockService.getScriptLock();
  let locked = false;
  let changingState = false;
  try {
    const payload = parsePayload_(e);
    const action = payload.action || (e && e.parameter && e.parameter.action);
    ensureRequestSetup_();
    // Polling and snapshots never queue ahead of cashiers' writes. Capture the
    // revision BEFORE reading: a concurrent commit must be fetched on the next poll.
    const readOnly = READ_ACTIONS.indexOf(action) !== -1;
    if (!readOnly && action !== 'sendExpiredPushAlerts') {
      acquireWriteLock_(lock);
      locked = true;
    }
    const writing = readOnly && stateWriteInFlight_();
    const revision = stateRevision_();

    // Polls with no changes avoid reading and serializing the records sheet.
    if (action === 'sync') {
      const user = requireAuth_(payload.token);
      if (payload.revision && payload.revision === revision) {
        return json_({ ok: true, unchanged: true, revision, user: publicUser_(user) });
      }
    }
    if (action === 'sendExpiredPushAlerts') {
      requireAuth_(payload.token);
      return json_({ ...sendExpiredPushAlerts_(payload.recordIds || []), apiVersion: 5 });
    }
    const props = PropertiesService.getScriptProperties();
    if (writing) throw serverBusy_();
    changingState = STATE_ACTIONS.indexOf(action) !== -1;
    if (changingState) props.setProperty('PISCINA_WRITE_INFLIGHT', String(Date.now() + 360000));
    const result = dispatchRequest_(action, payload);
    if (readOnly && (stateWriteInFlight_() || revision !== stateRevision_())) throw serverBusy_();
    if (changingState) {
      bumpRevision_();
      props.setProperty('PISCINA_WRITE_INFLIGHT', '0');
      changingState = false;
    }
    if (locked) {
      SpreadsheetApp.flush();
      lock.releaseLock();
      locked = false;
    }
    return json_({ ...result, apiVersion: 5, notificationVersion: 2, concurrencyVersion: 1, revision: readOnly ? revision : stateRevision_() });
  } catch (err) {
    return json_({ ok: false, error: err.message || String(err), code: err.code || 'REQUEST_FAILED' });
  } finally {
    if (locked) {
      try {
        // A failing operation may already have changed a row; readers must refresh.
        if (changingState) {
          bumpRevision_();
          PropertiesService.getScriptProperties().setProperty('PISCINA_WRITE_INFLIGHT', '0');
        } else SpreadsheetApp.flush();
      } finally { lock.releaseLock(); }
    }
  }
}

function dispatchRequest_(action, payload) {

    if (action === 'health') return { ok: true, needsSetup: !hasUsers_() };
    if (action === 'login') return login_(payload);

    const user = requireAuth_(payload.token);

    switch (action) {
      case 'bootstrap':
        return snapshot_(user);
      case 'sync':
        return snapshot_(user);
      case 'createRecord':
        touchUser_(user);
        return { ok: true, record: createRecord_(payload.record) };
      case 'updateRecord':
        requireAdmin_(user);
        touchUser_(user);
        return { ok: true, record: updateRecord_(payload.record) };
      case 'finishRecord':
        touchUser_(user);
        return { ok: true, record: finishRecord_(payload.id) };
      case 'finishRecordsBatch':
        touchUser_(user);
        return { ok: true, ...finishRecordsBatch_(payload.items || []) };
      case 'deleteRecord':
        requireAdmin_(user);
        touchUser_(user);
        return { ok: true, id: deleteRecord_(payload.id) };
      case 'deleteRecordsBatch':
        requireAdmin_(user);
        return { ok: true, ...deleteRecordsBatch_(payload.ids, payload.confirmation) };
      case 'listUsers':
        requireAdmin_(user);
        return { ok: true, users: getUsers_().map(publicUser_) };
      case 'createUser':
        requireAdmin_(user);
        touchUser_(user);
        return { ok: true, user: publicUser_(createUser_(payload.user)) };
      case 'updateUser':
        requireAdmin_(user);
        return { ok: true, updatedUser: publicUser_(updateUser_(payload.user || {})) };
      case 'setUserAccess':
        requireAdmin_(user);
        touchUser_(user);
        return { ok: true, user: publicUser_(setUserAccess_(payload.id, payload.active)) };
      case 'deleteUser':
        requireAdmin_(user);
        touchUser_(user);
        return { ok: true, id: deleteUser_(payload.id, user) };
      case 'resetUserPassword':
        requireAdmin_(user);
        touchUser_(user);
        return resetUserPassword_(payload.id, user, payload.tempPassword);
      case 'changeOwnPassword':
        touchUser_(user);
        const changedUser = changeOwnPassword_(user, payload.currentPassword, payload.newPassword);
        return { ok: true, token: issueSession_(changedUser), user: publicUser_(changedUser) };
      case 'saveSettings':
        requireAdmin_(user);
        touchUser_(user);
        return { ok: true, settings: saveSettings_(payload.settings || {}) };
      case 'saveService':
        requireAdmin_(user);
        touchUser_(user);
        return { ok: true, services: getServicesAfterSave_(payload.service || {}) };
      case 'deleteService':
        requireAdmin_(user);
        touchUser_(user);
        deleteService_(payload.id);
        return { ok: true, services: getServices_() };
      case 'saveSection':
        requireAdmin_(user);
        touchUser_(user);
        return { ok: true, sections: getSectionsAfterSave_(payload.section || {}) };
      case 'deleteSection':
        requireAdmin_(user);
        touchUser_(user);
        deleteSection_(payload.id);
        return { ok: true, sections: getSections_() };
      case 'verifySectionPassword':
        return { ok: true, valid: canManage_(user) || verifySectionPassword_(payload.id, payload.password) };
      case 'logout':
        revokeSession_(payload.token);
        return { ok: true };
      case 'removePushSubscription':
        removePushSubscription_(payload.endpoint, user);
        return { ok: true };
      case 'savePushSubscription':
        touchUser_(user);
        return { ok: true, subscription: savePushSubscription_(payload.subscription, user) };
      case 'getPushConfig':
        return getPushConfig_();
      case 'sendExpiredPushAlerts':
        return sendExpiredPushAlerts_(payload.recordIds || []);
      default:
        throw new Error('Accion no soportada');
    }
}

function checkExpiredAndPush() {
  return sendExpiredPushAlerts_([]);
}

function getPushConfig_() {
  const native = ensureNativePushSetup_();
  const external = !!(getPushRelayUrl_() && getPushRelayToken_() && getPushPublicKey_());
  return {
    ok: true,
    publicKey: external ? getPushPublicKey_() : native.publicKey,
    relayReady: external || !!native.publicKey,
    backgroundReady: native.backgroundReady,
    transport: external ? 'relay' : 'native',
    setupError: native.error || ''
  };
}

function ensureNativePushSetup_(force) {
  const props = PropertiesService.getScriptProperties();
  let publicKey = props.getProperty('NATIVE_WEB_PUSH_PUBLIC_KEY') || '';
  let backgroundReady = false;
  try {
    if (!publicKey || !props.getProperty('NATIVE_WEB_PUSH_PRIVATE_KEY')) {
      const privateKey = pushRandomPrivateKey_();
      publicKey = pushBase64_(PiscinaPushCrypto.publicKey(privateKey));
      // Secrets are generated in Google and never written into the repository.
      props.setProperties({ NATIVE_WEB_PUSH_PRIVATE_KEY: pushBase64_(privateKey), NATIVE_WEB_PUSH_PUBLIC_KEY: publicKey });
    }
    const lastCheck = Number(props.getProperty('PISCINA_PUSH_TRIGGER_CHECKED') || 0);
    const retryDelay = props.getProperty('PISCINA_PUSH_TRIGGER_ID') ? 86400000 : 300000;
    if (force || !lastCheck || Date.now() - lastCheck > retryDelay) {
      props.setProperty('PISCINA_PUSH_TRIGGER_CHECKED', String(Date.now()));
      const id = installNotificationTrigger();
      props.setProperty('PISCINA_PUSH_TRIGGER_ID', id);
      props.setProperty('PISCINA_PUSH_TRIGGER_CHECKED', String(Date.now()));
    }
    backgroundReady = !!props.getProperty('PISCINA_PUSH_TRIGGER_ID');
    if (backgroundReady) props.setProperty('PISCINA_PUSH_SETUP_ERROR', '');
    return { publicKey, backgroundReady, error: backgroundReady ? '' : 'Google requiere autorizar las notificaciones. El propietario debe ejecutar activarNotificaciones en Apps Script y aceptar los permisos.' };
  } catch (error) {
    const message = 'Google requiere autorizar las notificaciones. El propietario debe ejecutar activarNotificaciones en Apps Script y aceptar los permisos.';
    props.setProperty('PISCINA_PUSH_SETUP_ERROR', String(error.message || error).slice(0, 500));
    return { publicKey, backgroundReady: false, error: message };
  }
}

// Optional recovery if Google requests permission for the new trigger scope.
// Normally login creates the keys and trigger automatically after deployment.
function activarNotificaciones() {
  const lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    setup_();
    const config = ensureNativePushSetup_(true);
    if (!config.backgroundReady) throw new Error(config.error);
    return { ok: true, backgroundReady: true };
  } finally { lock.releaseLock(); }
}

function getPushPublicKey_() {
  return PropertiesService.getScriptProperties().getProperty('WEB_PUSH_PUBLIC_KEY') || '';
}

function getPushRelayUrl_() {
  return PropertiesService.getScriptProperties().getProperty('WEB_PUSH_RELAY_URL') || '';
}

function getPushRelayToken_() {
  return PropertiesService.getScriptProperties().getProperty('WEB_PUSH_RELAY_TOKEN') || '';
}

function setup_() {
  if (SETUP_READY) return;
  const props = PropertiesService.getScriptProperties();
  const ss = SpreadsheetApp.getActive();
  if (props.getProperty('PISCINA_SETUP_SEEDED_V5') === 'true') {
    SETUP_READY = true;
    return;
  }
  ensureSheet_(ss, SHEETS.users, ['id', 'email', 'passwordHash', 'role', 'active', 'createdAt', 'lastLoginAt', 'token', 'tokenExpiresAt', 'activityCount', 'lastActivityAt']);
  ensureSheet_(ss, SHEETS.records, ['id', 'kidName', 'parentName', 'parentPhone', 'durationMinutes', 'price', 'startTime', 'endTime', 'isActive', 'createdAt', 'updatedAt', 'serviceId', 'serviceName', 'sectionId', 'sectionName', 'pushAlertedEndTime']);
  ensureSheet_(ss, SHEETS.services, ['id', 'name', 'durationMinutes', 'price', 'active', 'createdAt', 'updatedAt']);
  ensureSheet_(ss, SHEETS.sections, ['id', 'name', 'active', 'passwordHash', 'createdAt', 'updatedAt']);
  ensureSheet_(ss, SHEETS.settings, ['key', 'value', 'updatedAt']);
  ensureSheet_(ss, SHEETS.pushSubscriptions, ['endpoint', 'subscriptionJson', 'userId', 'createdAt', 'updatedAt', 'active']);
  ensureSheet_(ss, SHEETS.sessions, ['tokenHash', 'userId', 'expiresAt', 'passwordVersion']);
  if (props.getProperty('PISCINA_SETUP_SEEDED_V4') !== 'true') seedDefaults_();
  props.setProperty('PISCINA_SETUP_SEEDED_V5', 'true');
  SETUP_READY = true;
}

function ensureSheet_(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  if (sheet.getLastRow() === 0) sheet.appendRow(headers);

  const current = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
  const needsHeaders = headers.some((h, i) => current[i] !== h);
  if (needsHeaders) sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  return sheet;
}

function seedDefaults_() {
  if (getServices_().length === 0) {
    [
      { id: 'svc_15', name: '15 Minutos', durationMinutes: 15, price: 5000, active: true },
      { id: 'svc_30', name: '30 Minutos', durationMinutes: 30, price: 8000, active: true },
      { id: 'svc_60', name: '1 Hora', durationMinutes: 60, price: 15000, active: true }
    ].forEach(service => saveService_(service));
  }
  const settings = getSettings_();
  if (!settings.appName) saveSettings_({ appName: 'PISCINA DE PELOTAS' });
  if (getSections_().length === 0) {
    saveSection_({ id: 'game_pool', name: 'Piscina de pelotas', active: true });
  }
}

function touchUser_(user) {
  user.activityCount = Number(user.activityCount || 0) + 1;
  user.lastActivityAt = Date.now();
  writeRow_(SHEETS.users, user._row, user);
}

function parsePayload_(e) {
  if (!e || !e.postData || !e.postData.contents) return {};
  try {
    return JSON.parse(e.postData.contents);
  } catch (err) {
    return {};
  }
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function rows_(sheetName) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(sheetName);
  const values = sheet.getDataRange().getValues();
  const headers = values.shift();
  return values.map((row, index) => {
    const item = { _row: index + 2 };
    headers.forEach((h, i) => item[h] = row[i]);
    return item;
  }).filter(item => Object.keys(item).some(key => key !== '_row' && item[key] !== ''));
}

function hasUsers_() {
  const sheet = SpreadsheetApp.getActive().getSheetByName(SHEETS.users);
  return sheet && sheet.getLastRow() > 1;
}

function writeRow_(sheetName, rowNumber, obj) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(sheetName);
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  sheet.getRange(rowNumber, 1, 1, headers.length).setValues([headers.map(h => obj[h] === undefined ? '' : obj[h])]);
}

function appendObj_(sheetName, obj) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(sheetName);
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  sheet.appendRow(headers.map(h => obj[h] === undefined ? '' : obj[h]));
}

function login_(payload) {
  const email = String(payload.email || '').trim().toLowerCase();
  const password = String(payload.password || '');
  if (!email || !password) throw new Error('Correo y contrasena son requeridos');

  const users = getUsers_();
  if (users.length === 0) {
    const now = Date.now();
    const firstAdmin = {
      id: uid_('usr'),
      email,
      passwordHash: hash_(password),
      role: 'admin',
      active: true,
      createdAt: now,
      lastLoginAt: now,
      token: token_(),
      tokenExpiresAt: now + SESSION_HOURS * 60 * 60 * 1000,
      activityCount: 1,
      lastActivityAt: now
    };
    appendObj_(SHEETS.users, firstAdmin);
    return { ok: true, needsSetup: false, token: issueSession_(firstAdmin), user: publicUser_(firstAdmin) };
  }

  const user = users.find(u => String(u.email).toLowerCase() === email);
  if (!user || !user.active || user.passwordHash !== hash_(password)) throw new Error('Credenciales invalidas');

  user.lastLoginAt = Date.now();
  user.activityCount = Number(user.activityCount || 0) + 1;
  user.lastActivityAt = Date.now();
  writeRow_(SHEETS.users, user._row, user);
  return { ok: true, needsSetup: false, token: issueSession_(user), user: publicUser_(user) };
}

function requireAuth_(token) {
  const users = getUsers_();
  const session = token ? rows_(SHEETS.sessions).find(s => s.tokenHash === hash_(String(token)) && Number(s.expiresAt) > Date.now()) : null;
  const user = session
    ? users.find(u => u.id === session.userId && hash_(String(u.passwordHash)) === session.passwordVersion)
    : users.find(u => token && u.token === token && Number(u.tokenExpiresAt) > Date.now());
  if (!user || !user.active) {
    const error = new Error('Sesión no válida. Ingresa de nuevo.');
    error.code = 'AUTH_REQUIRED';
    throw error;
  }
  return user;
}

function issueSession_(user) {
  const token = token_();
  const sheet = SpreadsheetApp.getActive().getSheetByName(SHEETS.sessions);
  const sessions = rows_(SHEETS.sessions);
  const expired = sessions.filter(s => Number(s.expiresAt) <= Date.now()).sort((a, b) => b._row - a._row);
  expired.forEach(s => sheet.deleteRow(s._row));
  appendObj_(SHEETS.sessions, { tokenHash: hash_(token), userId: user.id, expiresAt: Date.now() + SESSION_HOURS * 3600000, passwordVersion: hash_(String(user.passwordHash)) });
  return token;
}

function revokeSession_(token) {
  const session = rows_(SHEETS.sessions).find(s => s.tokenHash === hash_(String(token)));
  if (session) SpreadsheetApp.getActive().getSheetByName(SHEETS.sessions).deleteRow(session._row);
  const legacy = getUsers_().find(u => u.token === token);
  if (legacy) { legacy.token = ''; legacy.tokenExpiresAt = ''; writeRow_(SHEETS.users, legacy._row, legacy); }
}

function requireAdmin_(user) {
  if (!canManage_(user)) throw new Error('Solo Walter puede editar o eliminar esta información');
}

function getUsers_() {
  return rows_(SHEETS.users).map(u => ({ ...u, active: u.active === true || u.active === 'TRUE' || u.active === 'true' }));
}

function publicUser_(u) {
  return { id: u.id, email: u.email, role: u.role, canManage: canManage_(u), active: !!u.active, createdAt: Number(u.createdAt || 0), lastLoginAt: Number(u.lastLoginAt || 0), activityCount: Number(u.activityCount || 0), lastActivityAt: Number(u.lastActivityAt || 0) };
}

function getSettings_() {
  const settings = {};
  rows_(SHEETS.settings).forEach(row => {
    if (row.key) settings[row.key] = row.value;
  });
  return { appName: settings.appName || 'PISCINA DE PELOTAS' };
}

function saveSettings_(input) {
  const appName = String(input.appName || '').trim().slice(0, 48);
  if (!appName) throw new Error('Nombre de app requerido');
  upsertSetting_('appName', appName);
  return getSettings_();
}

function upsertSetting_(key, value) {
  const row = rows_(SHEETS.settings).find(item => item.key === key);
  const entry = { key, value, updatedAt: Date.now() };
  if (row) writeRow_(SHEETS.settings, row._row, entry);
  else appendObj_(SHEETS.settings, entry);
}

function getServices_() {
  return rows_(SHEETS.services).map(service => ({
    id: service.id,
    name: service.name,
    durationMinutes: Number(service.durationMinutes || 0),
    price: Number(service.price || 0),
    active: service.active === true || service.active === 'TRUE' || service.active === 'true',
    createdAt: Number(service.createdAt || 0),
    updatedAt: Number(service.updatedAt || 0)
  })).filter(service => service.id && service.durationMinutes > 0);
}

function getServicesAfterSave_(input) {
  saveService_(input);
  return getServices_();
}

function saveService_(input) {
  const now = Date.now();
  const id = String(input.id || uid_('svc'));
  const service = {
    id,
    name: String(input.name || '').trim(),
    durationMinutes: Number(input.durationMinutes || 0),
    price: Number(input.price || 0),
    active: input.active === undefined ? true : !!input.active,
    createdAt: Number(input.createdAt || now),
    updatedAt: now
  };
  if (!service.name) throw new Error('Nombre de tarifa requerido');
  if (service.durationMinutes <= 0) throw new Error('Duracion invalida');
  if (service.price < 0) throw new Error('Precio invalido');

  const existing = rows_(SHEETS.services).find(item => item.id === id);
  if (existing) {
    service.createdAt = Number(existing.createdAt || service.createdAt);
    writeRow_(SHEETS.services, existing._row, service);
  } else {
    appendObj_(SHEETS.services, service);
  }
  return service;
}

function deleteService_(id) {
  const service = rows_(SHEETS.services).find(item => item.id === id);
  if (!service) throw new Error('Tarifa no encontrada');
  SpreadsheetApp.getActive().getSheetByName(SHEETS.services).deleteRow(service._row);
  return id;
}

function getSections_() {
  return rows_(SHEETS.sections).map(section => ({
    id: section.id,
    name: section.name,
    active: section.active === true || section.active === 'TRUE' || section.active === 'true',
    hasPassword: !!section.passwordHash,
    createdAt: Number(section.createdAt || 0),
    updatedAt: Number(section.updatedAt || 0)
  })).filter(section => section.id && section.name).slice(0, 5);
}

function getSectionById_(id) {
  return rows_(SHEETS.sections).find(section => section.id === id);
}

function getDefaultSection_() {
  return getSections_().find(section => section.active) || null;
}

function getSectionsAfterSave_(input) {
  saveSection_(input);
  return getSections_();
}

function saveSection_(input) {
  const now = Date.now();
  const existing = input.id ? getSectionById_(input.id) : null;
  if (!existing && getSections_().length >= 5) throw new Error('Maximo 5 secciones');
  const section = {
    id: String(input.id || uid_('game')),
    name: String(input.name || '').trim().slice(0, 36),
    active: input.active === undefined ? true : !!input.active,
    passwordHash: input.clearPassword === true ? '' : (input.password ? hash_(String(input.password)) : String(existing && existing.passwordHash || '')),
    createdAt: Number(existing && existing.createdAt || input.createdAt || now),
    updatedAt: now
  };
  if (!section.name) throw new Error('Nombre de seccion requerido');
  if (existing) writeRow_(SHEETS.sections, existing._row, section);
  else appendObj_(SHEETS.sections, section);
  return section;
}

function deleteSection_(id) {
  // Keep historic records and their sectionName; only remove the game itself.
  const section = getSectionById_(id);
  if (!section) throw new Error('Seccion no encontrada');
  SpreadsheetApp.getActive().getSheetByName(SHEETS.sections).deleteRow(section._row);
  return id;
}

function verifySectionPassword_(id, password) {
  const section = getSectionById_(id);
  if (!section) throw new Error('Seccion no encontrada');
  const hash = String(section.passwordHash || '');
  if (!hash) return true;
  return hash === hash_(String(password || ''));
}

function createUser_(input) {
  const email = String(input && input.email || '').trim().toLowerCase();
  const password = String(input && input.password || '');
  const role = input && input.role === 'admin' ? 'admin' : 'user';
  if (!email || !password) throw new Error('Correo y contrasena son requeridos');
  if (getUsers_().some(u => String(u.email).toLowerCase() === email)) throw new Error('El usuario ya existe');

  const user = { id: uid_('usr'), email, passwordHash: hash_(password), role, active: true, createdAt: Date.now(), lastLoginAt: '', token: '', tokenExpiresAt: '', activityCount: 0, lastActivityAt: '' };
  appendObj_(SHEETS.users, user);
  return getUsers_().find(u => u.id === user.id) || user;
}

function setUserAccess_(id, active) {
  const user = getUsers_().find(u => u.id === id);
  if (!user) throw new Error('Usuario no encontrado');
  if (String(user.id) === ownerId_() && active === false) throw new Error('No puedes desactivar el admin principal');
  user.active = !!active;
  if (!user.active) {
    revokeUserSessions_(id);
    user.token = '';
    user.tokenExpiresAt = '';
  }
  writeRow_(SHEETS.users, user._row, user);
  return user;
}

function updateUser_(input) {
  const users = getUsers_();
  const user = users.find(item => item.id === input.id);
  if (!user) throw new Error('Usuario no encontrado');
  const email = String(input.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Correo inválido');
  if (users.some(item => item.id !== user.id && String(item.email).toLowerCase() === email)) throw new Error('El correo ya está registrado');
  user.email = email;
  writeRow_(SHEETS.users, user._row, user);
  return user;
}

function deleteUser_(id, currentUser) {
  const user = getUsers_().find(u => u.id === id);
  if (!user) throw new Error('Usuario no encontrado');
  if (user.id === currentUser.id) throw new Error('No puedes eliminar tu propia sesion');
  if (String(user.id) === ownerId_()) throw new Error('No puedes eliminar a Walter');
  SpreadsheetApp.getActive().getSheetByName(SHEETS.users).deleteRow(user._row);
  return id;
}

function resetUserPassword_(id, currentUser, requestedPassword) {
  const user = getUsers_().find(u => u.id === id);
  if (!user) throw new Error('Usuario no encontrado');
  if (user.id === currentUser.id) throw new Error('Usa cambiar clave para tu propia cuenta');
  if (String(user.id) === ownerId_()) throw new Error('Usa cambiar clave para Walter');
  const tempPassword = normalizeTempPassword_(requestedPassword) || tempPassword_();
  user.passwordHash = hash_(tempPassword);
  revokeUserSessions_(id);
  user.token = '';
  user.tokenExpiresAt = '';
  writeRow_(SHEETS.users, user._row, user);
  return { ok: true, user: publicUser_(user), tempPassword };
}

function changeOwnPassword_(user, currentPassword, newPassword) {
  const current = String(currentPassword || '');
  const next = String(newPassword || '');
  if (!current || !next) throw new Error('Clave actual y clave nueva son requeridas');
  if (next.length < 4) throw new Error('La clave nueva debe tener minimo 4 caracteres');
  const freshUser = getUsers_().find(u => u.id === user.id);
  if (!freshUser || freshUser.passwordHash !== hash_(current)) throw new Error('La clave actual no coincide');
  freshUser.passwordHash = hash_(next);
  revokeUserSessions_(user.id);
  freshUser.token = '';
  freshUser.tokenExpiresAt = '';
  writeRow_(SHEETS.users, freshUser._row, freshUser);
  return freshUser;
}

function publicRecord_(r) {
  return {
    id: r.id,
    kidName: r.kidName,
    parentName: r.parentName,
    parentPhone: String(r.parentPhone || ''),
    durationMinutes: Number(r.durationMinutes || 0),
    price: Number(r.price || 0),
    startTime: Number(r.startTime || 0),
    endTime: Number(r.endTime || 0),
    isActive: r.isActive === true || r.isActive === 'TRUE' || r.isActive === 'true',
    createdAt: Number(r.createdAt || 0),
    updatedAt: Number(r.updatedAt || 0),
    serviceId: r.serviceId || '',
    serviceName: r.serviceName || '',
    sectionId: r.sectionId || 'game_pool',
    sectionName: r.sectionName || 'Piscina de pelotas'
  };
}

function getRecords_() {
  return rows_(SHEETS.records).map(publicRecord_);
}

function findRecord_(id) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(SHEETS.records);
  const count = sheet.getLastRow() - 1;
  if (count <= 0) return null;
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const column = headers.indexOf('id');
  if (column < 0) throw new Error('Estructura de registros inválida');
  const index = sheet.getRange(2, column + 1, count, 1).getValues().findIndex(row => String(row[0]) === String(id));
  if (index < 0) return null;
  const values = sheet.getRange(index + 2, 1, 1, headers.length).getValues()[0];
  const record = { _row: index + 2 };
  headers.forEach((header, i) => { record[header] = values[i]; });
  return record;
}

function createRecord_(input) {
  if (!input || typeof input !== 'object') throw new Error('Registro requerido');
  const existing = input.id && findRecord_(input.id);
  if (existing) return publicRecord_(existing);
  const now = Date.now();
  const service = input.serviceId ? getServices_().find(item => item.id === input.serviceId && item.active) : null;
  const section = input.sectionId ? getSections_().find(item => item.id === input.sectionId && item.active) : getDefaultSection_();
  if (!section || !section.active) throw new Error('Seccion no valida');
  if (!service) throw new Error('Tarifa no válida o eliminada');
  const record = {
    id: input.id || uid_('rec'),
    kidName: String(input.kidName || '').trim(),
    parentName: String(input.parentName || '').trim(),
    parentPhone: String(input.parentPhone || '').trim(),
    durationMinutes: service ? service.durationMinutes : Number(input.durationMinutes || 0),
    price: service ? service.price : Number(input.price || 0),
    startTime: Number(input.startTime || now),
    endTime: Number(input.endTime || now),
    isActive: true,
    createdAt: now,
    updatedAt: now,
    serviceId: service ? service.id : String(input.serviceId || ''),
    serviceName: service ? service.name : String(input.serviceName || '').trim(),
    sectionId: section ? section.id : 'game_pool',
    sectionName: section ? section.name : 'Piscina de pelotas'
  };
  record.endTime = record.startTime + (record.durationMinutes * 60 * 1000);
  validateRecord_(record);
  appendObj_(SHEETS.records, record);
  return record;
}

function updateRecord_(input) {
  const record = rows_(SHEETS.records).find(r => r.id === input.id);
  if (!record) throw new Error('Registro no encontrado');
  if (input.expectedUpdatedAt !== undefined && Number(input.expectedUpdatedAt) !== Number(record.updatedAt || 0)) {
    const error = new Error('Otro dispositivo modificó este registro. Ábrelo de nuevo para revisar los cambios antes de guardar.');
    error.code = 'CONFLICT';
    throw error;
  }
  ['kidName', 'parentName', 'parentPhone', 'durationMinutes', 'price', 'startTime', 'endTime', 'isActive'].forEach(key => {
    if (input[key] !== undefined) record[key] = input[key];
  });
  if (input.sectionId && input.sectionId !== record.sectionId) {
    const section = getSections_().find(item => item.id === input.sectionId && item.active);
    if (!section) throw new Error('Seccion no valida');
    record.sectionId = section.id;
    record.sectionName = section.name;
  }
  if (input.serviceId && input.serviceId !== record.serviceId) {
    const service = getServices_().find(item => item.id === input.serviceId && item.active);
    if (!service) throw new Error('Tarifa no valida');
    record.serviceId = service.id;
    record.serviceName = service.name;
    record.durationMinutes = service.durationMinutes;
    record.price = service.price;
    record.endTime = Number(record.startTime || Date.now()) + (service.durationMinutes * 60 * 1000);
  }
  record.updatedAt = Date.now();
  validateRecord_(record);
  writeRow_(SHEETS.records, record._row, record);
  return record;
}

function finishRecord_(id) {
  const record = rows_(SHEETS.records).find(r => r.id === id);
  if (!record) throw new Error('Registro no encontrado');
  record.isActive = false;
  record.updatedAt = Date.now();
  writeRow_(SHEETS.records, record._row, record);
  return record;
}

function finishRecordsBatch_(items) {
  if (!Array.isArray(items) || !items.length) return { succeeded: [], failed: [] };
  if (items.length > 100) throw new Error('El lote supera el máximo de 100 registros');

  {
    const sheet = SpreadsheetApp.getActive().getSheetByName(SHEETS.records);
    const values = sheet.getDataRange().getValues();
    const headers = values[0];
    const idCol = headers.indexOf('id');
    const activeCol = headers.indexOf('isActive');
    const updatedCol = headers.indexOf('updatedAt');
    if (idCol < 0 || activeCol < 0 || updatedCol < 0) throw new Error('Estructura de registros invalida');
    const rowById = {};
    for (let rowIndex = 1; rowIndex < values.length; rowIndex++) {
      const id = values[rowIndex][idCol];
      if (id) rowById[id] = rowIndex;
    }
    const succeeded = [];
    const failed = [];
    const now = Date.now();

    items.forEach(item => {
      const id = String(item && item.id || '');
      const rowIndex = rowById[id];
      if (!rowIndex) {
        failed.push({ id, error: 'Registro no encontrado' });
        return;
      }
      // La operación es idempotente: repetirla conserva el registro finalizado.
      values[rowIndex][activeCol] = false;
      values[rowIndex][updatedCol] = now;
      succeeded.push(id);
    });
    if (succeeded.length) {
      sheet.getRange(1, 1, values.length, headers.length).setValues(values);
    }
    return { succeeded, failed };
  }
}

function deleteRecord_(id) {
  const record = rows_(SHEETS.records).find(r => r.id === id);
  if (!record) throw new Error('Registro no encontrado');
  SpreadsheetApp.getActive().getSheetByName(SHEETS.records).deleteRow(record._row);
  return id;
}

function deleteRecordsBatch_(ids, confirmation) {
  if (confirmation !== 'ELIMINAR') throw new Error('Confirma el borrado escribiendo ELIMINAR');
  if (!Array.isArray(ids) || !ids.length || ids.length > 10000) throw new Error('Selecciona entre 1 y 10000 registros');
  const selected = new Set(ids.map(String));
  const sheet = SpreadsheetApp.getActive().getSheetByName(SHEETS.records);
  const values = sheet.getDataRange().getValues();
  const headers = values[0];
  const idCol = headers.indexOf('id');
  if (idCol < 0) throw new Error('Estructura de registros inválida');
  const deleted = [];
  const kept = values.slice(1).filter(row => {
    if (!selected.has(String(row[idCol]))) return true;
    deleted.push(String(row[idCol]));
    return false;
  });
  if (deleted.length) {
    // One write prevents a partially completed compaction from duplicating rows.
    if (kept.length) {
      const cleared = Array.from({ length: values.length - kept.length - 1 }, () => headers.map(() => ''));
      sheet.getRange(2, 1, values.length - 1, headers.length).setValues(kept.concat(cleared));
    } else sheet.getRange(2, 1, values.length - 1, headers.length).clearContent();
  }
  const deletedSet = new Set(deleted);
  return { deleted, missing: [...selected].filter(id => !deletedSet.has(id)) };
}

function validateRecord_(record) {
  if (!String(record.kidName || '').trim() || !String(record.parentName || '').trim() || !String(record.parentPhone || '').trim()) throw new Error('Nombre, responsable y teléfono son requeridos');
  ['durationMinutes', 'price', 'startTime', 'endTime'].forEach(key => {
    record[key] = Number(record[key]);
    if (!Number.isFinite(record[key])) throw new Error('Valor inválido: ' + key);
  });
  if (record.durationMinutes <= 0 || record.price < 0 || record.endTime <= record.startTime) throw new Error('Revisa duración, valor y fechas');
}

function revokeUserSessions_(id) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(SHEETS.sessions);
  rows_(SHEETS.sessions).filter(s => s.userId === id).sort((a, b) => b._row - a._row).forEach(s => sheet.deleteRow(s._row));
}

function removePushSubscription_(endpoint, user) {
  const row = rows_(SHEETS.pushSubscriptions).find(s => s.endpoint === endpoint && s.userId === user.id);
  if (row) { row.active = false; writeRow_(SHEETS.pushSubscriptions, row._row, row); }
}

function installNotificationTrigger() {
  const existing = ScriptApp.getProjectTriggers().find(t => t.getHandlerFunction() === 'checkExpiredAndPush');
  const trigger = existing || ScriptApp.newTrigger('checkExpiredAndPush').timeBased().everyMinutes(1).create();
  return trigger.getUniqueId();
}

function savePushSubscription_(subscription, user) {
  if (!subscription || !subscription.endpoint) throw new Error('Suscripcion push invalida');
  if (!/^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com|web\.push\.apple\.com)\//i.test(String(subscription.endpoint)) || !subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth) throw new Error('Proveedor push o claves inválidos');
  ensureSheet_(SpreadsheetApp.getActive(), SHEETS.pushSubscriptions, ['endpoint', 'subscriptionJson', 'userId', 'createdAt', 'updatedAt', 'active']);
  const now = Date.now();
  const endpoint = String(subscription.endpoint);
  const entry = {
    endpoint,
    subscriptionJson: JSON.stringify(subscription),
    userId: user.id,
    createdAt: now,
    updatedAt: now,
    active: true
  };
  const existing = rows_(SHEETS.pushSubscriptions).find(item => item.endpoint === endpoint);
  if (existing) {
    entry.createdAt = Number(existing.createdAt || now);
    writeRow_(SHEETS.pushSubscriptions, existing._row, entry);
  } else {
    appendObj_(SHEETS.pushSubscriptions, entry);
  }
  return { endpoint, active: true };
}

function sendExpiredPushAlerts_(recordIds) {
  const lock = LockService.getScriptLock();
  const props = PropertiesService.getScriptProperties();
  let expired;
  let subscriptions;
  const lease = String(Date.now() + 90000);
  lock.waitLock(5000);
  try {
    setup_();
    if (Number(props.getProperty('PISCINA_PUSH_INFLIGHT') || 0) > Date.now()) return { ok: true, sent: 0, relayReady: true, reason: 'envío en curso' };
    expired = getPushEligibleExpiredRecords_(recordIds || []);
    if (!expired.length) return { ok: true, sent: 0, reason: 'sin vencidos nuevos' };
    subscriptions = getActivePushSubscriptions_();
    if (!subscriptions.length) return { ok: true, sent: 0, pending: expired.length, relayReady: false, reason: 'sin suscripciones push' };
    props.setProperty('PISCINA_PUSH_INFLIGHT', lease);
  } finally { lock.releaseLock(); }
  const payload = {
    title: expired.length === 1 ? 'Tiempo terminado' : 'Tiempos terminados',
    body: buildExpiredPushBody_(expired),
    tag: 'piscina-alert-' + expired.map(record => record.id).join('-').slice(0, 80),
    url: './index.html'
  };

  let result;
  // Outbound push traffic never holds the lock used by child registrations.
  try {
    result = getPushRelayUrl_() && getPushRelayToken_()
      ? deliverPushThroughRelay_(subscriptions, payload)
      : deliverNativePush_(subscriptions, payload);
    return { ok: true, sent: result.sent || 0, failed: result.failed || 0, pending: expired.length, relayReady: result.ok };
  } finally {
    lock.waitLock(5000);
    try {
      if (result && result.ok) rememberPushedRecords_(expired);
      const expiredEndpoints = new Set(result && result.expired || []);
      if (expiredEndpoints.size) rows_(SHEETS.pushSubscriptions).filter(row => expiredEndpoints.has(row.endpoint)).forEach(row => { row.active = false; writeRow_(SHEETS.pushSubscriptions, row._row, row); });
      if (props.getProperty('PISCINA_PUSH_INFLIGHT') === lease) props.setProperty('PISCINA_PUSH_INFLIGHT', '0');
    } finally { lock.releaseLock(); }
  }
}

function getPushEligibleExpiredRecords_(recordIds) {
  const now = Date.now();
  const selected = (recordIds || []).filter(Boolean).map(String);
  const selectedSet = selected.length ? selected.reduce((acc, id) => (acc[id] = true, acc), {}) : null;
  return rows_(SHEETS.records).filter(record => {
    if (!(record.isActive === true || record.isActive === 'TRUE' || record.isActive === 'true') || Number(record.endTime || 0) > now) return false;
    if (selectedSet && !selectedSet[record.id]) return false;
    return Number(record.pushAlertedEndTime || 0) !== Number(record.endTime);
  }).map(publicRecord_);
}

function getActivePushSubscriptions_() {
  ensureSheet_(SpreadsheetApp.getActive(), SHEETS.pushSubscriptions, ['endpoint', 'subscriptionJson', 'userId', 'createdAt', 'updatedAt', 'active']);
  const activeUsers = new Set(getUsers_().filter(user => user.active).map(user => user.id));
  return rows_(SHEETS.pushSubscriptions)
    .filter(row => activeUsers.has(row.userId) && (row.active === true || row.active === 'TRUE' || row.active === 'true'))
    .map(row => {
      try {
        return JSON.parse(row.subscriptionJson || '{}');
      } catch (error) {
        return null;
      }
    })
    .filter(Boolean);
}

function buildExpiredPushBody_(records) {
  const names = records.slice(0, 3).map(record => record.kidName || 'Cliente').join(', ');
  const extra = records.length > 3 ? ' y ' + (records.length - 3) + ' mas' : '';
  return names + extra + (records.length === 1 ? ' ya finalizo su tiempo.' : ' ya finalizaron su tiempo.');
}

function deliverPushThroughRelay_(subscriptions, payload) {
  const relayUrl = getPushRelayUrl_();
  const relayToken = getPushRelayToken_();
  if (!relayUrl) return { ok: false, sent: 0, failed: 0, reason: 'relay no configurado' };
  const response = UrlFetchApp.fetch(relayUrl, {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: relayToken ? { Authorization: 'Bearer ' + relayToken } : {},
    payload: JSON.stringify({ subscriptions, notification: payload })
  });
  const code = response.getResponseCode();
  let body = {};
  try {
    body = JSON.parse(response.getContentText() || '{}');
  } catch (error) {}
  return {
    ok: code >= 200 && code < 300 && typeof body.sent === 'number' && Number(body.failed || 0) === 0 && body.sent + (body.expired || []).length >= subscriptions.length,
    sent: Number(body.sent || 0),
    failed: Number(body.failed || 0),
    expired: body.expired || [],
    status: code
  };
}

function pushRandomBytes_(length) {
  const bytes = [];
  while (bytes.length < length) {
    // Utilities.getUuid is Java UUID.randomUUID (a cryptographically strong PRNG).
    // Hash three independent UUIDs to remove their fixed version/variant bits.
    const entropy = Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid();
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, entropy).forEach(b => bytes.push(b & 255));
  }
  return new Uint8Array(bytes.slice(0, length));
}

function pushRandomPrivateKey_() {
  for (let attempt = 0; attempt < 16; attempt++) {
    const key = pushRandomBytes_(32);
    if (PiscinaPushCrypto.isValidPrivateKey(key)) return key;
  }
  throw new Error('No se pudo generar la clave de notificaciones');
}

function pushBytes_(value) {
  return new Uint8Array(Utilities.newBlob(String(value)).getBytes().map(b => b & 255));
}

function pushSignedBytes_(bytes) {
  return Array.from(bytes, b => b > 127 ? b - 256 : b);
}

function pushBase64_(bytes) {
  return Utilities.base64EncodeWebSafe(pushSignedBytes_(bytes)).replace(/=+$/, '');
}

function pushDecode_(value) {
  return new Uint8Array(Utilities.base64DecodeWebSafe(String(value)).map(b => b & 255));
}

function pushConcat_() {
  const parts = Array.from(arguments);
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  parts.forEach(part => { result.set(part, offset); offset += part.length; });
  return result;
}

function nativePushRequest_(subscription, payload, keys, jwtByOrigin) {
  const endpoint = String(subscription.endpoint || '');
  if (!/^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com|web\.push\.apple\.com)\//i.test(endpoint)) throw invalidPushSubscription_('Proveedor push inválido');
  let clientPublic;
  let auth;
  try { clientPublic = pushDecode_(subscription.keys.p256dh); auth = pushDecode_(subscription.keys.auth); }
  catch (error) { throw invalidPushSubscription_('Claves de suscripción inválidas'); }
  if (clientPublic.length !== 65 || clientPublic[0] !== 4 || auth.length !== 16) throw invalidPushSubscription_('Claves de suscripción inválidas');
  const ephemeral = pushRandomPrivateKey_();
  const serverPublic = PiscinaPushCrypto.publicKey(ephemeral);
  let shared;
  try { shared = PiscinaPushCrypto.sharedSecret(ephemeral, clientPublic); }
  catch (error) { throw invalidPushSubscription_('Clave pública del dispositivo inválida'); }
  const salt = pushRandomBytes_(16);
  const hmac = PiscinaPushCrypto.hmacSha256;
  const one = new Uint8Array([1]);
  // RFC 8291 section 3.4, then RFC 8188's single-record aes128gcm header.
  const prkKey = hmac(auth, shared);
  const info = pushConcat_(pushBytes_('WebPush: info\0'), clientPublic, serverPublic);
  const ikm = hmac(prkKey, pushConcat_(info, one));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, pushConcat_(pushBytes_('Content-Encoding: aes128gcm\0'), one)).slice(0, 16);
  const nonce = hmac(prk, pushConcat_(pushBytes_('Content-Encoding: nonce\0'), one)).slice(0, 12);
  const message = pushBytes_(JSON.stringify(payload));
  if (message.length > 3993) throw new Error('Notificación demasiado grande');
  const encrypted = PiscinaPushCrypto.encrypt(cek, nonce, pushConcat_(message, new Uint8Array([2])));
  const body = pushConcat_(salt, new Uint8Array([0, 0, 16, 0, 65]), serverPublic, encrypted);
  const audience = /^https:\/\/[^/]+/.exec(endpoint)[0];
  if (!jwtByOrigin[audience]) {
    const header = pushBase64_(pushBytes_(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = pushBase64_(pushBytes_(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 43200, sub: 'https://devnnex.github.io/PISCINA-DE-PELOTAS/' })));
    const unsigned = header + '.' + claims;
    jwtByOrigin[audience] = unsigned + '.' + pushBase64_(PiscinaPushCrypto.sign(pushBytes_(unsigned), pushDecode_(keys.privateKey)));
  }
  return {
    url: endpoint, method: 'post', muteHttpExceptions: true, followRedirects: false,
    contentType: 'application/octet-stream', payload: pushSignedBytes_(body),
    headers: { Authorization: 'vapid t=' + jwtByOrigin[audience] + ', k=' + keys.publicKey, 'Content-Encoding': 'aes128gcm', TTL: '300', Urgency: 'high' }
  };
}

function invalidPushSubscription_(message) {
  const error = new Error(message);
  error.code = 'INVALID_SUBSCRIPTION';
  return error;
}

function deliverNativePush_(subscriptions, payload) {
  const props = PropertiesService.getScriptProperties();
  const keys = { publicKey: props.getProperty('NATIVE_WEB_PUSH_PUBLIC_KEY'), privateKey: props.getProperty('NATIVE_WEB_PUSH_PRIVATE_KEY') };
  if (!keys.publicKey || !keys.privateKey) return { ok: false, sent: 0, failed: subscriptions.length, reason: 'Activación de notificaciones pendiente' };
  const jwtByOrigin = {};
  let sent = 0;
  let failed = 0;
  const expired = [];
  for (let offset = 0; offset < subscriptions.length; offset += 20) {
    const endpoints = [];
    const requests = [];
    subscriptions.slice(offset, offset + 20).forEach(subscription => {
      try { requests.push(nativePushRequest_(subscription, payload, keys, jwtByOrigin)); endpoints.push(subscription.endpoint); }
      catch (error) { if (error.code === 'INVALID_SUBSCRIPTION') expired.push(subscription.endpoint); else failed++; }
    });
    if (!requests.length) continue;
    try {
      const responses = UrlFetchApp.fetchAll(requests);
      responses.forEach((response, index) => {
        const status = response.getResponseCode();
        if (status >= 200 && status < 300) sent++;
        else if (status === 404 || status === 410) expired.push(endpoints[index]);
        else failed++;
      });
    } catch (error) { failed += requests.length; }
  }
  return { ok: failed === 0, sent, failed, expired };
}

function rememberPushedRecords_(records) {
  const sent = {};
  records.forEach(record => { sent[record.id] = Number(record.endTime); });
  const sheet = SpreadsheetApp.getActive().getSheetByName(SHEETS.records);
  const values = sheet.getDataRange().getValues();
  const column = values[0].indexOf('pushAlertedEndTime');
  const idColumn = values[0].indexOf('id');
  if (column < 0 || values.length <= 1) return;
  const markers = values.slice(1).map(row => [sent[row[idColumn]] || row[column] || '']);
  sheet.getRange(2, column + 1, markers.length, 1).setValues(markers);
}

function hash_(value) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, value);
  return bytes.map(b => ('0' + (b & 0xFF).toString(16)).slice(-2)).join('');
}

function uid_(prefix) {
  return prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
}

function token_() {
  return Utilities.getUuid() + Utilities.getUuid();
}

function tempPassword_() {
  const digits = [];
  while (digits.length < 3) {
    const digit = Math.floor(Math.random() * 10);
    if (digits.indexOf(digit) === -1) digits.push(digit);
  }
  return 'Sansil' + digits.join('');
}

function normalizeTempPassword_(value) {
  const password = String(value || '').trim();
  if (!/^Sansil(\d)(\d)(\d)$/.test(password)) return '';
  const digits = password.slice(-3).split('');
  if (digits[0] === digits[1] || digits[0] === digits[2] || digits[1] === digits[2]) return '';
  return password;
}

// BEGIN GENERATED WEB PUSH CRYPTO
// Bundled from tools/apps-script-push-crypto.mjs. Rebuild: npm run build:push
/*
@noble/curves
The MIT License (MIT)

Copyright (c) 2022 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

@noble/ciphers
The MIT License (MIT)

Copyright (c) 2022 Paul Miller (https://paulmillr.com)
Copyright (c) 2016 Thomas Pornin <pornin@bolet.org>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

@noble/hashes
The MIT License (MIT)

Copyright (c) 2022 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
*/
var PiscinaPushCrypto=(()=>{var Zt=Object.defineProperty;var Jn=Object.getOwnPropertyDescriptor;var tr=Object.getOwnPropertyNames;var er=Object.prototype.hasOwnProperty;var nr=(t,e,r)=>e in t?Zt(t,e,{enumerable:!0,configurable:!0,writable:!0,value:r}):t[e]=r;var rr=(t,e)=>{for(var r in e)Zt(t,r,{get:e[r],enumerable:!0})},or=(t,e,r,n)=>{if(e&&typeof e=="object"||typeof e=="function")for(let o of tr(e))!er.call(t,o)&&o!==r&&Zt(t,o,{get:()=>e[o],enumerable:!(n=Jn(e,o))||n.enumerable});return t};var sr=t=>or(Zt({},"__esModule",{value:!0}),t);var w=(t,e,r)=>nr(t,typeof e!="symbol"?e+"":e,r);var so={};rr(so,{encrypt:()=>oo,hmacSha256:()=>ro,isValidPrivateKey:()=>Jr,publicKey:()=>to,sharedSecret:()=>eo,sign:()=>no});var ir=t=>t/2**32|0,fr=t=>t>>>0;function Qe(t,e,r,n){let o=ir(r),s=fr(r);t.setUint32(e,n?s:o,n),t.setUint32(e+4,n?o:s,n)}function Kt(t){return t instanceof Uint8Array||ArrayBuffer.isView(t)&&t.constructor.name==="Uint8Array"&&"BYTES_PER_ELEMENT"in t&&t.BYTES_PER_ELEMENT===1}var ye=t=>t?`"${t}" `:"";function nt(t,e=""){if(typeof t!="number")throw new TypeError(ye(e)+"expected number, got "+typeof t);if(!Number.isSafeInteger(t)||t<0)throw new RangeError(ye(e)+"expected integer >= 0, got "+t);return t}function Q(t,e,r=""){if(Kt(t)&&(e===void 0||t.length===e))return t;e!==void 0&&nt(e,"length");let n=Kt(t),o=e!==void 0?` of length ${e}`:"",s=n?`length=${t.length}`:`type=${typeof t}`,f=ye(r)+"expected Uint8Array"+o+", got "+s;throw n?new RangeError(f):new TypeError(f)}function $t(t){if(typeof t!="function"||typeof t.create!="function")throw new TypeError("expected hash wrapped by utils.createHasher");if(nt(t.outputLen),nt(t.blockLen),t.outputLen<1||t.blockLen<1)throw new Error("hash blockLen / outputLen must be >= 1")}var cr=(t,e)=>{if(t===null||typeof t!="object"||Array.isArray(t))throw new TypeError((e==="object"?"":`"${e}" `)+"expected object, got type="+typeof t)},Je=(t,e)=>{cr(t,e);let r=Object.getPrototypeOf(t);if(r!==Object.prototype&&r!==null)throw new TypeError(`"${e}" expected plain object`);if(Object.hasOwn(t,"__proto__"))throw new TypeError(`"${e}.__proto__" is not allowed`)};function St(t,e=!0){if(t.destroyed)throw new Error("hash was destroyed");if(e&&t.finished)throw new Error("digest() was already called")}function Wt(t,e){Q(t,void 0,"output");let r=e.outputLen;if(!(t.length>=r))throw new RangeError('"output" expected length >= '+r)}function Ht(...t){for(let e=0;e<t.length;e++)t[e].fill(0)}function Yt(t){return new DataView(t.buffer,t.byteOffset,t.byteLength)}function V(t,e){return t<<32-e|t>>>e}var en=typeof Uint8Array.from([]).toHex=="function"&&typeof Uint8Array.fromHex=="function",ar=Array.from({length:256},(t,e)=>e.toString(16).padStart(2,"0"));function Vt(t){if(Q(t),en)return t.toHex();let e="";for(let r=0;r<t.length;r++)e+=ar[t[r]];return e}function tn(t){return t>=48&&t<=57?t-48:t>=65&&t<=70?t-55:t>=97&&t<=102?t-87:void 0}function me(t){if(typeof t!="string")throw new TypeError("hex string expected, got "+typeof t);if(en)try{return Uint8Array.fromHex(t)}catch(o){throw o instanceof SyntaxError?new RangeError(o.message):o}let e=t.length,r=e/2;if(e%2)throw new RangeError("hex string expected, got unpadded hex of length "+e);let n=new Uint8Array(r);for(let o=0,s=0;o<r;o++,s+=2){let f=tn(t.charCodeAt(s)),c=tn(t.charCodeAt(s+1));if(f===void 0||c===void 0){let i=t[s]+t[s+1];throw new RangeError('hex string expected, got non-hex character "'+i+'" at index '+s)}n[o]=f*16+c}return n}function nn(...t){let e=0;for(let n=0;n<t.length;n++){let o=t[n];Q(o),e+=o.length}let r=new Uint8Array(e);for(let n=0,o=0;n<t.length;n++){let s=t[n];r.set(s,o),o+=s.length}return r}function ur(t,e,r="opts"){return Je(t,"defaults"),e!==void 0&&Je(e,r),Object.assign(Object.create(null),t,e)}function rn(t,e={}){if(typeof t!="function")throw new TypeError('"hashCons" expected function, got type='+typeof t);e=ur({},e,"info");let r=(o,s)=>t(s).update(o).digest(),n=t(void 0);return r.outputLen=n.outputLen,r.blockLen=n.blockLen,r.canXOF=n.canXOF,r.create=o=>t(o),Object.assign(r,e),Object.freeze(r)}function on(t=32){nt(t,"bytesLength");let e=typeof globalThis=="object"?globalThis.crypto:null;if(typeof e?.getRandomValues!="function")throw new Error("crypto.getRandomValues must be defined");if(t>65536)throw new RangeError(`"bytesLength" expected <= 65536, got ${t}`);return e.getRandomValues(new Uint8Array(t))}var sn=t=>({oid:Uint8Array.from([6,9,96,134,72,1,101,3,4,2,t])});function fn(t,e,r){return t&e^~t&r}function cn(t,e,r){return t&e^t&r^e&r}var Gt=class{constructor(e,r,n,o){w(this,"blockLen");w(this,"outputLen");w(this,"canXOF",!1);w(this,"padOffset");w(this,"isLE");w(this,"buffer");w(this,"view");w(this,"finished",!1);w(this,"length",0);w(this,"pos",0);w(this,"destroyed",!1);this.blockLen=e,this.outputLen=r,this.padOffset=n,this.isLE=o,this.buffer=new Uint8Array(e),this.view=Yt(this.buffer)}update(e){St(this),Q(e);let{view:r,buffer:n,blockLen:o}=this,s=e.length,f=!1;for(let c=0;c<s;){let i=Math.min(o-this.pos,s-c);if(i===o){let a=Yt(e);for(;o<=s-c;c+=o)this.process(a,c);f=!0;continue}n.set(c===0&&i===s?e:e.subarray(c,c+i),this.pos),this.pos+=i,c+=i,this.pos===o&&(this.process(r,0),this.pos=0,f=!0)}return this.length+=e.length,f&&this.roundClean(),this}digestInto(e){St(this),Wt(e,this),this.finished=!0;let{buffer:r,view:n,blockLen:o,isLE:s}=this,{pos:f}=this;r[f++]=128,r.fill(0,f),this.padOffset>o-f&&(this.process(n,0),r.fill(0)),Qe(n,o-8,this.length*8,s),this.process(n,0),this.roundClean();let c=e===r?n:Yt(e),i=this.outputLen,a=i/4,u=this.get();if(i%4||a>u.length)throw new Error("invalid outputLen");for(let d=0;d<a;d++)c.setUint32(4*d,u[d],s)}digest(){let{buffer:e,outputLen:r}=this;this.digestInto(e);let n=e.slice(0,r);return this.destroy(),n}_cloneIntoMeta(e){let{buffer:r,length:n,finished:o,destroyed:s,pos:f}=this;return e.destroyed=s,e.finished=o,e.length=n,e.pos=f,f&&e.buffer.set(r),e}clone(){return this._cloneInto()}},an=Uint32Array.from([1779033703,3144134277,1013904242,2773480762,1359893119,2600822924,528734635,1541459225]);var lr=Uint32Array.from([1116352408,1899447441,3049323471,3921009573,961987163,1508970993,2453635748,2870763221,3624381080,310598401,607225278,1426881987,1925078388,2162078206,2614888103,3248222580,3835390401,4022224774,264347078,604807628,770255983,1249150122,1555081692,1996064986,2554220882,2821834349,2952996808,3210313671,3336571891,3584528711,113926993,338241895,666307205,773529912,1294757372,1396182291,1695183700,1986661051,2177026350,2456956037,2730485921,2820302411,3259730800,3345764771,3516065817,3600352804,4094571909,275423344,430227734,506948616,659060556,883997877,958139571,1322822218,1537002063,1747873779,1955562222,2024104815,2227730452,2361852424,2428436474,2756734187,3204031479,3329325298]),at=new Uint32Array(64),Ee=class extends Gt{constructor(r,n){super(64,r,8,!1);w(this,"A",0);w(this,"B",0);w(this,"C",0);w(this,"D",0);w(this,"E",0);w(this,"F",0);w(this,"G",0);w(this,"H",0);this.A=n[0]|0,this.B=n[1]|0,this.C=n[2]|0,this.D=n[3]|0,this.E=n[4]|0,this.F=n[5]|0,this.G=n[6]|0,this.H=n[7]|0}get(){let{A:r,B:n,C:o,D:s,E:f,F:c,G:i,H:a}=this;return[r,n,o,s,f,c,i,a]}set(r,n,o,s,f,c,i,a){this.A=r|0,this.B=n|0,this.C=o|0,this.D=s|0,this.E=f|0,this.F=c|0,this.G=i|0,this.H=a|0}_cloneInto(r){return(r||(r=new this.constructor)).set(...this.get()),this._cloneIntoMeta(r)}process(r,n){for(let g=0;g<16;g++,n+=4)at[g]=r.getUint32(n,!1);for(let g=16;g<64;g++){let b=at[g-15],y=at[g-2],A=V(b,7)^V(b,18)^b>>>3,S=V(y,17)^V(y,19)^y>>>10;at[g]=S+at[g-7]+A+at[g-16]|0}let{A:o,B:s,C:f,D:c,E:i,F:a,G:u,H:d}=this;for(let g=0;g<64;g++){let b=V(i,6)^V(i,11)^V(i,25),y=d+b+fn(i,a,u)+lr[g]+at[g]|0,S=(V(o,2)^V(o,13)^V(o,22))+cn(o,s,f)|0;d=u,u=a,a=i,i=c+y|0,c=f,f=s,s=o,o=y+S|0}o=o+this.A|0,s=s+this.B|0,f=f+this.C|0,c=c+this.D|0,i=i+this.E|0,a=a+this.F|0,u=u+this.G|0,d=d+this.H|0,this.set(o,s,f,c,i,a,u,d)}roundClean(){Ht(at)}destroy(){this.destroyed=!0,this.set(0,0,0,0,0,0,0,0),Ht(this.buffer)}},Be=class extends Ee{constructor(){super(32,an)}};var Xt=rn(()=>new Be,sn(1));/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */function Jt(t,e,r=()=>{}){if(!Array.isArray(t))throw new TypeError(`"${e}" expected array, got type=${typeof t}`);for(let n=0;n<t.length;n++)r(t[n],`${e}[${n}]`);return t}var N=(t,e,r)=>Q(t,e,r),Se=nt;function ln(t,e=""){if(typeof t!="string"){let r=e&&`"${e}" `;throw new TypeError(r+"expected string, got type="+typeof t)}return t}function ut(t,e="object"){if(t===null||typeof t!="object"||Array.isArray(t))throw new TypeError(e==="object"?"expected valid options object":`"${e}" expected object, got type=${typeof t}`);return t}function wt(t,e){if(typeof t!="function")throw new TypeError(`"${e}" is invalid: expected function, got ${typeof t}`);return t}var ve=Vt,rt=(...t)=>nn(...t),te=t=>me(t),vt=Kt,ee=t=>on(t),Qt=BigInt(0),un=BigInt(1),dr=t=>t?`"${t}" `:"";function J(t,e=""){if(typeof t!="boolean")throw new TypeError(dr(e)+"expected boolean, got type="+typeof t);return t}function ne(t){if(typeof t=="bigint"){if(!lt(t))throw new RangeError("positive bigint expected, got "+t)}else Se(t);return t}function xt(t,e=""){if(typeof t!="number"){let r=e&&`"${e}" `;throw new TypeError(r+"expected number, got type="+typeof t)}if(!Number.isSafeInteger(t)){let r=e&&`"${e}" `;throw new RangeError(r+"expected safe integer, got "+t)}}function Ct(t){let e=ne(t).toString(16);return e.length&1?"0"+e:e}function dn(t){if(typeof t!="string")throw new TypeError("hex string expected, got "+typeof t);return t===""?Qt:BigInt("0x"+t)}function tt(t){return dn(Vt(t))}function Ae(t){return dn(Vt(hr(Q(t)).reverse()))}function re(t,e){if(nt(e),e===0)throw new Error("zero output length is invalid");t=ne(t);let r=e*2,n=t.toString(16);if(n.length>r)throw new RangeError("number is too large");return me(n.padStart(r,"0"))}function Te(t,e){return re(t,e).reverse()}function hr(t){return Uint8Array.from(N(t))}function lt(t){return typeof t=="bigint"&&Qt<=t}function Oe(t,e,r){return lt(t)&&lt(e)&&lt(r)&&e<=t&&t<r}function Re(t,e,r,n){if(!Oe(e,r,n))throw new RangeError("expected valid "+t+": "+r+" <= n < "+n+", got "+e)}function At(t){if(t<Qt)throw new Error("expected non-negative bigint, got "+t);return t===Qt?0:t.toString(2).length}var Ft=t=>(xt(t,"n"),(un<<BigInt(t))-un);function hn(t,e,r){if(nt(t,"hashLen"),nt(e,"qByteLen"),typeof r!="function")throw new TypeError("hmacFn must be a function");let n=S=>new Uint8Array(S),o=Uint8Array.of(),s=Uint8Array.of(0),f=Uint8Array.of(1),c=1e3,i=n(t),a=n(t),u=0,d=()=>{i.fill(1),a.fill(0),u=0},g=(...S)=>r(a,rt(i,...S)),b=(S=o)=>{a=g(s,S),i=g(),S.length!==0&&(a=g(f,S),i=g())},y=()=>{if(u++>=c)throw new Error("drbg: tried max amount of iterations");let S=0,R=[];for(;S<e;){i=g();let L=i.slice();R.push(L),S+=i.length}return rt(...R)};return(S,R)=>{d(),b(S);let L;for(;(L=R(y()))===void 0;)b();return d(),L}}function dt(t,e={},r={},n="object"){ut(t,n),ut(e,"fields"),ut(r,"optFields");function o(f,c,i){let a=n==="object"?`param "${String(f)}"`:`"${n}.${String(f)}"`,u=t[f];if(!Object.hasOwn(t,f)&&(i?u!==void 0:c!=="function"))throw new TypeError(`${a} is invalid: expected own property`);if(i&&u===void 0)return;let d=typeof u;if(d!==c||u===null)throw new TypeError(`${a} is invalid: expected ${c}, got ${d}`)}let s=(f,c)=>Object.entries(f).forEach(([i,a])=>o(i,a,c));s(e,!1),s(r,!0)}/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */var q=BigInt(0),I=BigInt(1),ht=BigInt(2),wn=BigInt(3),Le=BigInt(4),xn=BigInt(5),pr=BigInt(7),yn=BigInt(8),gr=BigInt(9),br=BigInt(15),mn=BigInt(16),wr=BigInt("0x10000000000000000");function $(t,e){if(e<=q)throw new Error("mod: expected positive modulus, got "+e);let r=t%e;return r>=q?r:e+r}function En(t,e,r){if(r<=I)throw new Error("pow: expected modulus > 1, got "+r);if(typeof e!="bigint")throw new TypeError("invalid exponent: expected bigint, got "+typeof e);if(e<q)throw new Error("invalid exponent, negatives unsupported");if(e===q)return I;if(e===I)return t;let n=t%r;if(n<q&&(n+=r),e<wr){let c=I;for(;e>q;)e&I&&(c=c*n%r),n=n*n%r,e>>=I;return c}let o=[];for(;e>q;)o.push(Number(e&br)),e>>=Le;let s=new Array(16);s[0]=I,s[1]=n;for(let c=2;c<16;c++)s[c]=s[c-1]*n%r;let f=s[o[o.length-1]];for(let c=o.length-2;c>=0;c--){f=f*f%r,f=f*f%r,f=f*f%r,f=f*f%r;let i=o[c];i!==0&&(f=f*s[i]%r)}return f}function pn(t,e){if(t===q)throw new Error("invert: expected non-zero number");if(e<=I)throw new Error("invert: expected modulus > 1, got "+e);let r=$(t,e),n=e,o=q,s=I;for(;r!==q;){let c=n/r,i=n-r*c,a=o-s*c;n=r,r=i,o=s,s=a}if(n!==I)throw new Error("invert: does not exist");return $(o,e)}function Bn(t,e){if(e<=I)throw new Error("invertCt: expected prime modulus > 1, got "+e);let r=$(t,e);if(r===q)throw new Error("invertCt: expected non-zero number");let n=En(r,e-ht,e);if($(r*n,e)!==I)throw new Error("invertCt: does not exist");return n}function _e(t,e,r){let n=t;if(!n.eql(n.sqr(e),r))throw new Error("Cannot find square root")}function Ue(t,e){if((t&I)===q)throw new Error(e+": expected odd modulus, got "+t)}function Sn(t,e){let r=t,n=(r.ORDER+I)/Le,o=r.pow(e,n);return _e(r,o,e),o}function xr(t,e){let r=t,n=(r.ORDER-xn)/yn,o=r.mul(e,ht),s=r.pow(o,n),f=r.mul(e,s),c=r.mul(r.mul(f,ht),s),i=r.mul(f,r.sub(c,r.ONE));return _e(r,i,e),i}function yr(t){let e=se(t),r=vn(t),n=r(e,e.neg(e.ONE)),o=r(e,n),s=r(e,e.neg(n)),f=(t+pr)/mn;return((c,i)=>{let a=c,u=a.pow(i,f),d=a.mul(u,n),g=a.mul(u,o),b=a.mul(u,s),y=a.eql(a.sqr(d),i),A=a.eql(a.sqr(g),i);u=a.cmov(u,d,y),d=a.cmov(b,g,A);let S=a.eql(a.sqr(d),i),R=a.cmov(u,d,S);return _e(a,R,i),R})}function vn(t){if(t<wn)throw new Error("sqrt is not defined for small field");Ue(t,"tonelliShanks");let e=t-I,r=0;for(;e%ht===q;)e/=ht,r++;let n=ht,o=se(t);for(;gn(o,n)===1;)if(n++>1e3)throw new Error("Cannot find square root: probably non-prime P");if(r===1)return Sn;let s=o.pow(n,e),f=(e+I)/ht;return function(i,a){let u=i;if(u.is0(a))return a;if(gn(u,a)!==1)throw new Error("Cannot find square root");let d=r,g=u.mul(u.ONE,s),b=u.pow(a,e),y=u.pow(a,f);for(;!u.eql(b,u.ONE);){if(u.is0(b))throw new Error("Cannot find square root: probably non-prime P");let A=1,S=u.sqr(b);for(;!u.eql(S,u.ONE);)if(A++,S=u.sqr(S),A===d)throw new Error("Cannot find square root");let R=I<<BigInt(d-A-1),L=u.pow(g,R);d=A,g=u.sqr(L),b=u.mul(b,g),y=u.mul(y,L)}return y}}function mr(t){return Ue(t,"Fp.sqrt"),t%Le===wn?Sn:t%yn===xn?xr:t%mn===gr?yr(t):vn(t)}var Er=["create","isValid","is0","neg","inv","sqrt","sqr","eql","add","sub","mul","pow","div","addN","subN","mulN","sqrN"];function Tt(t){if(ut(t,"field"),typeof t.ORDER!="bigint")throw new TypeError('param "ORDER" is invalid: expected bigint, got '+typeof t.ORDER);xt(t.BYTES,"BYTES"),xt(t.BITS,"BITS");for(let e of Er)wt(t[e],"field."+e);if(t.BYTES<1||t.BITS<1)throw new Error("invalid field: expected BYTES/BITS > 0");if(t.ORDER<=I)throw new Error("invalid field: expected ORDER > 1, got "+t.ORDER);return t}function Ie(t,e,r=!1){Tt(t),Jt(e,"nums"),J(r,"passZero");let n=t,o=new Array(e.length).fill(r?n.ZERO:void 0),s=e.reduce((c,i,a)=>n.is0(i)?c:(o[a]=c,n.mul(c,i)),n.ONE),f=n.inv(s);return e.reduceRight((c,i,a)=>n.is0(i)?c:(o[a]=n.mul(c,o[a]),n.mul(c,i)),f),o}function gn(t,e){Tt(t);let r=t;Ue(r.ORDER,"FpLegendre");let n=(r.ORDER-I)/ht,o=r.pow(e,n),s=r.eql(o,r.ONE),f=r.eql(o,r.ZERO),c=r.eql(o,r.neg(r.ONE));if(!s&&!f&&!c)throw new Error("invalid Legendre symbol result");return s?1:f?0:-1}function Br(t,e){if(e!==void 0&&Se(e),t<=q)throw new Error("invalid n length: expected positive n, got "+t);if(e!==void 0&&e<1)throw new Error("invalid n length: expected positive bit length, got "+e);let r=At(t);if(e!==void 0&&e<r)throw new Error(`invalid n length: expected nBitLength (${e}) >= bitLen(n) (${r})`);let n=e!==void 0?e:r,o=Math.ceil(n/8);return{nBitLength:n,nByteLength:o}}var bn=new WeakMap,oe=class{constructor(e,r={}){w(this,"ORDER");w(this,"BITS");w(this,"BYTES");w(this,"isLE");w(this,"ZERO",q);w(this,"ONE",I);w(this,"_lengths");w(this,"_mod");if(e<=I)throw new Error("invalid field: expected ORDER > 1, got "+e);let n;this.isLE=!1,r!=null&&typeof r=="object"&&(typeof r.BITS=="number"&&(n=r.BITS),typeof r.sqrt=="function"&&Object.defineProperty(this,"sqrt",{value:r.sqrt,enumerable:!0}),typeof r.isLE=="boolean"&&(this.isLE=r.isLE),r.allowedLengths&&(this._lengths=Object.freeze(r.allowedLengths.slice())),typeof r.modFromBytes=="boolean"&&(this._mod=r.modFromBytes));let{nBitLength:o,nByteLength:s}=Br(e,n);if(s>2048)throw new Error("invalid field: expected ORDER of <= 2048 bytes");this.ORDER=e,this.BITS=o,this.BYTES=s,Object.freeze(this)}create(e){return $(e,this.ORDER)}isValid(e){if(typeof e!="bigint")throw new TypeError("invalid field element: expected bigint, got "+typeof e);return q<=e&&e<this.ORDER}is0(e){return e===q}isValidNot0(e){return!this.is0(e)&&this.isValid(e)}isOdd(e){return(e&I)===I}neg(e){return $(-e,this.ORDER)}eql(e,r){return e===r}sqr(e){return $(e*e,this.ORDER)}add(e,r){return $(e+r,this.ORDER)}sub(e,r){return $(e-r,this.ORDER)}mul(e,r){return $(e*r,this.ORDER)}pow(e,r){return En(e,r,this.ORDER)}div(e,r){return $(e*pn(r,this.ORDER),this.ORDER)}sqrN(e){return e*e}addN(e,r){return e+r}subN(e,r){return e-r}mulN(e,r){return e*r}inv(e){return pn(e,this.ORDER)}sqrt(e){let r=bn.get(this);return r||bn.set(this,r=mr(this.ORDER)),r(this,e)}toBytes(e){return this.isLE?Te(e,this.BYTES):re(e,this.BYTES)}fromBytes(e,r=!1){N(e);let{_lengths:n,BYTES:o,isLE:s,ORDER:f,_mod:c}=this;if(n){if(e.length<1||!n.includes(e.length)||e.length>o)throw new Error("Field.fromBytes: expected "+n+" bytes, got "+e.length);let a=new Uint8Array(o);a.set(e,s?0:a.length-e.length),e=a}if(e.length!==o)throw new Error("Field.fromBytes: expected "+o+" bytes, got "+e.length);let i=s?Ae(e):tt(e);if(c&&(i=$(i,f)),!r&&!this.isValid(i))throw new Error("invalid field element: outside of range 0..ORDER");return i}invertBatch(e){return Ie(this,e,!0)}cmov(e,r,n){return J(n,"condition"),n?r:e}};function se(t,e={}){return Object.freeze(oe.prototype),new oe(t,e)}function An(t){if(typeof t!="bigint")throw new Error("field order must be bigint");if(t<=I)throw new Error("field order must be greater than 1");let e=At(t-I);return Math.ceil(e/8)}function ie(t){let e=An(t);return e+Math.ceil(e/2)}function He(t,e,r=!1){N(t);let n=t.length,o=An(e),s=Math.max(ie(e),16);if(n<s||n>1024)throw new Error("expected "+s+"-1024 bytes of input, got "+n);let f=r?Ae(t):tt(t),c=$(f,e-I)+I;return r?Te(c,o):re(c,o)}/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */var De=BigInt(0),Dt=BigInt(1),Sr=BigInt(4),Ce=16,Tn=128,vr=5,On=2**31;function Ot(t){let e=t;if(typeof e!="function")throw new TypeError('"Point" expected constructor, got type='+typeof t);wt(e.fromAffine,"Point.fromAffine"),wt(e.fromBytes,"Point.fromBytes"),wt(e.fromHex,"Point.fromHex"),ut(e.BASE,"Point.BASE"),ut(e.ZERO,"Point.ZERO"),Tt(e.Fp),Tt(e.Fn)}function Ln(t,e){Ot(t),_n(e,t);let r=Ie(t.Fp,e.map(n=>n.Z));return e.map((n,o)=>t.fromAffine(n.toAffine(r[o])))}function Ar(t,e,r=1){if(!Number.isSafeInteger(t)||t<r||t>e)throw new Error("invalid window size, expected ["+r+".."+e+"], got W="+t)}function Tr(t,e){let r=t*(4*e+128);if(r>On)throw new Error("invalid window size: table would need ~"+Math.ceil(r/2**20)+" MiB, max "+On/2**20+" MiB")}function Ne(t,e){if(t!==void 0){wt(t,"randomBytes");try{let r=t(e);if(!vt(r)||r.length!==e)return}catch{return}return t}}function _n(t,e){Jt(t,"points"),t.forEach((r,n)=>{if(!(r instanceof e))throw new Error("invalid point at index "+n)})}function Or(t,e,r){if(!Array.isArray(t))throw new Error("array of scalars expected");t.forEach((n,o)=>{if(!(r===void 0?e.isValid(n):lt(n)&&n<r))throw new Error("invalid scalar at index "+o)})}var Un=new WeakMap;function Fe(t){return Un.get(t)||1}function Rr(t,e){let r=t.double(),n=[t];for(let o=1;o<e;o++)n.push(n[o-1].add(r));return n}function Lr(t,e){let r=2**e,n=r/2,o=BigInt(r-1),s=[];for(;t>De;){let f=0;t&Dt&&(f=Number(t&o),f>=n&&(f-=r),t-=BigInt(f)),s.push(f),t>>=Dt}return s}function _r(t,e,r){let n=2**e,o=n/2,s=BigInt(n-1),f=BigInt(e),c=[];for(let i=0;i<r;i++){let a=Number(t&s);t>>=f,a>o&&(a-=n,t+=Dt),c.push(a)}if(t!==De)throw new Error("invalid wnaf");return c}function Ur(t,e,r){let n=0;for(let s of r)n=Math.max(n,s.length);let o=t;for(let s=n-1;s>=0;s--){s!==n-1&&(o=o.double());for(let f=0;f<r.length;f++){let c=r[f][s];if(c){let i=e[f][Math.abs(c)-1>>1];o=o.add(c<0?i.negate():i)}}}return o}var fe=class{constructor(e,r){w(this,"Point");w(this,"BASE");w(this,"ZERO");w(this,"randomBytes");w(this,"wnafPrecomputes",new WeakMap);w(this,"baseCanBeBlinded");w(this,"bits");Ot(e),this.randomBytes=Ne(r,Ce),this.Point=e,this.BASE=e.BASE,this.ZERO=e.ZERO,this.bits=e.Fn.BITS}buildWnafTable(e,r,n){let o=Math.ceil(n/r)+1,s=2**(r-1),f=[],c=e;for(let i=0;i<o;i++){let a=c;for(let u=0;u<s;u++)f.push(a),a=a.add(c);c=f[f.length-1].double()}return{W:r,bits:n,windows:o,comp:f}}wnafCachedCT(e,r){let{W:n,windows:o,comp:s}=e,f=2**(n-1),c=_r(r,n,o),i=this.ZERO,a=this.BASE;for(let u=0;u<o;u++){let d=c[u],g=u*f,b=Math.abs(d)-1,y=s[g];for(let S=1;S<f;S++)y=S===b?s[g+S]:y;let A=y.negate();d===0?a=a.add(s[g]):i=i.add(d<0?A:y)}return{p:i,f:a}}getWnafPrecomputes(e,r,n,o){let s=this.wnafPrecomputes.get(r),f=s?.find(c=>c.W===e&&c.bits===n);return f||(f=this.buildWnafTable(r,e,n),typeof o=="function"&&(f={...f,comp:o(f.comp)}),s||(s=[],this.wnafPrecomputes.set(r,s)),s.push(f)),f}assertPoint(e){if(!(e instanceof this.Point))throw new TypeError('"point" expected Point instance, got type='+typeof e)}validateMulInput(e,r){if(this.assertPoint(e),!Oe(r,Dt,this.Point.Fn.ORDER))throw new Error("invalid scalar")}runCT(e,r,n,o){let s=Fe(e);return s===1?this.fixedWindowCT(e,r,n):this.wnafCachedCT(this.getWnafPrecomputes(s,e,n,o),r)}mulCT(e,r,n){return this.validateMulInput(e,r),this.runCT(e,r,this.bits,n)}mulCTBlinded(e,r,n){if(this.validateMulInput(e,r),this.randomBytes===void 0)throw new Error("randomBytes is required for scalar blinding");let o=this.Point.Fn.BITS+Tn,s=this.randomBytes(Ce);if(!vt(s)||s.length!==Ce)throw new Error("randomBytes returned invalid byte array");s[0]=s[0]&63|128;let f=r+tt(s)*this.Point.Fn.ORDER;return this.runCT(e,f,o,n)}fixedWindowCT(e,r,n){let o=vr,s=1<<o,f=Ft(o),c=new Array(s);c[0]=this.ZERO;for(let u=1;u<s;u++)c[u]=c[u-1].add(e);let i=Math.ceil(n/o),a=this.ZERO;for(let u=i-1;u>=0;u--){if(u!==i-1)for(let b=0;b<o;b++)a=a.double();let d=Number(r>>BigInt(u*o)&f),g=c[0];for(let b=1;b<s;b++)g=b===d?c[b]:g;a=a.add(g)}return{p:a,f:a}}shouldBlind(e,r){return this.randomBytes===void 0?!1:r===Dt?!0:e!==this.BASE?!1:(this.baseCanBeBlinded===void 0&&(this.baseCanBeBlinded=this.mulUnsafe(this.BASE,this.Point.Fn.ORDER).is0()),this.baseCanBeBlinded)}mulSecret(e,r,n,o){return this.shouldBlind(e,n)?this.mulCTBlinded(e,r,o):this.mulCT(e,r,o)}mulUnsafe(e,r,n){if(this.assertPoint(e),!lt(r))throw new Error("invalid scalar");let o=Fe(e);if(o===1||r>=this.Point.Fn.ORDER)return ce(this.Point,[e],[r],!0);let s=this.getWnafPrecomputes(o,e,this.bits,n);return this.wnafCachedCT(s,r).p}setWindowSize(e,r){this.assertPoint(e),Ar(r,this.bits);let n=Math.ceil((this.bits+Tn)/r)+1;Tr(n*2**(r-1),this.Point.Fp.BYTES),Un.set(e,r),this.wnafPrecomputes.delete(e)}hasWindowSize(e){return Fe(e)!==1}};function ce(t,e,r,n=!1){if(Ot(t),_n(e,t),J(n,"allowOversized"),Or(r,t.Fn,n?t.Fn.ORDER**Sr:void 0),e.length!==r.length)throw new Error("arrays of points and scalars must have equal length");let o=e.map(f=>Rr(f,4)),s=r.map(f=>Lr(f,4));return Ur(t.ZERO,o,s)}function Rn(t,e,r){if(e){if(e.ORDER!==t)throw new Error("Field.ORDER must match order: Fp == p, Fn == n");return Tt(e),e}else return se(t,{isLE:r})}function In(t,e,r={},n){if(t!=="weierstrass"&&t!=="edwards")throw new Error('expected curve type "weierstrass" or "edwards"');if(n===void 0&&(n=t==="edwards"),!e||typeof e!="object")throw new Error(`expected valid ${t} CURVE object`);dt(r);for(let i of["p","n","h"]){let a=e[i];if(!(lt(a)&&a!==De))throw new Error(`CURVE.${i} must be positive bigint`)}let o=Rn(e.p,r.Fp,n),s=Rn(e.n,r.Fn,n),c=["Gx","Gy","a",t==="weierstrass"?"b":"d"];for(let i of c)if(!o.isValid(e[i]))throw new Error(`CURVE.${i} must be valid field element of CURVE.Fp`);return e=Object.freeze(Object.assign({},e)),{CURVE:e,Fp:o,Fn:s}}function Hn(t,e){return function(n){let o=t(n);return{secretKey:o,publicKey:e(o)}}}var ae=class{constructor(e,r){w(this,"oHash");w(this,"iHash");w(this,"blockLen");w(this,"outputLen");w(this,"canXOF",!1);w(this,"finished",!1);w(this,"destroyed",!1);if($t(e),Q(r,void 0,"key"),this.iHash=e.create(),typeof this.iHash.update!="function")throw new Error("expected Hash instance");this.blockLen=this.iHash.blockLen,this.outputLen=this.iHash.outputLen;let n=this.blockLen,o=new Uint8Array(n);o.set(r.length>n?e.create().update(r).digest():r);for(let s=0;s<o.length;s++)o[s]^=54;this.iHash.update(o),this.oHash=e.create();for(let s=0;s<o.length;s++)o[s]^=106;this.oHash.update(o),Ht(o)}update(e){return St(this),this.iHash.update(e),this}digestInto(e){St(this),Wt(e,this),this.finished=!0;let r=e.subarray(0,this.outputLen);this.iHash.digestInto(r),this.oHash.update(r),this.oHash.digestInto(r),this.destroy()}digest(){let e=new Uint8Array(this.oHash.outputLen);return this.digestInto(e),e}_cloneInto(e){e||(e=Object.create(Object.getPrototypeOf(this),{}));let{oHash:r,iHash:n,finished:o,destroyed:s,blockLen:f,outputLen:c,canXOF:i}=this;return e=e,e.finished=o,e.destroyed=s,e.blockLen=f,e.outputLen=c,e.canXOF=i,e.oHash=r._cloneInto(e.oHash),e.iHash=n._cloneInto(e.iHash),e}clone(){return this._cloneInto()}destroy(){this.destroyed=!0,this.oHash.destroy(),this.iHash.destroy()}},ue=(()=>{let t=((e,r,n)=>new ae(e,r).update(n).digest());return t.create=(e,r)=>new ae(e,r),t})();/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */var Ir=BigInt(0),ke=class extends Error{constructor(e=""){super(e)}},ot={Err:ke,_tlv:{encode:(t,e)=>{let{Err:r}=ot;if(xt(t,"tag"),t<0||t>255)throw new r("tlv.encode: wrong tag");if(ln(e,"data"),e.length&1)throw new r("tlv.encode: unpadded data");let n=e.length/2,o=Ct(n);if(o.length/2&128)throw new r("tlv.encode: long form length too big");let s=n>127?Ct(o.length/2|128):"";return Ct(t)+s+o+e},decode(t,e){let{Err:r}=ot;e=N(e,void 0,"DER data");let n=0;if(t<0||t>255)throw new r("tlv.decode: wrong tag");if(e.length<2||e[n++]!==t)throw new r("tlv.decode: wrong tlv");let o=e[n++],s=!!(o&128),f=0;if(!s)f=o;else{let i=o&127;if(!i)throw new r("tlv.decode(long): indefinite length not supported");if(i>4)throw new r("tlv.decode(long): byte length is too big");let a=e.subarray(n,n+i);if(a.length!==i)throw new r("tlv.decode: length bytes not complete");if(a[0]===0)throw new r("tlv.decode(long): zero leftmost byte");for(let u of a)f=f<<8|u;if(n+=i,f<128)throw new r("tlv.decode(long): not minimal encoding")}let c=e.subarray(n,n+f);if(c.length!==f)throw new r("tlv.decode: wrong value length");return{v:c,l:e.subarray(n+f)}}},_int:{encode(t){let{Err:e}=ot;if(ne(t),t<Ir)throw new e("integer: negative integers are not allowed");let r=Ct(t);if(Number.parseInt(r[0],16)&8&&(r="00"+r),r.length&1)throw new e("unexpected DER parsing assertion: unpadded hex");return r},decode(t){let{Err:e}=ot;if(t.length<1)throw new e("invalid signature integer: empty");if(t[0]&128)throw new e("invalid signature integer: negative");if(t.length>1&&t[0]===0&&!(t[1]&128))throw new e("invalid signature integer: unnecessary leading zero");return tt(t)}},toSig(t,e){let{Err:r,_int:n,_tlv:o}=ot;if(e!==void 0&&(xt(e,"maxScalarBytes"),e<1))throw new r("invalid signature: maxScalarBytes must be positive");let s=N(t,void 0,"signature"),{v:f,l:c}=o.decode(48,s);if(c.length)throw new r("invalid signature: left bytes after parsing");let{v:i,l:a}=o.decode(2,f),{v:u,l:d}=o.decode(2,a);if(d.length)throw new r("invalid signature: left bytes after parsing");if(e!==void 0&&(i.length>e||u.length>e))throw new r("invalid signature: integer too large");return{r:n.decode(i),s:n.decode(u)}},hexFromSig(t){let{_tlv:e,_int:r}=ot;dt(t,{r:"bigint",s:"bigint"},{},"sig");let n=e.encode(2,r.encode(t.r)),o=e.encode(2,r.encode(t.s)),s=n+o;return e.encode(48,s)}},le=(Object.freeze(ot._tlv),Object.freeze(ot._int),Object.freeze(ot));/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */var Cn=(t,e)=>(t+(t>=0?e:-e)/Fn)/e;function Hr(t,e,r){Re("scalar",t,st,r);let[[n,o],[s,f]]=e,c=Cn(f*t,r),i=Cn(-o*t,r),a=t-c*n-i*s,u=-c*o-i*f,d=a<st,g=u<st;d&&(a=-a),g&&(u=-u);let b=Ft(Math.ceil(At(r)/2))+yt;if(a<st||a>=b||u<st||u>=b)throw new Error("splitScalar (endomorphism): failed for k");return{k1neg:d,k1:a,k2neg:g,k2:u}}function qe(t){if(!["compact","recovered","der"].includes(t))throw new Error('Signature format must be "compact", "recovered", or "der"');return t}function Me(t,e){dt(t);let r={};for(let n of Object.keys(e))r[n]=t[n]===void 0?e[n]:t[n];return J(r.lowS,"lowS"),J(r.prehash,"prehash"),r.format!==void 0&&qe(r.format),r}var st=BigInt(0),yt=BigInt(1),Fn=BigInt(2),je=BigInt(3),Cr=BigInt(4);function Dn(t,e={}){let r=In("weierstrass",t,e),n=r.Fp,o=r.Fn,s=r.CURVE,{h:f,n:c}=s;dt(e,{},{allowInfinityPoint:"boolean",clearCofactor:"function",isTorsionFree:"function",fromBytes:"function",toBytes:"function",endo:"object",randomBytes:"function"});let{endo:i,allowInfinityPoint:a,clearCofactor:u,isTorsionFree:d,fromBytes:g,toBytes:b}=e,y=e.randomBytes===void 0?ee:e.randomBytes;if(i&&(!n.is0(s.a)||typeof i.beta!="bigint"||!Array.isArray(i.basises)))throw new Error('invalid endo: expected "beta": bigint and "basises": array');let A=i?{beta:i.beta,basises:i.basises.map(h=>[...h])}:void 0,S=kn(n,o);function R(){if(!n.isOdd)throw new Error("compression is not supported: Field does not have .isOdd()")}function L(h,l,p){if(l.is0()){if(!a)throw new Error("bad point: ZERO");return Uint8Array.of(0)}let{x,y:B}=l.toAffine(),v=n.toBytes(x);if(J(p,"isCompressed"),p){R();let m=!n.isOdd(B);return rt(Nn(m),v)}else return rt(Uint8Array.of(4),v,n.toBytes(B))}function z(h){N(h,void 0,"Point");let{publicKey:l,publicKeyUncompressed:p}=S,x=h.length,B=h[0],v=h.subarray(1);if(a&&x===1&&B===0)return{x:n.ZERO,y:n.ZERO};if(x===l&&(B===2||B===3)){let m=n.fromBytes(v);if(!n.isValid(m))throw new Error("bad point: is not on curve, wrong x");let O=pt(m),T;try{T=n.sqrt(O)}catch(H){let D=H instanceof Error?": "+H.message:"";throw new Error("bad point: is not on curve, sqrt error"+D)}R();let U=n.isOdd(T);return(B&1)===1!==U&&(T=n.neg(T)),{x:m,y:T}}else if(x===p&&B===4){let m=n.BYTES,O=n.fromBytes(v.subarray(0,m)),T=n.fromBytes(v.subarray(m,m*2));if(!ft(O,T))throw new Error("bad point: is not on curve");return{x:O,y:T}}else throw new Error(`bad point: got length ${x}, expected compressed=${l} or uncompressed=${p}`)}let k=b===void 0?L:b,G=g===void 0?z:g,X=n.mul(s.b,je),Y=n.is0(s.a)?h=>n.ZERO:h=>n.mul(s.a,h);function pt(h){let l=n.sqr(h),p=n.mul(l,h);return n.add(n.add(p,n.mul(h,s.a)),s.b)}function ft(h,l){let p=n.sqr(l),x=pt(h);return n.eql(p,x)}if(!ft(s.Gx,s.Gy))throw new Error("bad curve params: generator point");let K=n.mul(n.pow(s.a,je),Cr),qt=n.mul(n.sqr(s.b),BigInt(27));if(n.is0(n.add(K,qt)))throw new Error("bad curve params: a or b");function gt(h,l,p=!1){if(!n.isValid(l)||p&&n.is0(l))throw new Error(`bad point coordinate ${h}`);return typeof l=="object"&&l!==null?n.create(l):l}function Bt(h){if(!(h instanceof W))throw new Error("Weierstrass Point expected")}function Pt(h){if(!A||!A.basises)throw new Error("no endo");return Hr(h,A.basises,o.ORDER)}function bt(h,l,p,x){if(!o.isValid(x))throw new RangeError("invalid scalar: out of range");if(A){let{k1neg:B,k1:v,k2neg:m,k2:O}=Pt(x),T=new W(n.mul(p.X,A.beta),p.Y,p.Z);h.push(B?p.negate():p,m?T.negate():T),l.push(v,O)}else h.push(p),l.push(x)}let zt=new WeakSet,E=class E{constructor(l,p,x){w(this,"X");w(this,"Y");w(this,"Z");this.X=gt("x",l),this.Y=gt("y",p,!0),this.Z=gt("z",x),Object.freeze(this)}static CURVE(){return s}static fromAffine(l){let{x:p,y:x}=l||{};if(!l||!n.isValid(p)||!n.isValid(x))throw new Error("invalid affine point");if(l instanceof E)throw new Error("projective point not allowed");return n.is0(p)&&n.is0(x)?E.ZERO:new E(p,x,n.ONE)}static fromBytes(l){let p=E.fromAffine(G(N(l,void 0,"point")));return p.assertValidity(),p}static fromHex(l){return E.fromBytes(te(l))}get x(){return this.toAffine().x}get y(){return this.toAffine().y}precompute(l=6,p=!0){return ct.setWindowSize(this,l),p||this.multiply(je),this}assertValidity(){let l=this;if(l.is0()){if(a&&n.is0(l.X)&&n.eql(l.Y,n.ONE)&&n.is0(l.Z))return;throw new Error("bad point: ZERO")}if(zt.has(l))return;let{x:p,y:x}=l.toAffine();if(!n.isValid(p)||!n.isValid(x))throw new Error("bad point: x or y not field elements");if(!ft(p,x))throw new Error("bad point: equation left != right");if(!l.isTorsionFree())throw new Error("bad point: not in prime-order subgroup");zt.add(l)}hasEvenY(){let{y:l}=this.toAffine();if(!n.isOdd)throw new Error("Field doesn't support isOdd");return!n.isOdd(l)}equals(l){Bt(l);let{X:p,Y:x,Z:B}=this,{X:v,Y:m,Z:O}=l,T=n.eql(n.mul(p,O),n.mul(v,B)),U=n.eql(n.mul(x,O),n.mul(m,B));return T&&U}negate(){return new E(this.X,n.neg(this.Y),this.Z)}double(){let{X:l,Y:p,Z:x}=this,B=n.ZERO,v=n.ZERO,m=n.ZERO,O=n.mul(l,l),T=n.mul(p,p),U=n.mul(x,x),_=n.mul(l,p);return _=n.add(_,_),m=n.mul(l,x),m=n.add(m,m),B=Y(m),v=n.mul(X,U),v=n.add(B,v),B=n.sub(T,v),v=n.add(T,v),v=n.mul(B,v),B=n.mul(_,B),m=n.mul(X,m),U=Y(U),_=n.sub(O,U),_=Y(_),_=n.add(_,m),m=n.add(O,O),O=n.add(m,O),O=n.add(O,U),O=n.mul(O,_),v=n.add(v,O),U=n.mul(p,x),U=n.add(U,U),O=n.mul(U,_),B=n.sub(B,O),m=n.mul(U,T),m=n.add(m,m),m=n.add(m,m),new E(B,v,m)}add(l){Bt(l);let{X:p,Y:x,Z:B}=this,{X:v,Y:m,Z:O}=l,T=n.ZERO,U=n.ZERO,_=n.ZERO,H=n.mul(p,v),D=n.mul(x,m),j=n.mul(B,O),P=n.add(p,x),C=n.add(v,m);P=n.mul(P,C),C=n.add(H,D),P=n.sub(P,C),C=n.add(p,B);let Z=n.add(v,O);return C=n.mul(C,Z),Z=n.add(H,j),C=n.sub(C,Z),Z=n.add(x,B),T=n.add(m,O),Z=n.mul(Z,T),T=n.add(D,j),Z=n.sub(Z,T),_=Y(C),T=n.mul(X,j),_=n.add(T,_),T=n.sub(D,_),_=n.add(D,_),U=n.mul(T,_),D=n.add(H,H),D=n.add(D,H),j=Y(j),C=n.mul(X,C),D=n.add(D,j),j=n.sub(H,j),j=Y(j),C=n.add(C,j),H=n.mul(D,C),U=n.add(U,H),H=n.mul(Z,C),T=n.mul(P,T),T=n.sub(T,H),H=n.mul(P,D),_=n.mul(Z,_),_=n.add(_,H),new E(T,U,_)}subtract(l){return Bt(l),this.add(l.negate())}is0(){return this.equals(E.ZERO)}multiply(l){if(!o.isValidNot0(l))throw new RangeError("invalid scalar: out of range");let{p,f:x}=ct.mulSecret(this,l,f,Ut);return Ut([p,x])[0]}multiplyUnsafe(l){let p=this,x=l;if(!o.isValid(x))throw new RangeError("invalid scalar: out of range");if(x===st||p.is0())return E.ZERO;if(x===yt)return p;if(ct.hasWindowSize(this))return ct.mulUnsafe(p,x,Ut);let B=[],v=[];return bt(B,v,p,x),ce(E,B,v)}mulAddUnsafe(l,p,x){Bt(p);let B=[],v=[];return bt(B,v,this,l),bt(B,v,p,x),ce(E,B,v)}toAffine(l){let p=this,x=l;if(x!=null&&!n.isValid(x))throw new RangeError('"invertedZ" expected valid field element');let{X:B,Y:v,Z:m}=p;if(n.eql(m,n.ONE))return{x:B,y:v};let O=p.is0();x==null&&(x=O?n.ONE:n.inv(m));let T=n.mul(B,x),U=n.mul(v,x),_=n.mul(m,x);if(O)return{x:n.ZERO,y:n.ZERO};if(!n.eql(_,n.ONE))throw new Error("invZ was invalid");return{x:T,y:U}}isTorsionFree(){return f===yt?!0:d?d(E,this):ct.mulUnsafe(this,c).is0()}clearCofactor(){return f===yt?this:u?u(E,this):this.multiplyUnsafe(f)}isSmallOrder(){return f===yt?this.is0():this.clearCofactor().is0()}toBytes(l=!0){return J(l,"isCompressed"),this.assertValidity(),k(E,this,l)}toHex(l=!0){return ve(this.toBytes(l))}toString(){return`<Point ${this.is0()?"ZERO":this.toHex()}>`}};w(E,"BASE",new E(s.Gx,s.Gy,n.ONE)),w(E,"ZERO",new E(n.ZERO,n.ONE,n.ZERO)),w(E,"Fp",n),w(E,"Fn",o);let W=E,Ut=h=>Ln(W,h),ct=new fe(W,y);return ct.bits>=6&&W.BASE.precompute(6),Object.freeze(W.prototype),Object.freeze(W),W}function Nn(t){return Uint8Array.of(t?2:3)}function kn(t,e){return{secretKey:e.BYTES,publicKey:1+t.BYTES,publicKeyUncompressed:1+2*t.BYTES,publicKeyHasPrefix:!0,signature:2*e.BYTES}}function Fr(t,e={}){Ot(t);let{Fn:r}=t,n=e.randomBytes===void 0?ee:e.randomBytes,o=Object.assign(kn(t.Fp,r),{seed:Math.max(ie(r.ORDER),16)});function s(b){try{let y=r.fromBytes(b);return r.isValidNot0(y)}catch{return!1}}function f(b,y){let{publicKey:A,publicKeyUncompressed:S}=o;try{let R=b.length;return y===!0&&R!==A||y===!1&&R!==S?!1:!t.fromBytes(b).is0()}catch{return!1}}function c(b){return b=b===void 0?n(o.seed):b,He(N(b,o.seed,"seed"),r.ORDER)}function i(b,y=!0){return t.BASE.multiply(r.fromBytes(b)).toBytes(y)}function a(b){let{secretKey:y,publicKey:A,publicKeyUncompressed:S}=o,R=r._lengths;if(!vt(b))return;let L=N(b,void 0,"key").length,z=L===A||L===S,k=L===y||!!R?.includes(L);if(!(z&&k))return z}function u(b,y,A=!0){if(a(b)===!0)throw new Error("first arg must be private key");if(a(y)===!1)throw new Error("second arg must be public key");let S=r.fromBytes(b),R=t.fromBytes(y);if(R.is0())throw new Error("invalid public key: point at infinity");return R.multiply(S).toBytes(A)}let d={isValidSecretKey:s,isValidPublicKey:f,randomSecretKey:c},g=Hn(c,i);return Object.freeze(d),Object.freeze(o),Object.freeze({getPublicKey:i,getSharedSecret:u,keygen:g,Point:t,utils:d,lengths:o})}function Mn(t,e,r={}){Ot(t);let n=e;$t(n),dt(r,{},{hmac:"function",lowS:"boolean",randomBytes:"function",bits2int:"function",bits2int_modN:"function"});let o=Object.assign({},r),s=o.randomBytes===void 0?ee:o.randomBytes,f=o.hmac===void 0?(E,h)=>ue(n,E,h):o.hmac,{Fp:c,Fn:i}=t,{ORDER:a,BITS:u}=i,d=ie(a),g=Ne(s,d),{keygen:b,getPublicKey:y,getSharedSecret:A,utils:S,lengths:R}=Fr(t,o),L={prehash:!0,lowS:typeof o.lowS=="boolean"?o.lowS:!0,format:"compact",extraEntropy:!1},z=a*Fn+yt<c.ORDER;function k(E){let h=a>>yt;return E>h}function G(E,h){if(!i.isValidNot0(h))throw new Error(`invalid signature ${E}: out of range 1..Point.Fn.ORDER`);return h}function X(){if(!c.isOdd)throw new Error("Field doesn't support isOdd")}function Y(E,h,l){return X(),(E===l?0:2)|Number(c.isOdd(h))}function pt(){if(z)throw new Error('"recovered" sig type is not supported for cofactor >2 curves')}function ft(E,h){qe(h);let l=R.signature,p=h==="compact"?l:h==="recovered"?l+1:void 0;return N(E,p)}class K{constructor(h,l,p){w(this,"r");w(this,"s");w(this,"recovery");if(this.r=G("r",h),this.s=G("s",l),p!=null){if(pt(),![0,1,2,3].includes(p))throw new Error("invalid recovery id");this.recovery=p}Object.freeze(this)}static fromBytes(h,l=L.format){ft(h,l);let p;if(l==="der"){if(h.length>2*i.BYTES+16)throw new le.Err("invalid signature: DER signature too long");let{r:m,s:O}=le.toSig(N(h),i.BYTES+1);return new K(m,O)}l==="recovered"&&(p=h[0],l="compact",h=h.subarray(1));let x=R.signature/2,B=h.subarray(0,x),v=h.subarray(x,x*2);return new K(i.fromBytes(B),i.fromBytes(v),p)}static fromHex(h,l){return this.fromBytes(te(h),l)}assertRecovery(){let{recovery:h}=this;if(h==null)throw new Error("invalid recovery id: must be present");return h}addRecoveryBit(h){return new K(this.r,this.s,h)}recoverPublicKey(h){let{r:l,s:p}=this,x=this.assertRecovery(),B=x===2||x===3?l+a:l;if(!c.isValid(B))throw new Error("invalid recovery id: sig.r+curve.n != R.x");let v=c.toBytes(B),m=t.fromBytes(rt(Nn((x&1)===0),v)),O=i.inv(B),T=gt(N(h,void 0,"msgHash")),U=i.create(-T*O),_=i.create(p*O),H=t.BASE.mulAddUnsafe(U,m,_);if(H.is0())throw new Error("invalid recovery: point at infinify");return H.assertValidity(),H}hasHighS(){return k(this.s)}toBytes(h=L.format){if(qe(h),h==="der")return te(le.hexFromSig(this));let{r:l,s:p}=this,x=i.toBytes(l),B=i.toBytes(p);return h==="recovered"?(pt(),rt(Uint8Array.of(this.assertRecovery()),x,B)):rt(x,B)}toHex(h){return ve(this.toBytes(h))}}Object.freeze(K.prototype),Object.freeze(K);let qt=o.bits2int===void 0?function(h){if(h.length>8192)throw new Error("input is too large");let l=tt(h),p=h.length*8-u;return p>0?l>>BigInt(p):l}:o.bits2int,gt=o.bits2int_modN===void 0?function(h){return i.create(qt(h))}:o.bits2int_modN,Bt=Ft(u);function Pt(E){return Re("num < 2^"+u,E,st,Bt),i.toBytes(E)}function bt(E,h){return N(E,void 0,"message"),h?N(n(E),void 0,"prehashed message"):E}function zt(E,h,l){let{lowS:p,prehash:x,extraEntropy:B}=Me(l,L);E=bt(E,x);let v=gt(E),m=i.fromBytes(h);if(!i.isValidNot0(m))throw new Error("invalid private key");let O=[Pt(m),Pt(v)];if(B!=null&&B!==!1){let H=B===!0?s(R.secretKey):B;O.push(N(H,void 0,"extraEntropy"))}let T=rt(...O),U=v;function _(H){let D=qt(H);if(!i.isValidNot0(D))return;let j=t.BASE.multiply(D).toAffine(),P=i.create(j.x);if(P===st)return;let C;if(g!==void 0){let It=tt(He(g(d),a)),Gn=i.inv(i.mul(It,D)),Xn=i.mul(It,U),Qn=i.mul(It,m);C=i.create(Gn*i.create(Xn+Qn*P))}else{let It=Bn(D,a);C=i.create(It*i.create(U+P*m))}if(C===st)return;let Z=Y(j.x,j.y,P),Xe=C;return p&&k(C)&&(Xe=i.neg(C),Z^=1),new K(P,Xe,z?void 0:Z)}return{seed:T,k2sig:_}}function W(E,h,l={}){let{seed:p,k2sig:x}=zt(E,h,l);return hn(n.outputLen,i.BYTES,f)(p,x).toBytes(l.format)}function Ut(E,h,l,p={}){let{lowS:x,prehash:B,format:v}=Me(p,L);if(l=N(l,void 0,"publicKey"),h=bt(h,B),!vt(E)){let m=E instanceof K?", use sig.toBytes()":"";throw new Error("verify expects Uint8Array signature"+m)}ft(E,v);try{let m=K.fromBytes(E,v),O=t.fromBytes(l);if(O.is0()||x&&m.hasHighS())return!1;let{r:T,s:U}=m,_=gt(h),H=i.inv(U),D=i.create(_*H),j=i.create(T*H),P=t.BASE.mulAddUnsafe(D,O,j);if(P.is0())return!1;let C=P.toAffine();return!(i.create(C.x)!==T||v==="recovered"&&m.recovery!==Y(C.x,C.y,T))}catch{return!1}}function ct(E,h,l={}){let{prehash:p}=Me(l,L);return h=bt(h,p),K.fromBytes(E,"recovered").recoverPublicKey(h).toBytes()}return Object.freeze({keygen:b,getPublicKey:y,getSharedSecret:A,utils:S,lengths:R,Point:t,sign:W,verify:Ut,recoverPublicKey:ct,Signature:K,hash:n})}/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */var Dr={p:BigInt("0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff"),n:BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"),h:BigInt(1),a:BigInt("0xffffffff00000001000000000000000000000000fffffffffffffffffffffffc"),b:BigInt("0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b"),Gx:BigInt("0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296"),Gy:BigInt("0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5")};var Nr=Dn(Dr),Nt=Mn(Nr,Xt);/*! noble-ciphers - MIT License (c) 2023 Paul Miller (paulmillr.com) */function Pe(t){return t instanceof Uint8Array||ArrayBuffer.isView(t)&&t.constructor.name==="Uint8Array"&&"BYTES_PER_ELEMENT"in t&&t.BYTES_PER_ELEMENT===1}var de=t=>t?`"${t}" `:"";function kr(t,e=""){if(typeof t!="boolean")throw new TypeError(de(e)+"expected boolean, got type="+typeof t);return t}function he(t,e=""){if(typeof t!="number")throw new TypeError(de(e)+"expected number, got "+typeof t);if(!Number.isSafeInteger(t)||t<0)throw new RangeError(de(e)+"expected integer >= 0, got "+t);return t}function M(t,e,r=""){if(Pe(t)&&(e===void 0||t.length===e))return t;e!==void 0&&he(e,"length");let n=Pe(t),o=e!==void 0?` of length ${e}`:"",s=n?`length=${t.length}`:`type=${typeof t}`,f=de(r)+"expected Uint8Array"+o+", got "+s;throw n?new RangeError(f):new TypeError(f)}function pe(t,e=!0){if(t.destroyed)throw new Error("hash was destroyed");if(e&&t.finished)throw new Error("digest() was already called")}function Mr(t,e){M(t,void 0,"output");let r=e.outputLen;if(!(t.length>=r))throw new RangeError('"output" expected length >= '+r)}function ze(t,e){if(Mr(t,e),!_t(t))throw new Error("invalid output, must be aligned")}function jn(t){return new Uint8Array(t.buffer,t.byteOffset,t.byteLength)}function it(t){return new Uint32Array(t.buffer,t.byteOffset,Math.floor(t.byteLength/4))}function et(...t){for(let e=0;e<t.length;e++)t[e].fill(0)}function Rt(t){return new DataView(t.buffer,t.byteOffset,t.byteLength)}var Lt=new Uint8Array(new Uint32Array([287454020]).buffer)[0]===68;function Ze(t){return t<<24&4278190080|t<<8&16711680|t>>>8&65280|t>>>24&255}var F=Lt?t=>t:t=>Ze(t)>>>0;function jr(t){for(let e=0;e<t.length;e++)t[e]=Ze(t[e]);return t}var kt=Lt?t=>t:jr;function qn(t,e){if(t=M(t),e=M(e),t.length!==e.length)return!1;let r=0;for(let n=0;n<t.length;n++)r|=t[n]^e[n];return r===0}function Ke(t,e,r){let n=e,o=r||(()=>[]),s=(c,i)=>n(i,...o(c)).update(c).digest(),f=n(new Uint8Array(t),...o(new Uint8Array(0)));return s.outputLen=f.outputLen,s.blockLen=f.blockLen,s.create=(c,...i)=>n(c,...i),s}var Pn=(t,e)=>{function r(n,...o){if(M(n,void 0,"key"),t.nonceLength!==void 0){let d=o[0];M(d,t.varSizeNonce?void 0:t.nonceLength,"nonce")}let s=t.tagLength,f=t.nonceLength!==void 0?1:0;if(!t.withAAD){for(let d=f;d<o.length;d++)if(Pe(o[d]))throw new Error("AAD not supported")}t.withAAD&&o[f]!==void 0&&M(o[f],void 0,"AAD");let c=e(n,...o),i=(d,g)=>{if(g!==void 0){if(d!==2)throw new Error("cipher output not supported");M(g,void 0,"output")}},a=!1;return{encrypt(d,g){if(a)throw new Error("cannot encrypt() twice with same key + nonce");return a=!0,M(d,void 0,"data"),i(c.encrypt.length,g),c.encrypt(d,g)},decrypt(d,g){if(M(d,void 0,"data"),s&&d.length<s)throw new Error('"ciphertext" expected length >= tagLength='+s);return i(c.decrypt.length,g),c.decrypt(d,g)}}}return Object.assign(r,t),r};function zn(t,e,r=!0){if(e===void 0)return new Uint8Array(t);if(M(e,t,"output"),r&&!_t(e))throw new Error("invalid output, must be aligned");return e}function Zn(t,e,r){he(t),he(e),kr(r);let n=new Uint8Array(16),o=Rt(n);return o.setBigUint64(0,BigInt(e),r),o.setBigUint64(8,BigInt(t),r),n}function _t(t){return t.byteOffset%4===0}function mt(t){return Uint8Array.from(M(t))}var Et=16,Kn=new Uint8Array(16),Mt=it(Kn),qr=225,Pr=(t,e,r,n)=>{let o=n&1;return{s3:r<<31|n>>>1,s2:e<<31|r>>>1,s1:t<<31|e>>>1,s0:t>>>1^qr<<24&-(o&1)}},ge=t=>(t>>>0&255)<<24|(t>>>8&255)<<16|(t>>>16&255)<<8|t>>>24&255|0;var zr=t=>t>64*1024?8:t>1024?4:2,$e=class{constructor(e,r){w(this,"blockLen",Et);w(this,"outputLen",Et);w(this,"s0",0);w(this,"s1",0);w(this,"s2",0);w(this,"s3",0);w(this,"finished",!1);w(this,"destroyed",!1);w(this,"t");w(this,"W");w(this,"windowSize");M(e,16,"key"),e=mt(e);let n=Rt(e),o=n.getUint32(0,!1),s=n.getUint32(4,!1),f=n.getUint32(8,!1),c=n.getUint32(12,!1),i=[];for(let y=0;y<128;y++)i.push({s0:ge(o),s1:ge(s),s2:ge(f),s3:ge(c)}),{s0:o,s1:s,s2:f,s3:c}=Pr(o,s,f,c);let a=zr(r||1024);if(![1,2,4,8].includes(a))throw new Error("ghash: invalid window size, expected 2, 4 or 8");this.W=a;let d=128/a,g=this.windowSize=2**a,b=[];for(let y=0;y<d;y++)for(let A=0;A<g;A++){let S=0,R=0,L=0,z=0;for(let k=0;k<a;k++){if(!(A>>>a-k-1&1))continue;let{s0:X,s1:Y,s2:pt,s3:ft}=i[a*y+k];S^=X,R^=Y,L^=pt,z^=ft}b.push({s0:S,s1:R,s2:L,s3:z})}this.t=b}_updateBlock(e,r,n,o){e^=this.s0,r^=this.s1,n^=this.s2,o^=this.s3;let{W:s,t:f,windowSize:c}=this,i=0,a=0,u=0,d=0,g=(1<<s)-1,b=0;for(let y of[e,r,n,o])for(let A=0;A<4;A++){let S=y>>>8*A&255;for(let R=8/s-1;R>=0;R--){let L=S>>>s*R&g,{s0:z,s1:k,s2:G,s3:X}=f[b*c+L];i^=z,a^=k,u^=G,d^=X,b+=1}}this.s0=i,this.s1=a,this.s2=u,this.s3=d}update(e){pe(this),M(e),e=mt(e);let r=it(e),n=Math.floor(e.length/Et),o=e.length%Et;for(let s=0;s<n;s++)this._updateBlock(F(r[s*4+0]),F(r[s*4+1]),F(r[s*4+2]),F(r[s*4+3]));return o&&(Kn.set(e.subarray(n*Et)),this._updateBlock(F(Mt[0]),F(Mt[1]),F(Mt[2]),F(Mt[3])),et(Mt)),this}destroy(){this.destroyed=!0;let{t:e}=this;for(let r of e)r.s0=0,r.s1=0,r.s2=0,r.s3=0}digestInto(e){pe(this),ze(e,this),this.finished=!0;let{s0:r,s1:n,s2:o,s3:s}=this,f=it(e);f[0]=r,f[1]=n,f[2]=o,f[3]=s,Lt||kt(f.subarray(0,Et/4))}digest(){let e=new Uint8Array(Et);return this.digestInto(e),this.destroy(),e}};var We=Ke(16,(t,e)=>new $e(t,e),t=>[t.length]);var Ve=16,Zr=4,be=new Uint8Array(Ve);var Kr=283;function $r(t){if(![16,24,32].includes(t.length))throw new Error('"aes key" expected Uint8Array of length 16/24/32, got length='+t.length)}function Ge(t){return t<<1^Kr&-(t>>7)}function $n(t,e){let r=0;for(;e>0;e>>=1)r^=t&-(e&1),t=Ge(t);return r}var Wr=(()=>{let t=new Uint8Array(256);for(let r=0,n=1;r<256;r++,n^=Ge(n))t[r]=n;let e=new Uint8Array(256);e[0]=99;for(let r=0;r<255;r++){let n=t[255-r];n|=n<<8,e[t[r]]=(n^n>>4^n>>5^n>>6^n>>7^99)&255}return et(t),e})();var Yr=t=>t<<24|t>>>8,Ye=t=>t<<8|t>>>24;function Vr(t,e){if(t.length!==256)throw new Error("wrong sbox length");let r=new Uint32Array(256).map((a,u)=>e(t[u])),n=r.map(Ye),o=n.map(Ye),s=o.map(Ye),f=new Uint32Array(256*256),c=new Uint32Array(256*256),i=new Uint16Array(256*256);for(let a=0;a<256;a++)for(let u=0;u<256;u++){let d=a*256+u;f[d]=r[a]^n[u],c[d]=o[a]^s[u],i[d]=t[a]<<8|t[u]}return{sbox:t,sbox2:i,T0:r,T1:n,T2:o,T3:s,T01:f,T23:c}}var Yn=Vr(Wr,t=>$n(t,3)<<24|t<<16|t<<8|$n(t,2));var Gr=(()=>{let t=new Uint8Array(16);for(let e=0,r=1;e<16;e++,r=Ge(r))t[e]=r;return t})();function Xr(t){M(t);let e=t.length;$r(t);let{sbox2:r}=Yn,n=[];(!Lt||!_t(t))&&n.push(t=mt(t));let o=kt(it(t)),s=o.length,f=i=>jt(r,i,i,i,i),c=new Uint32Array(e+28);c.set(o);for(let i=s;i<c.length;i++){let a=c[i-1];i%s===0?a=f(Yr(a))^Gr[i/s-1]:s>6&&i%s===4&&(a=f(a)),c[i]=c[i-s]^a}return et(...n),c}function we(t,e,r,n,o,s){return t[r<<8&65280|n>>>8&255]^e[o>>>8&65280|s>>>24&255]}function jt(t,e,r,n,o){return t[e&255|r&65280]|t[n>>>16&255|o>>>16&65280]<<16}function Wn(t,e,r,n,o){let{sbox2:s,T01:f,T23:c}=Yn,i=0;e^=t[i++],r^=t[i++],n^=t[i++],o^=t[i++];let a=t.length/4-2;for(let y=0;y<a;y++){let A=t[i++]^we(f,c,e,r,n,o),S=t[i++]^we(f,c,r,n,o,e),R=t[i++]^we(f,c,n,o,e,r),L=t[i++]^we(f,c,o,e,r,n);e=A,r=S,n=R,o=L}let u=t[i++]^jt(s,e,r,n,o),d=t[i++]^jt(s,r,n,o,e),g=t[i++]^jt(s,n,o,e,r),b=t[i++]^jt(s,o,e,r,n);return{s0:u,s1:d,s2:g,s3:b}}function xe(t,e,r,n,o){M(r,Ve,"nonce"),M(n),o=zn(n.length,o);let s=r,f=it(s),c=Rt(s),i=it(n),a=it(o),u=e?0:12,d=n.length,g=c.getUint32(u,e);for(let y=0;y+4<=i.length;y+=4){let{s0:A,s1:S,s2:R,s3:L}=Wn(t,F(f[0]),F(f[1]),F(f[2]),F(f[3]));a[y+0]=i[y+0]^F(A),a[y+1]=i[y+1]^F(S),a[y+2]=i[y+2]^F(R),a[y+3]=i[y+3]^F(L),g=g+1>>>0,c.setUint32(u,g,e)}let b=Ve*Math.floor(i.length/Zr);if(b<d){let{s0:y,s1:A,s2:S,s3:R}=Wn(t,F(f[0]),F(f[1]),F(f[2]),F(f[3])),L=new Uint32Array([y,A,S,R]);kt(L);let z=jn(L);for(let k=b,G=0;k<d;k++,G++)o[k]=n[k]^z[G];et(L)}return o}function Qr(t,e,r,n,o){let s=o?o.length:0,f=t.create(r,n.length+s);o&&f.update(o);let c=Zn(8*n.length,8*s,e);f.update(n),f.update(c);let i=f.digest();return et(c),i}var Vn=Pn({blockSize:16,nonceLength:12,tagLength:16,withAAD:!0,varSizeNonce:!0},function(e,r,n){if(r.length<8)throw new Error("aes/gcm: invalid nonce length");let o=16;function s(c,i,a){let u=Qr(We,!1,c,a,n);for(let d=0;d<i.length;d++)u[d]^=i[d];return u}function f(){let c=Xr(e),i=be.slice(),a=be.slice();if(xe(c,!1,a,a,i),r.length===12)a.set(r);else{let d=be.slice();Rt(d).setBigUint64(8,BigInt(r.length*8),!1);let b=We.create(i).update(r).update(d);b.digestInto(a),b.destroy()}let u=xe(c,!1,a,be);return{xk:c,authKey:i,counter:a,tagMask:u}}return{encrypt(c){let{xk:i,authKey:a,counter:u,tagMask:d}=f(),g=new Uint8Array(c.length+o),b=[i,a,u,d];_t(c)||b.push(c=mt(c)),xe(i,!1,u,c,g.subarray(0,c.length));let y=s(a,d,g.subarray(0,g.length-o));return b.push(y),g.set(y,c.length),et(...b),g},decrypt(c){let{xk:i,authKey:a,counter:u,tagMask:d}=f(),g=[i,a,d,u];_t(c)||g.push(c=mt(c));let b=c.subarray(0,-o),y=c.subarray(-o),A=s(a,d,b);if(g.push(A),!qn(A,y))throw et(...g),new Error("aes-gcm: invalid tag");let S=xe(i,!1,u,b);return et(...g),S}}});var Jr=t=>Nt.utils.isValidSecretKey(t),to=t=>Nt.getPublicKey(t,!1),eo=(t,e)=>Nt.getSharedSecret(t,e,!1).slice(1,33),no=(t,e)=>Nt.sign(t,e,{prehash:!0,lowS:!0,format:"compact"}),ro=(t,e)=>ue(Xt,t,e),oo=(t,e,r)=>Vn(t,e).encrypt(r);return sr(so);})();
// END GENERATED WEB PUSH CRYPTO
