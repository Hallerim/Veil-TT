/**
 * Veil-TT Native World Info Bridge & Sidecar
 *
 * 根因修复：
 *  - P0-I (R42)：敏感词条曾在聊天 A 绑定秘密，切到聊天 B 未绑定时标为 sensitive_unbound 并默认拒绝；
 *  - P1-L (R17/R41)：独立维护 wiProcessedNodeKeys，即使无认知人物也不在重生成时重复推进滞回；
 *  - P1-M (R15/R16)：严守用户预算（不再 Math.max(100) 篡改，支持 maxEntries=0）；指纹覆盖全文并阻断变更后自动放行；
 *                    区分 candidateSelected / requestedNativeActivation / confirmedByHost。
 */

import { shortHash } from './store.js';
import { clampProb, updateHysteresisState } from './probe-engine.js';
import { canActivateSecretWorldInfo, containsPrivateTruth, createPrivateTruthMatcher, listPrivateProjectionFacts, needsCriticAudit } from './knowledge-policy.js';
import { getBelief, sanitizeProjectionText } from './epistemic-engine.js';

/**
 * 计算完整世界书词条指纹（覆盖完整正文与关键触发配置，修复 P1-M 500 字截断漏检）
 */
export function computeWiFingerprint(entry) {
    if (!entry || typeof entry !== 'object') return '';
    const keys = Array.isArray(entry.key) ? entry.key.join(',') : String(entry.key || '');
    const secKeys = Array.isArray(entry.keysecondary) ? entry.keysecondary.join(',') : String(entry.keysecondary || '');
    const comment = String(entry.comment || entry.name || '');
    const content = String(entry.content || '');
    const flags = `${entry.constant ? 1 : 0}|${entry.selective ? 1 : 0}|${entry.disable ? 1 : 0}`;
    return shortHash(`${comment}|${keys}|${secKeys}|${flags}|${content.length}|${content}`);
}

/**
 * 解析某词条在当前聊天下的 Sidecar 配置
 * 若该词条在其他聊天绑定过敏感秘密但当前聊天未绑定，显式返回 bindingState: 'sensitive_unbound' (P0-I / R42)
 */
export function resolveSidecarMetaForChat(rawMeta, chatId = 'default') {
    if (!rawMeta || typeof rawMeta !== 'object') return null;

    const bindings = rawMeta.chatBindings && typeof rawMeta.chatBindings === 'object' ? rawMeta.chatBindings : {};
    const hasExplicitChatBindingRecord = Object.prototype.hasOwnProperty.call(bindings, chatId);
    const chatBinding = hasExplicitChatBindingRecord ? bindings[chatId] : null;
    const anyOtherChatHasSecretBinding = Object.entries(bindings).some(
        ([cid, b]) => cid !== chatId && b && typeof b.linkedFactId === 'string' && b.linkedFactId.trim().length > 0,
    );

    const explicitLinkedFactId = hasExplicitChatBindingRecord
        ? String(chatBinding?.linkedFactId || '')
        : anyOtherChatHasSecretBinding
          ? ''
          : String(rawMeta.linkedFactId || '');

    let bindingState = 'public';
    if (explicitLinkedFactId) {
        bindingState = 'bound';
    } else if (!hasExplicitChatBindingRecord && (anyOtherChatHasSecretBinding || rawMeta.isSensitiveEntry)) {
        // 仅当当前聊天从未做过绑定决策且该词条曾在其他聊天标为敏感时，默认拦截；
        // 若用户已在当前聊天明确保存为“不绑定秘密（公开词条）”，尊重用户明确决定！
        bindingState = 'sensitive_unbound';
    }

    return {
        ...rawMeta,
        bindingState,
        linkedFactId: explicitLinkedFactId,
        requiresTruth: chatBinding?.requiresTruth ?? rawMeta.requiresTruth ?? true,
        audiencePolicy: chatBinding?.audiencePolicy ?? rawMeta.audiencePolicy ?? 'all-present',
    };
}

