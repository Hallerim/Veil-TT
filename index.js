/**
 * Veil-TT · 通用反全知认知与防泄密引擎入口 (v0.5.0)
 * 兼容：TauriTavern / 原版 SillyTavern / 咕咕酒馆 (GuGu Universe)
 */

import { createVeilStore, detectHostPlatform } from './core/store.js';
import { createDecisionsClient } from './core/decisions-client.js';
import { createSemanticBus } from './core/semantic-bus.js';
import { createVeilRuntime } from './core/runtime.js';
import { createVeilUI } from './ui/panel.js';

function getSTContext() {
    try {
        return globalThis.SillyTavern?.getContext?.() || null;
    } catch {
        return null;
    }
}

/**
 * 优先提取 TauriTavern 精确 ChatRef，避免不同角色同名聊天冲突 (P1-R)
 */
function getActiveChatId() {
    try {
        const ttChat = window.__TAURITAVERN__?.api?.chat;
        if (ttChat && typeof ttChat.getCurrentChatRef === 'function') {
            const ref = ttChat.getCurrentChatRef();
            if (ref && typeof ref === 'object') {
                const key = [ref.kind || ref.type || 'chat', ref.characterId ?? ref.groupId ?? '', ref.chatId ?? ref.fileName ?? '']
                    .filter(Boolean)
                    .join('::');
                if (key) return key;
            }
        }
    } catch {
        // fallback to SillyTavern compat context
    }

    const ctx = getSTContext();
    if (!ctx) return 'default_chat';
    if (ctx.groupId) return `group::${ctx.groupId}::${ctx.chatId || 'main'}`;
    const charKey = ctx.characterId ?? ctx.name2 ?? 'char';
    const fileKey = ctx.chatId || ctx.getCurrentChatId?.() || 'main';
    return `char::${charKey}::${fileKey}`;
}

function getHostCharacterNames() {
    const ctx = getSTContext();
    if (!ctx) return [];
    const names = [];
    if (ctx.name2) names.push(String(ctx.name2));
    try {
        const ch = ctx.characters?.[ctx.characterId];
        if (ch?.name) names.push(String(ch.name));
        if (ctx.groupId && Array.isArray(ctx.groups)) {
            const grp = ctx.groups.find((g) => String(g.id) === String(ctx.groupId));
            for (const memberAvatar of grp?.members || []) {
                const mc = (ctx.characters || []).find((c) => c.avatar === memberAvatar);
                if (mc?.name) names.push(String(mc.name));
            }
        }
    } catch {
        // ignore
    }
    return [...new Set(names.filter(Boolean))];
}

function getHostPlayerName() {
    const ctx = getSTContext();
    return String(ctx?.name1 || '').trim();
}

function getSafeChatArray() {
    const ctx = getSTContext();
    return Array.isArray(ctx?.chat) ? ctx.chat : [];
}

function setHostExtensionPrompt(key, text, depth = 1) {
    const ctx = getSTContext();
    if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return;
    const pos = ctx.extension_prompt_types?.IN_CHAT ?? 1;
    const role = ctx.extension_prompt_roles?.SYSTEM ?? 0;
    try {
        ctx.setExtensionPrompt(key, text || '', pos, depth, false, role);
    } catch {
        try {
            ctx.setExtensionPrompt(key, text || '', pos, depth);
        } catch {
            // ignore
        }
    }
}

let emittingOwnWorldInfo = false;

async function emitHostWorldInfoExtra(entries) {
    const ctx = getSTContext();
    const et = ctx?.eventTypes || ctx?.event_types;
    if (!ctx?.eventSource?.emit || !et?.WORLD_INFO_ACTIVATED) return false;
    emittingOwnWorldInfo = true;
    try {
        await ctx.eventSource.emit(et.WORLD_INFO_ACTIVATED, entries);
        return true;
    } catch {
        return false;
    } finally {
        emittingOwnWorldInfo = false;
    }
}

const store = createVeilStore({ win: globalThis });
const client = createDecisionsClient();
const bus = createSemanticBus(globalThis);

