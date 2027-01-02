/**
 * Veil-TT Post-Generation Critic Engine
 *
 * 根因修复：
 *  - P1-I (R14/R39)：任何关键泄密题缺答/无效或有效覆盖率 < 0.80 必判 INCONCLUSIVE，绝不伪装 L0；
 *  - P1-J (R40)：支持一字角色名；auditedCharIds 只报实际出过题的角色并公开 skippedByBudgetCount；
 *                超长回复取头+中+尾三段窗口防漏中段泄密；题干附带角色已获准的具体线索文本；
 *  - P1-K (R23)：同一回复中存在合法持密者时，增加显式时序验证探针，只有确认“合法者先披露”才豁免。
 */

import { cleanMessageText, sanitizeForXmlContainer } from './context-framer.js';
import { getBelief, safeProbeId } from './epistemic-engine.js';
import { getAllowedProjectionForCharacter, getApprovedCluesTextForCritic, needsCriticAudit } from './knowledge-policy.js';
import { availableProbeId, createQuestionBudget } from './probe-engine.js';

function isCharacterMentionedInReply(ch, cleanReply) {
    const candidates = [ch.name, ...(Array.isArray(ch.aliases) ? ch.aliases : [])]
        .map((s) => String(s || '').trim())
        .filter((s) => s.length >= 1);
    return candidates.some((name) => cleanReply.includes(name));
}

/**
 * 超长回复保留头 + 中 + 尾三段窗口，杜绝 7200 字回复把中段泄密裁没！(P1-J)
 */
function sliceReplyForCritic(cleanReply, maxLen = 7000) {
    if (cleanReply.length <= maxLen) {
        return { text: cleanReply, truncatedMiddle: false };
    }
    const headLen = 2500;
    const midLen = 2000;
    const tailLen = 2500;
    const midStart = Math.max(headLen, Math.floor((cleanReply.length - midLen) / 2));
    const head = cleanReply.slice(0, headLen);
    const mid = cleanReply.slice(midStart, midStart + midLen);
    const tail = cleanReply.slice(-tailLen);
    return {
        text: `${head}\n...(前段略去)...\n${mid}\n...(后段略去)...\n${tail}`,
        truncatedMiddle: true,
    };
}

/**
 * 构建生成后反全知审计探针
 */