function getSTFetchHeaders(win = globalThis) {
    try {
        const ctx = win?.SillyTavern?.getContext?.();
        const h = ctx?.getRequestHeaders?.() || {};
        return { 'Content-Type': 'application/json', ...h };
    } catch {
        return { 'Content-Type': 'application/json' };
    }
}

/**
 * 轻量列出当前宿主所有世界书名称（毫秒级，兼容 TauriTavern / 原版 SillyTavern / 咕咕酒馆）：
 *  - 原版 SillyTavern：优先读 ctx.worldNames / ctx.world_names / globalThis.world_names，免去白撞 404；
 *  - TauriTavern & 咕咕酒馆：POST /api/worldinfo/list（支持 [{ file_id, name }] 与 string[]）；
 *  - 兜底：POST /api/settings/get 提取 world_names。
 */
export async function listNativeWorldNames(win = globalThis, options = {}) {
    const fetchImpl = options.fetch ?? win?.fetch?.bind(win);
    const ctx = win?.SillyTavern?.getContext?.() || null;
    const headers = getSTFetchHeaders(win);

    let rawList = [];

    // 1. 优先尝试宿主上下文自带书单（原版 SillyTavern 零网络开销）
    if (Array.isArray(ctx?.worldNames) && ctx.worldNames.length > 0) {
        rawList = ctx.worldNames;
    } else if (Array.isArray(ctx?.world_names) && ctx.world_names.length > 0) {
        rawList = ctx.world_names;
    } else if (Array.isArray(win?.world_names) && win.world_names.length > 0) {
        rawList = win.world_names;
    } else if (typeof ctx?.getWorldInfoNames === 'function') {
        try {
            const names = await ctx.getWorldInfoNames();
            if (Array.isArray(names) && names.length > 0) rawList = names;
        } catch {
            // fallback below
        }
    }

    // 2. TauriTavern / 咕咕酒馆原生接口 POST /api/worldinfo/list
    if (rawList.length === 0 && typeof fetchImpl === 'function') {
        try {
            const listRes = await fetchImpl('/api/worldinfo/list', { method: 'POST', headers, body: '{}' });
            if (listRes.ok) {
                const parsed = await listRes.json();
                if (Array.isArray(parsed)) rawList = parsed;
                else if (Array.isArray(parsed?.worlds)) rawList = parsed.worlds;
                else if (Array.isArray(parsed?.names)) rawList = parsed.names;
            }
        } catch {
            // fallback below
        }
    }

    // 3. 原版 SillyTavern 兜底接口 POST /api/settings/get
    if (rawList.length === 0 && typeof fetchImpl === 'function') {
        try {
            const setRes = await fetchImpl('/api/settings/get', { method: 'POST', headers, body: '{}' });
            if (setRes.ok) {
                const parsed = await setRes.json();
                if (Array.isArray(parsed?.world_names)) rawList = parsed.world_names;
            }
        } catch {
            // ignore
        }
    }

    const names = rawList
        .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item === 'object') return String(item.name || item.file_id || '').trim();
            return '';
        })
        .filter(Boolean);

    return [...new Set(names)];
}

/**
 * 按需加载单本世界书词条（三端通用：优先 ctx.loadWorldInfo，再退 POST /api/worldinfo/get）
 */
