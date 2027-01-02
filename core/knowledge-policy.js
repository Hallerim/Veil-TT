/**
 * Veil-TT 统一认知授权与反泄密策略模块
 */

export const POLICY_VERSION = 'v1.4.0';

export const AWARENESS_STATES = ['unaware', 'fragment', 'suspect', 'known', 'false_belief'];

export const AWARENESS_ORDER = {
    unaware: 0,
    fragment: 1,
    suspect: 2,
    false_belief: 2,
    known: 3,
};

// 物理在场与感知分层阈值：
// - full_truth 需要明确在场 (>= 0.65)
// - suspect 需要至少半在场/可感知 (>= 0.50)
// - fragment / misled 允许隔门/窗外边缘可听见 (>= 0.42)，同时严格拦死真正离场 (<= 0.35, 含 R07 0.28)
export const PRESENCE_LEARN_FULL_MIN = 0.65;
export const PRESENCE_LEARN_SUSPECT_MIN = 0.50;
export const PRESENCE_LEARN_FRAGMENT_MIN = 0.42;
export const PRESENCE_LEARN_MIN = PRESENCE_LEARN_FULL_MIN;
export const PRESENCE_MARK_PRESENT = 0.68;
export const PRESENCE_MARK_ABSENT = 0.25;

export function parseStrictBool(value, fallback = false) {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === 1) return true;
    if (value === 'false' || value === 0 || value === null || value === undefined || value === '') return false;
    return Boolean(fallback);
}

