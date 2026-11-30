const API_URL = 'https://script.google.com/macros/s/AKfycbw7_opzWDYDFePHCTpjC9UMohlqR5UGPKqBf1UdaWyOsUprHUOfMJTfyByKW-L05ckcXQ/exec';
const APP_CACHE_KEY = 'piscinaAppCacheV2';
const NOTIFICATION_PREF_KEY = 'piscinaNotificationsEnabled';
const APP_VERSION = '__PISCINA_APP_VERSION__';
const API_TIMEOUT_MS = 18000;
const DEFAULT_APP_NAME = 'PISCINA DE PELOTAS';
const DEFAULT_SECTION_ID = 'game_pool';
const DEFAULT_SERVICES = [
    { id: 'svc_15', name: '15 Minutos', durationMinutes: 15, price: 5000, active: true },
    { id: 'svc_30', name: '30 Minutos', durationMinutes: 30, price: 8000, active: true },
    { id: 'svc_60', name: '1 Hora', durationMinutes: 60, price: 15000, active: true }
];
const DEFAULT_SECTIONS = [
    { id: DEFAULT_SECTION_ID, name: 'Piscina de pelotas', active: true, passwordHash: '', hasPassword: false }
];
const cachedApp = JSON.parse(localStorage.getItem(APP_CACHE_KEY) || '{}');
let runtimePushPublicKey = '';
let stateRevision = '';
let pendingMutations = 0;
let mutationEpoch = 0;
let liveSyncTimer;
let liveSyncRunning = false;
let liveSyncFailures = 0;
let liveChannel;
let pushReady = false;
let backgroundNotificationsReady = false;
let restoringPushSubscription;
let pushRestoreCheckedAt = 0;
let legacySync = false;
const READ_ACTIONS = new Set(['health', 'bootstrap', 'sync', 'getPushConfig', 'verifySectionPassword', 'listUsers']);
const USE_LOCAL_RECORD_CACHE = !API_URL.trim();

// State Management
let appState = {
    records: USE_LOCAL_RECORD_CACHE ? (cachedApp.records || JSON.parse(localStorage.getItem('piscinaRecords')) || []) : [],
    users: cachedApp.users || [],
    services: cachedApp.services || DEFAULT_SERVICES,
    sections: cachedApp.sections || DEFAULT_SECTIONS,
    settings: cachedApp.settings || { appName: DEFAULT_APP_NAME },
    cacheUpdatedAt: Number(cachedApp.updatedAt || 0),
    token: localStorage.getItem('piscinaToken') || '',
    currentUser: USE_LOCAL_RECORD_CACHE ? (cachedApp.currentUser || null) : null,
    activeSectionId: localStorage.getItem('piscinaActiveSectionId') || cachedApp.activeSectionId || DEFAULT_SECTION_ID,
    needsSetup: false,
    activeSearchTerm: '',
    activePage: 1,
    activePageSize: 4,
    theme: localStorage.getItem('piscinaTheme') || 'light',
    alertedIds: new Set(),
    selectionMode: false,
    selectedExpiredIds: new Set(),
    finishQueue: JSON.parse(localStorage.getItem('piscinaFinishQueue') || '[]'),
    syncingFinishes: false,
    syncRetryTimer: null,
    notificationsEnabled: localStorage.getItem(NOTIFICATION_PREF_KEY) === 'true' || (localStorage.getItem(NOTIFICATION_PREF_KEY) !== 'false' && 'Notification' in window && Notification.permission === 'granted'),
    wakeLock: null,
    recoveredPasswords: {}
};
appState.historyPage = 1;
appState.historyPageSize = 40;
appState.historySelection = new Set();
appState.soonAlerted = new Set();
appState.adminPanel = 'history';
appState.deletingRecords = false;

function saveState() {
    if (USE_LOCAL_RECORD_CACHE) localStorage.setItem('piscinaRecords', JSON.stringify(appState.records));
    else localStorage.removeItem('piscinaRecords');
    saveAppCache();
}

function saveAppCache() {
    localStorage.setItem(APP_CACHE_KEY, JSON.stringify({
        records: USE_LOCAL_RECORD_CACHE ? appState.records : [],
        users: appState.users,
        services: appState.services,
        sections: appState.sections,
        settings: appState.settings,
        currentUser: appState.currentUser,
        activeSectionId: appState.activeSectionId,
        updatedAt: Date.now()
    }));
}

function isRemoteMode() {
    return API_URL.trim().length > 0;
}

let loaderMessageTimer;
function setLoading(isLoading) {
    const loader = document.getElementById('global-loader');
    clearTimeout(loaderMessageTimer);
    if (loader) loader.style.display = isLoading ? 'grid' : 'none';
    document.getElementById('login-view').inert = isLoading;
    if (isLoading) {
        document.getElementById('loader-message').textContent = 'Un momento, la diversión ya viene.';
        loaderMessageTimer = setTimeout(() => {
            document.getElementById('loader-message').textContent = navigator.onLine
                ? 'Seguimos preparando tu acceso. Gracias por esperar.'
                : 'Conecta tu dispositivo a Wi-Fi o datos para continuar.';
        }, 7000);
    }
}

function isConnectionInterruption(error) {
    return !!(error.connection || error.busy);
}

function connectionMessage() {
    return navigator.onLine
        ? 'La conexión está tomando una pausa. Puedes volver a intentar en un momento.'
        : 'Conecta tu dispositivo a Wi-Fi o datos y vuelve a intentar.';
}

function showLoginNotice(error) {
    // Health checks can finish after a successful login or a more recent attempt.
    if (appState.currentUser) return;
    loginError.textContent = error.code === 'AUTH_REQUIRED'
        ? 'Ingresa de nuevo para continuar.'
        : /credenciales invalidas/i.test(error.message)
            ? 'Revisa tu correo y contraseña para continuar.' : error.message;
}

function showRequestNotice(error, title, suffix = '') {
    return showAlert(`${error.message}${suffix}`, isConnectionInterruption(error) ? 'Conexión en pausa' : title,
        isConnectionInterruption(error) ? 'info' : 'warning');
}

async function apiRequest(action, data = {}) {
    if (!isRemoteMode()) return null;
    const mutation = !READ_ACTIONS.has(action);
    if (mutation) { pendingMutations++; mutationEpoch++; }
    const requestToken = data.token || appState.token;
    try {
        for (let attempt = 0; ; attempt++) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
            try {
                if (!navigator.onLine) {
                    const error = new Error(connectionMessage());
                    error.connection = true;
                    throw error;
                }
                const response = await fetch(API_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                    body: JSON.stringify({ action, token: requestToken, ...data }),
                    signal: controller.signal
                });
                if (!response.ok) {
                    const error = new Error('El acceso está en pausa. Vuelve a intentar en un momento.');
                    error.transient = response.status >= 500 || response.status === 429 || response.status === 408;
                    error.connection = error.transient;
                    throw error;
                }
                let result;
                try { result = await response.json(); }
                catch (error) { error.transient = true; throw error; }
                if (!result || typeof result.ok !== 'boolean') {
                    const error = new Error(connectionMessage());
                    error.transient = true;
                    throw error;
                }
                if (!result.ok) {
                    const error = new Error(result.error || 'Error en el API');
                    error.code = result.code;
                    // Older deployments return Google's lock timeout without a code.
                    error.busy = result.code === 'SERVER_BUSY' || /Lock timeout|tiempo de espera.*bloqueo|bloqueo.*demasiado tiempo/i.test(error.message);
                    if (error.code === 'AUTH_REQUIRED' && requestToken === appState.token) clearAuthenticatedState();
                    throw error;
                }
                return result;
            } catch (error) {
                const idempotent = READ_ACTIONS.has(action) || action === 'createRecord' && !!data.record?.id;
                const transient = error.name === 'AbortError' || error instanceof TypeError || error.transient;
                // A normal login can recover once; never replay setup or other writes after a lost response.
                const retryLogin = action === 'login' && !appState.needsSetup && attempt < 1 && transient;
                if (attempt < 3 && navigator.onLine && (error.busy || idempotent && transient || retryLogin)) {
                    clearTimeout(timeout);
                    await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt + Math.random() * 400));
                    continue;
                }
                if (transient || error.connection || error.busy) {
                    // DOMException.message from an aborted fetch is read-only.
                    const notice = new Error(connectionMessage(), { cause: error });
                    notice.connection = true;
                    notice.code = error.code;
                    notice.busy = error.busy;
                    throw notice;
                }
                throw error;
            } finally { clearTimeout(timeout); }
        }
    } finally {
        if (mutation) {
            pendingMutations--;
            mutationEpoch++;
            liveChannel?.postMessage({ type: 'changed' });
            scheduleLiveSync(250);
        }
    }
}

async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    try {
        return await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    } catch (error) {
        return null;
    }
}

function urlBase64ToUint8Array(value) {
    const padding = '='.repeat((4 - value.length % 4) % 4);
    const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    return Uint8Array.from([...raw].map(char => char.charCodeAt(0)));
}

async function subscribeToPushNotifications() {
    const publicKey = await getRuntimePushPublicKey();
    if (!publicKey || !('serviceWorker' in navigator) || !('PushManager' in window)) return null;
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    if (existing) {
        const previousKey = existing.options?.applicationServerKey;
        const expectedKey = urlBase64ToUint8Array(publicKey);
        if (!previousKey || [...new Uint8Array(previousKey)].every((value, index) => value === expectedKey[index]) && previousKey.byteLength === expectedKey.byteLength) return existing;
        await existing.unsubscribe();
        if (appState.token) await apiRequest('removePushSubscription', { endpoint: existing.endpoint });
    }
    return registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
    });
}

async function getRuntimePushPublicKey() {
    if (runtimePushPublicKey) return runtimePushPublicKey;
    if (!isRemoteMode() || !appState.token) return '';
    try {
        const config = await apiRequest('getPushConfig');
        runtimePushPublicKey = config.publicKey || '';
    } catch (error) {
        runtimePushPublicKey = '';
    }
    return runtimePushPublicKey;
}

function syncExpiredPushAlerts(recordIds) {
    if (!recordIds.length || !isRemoteMode() || !appState.token) return;
    const needsFallback = pushReady;
    apiRequest('sendExpiredPushAlerts', { recordIds }).then(result => {
        if (needsFallback && result.relayReady === false) notifyExpiredRecords(recordIds, true);
    }).catch(() => { if (needsFallback) notifyExpiredRecords(recordIds, true); });
}

function applyRemoteState(result) {
    if (result.user) appState.currentUser = result.user;
    if (result.needsSetup !== undefined) {
        appState.needsSetup = !!result.needsSetup;
        renderLoginMode();
    }
    if (result.sections && JSON.stringify(result.sections) !== JSON.stringify(appState.sections)) {
        appState.sections = normalizeSections(result.sections);
        ensureActiveSection();
        renderSectionSwitcher();
        renderSections();
    }
    if (result.records) {
        appState.records = result.records.map(record => ({
            ...record,
            sectionId: record.sectionId || DEFAULT_SECTION_ID,
            sectionName: record.sectionName || getSectionName(record.sectionId || DEFAULT_SECTION_ID)
        }));
        const pendingFinishIds = new Set(appState.finishQueue.map(item => item.id));
        appState.records.forEach(record => {
            if (pendingFinishIds.has(record.id)) record.isActive = false;
        });
        const existingIds = new Set(appState.records.map(r => r.id));
        appState.finishQueue = appState.finishQueue.filter(item => existingIds.has(item.id));
        appState.historySelection = new Set([...appState.historySelection].filter(id => existingIds.has(id)));
        persistFinishQueue();
        saveState();
    }
    if (result.services && JSON.stringify(result.services) !== JSON.stringify(appState.services)) {
        appState.services = normalizeServices(result.services);
        renderServiceOptions();
        renderServices();
    }
    if (result.settings && JSON.stringify(result.settings) !== JSON.stringify(appState.settings)) {
        appState.settings = { ...appState.settings, ...result.settings };
        applyBranding();
    }
    if (result.users && JSON.stringify(result.users) !== JSON.stringify(appState.users)) {
        appState.users = result.users;
        renderUsers();
    }
    if (result.records && result.revision) stateRevision = result.revision;
    applyRoleVisibility();
    renderSessionUser();
    saveAppCache();
}

// DOM Elements
const views = document.querySelectorAll('.view');
const navBtns = document.querySelectorAll('.nav-btn');
const addKidBtn = document.getElementById('add-kid-btn');
const regFormContainer = document.getElementById('reg-form-container');
const addKidForm = document.getElementById('add-kid-form');
const cancelAddBtn = document.getElementById('cancel-add');
const activeKidsGrid = document.getElementById('active-kids-grid');
const activeCount = document.getElementById('active-count');
const activeSearchInput = document.getElementById('active-search-input');
const activePagination = document.getElementById('active-pagination');
const activePageSummary = document.getElementById('active-page-summary');
const themeToggleBtn = document.getElementById('theme-toggle-btn');
const adminThemeToggleBtn = document.getElementById('admin-theme-toggle-btn');
const notificationToggleBtn = document.getElementById('notification-toggle-btn');
const loginForm = document.getElementById('login-form');
const loginError = document.getElementById('login-error');
const loginTitle = document.getElementById('login-title');
const loginSubtitle = document.getElementById('login-subtitle');
const loginSubmit = document.getElementById('login-submit');
const logoutBtn = document.getElementById('logout-btn');
const userForm = document.getElementById('user-form');
const usersList = document.getElementById('users-list');
const usersToggle = document.getElementById('users-toggle');
const usersPanel = document.getElementById('users-panel');
const alarmAudio = new Audio('sound/alarm.mp3');
alarmAudio.preload = 'auto';

// Admin Elements
const totalIncomeEl = document.getElementById('total-income');
const totalKidsServedEl = document.getElementById('total-kids-served');
const historyListEl = document.getElementById('history-list');
const filterBtns = document.querySelectorAll('.filter-btn');
const searchInput = document.getElementById('search-input');
const exportHistoryPdfBtn = document.getElementById('export-history-pdf');
const exportHistoryExcelBtn = document.getElementById('export-history-excel');
const selectExpiredBtn = document.getElementById('select-expired-btn');
const batchActionBar = document.getElementById('batch-action-bar');
const selectedExpiredCount = document.getElementById('selected-expired-count');
const cancelSelectionBtn = document.getElementById('cancel-selection-btn');
const finishSelectedBtn = document.getElementById('finish-selected-btn');
const syncStatus = document.getElementById('sync-status');
const timeSelect = document.getElementById('time-select');
const systemToggle = document.getElementById('system-toggle');
const systemPanel = document.getElementById('system-panel');
const settingsForm = document.getElementById('settings-form');
const appNameInput = document.getElementById('app-name-input');
const settingsSubmitBtn = document.getElementById('settings-submit-btn');
const settingsSaveFeedback = document.getElementById('settings-save-feedback');
const serviceForm = document.getElementById('service-form');
const serviceIdInput = document.getElementById('service-id');
const serviceNameInput = document.getElementById('service-name');
const serviceDurationInput = document.getElementById('service-duration');
const servicePriceInput = document.getElementById('service-price');
const cancelServiceEditBtn = document.getElementById('cancel-service-edit');
const servicesList = document.getElementById('services-list');
const sectionForm = document.getElementById('section-form');
const sectionIdInput = document.getElementById('section-id');
const sectionNameInput = document.getElementById('section-name');
const sectionPasswordInput = document.getElementById('section-password');
const cancelSectionEditBtn = document.getElementById('cancel-section-edit');
const sectionsList = document.getElementById('sections-list');
const sectionTabs = document.getElementById('section-tabs');
const adminSectionTabs = document.getElementById('admin-section-tabs');
const currentSectionLabel = document.getElementById('current-section-label');
const adminCurrentSectionLabel = document.getElementById('admin-current-section-label');
const systemModal = document.getElementById('system-modal');
const systemModalTitle = document.getElementById('system-modal-title');
const systemModalMessage = document.getElementById('system-modal-message');
const systemModalActions = document.getElementById('system-modal-actions');
const passwordModal = document.getElementById('password-modal');
const passwordModalClose = document.getElementById('password-modal-close');
const passwordChangeForm = document.getElementById('password-change-form');

// Edit Modal Elements
const editModal = document.getElementById('edit-modal');
const editKidForm = document.getElementById('edit-kid-form');
const cancelEditBtn = document.getElementById('cancel-edit');

// Initialize
async function init() {
    repairStaticTextEncoding();
    setupAdminWorkspace();
    registerServiceWorker();
    applyTheme();
    applyBranding();
    appState.sections = normalizeSections(appState.sections);
    ensureActiveSection();
    renderSectionSwitcher();
    renderServiceOptions();
    renderServices();
    renderSections();
    renderUsers();
    setupThemeToggle();
    setupNotifications();
    unlockAlarmOnFirstGesture();
    setupAuth();
    setupPasswordChangeModal();
    setupNavigation();
    setupForms();
    setupActiveSearch();
    setupAdminFilters();
    setupUserAdmin();
    setupSystemAdmin();
    setupBatchSelection();
    setupAssistant();
    setupLiveSync();
    setupAppUpdates();
    await bootstrapApp();
    await ensureUnlockedActiveSection();
    renderActiveKids();
    updateAdminDashboard('today');
    processFinishQueue();
    restoreAppUpdateView();
    restoreRegistrationDraft();
    startGlobalTimer();
}

// Format Currency
const currencyFormatter = new Intl.NumberFormat('es-CO', {
        style: 'currency',
        currency: 'COP',
        minimumFractionDigits: 0
});
const historySearchDateFormatter = new Intl.DateTimeFormat('es-CO', { dateStyle: 'short', timeStyle: 'short' });
const formatCurrency = amount => currencyFormatter.format(amount);

function parseCurrencyValue(value) {
    return Number(String(value || '').replace(/[^\d]/g, '')) || 0;
}

function formatCurrencyInput(input) {
    const value = parseCurrencyValue(input.value);
    input.value = value ? formatCurrency(value) : '';
}

function animateButtonSuccess(button, label = 'Guardado') {
    if (!button) return;
    const previous = button.innerHTML;
    button.classList.remove('btn-success-pop');
    button.offsetWidth;
    button.classList.add('btn-success-pop');
    button.innerHTML = `<i class="ph ph-check-circle"></i> ${label}`;
    setTimeout(() => {
        button.innerHTML = previous;
        button.classList.remove('btn-success-pop');
    }, 1050);
}

function setAppNameEditing(isEditing) {
    if (!appNameInput || !settingsSubmitBtn) return;
    appNameInput.disabled = !isEditing;
    settingsSubmitBtn.textContent = isEditing ? 'Guardar' : 'Actualizar nombre';
    settingsForm?.classList.toggle('is-editing', isEditing);
    if (isEditing) setTimeout(() => appNameInput.focus(), 80);
}

function showSettingsSavedFeedback() {
    if (!settingsSaveFeedback) return;
    settingsSaveFeedback.classList.remove('show');
    settingsSaveFeedback.offsetWidth;
    settingsSaveFeedback.classList.add('show');
    setTimeout(() => settingsSaveFeedback.classList.remove('show'), 1300);
}

