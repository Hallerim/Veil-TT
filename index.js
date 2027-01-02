/**
 * Veil-TT · 通用反全知认知与防泄密引擎入口
 * 兼容：TauriTavern / 原版 SillyTavern / 咕咕酒馆 (GuGu Universe)
 */

import { createVeilStore, detectHostPlatform } from './core/store.js';
import { createDecisionsClient } from './core/decisions-client.js';
import { createSemanticBus, VEIL_VERSION } from './core/semantic-bus.js';
import { createVeilRuntime } from './core/runtime.js';
import { createVeilUI } from './ui/panel.js';
import { computeChatChain } from './core/branch-ledger.js';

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
                const owner = ref.characterId ?? ref.groupId;
                const chat = ref.chatId ?? ref.fileName;
                if (owner != null && String(owner).trim() && chat != null && String(chat).trim()) {
                    return [ref.kind || ref.type || 'chat', owner, chat].join('::');
                }
            }
        }
    } catch {
        // fallback to SillyTavern compat context
    }

    const ctx = getSTContext();
    if (!ctx) return 'default_chat';
    if (ctx.groupId != null && ctx.groupId !== '') {
        const fileKey = ctx.chatId == null || ctx.chatId === '' ? 'main' : ctx.chatId;
        return `group::${ctx.groupId}::${fileKey}`;
    }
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
    if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return false;
    const pos = ctx.extension_prompt_types?.IN_CHAT ?? 1;
    const role = ctx.extension_prompt_roles?.SYSTEM ?? 0;
    try {
        return ctx.setExtensionPrompt(key, text || '', pos, depth, false, role) !== false;
    } catch {
        try {
            return ctx.setExtensionPrompt(key, text || '', pos, depth) !== false;
        } catch {
            return false;
        }
    }
}

export async function requestHostRegeneration(ctx, doc, isCurrent = () => true) {
    try {
        if (!ctx) return false;
        const originalReply = ctx.chat?.at(-1);
        for (const field of ['isGenerating', 'isGroupGenerating', 'is_send_press']) {
            const state = ctx[field];
            if ((typeof state === 'function' ? await state.call(ctx) : state) === true) return false;
        }
        const stop = doc?.querySelector?.('#mes_stop');
        if (stop?.getClientRects?.().length && !stop.disabled && stop.getAttribute?.('aria-hidden') !== 'true') return false;
        const reply = ctx.chat?.at(-1);
        if (!isCurrent() || reply !== originalReply || !reply || reply.is_user || reply.is_system ||
            reply.extra?.api_error || reply.extra?.is_error || !String(reply.mes ?? reply.content ?? '').trim()) return false;
        const button = doc?.getElementById?.('option_regenerate');
        if (ctx.groupId == null || ctx.groupId === '') {
            if (typeof ctx.generate === 'function') return await ctx.generate('regenerate') !== false;
        }
        if (typeof button?.click !== 'function' || button.disabled ||
            button.getAttribute?.('aria-disabled') === 'true') return false;
        button.click();
        return true;
    } catch {
        return false;
    }
}

const ownWorldInfoBatches = new WeakSet();

async function emitHostWorldInfoExtra(entries) {
    const ctx = getSTContext();
    const et = ctx?.eventTypes || ctx?.event_types;
    if (!ctx?.eventSource?.emit || !et?.WORLD_INFO_ACTIVATED) return false;
    ownWorldInfoBatches.add(entries);
    try {
        await ctx.eventSource.emit(et.WORLD_INFO_ACTIVATED, entries);
        return true;
    } catch {
        return false;
    } finally {
        ownWorldInfoBatches.delete(entries);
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
        retryGeneration: ({ chatId, nodeKey, isCurrent: isTaskCurrent }) => {
            const isCurrent = () => isTaskCurrent() && !disposed && stoppedChatId !== chatId && chatId === getActiveChatId() &&
                computeChatChain(getSafeChatArray()).at(-1)?.nodeKey === nodeKey;
            if (!isCurrent()) return false;
            return requestHostRegeneration(getSTContext(), globalThis.document, isCurrent);
        },
        onStateChange: () => ui?.refresh?.(),
        notifyUser: (level, message) => {
            try {
                const toast = globalThis?.toastr;
                if (!toast) return;
                if (level === 'warning' && typeof toast.warning === 'function') {
                    toast.warning(String(message || ''), 'Veil 反全知提醒', { timeOut: 6000, escapeHtml: true });
                } else if (typeof toast.info === 'function') {
                    toast.info(String(message || ''), 'Veil', { timeOut: 4000, escapeHtml: true });
                }
            } catch {
                // ignore
            }
        },
    },
});

ui = createVeilUI(runtime.controller);

export async function veilGenerateInterceptor(chat, _contextSize, _abort, type) {
    return runPreGeneration(chat, type, 'interceptor');
}

