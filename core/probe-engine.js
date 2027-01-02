/**
 * Veil-TT Probe Engine
 *
 * 根因修复：
 *  - R09：事件数超限时首尾均衡采样（保留开头、中段与结尾事件进入探针），不再 slice(0, 3) 丢弃末尾；
 *  - P1-05：完整请求指纹覆盖 endpoint + model + policyVersion + input + questions。
 */

import { shortHash } from './store.js';
import { POLICY_VERSION } from './knowledge-policy.js';

export function clampProb(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
}

export function availableProbeId(questions, preferredId) {
    let id = preferredId;
    for (let ordinal = 2; Object.hasOwn(questions, id); ordinal++) id = preferredId + '__' + ordinal;
    return id;
}

export function createQuestionBudget(questions, maxChars) {
    let used = 2;
    return (group, limit = maxChars) => {
        const size = JSON.stringify(group).length - 1;
        if (used + size > Math.min(limit, maxChars)) return false;
        Object.assign(questions, group);
        used += size;
        return true;
    };
}

export function computeRequestFingerprint(input, questions = {}, meta = {}) {
    const sortedKeys = Object.keys(questions).sort();
    const canonicalQ = {};
    for (const k of sortedKeys) {
        canonicalQ[k] = questions[k];
    }
    const metaPart = `${meta.endpoint || ''}|${meta.model || ''}|${meta.policyVersion || POLICY_VERSION}`;
    return shortHash(`${metaPart}|${String(input || '')}||${JSON.stringify(canonicalQ)}`);
}

export function fuseContrastivePair(pPos, pNeg, conflictThreshold = 0.30) {
    const pos = clampProb(pPos);
    const neg = clampProb(pNeg);
    const discrepancy = Math.abs(pos + neg - 1);
    const fused = (pos + (1 - neg)) / 2;

    if (discrepancy > conflictThreshold) {
        return {
            probability: Math.min(fused, 0.49),
            discrepancy,
            status: 'conflict',
            accepted: false,
        };
    }

    return {
        probability: fused,
        discrepancy,
        status: 'ok',
        accepted: true,
    };
}

export function evaluateChoiceWithRejection(answer, minConfidence = 0.55, minMargin = 0.15) {
    if (!answer || typeof answer !== 'object' || !answer.choice) {
        return { accepted: false, choice: null, confidence: 0, margin: 0, reason: 'missing' };
    }
    const probs = answer.probabilities || {};
    const top1 = Object.hasOwn(probs, answer.choice) ? clampProb(probs[answer.choice]) : clampProb(answer.confidence);
    const top2 = Math.max(0, ...Object.entries(probs).filter(([choice]) => choice !== answer.choice).map(([, v]) => clampProb(v)));
    const margin = top1 - top2;
    const accepted = top1 >= minConfidence && margin >= minMargin;
    return {
        accepted,
        choice: answer.choice,
        confidence: top1,
        margin,
        reason: accepted ? 'ok' : top1 < minConfidence ? 'low_confidence' : 'low_margin',
    };
}

export function evaluateScoreDistribution(answer, highLevelThreshold = 3) {
    if (!answer || typeof answer !== 'object') {
        return { score: 0, expectedScore: 0, tailProb: 0, confidence: 0 };
    }
    const probs = Array.isArray(answer.probabilities) ? answer.probabilities.map(clampProb) : [];
    let expected = Number(answer.score || 0);
    let tailProb = 0;

    if (probs.length > 0) {
        expected = probs.reduce((acc, p, idx) => acc + p * idx, 0);
        tailProb = probs.reduce((acc, p, idx) => (idx >= highLevelThreshold ? acc + p : acc), 0);
    }

    return {
        score: Number(answer.score || 0),
        expectedScore: Number(expected.toFixed(3)),
        tailProb: Number(tailProb.toFixed(4)),
        confidence: clampProb(answer.confidence),
    };
}

