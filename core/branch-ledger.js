/**
 * Veil-TT Event-Sourced Branch Ledger
 *
 * 根因解决：
 *  - P0-D (R30/R31/R32)：引入父链哈希与有效因果前驱，编辑历史父消息自动失效后续增量，
 *    删除前置无关消息保留合法认知，连续同文消息靠宿主身份/位置锚点绝不张冠李戴；
 *  - P0-E (R33)：空增量绝不进入 nodeDeltas 挤占容量；有效增量超上限时先折叠进 checkpoint，绝不静默丢真相；
 *  - P1-G (R34)：区分「开局基线 initialBeliefs」与「当前回合人工纠偏/锁定 manualOverrides」；
 *  - P1-H：活跃分支 historyLog 由有效节点实时派生；支持节点消费状态机。
 */

import { shortHash } from './store.js';
import { cleanMessageText } from './context-framer.js';
import { normalizeBelief, normalizeFact, preferMergedBelief } from './knowledge-policy.js';

export const NODE_STATUS = {
    PENDING: 'pending',
    REVIEWING: 'reviewing',
    COMMITTED: 'committed',
    BLOCKED_CRITIC: 'blocked_critic',
    INCONCLUSIVE_PENDING: 'inconclusive_pending',
    SKIPPED_ERROR: 'skipped_error',
};

/**
 * 提取单条消息的内容指纹与可选宿主稳定身份
 */
export function getMessageContentFingerprint(msg) {
    const swipeId = Number(msg?.swipe_id || 0);
    // 旧账本使用原清洗规则生成节点键，语境解析升级时保留这些键。
    const cleaned = cleanMessageText(msg?.mes ?? msg?.content ?? '', true);
    return shortHash(`${msg?.is_user ? 'U' : 'A'}|${msg?.name || ''}|s${swipeId}|${cleaned}`);
}

export function getMessageHostUid(msg) {
    if (!msg || typeof msg !== 'object') return '';
    const candidate = msg.id ?? msg.mes_id ?? msg.message_id ?? msg.uuid ?? msg.send_date ?? msg.extra?.veil_uid;
    return candidate !== undefined && candidate !== null && String(candidate).trim() !== '' ? String(candidate).trim() : '';
}

/**
 * 构建带父链关系的稳定节点键（遍历 chatArr 计算整条前缀链）
 */
export function computeChatChain(chatArr = []) {
    const nodes = [];
    let rawChainHash = 'ROOT';
    const seenContentCounts = new Map();

    for (let i = 0; i < chatArr.length; i++) {
        const msg = chatArr[i];
        if (!msg || msg.is_system) {
            nodes.push(null);
            continue;
        }
        const contentFp = getMessageContentFingerprint(msg);
        const hostUid = getMessageHostUid(msg);
        const occ = seenContentCounts.get(contentFp) || 0;
        seenContentCounts.set(contentFp, occ + 1);

        const swipeId = Number(msg.swipe_id || 0);
        const parentRawHash = rawChainHash;
        const chainKey = shortHash(`${parentRawHash}|${hostUid || `o${occ}`}|${contentFp}`);
        rawChainHash = chainKey;

        nodes.push({
            index: i,
            swipeId,
            isUser: Boolean(msg.is_user),
            contentFp,
            hostUid,
            occurrence: occ,
            parentRawHash,
            chainKey,
            nodeKey: `n_${chainKey}`,
        });
    }

    return nodes;
}

/**
 * 快捷获取某条消息在当前 chat 中的稳定节点键
 */
export function makeMessageNodeKey(msg, index, chatArr = null) {
    if (Array.isArray(chatArr) && index >= 0 && index < chatArr.length) {
        const chain = computeChatChain(chatArr);
        if (chain[index]?.nodeKey) return chain[index].nodeKey;
    }
    const contentFp = getMessageContentFingerprint(msg);
    const hostUid = getMessageHostUid(msg);
    const swipeId = Number(msg?.swipe_id || 0);
    return `m${index}_s${swipeId}_${hostUid ? shortHash(hostUid) + '_' : ''}${contentFp}`;
}

export function createEmptyBranchLedger(chatId = 'default') {
    return {
        schemaVersion: 3,
        chatId,
        revision: 1,
        characters: [],            // [{ id, name, aliases, isPlayer, present, initialPresent, autoDiscovered? }]
        facts: [],                 // 手动秘密 + 当前活跃分支派生的自动秘密
        manualFacts: [],           // 用户显式创建的秘密基线（与分支级 autoFacts 彻底分离）
        ignoredCharacterNames: [], // 用户手动删掉过的自动角色名黑名单
        autoRejectedNames: [],     // 语义门禁已确认非 NPC 的噪声词缓存（如书名/招式/动作词），免重复消耗探针
        ignoredFactIds: [],        // 用户手动删掉过的自动秘密 ID 黑名单
        initialBeliefs: {},
        manualOverrides: {},
        manualPresenceOverrides: {},
        checkpoint: null,
        beliefs: {},
        nodeDeltas: {},            // 有效增量 { [nodeKey]: { ..., addedFacts?, presenceUpdates, beliefUpdates } }
        nodeStatus: {},
        processedKeys: {},
        historyLog: [],
    };
}

