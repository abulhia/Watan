'use strict';

/*
 * Multi-user login, six-digit PIN and per-user device biometric module.
 * User records and public credential identifiers are synchronized through Firebase by app.js.
 */
(() => {
    const DEVICE_ID_KEY = 'watanSecurityDeviceId';
    const LEGACY_DEVICE_ID_KEY = 'watanLockDeviceId';
    const LAST_USER_KEY = 'watanLastAuthenticatedUser';

    let appUnlocked = false;
    let currentUserId = '';
    let usersInitializationInProgress = false;
    let autoBiometricAttempted = false;
    let autoBiometricInProgress = false;

    function isStandaloneMode() {
        return window.matchMedia?.('(display-mode: standalone)').matches
            || window.navigator.standalone === true
            || document.referrer.startsWith('android-app://');
    }

    async function enforcePortraitOrientation() {
        try {
            if(screen.orientation?.lock && (isStandaloneMode() || document.fullscreenElement)) {
                await screen.orientation.lock('portrait-primary');
                return true;
            }
        } catch(error) {
            console.debug('Portrait orientation lock unavailable:', error?.name || error);
        }
        return false;
    }

    function makeId(prefix = 'user') {
        if(crypto.randomUUID) return `${prefix}-${crypto.randomUUID()}`;
        const bytes = new Uint8Array(12);
        crypto.getRandomValues(bytes);
        return `${prefix}-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
    }

    function ensureLegacySecurityShape() {
        db.settings = db.settings || {};
        const current = db.settings.security && typeof db.settings.security === 'object'
            ? db.settings.security
            : {};
        const credentials = current.biometricCredentials && typeof current.biometricCredentials === 'object'
            ? current.biometricCredentials
            : {};

        db.settings.security = {
            pinHash: String(current.pinHash || ''),
            pinLength: Number(current.pinLength) === 4 ? 4 : 6,
            biometricEnabled: Boolean(current.biometricEnabled),
            biometricCredentials: credentials,
            pinUpdatedAt: current.pinUpdatedAt || null
        };
        return db.settings.security;
    }

    function normalizeCredentialMap(value) {
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    }

    function normalizeUsersShapeSync() {
        const legacy = ensureLegacySecurityShape();
        const rawUsers = Array.isArray(db.users) ? db.users : [];
        let changed = !Array.isArray(db.users);

        db.users = rawUsers.filter(Boolean).map(raw => {
            const normalized = {
                ...raw,
                id: String(raw.id || makeId('user')),
                name: String(raw.name || 'مستخدم').trim() || 'مستخدم',
                role: raw.role === 'manager' ? 'manager' : 'employee',
                active: raw.active !== false,
                pinHash: String(raw.pinHash || ''),
                pinLength: Number(raw.pinLength) === 4 ? 4 : 6,
                biometricCredentials: normalizeCredentialMap(raw.biometricCredentials),
                createdAt: raw.createdAt || new Date().toISOString(),
                updatedAt: raw.updatedAt || null
            };
            if(JSON.stringify(normalized) !== JSON.stringify(raw)) changed = true;
            return normalized;
        });

        if(!db.users.length) {
            db.users.push({
                id: 'user-manager-default',
                name: 'المدير',
                role: 'manager',
                active: true,
                pinHash: String(legacy.pinHash || ''),
                pinLength: Number(legacy.pinLength) === 4 ? 4 : 6,
                biometricCredentials: { ...normalizeCredentialMap(legacy.biometricCredentials) },
                createdAt: new Date().toISOString(),
                updatedAt: null,
                migratedFromLegacy: true
            });
            changed = true;
        }

        let manager = db.users.find(user => user.role === 'manager' && user.active)
            || db.users.find(user => user.role === 'manager')
            || db.users.find(user => String(user.id) === 'user-manager-default');
        if(!manager) {
            manager = {
                id: 'user-manager-default',
                name: 'المدير',
                role: 'manager',
                active: true,
                pinHash: String(legacy.pinHash || ''),
                pinLength: Number(legacy.pinLength) === 4 ? 4 : 6,
                biometricCredentials: { ...normalizeCredentialMap(legacy.biometricCredentials) },
                createdAt: new Date().toISOString(),
                updatedAt: null,
                migratedFromLegacy: true
            };
            db.users.unshift(manager);
            changed = true;
        } else if(manager.role !== 'manager') {
            // Only the dedicated default-manager record may be promoted automatically.
            manager.role = 'manager';
            manager.active = true;
            changed = true;
        }

        if(!manager.pinHash && legacy.pinHash) {
            manager.pinHash = legacy.pinHash;
            manager.pinLength = legacy.pinLength;
            changed = true;
        }
        if(!Object.keys(manager.biometricCredentials || {}).length && Object.keys(legacy.biometricCredentials || {}).length) {
            manager.biometricCredentials = { ...legacy.biometricCredentials };
            changed = true;
        }

        // Existing entries were created before multi-user support, when the application had one manager only.
        const managerStamp = { id: manager.id, name: manager.name, role: 'manager' };
        (db.ledger || []).forEach(entry => {
            if(!entry.createdBy || typeof entry.createdBy !== 'object') {
                entry.createdBy = { ...managerStamp };
                changed = true;
            }
            if(entry.edited && (!entry.editedBy || typeof entry.editedBy !== 'object')) {
                entry.editedBy = { ...managerStamp };
                changed = true;
            }
        });

        return { changed, manager };
    }

    async function ensureUsersInitialized(options = {}) {
        if(usersInitializationInProgress) return;
        usersInitializationInProgress = true;
        try {
            const { changed: shapeChanged, manager } = normalizeUsersShapeSync();
            let changed = shapeChanged;
            if(!manager.pinHash) {
                manager.pinHash = await hashPin('000000');
                manager.pinLength = 6;
                manager.updatedAt = new Date().toISOString();
                changed = true;
            }
            mirrorManagerToLegacy(manager);
            if(changed && typeof saveLocalOnly === 'function') saveLocalOnly();
            if(options.save !== false) {
                await persistAllAppUsers({ silent: true });
            }
        } finally {
            usersInitializationInProgress = false;
        }
    }

    function mirrorManagerToLegacy(user) {
        if(!user || user.role !== 'manager') return;
        const legacy = ensureLegacySecurityShape();
        legacy.pinHash = String(user.pinHash || legacy.pinHash || '');
        legacy.pinLength = Number(user.pinLength) === 4 ? 4 : 6;
        legacy.pinUpdatedAt = user.updatedAt || legacy.pinUpdatedAt || null;
        legacy.biometricCredentials = { ...normalizeCredentialMap(user.biometricCredentials) };
        legacy.biometricEnabled = Object.keys(legacy.biometricCredentials).length > 0;
    }

    function getUsers() {
        normalizeUsersShapeSync();
        return db.users || [];
    }

    async function persistAppUser(user, options = {}) {
        if(typeof saveLocalOnly === 'function') saveLocalOnly();
        if(typeof window.saveUserRecordToFirebase === 'function') {
            return window.saveUserRecordToFirebase(user, options);
        }
        if(typeof saveDB === 'function') {
            return saveDB({ ...options, includeUsers: true });
        }
        return false;
    }

    async function persistAllAppUsers(options = {}) {
        if(typeof saveLocalOnly === 'function') saveLocalOnly();
        if(typeof window.saveAllUsersToFirebase === 'function') {
            return window.saveAllUsersToFirebase(options);
        }
        if(typeof saveDB === 'function') {
            return saveDB({ ...options, includeUsers: true });
        }
        return false;
    }


    async function refreshSecurityUsersFromFirebase(options = {}) {
        if(typeof window.fetchUsersForAuthentication !== 'function') return { ok: false, users: [] };
        try {
            const result = await window.fetchUsersForAuthentication({ timeoutMs: options.timeoutMs || 8000 });
            return result && typeof result === 'object' ? result : { ok: false, users: [] };
        } catch(error) {
            console.error('Firebase security users refresh error:', error);
            return { ok: false, users: [] };
        }
    }

    function cloneUserRecord(user) {
        return user ? JSON.parse(JSON.stringify(user)) : null;
    }

    function restoreUserRecord(snapshot) {
        if(!snapshot?.id) return;
        const index = getUsers().findIndex(item => String(item.id) === String(snapshot.id));
        if(index >= 0) db.users[index] = snapshot;
        else db.users.push(snapshot);
        if(snapshot.role === 'manager') mirrorManagerToLegacy(snapshot);
        if(typeof saveLocalOnly === 'function') saveLocalOnly();
    }

    function getCurrentUser() {
        if(!currentUserId) return null;
        return getUsers().find(user => String(user.id) === String(currentUserId) && user.active !== false) || null;
    }

    function getCurrentOperatorSnapshot() {
        const user = getCurrentUser();
        return user ? { id: user.id, name: user.name, role: user.role } : null;
    }

    function isCurrentUserManager() {
        return getCurrentUser()?.role === 'manager';
    }

    function setCurrentUser(user) {
        currentUserId = user ? String(user.id) : '';
        if(user) localStorage.setItem(LAST_USER_KEY, currentUserId);
        else localStorage.removeItem(LAST_USER_KEY);
        updateCurrentUserUI();
        window.dispatchEvent(new CustomEvent('watan-user-changed', { detail: getCurrentOperatorSnapshot() }));
    }

    function getDeviceId() {
        let id = localStorage.getItem(DEVICE_ID_KEY);
        if(id) return id;

        const legacyId = localStorage.getItem(LEGACY_DEVICE_ID_KEY);
        if(legacyId) {
            localStorage.setItem(DEVICE_ID_KEY, legacyId);
            return legacyId;
        }

        const random = new Uint8Array(16);
        crypto.getRandomValues(random);
        id = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
        localStorage.setItem(DEVICE_ID_KEY, id);
        return id;
    }

    function normalizeCredentialRecord(stored) {
        if(!stored) return null;
        if(typeof stored === 'string') return { id: stored, version: 1, legacy: true };
        if(typeof stored === 'object' && stored.id) {
            const version = Number(stored.version) || 1;
            return {
                id: String(stored.id),
                version,
                createdAt: stored.createdAt || null,
                authenticator: stored.authenticator || null,
                legacy: version < 2
            };
        }
        return null;
    }

    function getUserBiometricRecord(user, deviceId = getDeviceId()) {
        return normalizeCredentialRecord(user?.biometricCredentials?.[deviceId]);
    }

    function getDeviceBiometricCandidates() {
        const deviceId = getDeviceId();
        return getUsers().filter(user => user.active !== false).map(user => ({
            user,
            record: getUserBiometricRecord(user, deviceId)
        })).filter(item => item.record?.id && item.record.version >= 2);
    }

    function hasCurrentUserBiometric() {
        const user = getCurrentUser();
        return Boolean(user && getUserBiometricRecord(user)?.id);
    }

    function randomBytes(length = 32) {
        const bytes = new Uint8Array(length);
        crypto.getRandomValues(bytes);
        return bytes;
    }

    function bytesToBase64Url(buffer) {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        bytes.forEach(byte => { binary += String.fromCharCode(byte); });
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }

    function base64UrlToBytes(value) {
        const normalized = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
        const padding = '='.repeat((4 - normalized.length % 4) % 4);
        const binary = atob(normalized + padding);
        return Uint8Array.from(binary, char => char.charCodeAt(0));
    }

    async function hashPin(pin) {
        const bytes = new TextEncoder().encode(String(pin));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return bytesToBase64Url(digest);
    }

    async function hashPinHex(pin) {
        const bytes = new TextEncoder().encode(String(pin));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    }

    async function storedPinMatches(pin, user) {
        if(!user?.pinHash) return user?.role === 'manager' && pin === '000000';
        const [base64Hash, hexHash] = await Promise.all([hashPin(pin), hashPinHex(pin)]);
        return user.pinHash === base64Hash || user.pinHash === hexHash;
    }

    async function migrateLegacyUserPin(fullPin, user) {
        user.pinHash = await hashPin(fullPin);
        user.pinLength = 6;
        user.updatedAt = new Date().toISOString();
        if(user.role === 'manager') mirrorManagerToLegacy(user);
        if(typeof saveLocalOnly === 'function') saveLocalOnly();
        setTimeout(() => persistAppUser(user, { silent: true }).catch(() => {}), 0);
    }

    async function findUserByPin(pin) {
        const fullPin = String(pin || '');
        if(!/^\d{6}$/.test(fullPin)) return null;
        await ensureUsersInitialized({ save: false });

        // Firebase is the source of truth for passwords whenever it is reachable.
        const firebaseResult = await refreshSecurityUsersFromFirebase({ timeoutMs: 9000 });

        const findMatch = async () => {
            for(const user of getUsers().filter(item => item.active !== false)) {
                if(await storedPinMatches(fullPin, user)) {
                    if(user.pinLength !== 6) await migrateLegacyUserPin(fullPin, user);
                    return user;
                }
                if(user.pinLength === 4 && fullPin.startsWith('00')) {
                    const legacyPin = fullPin.slice(2);
                    if(await storedPinMatches(legacyPin, user)) {
                        await migrateLegacyUserPin(fullPin, user);
                        return user;
                    }
                }
            }
            return null;
        };

        const matched = await findMatch();
        if(matched) return matched;

        // When Firebase was read successfully, do not accept a stale local password.
        if(firebaseResult.ok) return null;
        return findMatch();
    }

    async function pinIsAlreadyUsed(pin, excludedUserId = '') {
        for(const user of getUsers()) {
            if(String(user.id) === String(excludedUserId)) continue;
            if(await storedPinMatches(pin, user)) return true;
            if(user.pinLength === 4 && String(pin).startsWith('00') && await storedPinMatches(String(pin).slice(2), user)) return true;
        }
        return false;
    }

    function updateBranding() {
        const logo = document.querySelector('.lock-logo-img');
        const name = document.querySelector('.lock-company-name');
        if(name) name.textContent = db.settings?.companyName || 'WATAN PLS LTD';
        if(logo) {
            logo.src = typeof getEffectiveLogo === 'function' ? getEffectiveLogo() : 'logo.png';
            logo.onerror = () => {
                logo.onerror = null;
                logo.src = 'logo.png';
            };
        }
    }

    function isBiometricContextSupported() {
        return Boolean(window.isSecureContext && window.PublicKeyCredential && navigator.credentials);
    }

    async function hasPlatformBiometricAuthenticator() {
        if(!isBiometricContextSupported()) return false;
        if(typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') return true;
        try {
            return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
        } catch(error) {
            return false;
        }
    }

    function updateLockBiometricUI() {
        const button = document.getElementById('lock-biometric-btn');
        const hint = document.getElementById('lock-biometric-hint');
        const candidates = getDeviceBiometricCandidates();
        const enabled = candidates.length > 0 && isBiometricContextSupported();

        if(button) {
            button.disabled = !enabled || autoBiometricInProgress;
            button.classList.toggle('is-disabled', !enabled);
        }
        if(hint) {
            if(autoBiometricInProgress) hint.innerText = 'جارٍ التحقق من البصمة...';
            else if(candidates.length && !isBiometricContextSupported()) hint.innerText = 'البصمة تحتاج رابط HTTPS أو تطبيقاً مثبتاً';
            else if(candidates.length) hint.innerText = 'ضع بصمتك للدخول';
            else hint.innerText = 'يمكن لكل مستخدم تفعيل بصمته من الإعدادات';
        }
    }

    function updateBiometricSettingsStatus(message) {
        const status = document.getElementById('biometric-settings-status');
        const checkbox = document.getElementById('set-biometric-enabled');
        const user = getCurrentUser();
        if(checkbox) checkbox.checked = hasCurrentUserBiometric();
        if(!status) return;
        if(message) status.innerText = message;
        else if(!user) status.innerText = 'سجّل الدخول أولاً.';
        else if(hasCurrentUserBiometric()) status.innerText = `البصمة مفعلة للمستخدم ${user.name} على هذا الجهاز.`;
        else if(!isBiometricContextSupported()) status.innerText = 'لتفعيل البصمة افتح التطبيق من رابط HTTPS أو من التطبيق المثبت.';
        else status.innerText = `البصمة غير مفعلة للمستخدم ${user.name} على هذا الجهاز.`;
    }

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, char => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
        })[char]);
    }

    function roleLabel(role) {
        return role === 'manager' ? 'مدير' : 'موظف';
    }

    function updateCurrentUserUI() {
        const user = getCurrentUser();
        const label = document.getElementById('current-login-user');
        if(label) {
            label.innerHTML = user
                ? `<i class="fas fa-user-circle"></i> المستخدم الحالي: <strong>${escapeHtml(user.name)}</strong> — ${roleLabel(user.role)}`
                : '<i class="fas fa-user-circle"></i> المستخدم الحالي: --';
        }
        renderUserManagement();
        updateBiometricSettingsStatus();
    }

    function renderUserManagement() {
        const user = getCurrentUser();
        const managerCard = document.getElementById('user-management-card');
        const denied = document.getElementById('user-management-denied');
        const list = document.getElementById('app-users-list');
        const allowed = user?.role === 'manager';

        managerCard?.classList.toggle('hidden', !allowed);
        denied?.classList.toggle('hidden', Boolean(allowed));
        if(!list || !allowed) return;

        const activeManagers = getUsers().filter(item => item.active !== false && item.role === 'manager').length;
        list.innerHTML = getUsers().map(item => {
            const isSelf = String(item.id) === String(user.id);
            const isLastManager = item.role === 'manager' && item.active !== false && activeManagers <= 1;
            const biometricCount = Object.keys(item.biometricCredentials || {}).length;
            return `<div class="app-user-card ${item.active === false ? 'is-disabled' : ''}">
                <div class="app-user-info">
                    <div class="app-user-name"><i class="fas ${item.role === 'manager' ? 'fa-user-shield' : 'fa-user'}"></i> ${escapeHtml(item.name)} ${isSelf ? '<span class="app-user-self">أنت</span>' : ''}</div>
                    <div class="app-user-meta">${roleLabel(item.role)} • ${item.active === false ? 'موقوف' : 'فعال'} • بصمة على ${biometricCount} جهاز</div>
                </div>
                <div class="app-user-actions">
                    <button type="button" onclick="resetAppUserPin('${escapeHtml(item.id)}')" class="user-action-pin" title="تغيير رمز المستخدم"><i class="fas fa-key"></i> الرمز</button>
                    <button type="button" onclick="toggleAppUserRole('${escapeHtml(item.id)}')" class="user-action-role" ${isSelf && isLastManager ? 'disabled' : ''} title="تغيير الصلاحية"><i class="fas fa-user-tag"></i> الصلاحية</button>
                    <button type="button" onclick="toggleAppUserActive('${escapeHtml(item.id)}')" class="${item.active === false ? 'user-action-enable' : 'user-action-disable'}" ${(isSelf || isLastManager) ? 'disabled' : ''} title="${item.active === false ? 'تفعيل المستخدم' : 'إيقاف المستخدم'}"><i class="fas ${item.active === false ? 'fa-user-check' : 'fa-user-slash'}"></i> ${item.active === false ? 'تفعيل' : 'إيقاف'}</button>
                </div>
            </div>`;
        }).join('');
    }

    function lockAppUI() {
        appUnlocked = false;
        setCurrentUser(null);
        document.body.classList.add('app-is-locked');
        const screen = document.getElementById('app-lock-screen');
        if(screen) screen.classList.remove('unlocked');
        updateBranding();
        updateLockBiometricUI();
    }

    function unlockAppUI(user) {
        if(!user || user.active === false) return false;
        appUnlocked = true;
        setCurrentUser(user);
        document.body.classList.remove('app-is-locked');
        const screen = document.getElementById('app-lock-screen');
        if(screen) screen.classList.add('unlocked');
        closePinLoginModal();
        enforcePortraitOrientation();
        return true;
    }

    function waitForTransition(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function showBiometricUnlockTransition() {
        const screen = document.getElementById('app-lock-screen');
        const card = screen?.querySelector('.app-lock-card');
        if(!screen || !card) return;

        let loader = document.getElementById('biometric-unlock-loader');
        if(!loader) {
            loader = document.createElement('div');
            loader.id = 'biometric-unlock-loader';
            loader.className = 'biometric-unlock-loader';
            loader.setAttribute('role', 'status');
            loader.setAttribute('aria-live', 'polite');
            loader.innerHTML = '<span class="biometric-unlock-spinner" aria-hidden="true"></span>';
            card.appendChild(loader);
        }

        screen.classList.add('biometric-unlock-transition');
        loader.classList.add('is-visible');
    }

    function clearBiometricUnlockTransition() {
        const screen = document.getElementById('app-lock-screen');
        screen?.classList.remove('biometric-unlock-transition');
        document.getElementById('biometric-unlock-loader')?.classList.remove('is-visible');
    }

    function clearPinInputs() {
        document.querySelectorAll('.pin-digit').forEach(input => { input.value = ''; });
        document.getElementById('pin-login-error')?.classList.add('hidden');
    }

    function openPinLoginModal() {
        const modal = document.getElementById('pin-login-modal');
        if(!modal) return;
        clearPinInputs();
        modal.classList.remove('hidden');
        setTimeout(() => document.querySelector('.pin-digit')?.focus(), 60);
    }

    function closePinLoginModal() {
        document.getElementById('pin-login-modal')?.classList.add('hidden');
        clearPinInputs();
    }

    function setupPinInputs() {
        const inputs = Array.from(document.querySelectorAll('.pin-digit'));
        inputs.forEach((input, index) => {
            input.addEventListener('input', event => {
                const digit = String(event.target.value || '').replace(/\D/g, '').slice(-1);
                event.target.value = digit;
                document.getElementById('pin-login-error')?.classList.add('hidden');
                if(digit && inputs[index + 1]) inputs[index + 1].focus();
                if(digit && index === inputs.length - 1) submitPinLogin();
            });

            input.addEventListener('keydown', event => {
                if(event.key === 'Backspace' && !input.value && inputs[index - 1]) inputs[index - 1].focus();
                if(event.key === 'Enter') submitPinLogin();
            });

            input.addEventListener('paste', event => {
                event.preventDefault();
                const digits = (event.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, 6);
                digits.split('').forEach((digit, position) => {
                    if(inputs[position]) inputs[position].value = digit;
                });
                if(digits.length === 6) submitPinLogin();
                else inputs[Math.min(digits.length, inputs.length - 1)]?.focus();
            });
        });
    }

    async function submitPinLogin() {
        const inputs = Array.from(document.querySelectorAll('.pin-digit'));
        const pin = inputs.map(input => input.value).join('');
        const error = document.getElementById('pin-login-error');

        if(pin.length !== 6) {
            if(error) {
                error.innerText = 'أدخل الأرقام الستة';
                error.classList.remove('hidden');
            }
            return;
        }

        try {
            const user = await findUserByPin(pin);
            if(user) {
                unlockAppUI(user);
                return;
            }
        } catch(authenticationError) {
            console.error('PIN verification error:', authenticationError);
        }

        if(error) {
            error.innerText = 'رمز الدخول غير صحيح أو المستخدم موقوف';
            error.classList.remove('hidden');
        }
        inputs.forEach(input => { input.value = ''; });
        inputs[0]?.focus();
    }

    async function changeAppPin() {
        const currentId = String(getCurrentUser()?.id || '');
        if(!currentId) {
            showToast('سجّل الدخول أولاً', 'error');
            return;
        }
        const currentPin = document.getElementById('set-current-pin')?.value.trim() || '';
        const newPin = document.getElementById('set-new-pin')?.value.trim() || '';
        const confirmPin = document.getElementById('set-confirm-pin')?.value.trim() || '';

        if(!/^\d{6}$/.test(currentPin) || !/^\d{6}$/.test(newPin)) {
            showToast('رمز الدخول يجب أن يكون 6 أرقام', 'error');
            return;
        }
        if(newPin !== confirmPin) {
            showToast('تأكيد رمز الدخول غير مطابق', 'error');
            return;
        }

        const firebaseResult = await refreshSecurityUsersFromFirebase({ timeoutMs: 9000 });
        if(!firebaseResult.ok) {
            showToast('تعذر قراءة المستخدمين من فايربيز؛ لم يتم تغيير الرمز', 'error');
            return;
        }
        const user = getUsers().find(item => String(item.id) === currentId && item.active !== false);
        if(!user) {
            showToast('الحساب غير موجود أو موقوف في فايربيز', 'error');
            return;
        }
        if(!(await storedPinMatches(currentPin, user))) {
            showToast('رمز الدخول الحالي غير صحيح في فايربيز', 'error');
            return;
        }
        if(await pinIsAlreadyUsed(newPin, user.id)) {
            showToast('هذا الرمز مستخدم لمستخدم آخر؛ اختر رمزاً مختلفاً', 'error');
            return;
        }

        const previous = cloneUserRecord(user);
        user.pinHash = await hashPin(newPin);
        user.pinLength = 6;
        user.updatedAt = new Date().toISOString();
        user.updatedAtMs = Date.now();
        if(user.role === 'manager') mirrorManagerToLegacy(user);
        const synced = await persistAppUser(user, { silent: true, timeoutMs: 12000 });
        if(!synced) {
            restoreUserRecord(previous);
            renderUserManagement();
            showToast('فشل تغيير كلمة المرور في فايربيز؛ بقي الرمز القديم كما هو', 'error');
            return;
        }

        await refreshSecurityUsersFromFirebase({ timeoutMs: 7000 });
        ['set-current-pin', 'set-new-pin', 'set-confirm-pin'].forEach(id => {
            const input = document.getElementById(id);
            if(input) input.value = '';
        });
        renderUserManagement();
        showToast('تم تغيير رمز الدخول وتأكيده من فايربيز');
    }

    async function addAppUser() {
        if(!isCurrentUserManager()) {
            showToast('إضافة المستخدمين متاحة للمدير فقط', 'error');
            return;
        }
        const nameInput = document.getElementById('new-user-name');
        const pinInput = document.getElementById('new-user-pin');
        const confirmInput = document.getElementById('new-user-pin-confirm');
        const roleInput = document.getElementById('new-user-role');
        const name = String(nameInput?.value || '').trim();
        const pin = String(pinInput?.value || '').trim();
        const confirmPin = String(confirmInput?.value || '').trim();
        const role = roleInput?.value === 'manager' ? 'manager' : 'employee';

        if(!name) {
            showToast('أدخل اسم المستخدم', 'error');
            return;
        }
        if(!/^\d{6}$/.test(pin)) {
            showToast('رمز المستخدم يجب أن يكون 6 أرقام', 'error');
            return;
        }
        if(pin !== confirmPin) {
            showToast('تأكيد رمز المستخدم غير مطابق', 'error');
            return;
        }

        const currentId = String(getCurrentUser()?.id || '');
        const firebaseResult = await refreshSecurityUsersFromFirebase({ timeoutMs: 9000 });
        if(!firebaseResult.ok) {
            showToast('تعذر قراءة المستخدمين من فايربيز؛ لم تتم الإضافة', 'error');
            return;
        }
        let creator = getUsers().find(item => String(item.id) === currentId && item.active !== false);
        if(!creator || creator.role !== 'manager') {
            showToast('صلاحية المدير غير موجودة في فايربيز', 'error');
            return;
        }

        // Ensure the manager itself exists remotely before creating employees.
        // This prevents a users node containing employees only and avoids accidental role promotion.
        const creatorExistsRemotely = firebaseResult.users.some(item => String(item.id) === String(creator.id));
        if(!creatorExistsRemotely) {
            const managerSynced = await persistAppUser(creator, { silent: true, timeoutMs: 12000 });
            if(!managerSynced) {
                showToast('تعذر تثبيت حساب المدير في فايربيز؛ لم تتم إضافة الموظف', 'error');
                return;
            }
            const refreshed = await refreshSecurityUsersFromFirebase({ timeoutMs: 7000 });
            if(!refreshed.ok) {
                showToast('تعذر تأكيد حساب المدير من فايربيز', 'error');
                return;
            }
            creator = getUsers().find(item => String(item.id) === currentId && item.active !== false);
            if(!creator || creator.role !== 'manager') {
                showToast('تعذر تأكيد صلاحية المدير من فايربيز', 'error');
                return;
            }
        }
        if(await pinIsAlreadyUsed(pin)) {
            showToast('رمز الدخول مستخدم مسبقاً؛ كل مستخدم يحتاج رمزاً مختلفاً', 'error');
            return;
        }

        const now = Date.now();
        const user = {
            id: makeId('user'),
            name,
            role,
            active: true,
            pinHash: await hashPin(pin),
            pinLength: 6,
            biometricCredentials: {},
            createdAt: new Date(now).toISOString(),
            updatedAt: new Date(now).toISOString(),
            updatedAtMs: now,
            version: 1,
            createdBy: { id: creator.id, name: creator.name, role: creator.role }
        };
        db.users.push(user);
        if(typeof saveLocalOnly === 'function') saveLocalOnly();
        const synced = await persistAppUser(user, { silent: true, timeoutMs: 12000 });
        if(!synced) {
            db.users = getUsers().filter(item => String(item.id) !== String(user.id));
            if(typeof saveLocalOnly === 'function') saveLocalOnly();
            renderUserManagement();
            showToast('فشل حفظ المستخدم في فايربيز؛ لم تتم إضافته', 'error');
            return;
        }

        await refreshSecurityUsersFromFirebase({ timeoutMs: 7000 });
        if(nameInput) nameInput.value = '';
        if(pinInput) pinInput.value = '';
        if(confirmInput) confirmInput.value = '';
        if(roleInput) roleInput.value = 'employee';
        renderUserManagement();
        showToast(`تمت إضافة ${name} وتأكيده من فايربيز`);
    }

    async function resetAppUserPin(userId) {
        if(!isCurrentUserManager()) {
            showToast('إدارة المستخدمين متاحة للمدير فقط', 'error');
            return;
        }
        const firebaseResult = await refreshSecurityUsersFromFirebase({ timeoutMs: 9000 });
        if(!firebaseResult.ok) {
            showToast('تعذر قراءة المستخدم من فايربيز', 'error');
            return;
        }
        const user = getUsers().find(item => String(item.id) === String(userId));
        if(!user) return;
        const pin = prompt(`أدخل رمزاً جديداً من 6 أرقام للمستخدم ${user.name}:`, '');
        if(pin === null) return;
        const cleanPin = String(pin).trim();
        if(!/^\d{6}$/.test(cleanPin)) {
            showToast('الرمز يجب أن يكون 6 أرقام', 'error');
            return;
        }
        if(await pinIsAlreadyUsed(cleanPin, user.id)) {
            showToast('هذا الرمز مستخدم لمستخدم آخر', 'error');
            return;
        }
        const previous = cloneUserRecord(user);
        user.pinHash = await hashPin(cleanPin);
        user.pinLength = 6;
        user.updatedAt = new Date().toISOString();
        user.updatedAtMs = Date.now();
        if(user.role === 'manager') mirrorManagerToLegacy(user);
        const synced = await persistAppUser(user, { silent: true, timeoutMs: 12000 });
        if(!synced) {
            restoreUserRecord(previous);
            renderUserManagement();
            showToast(`فشل تغيير رمز ${user.name} في فايربيز`, 'error');
            return;
        }
        await refreshSecurityUsersFromFirebase({ timeoutMs: 7000 });
        renderUserManagement();
        showToast(`تم تغيير رمز ${user.name} وتأكيده من فايربيز`);
    }

    async function toggleAppUserActive(userId) {
        if(!isCurrentUserManager()) {
            showToast('إدارة المستخدمين متاحة للمدير فقط', 'error');
            return;
        }
        const current = getCurrentUser();
        const user = getUsers().find(item => String(item.id) === String(userId));
        if(!user) return;
        if(String(user.id) === String(current?.id)) {
            showToast('لا يمكن إيقاف حسابك الحالي', 'error');
            return;
        }
        if(user.role === 'manager' && user.active !== false) {
            const activeManagers = getUsers().filter(item => item.role === 'manager' && item.active !== false).length;
            if(activeManagers <= 1) {
                showToast('لا يمكن إيقاف آخر مدير فعال', 'error');
                return;
            }
        }
        user.active = user.active === false;
        user.updatedAt = new Date().toISOString();
        const synced = await persistAppUser(user);
        renderUserManagement();
        showToast(synced ? `تم ${user.active ? 'تفعيل' : 'إيقاف'} المستخدم ${user.name}` : `تم ${user.active ? 'تفعيل' : 'إيقاف'} المستخدم محلياً`);
    }

    async function toggleAppUserRole(userId) {
        if(!isCurrentUserManager()) {
            showToast('إدارة المستخدمين متاحة للمدير فقط', 'error');
            return;
        }
        const current = getCurrentUser();
        const user = getUsers().find(item => String(item.id) === String(userId));
        if(!user) return;
        if(user.role === 'manager') {
            const activeManagers = getUsers().filter(item => item.role === 'manager' && item.active !== false).length;
            if(user.active !== false && activeManagers <= 1) {
                showToast('لا يمكن تحويل آخر مدير فعال إلى موظف', 'error');
                return;
            }
            if(String(user.id) === String(current?.id) && activeManagers <= 1) {
                showToast('أضف مديراً آخر قبل تغيير صلاحيتك', 'error');
                return;
            }
            user.role = 'employee';
        } else {
            user.role = 'manager';
        }
        user.updatedAt = new Date().toISOString();
        if(user.role === 'manager') mirrorManagerToLegacy(user);
        const synced = await persistAppUser(user);
        renderUserManagement();
        updateCurrentUserUI();
        showToast(synced ? `أصبحت صلاحية ${user.name}: ${roleLabel(user.role)}` : `تم تغيير الصلاحية محلياً`);
    }

    async function registerBiometricCredential() {
        const user = getCurrentUser();
        if(!user) throw new Error('سجّل الدخول أولاً');
        if(!(await hasPlatformBiometricAuthenticator())) {
            throw new Error('لا توجد بصمة مدعومة أو أن التطبيق ليس على HTTPS');
        }

        const deviceId = getDeviceId();
        const credential = await navigator.credentials.create({
            publicKey: {
                challenge: randomBytes(32),
                rp: { name: db.settings?.companyName || 'WATAN PLS LTD' },
                user: {
                    id: randomBytes(32),
                    name: `watan-${user.id}-${deviceId}`,
                    displayName: user.name
                },
                pubKeyCredParams: [
                    { type: 'public-key', alg: -7 },
                    { type: 'public-key', alg: -257 }
                ],
                timeout: 60000,
                attestation: 'none',
                authenticatorSelection: {
                    authenticatorAttachment: 'platform',
                    residentKey: 'discouraged',
                    requireResidentKey: false,
                    userVerification: 'required'
                },
                extensions: { credProps: true }
            }
        });

        if(!credential) throw new Error('لم يتم إنشاء اعتماد البصمة');

        user.biometricCredentials = normalizeCredentialMap(user.biometricCredentials);
        user.biometricCredentials[deviceId] = {
            id: bytesToBase64Url(credential.rawId),
            version: 3,
            createdAt: Date.now(),
            authenticator: 'platform'
        };
        user.updatedAt = new Date().toISOString();
        if(user.role === 'manager') mirrorManagerToLegacy(user);
        autoBiometricAttempted = false;
        await persistAppUser(user);
        return true;
    }

    async function saveBiometricSetting() {
        const checkbox = document.getElementById('set-biometric-enabled');
        const user = getCurrentUser();
        if(!checkbox || !user) {
            showToast('سجّل الدخول أولاً', 'error');
            return;
        }

        const deviceId = getDeviceId();
        try {
            if(checkbox.checked) {
                updateBiometricSettingsStatus('انتظر تأكيد بصمة الجهاز...');
                await registerBiometricCredential();
                updateBiometricSettingsStatus(`تم تفعيل بصمة ${user.name} على هذا الجهاز وحفظها في Firebase.`);
                showToast('تم تفعيل الدخول بالبصمة');
            } else {
                user.biometricCredentials = normalizeCredentialMap(user.biometricCredentials);
                delete user.biometricCredentials[deviceId];
                user.updatedAt = new Date().toISOString();
                if(user.role === 'manager') mirrorManagerToLegacy(user);
                await persistAppUser(user);
                autoBiometricAttempted = false;
                updateBiometricSettingsStatus(`تم إلغاء بصمة ${user.name} من هذا الجهاز.`);
                showToast('تم إلغاء الدخول بالبصمة من هذا الجهاز');
            }
        } catch(error) {
            console.error('Biometric registration error:', error);
            checkbox.checked = hasCurrentUserBiometric();
            updateBiometricSettingsStatus(error.message || 'تعذر تفعيل البصمة');
            showToast(error.message || 'تعذر تفعيل البصمة', 'error');
        }
        updateLockBiometricUI();
        renderUserManagement();
    }

    async function authenticateWithBiometric(options = {}) {
        const candidates = getDeviceBiometricCandidates();
        if(!candidates.length) {
            if(!options.silent) showToast('فعّل بصمة أحد المستخدمين أولاً من الإعدادات', 'error');
            return false;
        }
        if(!isBiometricContextSupported()) {
            if(!options.silent) showToast('البصمة تحتاج رابط HTTPS أو تطبيقاً مثبتاً', 'error');
            return false;
        }
        if(autoBiometricInProgress) return false;

        autoBiometricInProgress = true;
        updateLockBiometricUI();
        try {
            const assertion = await navigator.credentials.get({
                publicKey: {
                    challenge: randomBytes(32),
                    allowCredentials: candidates.map(({ record }) => ({
                        type: 'public-key',
                        id: base64UrlToBytes(record.id),
                        transports: ['internal']
                    })),
                    timeout: 45000,
                    userVerification: 'required'
                },
                mediation: 'optional'
            });

            if(assertion) {
                const assertionId = bytesToBase64Url(assertion.rawId);
                const matched = candidates.find(({ record }) => record.id === assertionId);
                if(!matched?.user) throw new Error('تعذر تحديد المستخدم المرتبط بالبصمة');
                showBiometricUnlockTransition();
                await waitForTransition(700);
                unlockAppUI(matched.user);
                setTimeout(clearBiometricUnlockTransition, 350);
                return true;
            }
            return false;
        } catch(error) {
            console.error('Biometric authentication error:', error);
            if(!options.silent && error?.name !== 'NotAllowedError') showToast(error.message || 'لم يتم التحقق من البصمة', 'error');
            return false;
        } finally {
            autoBiometricInProgress = false;
            updateLockBiometricUI();
        }
    }

    function scheduleAutomaticBiometricUnlock() {
        if(appUnlocked || autoBiometricAttempted || autoBiometricInProgress) return;
        if(!getDeviceBiometricCandidates().length || !isBiometricContextSupported()) return;
        autoBiometricAttempted = true;
        setTimeout(() => authenticateWithBiometric({ silent: true }), 350);
    }

    Object.assign(window, {
        openPinLoginModal,
        closePinLoginModal,
        submitPinLogin,
        changeAppPin,
        addAppUser,
        resetAppUserPin,
        toggleAppUserActive,
        toggleAppUserRole,
        saveBiometricSetting,
        authenticateWithBiometric,
        enforcePortraitOrientation
    });

    window.WatanAuth = {
        getCurrentUser,
        getCurrentOperatorSnapshot,
        isManager: isCurrentUserManager,
        getUsers: () => getUsers().map(user => ({ ...user, pinHash: undefined, biometricCredentials: undefined }))
    };

    if(typeof refreshSyncedViews === 'function') {
        const originalRefreshSyncedViews = refreshSyncedViews;
        refreshSyncedViews = function(...args) {
            const result = originalRefreshSyncedViews.apply(this, args);
            const { changed } = normalizeUsersShapeSync();
            const current = getCurrentUser();
            if(appUnlocked && !current) lockAppUI();
            updateBranding();
            updateLockBiometricUI();
            updateCurrentUserUI();
            scheduleAutomaticBiometricUnlock();
            if(changed && typeof saveLocalOnly === 'function') saveLocalOnly();
            return result;
        };
    }

    setupPinInputs();
    lockAppUI();

    window.addEventListener('orientationchange', () => {
        setTimeout(enforcePortraitOrientation, 100);
    });
    document.addEventListener('visibilitychange', () => {
        if(!document.hidden) enforcePortraitOrientation();
    });

    window.addEventListener('load', async () => {
        enforcePortraitOrientation();
        await ensureUsersInitialized({ save: false });
        updateBranding();
        updateLockBiometricUI();
        updateCurrentUserUI();
        scheduleAutomaticBiometricUnlock();

        setTimeout(async () => {
            const remoteResult = await refreshSecurityUsersFromFirebase({ timeoutMs: 9000 });
            await ensureUsersInitialized({ save: false });
            // Only create the first manager remotely when Firebase was reached and has no users yet.
            if(remoteResult.ok && !remoteResult.users.length) {
                await persistAllAppUsers({ silent: true, timeoutMs: 12000 });
                await refreshSecurityUsersFromFirebase({ timeoutMs: 7000 });
            }
            updateBiometricSettingsStatus();
            updateLockBiometricUI();
            updateCurrentUserUI();
            scheduleAutomaticBiometricUnlock();
        }, 1400);
        setTimeout(scheduleAutomaticBiometricUnlock, 3200);
    });
})();