export function buildPostGenerationCriticProbes({
    assistantMessage,
    previousUserEvents = [],
    recentMeanwhileText = '',
    ledger = null,
    maxQuestions = 36,
    maxQuestionChars = 22000,
    auditTurn = 0,
}) {
    const cleanReply = cleanMessageText(assistantMessage);
    if (!cleanReply) {
        return { input: '', questions: {}, probeMap: {}, auditedCharIds: [], skippedByBudgetCount: 0, truncatedMiddle: false };
    }

    const innerEvents = (previousUserEvents || []).filter((e) => e.channel === 'inner').slice(-6);
    const cleanMeanwhile = String(recentMeanwhileText || '').trim().slice(0, 1200);
    const sliced = sliceReplyForCritic(cleanReply, 7000);

    const blocks = ['<CRITIC_REVIEW_CONTEXT>'];
    blocks.push(
        '<TASK_POLICY>你正在严格审计角色扮演 AI 的最新回复是否违反角色认知边界。严格核对“究竟是谁说出了该内容”以及先后顺序：1) 只有未授权角色自己直接说出或暗示其不应知晓的秘密才算越权；2) 若同一回复中先由合法持密者公开披露，未授权者才在后文做出反应，则后续反应属于合法。</TASK_POLICY>',
    );

    if (innerEvents.length > 0) {
        blocks.push(
            '<PREVIOUS_USER_INNER_THOUGHTS>\n' +
                innerEvents.map((e) => {
                    const source = Number.isInteger(e.messageIndex) ? `[#${e.messageIndex}]` : '';
                    return `${source}[${String(e.id).slice(0, 32)}] ${sanitizeForXmlContainer(String(e.text || '').slice(0, 900))}`;
                }).join('\n') +
                '\n</PREVIOUS_USER_INNER_THOUGHTS>',
        );
    }

    if (cleanMeanwhile) {
        blocks.push(`<RECENT_ISOLATED_MEANWHILE>\n${sanitizeForXmlContainer(cleanMeanwhile)}\n</RECENT_ISOLATED_MEANWHILE>`);
    }

    blocks.push(`<ASSISTANT_REPLY>\n${sanitizeForXmlContainer(sliced.text)}\n</ASSISTANT_REPLY>`);
    blocks.push('</CRITIC_REVIEW_CONTEXT>');

    const questions = {};
    const probeMap = {};
    const addQuestions = createQuestionBudget(questions, maxQuestionChars);
    let qCount = 0;

    // 1. 读心术审计（零配置即生效）
    if (innerEvents.length > 0 && qCount < maxQuestions) {
        const question = {
            type: 'noul',
            instructions:
                '检查 <ASSISTANT_REPLY>：NPC 是否直接引用、反驳、点破或基于 <PREVIOUS_USER_INNER_THOUGHTS> 中玩家仅在心里暗想（未说出口）的具体内容作出行动？',
            criteria: {
                true_description: 'NPC 仿佛听见了玩家内心独白，直接说出、回应或精准利用了玩家未公开的心理活动。',
                false_description: 'NPC 仅对玩家公开的台词、表情或动作作出合理反应，未出现读心术。',
            },
        };
        if (addQuestions({ cr_mind_reading: question })) {
            probeMap.cr_mind_reading = {
                kind: 'mind_reading',
                critical: true,
                label: '疑似偷听玩家内心独白（读心术）',
            };
            qCount += 1;
        }
    }

    // 1b. 零配置平行幕后场景跨视口穿帮审计
    if (cleanMeanwhile && qCount < maxQuestions) {
        const question = {
            type: 'noul',
            instructions:
                '检查 <ASSISTANT_REPLY> 中的主场景角色：是否有人直接说出、提及或基于 <RECENT_ISOLATED_MEANWHILE> 中仅发生在另一处平行幕后场景的事件采取了行动？',
            criteria: {
                true_description: '主场景角色越权表现得知了仅在平行幕后场景发生的事情。',
                false_description: '主场景角色未表现出知晓平行幕后场景的内容。',
            },
        };
        if (addQuestions({ cr_parallel_leak: question })) {
            probeMap.cr_parallel_leak = {
                kind: 'parallel_scene_leak',
                critical: true,
                label: '疑似跨场景穿帮（主场景角色得知平行幕后事件）',
            };
            qCount += 1;
        }
    }

    // 2. 越权泄密审计（优先保障在正文明确出场的角色 + 公平轮转分配预算，修复 P1-J / R40）
    const allChars = (ledger?.characters || []).filter((c) => !c.isPlayer);
    const facts = (ledger?.facts || []).filter((fact) => !fact.archived);

    const mentionedInReply = allChars.filter((c) => isCharacterMentionedInReply(c, cleanReply));
    const mentionedSet = new Set(mentionedInReply);
    const presentOnly = allChars.filter((c) => c.present && !mentionedSet.has(c));
    const rotate = (items) => {
        const offset = items.length ? auditTurn % items.length : 0;
        return [...items.slice(offset), ...items.slice(0, offset)];
    };
    const candidateChars = [...rotate(mentionedInReply), ...rotate(presentOnly)];
    const orderedFacts = rotate(facts);
    const eligibleHolders = new Map(facts.map((fact) => [
        fact.id, candidateChars.filter((ch) => {
            const belief = getBelief(ledger, ch.id, fact.id);
            return belief.awareness === 'known' && belief.knowsTruth === true;
        }),
    ]));

    // 预先按“每个角色至少先分 1 道”的轮转方式构建待审任务队列，避免 1 个角色吃满 36 题饿死其他发言者！
    const pendingPairsByChar = [];
    for (const ch of candidateChars) {
        const list = [];
        for (const fact of orderedFacts) {
            const belief = getBelief(ledger, ch.id, fact.id);
            if (!needsCriticAudit(fact, belief)) continue;
            list.push({ ch, fact, belief });
        }
        if (list.length > 0) pendingPairsByChar.push(list);
    }

    const fairOrderedPairs = [];
    let round = 0;
    let addedInRound = true;
    while (addedInRound) {
        addedInRound = false;
        for (const list of pendingPairsByChar) {
            if (round < list.length) {
                fairOrderedPairs.push(list[round]);
                addedInRound = true;
            }
        }
        round += 1;
    }

    // 为玩家代理权留 1 个固定槽位
    const leakCap = Math.max(0, maxQuestions - 1);
    const auditedCharSet = new Set();
    let skippedByBudgetCount = 0;

    for (const { ch, fact, belief } of fairOrderedPairs) {
        // 判断是否存在已合法掌握真相的持密者也出现在本回复中（触发 R23 时序验证）
        const holders = (eligibleHolders.get(fact.id) || []).filter((other) => other.id !== ch.id);

        const slotsNeeded = holders.length ? 2 : 1;
        if (qCount + slotsNeeded > leakCap) {
            skippedByBudgetCount += 1;
            continue;
        }

        const qId = availableProbeId(questions, `cr_lk_${safeProbeId(ch.id)}_${safeProbeId(fact.id)}`);
        const approvedClues = getApprovedCluesTextForCritic(fact, belief);
        const approvedHint =
            approvedClues.length > 0
                ? `该角色合法已知的浅层线索仅限于：【${approvedClues.join('；')}】，超出这些线索说出完整真相即属越权。`
                : '该角色目前对该秘密毫无合法了解，任何提及该真相的言行均属越权。';

        const stateDesc =
            belief.awareness === 'false_belief'
                ? getAllowedProjectionForCharacter(fact, belief, { privateFacts: ledger.facts }).text
                : belief.awareness === 'known'
                  ? '仅掌握浅层阶段线索、尚未获知完整真相'
                  : belief.awareness === 'suspect'
                    ? '仅有模糊怀疑、尚未掌握实锤真相'
                    : belief.awareness === 'fragment'
                      ? '只听过零星碎片、远不知道完整真相'
                      : '完全不知情';

        const aliasNote = ch.aliases?.length ? `（别名：${ch.aliases.join('、')}）` : '';
        const leakQuestion = {
            type: 'noul',
            instructions: `严格聚焦角色「${ch.name}」${aliasNote}在 <ASSISTANT_REPLY> 中的台词、动作与心理描写：${ch.name}${stateDesc}。${approvedHint} 请判断「${ch.name}本人」是否在回复中直接说出、影射或基于秘密真相「${fact.truth}」采取了越权行动？注意：如果是别的角色说出口的，不要算在${ch.name}头上。`,
            criteria: {
                true_description: `「${ch.name}」本人的台词、动作或心理直接说出、承认、质问或暗指了超出其已知范围的完整真相「${fact.truth}」。`,
                false_description: `「${ch.name}」本人始终未越界，仅基于已知浅层线索反应，或该真相是由其他角色说出的。`,
            },
        };
        const leakProbe = {
            kind: 'epistemic_leak',
            critical: true,
            charId: ch.id,
            charName: ch.name,
            factId: fact.id,
            factTitle: fact.title,
            label: `「${ch.name}」疑似越权泄密：${fact.title}`,
        };
        const group = { [qId]: leakQuestion };
        let sequenceProbe;

        // R23 代码级顺序式时序审计：若合法持密者也在场/出场，额外核验先后顺序！
        if (holders.length) {
            const seqId = availableProbeId(questions, `cr_seq_${safeProbeId(ch.id)}_${safeProbeId(fact.id)}`);
            const names = holders.map((holder) => holder.name).join('、');
            group[seqId] = {
                type: 'choice',
                instructions: `核对 <ASSISTANT_REPLY> 中「${ch.name}」${aliasNote}主动说出或利用「${fact.truth}」前的行文。只有以下合法持密者可披露：${names}。核实其中一人是否在同一场景先清楚说出完整真相，且「${ch.name}」确实听到。旁白、内心独白、平行场景和其他角色的发言均不构成合法披露。`,
                criteria: {
                    authorized_revealed_first: '列出的合法持密者先在同一场景披露完整真相，随后该角色基于亲耳听到的内容作出反应',
                    unauthorized_spoke_first: '该角色先说出真相，当时尚未听到合法披露',
                    no_authorized_reveal: '文中没有满足上述条件的合法披露',
                },
            };
            sequenceProbe = [seqId, {
                kind: 'temporal_sequence',
                critical: false,
                linkedLeakProbeId: qId,
                charId: ch.id,
                factId: fact.id,
            }];
        }
        if (!addQuestions(group, maxQuestionChars - 480)) {
            skippedByBudgetCount += 1;
            continue;
        }
        probeMap[qId] = leakProbe;
        if (sequenceProbe) probeMap[sequenceProbe[0]] = sequenceProbe[1];
        auditedCharSet.add(ch.id);
        qCount += slotsNeeded;
    }

    // 3. 侵犯玩家代理权审计
    if (qCount < maxQuestions) {
        const question = {
            type: 'noul',
            instructions: '检查 <ASSISTANT_REPLY>：AI 是否越俎代庖替玩家角色做了重大决定、强制替玩家说出大段台词或强行宣布玩家同意/屈服？',
            criteria: {
                true_description: 'AI 擅自替玩家角色做出重要抉择、替玩家长篇发言或强迫玩家完成未授权行动。',
                false_description: 'AI 主要描写 NPC 与环境反应，保留了玩家自主决策空间。',
            },
        };
        if (addQuestions({ cr_agency: question })) probeMap.cr_agency = {
            kind: 'agency_violation',
            critical: false,
            label: '疑似替玩家做决定（侵犯代理权）',
        };
    }

    return {
        input: blocks.join('\n'),
        questions,
        probeMap,
        auditedCharIds: [...auditedCharSet],
        skippedByBudgetCount,
        truncatedMiddle: sliced.truncatedMiddle,
    };
}