/**
 * 兼容迁移 v0.1 / v0.2 账本到 v0.2.1 (schemaVersion: 3)
 */
export function migrateLedgerToV2(raw, chatId = 'default') {
    if (!raw || typeof raw !== 'object') return createEmptyBranchLedger(chatId);
    const base = createEmptyBranchLedger(raw.chatId || chatId);
    base.revision = Number(raw.revision || 1);
    if (Array.isArray(raw.autoRetryKeys)) base.autoRetryKeys = raw.autoRetryKeys.filter((key) => typeof key === 'string');
    base.characters = (Array.isArray(raw.characters) ? raw.characters : []).map((c) => ({
        id: String(c.id),
        name: String(c.name || c.id),
        aliases: Array.isArray(c.aliases) ? c.aliases.map(String) : [],
        ...(Array.isArray(c.mergedAliases) ? { mergedAliases: c.mergedAliases.map(String) } : {}),
        isPlayer: Boolean(c.isPlayer),
        present: Boolean(c.present),
        initialPresent: c.initialPresent !== undefined ? Boolean(c.initialPresent) : Boolean(c.present),
        autoDiscovered: Boolean(c.autoDiscovered),
        discoveredByMvu: Boolean(c.discoveredByMvu),
        presenceVerified: c.presenceVerified !== undefined ? Boolean(c.presenceVerified) : !c.autoDiscovered,
        lastActiveTurn: Number(c.lastActiveTurn || 0),
    }));
    const rawManualFacts = Array.isArray(raw.manualFacts)
        ? raw.manualFacts
        : (Array.isArray(raw.facts) ? raw.facts : []).filter((f) => !f?.autoDiscovered);
    base.manualFacts = rawManualFacts.map((f) => ({ ...normalizeFact(f), autoDiscovered: false }));
    base.facts = structuredClone(base.manualFacts);
    base.ignoredCharacterNames = Array.isArray(raw.ignoredCharacterNames) ? raw.ignoredCharacterNames.map(String) : [];
    base.autoRejectedNames = Array.isArray(raw.autoRejectedNames) ? raw.autoRejectedNames.map(String) : [];
    base.ignoredFactIds = Array.isArray(raw.ignoredFactIds) ? raw.ignoredFactIds.map(String) : [];

    const srcInitial = raw.schemaVersion >= 2 && raw.initialBeliefs ? raw.initialBeliefs : raw.beliefs || {};
    for (const [k, v] of Object.entries(srcInitial)) {
        const nb = normalizeBelief(v);
        // 保守迁移 v0.1 旧档：绝不凭最高线索下标自动授予 knowsTruth=true，仅在单级秘密且原为 known 时标记待复核
        if (!raw.schemaVersion || raw.schemaVersion < 2) {
            const fid = k.split('::')[1];
            const fact = base.facts.find((f) => f.id === fid);
            if (nb.awareness === 'known' && !nb.knowsTruth) {
                if (fact && fact.clues.length === 0) {
                    nb.knowsTruth = true;
                    nb.migrationNeedsReview = true;
                } else {
                    nb.knowsTruth = false;
                    nb.migrationNeedsReview = true;
                }
            }
        }
        base.initialBeliefs[k] = nb;
    }

    if (raw.manualOverrides && typeof raw.manualOverrides === 'object') {
        for (const [k, ov] of Object.entries(raw.manualOverrides)) {
            if (ov?.belief) {
                base.manualOverrides[k] = {
                    belief: normalizeBelief(ov.belief),
                    locked: Boolean(ov.locked ?? ov.belief.locked),
                    appliedAtChainKey: String(ov.appliedAtChainKey || ''),
                    updatedAt: Number(ov.updatedAt || Date.now()),
                };
            }
        }
    }

    if (raw.manualPresenceOverrides && typeof raw.manualPresenceOverrides === 'object') {
        base.manualPresenceOverrides = structuredClone(raw.manualPresenceOverrides);
    }

    if (raw.checkpoint && typeof raw.checkpoint === 'object') {
        base.checkpoint = structuredClone(raw.checkpoint);
    }

    base.beliefs = structuredClone(base.initialBeliefs);

    if (raw.schemaVersion >= 2 && raw.nodeDeltas && typeof raw.nodeDeltas === 'object') {
        base.nodeDeltas = structuredClone(raw.nodeDeltas);
    }
    if (raw.nodeStatus && typeof raw.nodeStatus === 'object') {
        base.nodeStatus = structuredClone(raw.nodeStatus);
    }
    if (raw.schemaVersion >= 2 && raw.processedKeys && typeof raw.processedKeys === 'object') {
        base.processedKeys = { ...raw.processedKeys };
    }
    if (Array.isArray(raw.historyLog)) {
        base.historyLog = raw.historyLog.slice(0, 60);
    }
    return base;
}

