const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

class Sheet {
  constructor(headers) { this.values = [headers]; this.writes = 0; this.clears = 0; this.reads = 0; }
  getLastRow() { let n = this.values.length; while (n && this.values[n - 1].every(v => v === '')) n--; return n; }
  getLastColumn() { return this.values[0]?.length || 0; }
  getDataRange() { this.reads++; return this.getRange(1, 1, Math.max(1, this.getLastRow()), this.getLastColumn()); }
  getRange(row, col, rows = 1, cols = 1) {
    return {
      getValues: () => Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => this.values[row - 1 + r]?.[col - 1 + c] ?? '')),
      setValues: values => { this.writes++; values.forEach((cells, r) => cells.forEach((v, c) => { this.values[row - 1 + r] ||= []; this.values[row - 1 + r][col - 1 + c] = v; })); },
      clearContent: () => { this.clears++; for (let r = row - 1; r < row - 1 + rows; r++) for (let c = col - 1; c < col - 1 + cols; c++) { this.values[r] ||= []; this.values[r][c] = ''; } }
    };
  }
  appendRow(row) { this.values[this.getLastRow()] = [...row]; }
  deleteRow(row) { this.values.splice(row - 1, 1); }
}

function createHarness() {
  const sheets = new Map(); const props = new Map(); const triggers = []; let locked = false;
  const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
  const spreadsheet = { getSheetByName: name => sheets.get(name), insertSheet: name => { const s = new Sheet([]); s.values = []; sheets.set(name, s); return s; } };
  const lock = { waitLock() { if (locked) throw new Error('Nested lock'); locked = true; }, tryLock() { if (locked) return false; locked = true; return true; }, releaseLock() { locked = false; } };
  const context = vm.createContext({
    console,
    SpreadsheetApp: { getActive: () => spreadsheet, flush() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => props.get(key) || null, setProperty: (key, value) => props.set(key, value), setProperties: values => Object.entries(values).forEach(([key, value]) => props.set(key, value)) }) },
    LockService: { getScriptLock: () => lock },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' }, computeDigest: (_, v) => [...crypto.createHash('sha256').update(String(v)).digest()], getUuid: () => crypto.randomUUID(),
      newBlob: value => ({ getBytes: () => [...Buffer.from(String(value), 'utf8')] }),
      base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64url'),
      base64DecodeWebSafe: value => [...Buffer.from(value, 'base64url')]
    },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: text => ({ text, setMimeType() { return this; } }) },
    ScriptApp: { getProjectTriggers: () => triggers, newTrigger: name => ({ timeBased() { return this; }, everyMinutes() { return this; }, create() { const trigger = { getHandlerFunction: () => name, getUniqueId: () => crypto.randomUUID() }; triggers.push(trigger); return trigger; } }) },
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => 200, getContentText: () => JSON.stringify({ sent: 1, failed: 0 }) }), fetchAll: requests => requests.map(() => ({ getResponseCode: () => 201 })) }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'code.gs'), 'utf8'), context);
  context.setup_();
  const put = (sheet, obj) => context.appendObj_(sheet, obj);
  const user = (id, email, role, token) => put('Users', { id, email, role, token, active: true, passwordHash: hash('password123'), tokenExpiresAt: Date.now() + 3600000 });
  user('walter-id', 'walter@example.com', 'user', 'walter-token');
  user('operator-id', 'operator@example.com', 'admin', 'operator-token');
  const call = (action, data = {}, token = 'walter-token') => JSON.parse(context.handleRequest_({ parameter: {}, postData: { contents: JSON.stringify({ action, token, ...data }) } }).text);
  const record = (id, sectionId = 'game_pool') => ({ id, kidName: `Niño ${id}`, parentName: 'Responsable', parentPhone: '3001234567', durationMinutes: 15, price: 5000, startTime: Date.now(), endTime: Date.now() + 900000, isActive: true, sectionId, sectionName: sectionId === 'game_pool' ? 'Piscina de pelotas' : 'Carros', updatedAt: Date.now() });
  return { context, sheets, props, triggers, call, put, hash, record };
}
module.exports = { createHarness };