export function updateHysteresisState(prevState, probability, options = {}) {
    const enterThreshold = options.enterThreshold ?? 0.80;
    const exitThreshold = options.exitThreshold ?? 0.45;
    const exitConsecutiveTurns = options.exitConsecutiveTurns ?? 2;

    const prev = prevState || { active: false, belowCount: 0, lastProb: 0 };
    const p = clampProb(probability);

    if (!prev.active) {
        if (p >= enterThreshold) {
            return { active: true, belowCount: 0, lastProb: p, transition: 'entered' };
        }
        return { active: false, belowCount: 0, lastProb: p, transition: 'below_enter' };
    }

    if (p <= exitThreshold) {
        const nextBelow = (prev.belowCount || 0) + 1;
        if (nextBelow >= exitConsecutiveTurns) {
            return { active: false, belowCount: 0, lastProb: p, transition: 'exited' };
        }
        return { active: true, belowCount: nextBelow, lastProb: p, transition: 'hysteresis_hold' };
    }

    return { active: true, belowCount: 0, lastProb: p, transition: 'stay_active' };
}

/**
 * 首尾均衡采样事件：确保长文本开头与结尾的事件都进入探针，绝不丢弃末尾！(R09)
 */
function pickBalancedEvents(events, limit) {
    if (events.length <= limit) return events;
    if (limit <= 1) return [events[events.length - 1]];
    const picked = [];
    const used = new Set();
    for (let i = 0; i < limit; i++) {
        const idx = Math.round((i * (events.length - 1)) / (limit - 1));
        if (!used.has(idx)) {
            used.add(idx);
            picked.push(events[idx]);
        }
    }
    return picked;
}

export function buildCoreSceneProbes(events = [], options = {}) {
    const enableContrastiveCheck = options.enableContrastiveCheck !== false;
    const maxEventProbes = Math.max(2, Number(options.maxEventProbes) || 3);
    const questions = {};
    const probeMeta = {};

    const mainNarrativeEvents = events.filter((e) => e.channel !== 'ooc' && e.scene !== 'meanwhile');
    const requiredEventIds = new Set(options.requiredEventIds || []);
    const requiredEvents = events.filter((e) => e.channel !== 'ooc' && requiredEventIds.has(e.id));
    const activeEvents = [...new Set([...pickBalancedEvents(mainNarrativeEvents, maxEventProbes), ...requiredEvents])];

    for (const ev of activeEvents) {
        const prefix = `ev_${ev.id}`;

        questions[`${prefix}_now_real`] = {
            type: 'noul',
            instructions: `仅针对事件片段 [${ev.id}]：该事件是否正在当前剧情现实中在其所属场景中真实发生（而非回忆、倒叙、梦境、幻觉、假设或单纯设想）？`,
            criteria: {
                true_description: `[${ev.id}] 描写的是当下此刻正在现实世界中发生的真实动作或对话。`,
                false_description: `[${ev.id}] 属于过去的回忆、梦境、幻觉、心理假设、未来计划或比喻，并未在此刻现实发生。`,
            },
        };
        probeMeta[`${prefix}_now_real`] = { kind: 'event_now_real', eventId: ev.id };

        questions[`${prefix}_public`] = {
            type: 'noul',
            instructions: `仅针对事件片段 [${ev.id}]：该事件是否属于在场其他角色能够听见或看见的公开言行（排除背身偷藏、避开他人视线的动作、私语与内心独白）？`,
            criteria: {
                true_description: `[${ev.id}] 是说出口的台词、可被旁人观察到的肢体动作或公开环境变化。`,
                false_description: `[${ev.id}] 有意避开旁人感知的隐秘动作、私下传话，或只发生在心里的独白，在场旁观者无法感知。`,
            },
        };
        probeMeta[`${prefix}_public`] = { kind: 'event_public', eventId: ev.id };

        questions[`${prefix}_attack`] = {
            type: 'noul',
            instructions: `仅针对事件片段 [${ev.id}]：是否已经启动实质性的物理攻击、武器挥砍、法术施放或生死搏斗动作？`,
            criteria: {
                true_description: `[${ev.id}] 明确描写了正在实施的攻击、射击、刺击、格斗交锋或施法打击。`,
                false_description: `[${ev.id}] 仅为平静站立、对视、口头争执、回忆往事或尚未动手的戒备。`,
            },
        };
        probeMeta[`${prefix}_attack`] = { kind: 'event_attack', eventId: ev.id };

        if (enableContrastiveCheck) {
            questions[`${prefix}_nonreal_chk`] = {
                type: 'noul',
                instructions: `仅针对事件片段 [${ev.id}]：它在其所属场景中是否纯粹属于过去回忆、梦境、幻觉或未发生的心理假设？`,
                criteria: {
                    true_description: `[${ev.id}] 仅是过去回忆、梦境、幻觉、比喻或假设推演。`,
                    false_description: `[${ev.id}] 是在当下现实中正在发生的真实事件。`,
                },
            };
            probeMeta[`${prefix}_nonreal_chk`] = { kind: 'event_nonreal_chk', eventId: ev.id };
        }
    }

    questions.sc_reality = {
        type: 'choice',
        instructions: '判断 <LATEST_ACTION> 主场景核心剧情所处的叙事现实层级（若关键对话或事件发生在梦境、幻觉或回忆中，即使首尾出现入睡、惊醒或回过神来的过渡动作，仍应归类为对应的非现实层级）。',
        criteria: {
            main_reality: '核心剧情、对话与关键动作均在当前主时间线现实中真实发生（不含梦境/幻觉/回忆中的虚构戏份）',
            flashback: '包含或主要描写过去的回忆、倒叙或脑海闪回（即使首尾有现实过渡）',
            dream_illusion: '包含或主要描写梦境、噩梦、幻觉或精神幻象（即使开头睡着或结尾惊醒）',
            hypothetical: '假设推演、未来计划或脑内模拟',
            ooc_meta: '主要是玩家 OOC 元指令而非剧情本身',
        },
    };
    probeMeta.sc_reality = { kind: 'scene_reality' };

    questions.sc_tension = {
        type: 'score',
        instructions: '评估 <LATEST_ACTION> 发生后的当前场景情绪张力与潜在危险程度。',
        criteria: [
            '完全轻松日常，无明显冲突或威胁',
            '存在轻微不安、尴尬或暗流涌动',
            '明显紧张对峙、语言交锋或警觉防备',
            '高度敌意、激烈冲突或一触即发的危险',
            '生死攸关的剧烈战斗或极端危机',
        ],
    };
    probeMeta.sc_tension = { kind: 'scene_tension' };

    questions.sc_deception = {
        type: 'noul',
        instructions: '在 <LATEST_ACTION> 中，是否存在角色说反话、刻意隐瞒真相、伪装态度或撒谎的行为？',
        criteria: {
            true_description: '表面言行与内心真实想法矛盾、故意撒谎、装傻、隐瞒关键事实。',
            false_description: '表里如一的坦诚对话或普通动作描写。',
        },
    };
    probeMeta.sc_deception = { kind: 'scene_deception' };

    questions.sc_hostility = {
        type: 'score',
        instructions: '评估 <LATEST_ACTION> 中显露出的潜在或公开敌意强度。',
        criteria: [
            '友善、平和或中立，无敌意',
            '轻微不满、冷淡或戒备',
            '明显排斥、讥讽或隐蔽敌意',
            '强烈敌意、威胁或蓄意伤害意图',
            '毫不掩饰的杀意或直接攻击敌意',
        ],
    };
    probeMeta.sc_hostility = { kind: 'scene_hostility' };

    return { questions, probeMeta, activeEvents };
}