export async function loadSingleWorldEntries(worldName, win = globalThis, options = {}) {
    const cleanName = String(worldName || '').trim();
    if (!cleanName) return [];
    const fetchImpl = options.fetch ?? win?.fetch?.bind(win);
    const ctx = win?.SillyTavern?.getContext?.() || null;
    const headers = getSTFetchHeaders(win);

    let book = null;
    if (typeof ctx?.loadWorldInfo === 'function') {
        try {
            book = await ctx.loadWorldInfo(cleanName);
        } catch {
            book = null;
        }
    }
    if (options.signal?.aborted) return [];
    if (!book && typeof fetchImpl === 'function') {
        try {
            const res = await fetchImpl('/api/worldinfo/get', {
                method: 'POST',
                headers,
                body: JSON.stringify({ name: cleanName }),
                signal: options.signal,
            });
            if (res.ok) book = await res.json();
        } catch {
            // ignore
        }
    }

    if (options.signal?.aborted || !book || typeof book !== 'object') return [];
    const rawEntries = book.entries || {};
    const list = Array.isArray(rawEntries) ? rawEntries : Object.values(rawEntries);
    const out = [];
    for (const item of list) {
        if (!item) continue;
        // 保留原生 disable=true 的词条并显式标注 disabled，方便玩家关闭原生关键词触发、交由 Veil 语义条件接管！
        out.push({
            world: cleanName,
            uid: String(item.uid ?? item.id ?? ''),
            comment: String(item.comment || item.name || `Entry #${item.uid}`),
            key: Array.isArray(item.key) ? item.key : [],
            keysecondary: Array.isArray(item.keysecondary) ? item.keysecondary : [],
            constant: Boolean(item.constant),
            selective: Boolean(item.selective),
            disabled: Boolean(item.disable),
            content: String(item.content || ''),
            fingerprint: computeWiFingerprint(item),
        });
    }
    return out;
}

/**
 * 获取当前角色卡绑定与已配置 Sidecar 需要的世界书（按需加载，不扫无关大书！）
 */
export async function loadNativeWorldInfoEntries(win = globalThis, options = {}) {
    const allWorlds = await listNativeWorldNames(win, options);
    if (allWorlds.length === 0) {
        return { available: false, entries: [], worlds: [], loadedWorlds: [] };
    }

    const ctx = win?.SillyTavern?.getContext?.() || null;
    const targetWorlds = new Set();

    // 1. 显式指定的世界书（例如用户选中的、或已配置 Sidecar 的、或原生激活批次涉及的）
    for (const w of options.targetWorlds || []) {
        if (w && allWorlds.includes(w)) targetWorlds.add(w);
    }

    // 2. 当前角色绑定的主世界书 + 附加世界书 (extraBooks / MOD)
    try {
        const ch = ctx?.characters?.[ctx?.characterId];
        const charWorld = ch?.data?.extensions?.world || ch?.extensions?.world;
        if (charWorld && allWorlds.includes(charWorld)) targetWorlds.add(charWorld);

        const extraArr = ch?.data?.extensions?.extra_books || ch?.extensions?.extra_books || [];
        if (Array.isArray(extraArr)) {
            for (const eb of extraArr) {
                if (eb && allWorlds.includes(eb)) targetWorlds.add(eb);
            }
        }

        // 原版 SillyTavern / TT / 咕咕：charLore 里的附加世界书映射
        const charLoreList = ctx?.world_info?.charLore || win?.world_info?.charLore || [];
        if (Array.isArray(charLoreList) && ch) {
            const matched = charLoreList.find(
                (item) => item && (item.name === ch.avatar || item.name === ch.name || item.name === String(ch.avatar || '').replace(/\.[^.]+$/, '')),
            );
            for (const eb of matched?.extraBooks || []) {
                if (eb && allWorlds.includes(eb)) targetWorlds.add(eb);
            }
        }

        // 聊天级绑定世界书
        const chatWorld = ctx?.chatMetadata?.world_info || ctx?.chat_metadata?.world_info;
        if (typeof chatWorld === 'string' && allWorlds.includes(chatWorld)) {
            targetWorlds.add(chatWorld);
        } else if (Array.isArray(chatWorld)) {
            for (const cw of chatWorld) {
                if (cw && allWorlds.includes(cw)) targetWorlds.add(cw);
            }
        }

        // 全局启用的世界书（MOD 扩展最常用的挂载方式）
        const globalCandidates = [
            ...(Array.isArray(ctx?.selected_global_lore) ? ctx.selected_global_lore : []),
            ...(Array.isArray(ctx?.world_info?.globalSelect) ? ctx.world_info.globalSelect : []),
            ...(Array.isArray(win?.selected_world_info) ? win.selected_world_info : []),
        ];
        for (const gw of globalCandidates) {
            if (gw && allWorlds.includes(gw)) targetWorlds.add(gw);
        }

        // TavernHelper / 酒馆助手 API 兼容（可一次性拿到主书 + additional MOD 书 + 全局书）
        const th = win?.TavernHelper;
        if (th && typeof th.getCharWorldbookNames === 'function') {
            const cwNames = th.getCharWorldbookNames('current');
            if (cwNames?.primary && allWorlds.includes(cwNames.primary)) targetWorlds.add(cwNames.primary);
            for (const addW of cwNames?.additional || []) {
                if (addW && allWorlds.includes(addW)) targetWorlds.add(addW);
            }
        }
        if (th && typeof th.getGlobalWorldbookNames === 'function') {
            const gList = th.getGlobalWorldbookNames();
            if (Array.isArray(gList)) {
                for (const gw of gList) {
                    if (gw && allWorlds.includes(gw)) targetWorlds.add(gw);
                }
            }
        }
    } catch {
        // ignore
    }

    const entries = [];
    const loadedWorlds = [];
    for (const worldName of [...targetWorlds].slice(0, 16)) {
        const list = await loadSingleWorldEntries(worldName, win, options);
        entries.push(...list);
        loadedWorlds.push(worldName);
    }

    return { available: true, entries, worlds: allWorlds, loadedWorlds };
}

