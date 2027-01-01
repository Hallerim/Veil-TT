/**
 * Veil-TT Storage Adapter & Settings Schema (v0.2.1)
 *
 * 严格遵循 TauriTavern 原生 `window.__TAURITAVERN__.api.extension.store` 对象参数契约：
 *  - tryGetJson({ namespace, table, key }) -> { found: boolean, value?: any }
 *  - getJson({ namespace, table, key })
 *  - setJson({ namespace, table, key, value })
 *  - deleteJson({ namespace, table, key })
 */

export const EXTENSION_NAMESPACE = 'veil-tt';

export const DEFAULT_SETTINGS = {
    enabled: false,
    shadowMode: false,
    endpoint: '',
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
    enableEpistemicProjection: true,
    enableAutoDiscovery: true,
    enablePostCritic: true,
    enableAssistantIngestion: true,
    enableWorldInfoAugment: true,
    enableContrastiveCheck: true,
    consentAccepted: false,
    consentEndpointOrigin: '',
    secretBoundOrigin: '',
    customHeadersJson: '',
};

const FALLBACK_LS_PREFIX = 'veil_tt_v2_';

export function getOriginSafe(urlStr) {
    try {
        return new URL(String(urlStr || '').trim()).origin;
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

export function createVeilStore(options = {}) {
    const win = options.win ?? globalThis;
    const ns = options.namespace || EXTENSION_NAMESPACE;
    const memory = new Map();
    const memorySecrets = new Map();
    let lastStorageError = '';

    function getTT() {
        return options.ttStore ?? extractTTStore(win);
    }

    function lsKey(table, key) {
        return `${FALLBACK_LS_PREFIX}${table}_${key}`;
    }

    function isLikelyNotFoundError(err) {
        const msg = String(err?.message || err || '').toLowerCase();
        return msg.includes('not found') || msg.includes('enoent') || msg.includes('404') || msg.includes('missing');
    }

    async function getJsonDetailed(table, key) {
        const ttStore = getTT();
        if (ttStore) {
            try {
                if (typeof ttStore.tryGetJson === 'function') {
                    const res = await ttStore.tryGetJson({ namespace: ns, table, key });
                    lastStorageError = '';
                    if (!res || !res.found) {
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

        // 无 TT Store（纯单测/非 TT 环境回退）
        try {
            const raw = win?.localStorage?.getItem(lsKey(table, key));
            if (raw != null) return { status: 'ok', value: JSON.parse(raw), error: '' };
        } catch (err) {
            return { status: 'error', value: null, error: String(err?.message || err) };
        }
        const mKey = `${table}:${key}`;
        if (memory.has(mKey)) return { status: 'ok', value: memory.get(mKey), error: '' };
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

        memory.set(`${table}:${key}`, value);
        try {
            win?.localStorage?.setItem(lsKey(table, key), JSON.stringify(value));
            return { ok: true, backend: 'localStorage' };
        } catch {
            return { ok: true, backend: 'memory' };
        }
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
        try {
            win?.localStorage?.removeItem(lsKey(table, key));
        } catch {
            // ignore
        }
        return { ok: true, backend: 'localStorage' };
    }

    /**
     * 独立凭据读写：绝不写入 localStorage！
     * 仅存入 TT Store 专属 secrets 表，无 TT Store 时仅保留在当前会话内存。
     */
    async function getSecret(key) {
        const ttStore = getTT();
        if (ttStore) {
            const res = await getJsonDetailed('secrets', key);
            if (res.status === 'error') {
                throw new Error(res.error);
            }
            if (res.status === 'not_found') return '';
            const val = res.value;
            // 兼容 v0.2.0 ({ value: ... }) 与 v0.2.1 ({ secret: ... }) 及纯字符串格式
            const extracted =
                typeof val === 'string'
                    ? val
                    : typeof val?.secret === 'string'
                      ? val.secret
                      : typeof val?.value === 'string'
                        ? val.value
                        : typeof val?.apiKeys === 'string'
                          ? val.apiKeys
                          : '';
            memorySecrets.set(key, extracted);
            return extracted;
        }
        return memorySecrets.get(key) || '';
    }

    async function setSecret(key, secretValue) {
        const clean = String(secretValue || '').trim();
        memorySecrets.set(key, clean);
        const ttStore = getTT();
        if (ttStore) {
            try {
                await ttStore.setJson({
                    namespace: ns,
                    table: 'secrets',
                    key,
                    value: { secret: clean, updatedAt: Date.now() },
                });
                lastStorageError = '';
                return { ok: true, backend: 'tt-secrets', persisted: true };
            } catch (err) {
                lastStorageError = `凭据写入失败: ${err?.message || err}`;
                throw new Error(lastStorageError);
            }
        }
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
            if (checkRes.status === 'ok') {
                const v = checkRes.value;
                const stillThere = Boolean(
                    (typeof v === 'string' && v.trim()) ||
                        (v && typeof v === 'object' && (v.secret || v.value || v.apiKeys)),
                );
                if (stillThere) {
                    return { ok: false, error: '存储后端未成功删除凭据，请重试' };
                }
            }
        }
        memorySecrets.delete(key);
        return { ok: true };
    }

    return {
        isUsingTTStore: () => Boolean(getTT()),
        getLastStorageError: () => lastStorageError,
        getJsonDetailed,
        getJson,
        setJson,
        deleteJson,
        getSecret,
        setSecret,
        clearSecret,
    };
}
