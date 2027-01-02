/**
 * Veil-TT Multi-Host Persistence Store & Settings Schema
 *
 * 三端自适应持久化层：
 *  1) TauriTavern：原生 `window.__TAURITAVERN__.api.extension.store`（SQLite KV + 独立 secrets 表）
 *  2) 原版 SillyTavern / 咕咕酒馆 (GuGu Universe)：浏览器原生 IndexedDB（独立 kv 与 secrets 对象仓库，百兆容量不爆 localStorage 5MB）
 *  3) 极端受限/测试环境：安全退化到内存态
 */

export const EXTENSION_NAMESPACE = 'veil-tt';
const IDB_NAME = 'veil_tt_store_v1';
const IDB_VERSION = 1;
const IDB_KV_STORE = 'kv';
const IDB_SECRETS_STORE = 'secrets';

export function detectHostPlatform(win = globalThis) {
    try {
        if (win?.__TAURITAVERN__ || win?.__TAURITAVERN_MAIN_READY__) {
            return 'tauritavern';
        }
        if (win?.__dlHostDomCompatInstalled || win?.__dlExtDynamicImport || win?.__dlLogger) {
            return 'gugu';
        }
        if (typeof win?.SillyTavern?.getContext === 'function') {
            return 'sillytavern';
        }
    } catch {
        // ignore
    }
    return 'standalone';
}

export function getHostPlatformLabel(platform) {
    if (platform === 'tauritavern') return 'TauriTavern';
    if (platform === 'gugu') return 'GuGu Universe';
    if (platform === 'sillytavern') return 'SillyTavern';
    return 'Standalone';
}

export const DEFAULT_SETTINGS = {
    enabled: false,
    shadowMode: false,
    endpoint: '',
    apiProtocol: 'auto', // 'auto' | 'decisions' | 'openai_chat'
    model: 'gemini-decision-1',
    criticModel: '', // 留空跟随主模型；可选填 gemini-decision-2 提升精审精度
    proxyMode: 'auto', // 'auto' | 'proxy' | 'direct'
    timeoutMs: 12000,
    criticTimeoutMs: 22000,
    contextTurns: 4,
    maxContextChars: 6000,
    enterThreshold: 0.80,
    exitThreshold: 0.45,
    exitConsecutiveTurns: 2,
    criticThreshold: 0.78,
    maxWiInjectEntries: 3,
    maxWiInjectChars: 2400,
    projectionDepth: 1,
    projectionTone: 'standard', // 'gentle' | 'standard' | 'strict'
    enableEpistemicProjection: true,
    enableAutoDiscovery: true,
    autoEpistemic: true,
    autoRetryOnL3: false,
    enablePostCritic: true,
    enableAssistantIngestion: true,
    enableWorldInfoAugment: true,
    enableContrastiveCheck: true,
    consentAccepted: false,
    consentEndpointOrigin: '',
    secretBoundOrigin: '',
    customHeadersJson: '',
};

const SETTINGS_ENUMS = {
    apiProtocol: ['auto', 'decisions', 'openai_chat'],
    proxyMode: ['auto', 'proxy', 'direct'],
    projectionTone: ['gentle', 'standard', 'strict'],
};

export const PORTABLE_SETTINGS = [
    'shadowMode', 'apiProtocol', 'model', 'criticModel', 'proxyMode', 'timeoutMs', 'criticTimeoutMs',
    'contextTurns', 'maxContextChars', 'enterThreshold', 'exitThreshold', 'exitConsecutiveTurns',
    'criticThreshold', 'maxWiInjectEntries', 'maxWiInjectChars', 'projectionDepth', 'projectionTone',
    'enableEpistemicProjection', 'enableAutoDiscovery', 'autoEpistemic', 'autoRetryOnL3',
    'enablePostCritic', 'enableAssistantIngestion', 'enableWorldInfoAugment', 'enableContrastiveCheck',
];