function deltaHasStateEffect(delta) {
    if (!delta || typeof delta !== 'object') return false;
    const hasBeliefs = delta.beliefUpdates && Object.keys(delta.beliefUpdates).length > 0;
    const hasPresence = delta.presenceUpdates && Object.keys(delta.presenceUpdates).length > 0;
    const hasAddedFacts = Array.isArray(delta.addedFacts) && delta.addedFacts.length > 0;
    return Boolean(hasBeliefs || hasPresence || hasAddedFacts);
}

/**
 * 重放当前 chat 数组，重建精确的 beliefs、character.present 与活跃分支 historyLog
 * 规则：
 * 1) 优先按带父链的精确 nodeKey (`n_${chainKey}`) 匹配；
 * 2) 当某条前置无关消息被删除导致 rawChainHash 变化时，允许在满足严格条件时重锚定：
 *    - 候选增量具有相同 contentFp 且（若有 hostUid 则 hostUid 一致，无 hostUid 则不存在同文冲突）；
 *    - 该候选增量记录的 effectiveParentKey 与当前活跃因果链一致（编辑过有效果的父消息或删掉有效果的父消息都会导致 effectiveParentKey 不匹配，从而自动使后续增量失效！）；
 * 3) 在重放完成后，应用 manualOverrides / manualPresenceOverrides，确保人工纠偏与锁定绝不被旧增量静默撤销。
 */
