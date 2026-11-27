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
const WEB_PUSH_PUBLIC_KEY = '';
const WEB_PUSH_RELAY_URL = '';
const WEB_PUSH_RELAY_TOKEN = '';
let SETUP_READY = false;
const READ_ACTIONS = ['health', 'bootstrap', 'sync', 'listUsers', 'getPushConfig', 'verifySectionPassword'];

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
  try {
    const payload = parsePayload_(e);
    const action = payload.action || (e.parameter && e.parameter.action);
    lock.waitLock(5000);
    locked = true;
    setup_();

    // Polls with no changes avoid reading and serializing the records sheet.
    if (action === 'sync') {
      const user = requireAuth_(payload.token);
      if (payload.revision && payload.revision === stateRevision_()) {
        return json_({ ok: true, unchanged: true, revision: stateRevision_(), user: publicUser_(user) });
      }
    }
    if (action === 'sendExpiredPushAlerts') {
      requireAuth_(payload.token);
      lock.releaseLock();
      locked = false;
      return json_({ ...sendExpiredPushAlerts_(payload.recordIds || []), apiVersion: 5 });
    }
    const result = dispatchRequest_(action, payload);
    if (result.ok && READ_ACTIONS.indexOf(action) === -1 && action !== 'sendExpiredPushAlerts' && action !== 'savePushSubscription') bumpRevision_();
    return json_({ ...result, apiVersion: 5, revision: stateRevision_() });
  } catch (err) {
    return json_({ ok: false, error: err.message || String(err), code: err.code || 'REQUEST_FAILED' });
  } finally {
    if (locked) lock.releaseLock();
  }
}

function dispatchRequest_(action, payload) {

    if (action === 'health') return { ok: true, needsSetup: !hasUsers_() };
    if (action === 'login') return login_(payload);

    const user = requireAuth_(payload.token);

    switch (action) {
      case 'bootstrap':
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
  return {
    ok: true,
    publicKey: getPushPublicKey_(),
    relayReady: !!(getPushRelayUrl_() && getPushRelayToken_() && getPushPublicKey_())
  };
}

function getPushPublicKey_() {
  return PropertiesService.getScriptProperties().getProperty('WEB_PUSH_PUBLIC_KEY') || WEB_PUSH_PUBLIC_KEY;
}

function getPushRelayUrl_() {
  return PropertiesService.getScriptProperties().getProperty('WEB_PUSH_RELAY_URL') || WEB_PUSH_RELAY_URL;
}

function getPushRelayToken_() {
  return PropertiesService.getScriptProperties().getProperty('WEB_PUSH_RELAY_TOKEN') || WEB_PUSH_RELAY_TOKEN;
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

function getRecords_() {
  return rows_(SHEETS.records).map(r => ({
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
    updatedAt: Number(r.updatedAt || 0)
    ,
    serviceId: r.serviceId || '',
    serviceName: r.serviceName || '',
    sectionId: r.sectionId || 'game_pool',
    sectionName: r.sectionName || 'Piscina de pelotas'
  }));
}

function createRecord_(input) {
  if (!input || typeof input !== 'object') throw new Error('Registro requerido');
  const existing = input.id && getRecords_().find(r => r.id === input.id);
  if (existing) return existing;
  const now = Date.now();
  const service = input.serviceId ? getServices_().find(item => item.id === input.serviceId && item.active) : null;
  const section = input.sectionId ? getSections_().find(item => item.id === input.sectionId && item.active) : getDefaultSection_();
  if (!section || !getSections_().some(s => s.id === section.id && s.active)) throw new Error('Seccion no valida');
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

// Run once from the Apps Script editor after configuring the push relay.
function installNotificationTrigger() {
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'checkExpiredAndPush')) {
    ScriptApp.newTrigger('checkExpiredAndPush').timeBased().everyMinutes(1).create();
  }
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
    result = deliverPushThroughRelay_(subscriptions, payload);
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
  const pushed = {};
  rows_(SHEETS.records).forEach(row => { pushed[row.id] = Number(row.pushAlertedEndTime || 0); });
  return getRecords_().filter(record => {
    if (!record.isActive || Number(record.endTime || 0) > now) return false;
    if (selectedSet && !selectedSet[record.id]) return false;
    return pushed[record.id] !== Number(record.endTime);
  });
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