/**
 * 将通过认知门控与预算的语义补充世界书词条拼装为干净注入块
 */
export function buildWorldInfoAugmentPrompt(selectedEntries = []) {
    if (!Array.isArray(selectedEntries) || selectedEntries.length === 0) return '';
    const parts = selectedEntries
        .filter((e) => e && String(e.content || '').trim())
        .map((e) => `【${sanitizeProjectionText(e.comment || e.uid || '设定')}】\n${sanitizeProjectionText(e.content).trim()}`);
    if (parts.length === 0) return '';
    return ['<VEIL_WORLD_INFO_AUGMENT>', ...parts, '</VEIL_WORLD_INFO_AUGMENT>'].join('\n');
}

export function buildWorldInfoSemanticProbes(entries = [], sidecarMap = {}, options = {}) {
    const questions = {};
    const probeMap = {};
    const maxProbes = Number(options.maxProbes) || 12;
    const chatId = options.chatId || 'default';
    const archivedIds = new Set((options.ledger?.facts || []).filter((fact) => fact.archived).map((fact) => fact.id));
    let count = 0;

    for (const entry of entries) {
        if (count >= maxProbes) break;
        const entryKey = `${entry.world}::${entry.uid}`;
        const meta = resolveSidecarMetaForChat(sidecarMap[entryKey], chatId);
        if (!meta || !meta.enabled || !meta.instructions || archivedIds.has(meta.linkedFactId)) continue;

        const qId = `wi_${shortHash(entryKey)}`;
        questions[qId] = {
            type: 'noul',
            instructions: `判断当前场景是否应该激活世界书词条「${entry.comment}」：${meta.instructions}`,
            criteria: {
                true_description: meta.trueDescription || `当前对话真实涉及「${entry.comment}」所描述的场景或条件。`,
                false_description: meta.falseDescription || `当前仅是无关提及、回忆或尚未满足「${entry.comment}」的触发条件。`,
            },
        };
        probeMap[qId] = {
            entryKey,
            entry,
            meta,
            staleFingerprint: Boolean(meta.sourceFingerprint && entry.fingerprint && meta.sourceFingerprint !== entry.fingerprint),
        };
        count += 1;
    }

    return { questions, probeMap };
}

/**
 * 评估 Sidecar 世界书激活：
 * - 独立滞回幂等集合 (wiProcessedNodes) 不依赖认知账本是否生成探针 (P1-L / R17 / R41)；
 * - 严守预算与 maxEntries=0 (P1-M / R15)；
 * - 敏感词条跨聊天未绑定或指纹过期默认阻断 (P0-I / P1-M / R42)。
 */