async function runPreGeneration(chat, type, source) {
    // 跳过静默生成（如总结、标题、后台变量生成）与空跑，避免干扰其他插件或浪费请求
    if (disposed || type === 'quiet' || type === 'dryRun' || type === 'impersonate') {
        return;
    }
    stoppedChatId = '';
    const canonical = getSTContext()?.chat;
    const messages = Array.isArray(canonical) ? canonical : Array.isArray(chat) ? chat : [];
    const tail = messages.at(-1);
    const replacingReply = (type === 'swipe' || type === 'regenerate') && tail && !tail.is_user && !tail.is_system;
    const history = replacingReply ? messages.slice(0, -1) : messages;
    const tailKey = computeChatChain(history || []).filter(Boolean).at(-1)?.nodeKey || '';
    generationTailKey = tailKey;
    const chatId = getActiveChatId();
    const key = JSON.stringify([chatId, tailKey, type || 'normal']);
    const previous = preGeneration;
    if (previous?.key === key &&
        (previous.pending || (previous.shareable && !previous.sources.has(source)))) {
        previous.sources.add(source);
        return previous.promise;
    }
    const entry = { key, sources: new Set([source]), pending: true, shareable: false };
    preGeneration = entry;
    entry.promise = Promise.resolve().then(() => {
        if (disposed || preGeneration !== entry || chatId !== getActiveChatId()) return;
        return runtime.handlePreGeneration(history);
    }).then((result) => {
        entry.shareable = result?.ok === true;
        return result;
    }).finally(() => {
        entry.pending = false;
    });
    return entry.promise;
}

globalThis.veilGenerateInterceptor = veilGenerateInterceptor;

// 统一生命周期注册与清理 (P2-03)
let initialized = false;
let disposed = false;
let postGenDebounceTimer = null;
let stoppedChatId = '';
let generationTailKey;
let preGeneration = null;
const disposers = [];
const lifecycleAbort = new AbortController();

async function waitDuringInitialization(ms, ready) {
    const { signal } = lifecycleAbort;
    if (signal.aborted) return;
    let timer;
    let finish;
    const deadline = new Promise((resolve) => {
        finish = resolve;
        timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', finish, { once: true });
    });
    try {
        await (ready ? Promise.race([ready, deadline]) : deadline);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
    }
}

function clearPostGenTimer() {
    clearTimeout(postGenDebounceTimer);
    postGenDebounceTimer = null;
}

function registerEvent(eventSource, eventType, handler) {
    if (typeof eventSource?.on !== 'function' || !eventType) return;
    const unsubscribe = eventSource.on(eventType, handler);
    if (typeof unsubscribe === 'function') {
        disposers.push(unsubscribe);
    } else if (typeof eventSource.removeListener === 'function') {
        disposers.push(() => eventSource.removeListener(eventType, handler));
    } else if (typeof eventSource.off === 'function') {
        disposers.push(() => eventSource.off(eventType, handler));
    }
}

async function bindTTWorldInfoAudit() {
    try {
        const ready = window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__;
        if (ready && typeof ready.then === 'function') {
            await waitDuringInitialization(3000, ready);
        }
        const wiApi = window.__TAURITAVERN__?.api?.worldInfo;
        if (!disposed && typeof wiApi?.subscribeActivations === 'function') {
            const unsub = await wiApi.subscribeActivations((batch) => {
                if (!disposed) return runtime.handleNativeWorldInfoBatch(batch);
            });
            if (typeof unsub === 'function') {
                if (disposed) unsub();
                else disposers.push(unsub);
            }
        }
    } catch (err) {
        console.warn('[Veil-TT] WorldInfo subscription skipped:', err);
    }
}

function registerSlashCommand() {
    const openCallback = () => {
        if (disposed) return '';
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
            await waitDuringInitialization(maxWaitMs, ready);
        }
    } catch {
        // ignore
    }
    const deadline = Date.now() + Math.min(2000, maxWaitMs);
    while (!disposed && !window.__TAURITAVERN__?.api?.extension?.store && Date.now() < deadline) {
        await waitDuringInitialization(80);
    }
}