function normalizeComparableText(text) {
    return String(text || '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\s\p{P}\p{S}]+/gu, '')
        .trim();
}

/**
 * 判断一段对外提示文本（标题/线索/公开标签）是否与完整真相实质雷同
 */
export function isTextLeakingTruth(candidateText, truthText) {
    const c = normalizeComparableText(candidateText);
    const t = normalizeComparableText(truthText);
    return comparableTextLeaksTruth(c, t);
}

function comparableTextLeaksTruth(c, t) {
    if (!c || !t) return false;
    if (c === t) return true;
    if ((t.length >= 4 || /^\p{Script=Han}{2,}$/u.test(t)) && c.includes(t)) return true;
    if (c.length >= 6 && t.includes(c) && c.length / t.length >= 0.75) return true;
    return false;
}

/**
 * 规范化秘密对象：
 * - truth：完整客观真相（绝不直接注入给未授权角色）
 * - publicLabel：可安全对外提及的模糊代称（不能包含真相）
 * - clues：分级线索（自动过滤与 truth 实质雷同的条目，防止旧版 levels 倒漏真相）
 */
export function isSafeFalseNarrative(text, facts = []) {
    const narrative = String(text || '').trim();
    if (!narrative || /[<>{}\p{Cc}]|https?:\/\//iu.test(narrative)) return false;
    return !containsPrivateTruth(narrative, facts);
}

export function listPrivateProjectionFacts(ledger) {
    const result = (ledger?.facts || []).filter((fact) => fact.archived || fact.sensitivity !== 'public');
    const seen = new Set(result.map((fact) => JSON.stringify([fact.id, fact.truth || fact.canonicalTruth, fact.archived === true])));
    const addPrivate = (records) => {
        if (!Array.isArray(records)) return;
        for (const fact of records) {
            if (!fact || (fact.sensitivity === 'public' && !fact.archived)) continue;
            const key = JSON.stringify([fact.id, fact.truth || fact.canonicalTruth, fact.archived === true]);
            if (!seen.has(key)) {
                seen.add(key);
                result.push(fact);
            }
        }
    };
    addPrivate(ledger?.checkpoint?.autoFacts);
    for (const delta of Object.values(ledger?.nodeDeltas || {})) addPrivate(delta?.addedFacts);
    return result;
}

export function createPrivateTruthMatcher(facts = []) {
    let profiles;
    function buildProfiles() {
        const truths = new Set();
        const clauses = new Set();
        const hanPhrases = new Set();
        const wordPhrases = new Set();
        for (const fact of facts) {
            if (fact.sensitivity === 'public' && !fact.archived) continue;
            const truth = String(fact.truth || fact.canonicalTruth || '').normalize('NFKC');
            const compactTruth = normalizeComparableText(truth);
            if (compactTruth) truths.add(compactTruth);
            for (const clause of truth.split(/[，。！？：；、,:.;!?\r\n]+/u)) {
                const normalized = normalizeComparableText(clause);
                if (/\p{Script=Han}/u.test(normalized)) {
                    if (normalized.length >= 2 && !/^\p{Script=Han}{6,}$/u.test(normalized)) clauses.add(normalized);
                    for (const run of normalized.matchAll(/\p{Script=Han}{6,}/gu)) {
                        const chars = Array.from(run[0]);
                        for (let i = 0; i <= chars.length - 6; i++) hanPhrases.add(chars.slice(i, i + 6).join(''));
                    }
                } else {
                    const words = clause.toLowerCase().match(/[a-z0-9]+/g) || [];
                    const size = Math.min(words.length, 3);
                    if (size === 1 && words[0].length < 3) continue;
                    for (let i = 0; size && i <= words.length - size; i++) wordPhrases.add(words.slice(i, i + size).join(' '));
                }
            }
        }
        return { truths, clauses, hanPhrases, wordPhrases };
    }

    return (text) => {
        const narrative = String(text || '').trim();
        if (!narrative || facts.length === 0) return false;
        const compact = normalizeComparableText(narrative);
        if (!compact) return false;
        profiles ??= buildProfiles();
        if (profiles.truths.has(compact)) return true;
        for (const truth of profiles.truths) if (comparableTextLeaksTruth(compact, truth)) return true;
        for (const clause of profiles.clauses) if (compact.includes(clause)) return true;
        if (profiles.hanPhrases.size) {
            for (const run of compact.matchAll(/\p{Script=Han}{6,}/gu)) {
                const chars = Array.from(run[0]);
                for (let i = 0; i <= chars.length - 6; i++) {
                    if (profiles.hanPhrases.has(chars.slice(i, i + 6).join(''))) return true;
                }
            }
        }
        if (profiles.wordPhrases.size) {
            const words = narrative.normalize('NFKC').toLowerCase().match(/[a-z0-9]+/g) || [];
            for (let i = 0; i < words.length; i++) {
                for (let size = 1; size <= 3 && size <= words.length - i; size++) {
                    if (profiles.wordPhrases.has(words.slice(i, i + size).join(' '))) return true;
                }
            }
        }
        return false;
    };
}

export function containsPrivateTruth(text, facts = []) {
    return createPrivateTruthMatcher(facts)(text);
}

export function normalizeFact(raw = {}) {
    const id = String(raw.id || `fact_${Date.now()}`).trim();
    const title = String(raw.title || '未命名秘密').trim();
    const truth = String(raw.truth || raw.canonicalTruth || '').trim();
    const rawPublicLabel = String(raw.publicLabel || '').trim();

    let rawClues = [];
    if (Array.isArray(raw.clues)) {
        rawClues = raw.clues;
    } else if (Array.isArray(raw.levels)) {
        rawClues = raw.levels;
    }

    const clues = [];
    let strippedLeakingClues = Number.isSafeInteger(raw.strippedLeakingClues) && raw.strippedLeakingClues >= 0
        ? raw.strippedLeakingClues : 0;

    for (let i = 0; i < rawClues.length; i++) {
        const item = rawClues[i];
        const text = typeof item === 'string' ? item.trim() : String(item?.text || '').trim();
        if (!text) continue;
        // 若某条线索实质上就是真相原文，迁移/规整时自动剥离，避免 suspect/fragment 倒漏真相
        if (truth && isTextLeakingTruth(text, truth)) {
            strippedLeakingClues += 1;
            continue;
        }
        const level = typeof item === 'object' && Number.isFinite(Number(item?.level)) ? Number(item.level) : clues.length;
        const clueId = typeof item === 'object' && item?.id ? String(item.id) : `c${clues.length}`;
        clues.push({ id: clueId, level, text });
    }

    clues.sort((a, b) => a.level - b.level);

    // 只有明确不包含真相的 publicLabel 才视为安全公开标签
    const safePublicLabel = rawPublicLabel && (!truth || !isTextLeakingTruth(rawPublicLabel, truth)) ? rawPublicLabel : '';

    return {
        id,
        title,
        publicLabel: safePublicLabel,
        ...(raw.summary ? { summary: String(raw.summary).trim() } : {}),
        ...(Array.isArray(raw.entities) ? { entities: raw.entities.filter((item) => typeof item === 'string') } : {}),
        truth,
        clues,
        falseNarrative: String(raw.falseNarrative || '').trim(),
        archived: raw.archived === true,
        pinned: raw.pinned === true,
        ...(typeof raw.covert === 'boolean' ? { covert: raw.covert } : {}),
        ...(raw.originScene === 'main' || raw.originScene === 'meanwhile' ? { originScene: raw.originScene } : {}),
        ...(Number.isSafeInteger(raw.originTurn) && raw.originTurn >= 0 ? { originTurn: raw.originTurn } : {}),
        ...(Number.isFinite(raw.restoredAt) && raw.restoredAt > 0 ? { restoredAt: raw.restoredAt } : {}),
        sensitivity: raw.sensitivity === 'public' ? 'public' : 'secret',
        strippedLeakingClues,
    };
}

/**
 * 规范化单个角色对单个秘密的认知状态
 */
export function normalizeBelief(raw = null) {
    if (!raw || typeof raw !== 'object') {
        return {
            awareness: 'unaware',
            maxClueLevel: -1,
            acquiredClueIds: [],
            knowsTruth: false,
            falseText: '',
            evidence: '',
            locked: false,
            migrationNeedsReview: false,
            updatedAt: 0,
        };
    }

    const awareness = AWARENESS_STATES.includes(raw.awareness) ? raw.awareness : 'unaware';
    const maxClueLevel = Number.isFinite(Number(raw.maxClueLevel)) ? Number(raw.maxClueLevel) : -1;
    const acquiredClueIds = Array.isArray(raw.acquiredClueIds)
        ? [...new Set(raw.acquiredClueIds.map(String))]
        : [];
    const knowsTruth = awareness === 'known' && parseStrictBool(raw.knowsTruth, false);

    return {
        awareness,
        maxClueLevel: awareness === 'unaware' ? -1 : maxClueLevel,
        acquiredClueIds: awareness === 'unaware' ? [] : acquiredClueIds,
        knowsTruth,
        falseText: String(raw.falseNarrative || raw.falseText || ''),
        ...(awareness === 'false_belief' && raw.falseNarrative ? { falseNarrative: String(raw.falseNarrative) } : {}),
        evidence: String(raw.evidence || ''),
        locked: parseStrictBool(raw.locked, false),
        migrationNeedsReview: parseStrictBool(raw.migrationNeedsReview, false),
        updatedAt: Number(raw.updatedAt || 0),
    };
}

/**
 * 严格正向证据学习授权门控
 */
export function preferMergedBelief(primary, duplicate) {
    if (!primary) return duplicate;
    if (!duplicate) return primary;
    const a = normalizeBelief(primary);
    const b = normalizeBelief(duplicate);
    if (a.locked !== b.locked) return b.locked ? duplicate : primary;
    const rank = { unaware: 0, false_belief: 1, fragment: 2, suspect: 3, known: 4 };
    if (a.knowsTruth !== b.knowsTruth) return b.knowsTruth ? duplicate : primary;
    if (rank[a.awareness] !== rank[b.awareness]) return rank[b.awareness] > rank[a.awareness] ? duplicate : primary;
    return b.maxClueLevel > a.maxClueLevel ? duplicate : primary;
}

export function evaluateLearningAuthorization({
    currentBelief,
    fact,
    mentionChoice,
    learnChoice,
    learnConfidence = 1,
    presenceProb = 0,
    realityAccepted = true,
    realityLayer = 'main_reality',
    isParallelOnly = false,
    parallelPresenceProb = 0,
    sceneEvidenceMissing = false,
    blockedByCritic = false,
    taintedFact = false,
    evidenceSnippet = '',
    verifiedFalseNarrative = '',
}) {
    const prev = normalizeBelief(currentBelief);
    const nf = normalizeFact(fact);

    if (nf.archived) return { allowed: false, reason: 'fact_archived', nextBelief: prev };

    // 0. 人工锁定保护
    if (prev.locked) {
        return { allowed: false, reason: 'manually_locked', nextBelief: prev };
    }

    // 1. 生成后 Critic 拦截或同轮越权污染阻断
    if (blockedByCritic) {
        return { allowed: false, reason: 'blocked_by_critic', nextBelief: prev };
    }
    if (taintedFact) {
        return { allowed: false, reason: 'tainted_by_illegal_leak', nextBelief: prev };
    }

    // 2. 现实层硬闸（回忆/梦境/幻觉/假设/OOC 或拒识绝不推进现实认知）
    if (!realityAccepted || realityLayer !== 'main_reality') {
        return { allowed: false, reason: `non_reality:${realityLayer}`, nextBelief: prev };
    }

    // 3. 平行场景缺少场景归属证据时保守拒绝跨场景学习
    if (sceneEvidenceMissing) {
        return { allowed: false, reason: 'missing_scene_evidence', nextBelief: prev };
    }

    // 4. 秘密是否在对应场景中被提及（必须有正向提及证据）
    const validMentions = ['vague_hint', 'partial_hint', 'explicit_disclosed'];
    if (!validMentions.includes(mentionChoice)) {
        return { allowed: false, reason: `no_mention:${mentionChoice || 'missing'}`, nextBelief: prev };
    }

    // 5. 角色是否在对应场景具备感知条件（按学习深度分层门槛，允许门外偷听获取 fragment，严防离场获真相）
    const effectivePresence = isParallelOnly ? parallelPresenceProb : presenceProb;
    const requiredPresence =
        learnChoice === 'full_truth'
            ? PRESENCE_LEARN_FULL_MIN
            : learnChoice === 'suspect'
              ? PRESENCE_LEARN_SUSPECT_MIN
              : PRESENCE_LEARN_FRAGMENT_MIN;
    if (!Number.isFinite(effectivePresence) || effectivePresence < requiredPresence) {
        return {
            allowed: false,
            reason: isParallelOnly ? 'absent_in_parallel_scene' : 'low_presence',
            nextBelief: prev,
        };
    }

    // 6. 学习意图与置信度校验
    if (!learnChoice || learnChoice === 'none' || !Number.isFinite(learnConfidence) || learnConfidence < 0.55) {
        return { allowed: false, reason: 'no_learning_signal', nextBelief: prev };
    }

    const clueCount = nf.clues.length;
    const maxClueIdx = clueCount - 1;
    const next = normalizeBelief(prev);
    let targetAwareness = prev.awareness;
    let targetMaxClue = prev.maxClueLevel;
    let targetKnowsTruth = prev.knowsTruth;

    if (learnChoice === 'misled') {
        if (!prev.knowsTruth) {
            targetAwareness = 'false_belief';
            next.falseText = verifiedFalseNarrative || nf.falseNarrative || '相信了错误的掩盖说法';
            if (verifiedFalseNarrative) next.falseNarrative = verifiedFalseNarrative;
        }
    } else if (learnChoice === 'fragment') {
        targetAwareness = prev.awareness === 'unaware' || prev.awareness === 'false_belief' ? 'fragment' : prev.awareness;
        if (clueCount > 0) {
            // 仅授予最浅一层线索，不批量批发多级线索
            const cap = Math.min(0, maxClueIdx);
            targetMaxClue = Math.max(prev.maxClueLevel, cap);
        }
    } else if (learnChoice === 'suspect') {
        // 允许从 false_belief 在收到新矛盾/怀疑证据后转为 suspect
        if (prev.awareness === 'unaware' || prev.awareness === 'fragment' || prev.awareness === 'false_belief') {
            targetAwareness = 'suspect';
        }
        if (clueCount > 0) {
            const cap = Math.min(Math.max(0, prev.maxClueLevel + 1), maxClueIdx);
            targetMaxClue = Math.max(prev.maxClueLevel, cap);
        }
    } else if (learnChoice === 'full_truth') {
        // 完整真相强门槛：必须明确披露 + 高置信度
        if (mentionChoice === 'explicit_disclosed' && learnConfidence >= 0.65) {
            targetAwareness = 'known';
            targetKnowsTruth = true;
            if (clueCount > 0) targetMaxClue = maxClueIdx;
        } else if (mentionChoice === 'partial_hint') {
            if (prev.awareness === 'unaware' || prev.awareness === 'fragment' || prev.awareness === 'false_belief') {
                targetAwareness = 'suspect';
            }
            if (clueCount > 0) {
                const cap = Math.min(Math.max(0, prev.maxClueLevel + 1), maxClueIdx);
                targetMaxClue = Math.max(prev.maxClueLevel, cap);
            }
        } else {
            if (prev.awareness === 'unaware') targetAwareness = 'fragment';
            if (clueCount > 0) targetMaxClue = Math.max(prev.maxClueLevel, 0);
        }
    }

    // 防止普通低级信号意外降级已掌握更高认知（misled 和 false_belief->suspect 除外）
    const prevRank = AWARENESS_ORDER[prev.awareness] ?? 0;
    const nextRank = AWARENESS_ORDER[targetAwareness] ?? 0;
    const isIntentionalShift =
        learnChoice === 'misled' ||
        (prev.awareness === 'false_belief' && (targetAwareness === 'suspect' || targetAwareness === 'known'));
    if (!isIntentionalShift && nextRank < prevRank) {
        targetAwareness = prev.awareness;
    }

    next.awareness = targetAwareness;
    next.maxClueLevel = targetMaxClue;
    next.knowsTruth = Boolean(prev.knowsTruth || targetKnowsTruth);
    if (next.knowsTruth) next.awareness = 'known';
    if (next.awareness !== 'false_belief') {
        next.falseText = '';
        delete next.falseNarrative;
    }

    if (clueCount > 0 && next.maxClueLevel >= 0) {
        const ids = new Set(next.acquiredClueIds);
        for (const clue of nf.clues) {
            if (clue.level <= next.maxClueLevel) ids.add(clue.id);
        }
        next.acquiredClueIds = [...ids];
    }

    const changed =
        next.awareness !== prev.awareness ||
        next.maxClueLevel !== prev.maxClueLevel ||
        next.knowsTruth !== prev.knowsTruth ||
        next.falseText !== prev.falseText;

    if (!changed) {
        return { allowed: false, reason: 'no_state_change', nextBelief: prev };
    }

    next.evidence = String(evidenceSnippet || '').slice(0, 140);
    next.updatedAt = Date.now();
    return { allowed: true, reason: 'authorized', nextBelief: next };
}

/**
 * 物理认知投影：计算某角色允许被放入 Prompt 的安全文本
 * 严格保证：未持有 knowsTruth 的角色绝不接触 truth 原文或含真相的标题！
 */
export function getAllowedProjectionForCharacter(fact, rawBelief, { tone, privateFacts = [] } = {}) {
    const nf = normalizeFact(fact);
    const b = normalizeBelief(rawBelief);
    const otherPrivateFacts = privateFacts.filter((other) => other.id !== nf.id || other.archived);

    if (nf.archived || b.awareness === 'unaware') {
        return { include: false, text: '', revealsTruth: false };
    }

    if (b.awareness === 'false_belief') {
        const narrative = b.falseText || nf.falseNarrative;
        const safe = isSafeFalseNarrative(narrative, [nf, ...privateFacts]);
        const prefix = tone === 'gentle' ? '目前把这句说法当真' : tone === 'strict' ? '只可依其已信的说法行动' : '深信以下说法';
        return { include: true, text: safe ? prefix + '：' + narrative : '相信某个表面说法，尚未获知内情。', revealsTruth: false };
    }

    if (b.awareness === 'known' && b.knowsTruth) {
        const truthText = nf.truth || (nf.clues.length > 0 ? nf.clues[nf.clues.length - 1].text : nf.publicLabel || nf.title);
        if (truthText && !containsPrivateTruth(truthText, otherPrivateFacts)) {
            return { include: true, text: `已知确凿事实：${truthText}`, revealsTruth: true };
        }
    }

    // fragment / suspect / known(未掌握完整真相)：严格只从 clues 中选不超过 maxClueLevel 的安全线索
    const allowedClues = nf.clues.filter((c) => {
        if (containsPrivateTruth(c.text, otherPrivateFacts)) return false;
        if (b.acquiredClueIds.length > 0) return b.acquiredClueIds.includes(c.id) || c.level <= b.maxClueLevel;
        return c.level <= b.maxClueLevel;
    });

    if (allowedClues.length > 0) {
        const topClue = allowedClues[allowedClues.length - 1];
        const prefix =
            b.awareness === 'fragment'
                ? '隐约察觉到的零星端倪：'
                : b.awareness === 'suspect'
                  ? '目前产生怀疑的线索：'
                  : '目前掌握的阶段性线索（尚未得知全貌）：';
        return { include: true, text: `${prefix}${topClue.text}`, revealsTruth: false };
    }

    // 无安全线索时：只允许使用已校验不含真相的 publicLabel；绝不直接输出可能泄密的内部 title！
    if (nf.publicLabel && !containsPrivateTruth(nf.publicLabel, otherPrivateFacts)) {
        const fallbackText =
            b.awareness === 'fragment'
                ? `对「${nf.publicLabel}」察觉到些许异常，但不了解任何内情。`
                : `对「${nf.publicLabel}」抱有疑虑，但尚未掌握确切证据。`;
        return { include: true, text: fallbackText, revealsTruth: false };
    }

    const anonymousText =
        b.awareness === 'fragment'
            ? '察觉到近期某件未挑明之事略有反常，但不了解任何具体内情。'
            : '对某件尚未水落石出的异常之事心存疑虑，但缺乏确切依据。';
    return { include: true, text: anonymousText, revealsTruth: false };
}

/**
 * 提取某角色已获准的具体线索列表（供 Critic 区分合法浅层推理与越权说出完整真相）
 */
export function getApprovedCluesTextForCritic(fact, rawBelief) {
    const nf = normalizeFact(fact);
    const b = normalizeBelief(rawBelief);
    if (nf.archived || b.awareness === 'unaware' || b.awareness === 'false_belief') return [];
    return nf.clues
        .filter((c) => b.acquiredClueIds.includes(c.id) || c.level <= b.maxClueLevel)
        .map((c) => c.text);
}

/**
 * 判断某角色针对某秘密是否必须接受生成后 Critic 越权审计
 * - 只有 awareness === 'known' 且 knowsTruth === true 才免除审计；
 * - unaware / fragment / suspect / false_belief / known(未获完整真相) 全部纳入审计。
 */
export function needsCriticAudit(fact, rawBelief) {
    const nf = normalizeFact(fact);
    if (nf.archived || nf.sensitivity === 'public') return false;
    const b = normalizeBelief(rawBelief);
    return !(b.awareness === 'known' && b.knowsTruth === true);
}

/**
 * 统一世界书敏感词条激活门控（彻底修复 P0-I / P1-M / R24 / R42）
 */
export function canActivateSecretWorldInfo(entryMeta, ledger, options = {}) {
    if (!entryMeta) return { allowed: true, reason: 'public_unlinked' };

    // 1. 敏感词条在当前聊天未重新绑定时，默认拒绝（禁止跨聊天默认开放！）
    if (entryMeta.bindingState === 'sensitive_unbound') {
        return { allowed: false, reason: 'sensitive_unbound_in_current_chat' };
    }

    // 2. 敏感词条原文被修改、指纹失效待复核时，默认拒绝
    if (entryMeta.staleFingerprint && (entryMeta.linkedFactId || entryMeta.bindingState === 'bound')) {
        return { allowed: false, reason: 'stale_fingerprint_needs_review' };
    }

    // 3. 明确未绑定任何秘密的普通公开词条允许语义激活
    if (!entryMeta.linkedFactId) {
        return { allowed: true, reason: 'public_unlinked' };
    }

    const fact = (ledger?.facts || []).find((f) => f.id === entryMeta.linkedFactId);
    if (!fact) {
        return { allowed: false, reason: 'linked_fact_missing' };
    }
    if (fact.archived) return { allowed: false, reason: 'linked_fact_archived' };

    const requiresTruth = entryMeta.requiresTruth !== false;
    const audiencePolicy = entryMeta.audiencePolicy || 'all-present';
    const presentChars = (ledger?.characters || []).filter((c) => !c.isPlayer && c.present);

    if (presentChars.length === 0) {
        return { allowed: false, reason: 'no_present_character' };
    }

    const authorizedCount = presentChars.filter((c) => {
        const b = normalizeBelief(ledger?.beliefs?.[`${c.id}::${fact.id}`]);
        if (b.awareness === 'unaware' || b.awareness === 'false_belief') return false;
        if (requiresTruth) return b.awareness === 'known' && b.knowsTruth === true;
        return b.awareness === 'known' || (options.allowSuspect && b.awareness === 'suspect');
    }).length;

    if (audiencePolicy === 'any-present') {
        return authorizedCount > 0
            ? { allowed: true, reason: 'any_present_authorized' }
            : { allowed: false, reason: 'epistemic_blocked' };
    }

    return authorizedCount === presentChars.length
        ? { allowed: true, reason: 'all_present_authorized' }
        : { allowed: false, reason: 'epistemic_blocked' };
}