export function materializeLedgerState(ledger, chatArr = [], options = {}) {
    const upTo = Number.isFinite(Number(options.upToExclusiveIndex))
        ? Math.min(chatArr.length, Math.max(0, Number(options.upToExclusiveIndex)))
        : chatArr.length;

    const slicedChat = chatArr.slice(0, upTo);
    const chainNodes = computeChatChain(slicedChat);

    const beliefs = {};
    for (const [k, v] of Object.entries(ledger.initialBeliefs || {})) {
        beliefs[k] = normalizeBelief(v);
    }

    const presentMap = {};
    const verifiedPresenceSet = new Set();
    const validCharIds = new Set((ledger.characters || []).map((c) => c.id));
    for (const c of ledger.characters || []) {
        presentMap[c.id] = c.initialPresent !== undefined ? Boolean(c.initialPresent) : Boolean(c.present);
        if (!c.autoDiscovered) verifiedPresenceSet.add(c.id);
    }

    // 检查是否存在匹配的检查点前缀（用于超长 400+ 有效增量折叠后无损续播，含已折叠的自动秘密 autoFacts！）
    let startIdx = 0;
    let effectiveParentKey = 'ROOT';
    let checkpointBroken = false;
    const ignoredFactSet = new Set(ledger.ignoredFactIds || []);
    const baseManualFacts = Array.isArray(ledger.manualFacts)
        ? ledger.manualFacts
        : (ledger.facts || []).filter((f) => !f?.autoDiscovered);
    const activeFactsMap = new Map();
    for (const f of baseManualFacts) {
        const nf = normalizeFact(f);
        nf.autoDiscovered = false;
        activeFactsMap.set(nf.id, nf);
    }
    const autoFactOrder = [];
    const protectedOriginsByNode = new Map();

    if (ledger.checkpoint?.chainKey) {
        const cpPos = chainNodes.findIndex((n) => n && n.chainKey === ledger.checkpoint.chainKey);
        if (cpPos >= 0) {
            for (const f of ledger.checkpoint.autoFacts || []) {
                if (!f?.id || ignoredFactSet.has(f.id) || (activeFactsMap.has(f.id) && !activeFactsMap.get(f.id).autoDiscovered)) continue;
                const nf = normalizeFact(f);
                nf.autoDiscovered = true;
                nf.covert = Boolean(f.covert);
                nf.originNodeKey = f.originNodeKey || '';
                nf.originScene = f.originScene || 'main';
                if (!autoFactOrder.includes(nf.id) && !nf.archived && !nf.pinned) autoFactOrder.push(nf.id);
                activeFactsMap.set(nf.id, nf);
            }
            for (const [k, v] of Object.entries(ledger.checkpoint.beliefs || {})) {
                beliefs[k] = normalizeBelief(v);
            }
            for (const [cid, pres] of Object.entries(ledger.checkpoint.presentMap || {})) {
                if (!validCharIds.has(cid)) continue;
                if (!Array.isArray(ledger.checkpoint.verifiedPresenceIds) && presentMap[cid] !== Boolean(pres)) {
                    verifiedPresenceSet.add(cid);
                }
                presentMap[cid] = Boolean(pres);
            }
            for (const cid of ledger.checkpoint.verifiedPresenceIds || []) {
                if (validCharIds.has(cid)) verifiedPresenceSet.add(cid);
            }
            startIdx = cpPos + 1;
            effectiveParentKey = ledger.checkpoint.effectiveParentKey || ledger.checkpoint.chainKey;
        } else {
            checkpointBroken = true;
            // 检查点后半段已经分叉时，仅在原始消息仍位于共同前缀内恢复置顶或归档的秘密。
            for (const fact of ledger.checkpoint.autoFacts || []) {
                if ((!fact.pinned && !fact.archived) || ignoredFactSet.has(fact.id) || !fact.originNodeKey) continue;
                const atOrigin = protectedOriginsByNode.get(fact.originNodeKey) || [];
                atOrigin.push(fact);
                protectedOriginsByNode.set(fact.originNodeKey, atOrigin);
            }
        }
    }

    const deltaKeys = new Map(Object.entries(ledger.nodeDeltas || {}).filter(([, delta]) => delta).map(([key, delta]) => [delta, key]));
    const allDeltas = [...deltaKeys.keys()];

    // 整理按时间节点生效的人工纠偏（未锁定纠偏只在对应节点位置生效，不阻塞后续新回合学习；已锁定纠偏全程保护）
    const rootBeliefOverrides = [];
    const positionalBeliefOverrides = new Map(); // chainKey -> [{ bKey, belief }]
    const lockedBeliefOverrides = [];

    for (const [bKey, ov] of Object.entries(ledger.manualOverrides || {})) {
        const [cid] = bKey.split('::');
        if (!validCharIds.has(cid) || !ov?.belief) continue;
        const isLocked = Boolean(ov.locked ?? ov.belief.locked);
        const norm = normalizeBelief({ ...ov.belief, locked: isLocked });
        if (isLocked) {
            lockedBeliefOverrides.push({ bKey, belief: norm });
        } else {
            const anchor = String(ov.appliedAtChainKey || '');
            if (!anchor || anchor === 'ROOT') {
                rootBeliefOverrides.push({ bKey, belief: norm });
            } else {
                if (!positionalBeliefOverrides.has(anchor)) positionalBeliefOverrides.set(anchor, []);
                positionalBeliefOverrides.get(anchor).push({ bKey, belief: norm });
            }
        }
    }

    const rootPresenceOverrides = [];
    const positionalPresenceOverrides = new Map();
    const lockedPresenceOverrides = [];

    for (const [cid, ov] of Object.entries(ledger.manualPresenceOverrides || {})) {
        if (!validCharIds.has(cid) || !ov || typeof ov.present !== 'boolean') continue;
        if (ov.locked) {
            lockedPresenceOverrides.push({ cid, present: ov.present });
        } else {
            const anchor = String(ov.appliedAtChainKey || '');
            if (!anchor || anchor === 'ROOT') rootPresenceOverrides.push({ cid, present: ov.present });
            else {
                if (!positionalPresenceOverrides.has(anchor)) positionalPresenceOverrides.set(anchor, []);
                positionalPresenceOverrides.get(anchor).push({ cid, present: ov.present });
            }
        }
    }

    for (const item of rootBeliefOverrides) beliefs[item.bKey] = structuredClone(item.belief);
    for (const item of rootPresenceOverrides) {
        presentMap[item.cid] = item.present;
        verifiedPresenceSet.add(item.cid);
    }
    const applyPositionalOverrides = (chainKey) => {
        for (const item of positionalBeliefOverrides.get(chainKey) || []) beliefs[item.bKey] = structuredClone(item.belief);
        for (const item of positionalPresenceOverrides.get(chainKey) || []) {
            presentMap[item.cid] = item.present;
            verifiedPresenceSet.add(item.cid);
        }
    };
    if (startIdx > 0) applyPositionalOverrides(ledger.checkpoint.chainKey);

    const trackedNpcIds = (ledger.characters || []).filter((c) => !c.isPlayer).map((c) => c.id);
    const enforceAutoFactLimit = () => {
        for (let i = autoFactOrder.length - 1; i >= 0; i--) {
            const fact = activeFactsMap.get(autoFactOrder[i]);
            if (fact?.archived || fact?.pinned) autoFactOrder.splice(i, 1);
        }
        while (autoFactOrder.length > 16) {
            let victimIdx = 0;
            let bestEvictScore = -Infinity;
            let oldestRestoration = Infinity;
            for (const [index, factId] of autoFactOrder.entries()) {
                const knownCount = trackedNpcIds.filter((charId) => {
                    const key = charId + '::' + factId;
                    return beliefs[key]?.knowsTruth;
                }).length;
                const knownRatio = trackedNpcIds.length ? knownCount / trackedNpcIds.length : 0;
                const restoredAt = activeFactsMap.get(factId)?.restoredAt || 0;
                const score = knownRatio * 2 + (1 - index / autoFactOrder.length) * 0.5;
                if (restoredAt < oldestRestoration || (restoredAt === oldestRestoration && score > bestEvictScore)) {
                    oldestRestoration = restoredAt;
                    bestEvictScore = score;
                    victimIdx = index;
                }
            }
            const [victimId] = autoFactOrder.splice(victimIdx, 1);
            activeFactsMap.delete(victimId);
            for (const key of Object.keys(beliefs)) {
                if (key.split('::')[1] === victimId) delete beliefs[key];
            }
        }
    };
    enforceAutoFactLimit();

    // 统计 contentFp 在当前 chat 中的出现次数，用于杜绝 R32 连续同文误继承
    const currentContentFreq = new Map();
    for (const n of chainNodes) {
        if (!n) continue;
        currentContentFreq.set(n.contentFp, (currentContentFreq.get(n.contentFp) || 0) + 1);
    }

    const appliedNodes = [];
    const appliedDeltas = [];
    const activeLogs = startIdx > 0 && Array.isArray(ledger.checkpoint.historyLog) ? [...ledger.checkpoint.historyLog] : [];
    const usedDeltaKeys = new Set();

    // 记录被替换/编辑的同位置前缀，用于 R30 编辑父消息立刻阻断后缀重锚定
    let prefixEdited = false;

    for (let i = startIdx; i < chainNodes.length; i++) {
        const node = chainNodes[i];
        if (!node) continue;

        for (const raw of protectedOriginsByNode.get(node.nodeKey) || []) {
            if (activeFactsMap.has(raw.id)) continue;
            activeFactsMap.set(raw.id, { ...normalizeFact(raw), autoDiscovered: true, originNodeKey: raw.originNodeKey });
            for (const charId of validCharIds) {
                const key = charId + '::' + raw.id;
                if (Object.hasOwn(ledger.checkpoint.originBeliefs || {}, key)) {
                    beliefs[key] = normalizeBelief(ledger.checkpoint.originBeliefs[key]);
                }
            }
        }

        let delta = ledger.nodeDeltas?.[node.nodeKey] || null;
        // 兼容旧版 m{index}_s{swipe}_{fp} 键
        if (!delta) {
            const legacyKey = `m${node.index}_s${node.swipeId}_${node.contentFp}`;
            if (ledger.nodeDeltas?.[legacyKey]) delta = ledger.nodeDeltas[legacyKey];
        }

        // R32 防连续同文误继承：即使精确键命中，若无宿主唯一 ID 且原记录时存在多条同文、现同文数已减少，则无法证明剩余的是哪一条，拒绝盲目继承！
        if (delta && !node.hostUid && !delta.hostUid) {
            const siblingCountInOrigin = Number(delta.siblingSameContentTotal || 1);
            const siblingCountNow = currentContentFreq.get(node.contentFp) || 1;
            if (siblingCountInOrigin > 1 && siblingCountNow < siblingCountInOrigin) {
                delta = null;
            }
        }

        // 检查同位置是否发生了父消息编辑（原索引位置存在别的有效增量或记录，但内容指纹完全不同）
        if (!delta && !prefixEdited) {
            const prevAtSameSlot = allDeltas.find(
                (d) => d.messageIndex === node.index && d.contentFp && d.contentFp !== node.contentFp && d.hasEffect,
            );
            // 仅当该位置的新消息不是“后面某条已知消息向前挪位”时，才视为该位置内容被原地编辑
            const isShiftedKnownNode = allDeltas.some((d) => d.contentFp === node.contentFp && d.messageIndex > node.index);
            if (prevAtSameSlot && !isShiftedKnownNode) {
                prefixEdited = true;
            }
        }

        // 若精确父链键未命中，仅在“前置无关消息被删除导致当前消息下标前移 (node.index < d.messageIndex)”时允许安全重锚定；
        // 若下标未前移但父链哈希变了（即前置消息被原地编辑或 Swipe 换分支，即使该前置消息本身无认知增量），绝不重锚定！(R30 / R31 / R32)
        if (!delta && !prefixEdited) {
            const candidates = allDeltas.filter((d) => {
                if (usedDeltaKeys.has(deltaKeys.get(d))) return false;
                if (d.contentFp !== node.contentFp) return false;
                if (!(Number.isFinite(d.messageIndex) && node.index < d.messageIndex)) return false;
                if ((d.effectiveParentKey || 'ROOT') !== effectiveParentKey) return false;
                if (node.hostUid || d.hostUid) {
                    return node.hostUid === d.hostUid;
                }
                const siblingCountInOrigin = Number(d.siblingSameContentTotal || 1);
                const siblingCountNow = currentContentFreq.get(node.contentFp) || 1;
                if (siblingCountInOrigin > 1 && siblingCountNow !== siblingCountInOrigin) {
                    return false;
                }
                return true;
            });

            if (candidates.length === 1) {
                delta = candidates[0];
            }
        }

        if (delta) {
            const deltaKey = deltaKeys.get(delta);
            usedDeltaKeys.add(deltaKey);

            // 分支级自动秘密注册：Swipe 切走自动消失、切回自动恢复，最多保留 16 条活跃自动秘密。
            if (Array.isArray(delta.addedFacts) && delta.addedFacts.length > 0) {
                for (const rawF of delta.addedFacts) {
                    if (!rawF?.id || ignoredFactSet.has(rawF.id) || (activeFactsMap.has(rawF.id) && !activeFactsMap.get(rawF.id).autoDiscovered)) continue;
                    const nf = normalizeFact(rawF);
                    nf.autoDiscovered = true;
                    nf.covert = Boolean(rawF.covert);
                    nf.originNodeKey = rawF.originNodeKey || delta.nodeKey;
                    nf.originScene = rawF.originScene || 'main';
                    nf.originTurn ??= i;
                    if (!autoFactOrder.includes(nf.id) && !nf.archived && !nf.pinned) autoFactOrder.push(nf.id);
                    activeFactsMap.set(nf.id, nf);
                }
            }

            if (delta.presenceUpdates && typeof delta.presenceUpdates === 'object') {
                for (const [cid, pres] of Object.entries(delta.presenceUpdates)) {
                    if (validCharIds.has(cid)) {
                        presentMap[cid] = Boolean(pres);
                        verifiedPresenceSet.add(cid);
                    }
                }
            }

            const replayedBeliefChanges = new Map();
            const mergedBeliefKeys = new Set(Array.isArray(delta.mergedBeliefKeys) ? delta.mergedBeliefKeys : []);
            if (delta.beliefUpdates && typeof delta.beliefUpdates === 'object') {
                for (const [bKey, nextBelief] of Object.entries(delta.beliefUpdates)) {
                    const [cid, fid] = bKey.split('::');
                    if (!validCharIds.has(cid) || !activeFactsMap.has(fid)) continue;
                    const previous = beliefs[bKey];
                    const merged = mergedBeliefKeys.has(bKey);
                    if (merged && preferMergedBelief(previous, nextBelief) !== nextBelief) continue;
                    beliefs[bKey] = normalizeBelief(nextBelief);
                    if (merged) replayedBeliefChanges.set(bKey, previous?.awareness || 'unaware');
                }
            }

            // 清理已删除角色的数据后，保留后续有效增量依赖的原分支锚点。
            if (delta.hasEffect === true || deltaHasStateEffect(delta)) {
                effectiveParentKey = delta.effectiveKey || node.nodeKey;
            }

            if (Array.isArray(delta.changes)) {
                for (const chg of delta.changes) {
                    if (validCharIds.has(chg.charId) && activeFactsMap.has(chg.factId)) {
                        const key = `${chg.charId}::${chg.factId}`;
                        if (mergedBeliefKeys.has(key)) {
                            if (!replayedBeliefChanges.has(key) || chg.to !== beliefs[key]?.awareness) continue;
                            activeLogs.unshift({ ...chg, from: replayedBeliefChanges.get(key) });
                            replayedBeliefChanges.delete(key);
                        } else {
                            activeLogs.unshift(chg);
                        }
                    }
                }
            }

            appliedNodes.push(node.nodeKey);
            appliedDeltas.push({ index: i, key: deltaKey });
        }

        // 在对应时间节点位置应用未锁定的人工纠偏（覆盖此节点及之前旧状态，但不阻塞之后新回合学习！）
        applyPositionalOverrides(node.chainKey);
        enforceAutoFactLimit();
    }

    // 清理已不在当前活跃分支秘密集合中的孤立 belief 键
    for (const bKey of Object.keys(beliefs)) {
        const fid = bKey.split('::')[1];
        if (!validCharIds.has(bKey.split('::')[0]) || !activeFactsMap.has(fid)) delete beliefs[bKey];
    }

    // 最后应用显式锁定项（折叠历史 checkpoint 时通过 ignoreLockedOverrides=true 避免将临时锁永久烘焙进早期历史！）
    if (!options.ignoreLockedOverrides) {
        for (const item of lockedBeliefOverrides) {
            const fid = item.bKey.split('::')[1];
            if (activeFactsMap.has(fid)) beliefs[item.bKey] = structuredClone(item.belief);
        }
        for (const item of lockedPresenceOverrides) {
            presentMap[item.cid] = item.present;
            verifiedPresenceSet.add(item.cid);
        }
    }

    return {
        beliefs,
        presentMap,
        verifiedPresenceSet,
        activeFacts: [...activeFactsMap.values()],
        appliedNodes,
        appliedDeltas,
        activeLogs: activeLogs.filter((change) => validCharIds.has(change.charId) && activeFactsMap.has(change.factId)).slice(0, 60),
        effectiveParentKey,
        lastChainKey: [...chainNodes].reverse().find(Boolean)?.chainKey || 'ROOT',
        checkpointBroken,
    };
}