async function initOnce() {
    if (initialized || disposed) return;
    initialized = true;

    await waitForHostReady(4000);
    if (disposed) return;
    await runtime.loadSettingsAndSecrets();
    if (disposed) return;
    ui.mount();
    registerSlashCommand();

    const ctx = getSTContext();
    const es = ctx?.eventSource;
    const et = ctx?.eventTypes || ctx?.event_types;

    if (es && et) {
        if (et.CHAT_CHANGED) {
            registerEvent(es, et.CHAT_CHANGED, async () => {
                clearPostGenTimer();
                stoppedChatId = '';
                preGeneration = null;
                generationTailKey = undefined;
                const result = await runtime.loadLedgerForChat(getActiveChatId());
                if (!disposed && result.status === 'loaded') await runtime.reloadWorldInfoEntries();
            });
        }
        // 咕咕酒馆 (GuGu Universe) 生成链路不调用 manifest.generate_interceptor，
        // 改由其原生 await 的 MESSAGE_SENT（普通发消息）与 GENERATION_AFTER_COMMANDS（刷卡/重生成）兜底触发生成前反全知！
        if (detectHostPlatform(globalThis) === 'gugu') {
            if (et.MESSAGE_SENT) {
                registerEvent(es, et.MESSAGE_SENT, async () => {
                    if (disposed) return;
                    await runPreGeneration(getSafeChatArray(), 'normal', 'message');
                });
            }
            if (et.GENERATION_AFTER_COMMANDS) {
                registerEvent(es, et.GENERATION_AFTER_COMMANDS, async (type, options) => {
                    if (disposed || options?._dlPreSendGate || options?.dryRun) return;
                    await runPreGeneration(getSafeChatArray(), type || 'normal', 'commands');
                });
            }
        }
        for (const evName of ['MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED']) {
            if (et[evName]) {
                registerEvent(es, et[evName], () => {
                    clearPostGenTimer();
                    preGeneration = null;
                    runtime.handleHistoryStructureChanged(evName);
                });
            }
        }
        if (et.WORLDINFO_ENTRIES_LOADED) {
            registerEvent(es, et.WORLDINFO_ENTRIES_LOADED, runtime.handleNativeWorldInfoCandidates);
        }
        if (et.WORLD_INFO_ACTIVATED) {
            // 原版 SillyTavern 与咕咕酒馆的原生世界书激活泄密审计入口（跳过 Veil 自身发出的批次防自回环）
            registerEvent(es, et.WORLD_INFO_ACTIVATED, (entries) => {
                if (ownWorldInfoBatches.has(entries)) return;
                if (Array.isArray(entries) || Array.isArray(entries?.entries)) {
                    return runtime.handleNativeWorldInfoBatch(entries);
                }
            });
        }
        if (et.MESSAGE_RECEIVED) {
            registerEvent(es, et.MESSAGE_RECEIVED, (messageIndex) => {
                preGeneration = null;
                clearPostGenTimer();
                const chatId = getActiveChatId();
                const chat = getSafeChatArray();
                const index = Number.isInteger(messageIndex) ? messageIndex : chat.length - 1;
                if (stoppedChatId === chatId) {
                    runtime.markStoppedAssistantMessage(index);
                    return;
                }
                if (index !== chat.length - 1) return;
                const nodeKey = computeChatChain(chat)[index]?.nodeKey;
                postGenDebounceTimer = setTimeout(() => {
                    postGenDebounceTimer = null;
                    const live = getSafeChatArray();
                    if (!disposed && chatId === getActiveChatId() && nodeKey &&
                        live.length === index + 1 && computeChatChain(live)[index]?.nodeKey === nodeKey) {
                        runtime.handlePostGeneration();
                    }
                }, 400);
            });
        }
        if (et.GENERATION_STOPPED) {
            registerEvent(es, et.GENERATION_STOPPED, () => {
                clearPostGenTimer();
                preGeneration = null;
                stoppedChatId = getActiveChatId();
                const chat = getSafeChatArray();
                const index = chat.length - 1;
                if (computeChatChain(chat)[index]?.nodeKey !== generationTailKey) runtime.markStoppedAssistantMessage(index);
                runtime.cancelAllInFlightTasks();
            });
        }
    }

    const result = await runtime.loadLedgerForChat(getActiveChatId());
    if (disposed) return;
    if (result.status === 'loaded') await runtime.reloadWorldInfoEntries();
    if (disposed) return;
    if (!et?.WORLD_INFO_ACTIVATED) void bindTTWorldInfoAudit();
    ui.refresh();
    console.info(`[Veil-TT] Initialized successfully (v${VEIL_VERSION}, host=${detectHostPlatform(globalThis)}, store=${store.getStorageBackend()}).`);
}

function disposeVeil() {
    if (disposed) return;
    disposed = true;
    preGeneration = null;
    lifecycleAbort.abort();
    clearPostGenTimer();
    runtime.cancelAllInFlightTasks({ invalidateSession: true });
    ui?.unmount?.();
    while (disposers.length > 0) {
        const fn = disposers.pop();
        try {
            fn();
        } catch {
            // ignore
        }
    }
}

globalThis.__VEIL_DISPOSE__ = disposeVeil;

if (typeof globalThis.jQuery === 'function') {
    globalThis.jQuery(() => {
        if (disposed) return;
        const ctx = getSTContext();
        const et = ctx?.eventTypes || ctx?.event_types;
        if (ctx?.eventSource && et?.APP_READY) {
            registerEvent(ctx.eventSource, et.APP_READY, initOnce);
        }
        const timer = setTimeout(initOnce, 600);
        disposers.push(() => clearTimeout(timer));
    });
} else if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initOnce, { once: true });
        disposers.push(() => document.removeEventListener('DOMContentLoaded', initOnce));
    } else {
        initOnce();
    }
}