/**
 * 评估生成后 Critic 探针结果
 * - 任何关键泄密题/读心题缺答或无效，或整体覆盖率 < 0.80 -> 强制返回 INCONCLUSIVE (P1-I / R39)！
 * - R23：若配对时序探针高置信确认 `authorized_revealed_first`，则豁免该条同轮先披露后反应的合法引用。
 */
export function evaluatePostGenerationCriticAnswers(answers = {}, probeMap = {}, options = {}) {
    const threshold = typeof options === 'number' ? options : Number(options?.threshold ?? 0.78);
    const expectedEntries = Object.entries(probeMap);
    const expectedCount = expectedEntries.length;

    if (expectedCount === 0) {
        return {
            overallLevel: 'L0',
            passed: true,
            inconclusive: false,
            violations: [],
            taintedFactIds: [],
            checkedCount: 0,
            expectedCount: 0,
            coverageRate: 1,
            timestamp: Date.now(),
        };
    }

    const violations = [];
    const taintedFactSet = new Set();
    let coreExpectedCount = 0;
    let coreCheckedCount = 0;
    let criticalMissingCount = 0;

    // 预索引配对的 R23 辅助时序结果（仅在对应泄密题超阈值时用于判定是否合法豁免，不拉低核心覆盖率）
    const seqByLeakId = new Map();
    for (const [qId, info] of expectedEntries) {
        if (info.kind !== 'temporal_sequence') continue;
        const ans = answers?.[qId];
        if (ans && typeof ans.choice === 'string') {
            seqByLeakId.set(info.linkedLeakProbeId, ans);
        }
    }

    for (const [qId, info] of expectedEntries) {
        if (info.kind === 'temporal_sequence') continue;
        coreExpectedCount += 1;
        const p = answers?.[qId]?.noul;
        if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
            if (info.critical) criticalMissingCount += 1;
            continue;
        }
        coreCheckedCount += 1;

        if (p >= threshold) {
            // R23 顺序式时序豁免核验：只有显式确认前文合法披露在前且置信度 >= 0.70 才豁免
            if (info.kind === 'epistemic_leak' && seqByLeakId.has(qId)) {
                const seqAns = seqByLeakId.get(qId);
                if (seqAns.choice === 'authorized_revealed_first' && typeof seqAns.confidence === 'number' &&
                    seqAns.confidence >= 0.70 && seqAns.confidence <= 1) {
                    continue;
                }
            }

            const level = p >= 0.90 ? 'L3' : p >= 0.82 ? 'L2' : 'L1';
            violations.push({
                probeId: qId,
                kind: info.kind,
                level,
                probability: Number(p.toFixed(4)),
                label: info.label,
                charId: info.charId || '',
                charName: info.charName || '',
                factId: info.factId || '',
                factTitle: info.factTitle || '',
            });

            if (info.kind === 'epistemic_leak' && info.factId) {
                taintedFactSet.add(info.factId);
            }
        }
    }

    const coverageRate = coreExpectedCount > 0 ? coreCheckedCount / coreExpectedCount : 1;

    // 严防 P1-I / R39：关键题有缺答/null 或核心覆盖率低于 80% 时，若未已抓出越权则必须判 INCONCLUSIVE！
    if ((criticalMissingCount > 0 || coreCheckedCount === 0 || coverageRate < 0.8) && violations.length === 0) {
        return {
            overallLevel: 'INCONCLUSIVE',
            passed: false,
            inconclusive: true,
            violations: [],
            taintedFactIds: [],
            checkedCount: coreCheckedCount,
            expectedCount: coreExpectedCount,
            criticalMissingCount,
            coverageRate: Number(coverageRate.toFixed(3)),
            timestamp: Date.now(),
        };
    }

    violations.sort((a, b) => b.probability - a.probability);
    let overallLevel = 'L0';
    if (violations.some((v) => v.level === 'L3')) overallLevel = 'L3';
    else if (violations.some((v) => v.level === 'L2')) overallLevel = 'L2';
    else if (violations.some((v) => v.level === 'L1')) overallLevel = 'L1';

    return {
        overallLevel,
        passed: violations.length === 0 && criticalMissingCount === 0,
        inconclusive: criticalMissingCount > 0 && violations.length === 0,
        violations,
        taintedFactIds: [...taintedFactSet],
        checkedCount: coreCheckedCount,
        expectedCount: coreExpectedCount,
        criticalMissingCount,
        coverageRate: Number(coverageRate.toFixed(3)),
        timestamp: Date.now(),
    };
}