/**
 * 将重放后的状态同步回 ledger 视图
 */
export function syncLedgerWithChat(ledger, chatArr = []) {
    const { beliefs, presentMap, verifiedPresenceSet, activeFacts, appliedNodes, activeLogs, checkpointBroken } = materializeLedgerState(ledger, chatArr);
    ledger.beliefs = beliefs;
    ledger.facts = activeFacts;
    for (const c of ledger.characters || []) {
        if (c.id in presentMap) c.present = presentMap[c.id];
        c.presenceVerified = !c.autoDiscovered || verifiedPresenceSet.has(c.id);
    }
    ledger.historyLog = activeLogs;
    ledger.checkpointBroken = Boolean(checkpointBroken);
    ledger.revision = (ledger.revision || 0) + 1;
    return { appliedCount: appliedNodes.length, beliefs, presentMap, activeFacts, checkpointBroken: Boolean(checkpointBroken) };
}

/**
 * 标记节点事务状态（pending / reviewing / committed / blocked_critic / inconclusive_pending / skipped_error）
 */
export function setNodeStatus(ledger, nodeKey, status, reason = '') {
    if (!ledger || !nodeKey) return;
    if (!ledger.nodeStatus) ledger.nodeStatus = {};
    ledger.nodeStatus[nodeKey] = {
        status,
        reason: String(reason || ''),
        updatedAt: Date.now(),
    };
}