export function evaluateWorldInfoProbes({
    answers = {},
    probeMap = {},
    hysteresisStore = {},
    wiProcessedNodes = null,
    nodeKey = '',
    ledger = null,
    settings = {},
    shadowMode = false,
}) {
    const alreadyProcessed = Boolean(nodeKey && wiProcessedNodes && wiProcessedNodes.has(nodeKey));
    const evaluations = [];
    const candidates = [];
    const privateFacts = listPrivateProjectionFacts(ledger);
    const hasPrivateTruth = createPrivateTruthMatcher(privateFacts);

    for (const [qId, info] of Object.entries(probeMap)) {
        const rawP = answers?.[qId]?.noul;
        const p = typeof rawP === 'number' && Number.isFinite(rawP) ? clampProb(rawP) : 0;

        let nextHys = hysteresisStore[info.entryKey] || { active: false, belowCount: 0, lastProb: p, transition: 'idempotent_cached' };
        if (!alreadyProcessed) {
            nextHys = updateHysteresisState(hysteresisStore[info.entryKey], p, {
                enterThreshold: info.meta.enterThreshold ?? settings.enterThreshold ?? 0.80,
                exitThreshold: info.meta.exitThreshold ?? settings.exitThreshold ?? 0.45,
                exitConsecutiveTurns: settings.exitConsecutiveTurns ?? 2,
            });
            hysteresisStore[info.entryKey] = nextHys;
        }

        const effectiveMeta = { ...info.meta, staleFingerprint: info.staleFingerprint };
        let gate = canActivateSecretWorldInfo(effectiveMeta, ledger);
        if (nextHys.active && gate.allowed) {
            const payload = `${info.entry.comment || ''}\n${info.entry.content}`;
            const covered = privateFacts.find((fact) => fact.id === effectiveMeta.linkedFactId);
            const leaksUnbound = covered ? containsPrivateTruth(payload, privateFacts.filter((fact) => fact !== covered)) : hasPrivateTruth(payload);
            if (leaksUnbound) {
                gate = { allowed: false, reason: 'unbound_sensitive_content' };
            } else if (covered && !effectiveMeta.requiresTruth && containsPrivateTruth(payload, [covered])) {
                gate = canActivateSecretWorldInfo({ ...effectiveMeta, requiresTruth: true }, ledger);
            }
        }

        const active = nextHys.active && gate.allowed;
        const blockedByEpistemic = nextHys.active && !gate.allowed;

        const evalItem = {
            entryKey: info.entryKey,
            world: info.entry.world,
            uid: info.entry.uid,
            comment: info.entry.comment,
            probability: Number(p.toFixed(4)),
            active,
            shadowMatch: shadowMode && active,
            candidateSelected: false,
            requestedNativeActivation: false,
            confirmedByHost: false,
            injected: false,
            transition: alreadyProcessed ? 'idempotent_cached' : nextHys.transition,
            blockedByEpistemic,
            gateReason: gate.reason,
            staleFingerprint: info.staleFingerprint,
            contentLen: info.entry.content.length,
        };
        evaluations.push(evalItem);

        if (active) {
            candidates.push({ entry: info.entry, evalItem, probability: p });
        }
    }

    if (nodeKey && wiProcessedNodes && Object.keys(probeMap).length > 0) {
        wiProcessedNodes.add(nodeKey);
        if (wiProcessedNodes.size > 500) {
            const first = wiProcessedNodes.values().next().value;
            wiProcessedNodes.delete(first);
        }
    }

    // 严格遵守用户预算（支持 0 表示禁止注入，不再用 Math.max(100) 覆盖用户设置！）(P1-M / R15)
    const rawMaxEntries = settings.maxWiInjectEntries;
    const maxEntries = rawMaxEntries === 0 || rawMaxEntries === '0' ? 0 : Math.max(0, Number(rawMaxEntries) || 3);
    const rawMaxChars = settings.maxWiInjectChars;
    const maxChars = rawMaxChars === 0 || rawMaxChars === '0' ? 0 : Math.max(0, Number(rawMaxChars) || 2400);

    candidates.sort((a, b) => b.probability - a.probability);
    const selectedEntries = [];
    let usedChars = 0;

    for (const c of candidates) {
        if (selectedEntries.length >= maxEntries) {
            c.evalItem.gateReason = 'budget_entries_exceeded';
            continue;
        }
        const len = c.entry.content.length;
        if (usedChars + len > maxChars) {
            c.evalItem.gateReason = 'budget_chars_exceeded';
            continue;
        }
        usedChars += len;
        c.evalItem.candidateSelected = true;
        if (!shadowMode) {
            selectedEntries.push(c.entry);
        }
    }

    return {
        evaluations,
        selectedEntries,
        usedChars,
        shadowMode,
    };
}