export function normalizeSettingsPatch(input = {}, strict = false) {
    const patch = {};
    for (const key of strict ? PORTABLE_SETTINGS : Object.keys(DEFAULT_SETTINGS)) {
        if (!Object.hasOwn(input, key)) continue;
        const value = input[key];
        if (typeof value !== typeof DEFAULT_SETTINGS[key] ||
            (typeof value === 'number' && !Number.isFinite(value)) ||
            (Object.hasOwn(SETTINGS_ENUMS, key) && !SETTINGS_ENUMS[key].includes(value))) {
            if (strict) throw new Error(`配置项 ${key} 格式无效`);
            if (Object.hasOwn(SETTINGS_ENUMS, key)) patch[key] = DEFAULT_SETTINGS[key];
            continue;
        }
        patch[key] = value;
    }
    return patch;
}

const FALLBACK_LS_PREFIX = 'veil_tt_v2_';

export function getOriginSafe(urlStr) {
    try {
        const url = new URL(String(urlStr || '').trim());
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.origin : '';
    } catch {
        return '';
    }
}

export function shortHash(str) {
    const s = String(str || '');
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        h1 ^= ch;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= ch;
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

export function sanitizeStoreKey(raw) {
    const base = String(raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const trimmed = base.slice(0, 48) || 'default';
    return `${trimmed}_${shortHash(raw)}`;
}

export function extractTTStore(win = globalThis) {
    const storeApi = win?.__TAURITAVERN__?.api?.extension?.store;
    if (!storeApi || typeof storeApi.setJson !== 'function') {
        return null;
    }
    if (typeof storeApi.tryGetJson !== 'function' && typeof storeApi.getJson !== 'function') {
        return null;
    }
    return storeApi;
}

function createIdbDriver(win = globalThis) {
    let idbFactory;
    try {
        idbFactory = win?.indexedDB;
    } catch {
        return null;
    }
    if (!idbFactory || typeof idbFactory.open !== 'function') return null;

    let dbPromise = null;
    function openDb() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = idbFactory.open(IDB_NAME, IDB_VERSION);
            let blocked = false;
            req.onblocked = () => {
                blocked = true;
                reject(new Error('IndexedDB open blocked'));
            };
            req.onupgradeneeded = () => {
                if (blocked) {
                    req.transaction.abort();
                    return;
                }
                const db = req.result;
                if (!db.objectStoreNames.contains(IDB_KV_STORE)) {
                    db.createObjectStore(IDB_KV_STORE);
                }
                if (!db.objectStoreNames.contains(IDB_SECRETS_STORE)) {
                    db.createObjectStore(IDB_SECRETS_STORE);
                }
            };
            req.onsuccess = () => {
                const db = req.result;
                if (blocked) {
                    db.close();
                    return;
                }
                db.onversionchange = db.onclose = () => {
                    db.close();
                    dbPromise = null;
                };
                resolve(db);
            };
            req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
        }).catch((err) => {
            dbPromise = null;
            throw err;
        });
        return dbPromise;
    }

    async function get(storeName, key) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const req = tx.objectStore(storeName).get(key);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('IndexedDB get failed'));
        });
    }

    async function write(storeName, operation) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.oncomplete = () => resolve(true);
            tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'));
            operation(tx.objectStore(storeName));
        });
    }

    return {
        get,
        set: (storeName, key, value) => write(storeName, (store) => store.put(value, key)),
        del: (storeName, key) => write(storeName, (store) => store.delete(key)),
    };
}