export function getNodeStatus(ledger, nodeKey) {
    return ledger?.nodeStatus?.[nodeKey]?.status || NODE_STATUS.PENDING;
}

/**
 * 将最老的一批有效增量安全折叠进 checkpoint，绝不静默丢失历史真相！(P0-E / R33)
 */
function foldOldestEffectiveDeltasIntoCheckpoint(ledger, chatArr = [], maxEffectiveDeltas = 400) {
    const keys = Object.keys(ledger.nodeDeltas || {});
    if (keys.length <= maxEffectiveDeltas) return;

    // 如果拿不到 chatArr，宁可暂不硬删也绝不销毁仍可能被依赖的早期真相
    if (!Array.isArray(chatArr) || chatArr.length === 0) return;

    const chainNodes = computeChatChain(chatArr);
    const { appliedDeltas, checkpointBroken } = materializeLedgerState(ledger, chatArr);
    const activeSet = new Set(appliedDeltas.map(({ key }) => key));

    // 先清理不在当前活跃分支且最老的分支废弃节点（保留至少一半配额给活跃路径）
    const pinnedIds = new Set([
        ...(ledger.checkpoint?.autoFacts || []),
        ...Object.values(ledger.nodeDeltas).flatMap((delta) => delta.addedFacts || []),
    ].filter((fact) => fact.pinned).map((fact) => fact.id));
    const inactiveKeys = keys
        .filter((k) => !activeSet.has(k) &&
            !(ledger.nodeDeltas[k].addedFacts || []).some((fact) => pinnedIds.has(fact.id)) &&
            !Object.keys(ledger.nodeDeltas[k].beliefUpdates || {}).some((key) => pinnedIds.has(key.split('::')[1])))
        .sort((a, b) => (ledger.nodeDeltas[a]?.timestamp || 0) - (ledger.nodeDeltas[b]?.timestamp || 0));

    const excess = keys.length - maxEffectiveDeltas;
    if (inactiveKeys.length >= excess) {
        for (const k of inactiveKeys.slice(0, excess)) {
            delete ledger.nodeDeltas[k];
        }
        return;
    }

    // 活跃分支本身有效增量超过上限：把前半段折叠进 checkpoint 再裁掉已折叠节点
    // 分叉早于现有检查点时保留它，切回原分支仍可完整恢复折叠后的认知。
    if (checkpointBroken) {
        for (const key of inactiveKeys) delete ledger.nodeDeltas[key];
        return;
    }
    const foldCount = appliedDeltas.length - Math.floor(maxEffectiveDeltas * 0.75);
    if (foldCount <= 0) return;
    const checkpointIdx = appliedDeltas[foldCount - 1].index;
    const checkpointNode = chainNodes[checkpointIdx];
    if (!checkpointNode) return;

    const materialized = materializeLedgerState(ledger, chatArr, {
        upToExclusiveIndex: checkpointIdx + 1,
        ignoreLockedOverrides: true,
    });
    const foldedAutoFacts = (materialized.activeFacts || []).filter((f) => f.autoDiscovered);
    const foldedById = new Map(foldedAutoFacts.map((fact) => [fact.id, fact]));
    const originBeliefs = new Map(Object.entries(ledger.checkpoint?.originBeliefs || {})
        .filter(([key]) => foldedById.has(key.split('::')[1])));
    for (const { index, key } of appliedDeltas.slice(0, foldCount)) {
        const delta = ledger.nodeDeltas[key];
        for (const fact of delta.addedFacts || []) {
            const stored = foldedById.get(fact.id);
            if (!stored) continue;
            stored.originNodeKey = chainNodes[index].nodeKey;
            for (const [beliefId, belief] of Object.entries(delta.beliefUpdates || {})) {
                if (beliefId.split('::')[1] === fact.id) originBeliefs.set(beliefId, normalizeBelief(belief));
            }
        }
    }
    ledger.checkpoint = {
        chainKey: checkpointNode.chainKey,
        effectiveParentKey: materialized.effectiveParentKey,
        autoFacts: structuredClone(foldedAutoFacts),
        originBeliefs: Object.fromEntries(originBeliefs),
        beliefs: structuredClone(materialized.beliefs),
        historyLog: structuredClone(materialized.activeLogs),
        presentMap: structuredClone(materialized.presentMap),
        verifiedPresenceIds: [...materialized.verifiedPresenceSet],
        foldedCount: (ledger.checkpoint?.foldedCount || 0) + foldCount,
        createdAt: Date.now(),
    };

    for (const key of inactiveKeys) delete ledger.nodeDeltas[key];
    for (const { key } of appliedDeltas.slice(0, foldCount)) delete ledger.nodeDeltas[key];
}