const WI_STOP_TOKENS = new Set([
    '已经', '正在', '曾经', '并且', '但是', '不过', '因为', '所以', '如果', '其实', '确实', '亲自', '暗中', '悄悄', '偷偷', '私下', '没有', '不是', '不能', '不会', '自己', '他们', '她们', '我们', '你们', '那个', '这个', '一个', '一些', '事情', '真相', '秘密',
]);

function extractFactCoreTokens(text) {
    const clean = String(text || '')
        .replace(/[“”"‘’'《》「」『』（）()【】\[\]，,。！？!?：:；;\s]+/g, ' ')
        .trim();
    if (clean.length < 2) return [];
    const tokens = new Set();
    // 提取英文词（长度 >= 3）
    for (const m of clean.matchAll(/[A-Za-z][A-Za-z0-9_-]{2,}/g)) {
        tokens.add(m[0].toLowerCase());
    }
    // 按常见汉语虚词先切开实词片段，再做滑动 2-gram，避免步进 2 把“毒酒/国王”切散
    const splitByFunc = clean.replace(/[的了是在并把被将向对与和给让说称道已曾为于着过这那之其]/g, ' ');
    for (const m of splitByFunc.matchAll(/[一-龥]{2,}/g)) {
        const seg = m[0];
        if (seg.length === 2) {
            if (!WI_STOP_TOKENS.has(seg)) tokens.add(seg);
            continue;
        }
        for (let i = 0; i <= seg.length - 2; i += 1) {
            const bi = seg.slice(i, i + 2);
            if (!WI_STOP_TOKENS.has(bi)) tokens.add(bi);
        }
    }
    return [...tokens];
}

function normalizeSpoilerText(value) {
    return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, ' ').trim();
}

function indexSpoilerText(values) {
    const texts = values.map(normalizeSpoilerText).filter(Boolean);
    const words = new Set();
    const hanPairs = new Set();
    for (const text of texts) {
        for (const word of text.matchAll(/[\p{Script=Latin}\p{N}_-]+/gu)) words.add(word[0]);
        for (const run of text.matchAll(/\p{Script=Han}{2,}/gu)) {
            const chars = Array.from(run[0]);
            for (let i = 1; i < chars.length; i++) hanPairs.add(chars[i - 1] + chars[i]);
        }
    }
    return (term) => {
        if (/^\p{Script=Latin}[\p{Script=Latin}\p{N}_-]*$/u.test(term)) return words.has(term);
        if (/^\p{Script=Han}{2}$/u.test(term)) return hanPairs.has(term);
        if (!term) return false;
        if (!/[\p{Script=Latin}\p{N}_]/u.test(term)) return texts.some((text) => text.includes(term));
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`(?<![\\p{Script=Latin}\\p{N}_-])${escaped}(?![\\p{Script=Latin}\\p{N}_-])`, 'u');
        return texts.some((text) => pattern.test(text));
    };
}

function spoilerProfile(fact) {
    return {
        fact,
        title: normalizeSpoilerText(fact.title),
        truth: normalizeSpoilerText(fact.truth),
        core: extractFactCoreTokens(normalizeSpoilerText(fact.summary || fact.truth)),
        truthCore: extractFactCoreTokens(normalizeSpoilerText(fact.truth)),
        entities: [...new Set(Array.isArray(fact.entities) ? fact.entities.map(normalizeSpoilerText).filter((x) => x.length >= 2) : [])],
    };
}

function doesContentRevealFact(contains, profile) {
    if (profile.truth.length >= 2 && contains(profile.truth)) return true;
    const hits = profile.truthCore.filter(contains).length;
    return hits >= 2 && hits / profile.truthCore.length >= 0.4;
}