let ui = null;
const runtime = createVeilRuntime({
    store,
    client,
    bus,
    host: {
        getChatId: getActiveChatId,
        getChatArray: getSafeChatArray,
        getHostCharacterNames,
        getPlayerName: getHostPlayerName,
        setExtensionPrompt: setHostExtensionPrompt,
        emitWorldInfoExtra: emitHostWorldInfoExtra,
        onStateChange: () => ui?.refresh?.(),
        notifyUser: (level, message) => {
            try {
                const toast = globalThis?.toastr;
                if (!toast) return;
                if (level === 'warning' && typeof toast.warning === 'function') {
                    toast.warning(String(message || ''), 'Veil 反全知提醒', { timeOut: 6000 });
                } else if (typeof toast.info === 'function') {
                    toast.info(String(message || ''), 'Veil', { timeOut: 4000 });
                }
            } catch {
                // ignore
            }
        },
    },
});

ui = createVeilUI(runtime.controller);

export async function veilGenerateInterceptor(chat, _contextSize, _abort, type) {
    // 跳过静默生成（如总结、标题、后台变量生成）与空跑，避免干扰其他插件或浪费请求
    if (type === 'quiet' || type === 'dryRun' || type === 'impersonate') {
        return;
    }
    await runtime.handlePreGeneration(chat);
}

globalThis.veilGenerateInterceptor = veilGenerateInterceptor;

// 统一生命周期注册与清理 (P2-03)
let initialized = false;
let postGenDebounceTimer = null;
const disposers = [];

function registerEvent(eventSource, eventType, handler) {
    if (!eventSource || !eventType) return;
    eventSource.on(eventType, handler);
    if (typeof eventSource.removeListener === 'function') {
        disposers.push(() => eventSource.removeListener(eventType, handler));
    } else if (typeof eventSource.off === 'function') {
        disposers.push(() => eventSource.off(eventType, handler));
    }
}

async function bindTTWorldInfoAudit() {
    try {
        const ready = window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__;
        if (ready && typeof ready.then === 'function') {
            await Promise.race([ready, new Promise((r) => setTimeout(r, 3000))]);
        }
        const wiApi = window.__TAURITAVERN__?.api?.worldInfo;
        if (wiApi) {
            if (typeof wiApi.getLastActivation === 'function') {
                const lastBatch = await wiApi.getLastActivation();
                if (lastBatch) runtime.handleNativeWorldInfoBatch(lastBatch);
            }
            if (typeof wiApi.subscribeActivations === 'function') {
                const unsub = await wiApi.subscribeActivations((batch) => {
                    runtime.handleNativeWorldInfoBatch(batch);
                });
                if (typeof unsub === 'function') {
                    disposers.push(unsub);
                }
            }
        }
    } catch (err) {
        console.warn('[Veil-TT] WorldInfo subscription skipped:', err);
    }
}

function registerSlashCommand() {
    const openCallback = () => {
        ui.openModal();
        return '已打开 Veil 工作台。';
    };
    try {
        const ctx = getSTContext();
        const SlashCommandParser = ctx?.SlashCommandParser;
        const SlashCommand = ctx?.SlashCommand;
        if (SlashCommandParser && SlashCommand && typeof SlashCommandParser.addCommandObject === 'function') {
            SlashCommandParser.addCommandObject(
                SlashCommand.fromProps({
                    name: 'veil',
                    callback: openCallback,
                    helpString: '打开 Veil 认知边界与叙事审计工作台',
                }),
            );
            return;
        }
        // 兼容咕咕酒馆 (GuGu Universe) 与旧版 SillyTavern 的 registerSlashCommand API
        if (typeof ctx?.registerSlashCommand === 'function') {
            ctx.registerSlashCommand('veil', openCallback, [], '打开 Veil 认知边界与叙事审计工作台', true, true);
            return;
        }
        if (typeof globalThis.registerSlashCommand === 'function') {
            globalThis.registerSlashCommand('veil', openCallback, [], '打开 Veil 认知边界与叙事审计工作台', true, true);
        }
    } catch {
        // ignore
    }
}