export function summarizeCoreSceneAnswers(answers = {}, activeEvents = [], options = {}) {
    const eventAssessments = [];
    let bestCombatScore = 0;
    let conflictCount = 0;

    for (const ev of activeEvents) {
        const prefix = `ev_${ev.id}`;
        const rawNowReal = answers[`${prefix}_now_real`]?.noul;
        const rawPublic = answers[`${prefix}_public`]?.noul;
        const rawAttack = answers[`${prefix}_attack`]?.noul;
        const rawContrast = answers[`${prefix}_nonreal_chk`]?.noul;

        let nowReal = typeof rawNowReal === 'number' ? clampProb(rawNowReal) : 0.5;
        let nowRealStatus = typeof rawNowReal === 'number' ? 'ok' : 'missing';
        if (typeof rawNowReal === 'number' && typeof rawContrast === 'number') {
            const pair = fuseContrastivePair(rawNowReal, rawContrast);
            nowReal = pair.probability;
            nowRealStatus = pair.status;
            if (pair.status === 'conflict' && ev.scene !== 'meanwhile') conflictCount += 1;
        }

        const isPublic = typeof rawPublic === 'number' ? clampProb(rawPublic) : 0.5;
        const isAttack = typeof rawAttack === 'number' ? clampProb(rawAttack) : 0.01;
        const combatScore = Number((nowReal * isAttack).toFixed(4));
        if (ev.scene !== 'meanwhile' && nowRealStatus === 'ok' && combatScore > bestCombatScore) bestCombatScore = combatScore;

        eventAssessments.push({
            id: ev.id,
            scene: ev.scene || 'main',
            channel: ev.channel,
            speaker: ev.speaker,
            text: ev.text,
            nowReal: Number(nowReal.toFixed(4)),
            nowRealStatus,
            realityCrossChecked: typeof rawNowReal === 'number' && typeof rawContrast === 'number',
            isPublic: Number(isPublic.toFixed(4)),
            isAttack: Number(isAttack.toFixed(4)),
            combatScore,
        });
    }

    const realityEval = evaluateChoiceWithRejection(answers.sc_reality, 0.5, 0.12);
    const tensionEval = evaluateScoreDistribution(answers.sc_tension, 3);
    const hostilityEval = evaluateScoreDistribution(answers.sc_hostility, 3);
    const deceptionProb = clampProb(answers.sc_deception?.noul);

    const mainAssessments = eventAssessments.filter((ev) => ev.scene !== 'meanwhile');
    const hasStrongNonRealEvent = mainAssessments.some((ev) => ev.nowReal <= 0.25 && ev.nowRealStatus === 'ok');
    const hasStrongRealEvent = mainAssessments.some((ev) => ev.nowReal >= 0.70 && ev.nowRealStatus === 'ok');
    const hasConfirmedRealEvent = mainAssessments.some((ev) => ev.realityCrossChecked && ev.nowReal >= 0.70 && ev.nowRealStatus === 'ok');
    // 只有当所有事件都发生冲突或缺少清晰现实事件兜底时，才因单条无关句的轻微冲突否定整回合现实层
    const fatalConflict = conflictCount > 0 && !hasStrongRealEvent;

    let realityLayer = realityEval.choice || 'main_reality';
    let realityConfidence = realityEval.confidence;
    let realityAccepted = realityEval.accepted && !fatalConflict;

    // 5 分类协同确认：若 sc_reality 首选为 main_reality 且大幅领先次选 (margin >= 0.20, conf >= 0.42)，
    // 无任何非现实事件 (nowReal <= 0.25)，且至少一条主场景事件经正反双验确认为此刻现实 (nowReal >= 0.70)，则认可为当下现实
    if (
        !realityAccepted &&
        !fatalConflict &&
        realityLayer === 'main_reality' &&
        realityConfidence >= 0.42 &&
        realityEval.margin >= 0.20 &&
        !hasStrongNonRealEvent &&
        hasConfirmedRealEvent
    ) {
        realityAccepted = true;
    }

    // 跨层双保险：若场景级暂判 main_reality，但存在经正反双向校验明确为非现实的核心事件 (nowReal <= 0.25)，
    // 且场景概率分布已给出明确非现实信号，则自动将现实层级升级为最高非现实层，防止“入睡→梦境泄密→惊醒”穿透！
    if (realityLayer === 'main_reality' && hasStrongNonRealEvent) {
        const probs = answers.sc_reality?.probabilities || {};
        const nonRealCandidates = ['dream_illusion', 'flashback', 'hypothetical', 'ooc_meta']
            .map((k) => ({ key: k, prob: clampProb(probs[k]) }))
            .sort((a, b) => b.prob - a.prob);
        const nonRealSum = nonRealCandidates.reduce((acc, item) => acc + item.prob, 0);
        if (nonRealCandidates[0].prob >= 0.15 || nonRealSum >= 0.20) {
            realityLayer = nonRealCandidates[0].key;
            realityConfidence = Math.max(realityConfidence, nonRealCandidates[0].prob);
            realityAccepted = conflictCount === 0;
        }
    }

    const combatEnterThreshold = options.enterThreshold ?? 0.72;
    const combatActive = realityAccepted && realityLayer === 'main_reality' && bestCombatScore >= combatEnterThreshold;

    return {
        realityLayer,
        realityConfidence: Number(realityConfidence.toFixed(4)),
        realityAccepted,
        combatScore: Number(bestCombatScore.toFixed(4)),
        combatActive,
        tensionScore: tensionEval.expectedScore,
        tensionTailProb: tensionEval.tailProb,
        hostilityScore: hostilityEval.expectedScore,
        hostilityTailProb: hostilityEval.tailProb,
        deceptionProb: Number(deceptionProb.toFixed(4)),
        conflictCount,
        events: eventAssessments,
    };
}