function privateSpoilerProfiles(facts) {
    return facts.filter((fact) => fact && fact.sensitivity !== 'public' && fact.truth && !fact.archived).map(spoilerProfile);
}

export function createWorldInfoSpoilerMatcher(facts) {
    const profiles = privateSpoilerProfiles(facts);
    return (entry) => {
        if (!profiles.length) return false;
        const keys = Array.isArray(entry.key) ? entry.key : [];
        const secondary = Array.isArray(entry.keysecondary) ? entry.keysecondary : [];
        const contains = indexSpoilerText([entry.content, entry.comment, ...keys, ...secondary]);
        return profiles.some((profile) => worldInfoRiskScore(contains, profile) > 0);
    };
}

export function filterNativeWorldInfoForMainPrompt(lore, ledger, sidecarMap = {}, chatId = 'default') {
    const privateFacts = listPrivateProjectionFacts(ledger);
    const privateIds = new Set(privateFacts.map((fact) => fact.id));
    const hasPrivateTruth = createPrivateTruthMatcher(privateFacts);
    const hasSpoiler = createWorldInfoSpoilerMatcher(privateFacts);
    let removed = 0;
    for (const source of ['globalLore', 'characterLore', 'chatLore', 'personaLore']) {
        const entries = lore?.[source];
        if (!Array.isArray(entries)) continue;
        // 宿主在事件返回后读取同一批数组。仅移除本次候选，保留原词条对象和存档。
        let kept = 0;
        for (let index = 0; index < entries.length; index++) {
            const entry = entries[index];
            const key = entry && String(entry.world || '') + '::' + String(entry.uid ?? '');
            const meta = key && resolveSidecarMetaForChat(sidecarMap[key], chatId);
            const blockedBinding = meta?.bindingState === 'sensitive_unbound' ||
                (meta?.linkedFactId && privateIds.has(meta.linkedFactId) && meta.requiresTruth) ||
                (meta?.linkedFactId && meta.sourceFingerprint && meta.sourceFingerprint !== computeWiFingerprint(entry));
            if (blockedBinding || (entry?.content && (hasPrivateTruth(entry.content) || hasSpoiler({ content: entry.content })))) continue;
            if (kept !== index) entries[kept] = entry;
            kept++;
        }
        if (kept < entries.length) {
            removed += entries.length - kept;
            entries.length = kept;
        }
    }
    return removed;
}

function worldInfoRiskScore(contains, profile) {
    const { title, core, entities } = profile;
    const titleHit = title.length >= (/^\p{Script=Han}+$/u.test(title) ? 2 : 4) &&
        !WI_STOP_TOKENS.has(title) && contains(title);
    const truthHit = doesContentRevealFact(contains, profile);
    const coreHits = core.filter(contains).length;
    const overlap = coreHits / Math.max(1, core.length);
    const entityHits = entities.filter(contains).length;
    if (!truthHit && !(coreHits >= 2 && overlap >= 0.40) &&
        !(titleHit && (coreHits >= 1 || entityHits >= 1)) && entityHits < 2) return 0;
    return (truthHit ? 4 : 0) + (titleHit ? 2 : 0) + overlap + Math.min(entityHits, 3) * 0.5;
}

export function scanWorldInfoSpoilerRisks(entries = [], facts = [], sidecarMap = {}, chatId = 'default') {
    const profiles = privateSpoilerProfiles(facts);
    if (!profiles.length) return [];
    const risks = [];
    for (const entry of entries) {
        if (!entry) continue;
        const key = `${entry.world}::${entry.uid}`;
        const meta = resolveSidecarMetaForChat(sidecarMap[key], chatId);
        if (meta?.bindingState === 'sensitive_unbound') continue;
        const keys = Array.isArray(entry.key) ? entry.key : [];
        const secondary = Array.isArray(entry.keysecondary) ? entry.keysecondary : [];
        const contains = indexSpoilerText([entry.content, entry.comment, ...keys, ...secondary]);
        let best = null;
        for (const profile of profiles) {
            const { fact } = profile;
            if (meta?.linkedFactId === fact.id && (!meta.sourceFingerprint ||
                meta.sourceFingerprint === (entry.fingerprint || computeWiFingerprint(entry)))) continue;
            const score = worldInfoRiskScore(contains, profile);
            if (!score) continue;
            if (!best || score > best.score) best = { key, world: entry.world, label: entry.comment || entry.uid, factId: fact.id, factTitle: fact.title, score };
        }
        if (best) risks.push(best);
    }
    return risks.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).slice(0, 10);
}