async function waitForHostReady(maxWaitMs = 4000) {
    const platform = detectHostPlatform(globalThis);
    // 仅在 TauriTavern 宿主等待原生 Store API 就绪；原版 SillyTavern 与咕咕酒馆 0ms 立即就绪！
    if (platform !== 'tauritavern') return;

    try {
        const ready = window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__;
        if (ready && typeof ready.then === 'function') {
            await Promise.race([ready, new Promise((r) => setTimeout(r, maxWaitMs))]);
        }
    } catch {
        // ignore
    }
    const deadline = Date.now() + Math.min(2000, maxWaitMs);
    while (!window.__TAURITAVERN__?.api?.extension?.store && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
    }
}

async function initOnce() {
    if (initialized) return;
    initialized = true;

    await waitForHostReady(4000);
    await runtime.loadSettingsAndSecrets();
    ui.mount();
    await runtime.loadLedgerForChat(getActiveChatId());
    await runtime.reloadWorldInfoEntries();
    await bindTTWorldInfoAudit();
    registerSlashCommand();

    const ctx = getSTContext();
    const es = ctx?.eventSource;
    const et = ctx?.eventTypes || ctx?.event_types;

    if (es && et) {
        if (et.CHAT_CHANGED) {
            registerEvent(es, et.CHAT_CHANGED, async () => {
                await runtime.loadLedgerForChat(getActiveChatId());
                await runtime.reloadWorldInfoEntries();
            });
        }
        for (const evName of ['MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED']) {
            if (et[evName]) {
                registerEvent(es, et[evName], () => {
                    runtime.handleHistoryStructureChanged();
                });
            }
        }
        if (et.WORLD_INFO_ACTIVATED) {
            // 原版 SillyTavern 与咕咕酒馆的原生世界书激活泄密审计入口（跳过 Veil 自身发出的批次防自回环）
            registerEvent(es, et.WORLD_INFO_ACTIVATED, (entries) => {
                if (emittingOwnWorldInfo) return;
                if (Array.isArray(entries) && entries.length > 0) {
                    runtime.handleNativeWorldInfoBatch(entries);
                }
            });
        }
        if (et.MESSAGE_RECEIVED) {
            registerEvent(es, et.MESSAGE_RECEIVED, () => {
                if (postGenDebounceTimer) clearTimeout(postGenDebounceTimer);
                postGenDebounceTimer = setTimeout(() => {
                    postGenDebounceTimer = null;
                    runtime.handlePostGeneration();
                }, 400);
            });
        }
        if (et.GENERATION_STOPPED) {
            registerEvent(es, et.GENERATION_STOPPED, () => {
                if (postGenDebounceTimer) {
                    clearTimeout(postGenDebounceTimer);
                    postGenDebounceTimer = null;
                }
                runtime.cancelAllInFlightTasks();
            });
        }
    }

    ui.refresh();
    console.info(`[Veil-TT] Initialized successfully (v1.0.0, host=${detectHostPlatform(globalThis)}, store=${store.getStorageBackend()}).`);
}

function disposeVeil() {
    if (postGenDebounceTimer) {
        clearTimeout(postGenDebounceTimer);
        postGenDebounceTimer = null;
    }
    runtime.cancelAllInFlightTasks();
    ui?.unmount?.();
    while (disposers.length > 0) {
        const fn = disposers.pop();
        try {
            fn();
        } catch {
            // ignore
        }
    }
    initialized = false;
}

globalThis.__VEIL_DISPOSE__ = disposeVeil;

if (typeof globalThis.jQuery === 'function') {
    globalThis.jQuery(() => {
        const ctx = getSTContext();
        const et = ctx?.eventTypes || ctx?.event_types;
        if (ctx?.eventSource && et?.APP_READY) {
            ctx.eventSource.on(et.APP_READY, () => initOnce());
        }
        setTimeout(() => initOnce(), 600);
    });
} else if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => initOnce(), { once: true });
    } else {
        initOnce();
    }
}