/**
 * 提交单个消息分支节点的增量
 * - 幂等：已提交（committed）节点默认拒绝重复提交；
 * - 空增量只写轻量 processedKeys + nodeStatus=committed，绝不占用 nodeDeltas 配额 (P0-E / R33)！
 */
export function commitNodeDelta(ledger, nodeKey, deltaPayload = {}, options = {}) {
    if (!nodeKey) return { committed: false, reason: 'empty_key' };

    const existingStatus = getNodeStatus(ledger, nodeKey);
    if (!options.force && (existingStatus === NODE_STATUS.COMMITTED || ledger.processedKeys?.[nodeKey])) {
        return { committed: false, reason: 'already_processed' };
    }

    const chatArr = Array.isArray(options.chatArr) ? options.chatArr : null;
    const msgIdx = Number(deltaPayload.messageIndex ?? -1);
    let nodeMeta = null;
    let effectiveParentKey = 'ROOT';
    let siblingSameContentTotal = 1;

    if (chatArr && msgIdx >= 0 && msgIdx < chatArr.length) {
        const chain = computeChatChain(chatArr);
        nodeMeta = chain[msgIdx] || null;
        if (nodeMeta) {
            siblingSameContentTotal = chain.filter((n) => n && n.contentFp === nodeMeta.contentFp).length;
            const beforeState = materializeLedgerState(ledger, chatArr, { upToExclusiveIndex: msgIdx });
            effectiveParentKey = beforeState.effectiveParentKey || 'ROOT';
        }
    }

    const hasEffect = deltaHasStateEffect(deltaPayload);
    const now = Date.now();

    if (hasEffect) {
        const contentFp = deltaPayload.contentFp || nodeMeta?.contentFp || '';
        const hostUid = deltaPayload.hostUid ?? nodeMeta?.hostUid ?? '';
        ledger.nodeDeltas[nodeKey] = {
            nodeKey,
            effectiveKey: nodeKey,
            effectiveParentKey: deltaPayload.effectiveParentKey || effectiveParentKey,
            contentFp,
            hostUid,
            siblingSameContentTotal,
            hasEffect: true,
            messageIndex: msgIdx,
            swipeId: Number(deltaPayload.swipeId ?? nodeMeta?.swipeId ?? 0),
            source: deltaPayload.source || 'user',
            addedFacts: Array.isArray(deltaPayload.addedFacts) ? deltaPayload.addedFacts : [],
            presenceUpdates: deltaPayload.presenceUpdates || {},
            beliefUpdates: deltaPayload.beliefUpdates || {},
            changes: Array.isArray(deltaPayload.changes) ? deltaPayload.changes : [],
            evidence: String(deltaPayload.evidence || '').slice(0, 180),
            timestamp: now,
        };

        foldOldestEffectiveDeltasIntoCheckpoint(ledger, chatArr || [], Number(options.maxEffectiveDeltas) || 400);
    }

    if (!ledger.processedKeys) ledger.processedKeys = {};
    ledger.processedKeys[nodeKey] = now;

    // 轻量 processedKeys 保留 2000 条（仅作去重缓存，删除它绝不影响 nodeDeltas 里的状态重放！）
    const pKeys = Object.keys(ledger.processedKeys);
    if (pKeys.length > 2000) {
        const sorted = pKeys.sort((a, b) => (ledger.processedKeys[a] || 0) - (ledger.processedKeys[b] || 0));
        for (const oldK of sorted.slice(0, pKeys.length - 2000)) {
            delete ledger.processedKeys[oldK];
        }
    }

    setNodeStatus(ledger, nodeKey, NODE_STATUS.COMMITTED, hasEffect ? 'state_updated' : 'no_effect');
    ledger.revision = (ledger.revision || 0) + 1;
    return { committed: true, nodeKey, hasEffect };
}

/**
 * 列出当前 chat 中尚未正式消费入账的消息（支持完整扫描或有界回溯）
 */
export function findUnprocessedMessages(ledger, chatArr = [], maxLookback = 12) {
    const out = [];
    const chain = computeChatChain(chatArr);
    const start = maxLookback > 0 ? Math.max(0, chatArr.length - maxLookback) : 0;

    for (let i = start; i < chatArr.length; i++) {
        const msg = chatArr[i];
        const node = chain[i];
        if (!msg || !node || msg.is_system) continue;
        if (msg.extra?.api_error) continue;
        const text = cleanMessageText(msg.mes ?? msg.content ?? '');
        if (!text) continue;
        const status = getNodeStatus(ledger, node.nodeKey);
        if (status !== NODE_STATUS.COMMITTED && !ledger.processedKeys?.[node.nodeKey]) {
            out.push({ index: i, msg, nodeKey: node.nodeKey, isUser: Boolean(msg.is_user), status });
        }
    }
    return out;
}