/**
 * 审计原生世界书实际激活批次是否存在泄密风险（兼容 TT / 原版 ST / 咕咕酒馆）
 * 支持显式绑定命中 + 关键词重叠防换词漏检，并自动从 loadedEntries 补齐正文！
 */
export function auditNativeWorldInfoActivation(activationBatch, ledger, sidecarMap = {}, chatId = 'default', loadedEntries = []) {
    const warnings = [];
    const entries = Array.isArray(activationBatch?.entries)
        ? activationBatch.entries
        : Array.isArray(activationBatch)
          ? activationBatch
          : [];

    const presentChars = (ledger?.characters || []).filter((c) => !c.isPlayer && c.present);
    if (entries.length === 0 || presentChars.length === 0) {
        return { warnings, checkedEntries: entries.length, timestamp: Date.now() };
    }

    const profiles = (ledger?.facts || []).filter((fact) => fact && !fact.archived && fact.sensitivity !== 'public').map(spoilerProfile);
    if (!profiles.length) return { warnings, checkedEntries: entries.length, timestamp: Date.now() };
    const unauthorizedByFact = new Map();
    const loadedMap = new Map();
    for (const le of loadedEntries || []) {
        if (le) loadedMap.set(`${le.world}::${le.uid}`, le);
    }

    for (const item of entries) {
        if (!item || typeof item !== 'object') continue;
        const worldName = String(item.world || item.worldName || '');
        const uid = String(item.uid ?? item.id ?? '');
        const entryKey = `${worldName}::${uid}`;
        const loaded = loadedMap.get(entryKey);
        const content = String(item.content || loaded?.content || '');
        const displayTitle = String(item.displayName || item.comment || item.name || loaded?.comment || `UID ${uid}`);
        const meta = resolveSidecarMetaForChat(sidecarMap[entryKey], chatId);

        const contains = indexSpoilerText([content]);
        for (const profile of profiles) {
            const { fact } = profile;
            const linked = meta?.linkedFactId && meta.linkedFactId === fact.id;
            if (!linked && !doesContentRevealFact(contains, profile)) continue;

            if (!unauthorizedByFact.has(fact.id)) {
                const blocked = presentChars.flatMap((ch) => {
                    const belief = getBelief(ledger, ch.id, fact.id);
                    return needsCriticAudit(fact, belief) ? [{ name: ch.name, awareness: belief.awareness }] : [];
                });
                unauthorizedByFact.set(fact.id, blocked);
            }
            const unauthorized = unauthorizedByFact.get(fact.id);
            if (unauthorized.length > 0) {
                const blockedDetails = unauthorized.map((ch) => `${ch.name}(${ch.awareness},未获真相)`);
                warnings.push({
                    world: worldName,
                    uid,
                    comment: displayTitle,
                    factId: fact.id,
                    factTitle: fact.title,
                    factPublicLabel: fact.publicLabel || '某件未公开内幕',
                    unauthorizedNames: unauthorized.map((u) => u.name),
                    reason: `词条包含秘密「${fact.title}」，但当前在场的 ${blockedDetails.join('、')} 尚未掌握完整真相。`,
                });
            }
        }
    }

    return { warnings, checkedEntries: entries.length, timestamp: Date.now() };
}

export async function openWorldInfoEntryInTT(world, uid, win = globalThis) {
    const wiApi = win?.__TAURITAVERN__?.api?.worldInfo;
    if (wiApi && typeof wiApi.openEntry === 'function') {
        await wiApi.openEntry({ world, uid });
        return true;
    }
    return false;
}