export function createVeilStore(options = {}) {
    const win = options.win ?? globalThis;
    const ns = options.namespace || EXTENSION_NAMESPACE;
    const memory = new Map();
    const memorySecrets = new Map();
    const idb = options.idbDriver ?? createIdbDriver(win);
    let lastStorageError = '';

    function getTT() {
        return options.ttStore ?? extractTTStore(win);
    }

    function syncNonSecretSettingMirror(table, key, value) {
        if (table !== 'config' || key !== 'settings' || !value || typeof value !== 'object') return;
        try {
            const ctx = win?.SillyTavern?.getContext?.();
            if (!ctx || !ctx.extensionSettings) return;
            // 严禁把 API Key 写入 extensionSettings（防云同步/配置导出泄露）
            const safeCopy = Object.fromEntries(Object.keys(DEFAULT_SETTINGS)
                .filter((field) => field !== 'customHeadersJson' && Object.hasOwn(value, field))
                .map((field) => [field, value[field]]));
            if (safeCopy.endpoint) {
                const endpoint = new URL(safeCopy.endpoint);
                safeCopy.endpoint = endpoint.origin + endpoint.pathname;
            }
            ctx.extensionSettings.veil_tt = safeCopy;
            ctx.saveSettingsDebounced?.();
        } catch {
            // ignore
        }
    }

    function lsKey(table, key) {
        return `${FALLBACK_LS_PREFIX}${table}_${key}`;
    }

    function isLikelyNotFoundError(err) {
        const msg = String(err?.message || err || '').toLowerCase();
        return /\benoent\b|^(?:not found|404(?: not found)?)$|\b(?:key|entry|record) not found\b/.test(msg.trim());
    }

    async function getJsonDetailed(table, key) {
        const ttStore = getTT();
        if (ttStore) {
            try {
                if (typeof ttStore.tryGetJson === 'function') {
                    const res = await ttStore.tryGetJson({ namespace: ns, table, key });
                    if (typeof res?.found !== 'boolean' || (res.found && !Object.hasOwn(res, 'value'))) {
                        throw new Error('原生存储返回了无效的读取结果');
                    }
                    lastStorageError = '';
                    if (!res.found) {
                        return { status: 'not_found', value: null, error: '' };
                    }
                    return { status: 'ok', value: res.value, error: '' };
                }
                const val = await ttStore.getJson({ namespace: ns, table, key });
                lastStorageError = '';
                if (val === undefined || val === null) {
                    return { status: 'not_found', value: null, error: '' };
                }
                return { status: 'ok', value: val, error: '' };
            } catch (err) {
                if (isLikelyNotFoundError(err)) {
                    lastStorageError = '';
                    return { status: 'not_found', value: null, error: '' };
                }
                const errMsg = `TT Store 读取失败 (${table}/${key}): ${err?.message || err}`;
                lastStorageError = errMsg;
                return { status: 'error', value: null, error: errMsg };
            }
        }

        // L2: 原版 SillyTavern / 咕咕酒馆使用原生 IndexedDB（百兆级容量，绝不撑爆 localStorage 5MB）
        const compoundKey = `${ns}:${table}:${key}`;
        if (idb) {
            try {
                const val = await idb.get(IDB_KV_STORE, compoundKey);
                lastStorageError = '';
                if (val !== undefined) {
                    return { status: 'ok', value: val, error: '' };
                }
            } catch (err) {
                const errMsg = `IndexedDB 读取失败 (${table}/${key}): ${err?.message || err}`;
                lastStorageError = errMsg;
                return { status: 'error', value: null, error: errMsg };
            }
        }

        // L3: 兼容读取旧 localStorage 或 ST extensionSettings（仅对非敏感 settings 生效）
        const mKey = `${table}:${key}`;
        if (memory.has(mKey)) return { status: 'ok', value: structuredClone(memory.get(mKey)), error: '' };
        try {
            const raw = win?.localStorage?.getItem(lsKey(table, key));
            if (raw != null) {
                const parsed = JSON.parse(raw);
                return { status: 'ok', value: parsed, error: '' };
            }
        } catch (err) {
            return { status: 'error', value: null, error: String(err?.message || err) };
        }
        if (table === 'config' && key === 'settings') {
            try {
                const mirror = win?.SillyTavern?.getContext?.()?.extensionSettings?.veil_tt;
                if (mirror && typeof mirror === 'object' && Object.keys(mirror).length > 0) {
                    return { status: 'ok', value: mirror, error: '' };
                }
            } catch {
                // ignore
            }
        }
        return { status: 'not_found', value: null, error: '' };
    }

    async function getJson(table, key, fallback = null) {
        const res = await getJsonDetailed(table, key);
        if (res.status === 'error') {
            throw new Error(res.error);
        }
        return res.status === 'ok' ? res.value : fallback;
    }

    async function setJson(table, key, value) {
        const ttStore = getTT();
        if (ttStore) {
            try {
                await ttStore.setJson({ namespace: ns, table, key, value });
                lastStorageError = '';
                return { ok: true, backend: 'tt-store' };
            } catch (err) {
                lastStorageError = `TT Store 写入失败 (${table}/${key}): ${err?.message || err}`;
                throw new Error(lastStorageError);
            }
        }

        if (idb) {
            try {
                await idb.set(IDB_KV_STORE, `${ns}:${table}:${key}`, value);
                lastStorageError = '';
                syncNonSecretSettingMirror(table, key, value);
                return { ok: true, backend: 'indexeddb' };
            } catch (err) {
                lastStorageError = `IndexedDB 写入失败 (${table}/${key}): ${err?.message || err}`;
                throw new Error(lastStorageError);
            }
        }

        try {
            if (win?.localStorage) {
                win.localStorage.setItem(lsKey(table, key), JSON.stringify(value));
                syncNonSecretSettingMirror(table, key, value);
                return { ok: true, backend: 'localStorage' };
            }
        } catch (err) {
            lastStorageError = `本地存储写入失败: ${err?.message || err}`;
            throw new Error(lastStorageError);
        }
        memory.set(`${table}:${key}`, structuredClone(value));
        syncNonSecretSettingMirror(table, key, value);
        return { ok: true, backend: 'memory' };
    }

    async function deleteJson(table, key) {
        const ttStore = getTT();
        if (ttStore) {
            if (typeof ttStore.deleteJson === 'function') {
                try {
                    await ttStore.deleteJson({ namespace: ns, table, key });
                    lastStorageError = '';
                    return { ok: true, backend: 'tt-store' };
                } catch (err) {
                    if (isLikelyNotFoundError(err)) return { ok: true, backend: 'tt-store' };
                    lastStorageError = `TT Store 删除失败 (${table}/${key}): ${err?.message || err}`;
                    return { ok: false, error: lastStorageError, backend: 'tt-store' };
                }
            }
            try {
                await ttStore.setJson({ namespace: ns, table, key, value: null });
                lastStorageError = '';
                return { ok: true, backend: 'tt-store' };
            } catch (err) {
                lastStorageError = `TT Store 清除失败 (${table}/${key}): ${err?.message || err}`;
                return { ok: false, error: lastStorageError, backend: 'tt-store' };
            }
        }
        memory.delete(`${table}:${key}`);
        if (idb) {
            try {
                await idb.del(IDB_KV_STORE, `${ns}:${table}:${key}`);
                lastStorageError = '';
            } catch (err) {
                lastStorageError = `IndexedDB 删除失败 (${table}/${key}): ${err?.message || err}`;
                return { ok: false, error: lastStorageError, backend: 'indexeddb' };
            }
        }
        try {
            win?.localStorage?.removeItem(lsKey(table, key));
        } catch {
            // ignore
        }
        return { ok: true, backend: idb ? 'indexeddb' : 'localStorage' };
    }

    function extractSecretString(val) {
        if (typeof val === 'string') return val;
        if (typeof val?.secret === 'string') return val.secret;
        if (typeof val?.value === 'string') return val.value;
        if (typeof val?.apiKeys === 'string') return val.apiKeys;
        return '';
    }

    /**
     * 独立凭据读写：绝不写入 localStorage 或 extensionSettings！
     *  - TT 宿主：存入 TT Store 专属 secrets 表；
     *  - 原版 ST / 咕咕酒馆：存入原生 IndexedDB 独立 secrets 仓库（刷新/重启不丢 Key，且不混入公开配置）；
     *  - 极端无存储环境：仅保留在当前会话内存。
     */
    function normalizeSecretRecord(raw) {
        return { secret: extractSecretString(raw), boundOrigin: typeof raw?.boundOrigin === 'string' ? raw.boundOrigin : undefined };
    }

    async function getSecretRecord(key) {
        const ttStore = getTT();
        if (ttStore) {
            const res = await getJsonDetailed('secrets', key);
            if (res.status === 'error') {
                throw new Error(res.error);
            }
            return res.status === 'ok' ? normalizeSecretRecord(res.value) : null;
        }
        if (idb) {
            try {
                const raw = await idb.get(IDB_SECRETS_STORE, `${ns}:secrets:${key}`);
                lastStorageError = '';
                return raw == null ? null : normalizeSecretRecord(raw);
            } catch (err) {
                lastStorageError = `凭据读取失败: ${err?.message || err}`;
                throw new Error(lastStorageError);
            }
        }
        return memorySecrets.get(key) || null;
    }

    async function getSecret(key) {
        return (await getSecretRecord(key))?.secret || '';
    }

    async function setSecret(key, secretValue, boundOrigin = undefined) {
        const record = { secret: String(secretValue || '').trim(), updatedAt: Date.now() };
        if (boundOrigin !== undefined) record.boundOrigin = boundOrigin;
        const ttStore = getTT();
        if (ttStore) {
            try {
                await ttStore.setJson({
                    namespace: ns,
                    table: 'secrets',
                    key,
                    value: record,
                });
                lastStorageError = '';
                return { ok: true, backend: 'tt-secrets', persisted: true };
            } catch (err) {
                lastStorageError = `凭据写入失败: ${err?.message || err}`;
                throw new Error(lastStorageError);
            }
        }
        if (idb) {
            try {
                await idb.set(IDB_SECRETS_STORE, `${ns}:secrets:${key}`, record);
                lastStorageError = '';
                return { ok: true, backend: 'idb-secrets', persisted: true };
            } catch (err) {
                lastStorageError = `凭据写入失败: ${err?.message || err}`;
                throw new Error(lastStorageError);
            }
        }
        memorySecrets.set(key, record);
        return { ok: true, backend: 'session-memory-only', persisted: false };
    }

    async function clearSecret(key) {
        const ttStore = getTT();
        if (ttStore) {
            const delRes = await deleteJson('secrets', key);
            if (!delRes.ok) {
                return { ok: false, error: delRes.error || '清除凭据失败' };
            }
            const checkRes = await getJsonDetailed('secrets', key);
            if (checkRes.status === 'error') return { ok: false, error: checkRes.error };
            if (checkRes.status === 'ok' && extractSecretString(checkRes.value).trim()) {
                return { ok: false, error: '存储后端未成功删除凭据，请重试' };
            }
        } else if (idb) {
            try {
                await idb.del(IDB_SECRETS_STORE, `${ns}:secrets:${key}`);
                const check = await idb.get(IDB_SECRETS_STORE, `${ns}:secrets:${key}`);
                if (extractSecretString(check).trim()) {
                    return { ok: false, error: 'IndexedDB 未成功删除凭据，请重试' };
                }
            } catch (err) {
                return { ok: false, error: `清除凭据失败: ${err?.message || err}` };
            }
        }
        memorySecrets.delete(key);
        return { ok: true };
    }

    function getStorageBackend() {
        if (getTT()) return 'tt-store';
        if (idb) return 'indexeddb';
        try {
            if (win?.localStorage) return 'localStorage';
        } catch {
            // ignore
        }
        return 'memory';
    }

    return {
        isUsingTTStore: () => Boolean(getTT()),
        getStorageBackend,
        getHostPlatform: () => detectHostPlatform(win),
        getLastStorageError: () => lastStorageError,
        getJsonDetailed,
        getJson,
        setJson,
        deleteJson,
        getSecret,
        getSecretRecord,
        setSecret,
        clearSecret,
    };
}