function getAppName() {
    return String(appState.settings?.appName || DEFAULT_APP_NAME).trim() || DEFAULT_APP_NAME;
}

function applyBranding() {
    const appName = getAppName();
    document.title = appName;
    document.querySelectorAll('[data-app-name]').forEach(element => {
        element.textContent = appName.toUpperCase();
    });
    if (appNameInput && !settingsForm?.classList.contains('is-editing')) appNameInput.value = appName;
}

function normalizeServices(services) {
    const source = Array.isArray(services) ? services : DEFAULT_SERVICES;
    return source.map(service => ({
        id: String(service.id || `svc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
        name: String(service.name || `${Number(service.durationMinutes || 0)} Minutos`).trim(),
        durationMinutes: Number(service.durationMinutes || 0),
        price: Number(service.price || 0),
        active: service.active === undefined || service.active === true || service.active === 'TRUE' || service.active === 'true',
        createdAt: Number(service.createdAt || 0),
        updatedAt: Number(service.updatedAt || 0)
    })).filter(service => service.durationMinutes > 0);
}

function normalizeSections(sections) {
    const source = Array.isArray(sections) ? sections : DEFAULT_SECTIONS;
    const normalized = source.map((section, index) => ({
        id: String(section.id || `game_${Date.now()}_${index}`).trim(),
        name: String(section.name || `Juego ${index + 1}`).trim().slice(0, 36),
        active: section.active === undefined || section.active === true || section.active === 'TRUE' || section.active === 'true',
        passwordHash: String(section.passwordHash || ''),
        hasPassword: !!section.hasPassword || !!section.passwordHash,
        createdAt: Number(section.createdAt || 0),
        updatedAt: Number(section.updatedAt || 0)
    })).filter(section => section.id && section.name).slice(0, 5);
    return normalized;
}

function getActiveSections() {
    return normalizeSections(appState.sections).filter(section => section.active || isAdmin());
}

function getCurrentSection() {
    return getActiveSections().find(section => section.id === appState.activeSectionId) || getActiveSections()[0];
}

function getSectionName(sectionId = appState.activeSectionId) {
    const section = normalizeSections(appState.sections).find(item => item.id === sectionId);
    return section?.name || 'Sin juegos';
}

function ensureActiveSection() {
    appState.sections = normalizeSections(appState.sections);
    const activeSections = getActiveSections();
    if (!activeSections.some(section => section.id === appState.activeSectionId)) {
        appState.activeSectionId = activeSections[0]?.id || '';
    }
    localStorage.setItem('piscinaActiveSectionId', appState.activeSectionId);
}

function getRecordSectionId(record) {
    return String(record.sectionId || DEFAULT_SECTION_ID);
}

function isRecordInCurrentSection(record) {
    return getRecordSectionId(record) === appState.activeSectionId;
}

function getCurrentSectionRecords() {
    return appState.records.filter(isRecordInCurrentSection);
}

function sectionUnlockKey(id) {
    return `piscinaSectionUnlocked:${id}`;
}

function isSectionUnlocked(section) {
    return !section || isAdmin() || !(section.hasPassword || section.passwordHash) || sessionStorage.getItem(sectionUnlockKey(section.id)) === String(section.updatedAt);
}

async function hashSectionPassword(value) {
    const password = String(value || '').trim();
    if (!password) return '';
    if (window.crypto?.subtle && window.TextEncoder) {
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
        return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    }
    let hash = 0;
    for (let index = 0; index < password.length; index += 1) hash = ((hash << 5) - hash + password.charCodeAt(index)) | 0;
    return `fallback_${Math.abs(hash)}`;
}

async function verifySectionPassword(section, password) {
    if (!(section.hasPassword || section.passwordHash)) return true;
    if (isRemoteMode()) {
        const result = await apiRequest('verifySectionPassword', { id: section.id, password });
        return !!result.valid;
    }
    return section.passwordHash && section.passwordHash === await hashSectionPassword(password);
}

async function requestSectionAccess(section) {
    if (isSectionUnlocked(section)) return true;
    const password = window.prompt(`Clave para ${section.name}`);
    if (!password) return false;
    try {
        const valid = await verifySectionPassword(section, password);
        if (!valid) {
            showAlert('La clave de esta sección no coincide.', 'Acceso denegado', 'warning');
            return false;
        }
        sessionStorage.setItem(sectionUnlockKey(section.id), String(section.updatedAt));
        return true;
    } catch (error) {
        showRequestNotice(error, 'Revisa el acceso');
        return false;
    }
}

async function switchSection(id) {
    const section = getActiveSections().find(item => item.id === id);
    if (!section) return;
    if (!await requestSectionAccess(section)) return;
    appState.activeSectionId = section.id;
    appState.activePage = 1;
    appState.activeSearchTerm = '';
    appState.historyPage = 1;
    appState.historySelection.clear();
    if (activeSearchInput) activeSearchInput.value = '';
    localStorage.setItem('piscinaActiveSectionId', section.id);
    renderSectionSwitcher();
    renderActiveKids();
    updateAdminDashboard(getCurrentHistoryFilterType());
    saveAppCache();
    animateContent(document.querySelector('.admin-pane.active'));
    animateContent(activeKidsGrid);
}

async function ensureUnlockedActiveSection() {
    const current = getCurrentSection();
    if (isSectionUnlocked(current)) return;
    const fallback = getActiveSections().find(section => !(section.hasPassword || section.passwordHash));
    if (fallback && fallback.id !== current.id) {
        appState.activeSectionId = fallback.id;
        localStorage.setItem('piscinaActiveSectionId', fallback.id);
        renderSectionSwitcher();
        return;
    }
    await requestSectionAccess(current);
}

function renderSectionSwitcher() {
    ensureActiveSection();
    const activeSections = getActiveSections();
    const renderTabs = (container) => {
        if (!container) return;
        container.innerHTML = activeSections.map(section => `
            <button type="button" class="section-tab ${section.id === appState.activeSectionId ? 'active' : ''}" onclick="switchSection('${section.id}')">
                <i class="ph ${section.hasPassword || section.passwordHash ? 'ph-lock-key' : 'ph-game-controller'}"></i>
                <span>${escapeHTML(section.name)}</span>
            </button>
        `).join('');
    };
    renderTabs(sectionTabs);
    renderTabs(adminSectionTabs);
    const label = getSectionName();
    if (currentSectionLabel) currentSectionLabel.textContent = label;
    if (adminCurrentSectionLabel) adminCurrentSectionLabel.textContent = label;
}

function renderServiceOptions() {
    if (!timeSelect) return;
    const previousSelection = timeSelect.value;
    const activeServices = normalizeServices(appState.services).filter(service => service.active);
    timeSelect.innerHTML = activeServices.map((service, index) => `
        <option value="${escapeHTML(service.id)}" ${index === 0 ? 'selected' : ''}>
            ${escapeHTML(service.name)} - ${Number(service.durationMinutes)} min - ${formatCurrency(service.price)}
        </option>
    `).join('');
    if (activeServices.some(service => service.id === previousSelection)) timeSelect.value = previousSelection;
}

function getSelectedService() {
    const selectedId = timeSelect?.value;
    return normalizeServices(appState.services).find(service => service.id === selectedId && service.active) ||
        normalizeServices(appState.services).find(service => service.active) ||
        DEFAULT_SERVICES[0];
}

function renderServices() {
    if (!servicesList) return;
    const services = normalizeServices(appState.services).sort((a, b) => a.durationMinutes - b.durationMinutes);
    if (!services.length) {
        servicesList.innerHTML = '<div class="empty-state"><p>No hay tarifas configuradas.</p></div>';
        return;
    }
    servicesList.innerHTML = services.map(service => `
        <div class="service-item ${service.active ? '' : 'inactive'}">
            <div>
                <strong>${escapeHTML(service.name)}</strong>
                <span>${Number(service.durationMinutes)} min • ${formatCurrency(service.price)} • ${service.active ? 'Activa' : 'Oculta'}</span>
            </div>
            <div class="service-actions">
                <button type="button" onclick="editService('${service.id}')" aria-label="Editar tarifa"><i class="ph ph-pencil-simple"></i></button>
                <button type="button" onclick="toggleService('${service.id}', ${!service.active})" aria-label="${service.active ? 'Ocultar' : 'Activar'} tarifa">
                    <i class="ph ${service.active ? 'ph-eye-slash' : 'ph-eye'}"></i>
                </button>
                <button type="button" onclick="deleteService('${service.id}')" aria-label="Eliminar tarifa"><i class="ph ph-trash"></i></button>
            </div>
        </div>
    `).join('');
}

function renderSections() {
    if (!sectionsList) return;
    const sections = normalizeSections(appState.sections);
    sectionsList.innerHTML = sections.map(section => `
        <div class="service-item section-item ${section.active ? '' : 'inactive'}">
            <div>
                <strong>${escapeHTML(section.name)}</strong>
                <span>${section.active ? 'Visible' : 'Oculta'} • ${section.hasPassword || section.passwordHash ? 'Con clave' : 'Sin clave'}</span>
            </div>
            <div class="service-actions">
                <button type="button" onclick="editSection('${section.id}')" aria-label="Editar sección"><i class="ph ph-pencil-simple"></i></button>
                <button type="button" onclick="toggleSection('${section.id}', ${!section.active})" aria-label="${section.active ? 'Ocultar' : 'Activar'} sección">
                    <i class="ph ${section.active ? 'ph-eye-slash' : 'ph-eye'}"></i>
                </button>
                <button type="button" onclick="deleteSection('${section.id}')" aria-label="Eliminar sección"><i class="ph ph-trash"></i></button>
            </div>
        </div>
    `).join('');
}

function applyTheme() {
    document.body.classList.toggle('theme-dark', appState.theme === 'dark');
    const icon = appState.theme === 'dark' ? '<i class="ph ph-sun"></i>' : '<i class="ph ph-moon"></i>';
    if (themeToggleBtn) themeToggleBtn.innerHTML = icon;
    if (adminThemeToggleBtn) adminThemeToggleBtn.innerHTML = icon;
}

function setupThemeToggle() {
    const toggleTheme = () => {
        appState.theme = appState.theme === 'dark' ? 'light' : 'dark';
        localStorage.setItem('piscinaTheme', appState.theme);
        applyTheme();
    };
    if (themeToggleBtn) themeToggleBtn.addEventListener('click', toggleTheme);
    if (adminThemeToggleBtn) adminThemeToggleBtn.addEventListener('click', toggleTheme);
}

function getNotificationPermission() {
    return 'Notification' in window ? Notification.permission : 'unsupported';
}

function updateNotificationButton() {
    if (!notificationToggleBtn) return;
    const permission = getNotificationPermission();
    const isReady = appState.notificationsEnabled && permission === 'granted';
    notificationToggleBtn.classList.toggle('is-enabled', isReady);
    notificationToggleBtn.classList.toggle('is-blocked', permission === 'denied');
    notificationToggleBtn.innerHTML = permission === 'denied'
        ? '<i class="ph ph-bell-slash"></i><span>Bloqueadas</span>'
        : `<i class="ph ${isReady ? 'ph-bell-ringing' : 'ph-bell'}"></i><span>${isReady ? backgroundNotificationsReady ? 'Alertas completas' : 'Alertas con app abierta' : 'Alertas'}</span>`;
    notificationToggleBtn.title = isReady
        ? backgroundNotificationsReady ? 'Recibirás avisos aunque cierres la app. Pulsa para desactivar.' : 'Los avisos están activos con la app abierta. Pulsa para desactivar.'
        : 'Activar notificaciones en este dispositivo';
}

async function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
        if (appState.wakeLock) return;
        appState.wakeLock = await navigator.wakeLock.request('screen');
        appState.wakeLock.addEventListener('release', () => {
            appState.wakeLock = null;
        });
    } catch (error) {}
}

async function requestNotificationAccess() {
    if (appState.notificationsEnabled && getNotificationPermission() === 'granted') {
        appState.notificationsEnabled = false;
        localStorage.setItem(NOTIFICATION_PREF_KEY, 'false');
        updateNotificationButton();
        await disablePushForDevice().catch(() => showToast('Se reintentará desactivar el envío remoto cuando vuelva la conexión.'));
        return;
    }
    unlockAlarmNow();
    if (!('Notification' in window)) {
        showAlert('Este navegador no soporta notificaciones web.', 'No disponible', 'warning');
        return;
    }
    if (Notification.permission === 'denied') {
        showAlert('Las notificaciones estan bloqueadas. Activalas desde la configuracion del navegador para este sitio.', 'Bloqueadas', 'warning');
        updateNotificationButton();
        return;
    }
    const permission = Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();
    appState.notificationsEnabled = permission === 'granted';
    localStorage.setItem(NOTIFICATION_PREF_KEY, String(appState.notificationsEnabled));
    updateNotificationButton();
    if (permission === 'granted') {
        requestWakeLock();
        await restorePushSubscription(true);
        sendBrowserNotification('Alertas activadas', 'La app avisara cuando un tiempo termine.');
        playAlarm(1);
    }
}

function setupNotifications() {
    const restorePermission = () => {
        if (getNotificationPermission() === 'granted' && localStorage.getItem(NOTIFICATION_PREF_KEY) !== 'false') {
            appState.notificationsEnabled = true;
            localStorage.setItem(NOTIFICATION_PREF_KEY, 'true');
            restorePushSubscription();
        }
        updateNotificationButton();
    };
    if (appState.notificationsEnabled) localStorage.setItem(NOTIFICATION_PREF_KEY, 'true');
    updateNotificationButton();
    if (notificationToggleBtn) notificationToggleBtn.addEventListener('click', requestNotificationAccess);
    if (appState.notificationsEnabled) requestWakeLock();
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            restorePermission();
            if (appState.notificationsEnabled) requestWakeLock();
        }
    });
    window.addEventListener('storage', event => {
        if (event.key !== NOTIFICATION_PREF_KEY) return;
        appState.notificationsEnabled = event.newValue === 'true';
        if (appState.notificationsEnabled) restorePushSubscription();
        updateNotificationButton();
    });
    navigator.permissions?.query({ name: 'notifications' }).then(status => { status.onchange = restorePermission; }).catch(() => {});
}

async function sendBrowserNotification(title, body, tag = '') {
    if (!appState.notificationsEnabled || getNotificationPermission() !== 'granted') return;
    const options = { body, icon: 'images/logo.png', badge: 'images/logo.png', tag: tag || 'piscina-info', requireInteraction: true, data: './index.html' };
    try {
        const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
        if (registration?.active) { await registration.showNotification(title, options); return; }
        const notification = new Notification(title, options);
        notification.onclick = () => {
            window.focus();
            notification.close();
        };
    } catch (err) {}
}

function notifyExpiredRecords(ids, forceLocal = false) {
    const records = ids.map(id => appState.records.find(record => record.id === id)).filter(Boolean);
    if (!records.length) return;
    if (pushReady && navigator.onLine && !forceLocal) return; // The server delivers to every subscribed device.
    if (records.length > 3) {
        sendBrowserNotification(`${records.length} tiempos terminados`, `${records.slice(0, 3).map(r => r.kidName).join(', ')} y ${records.length - 3} más.`, `expired-batch-${records[0].id}-${records[0].endTime}`);
    } else records.forEach(record => sendBrowserNotification('Tiempo terminado', `${record.kidName} · ${record.sectionName || getSectionName(record.sectionId)} · Ya terminó su tiempo.`, `expired-${record.id}-${record.endTime}`));
}

async function restorePushSubscription(force = false) {
    if (restoringPushSubscription) return restoringPushSubscription;
    if (!force && Date.now() - pushRestoreCheckedAt < (pushReady ? 3600000 : 60000)) return;
    if (!appState.token || !appState.notificationsEnabled || getNotificationPermission() !== 'granted') return;
    pushRestoreCheckedAt = Date.now();
    restoringPushSubscription = performPushRestore();
    try { return await restoringPushSubscription; }
    finally { restoringPushSubscription = null; }
}

async function performPushRestore() {
    if (!appState.token || !appState.notificationsEnabled || getNotificationPermission() !== 'granted') return;
    try {
        const config = await apiRequest('getPushConfig');
        runtimePushPublicKey = config.publicKey || '';
        if (!config.relayReady || !runtimePushPublicKey) {
            pushReady = false;
            backgroundNotificationsReady = false;
            updateNotificationButton();
            return;
        }
        const registration = await registerServiceWorker();
        if (!registration) return;
        const subscription = await subscribeToPushNotifications();
        if (subscription) {
            await apiRequest('savePushSubscription', { subscription: subscription.toJSON() });
            pushReady = true;
            backgroundNotificationsReady = config.backgroundReady === true || config.backgroundReady === undefined && config.relayReady === true;
            updateNotificationButton();
        }
    } catch (error) {
        pushReady = false;
        backgroundNotificationsReady = false;
        updateNotificationButton();
    }
}

async function disablePushForDevice(token = appState.token) {
    if (!('serviceWorker' in navigator)) return;
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager?.getSubscription();
    try { if (subscription && token) await apiRequest('removePushSubscription', { endpoint: subscription.endpoint, token }); }
    finally { if (subscription) await subscription.unsubscribe(); pushReady = false; backgroundNotificationsReady = false; updateNotificationButton(); }
}

function unlockAlarmNow() {
    alarmAudio.volume = 0.85;
    alarmAudio.play().then(() => {
        alarmAudio.pause();
        alarmAudio.currentTime = 0;
    }).catch(() => {});
}

function unlockAlarmOnFirstGesture() {
    const unlock = () => {
        unlockAlarmNow();
        document.removeEventListener('pointerdown', unlock);
        document.removeEventListener('keydown', unlock);
    };
    document.addEventListener('pointerdown', unlock, { once: true });
    document.addEventListener('keydown', unlock, { once: true });
}

function playAlarm(times = 1) {
    let played = 0;
    const playOnce = () => {
        alarmAudio.currentTime = 0;
        alarmAudio.play().catch(() => {});
        played += 1;
        if (played < times) setTimeout(playOnce, 900);
    };
    playOnce();
}

function setAuthenticated(isAuthenticated) {
    document.body.classList.toggle('is-authenticated', isAuthenticated);
    applyRoleVisibility();
    renderSessionUser();
}

function isAdmin() {
    const user = appState.currentUser;
    return user?.canManage === true || (user?.canManage === undefined && user?.role === 'admin' && String(user.email || '').toLowerCase().split('@')[0] === 'walter');
}

function applyRoleVisibility() {
    document.body.classList.toggle('is-admin', isAdmin());
    if (!isAdmin() && appState.adminPanel !== 'history') showAdminPanel('history');
    if (addKidBtn) addKidBtn.disabled = !getCurrentSection()?.active || !appState.services.some(s => s.active);
}

function getSessionLabel() {
    const email = repairText(appState.currentUser?.email || '');
    if (!email) return '';
    return email.split('@')[0] || email;
}

function renderSessionUser() {
    const label = getSessionLabel();
    document.querySelectorAll('[data-session-user]').forEach(element => {
        element.textContent = label ? `Sesión: ${label}` : '';
        element.hidden = !label;
        element.setAttribute('role', 'button');
        element.setAttribute('tabindex', label ? '0' : '-1');
        element.title = label ? 'Cambiar clave' : '';
    });
}

function showSystemModal({ title = 'Aviso', message = '', type = 'info', confirmText = 'OK', cancelText = '', danger = false, requiredText = '' } = {}) {
    if (!systemModal || !systemModalTitle || !systemModalMessage || !systemModalActions) {
        return Promise.resolve(false);
    }
    return new Promise(resolve => {
        const previousFocus = document.activeElement;
        let focusTimer;
        const close = (value) => {
            clearTimeout(focusTimer);
            systemModal.style.display = 'none';
            systemModal.classList.remove('is-danger', 'is-warning', 'is-success');
            systemModalActions.innerHTML = '';
            systemModalMessage.querySelector('input')?.remove();
            systemModal.removeEventListener('keydown', onKeydown);
            previousFocus?.focus();
            resolve(value);
        };
        const onKeydown = event => {
            if (event.key === 'Escape') { event.preventDefault(); close(false); }
            if (event.key === 'Tab') {
                const controls = [...systemModal.querySelectorAll('button:not(:disabled), input')];
                const first = controls[0]; const last = controls[controls.length - 1];
                if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
                else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
            }
        };
        systemModal.classList.toggle('is-danger', danger || type === 'danger');
        systemModal.classList.toggle('is-warning', type === 'warning');
        systemModal.classList.toggle('is-success', type === 'success');
        const modalIcon = systemModal.querySelector('.system-modal-icon i');
        if (modalIcon) {
            modalIcon.className = `ph ${type === 'success' ? 'ph-check-circle' : danger || type === 'danger' ? 'ph-warning-circle' : type === 'warning' ? 'ph-warning' : 'ph-shield-check'}`;
        }
        systemModalTitle.textContent = title;
        systemModalMessage.textContent = message;
        systemModalActions.innerHTML = '';
        if (cancelText) {
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'btn btn-secondary';
            cancelBtn.textContent = cancelText;
            cancelBtn.addEventListener('click', () => close(false), { once: true });
            systemModalActions.appendChild(cancelBtn);
        }
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
        confirmBtn.textContent = confirmText;
        if (requiredText) {
            const input = document.createElement('input');
            input.type = 'text';
            input.autocomplete = 'off';
            input.spellcheck = false;
            input.setAttribute('aria-label', `Escribe ${requiredText} para confirmar`);
            input.placeholder = requiredText;
            input.className = 'destructive-confirm-input';
            confirmBtn.disabled = true;
            input.addEventListener('input', () => { confirmBtn.disabled = input.value.trim() !== requiredText; });
            systemModalMessage.append(input);
        }
        confirmBtn.addEventListener('click', () => close(true), { once: true });
        systemModalActions.appendChild(confirmBtn);
        systemModal.style.display = 'flex';
        systemModal.addEventListener('keydown', onKeydown);
        focusTimer = setTimeout(() => (systemModal.querySelector('input') || systemModalActions.querySelector('button'))?.focus(), 40);
    });
}

const showAlert = (message, title = 'Aviso', type = 'info') => showSystemModal({ title, message, type, confirmText: 'OK' });
const confirmAction = (message, title = 'Confirmar', confirmText = 'OK', danger = false) => {
    return showSystemModal({ title, message, confirmText, cancelText: 'Cancelar', danger, type: danger ? 'danger' : 'warning' });
};

function guardAdminAction() {
    if (isAdmin()) return true;
    showAlert('Solo Walter puede editar o eliminar esta información.', 'Acceso restringido', 'warning');
    return false;
}

function renderLoginMode() {
    if (!loginTitle || !loginSubmit) return;
    if (appState.needsSetup) {
        loginTitle.textContent = 'Crear usuario jefe';
        loginSubtitle.textContent = 'Este será el administrador principal para crear usuarios y dar accesos.';
        if (!loginSubmit.disabled) loginSubmit.textContent = 'Crear jefe y entrar';
        document.getElementById('login-email').placeholder = 'correo del jefe';
        document.getElementById('login-password').placeholder = 'crear contraseña';
    } else {
        loginTitle.textContent = getAppName().toUpperCase();
        loginSubtitle.textContent = 'Ingresa para gestionar tiempos, registros e ingresos.';
        if (!loginSubmit.disabled) loginSubmit.textContent = 'Entrar';
        document.getElementById('login-email').placeholder = 'correo@empresa.com';
        document.getElementById('login-password').placeholder = 'Tu contraseña';
    }
}

function queueBackgroundBootstrap(delay = 120) {
    setTimeout(() => {
        const epoch = mutationEpoch;
        const token = appState.token;
        apiRequest('bootstrap').then(async remote => {
            if (epoch !== mutationEpoch || pendingMutations || token !== appState.token) { scheduleLiveSync(100); return; }
            applyRemoteState(remote);
            await ensureUnlockedActiveSection();
            renderActiveKids();
            updateAdminDashboard(getCurrentHistoryFilterType());
            processFinishQueue();
            restorePushSubscription();
            restoreRegistrationDraft();
        }).catch(() => updateSyncStatus());
    }, delay);
}

async function bootstrapApp() {
    if (!isRemoteMode()) {
        appState.currentUser = { email: 'local', role: 'user', canManage: false, active: true };
        setAuthenticated(true);
        restorePushSubscription();
        applyRemoteState({ services: appState.services, sections: appState.sections, settings: appState.settings });
        return;
    }

    if (!appState.token) {
        setAuthenticated(false);
        renderLoginMode();
        const epoch = mutationEpoch;
        try {
            const result = await apiRequest('health');
            if (epoch !== mutationEpoch || appState.token || loginSubmit.disabled) return;
            applyRemoteState(result);
        } catch (err) {
            if (epoch === mutationEpoch && !loginSubmit.disabled) showLoginNotice(err);
        }
        return;
    }

    if (appState.records.length || appState.currentUser) {
        setAuthenticated(true);
        renderActiveKids();
        updateAdminDashboard(getCurrentHistoryFilterType());
        processFinishQueue();
    } else {
        setLoading(true);
    }
    try {
        const result = await apiRequest('bootstrap');
        applyRemoteState(result);
        setAuthenticated(true);
        restorePushSubscription();
    } catch (err) {
        if (err.code === 'AUTH_REQUIRED') clearAuthenticatedState();
        showLoginNotice(err);
        updateSyncStatus();
    } finally {
        setLoading(false);
    }
}

function setupAuth() {
    loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (loginSubmit.disabled) return;
        loginError.textContent = '';
        loginSubmit.disabled = true;
        loginForm.setAttribute('aria-busy', 'true');
        setLoading(true);
        try {
            const result = await apiRequest('login', {
                email: document.getElementById('login-email').value,
                password: document.getElementById('login-password').value,
                fast: true
            });
            appState.token = result.token;
            localStorage.setItem('piscinaToken', result.token);
            applyRemoteState(result);
            setAuthenticated(true);
            loginForm.reset();
            setLoading(false);
            await ensureUnlockedActiveSection();
            renderActiveKids();
            updateAdminDashboard('today');
            queueBackgroundBootstrap();
        } catch (err) {
            showLoginNotice(err);
        } finally {
            setLoading(false);
            loginForm.setAttribute('aria-busy', 'false');
            loginSubmit.disabled = false;
            renderLoginMode();
        }
    });

    window.addEventListener('online', () => {
        if (!appState.currentUser && !loginSubmit.disabled) {
            loginError.textContent = '';
            bootstrapApp();
        }
    });

    logoutBtn.addEventListener('click', async () => {
        const token = appState.token;
        clearAuthenticatedState();
        await disablePushForDevice(token).catch(() => null);
        await apiRequest('logout', { token }).catch(() => null);
    });
}

function renderUsers() {
    if (!usersList) return;
    if (!appState.users.length) {
        usersList.innerHTML = '<div class="empty-state"><p>No hay usuarios creados.</p></div>';
        return;
    }

    usersList.innerHTML = '';
    const sortedUsers = [...appState.users].sort((a, b) => {
        const activityDiff = (Number(b.activityCount || 0) - Number(a.activityCount || 0));
        if (activityDiff !== 0) return activityDiff;
        return Number(b.lastActivityAt || b.lastLoginAt || 0) - Number(a.lastActivityAt || a.lastLoginAt || 0);
    });

    sortedUsers.forEach(user => {
        const activityCount = Number(user.activityCount || 0);
        const isPendingUser = String(user.id || '').startsWith('pending_');
        const item = document.createElement('div');
        item.className = `user-item user-profile-card ${user.canManage ? 'owner-card' : ''}`;
        item.innerHTML = `
            <div class="user-avatar" aria-hidden="true">${escapeHTML(String(user.email || '?')[0].toUpperCase())}</div>
            <div class="user-profile-identity">
                <strong>${escapeHTML(user.email)}</strong>
                <div class="user-badges"><span class="user-role-badge">${user.canManage ? 'Propietario' : 'Operador'}</span><span class="user-status-badge ${user.active ? 'active' : ''}">${user.active ? 'Activo' : 'Sin acceso'}</span></div>
            </div>
            <div class="user-card-metrics"><div><span>Actividad</span><strong>${activityCount}<small> acciones</small></strong></div><div><span>Último acceso</span><strong>${formatUserActivity(user.lastLoginAt)}</strong></div></div>
            <div class="user-card-actions">
                <button type="button" class="user-detail-btn" onclick="viewUser('${user.id}')" ${isPendingUser ? 'disabled' : ''}>${isPendingUser ? 'Creando cuenta…' : 'Ver información'}<i class="ph ph-arrow-up-right"></i></button>
                ${isAdmin() && !isPendingUser ? `<button type="button" class="user-action-icon" onclick="editUser('${user.id}')" aria-label="Editar usuario" title="Editar usuario"><i class="ph ph-pencil-simple"></i></button>` : ''}
            </div>
        `;
        usersList.appendChild(item);
    });
    const dialog = document.getElementById('user-dialog');
    if (dialog?.open && dialog.dataset.mode === 'details') renderUserDetails(dialog.dataset.userId);
}

function formatUserActivity(value) {
    return Number(value) ? new Date(Number(value)).toLocaleDateString('es-CO', { day: '2-digit', month: 'short' }) : 'Sin ingresos';
}

function setupUserDialog() {
    const dialog = document.createElement('dialog');
    dialog.id = 'user-dialog';
    dialog.className = 'user-dialog';
    dialog.setAttribute('aria-labelledby', 'user-modal-title');
    dialog.innerHTML = `<div class="user-dialog-shell"><button type="button" class="user-dialog-close" aria-label="Cerrar información de usuario"><i class="ph ph-x"></i></button><div class="user-modal-heading"><div id="user-modal-avatar" class="user-avatar"></div><span class="section-kicker">GESTIÓN DE ACCESOS</span><h2 id="user-modal-title">Nuevo usuario</h2><p id="user-modal-subtitle">Un acceso para tu equipo.</p></div><div id="user-details"></div></div>`;
    document.body.append(dialog);
    dialog.querySelector('.user-dialog-shell').append(userForm);
    const emailLabel = document.createElement('label');
    emailLabel.htmlFor = 'user-email'; emailLabel.textContent = 'Correo de acceso';
    document.getElementById('user-email').before(emailLabel);
    const passwordLabel = document.createElement('label');
    passwordLabel.id = 'user-password-label'; passwordLabel.htmlFor = 'user-password'; passwordLabel.textContent = 'Contraseña inicial';
    document.getElementById('user-password').before(passwordLabel);
    const error = document.createElement('p'); error.id = 'user-form-error'; error.className = 'user-form-error'; error.setAttribute('role', 'alert');
    userForm.append(error);
    dialog.querySelector('.user-dialog-close').addEventListener('click', closeUserDialog);
    dialog.addEventListener('close', () => { if (!userForm.querySelector('[type="submit"]').disabled) resetUserForm(); });
    dialog.addEventListener('click', event => { if (event.target === dialog) { const box = dialog.getBoundingClientRect(); if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) closeUserDialog(); } });
    document.getElementById('new-user-btn').addEventListener('click', () => { resetUserForm(); openUserDialog('create'); });
    document.getElementById('cancel-user-edit').addEventListener('click', closeUserDialog);
    dialog.addEventListener('click', async event => {
        const button = event.target.closest('[data-user-action]');
        if (!button) return;
        const id = dialog.dataset.userId;
        const user = appState.users.find(u => u.id === id);
        if (!user) return;
        if (button.dataset.userAction === 'edit') { editUser(id); return; }
        if (button.dataset.userAction === 'copy') {
            try { await navigator.clipboard.writeText(appState.recoveredPasswords[id].password); showToast('Clave copiada'); }
            catch { showToast('Selecciona la clave para copiarla.'); }
            return;
        }
        closeUserDialog();
        if (button.dataset.userAction === 'access') await toggleUserAccess(id, !user.active);
        if (button.dataset.userAction === 'delete') await deleteUser(id);
        if (button.dataset.userAction === 'recover') {
            await recoverUserPassword(id);
            if (appState.users.some(u => u.id === id)) viewUser(id);
        }
    });
}

function openUserDialog(mode, user) {
    const dialog = document.getElementById('user-dialog');
    dialog.dataset.mode = mode;
    dialog.dataset.userId = user?.id || '';
    document.getElementById('user-modal-avatar').textContent = user ? String(user.email || '?')[0].toUpperCase() : '+';
    document.getElementById('user-modal-title').textContent = mode === 'create' ? 'Nuevo usuario' : mode === 'edit' ? 'Editar usuario' : 'Información del usuario';
    document.getElementById('user-modal-subtitle').textContent = user?.email || 'Crea un acceso seguro para tu equipo.';
    document.getElementById('user-details').hidden = mode !== 'details';
    userForm.hidden = mode === 'details';
    document.getElementById('user-password-label').hidden = mode !== 'create';
    document.getElementById('user-form-error').textContent = '';
    if (!dialog.open) dialog.showModal();
    if (mode !== 'details') document.getElementById('user-email').focus();
}

function closeUserDialog() {
    document.getElementById('user-dialog')?.close();
}

window.viewUser = function(id) {
    if (!guardAdminAction()) return;
    const user = appState.users.find(u => u.id === id);
    if (!user) return;
    openUserDialog('details', user);
    renderUserDetails(id);
};

function renderUserDetails(id) {
    const user = appState.users.find(u => u.id === id);
    if (!user) { closeUserDialog(); return; }
    const protectedAccount = user.canManage || user.id === appState.currentUser?.id;
    const recovered = appState.recoveredPasswords[id];
    const date = value => Number(value) ? new Date(Number(value)).toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' }) : 'Sin actividad';
    document.getElementById('user-details').innerHTML = `<div class="user-badges"><span class="user-role-badge">${user.canManage ? 'Propietario' : 'Operador'}</span><span class="user-status-badge ${user.active ? 'active' : ''}">${user.active ? 'Acceso activo' : 'Acceso suspendido'}</span></div><dl class="user-detail-grid"><div><dt>Actividad</dt><dd>${Number(user.activityCount || 0)} acciones</dd></div><div><dt>Cuenta creada</dt><dd>${escapeHTML(date(user.createdAt))}</dd></div><div><dt>Último ingreso</dt><dd>${escapeHTML(date(user.lastLoginAt))}</dd></div><div><dt>Última actividad</dt><dd>${escapeHTML(date(user.lastActivityAt))}</dd></div></dl>${recovered?.revealed ? `<div class="user-recovered-key"><span>Clave temporal</span><strong>${escapeHTML(recovered.password)}</strong><button type="button" data-user-action="copy" class="user-detail-btn"><i class="ph ph-copy"></i> Copiar clave</button></div>` : ''}<div class="user-detail-actions"><button type="button" data-user-action="edit" class="btn btn-primary"><i class="ph ph-pencil-simple"></i> Editar información</button>${!protectedAccount ? `<button type="button" data-user-action="access" class="btn btn-secondary">${user.active ? 'Suspender acceso' : 'Activar acceso'}</button><button type="button" data-user-action="recover" class="user-text-action"><i class="ph ph-key"></i> ${recovered?.revealed ? 'Ocultar clave temporal' : 'Recuperar contraseña'}</button><button type="button" data-user-action="delete" class="user-text-action danger"><i class="ph ph-trash"></i> Eliminar usuario</button>` : '<p class="user-account-note"><i class="ph ph-shield-check"></i> Cuenta principal protegida</p>'}</div>`;
}
function setAdminAccordion(section, forceOpen = false) {
    showAdminPanel(section === 'users' ? 'users' : 'brand');
}

function openPasswordModal() {
    if (!passwordModal || !passwordChangeForm) return;
    passwordChangeForm.reset();
    passwordModal.style.display = 'flex';
    setTimeout(() => document.getElementById('password-current')?.focus(), 60);
}

function closePasswordModal() {
    if (!passwordModal || !passwordChangeForm) return;
    passwordModal.style.display = 'none';
    passwordChangeForm.reset();
}

function generateMemorablePassword() {
    const digits = [];
    while (digits.length < 3) {
        const digit = Math.floor(Math.random() * 10);
        if (!digits.includes(digit)) digits.push(digit);
    }
    return `Sansil${digits.join('')}`;
}

function setupPasswordChangeModal() {
    document.querySelectorAll('[data-session-user]').forEach(element => {
        element.addEventListener('click', openPasswordModal);
        element.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openPasswordModal();
            }
        });
    });
    passwordModalClose?.addEventListener('click', closePasswordModal);
    passwordModal?.addEventListener('click', (event) => {
        if (event.target === passwordModal) closePasswordModal();
    });
    passwordChangeForm?.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!isRemoteMode()) {
            showAlert('Configura API_URL para cambiar contraseñas.', 'Modo local', 'warning');
            return;
        }
        const currentPassword = document.getElementById('password-current').value;
        const newPassword = document.getElementById('password-new').value;
        if (!currentPassword || !newPassword) return;
        if (newPassword.length < 4) {
            showAlert('La clave nueva debe tener mínimo 4 caracteres.', 'Clave corta', 'warning');
            return;
        }
        const submitButton = passwordChangeForm.querySelector('button[type="submit"]');
        submitButton.disabled = true;
        try {
            const result = await apiRequest('changeOwnPassword', { currentPassword, newPassword });
            if (result.token) { appState.token = result.token; localStorage.setItem('piscinaToken', result.token); }
            closePasswordModal();
            showAlert('Clave actualizada correctamente.', 'Clave guardada', 'success');
        } catch (err) {
            showRequestNotice(err, 'Cambio pendiente');
        } finally {
            submitButton.disabled = false;
        }
    });
}

function setupUserAdmin() {
    setupUserDialog();
    document.getElementById('cancel-user-edit').addEventListener('click', resetUserForm);
    usersToggle.addEventListener('click', () => {
        setAdminAccordion('users');
    });

    userForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!guardAdminAction()) return;
        if (!isRemoteMode()) {
            showAlert('Configura API_URL para crear usuarios en Google Sheets.', 'Modo local', 'warning');
            return;
        }
        const email = document.getElementById('user-email').value.trim().toLowerCase();
        const password = document.getElementById('user-password').value;
        const editId = document.getElementById('user-id').value;
        if (editId) {
            const button = userForm.querySelector('[type="submit"]');
            button.disabled = true;
            try {
                const result = await apiRequest('updateUser', { user: { id: editId, email } });
                appState.users = appState.users.map(user => user.id === editId ? result.updatedUser : user);
                if (appState.currentUser.id === editId) appState.currentUser = result.updatedUser;
                renderUsers(); renderSessionUser(); saveAppCache(); closeUserDialog(); resetUserForm();
                showToast('Usuario actualizado');
            } catch (error) { document.getElementById('user-form-error').textContent = error.message; }
            finally { button.disabled = false; }
            return;
        }
        if (!email || !password) return;
        if (appState.users.some(user => String(user.email).toLowerCase() === email)) {
            document.getElementById('user-form-error').textContent = 'Ese correo ya está registrado.';
            return;
        }
        const optimisticUser = {
            id: `pending_${Date.now()}`,
            email,
            role: 'user',
            active: true,
            createdAt: Date.now(),
            lastLoginAt: 0,
            activityCount: 0,
            lastActivityAt: 0
        };
        appState.users.push(optimisticUser);
        renderUsers();
        saveAppCache();
        const submit = userForm.querySelector('[type="submit"]');
        submit.disabled = true;
        submit.textContent = 'Creando usuario…';
        try {
            const result = await apiRequest('createUser', {
                user: {
                    email,
                    password
                }
            });
            appState.users = appState.users.map(user => user.id === optimisticUser.id ? result.user : user);
            renderUsers();
            saveAppCache();
            closeUserDialog();
            resetUserForm();
            showToast('Usuario creado');
        } catch (err) {
            appState.users = appState.users.filter(user => user.id !== optimisticUser.id);
            renderUsers();
            saveAppCache();
            document.getElementById('user-form-error').textContent = err.message;
        } finally {
            submit.disabled = false;
            submit.textContent = 'Crear usuario';
        }
    });
}

function resetUserForm() {
    userForm.reset();
    document.getElementById('user-id').value = '';
    document.getElementById('user-password').required = true;
    document.getElementById('user-password').hidden = false;
    document.getElementById('cancel-user-edit').hidden = true;
    userForm.querySelector('[type="submit"]').textContent = 'Crear usuario';
}

window.editUser = function(id) {
    if (!guardAdminAction()) return;
    const user = appState.users.find(item => item.id === id);
    if (!user) return;
    showAdminPanel('users');
    openUserDialog('edit', user);
    document.getElementById('user-id').value = id;
    document.getElementById('user-email').value = user.email;
    document.getElementById('user-password').required = false;
    document.getElementById('user-password').hidden = true;
    document.getElementById('cancel-user-edit').hidden = false;
    userForm.querySelector('[type="submit"]').textContent = 'Guardar usuario';
    document.getElementById('user-email').focus();
};

function setupSystemAdmin() {
    setAppNameEditing(false);
    if (servicePriceInput) {
        servicePriceInput.addEventListener('input', () => formatCurrencyInput(servicePriceInput));
        servicePriceInput.addEventListener('blur', () => formatCurrencyInput(servicePriceInput));
    }

    if (systemToggle && systemPanel) {
        systemToggle.addEventListener('click', () => {
            setAdminAccordion('system');
        });
    }

    if (settingsForm) {
        settingsForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (!guardAdminAction()) return;
            if (appNameInput.disabled) {
                setAppNameEditing(true);
                return;
            }
            const appName = appNameInput.value.trim();
            if (!appName) return;
            const previous = { ...appState.settings };
            appState.settings = { ...appState.settings, appName };
            applyBranding();
            saveAppCache();
            setAppNameEditing(false);
            try {
                if (isRemoteMode()) {
                    const result = await apiRequest('saveSettings', { settings: appState.settings });
                    applyRemoteState(result);
                }
                showSettingsSavedFeedback();
                delete settingsForm.dataset.updateDirty;
            } catch (err) {
                appState.settings = previous;
                applyBranding();
                setAppNameEditing(false);
                showRequestNotice(err, 'Cambio pendiente');
            }
        });
    }

    if (serviceForm) {
        serviceForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (!guardAdminAction()) return;
            const existing = appState.services.find(item => item.id === serviceIdInput.value);
            const service = {
                id: serviceIdInput.value || `svc_${Date.now()}`,
                name: serviceNameInput.value.trim(),
                durationMinutes: Number(serviceDurationInput.value),
                price: parseCurrencyValue(servicePriceInput.value),
                active: existing ? existing.active : true
            };
            if (!service.name || service.durationMinutes <= 0 || service.price < 0) return;
            const button = serviceForm.querySelector('[type="submit"]');
            button.disabled = true;
            const saved = await saveService(service);
            button.disabled = false;
            if (!saved) return;
            animateButtonSuccess(serviceForm.querySelector('button[type="submit"]'), 'Guardada');
            resetServiceForm();
        });
    }

    if (cancelServiceEditBtn) cancelServiceEditBtn.addEventListener('click', resetServiceForm);
    if (sectionForm) {
        sectionForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (!guardAdminAction()) return;
            const existing = appState.sections.find(item => item.id === sectionIdInput.value);
            if (!existing && normalizeSections(appState.sections).length >= 5) {
                showAlert('Puedes manejar máximo 5 juegos o secciones.', 'Límite alcanzado', 'warning');
                return;
            }
            const password = sectionPasswordInput.value.trim();
            const section = {
                id: sectionIdInput.value || `game_${Date.now()}`,
                name: sectionNameInput.value.trim(),
                active: existing ? existing.active : true
            };
            if (!section.name) return;
            if (password) {
                section.password = password;
                section.passwordHash = await hashSectionPassword(password);
                section.hasPassword = true;
            } else if (existing) {
                section.passwordHash = existing.passwordHash || '';
                section.hasPassword = !!(existing.hasPassword || existing.passwordHash);
            }
            if (document.getElementById('section-clear-password').checked) {
                section.clearPassword = true;
                section.passwordHash = '';
                section.hasPassword = false;
                delete section.password;
            }
            const button = sectionForm.querySelector('[type="submit"]');
            button.disabled = true;
            const saved = await saveSection(section);
            button.disabled = false;
            if (!saved) return;
            animateButtonSuccess(sectionForm.querySelector('button[type="submit"]'), 'Guardada');
            resetSectionForm();
        });
    }
    if (cancelSectionEditBtn) cancelSectionEditBtn.addEventListener('click', resetSectionForm);
}

function resetServiceForm() {
    if (!serviceForm) return;
    serviceForm.reset();
    serviceIdInput.value = '';
}

function resetSectionForm() {
    if (!sectionForm) return;
    sectionForm.reset();
    sectionIdInput.value = '';
}

async function saveService(service) {
    if (!guardAdminAction()) return;
    const previous = [...appState.services];
    const index = appState.services.findIndex(item => item.id === service.id);
    if (index >= 0) appState.services[index] = { ...appState.services[index], ...service, updatedAt: Date.now() };
    else appState.services.push({ ...service, createdAt: Date.now(), updatedAt: Date.now() });
    renderServiceOptions();
    renderServices();
    saveAppCache();
    try {
        if (isRemoteMode()) {
            const result = await apiRequest('saveService', { service });
            applyRemoteState(result);
        }
        return true;
    } catch (err) {
        appState.services = previous;
        renderServiceOptions();
        renderServices();
        saveAppCache();
        showRequestNotice(err, 'Cambio pendiente');
        return false;
    }
}

async function saveSection(section) {
    if (!guardAdminAction()) return;
    const previous = [...appState.sections.map(item => ({ ...item }))];
    const sanitizedSection = { ...section };
    delete sanitizedSection.password;
    const index = appState.sections.findIndex(item => item.id === sanitizedSection.id);
    if (index >= 0) appState.sections[index] = { ...appState.sections[index], ...sanitizedSection, updatedAt: Date.now() };
    else appState.sections.push({ ...sanitizedSection, createdAt: Date.now(), updatedAt: Date.now() });
    appState.sections = normalizeSections(appState.sections);
    ensureActiveSection();
    renderSectionSwitcher();
    renderSections();
    saveAppCache();
    try {
        if (isRemoteMode()) {
            const result = await apiRequest('saveSection', { section });
            applyRemoteState(result);
        }
        return true;
    } catch (err) {
        appState.sections = previous;
        ensureActiveSection();
        renderSectionSwitcher();
        renderSections();
        saveAppCache();
        showRequestNotice(err, 'Cambio pendiente');
        return false;
    }
}

window.editService = function(id) {
    if (!guardAdminAction()) return;
    showAdminPanel('tariffs');
    const service = appState.services.find(item => item.id === id);
    if (!service) return;
    serviceIdInput.value = service.id;
    serviceNameInput.value = service.name;
    serviceDurationInput.value = service.durationMinutes;
    servicePriceInput.value = formatCurrency(service.price);
    serviceNameInput.focus();
};

window.toggleService = async function(id, active) {
    if (!guardAdminAction()) return;
    const service = appState.services.find(item => item.id === id);
    if (!service) return;
    await saveService({ ...service, active });
};

window.deleteService = async function(id) {
    if (!guardAdminAction()) return;
    if (!await confirmAction('Seguro que deseas eliminar esta tarifa?', 'Eliminar tarifa', 'Eliminar', true)) return;
    const previous = [...appState.services];
    appState.services = appState.services.filter(item => item.id !== id);
    renderServiceOptions();
    renderServices();
    saveAppCache();
    try {
        if (isRemoteMode()) {
            const result = await apiRequest('deleteService', { id });
            applyRemoteState(result);
        }
    } catch (err) {
        appState.services = previous;
        renderServiceOptions();
        renderServices();
        showRequestNotice(err, 'Acción pendiente');
    }
};

window.editSection = function(id) {
    if (!guardAdminAction()) return;
    showAdminPanel('games');
    const section = appState.sections.find(item => item.id === id);
    if (!section) return;
    sectionIdInput.value = section.id;
    sectionNameInput.value = section.name;
    sectionPasswordInput.value = '';
    document.getElementById('section-clear-password').checked = false;
    sectionPasswordInput.placeholder = section.hasPassword || section.passwordHash ? 'Dejar vacía para conservar clave' : 'Clave opcional';
    sectionNameInput.focus();
};

window.toggleSection = async function(id, active) {
    if (!guardAdminAction()) return;
    const section = appState.sections.find(item => item.id === id);
    if (!section) return;
    const activeCount = normalizeSections(appState.sections).filter(item => item.active).length;
    if (!active && activeCount <= 1) {
        showAlert('Debe quedar al menos una sección activa.', 'Sección requerida', 'warning');
        return;
    }
    await saveSection({ ...section, active });
};

window.deleteSection = async function(id) {
    if (!guardAdminAction()) return;
    const sections = normalizeSections(appState.sections);
    const section = sections.find(item => item.id === id);
    if (!section) return;
    const count = appState.records.filter(record => getRecordSectionId(record) === id).length;
    if (!await confirmAction(`Eliminarás el juego «${section.name}». Sus ${count} registros se conservarán en el historial de «Todos los juegos». Puedes borrarlos desde allí. Esta acción no requiere el PIN y no se puede deshacer.`, 'Eliminar juego', 'Eliminar juego', true)) return;
    const previous = [...appState.sections.map(item => ({ ...item }))];
    appState.sections = appState.sections.filter(item => item.id !== id);
    ensureActiveSection();
    renderSectionSwitcher();
    renderSections();
    renderActiveKids();
    updateAdminDashboard(getCurrentHistoryFilterType());
    saveAppCache();
    try {
        if (isRemoteMode()) {
            const result = await apiRequest('deleteSection', { id });
            applyRemoteState(result);
        }
    } catch (err) {
        appState.sections = previous;
        ensureActiveSection();
        renderSectionSwitcher();
        renderSections();
        renderActiveKids();
        updateAdminDashboard(getCurrentHistoryFilterType());
        showRequestNotice(err, 'Acción pendiente');
    }
};

window.toggleUserAccess = async function(id, active) {
    if (!guardAdminAction()) return;
    if (!isRemoteMode()) {
        showAlert('Configura API_URL para administrar usuarios.', 'Modo local', 'warning');
        return;
    }
    const previous = [...appState.users.map(user => ({ ...user }))];
    appState.users = appState.users.map(user => user.id === id ? { ...user, active } : user);
    renderUsers();
    saveAppCache();
    try {
        const result = await apiRequest('setUserAccess', { id, active });
        appState.users = appState.users.map(user => user.id === id ? result.user : user);
        renderUsers();
        saveAppCache();
    } catch (err) {
        appState.users = previous;
        renderUsers();
        saveAppCache();
        showRequestNotice(err, 'Cambio pendiente');
    }
};

window.deleteUser = async function(id) {
    if (!guardAdminAction()) return;
    if (!isRemoteMode()) {
        showAlert('Configura API_URL para administrar usuarios.', 'Modo local', 'warning');
        return;
    }
    const target = appState.users.find(user => user.id === id);
    if (!target) return;
    if (target.canManage || target.id === appState.currentUser?.id) {
        showAlert('Este usuario no se puede eliminar.', 'Acción protegida', 'warning');
        return;
    }
    if (!await confirmAction(`Seguro que deseas eliminar a ${target.email}?`, 'Eliminar usuario', 'Eliminar', true)) return;

    const previous = [...appState.users.map(user => ({ ...user }))];
    appState.users = appState.users.filter(user => user.id !== id);
    renderUsers();
    saveAppCache();
    try {
        await apiRequest('deleteUser', { id });
    } catch (err) {
        appState.users = previous;
        renderUsers();
        saveAppCache();
        showRequestNotice(err, 'Acción pendiente');
    }
};

window.recoverUserPassword = async function(id) {
    if (!guardAdminAction()) return;
    if (!isRemoteMode()) {
        showAlert('Configura API_URL para recuperar contraseñas.', 'Modo local', 'warning');
        return;
    }
    const target = appState.users.find(user => user.id === id);
    if (!target || target.canManage) return;

    const recovered = appState.recoveredPasswords[id];
    if (recovered?.revealed) {
        appState.recoveredPasswords[id] = { ...recovered, revealed: false };
        renderUsers();
        return;
    }
    const message = recovered
        ? `Se generará otra clave temporal para ${target.email}. La clave anterior dejará de funcionar.`
        : `Se generará una clave temporal nueva para ${target.email}. La clave anterior dejará de funcionar.`;
    if (!await confirmAction(message, 'Recuperar clave', recovered ? 'Generar otra' : 'Generar')) return;
    let tempPassword = generateMemorablePassword();
    while (recovered?.password === tempPassword) tempPassword = generateMemorablePassword();
    appState.recoveredPasswords[id] = { password: tempPassword, revealed: true };
    renderUsers();
    try {
        const result = await apiRequest('resetUserPassword', { id, tempPassword });
        if (result.user) {
            appState.users = appState.users.map(user => user.id === id ? result.user : user);
        }
        appState.recoveredPasswords[id] = { password: result.tempPassword || tempPassword, revealed: true };
        renderUsers();
        saveAppCache();
    } catch (err) {
        delete appState.recoveredPasswords[id];
        renderUsers();
        showRequestNotice(err, 'Acción pendiente');
    }
};

window.copyRecoveredPassword = async function(id) {
    const recovered = appState.recoveredPasswords[id];
    if (!recovered?.password) return;
    try {
        await navigator.clipboard.writeText(recovered.password);
        showAlert('Clave copiada al portapapeles.', 'Copiada', 'success');
    } catch (err) {
        showAlert('No se pudo copiar automáticamente. Selecciona la clave y cópiala manualmente.', 'Portapapeles', 'warning');
    }
};

const escapeHTML = (value) => {
    return repairText(value).replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    })[char]);
};

function repairText(value) {
    let text = String(value ?? '');
    if (!/[\u00c3\u00c2]/.test(text) || typeof TextDecoder === 'undefined') return text;
    for (let index = 0; index < 2 && /[\u00c3\u00c2]/.test(text); index += 1) {
        try {
            const bytes = Uint8Array.from([...text].map(char => char.charCodeAt(0) & 255));
            const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
            if (!decoded || decoded === text) break;
            text = decoded;
        } catch (error) {
            break;
        }
    }
    return text;
}

function repairStaticTextEncoding() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(node => {
        const fixed = repairText(node.nodeValue);
        if (fixed !== node.nodeValue) node.nodeValue = fixed;
    });
    document.querySelectorAll('[placeholder], [aria-label], [title]').forEach(element => {
        ['placeholder', 'aria-label', 'title'].forEach(attribute => {
            if (!element.hasAttribute(attribute)) return;
            const fixed = repairText(element.getAttribute(attribute));
            if (fixed !== element.getAttribute(attribute)) element.setAttribute(attribute, fixed);
        });
    });
}

function normalizeSearchText(value) {
    return repairText(value)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\w\s$.-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function matchesSmartSearch(searchTerm, values) {
    const tokens = normalizeSearchText(searchTerm).split(' ').filter(Boolean);
    if (!tokens.length) return true;
    const haystack = normalizeSearchText(values.filter(value => value !== undefined && value !== null).join(' '));
    return tokens.every(token => haystack.includes(token));
}

// Navigation
function setupNavigation() {
    navBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            // Update active button
            navBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            
            // Show target view
            const targetId = btn.getAttribute('data-target');
            views.forEach(v => v.classList.remove('active'));
            document.getElementById(targetId).classList.add('active');

            if (targetId === 'admin-view') {
                const activeFilter = document.querySelector('.filter-btn.active').getAttribute('data-filter');
                updateAdminDashboard(activeFilter);
            }
        });
    });
}

// Forms & Modals
function registrationDraftKey() {
    return `piscinaRegistrationDraft:${appState.currentUser?.id || 'local'}`;
}

function saveRegistrationDraft() {
    if (!appState.currentUser) return;
    const draft = {
        kidName: document.getElementById('kid-name').value,
        parentName: document.getElementById('parent-name').value,
        parentPhone: document.getElementById('parent-phone').value,
        serviceId: timeSelect.value, sectionId: appState.activeSectionId,
        pendingRecord: addKidForm.dataset.pendingRecord || ''
    };
    if (draft.kidName || draft.parentName || draft.parentPhone || draft.pendingRecord) {
        sessionStorage.setItem(registrationDraftKey(), JSON.stringify(draft));
    } else sessionStorage.removeItem(registrationDraftKey());
}

function restoreRegistrationDraft() {
    if (!appState.currentUser || regFormContainer.classList.contains('open')) return;
    let draft;
    try { draft = JSON.parse(sessionStorage.getItem(registrationDraftKey()) || 'null'); } catch { return; }
    if (!draft) return;
    const section = getActiveSections().find(s => s.id === draft.sectionId);
    if (!section || !isSectionUnlocked(section)) return;
    appState.activeSectionId = section.id;
    renderSectionSwitcher();
    document.getElementById('kid-name').value = draft.kidName || '';
    document.getElementById('parent-name').value = draft.parentName || '';
    document.getElementById('parent-phone').value = draft.parentPhone || '';
    timeSelect.value = draft.serviceId;
    addKidForm.dataset.pendingRecord = draft.pendingRecord || '';
    addKidForm.dataset.updateDirty = 'true';
    regFormContainer.style.display = 'flex';
    regFormContainer.classList.add('open');
}

function setupForms() {
    addKidForm.addEventListener('input', saveRegistrationDraft);
    addKidForm.addEventListener('change', saveRegistrationDraft);
    addKidForm.addEventListener('reset', () => {
        delete addKidForm.dataset.pendingRecord;
        sessionStorage.removeItem(registrationDraftKey());
    });
    const openRegistrationForm = () => {
        regFormContainer.style.display = 'flex';
        regFormContainer.classList.remove('closing');
        requestAnimationFrame(() => regFormContainer.classList.add('open'));
        setTimeout(() => document.getElementById('kid-name').focus(), 180);
    };
    const closeRegistrationForm = () => {
        if (addKidForm.dataset.submitting === 'true') return;
        regFormContainer.classList.remove('open');
        regFormContainer.classList.add('closing');
        setTimeout(() => {
            regFormContainer.style.display = 'none';
            regFormContainer.classList.remove('closing');
        }, 220);
    };

    addKidBtn.addEventListener('click', () => {
        if (regFormContainer.classList.contains('open')) closeRegistrationForm();
        else openRegistrationForm();
    });

    cancelAddBtn.addEventListener('click', () => {
        if (addKidForm.dataset.submitting === 'true') return;
        closeRegistrationForm();
        addKidForm.reset();
    });

    regFormContainer.addEventListener('click', event => {
        if (event.target === regFormContainer) closeRegistrationForm();
    });

    addKidForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (addKidForm.dataset.submitting === 'true') return;
        if (!getCurrentSection() || !appState.services.some(s => s.active)) {
            showAlert('Walter debe crear un juego visible y una tarifa activa antes de registrar ingresos.', 'Configuración pendiente', 'warning');
            return;
        }
        
        const submitBtn = addKidForm.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        const kidName = document.getElementById('kid-name').value.trim();
        const parentName = document.getElementById('parent-name').value.trim();
        const parentPhone = document.getElementById('parent-phone').value.trim();
        const selectedService = getSelectedService();
        const durationMinutes = Number(selectedService.durationMinutes);
        const price = Number(selectedService.price);
        
        const pendingRecord = JSON.parse(addKidForm.dataset.pendingRecord || 'null');
        const now = pendingRecord?.startTime || Date.now();
        const endTime = now + (durationMinutes * 60 * 1000);
        
        const newRecord = {
            id: pendingRecord?.id || `rec_${crypto.randomUUID()}`,
            kidName,
            parentName,
            parentPhone,
            durationMinutes,
            price,
            serviceId: selectedService.id,
            serviceName: selectedService.name,
            sectionId: appState.activeSectionId,
            sectionName: getSectionName(),
            startTime: now,
            endTime: endTime,
            isActive: true,
            createdAt: now,
            updatedAt: now,
            syncState: isRemoteMode() ? 'saving' : 'synced'
        };
        addKidForm.dataset.pendingRecord = JSON.stringify(newRecord);
        saveRegistrationDraft();
        addKidForm.dataset.submitting = 'true';
        const controls = [...addKidForm.elements].filter(control => !control.disabled);
        controls.forEach(control => { control.disabled = true; });
        const submitLabel = submitBtn.textContent;
        submitBtn.textContent = 'Guardando…';
        
        try {
            if (isRemoteMode()) {
                const result = await apiRequest('createRecord', { record: newRecord });
                appState.records = [result.record, ...appState.records.filter(record => record.id !== newRecord.id)];
            } else {
                appState.records.unshift({ ...newRecord, syncState: 'synced' });
            }
            appState.activePage = 1;
            delete addKidForm.dataset.submitting;
            addKidForm.reset();
            closeRegistrationForm();
            saveState();
            renderActiveKids();
            updateAdminDashboard(document.querySelector('.filter-btn.active').getAttribute('data-filter'));
        } catch (err) {
            showRequestNotice(err, 'Ingreso pendiente de confirmar', ' Los datos del ingreso se conservaron para reintentar.');
        } finally {
            delete addKidForm.dataset.submitting;
            controls.forEach(control => { control.disabled = false; });
            submitBtn.textContent = submitLabel;
            submitBtn.disabled = false;
        }
    });

    // Edit Form
    document.getElementById('edit-record-service').addEventListener('change', event => {
        const service = appState.services.find(s => s.id === event.target.value);
        if (!service) return;
        document.getElementById('edit-duration').value = service.durationMinutes;
        document.getElementById('edit-price').value = service.price;
    });
    cancelEditBtn.addEventListener('click', () => {
        editModal.style.display = 'none';
        editKidForm.reset();
    });

    editKidForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!guardAdminAction()) return;
        const id = document.getElementById('edit-id').value;
        const recordIndex = appState.records.findIndex(r => r.id === id);
        
        if (recordIndex !== -1) {
            const submitBtn = editKidForm.querySelector('button[type="submit"]');
            const previousRecords = [...appState.records.map(record => ({ ...record }))];
            try {
                appState.records[recordIndex].kidName = document.getElementById('edit-kid-name').value;
                appState.records[recordIndex].parentName = document.getElementById('edit-parent-name').value;
                appState.records[recordIndex].parentPhone = document.getElementById('edit-parent-phone').value;
                appState.records[recordIndex].updatedAt = Date.now();
                appState.records[recordIndex].expectedUpdatedAt = Number(editKidForm.dataset.recordVersion);
                appState.records[recordIndex].syncState = isRemoteMode() ? 'saving' : 'synced';
                
                const edited = appState.records[recordIndex];
                edited.sectionId = document.getElementById('edit-record-section').value;
                edited.sectionName = appState.sections.find(s => s.id === edited.sectionId)?.name || edited.sectionName;
                edited.serviceId = document.getElementById('edit-record-service').value;
                edited.serviceName = appState.services.find(s => s.id === edited.serviceId)?.name || edited.serviceName;
                edited.durationMinutes = Number(document.getElementById('edit-duration').value);
                edited.price = Number(document.getElementById('edit-price').value);
                edited.startTime = new Date(document.getElementById('edit-start-time').value).getTime();
                edited.endTime = edited.startTime + edited.durationMinutes * 60000;
                edited.isActive = document.getElementById('edit-is-active').checked;
                if (!Number.isFinite(edited.startTime) || !Number.isFinite(edited.durationMinutes) || edited.durationMinutes <= 0 || !Number.isFinite(edited.price) || edited.price < 0) throw new Error('Revisa fecha, duración y valor.');
                const extraTime = parseInt(document.getElementById('edit-extra-time').value) || 0;
                if (extraTime > 0) {
                    appState.records[recordIndex].durationMinutes += extraTime;
                    appState.records[recordIndex].endTime += (extraTime * 60 * 1000);
                }

                submitBtn.disabled = true;
                saveState();
                editModal.style.display = 'none';
                renderActiveKids();
                updateAdminDashboard(document.querySelector('.filter-btn.active').getAttribute('data-filter'));

                if (isRemoteMode()) {
                    const result = await apiRequest('updateRecord', { record: appState.records[recordIndex] });
                    appState.records = appState.records.map(record => record.id === id ? result.record : record);
                }
                
                saveState();
                renderActiveKids();
                updateAdminDashboard(document.querySelector('.filter-btn.active').getAttribute('data-filter'));
                editKidForm.reset();
            } catch (err) {
                appState.records = previousRecords;
                saveState();
                renderActiveKids();
                updateAdminDashboard(document.querySelector('.filter-btn.active').getAttribute('data-filter'));
                showRequestNotice(err, 'Cambio pendiente');
            } finally {
                submitBtn.disabled = false;
            }
            return;
        }
    });
}

function setupActiveSearch() {
    activeSearchInput.addEventListener('input', () => {
        appState.activeSearchTerm = activeSearchInput.value.trim();
        appState.activePage = 1;
        renderActiveKids();
    });
}

// Active Kids Rendering & Timer
function renderActiveKidsLegacy() {
    const activeRecords = getCurrentSectionRecords().filter(r => r.isActive).sort((a, b) => a.endTime - b.endTime);
    activeCount.textContent = activeRecords.length;
    
    if (activeRecords.length === 0) {
        activeKidsGrid.innerHTML = `
            <div class="empty-state">
                <i class="ph ph-smiley-blank"></i>
                <p>No hay niños registrados en este momento.</p>
            </div>
        `;
        return;
    }

    activeKidsGrid.innerHTML = '';
    const now = Date.now();

    activeRecords.forEach(record => {
        const remainingMs = record.endTime - now;
        const isTimeUp = remainingMs <= 0;
        
        const card = document.createElement('div');
        card.className = `kid-card ${isTimeUp ? 'time-up' : ''}`;
        card.id = `card-${record.id}`;
        
        // Calculate display time
        let displayTime = "00:00";
        if (!isTimeUp) {
            const totalSeconds = Math.floor(remainingMs / 1000);
            const m = Math.floor(totalSeconds / 60);
            const s = totalSeconds % 60;
            displayTime = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        }
        
        card.innerHTML = `
            <div class="kid-card-header">
                <div class="kid-info">
                    <h3>${record.kidName}</h3>
                    <p><i class="ph ph-user"></i> ${record.parentName}</p>
                    <p><i class="ph ph-phone"></i> ${record.parentPhone}</p>
                </div>
            </div>
            <div class="timer-display" id="timer-${record.id}">
                ${displayTime}
            </div>
            <div class="kid-actions">
                ${isAdmin() ? `<button onclick="editRecord('${record.id}')"><i class="ph ph-pencil-simple"></i> Editar</button><button onclick="deleteHistoryRecord('${record.id}')" aria-label="Eliminar registro"><i class="ph ph-trash"></i></button>` : ''}
                <button onclick="finishRecord('${record.id}')"><i class="ph ph-check-circle"></i> Finalizar</button>
            </div>
        `;
        
        activeKidsGrid.appendChild(card);
    });
}

function renderActiveKids() {
    const now = Date.now();
    const activeRecords = getCurrentSectionRecords()
        .filter(r => r.isActive)
        .sort((a, b) => {
            const aExpired = a.endTime <= now;
            const bExpired = b.endTime <= now;
            if (aExpired !== bExpired) return aExpired ? -1 : 1;
            return a.endTime - b.endTime;
        });
    const expiredRecords = activeRecords.filter(r => r.endTime <= now);
    activeCount.textContent = activeRecords.length;
    selectExpiredBtn.hidden = expiredRecords.length === 0;

    if (activeRecords.length === 0) {
        activeKidsGrid.innerHTML = `
            <div class="empty-state">
                <i class="ph ph-smiley-blank"></i>
                <p>No hay niños registrados en este momento.</p>
            </div>
        `;
        activePagination.innerHTML = '';
        activePageSummary.textContent = '';
        updateBatchActionBar();
        return;
    }

    const searchTerm = appState.activeSearchTerm;
    const filteredRecords = searchTerm
        ? activeRecords.filter(record => matchesSmartSearch(searchTerm, [
            record.kidName,
            record.parentName,
            record.parentPhone,
            record.serviceName,
            record.durationMinutes,
            record.price,
            record.endTime <= now ? 'vencido terminado alerta' : 'activo'
        ]))
        : activeRecords;

    if (filteredRecords.length === 0) {
        activeKidsGrid.innerHTML = `
            <div class="empty-state">
                <i class="ph ph-magnifying-glass"></i>
                <p>No encontramos niños con esa búsqueda.</p>
            </div>
        `;
        activePagination.innerHTML = '';
        activePageSummary.textContent = '0 resultados';
        updateBatchActionBar();
        return;
    }

    const totalPages = Math.max(1, Math.ceil(filteredRecords.length / appState.activePageSize));
    if (appState.activePage > totalPages) appState.activePage = totalPages;

    const startIndex = (appState.activePage - 1) * appState.activePageSize;
    const pageRecords = filteredRecords.slice(startIndex, startIndex + appState.activePageSize);
    const rangeStart = startIndex + 1;
    const rangeEnd = startIndex + pageRecords.length;

    activePageSummary.textContent = `${rangeStart}-${rangeEnd} de ${filteredRecords.length}`;
    activeKidsGrid.innerHTML = '';

    pageRecords.forEach(record => {
        const remainingMs = record.endTime - now;
        const isTimeUp = remainingMs <= 0;
        const alertIndex = isTimeUp ? expiredRecords.findIndex(r => r.id === record.id) + 1 : 0;
        const isSaving = record.syncState === 'saving';
        const card = document.createElement('div');
        const isSelected = appState.selectedExpiredIds.has(record.id);
        card.className = `kid-card ${isTimeUp ? 'time-up' : ''} ${isSelected ? 'selected' : ''} ${isSaving ? 'is-saving' : ''}`;
        card.id = `card-${record.id}`;

        let displayTime = "00:00";
        if (!isTimeUp) {
            const totalSeconds = Math.floor(remainingMs / 1000);
            const m = Math.floor(totalSeconds / 60);
            const s = totalSeconds % 60;
            displayTime = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        }

        card.innerHTML = `
            ${isTimeUp && appState.selectionMode ? `
                <button class="card-selector" type="button" onclick="toggleExpiredSelection('${record.id}')" aria-label="Seleccionar ${escapeHTML(record.kidName)}">
                    <i class="ph ${isSelected ? 'ph-check-circle-fill' : 'ph-circle'}"></i>
                </button>` : ''}
            <div class="kid-card-header">
                <div class="kid-info">
                    <h3>${escapeHTML(record.kidName)}</h3>
                    <p><i class="ph ph-user"></i> ${escapeHTML(record.parentName)}</p>
                    <p><i class="ph ph-phone"></i> ${escapeHTML(record.parentPhone)}</p>
                </div>
                <span class="active-status ${isTimeUp ? 'expired' : ''}">
                    ${isSaving ? '<i class="ph ph-cloud-arrow-up"></i> Guardando' : (isTimeUp ? `<i class="ph ph-bell-ringing bell-alert"></i> Alerta ${alertIndex}` : 'Activo')}
                </span>
            </div>
            <div class="timer-display" id="timer-${record.id}">
                ${displayTime}
            </div>
            <div class="kid-actions ${appState.selectionMode && isTimeUp ? 'selection-actions' : ''}">
                ${isAdmin() ? `<button onclick="editRecord('${record.id}')"><i class="ph ph-pencil-simple"></i> Editar</button><button onclick="deleteHistoryRecord('${record.id}')" aria-label="Eliminar registro"><i class="ph ph-trash"></i></button>` : ''}
                <button onclick="${isTimeUp ? 'acceptExpiredRecord' : 'finishRecord'}('${record.id}')">
                    <i class="ph ${isTimeUp ? 'ph-bell-simple-slash' : 'ph-check-circle'}"></i>
                    ${isTimeUp ? 'Aceptar y finalizar' : 'Finalizar'}
                </button>
            </div>
        `;

        if (isTimeUp && appState.selectionMode) {
            card.addEventListener('click', (event) => {
                if (!event.target.closest('.kid-actions') && !event.target.closest('.card-selector')) toggleExpiredSelection(record.id);
            });
        }

        activeKidsGrid.appendChild(card);
    });

    renderActivePagination(totalPages);
    updateBatchActionBar();
}

function renderActivePagination(totalPages) {
    if (totalPages <= 1) {
        activePagination.innerHTML = '';
        return;
    }

    activePagination.innerHTML = `
        <button class="pagination-btn" ${appState.activePage === 1 ? 'disabled' : ''} onclick="changeActivePage(${appState.activePage - 1})">
            <i class="ph ph-caret-left"></i>
        </button>
        <span>Página ${appState.activePage} de ${totalPages}</span>
        <button class="pagination-btn" ${appState.activePage === totalPages ? 'disabled' : ''} onclick="changeActivePage(${appState.activePage + 1})">
            <i class="ph ph-caret-right"></i>
        </button>
    `;
}

window.changeActivePage = function(page) {
    appState.activePage = page;
    renderActiveKids();
};

function setupBatchSelection() {
    selectExpiredBtn.addEventListener('click', () => {
        appState.selectionMode = true;
            appState.selectedExpiredIds = new Set(
            getCurrentSectionRecords().filter(record => record.isActive && record.endTime <= Date.now()).map(record => record.id)
        );
        renderActiveKids();
    });
    cancelSelectionBtn.addEventListener('click', exitSelectionMode);
    finishSelectedBtn.addEventListener('click', () => {
        const ids = [...appState.selectedExpiredIds];
        if (ids.length) queueFinishedRecords(ids);
        exitSelectionMode();
    });
    window.addEventListener('online', processFinishQueue);
    updateSyncStatus();
}

window.toggleExpiredSelection = function(id) {
    if (appState.selectedExpiredIds.has(id)) appState.selectedExpiredIds.delete(id);
    else appState.selectedExpiredIds.add(id);
    renderActiveKids();
};

function exitSelectionMode() {
    appState.selectionMode = false;
    appState.selectedExpiredIds.clear();
    renderActiveKids();
}

function updateBatchActionBar() {
    batchActionBar.hidden = !appState.selectionMode;
    selectedExpiredCount.textContent = appState.selectedExpiredIds.size;
    finishSelectedBtn.disabled = appState.selectedExpiredIds.size === 0;
}

function persistFinishQueue() {
    localStorage.setItem('piscinaFinishQueue', JSON.stringify(appState.finishQueue));
    updateSyncStatus();
}

function updateSyncStatus() {
    if (!syncStatus) return;
    const pending = appState.finishQueue.length;
    syncStatus.hidden = pending === 0;
    if (pending) syncStatus.innerHTML = `<i class="ph ph-cloud-arrow-up"></i> ${pending} cierre${pending === 1 ? '' : 's'} guardándose en segundo plano`;
}

function queueFinishedRecords(ids) {
    const now = Date.now();
    ids.forEach(id => {
        const record = appState.records.find(item => item.id === id);
        if (!record) return;
        record.isActive = false;
        appState.alertedIds.delete(id);
        if (isRemoteMode() && !appState.finishQueue.some(item => item.id === id)) {
            appState.finishQueue.push({ id, operationId: `finish_${id}_${now}`, attempts: 0, nextTryAt: now });
        }
    });
    appState.activePage = 1;
    saveState();
    persistFinishQueue();
    renderActiveKids();
    updateAdminDashboard(document.querySelector('.filter-btn.active').getAttribute('data-filter'));
    processFinishQueue();
}

async function processFinishQueue() {
    if (!isRemoteMode() || appState.syncingFinishes || !appState.finishQueue.length || !navigator.onLine) return;
    const now = Date.now();
    const ready = appState.finishQueue.filter(item => Number(item.nextTryAt || 0) <= now).slice(0, 100);
    if (!ready.length) {
        const delay = Math.max(500, Math.min(...appState.finishQueue.map(item => item.nextTryAt || now)) - now);
        clearTimeout(appState.syncRetryTimer);
        appState.syncRetryTimer = setTimeout(processFinishQueue, delay);
        return;
    }

    appState.syncingFinishes = true;
    syncStatus.classList.add('is-syncing');
    try {
        const result = await apiRequest('finishRecordsBatch', { items: ready.map(({ id, operationId }) => ({ id, operationId })) });
        const completed = new Set(result.succeeded || []);
        const permanentlyMissing = new Set((result.failed || []).filter(item => item.error === 'Registro no encontrado').map(item => item.id));
        appState.finishQueue = appState.finishQueue.filter(item => !completed.has(item.id) && !permanentlyMissing.has(item.id));
    } catch (error) {
        // Compatibilidad temporal con una implementación anterior del Apps Script.
        if (/no soportada/i.test(error.message || '')) {
            const fallback = await Promise.allSettled(ready.map(item => apiRequest('finishRecord', { id: item.id })));
            const completed = new Set(ready.filter((item, index) => fallback[index].status === 'fulfilled').map(item => item.id));
            appState.finishQueue = appState.finishQueue.filter(item => !completed.has(item.id));
        }
        ready.filter(item => appState.finishQueue.some(queued => queued.id === item.id)).forEach(item => {
            item.attempts = Number(item.attempts || 0) + 1;
            item.nextTryAt = Date.now() + Math.min(30000, 800 * Math.pow(2, item.attempts));
        });
    } finally {
        appState.syncingFinishes = false;
        syncStatus.classList.remove('is-syncing');
        persistFinishQueue();
        if (appState.finishQueue.length) {
            clearTimeout(appState.syncRetryTimer);
            appState.syncRetryTimer = setTimeout(processFinishQueue, 1200);
        }
    }
}

function startGlobalTimer() {
    setInterval(() => {
        if (!appState.currentUser) return;
        const now = Date.now();
        const activeRecords = appState.records.filter(r => r.isActive);
        const newlyExpired = [];
        
        activeRecords.forEach(record => {
            const remainingMs = record.endTime - now;
            const timerEl = document.getElementById(`timer-${record.id}`);
            const cardEl = document.getElementById(`card-${record.id}`);

            const alertKey = `${record.id}:${record.endTime}`;
            if (remainingMs > 0 && remainingMs <= 120000 && !appState.soonAlerted.has(alertKey)) {
                appState.soonAlerted.add(alertKey);
                sendBrowserNotification('El tiempo está por terminar', `${record.kidName} · ${record.sectionName || getSectionName(record.sectionId)} · Quedan menos de 2 minutos.`, `soon-${alertKey}`);
            }
            if (remainingMs <= 0 && !appState.alertedIds.has(alertKey)) {
                appState.alertedIds.add(alertKey);
                newlyExpired.push(record.id);
            }
            
            if (!timerEl || !cardEl) return;

            if (remainingMs <= 0) {
                if (!cardEl.classList.contains('time-up')) {
                    cardEl.classList.add('time-up');
                    timerEl.textContent = "00:00";
                    const statusEl = cardEl.querySelector('.active-status');
                    if (statusEl) {
                        statusEl.textContent = 'Terminado';
                        statusEl.classList.add('expired');
                    }
                    // Vibration (supported browsers)
                    if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 200]);
                }
            } else {
                const totalSeconds = Math.floor(remainingMs / 1000);
                const m = Math.floor(totalSeconds / 60);
                const s = totalSeconds % 60;
                timerEl.textContent = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
            }
        });

        if (newlyExpired.length > 0) {
            appState.activePage = 1;
            notifyExpiredRecords(newlyExpired);
            syncExpiredPushAlerts(newlyExpired);
            playAlarm(Math.min(newlyExpired.length, 3));
            if (navigator.vibrate) navigator.vibrate([250, 100, 250, 100, 250]);
            renderActiveKids();
        }
    }, 1000);
}

window.editRecord = function(id) {
    if (!guardAdminAction()) return;
    const record = appState.records.find(r => r.id === id);
    if (!record) return;
    
    document.getElementById('edit-id').value = record.id;
    document.getElementById('edit-kid-name').value = record.kidName;
    document.getElementById('edit-parent-name').value = record.parentName;
    document.getElementById('edit-parent-phone').value = record.parentPhone;
    document.getElementById('edit-extra-time').value = "0";
    document.getElementById('edit-duration').value = record.durationMinutes;
    document.getElementById('edit-price').value = record.price;
    const startDate = new Date(record.startTime);
    document.getElementById('edit-start-time').value = new Date(startDate.getTime() - startDate.getTimezoneOffset() * 60000).toISOString().slice(0, 23);
    editKidForm.dataset.recordVersion = String(record.updatedAt || 0);
    document.getElementById('edit-is-active').checked = record.isActive;
    const sections = appState.sections.filter(s => s.active || s.id === getRecordSectionId(record));
    if (!sections.some(s => s.id === getRecordSectionId(record))) sections.push({ id: getRecordSectionId(record), name: `${record.sectionName || 'Juego'} (eliminado)` });
    document.getElementById('edit-record-section').innerHTML = sections.map(s => `<option value="${escapeHTML(s.id)}" ${s.id === getRecordSectionId(record) ? 'selected' : ''}>${escapeHTML(s.name)}</option>`).join('');
    const services = appState.services.filter(s => s.active || s.id === record.serviceId);
    if (!services.some(s => s.id === record.serviceId)) services.push({ id: record.serviceId || '', name: record.serviceName || 'Tarifa original' });
    document.getElementById('edit-record-service').innerHTML = services.map(s => `<option value="${escapeHTML(s.id)}" ${s.id === (record.serviceId || '') ? 'selected' : ''}>${escapeHTML(s.name)}</option>`).join('');
    
    editModal.style.display = 'flex';
};

async function completeActiveRecord(id) {
    queueFinishedRecords([id]);
}

window.finishRecord = async function(id) {
    if(await confirmAction('Seguro que deseas marcar este tiempo como finalizado?', 'Finalizar tiempo', 'Finalizar')) {
        completeActiveRecord(id);
    }
};

window.acceptExpiredRecord = function(id) {
    completeActiveRecord(id);
};

// Admin Dashboard
function setupAdminFilters() {
    let searchTimer;
    filterBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            filterBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            resetHistorySelection();
            updateAdminDashboard(btn.getAttribute('data-filter'));
        });
    });

    searchInput.addEventListener('input', () => {
        resetHistorySelection();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => updateAdminDashboard(getCurrentHistoryFilterType()), 100);
    });

    if (exportHistoryPdfBtn) exportHistoryPdfBtn.addEventListener('click', exportHistoryPdf);
    if (exportHistoryExcelBtn) exportHistoryExcelBtn.addEventListener('click', exportHistoryExcel);
}

function getCurrentHistoryFilterType() {
    return document.querySelector('.filter-btn.active')?.getAttribute('data-filter') || 'today';
}

function getHistoryFilterLabel(filterType) {
    return ({
        today: 'Hoy',
        yesterday: 'Ayer',
        '7days': 'Últimos 7 días',
        '15days': 'Últimos 15 días',
        '30days': 'Últimos 30 días',
        all: 'Todos'
    })[filterType] || 'Historial';
}

function getFilteredHistoryRecords(filterType = getCurrentHistoryFilterType()) {
    const now = new Date();
    now.setHours(0,0,0,0);
    const todayMs = now.getTime();
    const dayMs = 24 * 60 * 60 * 1000;
    
    const searchTerm = searchInput.value.trim();
    
    const source = document.getElementById('history-scope')?.value === 'all' ? appState.records : getCurrentSectionRecords();
    return source.filter(r => {
        // Date Filtering
        let inDateRange = true;
        const recordDate = new Date(r.startTime);
        recordDate.setHours(0,0,0,0);
        const recordDateMs = recordDate.getTime();
        
        switch(filterType) {
            case 'today':
                inDateRange = recordDateMs === todayMs;
                break;
            case 'yesterday':
                inDateRange = recordDateMs === (todayMs - dayMs);
                break;
            case '7days':
                inDateRange = recordDateMs >= (todayMs - (7 * dayMs));
                break;
            case '15days':
                inDateRange = recordDateMs >= (todayMs - (15 * dayMs));
                break;
            case '30days':
                inDateRange = recordDateMs >= (todayMs - (30 * dayMs));
                break;
            case 'all':
                inDateRange = true;
                break;
        }

        if (!inDateRange) return false;
        if (!searchTerm) return true;
        // Search Filtering
        const inSearch = matchesSmartSearch(searchTerm, [
            r.id,
            r.kidName,
            r.parentName,
            r.parentPhone,
            r.serviceName,
            r.durationMinutes,
            r.price,
            formatCurrency(r.price),
            r.isActive ? 'activo en piscina' : 'finalizado historial',
            historySearchDateFormatter.format(new Date(r.startTime))
        ]);

        return inDateRange && inSearch;
    }).sort((a, b) => b.startTime - a.startTime);
}

function updateAdminDashboard(filterType) {
    let filteredRecords = getFilteredHistoryRecords(filterType);
    const matchingIds = new Set(filteredRecords.map(r => r.id));
    appState.historySelection = new Set([...appState.historySelection].filter(id => matchingIds.has(id)));
    renderHistoryBulkControls(filteredRecords);
    const totalPages = Math.max(1, Math.ceil(filteredRecords.length / appState.historyPageSize));
    appState.historyPage = Math.min(appState.historyPage, totalPages);
    const pageStart = (appState.historyPage - 1) * appState.historyPageSize;
    const pagination = document.getElementById('history-pagination');
    if (pagination) {
        pagination.innerHTML = `<button type="button" class="btn btn-secondary" onclick="changeHistoryPage(-1)" ${appState.historyPage <= 1 ? 'disabled' : ''} aria-label="Página anterior"><i class="ph ph-caret-left"></i></button><span>${filteredRecords.length ? pageStart + 1 : 0}–${Math.min(pageStart + appState.historyPageSize, filteredRecords.length)} de ${filteredRecords.length}</span><button type="button" class="btn btn-secondary" onclick="changeHistoryPage(1)" ${appState.historyPage >= totalPages ? 'disabled' : ''} aria-label="Página siguiente"><i class="ph ph-caret-right"></i></button>`;
    }

    if (exportHistoryPdfBtn) exportHistoryPdfBtn.disabled = filteredRecords.length === 0;
    if (exportHistoryExcelBtn) exportHistoryExcelBtn.disabled = filteredRecords.length === 0;

    // Calculate totals
    const totalIncome = filteredRecords.reduce((sum, r) => sum + r.price, 0);
    totalIncomeEl.textContent = formatCurrency(totalIncome);
    totalKidsServedEl.textContent = filteredRecords.length;

    // Render List
    if (filteredRecords.length === 0) {
        historyListEl.innerHTML = `
            <div class="empty-state">
                <i class="ph ph-receipt"></i>
                <p>No hay registros para este periodo o búsqueda.</p>
            </div>
        `;
        return;
    }

    historyListEl.innerHTML = '';
    const fragment = document.createDocumentFragment();
    filteredRecords.slice(pageStart, pageStart + appState.historyPageSize).forEach(r => {
        const dateObj = new Date(r.startTime);
        const dateStr = dateObj.toLocaleDateString('es-CO', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        
        const item = document.createElement('div');
        item.className = 'history-item';
        item.innerHTML = `
            ${isAdmin() ? `<input class="history-checkbox" type="checkbox" data-record-id="${escapeHTML(r.id)}" aria-label="Seleccionar a ${escapeHTML(r.kidName)}" ${appState.historySelection.has(r.id) ? 'checked' : ''}>` : ''}
            <div class="history-info">
                <h4>${escapeHTML(r.kidName)} (${escapeHTML(r.serviceName || `${r.durationMinutes} min`)})</h4>
                <p>${escapeHTML(r.parentName)} - ${escapeHTML(r.parentPhone)} • ${dateStr}</p><small>${escapeHTML(r.sectionName || getSectionName(r.sectionId))}</small>
            </div>
            <div class="history-price">
                ${formatCurrency(r.price)}
                ${r.isActive ? '<span class="active-history-status">Activo</span>' : ''}
                <button class="history-print-btn" onclick="printReceipt('${r.id}')" aria-label="Imprimir factura">
                    <i class="ph ph-printer"></i>
                </button>
                ${isAdmin() ? `<button class="history-print-btn" onclick="editRecord('${r.id}')" aria-label="Editar registro"><i class="ph ph-pencil-simple"></i></button><button class="history-delete-btn" onclick="deleteHistoryRecord('${r.id}')" aria-label="Eliminar registro">
                    <i class="ph ph-trash"></i>
                </button>` : ''}
            </div>
        `;
        fragment.appendChild(item);
    });
    historyListEl.appendChild(fragment);
}

window.deleteHistoryRecord = async function(id) {
    if (!guardAdminAction()) return;
    if (!await confirmAction('Seguro que deseas eliminar este registro?', 'Eliminar registro', 'Eliminar', true)) return;
    const previousRecords = [...appState.records.map(record => ({ ...record }))];
    const previousQueue = [...appState.finishQueue.map(item => ({ ...item }))];
    appState.records = appState.records.filter(record => record.id !== id);
    appState.finishQueue = appState.finishQueue.filter(item => item.id !== id);
    saveState();
    persistFinishQueue();
    renderActiveKids();
    updateAdminDashboard(document.querySelector('.filter-btn.active').getAttribute('data-filter'));
    try {
        if (isRemoteMode()) await apiRequest('deleteRecord', { id });
        saveState();
    } catch (err) {
        appState.records = previousRecords;
        appState.finishQueue = previousQueue;
        saveState();
        persistFinishQueue();
        renderActiveKids();
        updateAdminDashboard(document.querySelector('.filter-btn.active').getAttribute('data-filter'));
        showRequestNotice(err, 'Acción pendiente');
    }
};

function formatReceiptCurrency(amount) {
    return '$ ' + Number(amount || 0).toLocaleString('es-CO', { maximumFractionDigits: 0 });
}

function formatReceiptDate(value) {
    return new Date(value).toLocaleString('es-CO', {
        day: 'numeric',
        month: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
    });
}

function formatReceiptTime(value) {
    return new Date(value).toLocaleTimeString('es-CO', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
    });
}

function buildReceiptDocument(record) {
    const started = formatReceiptDate(record.startTime);
    const ended = formatReceiptTime(record.endTime);
    const total = formatReceiptCurrency(record.price);
    const appName = getAppName().toUpperCase();
    const serviceLabel = record.serviceName || `${Number(record.durationMinutes || 0)} MIN`;
    return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<title>RECIBO ${escapeHTML(record.id)}</title>
<style>
  @page {
    size: A4;
    margin: 4mm;
  }

  * {
    box-sizing: border-box;
    text-transform: uppercase;
    letter-spacing: 1px;
  }

  body {
    margin: 0;
    padding: 0;
    font-family: "Courier New", monospace;
    font-size: 27px;
    font-weight: 800;
    color: #000;
    background: #fff;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  .recibo {
    width: 100%;
    min-height: auto;
    padding: 4mm 5mm;
  }

  .center {
    text-align: center;
  }

  .logo {
    max-width: 280px;
    margin: 0 auto 10px;
    display: block;
  }

  .title {
    font-size: 48px;
    font-weight: 900;
    margin-bottom: 6px;
  }

  .subtitle {
    font-size: 27px;
    font-weight: 800;
    margin-bottom: 14px;
  }

  .line {
    border-top: 4px dashed #000;
    margin: 14px 0;
  }

  .row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 22px;
    margin: 9px 0;
    font-size: 28px;
    font-weight: 900;
  }

  .label {
    font-weight: 900;
    flex: 0 0 auto;
  }

  .value {
    text-align: right;
    font-weight: 900;
    overflow-wrap: anywhere;
  }

  .total-box {
    border: 4px dashed #000;
    padding: 16px;
    margin-top: 16px;
  }

  .total-box .label {
    font-size: 27px;
  }

  .total {
    font-size: 58px;
    font-weight: 900;
    text-align: center;
    margin-top: 10px;
  }

  .footer {
    font-size: 23px;
    font-weight: 800;
    text-align: center;
    margin-top: 14px;
  }

  @media screen {
    html {
      background: #f4f4f4;
    }

    body {
      max-width: 210mm;
      margin: 0 auto;
      box-shadow: 0 18px 60px rgba(0, 0, 0, .14);
    }
  }

  @media print {
    body {
      box-shadow: none;
    }
  }
</style>
</head>
<body>
<div class="recibo">
  <div class="center">
    <img src="images/logo.png" class="logo" alt="LOGO">
    <div class="title">${escapeHTML(appName)}</div>
    <div class="subtitle">RECIBO DE SERVICIO</div>
  </div>

  <div class="line"></div>

  <div class="row">
    <div class="label">RECIBO</div>
    <div class="value">${escapeHTML(record.id)}</div>
  </div>

  <div class="row">
    <div class="label">NIÑO</div>
    <div class="value">${escapeHTML(record.kidName)}</div>
  </div>

  <div class="row">
    <div class="label">RESPONSABLE</div>
    <div class="value">${escapeHTML(record.parentName)}</div>
  </div>

  <div class="row">
    <div class="label">TELÉFONO</div>
    <div class="value">${escapeHTML(record.parentPhone)}</div>
  </div>

  <div class="row">
    <div class="label">SERVICIO</div>
    <div class="value">${escapeHTML(serviceLabel)}</div>
  </div>

  <div class="row">
    <div class="label">FECHA</div>
    <div class="value">${escapeHTML(started)}</div>
  </div>

  <div class="row">
    <div class="label">SALIDA</div>
    <div class="value">${escapeHTML(ended)}</div>
  </div>

  <div class="line"></div>

  <div class="total-box">
    <div class="center label">TOTAL A PAGAR</div>
    <div class="total">${escapeHTML(total)}</div>
  </div>

  <div class="footer">
    ¡GRACIAS POR SU VISITA!<br>
    CONSERVE ESTE RECIBO
  </div>
</div>

<script>
  window.onload = function () {
    setTimeout(function () {
      window.print();
    }, 120);
    window.onafterprint = function () {
      window.close();
    };
  };
<\/script>
</body>
</html>`;
    return '<!doctype html><html><head><meta charset="utf-8"><title>Factura ' + escapeHTML(record.id) + '</title><style>' +
        '@page{size:80mm auto;margin:0}*{box-sizing:border-box}html,body{margin:0;padding:0;background:#fff;color:#000}' +
        'body{width:80mm;min-height:112mm;margin:0 auto;padding:4mm 3.8mm 8mm;font:15.8px/1.48 "Courier New",Courier,ui-monospace,monospace;-webkit-print-color-adjust:exact;print-color-adjust:exact}' +
        'h1{font:900 24px/1.05 Arial,Helvetica,sans-serif;text-align:center;margin:0 0 6px;letter-spacing:-.4px;white-space:nowrap}.subtitle{text-align:center;font-size:15px;margin-bottom:13px}' +
        '.dash{border-top:2px dashed #111;height:0;margin:14px 0 15px;width:100%}.field{margin:1px 0;white-space:nowrap;overflow:hidden;text-overflow:clip}strong{font-weight:900}' +
        '.field:nth-child(8) strong,.field:nth-child(10) strong{font-size:0}.field:nth-child(8) strong:before{content:"Ni\\00f1o:";font-size:15.8px}.field:nth-child(10) strong:before{content:"Tel\\00e9fono:";font-size:15.8px}' +
        '.row{display:flex;justify-content:space-between;gap:10px;align-items:flex-start;margin:1px 0;white-space:nowrap}.row span:first-child{min-width:0}.row span:last-child{text-align:right;white-space:nowrap;flex:0 0 auto}' +
        '.total{font:900 22px/1.18 Arial,Helvetica,sans-serif;letter-spacing:.1px;margin-top:0}.thanks{text-align:center;margin:26px 0 3px;font-size:0}.thanks:before{content:"\\00a1 Gracias por visitarnos!";font-size:17px}.note{text-align:center;font-size:14px}' +
        '@media screen{html{background:#f4f4f4}body{box-shadow:0 18px 60px rgba(0,0,0,.14);min-height:112mm}}@media print{button{display:none}body{box-shadow:none;margin:0}}' +
        '</style></head><body>' +
        '<h1>' + escapeHTML(appName) + '</h1><div class="subtitle">Comprobante de servicio</div><div class="dash"></div>' +
        '<div class="field">Factura: ' + escapeHTML(record.id) + '</div><div class="field">Fecha: ' + escapeHTML(started) + '</div><div class="field">Salida estimada: ' + escapeHTML(ended) + '</div><div class="dash"></div>' +
        '<div class="field"><strong>Niño:</strong> ' + escapeHTML(record.kidName) + '</div><div class="field"><strong>Responsable:</strong> ' + escapeHTML(record.parentName) + '</div><div class="field"><strong>Teléfono:</strong> ' + escapeHTML(record.parentPhone) + '</div>' +
        '<div class="dash"></div><div class="row"><span>' + escapeHTML(serviceLabel) + '</span><span>' + formatReceiptCurrency(record.price) + '</span></div>' +
        '<div class="dash"></div><div class="row total"><span>TOTAL</span><span>' + formatReceiptCurrency(record.price) + '</span></div>' +
        '<p class="thanks">¡Gracias por visitarnos!</p><div class="note">Documento informativo</div>' +
        '<script>window.onload=function(){setTimeout(function(){window.print()},120);window.onafterprint=function(){window.close()}}<\/script></body></html>';
}

window.printReceipt = function(id) {
    const record = appState.records.find(item => item.id === id);
    if (!record) return;
    const popup = window.open('', '_blank', 'width=1600,height=1800');
    if (!popup) {
        showAlert('Permite ventanas emergentes para imprimir el recibo.', 'Ventana bloqueada', 'warning');
        return;
    }
    popup.document.write(buildReceiptDocument(record));
    popup.document.close();
    return;
    const started = new Date(record.startTime).toLocaleString('es-CO');
    const ended = new Date(record.endTime).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' });
    popup.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Factura ${escapeHTML(record.id)}</title><style>
        @page{size:80mm auto;margin:3mm}*{box-sizing:border-box}body{width:72mm;margin:0 auto;font:12px/1.4 ui-monospace,Consolas,monospace;color:#000}
        h1{font:700 17px Arial,sans-serif;text-align:center;margin:8px 0 2px}.center{text-align:center}.muted{font-size:10px}.line{border-top:1px dashed #000;margin:10px 0}
        .row{display:flex;justify-content:space-between;gap:8px;margin:4px 0}.total{font-size:16px;font-weight:800}.thanks{text-align:center;margin:14px 0 2px}@media print{button{display:none}}
    </style></head><body>
        <h1>PISCINA DE PELOTAS</h1><div class="center muted">Comprobante de servicio</div><div class="line"></div>
        <div>Factura: ${escapeHTML(record.id)}</div><div>Fecha: ${escapeHTML(started)}</div><div>Salida estimada: ${escapeHTML(ended)}</div><div class="line"></div>
        <div><strong>Niño:</strong> ${escapeHTML(record.kidName)}</div><div><strong>Responsable:</strong> ${escapeHTML(record.parentName)}</div><div><strong>Teléfono:</strong> ${escapeHTML(record.parentPhone)}</div>
        <div class="line"></div><div class="row"><span>Servicio (${Number(record.durationMinutes)} min)</span><span>${formatCurrency(record.price)}</span></div>
        <div class="line"></div><div class="row total"><span>TOTAL</span><span>${formatCurrency(record.price)}</span></div>
        <p class="thanks">¡Gracias por visitarnos!</p><div class="center muted">Documento informativo</div>
        <script>window.onload=()=>{window.print();window.onafterprint=()=>window.close()}<\/script></body></html>`);
    popup.document.close();
};

function getHistoryExportSummary(records) {
    return {
        totalRecords: records.length,
        totalIncome: records.reduce((sum, record) => sum + Number(record.price || 0), 0),
        activeCount: records.filter(record => record.isActive).length
    };
}

function openPrintableHistoryReport(records, filterType) {
    const popup = window.open('', '_blank', 'width=1100,height=800');
    if (!popup) {
        showAlert('Permite ventanas emergentes para generar el PDF.', 'Ventana bloqueada', 'warning');
        return;
    }
    const summary = getHistoryExportSummary(records);
    const generatedAt = new Date().toLocaleString('es-CO');
    const appName = getAppName().toUpperCase();
    const rows = records.map((record, index) => {
        const start = new Date(record.startTime).toLocaleString('es-CO');
        const end = new Date(record.endTime).toLocaleString('es-CO');
        return '<tr>' +
            '<td>' + (index + 1) + '</td>' +
            '<td><strong>' + escapeHTML(record.kidName) + '</strong><span>' + escapeHTML(record.id) + '</span></td>' +
            '<td>' + escapeHTML(record.parentName) + '</td>' +
            '<td>' + escapeHTML(record.parentPhone) + '</td>' +
            '<td>' + escapeHTML(record.serviceName || `${Number(record.durationMinutes || 0)} min`) + '</td>' +
            '<td>' + escapeHTML(start) + '</td>' +
            '<td>' + escapeHTML(end) + '</td>' +
            '<td>' + (record.isActive ? 'Activo' : 'Finalizado') + '</td>' +
            '<td class="money">' + formatCurrency(record.price) + '</td>' +
        '</tr>';
    }).join('');

    popup.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Historial ' + escapeHTML(appName) + '</title><style>' +
        '@page{size:A4 landscape;margin:12mm}*{box-sizing:border-box}body{margin:0;background:#f4f7fb;color:#172033;font:12px/1.45 Inter,Arial,sans-serif}' +
        '.page{max-width:1120px;margin:0 auto;padding:24px}.hero{display:flex;justify-content:space-between;gap:24px;align-items:flex-start;padding:24px;border-radius:24px;color:#fff;background:linear-gradient(135deg,#001f3f,#15537c);box-shadow:0 20px 50px rgba(0,31,63,.18)}' +
        'h1{margin:0;font-size:30px;letter-spacing:-.6px}.meta{opacity:.86;margin-top:6px}.cards{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:18px 0}.card{padding:14px;border-radius:18px;background:#fff;box-shadow:0 10px 28px rgba(15,23,42,.08);border:1px solid #e8edf5}.label{font-size:10px;color:#667085;text-transform:uppercase;font-weight:800;letter-spacing:.7px}.value{font-size:22px;font-weight:900;margin-top:4px;color:#001f3f}' +
        'table{width:100%;border-collapse:separate;border-spacing:0;background:#fff;border-radius:18px;overflow:hidden;box-shadow:0 14px 34px rgba(15,23,42,.08)}th{background:#eef4fb;color:#001f3f;text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:.6px;padding:10px;border-bottom:1px solid #dce7f3}td{padding:10px;border-bottom:1px solid #edf1f6;vertical-align:top}td span{display:block;color:#667085;font-size:10px;margin-top:2px}.money{text-align:right;font-weight:900;color:#001f3f;white-space:nowrap}tr:last-child td{border-bottom:0}.footer{text-align:center;color:#667085;margin-top:16px;font-size:11px}' +
        '@media print{body{background:#fff}.page{padding:0}.hero,.card,table{box-shadow:none}.hero{break-inside:avoid}.cards{break-inside:avoid}}' +
        '</style></head><body><main class="page">' +
        '<section class="hero"><div><h1>' + escapeHTML(appName) + '</h1><div class="meta">Historial de registros · ' + escapeHTML(getHistoryFilterLabel(filterType)) + '</div></div><div class="meta">Generado: ' + escapeHTML(generatedAt) + '</div></section>' +
        '<section class="cards"><div class="card"><div class="label">Registros</div><div class="value">' + summary.totalRecords + '</div></div><div class="card"><div class="label">Ingresos</div><div class="value">' + formatCurrency(summary.totalIncome) + '</div></div><div class="card"><div class="label">Activos</div><div class="value">' + summary.activeCount + '</div></div></section>' +
        '<table><thead><tr><th>#</th><th>Niño / Factura</th><th>Responsable</th><th>Teléfono</th><th>Servicio</th><th>Ingreso</th><th>Salida estimada</th><th>Estado</th><th>Valor</th></tr></thead><tbody>' + rows + '</tbody></table>' +
        '<div class="footer">Documento informativo generado desde el sistema ' + escapeHTML(appName) + '.</div>' +
        '<script>window.onload=function(){setTimeout(function(){window.print()},160)}<\/script></main></body></html>');
    popup.document.close();
}

function exportHistoryPdf() {
    const filterType = getCurrentHistoryFilterType();
    const records = getFilteredHistoryRecords(filterType);
    if (!records.length) {
        showAlert('No hay registros para exportar con el filtro actual.', 'Sin registros', 'warning');
        return;
    }
    openPrintableHistoryReport(records, filterType);
}

function exportHistoryExcel() {
    const filterType = getCurrentHistoryFilterType();
    const records = getFilteredHistoryRecords(filterType);
    if (!records.length) {
        showAlert('No hay registros para exportar con el filtro actual.', 'Sin registros', 'warning');
        return;
    }
    const summary = getHistoryExportSummary(records);
    const rows = records.map((record, index) => {
        return '<tr>' +
            '<td>' + (index + 1) + '</td>' +
            '<td>' + escapeHTML(record.id) + '</td>' +
            '<td>' + escapeHTML(record.kidName) + '</td>' +
            '<td>' + escapeHTML(record.parentName) + '</td>' +
            '<td style="mso-number-format:\\@;">' + escapeHTML(record.parentPhone) + '</td>' +
            '<td>' + escapeHTML(record.serviceName || `${Number(record.durationMinutes || 0)} min`) + '</td>' +
            '<td>' + escapeHTML(new Date(record.startTime).toLocaleString('es-CO')) + '</td>' +
            '<td>' + escapeHTML(new Date(record.endTime).toLocaleString('es-CO')) + '</td>' +
            '<td>' + (record.isActive ? 'Activo' : 'Finalizado') + '</td>' +
            '<td>' + Number(record.price || 0) + '</td>' +
        '</tr>';
    }).join('');
    const html = '<html><head><meta charset="utf-8"><style>' +
        'table{border-collapse:collapse;font-family:Arial,sans-serif}th{background:#001f3f;color:#fff;font-weight:700}td,th{border:1px solid #cfd8e3;padding:8px}tr:nth-child(even){background:#f5f8fc}.money{font-weight:700}' +
        '</style></head><body>' +
        '<table><tr><th colspan="10" style="font-size:18px;background:#001f3f;color:#fff;">' + escapeHTML(getAppName().toUpperCase()) + ' - Historial de registros</th></tr>' +
        '<tr><td colspan="10">Filtro: ' + escapeHTML(getHistoryFilterLabel(filterType)) + ' | Registros: ' + summary.totalRecords + ' | Ingresos: ' + formatCurrency(summary.totalIncome) + '</td></tr>' +
        '<tr><th>#</th><th>Factura</th><th>Niño</th><th>Responsable</th><th>Teléfono</th><th>Servicio</th><th>Ingreso</th><th>Salida estimada</th><th>Estado</th><th>Valor COP</th></tr>' +
        rows + '</table></body></html>';
    const blob = new Blob(['\ufeff', html], { type: 'application/vnd.ms-excel;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const date = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = 'historial-piscina-' + filterType + '-' + date + '.xls';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function setupAssistant() {
    const launcher = document.getElementById('assistant-launcher');
    const panel = document.getElementById('assistant-panel');
    const close = document.getElementById('assistant-close');
    const form = document.getElementById('assistant-form');
    const input = document.getElementById('assistant-input');
    const dateFrom = document.getElementById('assistant-date-from');
    const dateTo = document.getElementById('assistant-date-to');
    const rangeRun = document.getElementById('assistant-range-run');
    const toggle = (open) => {
        panel.classList.toggle('open', open);
        panel.setAttribute('aria-hidden', String(!open));
        if (open) setTimeout(() => input.focus(), 120);
    };
    launcher.addEventListener('click', () => toggle(!panel.classList.contains('open')));
    close.addEventListener('click', () => toggle(false));
    document.querySelectorAll('[data-assistant-action]').forEach(button => {
        button.addEventListener('click', () => runAssistantAction(button.dataset.assistantAction));
    });
    if (rangeRun && dateFrom && dateTo) {
        const today = new Date().toISOString().slice(0, 10);
        dateFrom.value = today;
        dateTo.value = today;
        rangeRun.addEventListener('click', () => {
            addAssistantMessage(getBusinessRangeSummary(dateFrom.value, dateTo.value), 'assistant');
        });
    }
    form.addEventListener('submit', event => {
        event.preventDefault();
        const question = input.value.trim();
        if (!question) return;
        addAssistantMessage(question, 'user');
        input.value = '';
        setTimeout(() => addAssistantMessage(answerSystemQuestion(question), 'assistant'), 280);
    });
    addAssistantMessage('Hola. Estoy pendiente de la operación. Puedo resumir ingresos, tiempos activos, vencimientos, rangos de fechas y ayudarte a imprimir facturas.', 'assistant');
}

function addAssistantMessage(text, role) {
    const messages = document.getElementById('assistant-messages');
    const bubble = document.createElement('div');
    bubble.className = `assistant-message ${role}`;
    bubble.textContent = repairText(text);
    messages.appendChild(bubble);
    messages.scrollTop = messages.scrollHeight;
}

function getTodayRecords() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return getCurrentSectionRecords().filter(record => Number(record.startTime) >= start.getTime());
}

function getRecordsByDateRange(fromValue, toValue) {
    if (!fromValue || !toValue) return [];
    const from = new Date(`${fromValue}T00:00:00`);
    const to = new Date(`${toValue}T23:59:59.999`);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) return null;
    return getCurrentSectionRecords().filter(record => {
        const startTime = Number(record.startTime || 0);
        return startTime >= from.getTime() && startTime <= to.getTime();
    });
}

function getBusinessRangeSummary(fromValue, toValue) {
    const records = getRecordsByDateRange(fromValue, toValue);
    if (records === null) return 'Selecciona un rango válido: la fecha inicial debe ser anterior o igual a la fecha final.';
    if (!records.length) return `No hay registros entre ${fromValue} y ${toValue}.`;
    const income = records.reduce((sum, record) => sum + Number(record.price || 0), 0);
    const active = records.filter(record => record.isActive).length;
    const finished = records.length - active;
    const serviceCounts = records.reduce((acc, record) => {
        const label = repairText(record.serviceName || `${Number(record.durationMinutes || 0)} min`);
        acc[label] = (acc[label] || 0) + 1;
        return acc;
    }, {});
    const topService = Object.entries(serviceCounts).sort((a, b) => b[1] - a[1])[0];
    const average = income / records.length;
    return `Del ${fromValue} al ${toValue}: ${records.length} servicios, ${formatCurrency(income)} en ingresos, promedio ${formatCurrency(average)} por servicio, ${finished} finalizados y ${active} activos. Servicio más vendido: ${topService[0]} (${topService[1]}).`;
}

function runAssistantAction(action) {
    if (action === 'invoice') {
        const latest = [...getCurrentSectionRecords()].sort((a, b) => b.startTime - a.startTime)[0];
        if (latest) printReceipt(latest.id);
        else addAssistantMessage('Todavía no hay registros disponibles para imprimir.', 'assistant');
        return;
    }
    if (action === 'range') {
        const rangePanel = document.getElementById('assistant-range-panel');
        if (rangePanel) rangePanel.hidden = !rangePanel.hidden;
        if (!rangePanel?.hidden) addAssistantMessage('Selecciona fecha inicial y final para analizar el negocio en ese rango.', 'assistant');
        return;
    }
    const prompts = { summary: 'Dame el resumen de hoy', active: '¿Quién está en la piscina?', income: '¿Cuánto hemos vendido hoy?' };
    addAssistantMessage(answerSystemQuestion(prompts[action]), 'assistant');
}

function answerSystemQuestion(question) {
    const q = normalizeSearchText(question);
    const today = getTodayRecords();
    const active = getCurrentSectionRecords().filter(record => record.isActive);
    const expired = active.filter(record => record.endTime <= Date.now());
    const income = today.reduce((sum, record) => sum + Number(record.price || 0), 0);
    if (/ingreso|venta|recaud|dinero|cuanto/.test(q)) return `Hoy van ${formatCurrency(income)} en ${today.length} ingresos. El promedio por servicio es ${formatCurrency(today.length ? income / today.length : 0)}.`;
    if (/venc|termin|alert/.test(q)) return expired.length ? `Hay ${expired.length} tiempo${expired.length === 1 ? '' : 's'} vencido${expired.length === 1 ? '' : 's'}: ${expired.map(item => repairText(item.kidName)).join(', ')}.` : 'Todo está al día: no hay tiempos vencidos en este momento.';
    if (/quien|piscina|activ|nin/.test(q)) return active.length ? `Ahora hay ${active.length} niño${active.length === 1 ? '' : 's'} en la piscina: ${active.map(item => repairText(item.kidName)).join(', ')}.` : 'La piscina está libre en este momento.';
    if (/resumen|hoy|estado/.test(q)) return `Resumen de hoy: ${today.length} servicios, ${formatCurrency(income)} en ingresos, ${active.length} activos y ${expired.length} pendientes de confirmar.`;
    return 'Puedo ayudarte con ingresos de hoy, niños activos, tiempos vencidos, rangos de fechas, un resumen operativo o la factura del registro más reciente.';
}

// Boot up
function animateContent(element) {
    if (!element || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    element.getAnimations().forEach(animation => animation.cancel());
    element.animate([{ opacity: 0, transform: 'translateY(12px) scale(.99)' }, { opacity: 1, transform: 'translateY(0) scale(1)' }], { duration: 280, easing: 'cubic-bezier(.2,.8,.2,1)' });
}

function setupAdminWorkspace() {
    const dashboard = document.querySelector('.admin-dashboard');
    const stats = dashboard.querySelector('.stats-container');
    const history = dashboard.querySelector('.history-section');
    const security = dashboard.querySelector('.security-stack');
    const games = dashboard.querySelector('.section-admin-block');
    const nav = document.createElement('div');
    nav.className = 'admin-workspace-nav';
    nav.innerHTML = `<div class="workspace-title"><span class="section-kicker">CENTRO DE CONTROL</span><span id="live-sync-status" class="live-sync-status" role="status">Conectando…</span></div><div class="admin-tabs" role="tablist" aria-label="Paneles de administración">${[
        ['history', 'ph-chart-bar', 'Historial'], ['brand', 'ph-shield-check', 'Marca y seguridad'], ['tariffs', 'ph-coins', 'Tarifas'], ['games', 'ph-game-controller', 'Juegos'], ['users', 'ph-users', 'Usuarios']
    ].map(([id, icon, label]) => `<button type="button" role="tab" id="admin-tab-${id}" aria-controls="admin-pane-${id}" data-admin-panel="${id}" ${id !== 'history' ? 'data-manager-only' : ''}><i class="ph ${icon}"></i><span>${label}</span></button>`).join('')}</div>`;
    dashboard.before(nav);
    const nodes = { history: [stats, history], brand: [settingsForm, security], tariffs: [serviceForm, servicesList], games: [games], users: [userForm, usersList] };
    const headings = { brand: ['Marca y seguridad', 'Tu negocio, con el control de Walter.'], tariffs: ['Tarifas', 'Ajusta tiempos y valores desde un solo lugar.'], games: ['Tus juegos', 'Edita, cambia la clave o elimina un juego. El historial se conserva.'], users: ['Gestionar usuarios', 'Controla quién puede operar el negocio.'] };
    const panes = Object.entries(nodes).map(([id, children]) => {
        const pane = document.createElement('section');
        pane.id = `admin-pane-${id}`;
        pane.className = `admin-pane ${id === 'history' ? 'history-pane' : 'configuration-pane'}`;
        pane.setAttribute('role', 'tabpanel');
        pane.setAttribute('aria-labelledby', `admin-tab-${id}`);
        if (headings[id]) {
            const heading = document.createElement('div');
            heading.className = 'pane-heading';
            heading.innerHTML = `<h2>${headings[id][0]}</h2><p>${headings[id][1]}</p>`;
            if (id === 'users') {
                heading.classList.add('users-pane-heading');
                heading.innerHTML = `<div><h2>${headings[id][0]}</h2><p>${headings[id][1]}</p></div><button type="button" id="new-user-btn" class="new-user-btn"><i class="ph ph-plus"></i> Nuevo usuario</button>`;
            }
            pane.append(heading);
        }
        children.forEach(child => pane.append(child));
        return pane;
    });
    dashboard.replaceChildren(...panes);
    dashboard.classList.add('admin-workspace');
    nav.querySelectorAll('[data-admin-panel]').forEach(button => {
        button.addEventListener('click', () => showAdminPanel(button.dataset.adminPanel));
        button.addEventListener('keydown', event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const tabs = [...nav.querySelectorAll('[data-admin-panel]')].filter(t => isAdmin() || t.dataset.adminPanel === 'history');
            const index = tabs.indexOf(button);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
            tabs[next].click();
            tabs[next].focus();
        });
    });
    const controls = document.createElement('div');
    controls.className = 'history-management';
    controls.innerHTML = `<label class="history-scope-label"><span><i class="ph ph-stack"></i> Registros</span><select id="history-scope"><option value="current">Juego actual</option><option value="all">Todos los juegos</option></select></label><div class="history-bulk-toolbar" data-manager-only><label class="check-label"><input id="history-select-all" type="checkbox"><span>Seleccionar todos</span></label><span id="history-selected-count" class="selection-count" role="status">0 registros</span><div class="history-selection-actions" hidden><button id="history-clear-selection" type="button" class="selection-clear" aria-label="Limpiar selección"><i class="ph ph-x"></i><span>Limpiar</span></button><button id="history-delete-selected" type="button" class="selection-delete" disabled><i class="ph ph-trash"></i><span>Eliminar</span></button></div></div>`;
    historyListEl.before(controls);
    const pagination = document.createElement('div');
    pagination.id = 'history-pagination';
    pagination.className = 'history-pagination';
    historyListEl.after(pagination);
    document.getElementById('history-scope').addEventListener('change', () => { resetHistorySelection(); updateAdminDashboard(getCurrentHistoryFilterType()); });
    document.getElementById('history-select-all').addEventListener('change', event => {
        if (!guardAdminAction()) return;
        appState.historySelection = new Set(event.target.checked ? getFilteredHistoryRecords().map(r => r.id) : []);
        updateAdminDashboard(getCurrentHistoryFilterType());
    });
    document.getElementById('history-clear-selection').addEventListener('click', () => { resetHistorySelection(); updateAdminDashboard(getCurrentHistoryFilterType()); });
    document.getElementById('history-delete-selected').addEventListener('click', deleteSelectedHistory);
    historyListEl.addEventListener('change', event => {
        const id = event.target.dataset.recordId;
        if (!id || !isAdmin()) return;
        if (event.target.checked) appState.historySelection.add(id); else appState.historySelection.delete(id);
        renderHistoryBulkControls(getFilteredHistoryRecords());
    });
    showAdminPanel('history');
}

function showAdminPanel(id) {
    if (id !== 'history' && !isAdmin()) return;
    const pane = document.getElementById(`admin-pane-${id}`);
    if (!pane) return;
    const changed = appState.adminPanel !== id;
    appState.adminPanel = id;
    document.querySelectorAll('.admin-pane').forEach(element => {
        const active = element === pane;
        element.hidden = !active;
        element.classList.toggle('active', active);
    });
    document.querySelectorAll('[data-admin-panel]').forEach(button => {
        const active = button.dataset.adminPanel === id;
        button.setAttribute('aria-selected', String(active));
        button.tabIndex = active ? 0 : -1;
    });
    if (changed) animateContent(pane);
}

function resetHistorySelection() {
    appState.historyPage = 1;
    appState.historySelection.clear();
}

function renderHistoryBulkControls(records) {
    const count = appState.historySelection.size;
    const all = document.getElementById('history-select-all');
    if (!all) return;
    all.checked = records.length > 0 && count === records.length;
    all.indeterminate = count > 0 && count < records.length;
    all.disabled = !records.length || appState.deletingRecords;
    document.getElementById('history-selected-count').textContent = count ? `${count} seleccionados` : `${records.length} ${records.length === 1 ? 'registro' : 'registros'}`;
    document.querySelector('.history-bulk-toolbar').classList.toggle('has-selection', count > 0);
    document.querySelector('.history-selection-actions').hidden = !count && !appState.deletingRecords;
    const button = document.getElementById('history-delete-selected');
    button.disabled = !count || appState.deletingRecords;
    button.innerHTML = `<i class="ph ${appState.deletingRecords ? 'ph-spinner' : 'ph-trash'}"></i><span>${appState.deletingRecords ? 'Eliminando…' : `Eliminar${count ? ` (${count})` : ''}`}</span>`;
}

window.changeHistoryPage = function(direction) {
    appState.historyPage = Math.max(1, appState.historyPage + direction);
    updateAdminDashboard(getCurrentHistoryFilterType());
    historyListEl.scrollTop = 0;
};

async function deleteSelectedHistory() {
    if (!guardAdminAction() || appState.deletingRecords) return;
    const ids = [...appState.historySelection];
    if (!ids.length) return;
    const selected = new Set(ids);
    const active = appState.records.filter(r => selected.has(r.id) && r.isActive).length;
    const scope = document.getElementById('history-scope').value === 'all' ? 'todos los juegos' : getSectionName();
    const confirmed = await showSystemModal({ title: `Eliminar ${ids.length} registros`, message: `Ámbito: ${scope}. Filtro: ${getHistoryFilterLabel(getCurrentHistoryFilterType())}. Se eliminarán ${ids.length} registros, incluidos ${active} tiempos activos, y cambiarán los ingresos del historial. Los nuevos ingresos que lleguen después de esta selección se conservarán. No se puede deshacer. Escribe ELIMINAR para continuar.`, confirmText: 'Eliminar definitivamente', cancelText: 'Cancelar', danger: true, type: 'danger', requiredText: 'ELIMINAR' });
    if (!confirmed || !isAdmin()) return;
    appState.deletingRecords = true;
    renderHistoryBulkControls(getFilteredHistoryRecords());
    const deleted = new Set();
    try {
        for (let offset = 0; offset < ids.length; offset += 10000) {
            const batch = ids.slice(offset, offset + 10000);
            if (isRemoteMode()) {
                const result = await apiRequest('deleteRecordsBatch', { ids: batch, confirmation: 'ELIMINAR' });
                [...result.deleted, ...result.missing].forEach(id => deleted.add(id));
            } else batch.forEach(id => deleted.add(id));
            appState.records = appState.records.filter(r => !deleted.has(r.id));
            appState.finishQueue = appState.finishQueue.filter(r => !deleted.has(r.id));
            appState.historySelection = new Set(ids.filter(id => !deleted.has(id)));
            saveState();
            persistFinishQueue();
            renderActiveKids();
            updateAdminDashboard(getCurrentHistoryFilterType());
        }
        showToast(`${deleted.size} registros eliminados`);
    } catch (error) {
        showRequestNotice(error, 'Borrado pendiente', deleted.size ? ` Ya se eliminaron ${deleted.size} registros; los restantes siguen seleccionados.` : '');
    } finally {
        appState.deletingRecords = false;
        renderHistoryBulkControls(getFilteredHistoryRecords());
        scheduleLiveSync(100);
    }
}

function showToast(message) {
    let toast = document.getElementById('app-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'app-toast';
        toast.className = 'app-toast';
        toast.setAttribute('role', 'status');
        document.body.append(toast);
    }
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => { toast.hidden = true; }, 3500);
}

function clearAuthenticatedState() {
    appState.token = '';
    appState.currentUser = null;
    appState.records = [];
    appState.users = [];
    appState.finishQueue = [];
    appState.recoveredPasswords = {};
    appState.alertedIds.clear();
    appState.soonAlerted.clear();
    appState.historySelection.clear();
    stateRevision = '';
    pushReady = false;
    backgroundNotificationsReady = false;
    pushRestoreCheckedAt = 0;
    clearTimeout(liveSyncTimer);
    clearTimeout(appState.syncRetryTimer);
    ['piscinaToken', 'piscinaRecords', APP_CACHE_KEY, 'piscinaFinishQueue'].forEach(key => localStorage.removeItem(key));
    ['piscinaUpdateView', 'piscinaUpdatedTo'].forEach(key => sessionStorage.removeItem(key));
    addKidForm.reset();
    setAuthenticated(false);
    editModal.style.display = 'none';
    regFormContainer.style.display = 'none';
    passwordModal.style.display = 'none';
    closeUserDialog();
    updateLiveSyncStatus('Sesión cerrada', 'offline');
}

function updateLiveSyncStatus(label, state = 'ready') {
    const status = document.getElementById('live-sync-status');
    if (status) { status.textContent = label; status.dataset.state = state; }
}

function scheduleLiveSync(delay = 4000) {
    clearTimeout(liveSyncTimer);
    if (!isRemoteMode() || !appState.token) return;
    liveSyncTimer = setTimeout(syncLiveState, delay);
}

async function syncLiveState() {
    if (liveSyncRunning || !appState.token) return;
    if (!navigator.onLine) { updateLiveSyncStatus('Sin conexión', 'offline'); scheduleLiveSync(15000); return; }
    if (pendingMutations || appState.syncingFinishes || appState.deletingRecords) { scheduleLiveSync(1000); return; }
    liveSyncRunning = true;
    const epoch = mutationEpoch;
    const token = appState.token;
    try {
        let result;
        try { result = await apiRequest(legacySync ? 'bootstrap' : 'sync', { revision: stateRevision }); }
        catch (error) {
            if (!/no soportada/i.test(error.message)) throw error;
            legacySync = true;
            result = await apiRequest('bootstrap');
        }
        if (epoch !== mutationEpoch || pendingMutations || token !== appState.token) return;
        liveSyncFailures = 0;
        if (result.unchanged) {
            appState.currentUser = result.user;
            applyRoleVisibility();
        } else {
            applyRemoteState(result);
            renderActiveKids();
            updateAdminDashboard(getCurrentHistoryFilterType());
            const editId = document.getElementById('edit-id').value;
            if (editModal.style.display !== 'none' && !appState.records.some(r => r.id === editId)) {
                editModal.style.display = 'none';
                showToast('Este registro fue eliminado en otro dispositivo.');
            }
        }
        updateLiveSyncStatus(legacySync ? 'En línea · actualización del servidor pendiente' : 'Sincronizado · en línea');
    } catch (error) {
        liveSyncFailures++;
        updateLiveSyncStatus('Reconectando…', 'offline');
    } finally {
        liveSyncRunning = false;
        const baseDelay = document.visibilityState === 'hidden' ? 20000 : legacySync ? 10000 : 4000;
        scheduleLiveSync(Math.min(60000, baseDelay * Math.pow(2, Math.min(liveSyncFailures, 4))));
    }
}

function setupLiveSync() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', () => scheduleLiveSync(100));
    if ('BroadcastChannel' in window) {
        liveChannel = new BroadcastChannel('piscina-live');
        liveChannel.onmessage = () => scheduleLiveSync(100);
    }
    window.addEventListener('online', () => { scheduleLiveSync(100); processFinishQueue(); });
    window.addEventListener('offline', () => updateLiveSyncStatus('Sin conexión', 'offline'));
    window.addEventListener('focus', () => scheduleLiveSync(100));
    window.addEventListener('storage', event => {
        if (event.key === 'piscinaToken' && event.newValue !== appState.token) clearAuthenticatedState();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') scheduleLiveSync(100);
    });
    scheduleLiveSync(100);
}

let appUpdateTimer;
let appUpdateVersion = '';
let appUpdateChecking = false;
let lastAppInteraction = Date.now();
let appUpdateNoticeShown = false;

function hasAppUpdateBlockers() {
    if (pendingMutations || appState.syncingFinishes || appState.deletingRecords || appState.finishQueue.length) return true;
    if (document.querySelector('dialog[open]')) return true;
    if ([systemModal, editModal, passwordModal, regFormContainer].some(element => element && element.style.display !== 'none' && element.getClientRects().length)) return true;
    return [...document.forms].some(form => form.dataset.updateDirty === 'true' && [...form.elements].some(input => input.value && !['submit', 'button', 'hidden'].includes(input.type)));
}

function captureAppUpdateView() {
    return {
        userId: appState.currentUser?.id || '', expiresAt: Date.now() + 300000,
        view: document.querySelector('.nav-btn.active')?.dataset.target || 'home-view',
        panel: appState.adminPanel, filter: getCurrentHistoryFilterType(),
        scope: document.getElementById('history-scope')?.value, search: searchInput.value,
        activeSearch: appState.activeSearchTerm, activePage: appState.activePage,
        historyPage: appState.historyPage, selected: [...appState.historySelection], scroll: window.scrollY,
        alerted: [...appState.alertedIds], soonAlerted: [...appState.soonAlerted],
        selectionMode: appState.selectionMode, selectedExpired: [...appState.selectedExpiredIds]
    };
}

function restoreAppUpdateView() {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem('piscinaUpdateView') || 'null'); }
    catch { return; }
    sessionStorage.removeItem('piscinaUpdateView');
    if (!saved || saved.expiresAt < Date.now() || saved.userId !== (appState.currentUser?.id || '')) return;
    searchInput.value = String(saved.search || '');
    activeSearchInput.value = String(saved.activeSearch || '');
    appState.activeSearchTerm = activeSearchInput.value;
    appState.activePage = Math.max(1, Number(saved.activePage) || 1);
    appState.historyPage = Math.max(1, Number(saved.historyPage) || 1);
    appState.historySelection = new Set(Array.isArray(saved.selected) ? saved.selected : []);
    appState.alertedIds = new Set(Array.isArray(saved.alerted) ? saved.alerted : []);
    appState.soonAlerted = new Set(Array.isArray(saved.soonAlerted) ? saved.soonAlerted : []);
    appState.selectionMode = !!saved.selectionMode;
    appState.selectedExpiredIds = new Set(Array.isArray(saved.selectedExpired) ? saved.selectedExpired : []);
    document.getElementById('history-scope').value = saved.scope === 'all' ? 'all' : 'current';
    filterBtns.forEach(button => button.classList.toggle('active', button.dataset.filter === saved.filter));
    [...navBtns].find(button => button.dataset.target === saved.view)?.click();
    showAdminPanel(saved.panel || 'history');
    renderActiveKids(); updateAdminDashboard(getCurrentHistoryFilterType());
    requestAnimationFrame(() => window.scrollTo(0, Number(saved.scroll) || 0));
    showToast('Aplicación actualizada');
}

function applyPendingAppUpdate() {
    if (!appUpdateVersion || document.visibilityState !== 'visible') return false;
    if (hasAppUpdateBlockers() || Date.now() - lastAppInteraction < 2000) return false;
    sessionStorage.setItem('piscinaUpdateView', JSON.stringify(captureAppUpdateView()));
    sessionStorage.setItem('piscinaUpdatedTo', JSON.stringify({ version: appUpdateVersion, at: Date.now() }));
    saveAppCache();
    location.reload();
    return true;
}

async function checkAppVersion() {
    if (appUpdateChecking || !navigator.onLine) return;
    if (appUpdateVersion) { applyPendingAppUpdate(); return; }
    appUpdateChecking = true;
    try {
        const response = await fetch('version.json', { cache: 'no-store' });
        if (!response.ok) return;
        const release = await response.json();
        if (!release.version || release.version === APP_VERSION) return;
        const previous = JSON.parse(sessionStorage.getItem('piscinaUpdatedTo') || 'null');
        if (previous?.version === release.version && Date.now() - previous.at < 120000) return;
        appUpdateVersion = release.version;
        const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
        await registration?.update?.().catch(() => {});
        if (!applyPendingAppUpdate() && !appUpdateNoticeShown) {
            appUpdateNoticeShown = true;
            showToast('Actualización lista. Se aplicará cuando termines tus cambios.');
        }
    } catch {} finally { appUpdateChecking = false; }
}

function setupAppUpdates() {
    document.addEventListener('input', event => {
        lastAppInteraction = Date.now();
        if (event.target.form) event.target.form.dataset.updateDirty = 'true';
    });
    document.addEventListener('change', event => {
        lastAppInteraction = Date.now();
        if (event.target.form) event.target.form.dataset.updateDirty = 'true';
    });
    document.addEventListener('pointerdown', () => { lastAppInteraction = Date.now(); }, { passive: true });
    document.addEventListener('keydown', () => { lastAppInteraction = Date.now(); });
    document.addEventListener('reset', event => { if (event.target instanceof HTMLFormElement) delete event.target.dataset.updateDirty; }, true);
    window.addEventListener('focus', checkAppVersion);
    window.addEventListener('online', checkAppVersion);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkAppVersion(); });
    if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', event => { if (event.data?.type === 'APP_UPDATED') checkAppVersion(); });
    appUpdateTimer = setInterval(() => { if (appUpdateVersion) applyPendingAppUpdate(); }, 2500);
    setInterval(checkAppVersion, 60000);
    setTimeout(checkAppVersion, 5000);
}

document.addEventListener('DOMContentLoaded', init);
