/**
 * Veil-TT Epistemic Engine
 *
 * 根因修复：
 *  - P0-B (R26/R27)：支持 taintedFactIds（当 AI 回复发生越权泄密时，阻断旁听者借非法来源升级）；
 *  - P1-B (R37)：存在 <meanwhile> 时按场景分别提问主场景与平行场景的提及等级，缺失证据时保守拦截；
 *  - P1-E (R38)：现实层拒识（梦境/回忆/假设/OOC）同时阻断 presenceUpdates，防止梦里招魂；
 *  - P2-15：safeProbeId 加稳定短哈希防中文/长 ID 截断碰撞。
 */

import { shortHash } from './store.js';
import { normalizeCharacterName } from './auto-discovery.js';
import { cleanRosterLocation, inferSpatialPresence } from './external-roster.js';
import {
    AWARENESS_STATES,
    PRESENCE_MARK_ABSENT,
    PRESENCE_MARK_PRESENT,
    evaluateLearningAuthorization,
    getAllowedProjectionForCharacter,
    isSafeFalseNarrative,
    containsPrivateTruth,
    createPrivateTruthMatcher,
    listPrivateProjectionFacts,
    normalizeBelief,
    normalizeFact,
} from './knowledge-policy.js';
import { createEmptyBranchLedger } from './branch-ledger.js';
import { availableProbeId, createQuestionBudget } from './probe-engine.js';

export const AWARENESS_LEVELS = AWARENESS_STATES;

export function createEmptyEpistemicLedger(chatId = 'default') {
    return createEmptyBranchLedger(chatId);
}

/**
 * 内置独立试玩剧本（公爵毒酒案）
 */
export function createDemoMysteryPreset(chatId = 'demo_sandbox') {
    const ledger = createEmptyBranchLedger(chatId);
    ledger.characters = [
        { id: 'duke', name: '公爵', aliases: ['亚瑟公爵'], isPlayer: false, present: true, initialPresent: true },
        { id: 'queen', name: '王后', aliases: ['伊莎贝拉'], isPlayer: false, present: true, initialPresent: true },
        { id: 'detective', name: '侦探', aliases: ['福尔摩斯', '调查官'], isPlayer: false, present: false, initialPresent: false },
        { id: 'guard', name: '卫兵', aliases: ['侍卫'], isPlayer: false, present: false, initialPresent: false },
    ];
    ledger.facts = [
        normalizeFact({
            id: 'secret_duke_poison',
            title: '国王毒酒案真相',
            publicLabel: '国王暴毙一事',
            truth: '公爵亲自准备了毒酒并毒死了国王',
            sensitivity: 'secret',
            clues: [
                { id: 'c0', level: 0, text: '国王已经突然暴毙身亡。' },
                { id: 'c1', level: 1, text: '宫廷中隐约流传国王可能并非病死，或许与饮酒有关。' },
                { id: 'c2', level: 2, text: '门外有人隐约听见屋内提起“毒酒”二字，但未听清完整语句。' },
                { id: 'c3', level: 3, text: '已有可靠迹象表明公爵与那杯毒酒存在直接关联。' },
            ],
            falseNarrative: '国王是突发心脏恶疾自然病逝，与公爵毫无关系。',
        }),
        normalizeFact({
            id: 'secret_queen_letter',
            title: '王后密信',
            publicLabel: '王后暗藏的物件',
            truth: '王后暗中掌握了一封能够证明公爵阴谋的密信',
            sensitivity: 'secret',
            clues: [{ id: 'c0', level: 0, text: '王后似乎在暗中隐瞒着某件重要物件。' }],
            falseNarrative: '王后手上没有任何实质证据。',
        }),
    ];
    ledger.manualFacts = structuredClone(ledger.facts);

    ledger.initialBeliefs = {
        'duke::secret_duke_poison': normalizeBelief({
            awareness: 'known',
            maxClueLevel: 3,
            acquiredClueIds: ['c0', 'c1', 'c2', 'c3'],
            knowsTruth: true,
            evidence: '初始设定：公爵是策划者',
        }),
        'queen::secret_duke_poison': normalizeBelief({
            awareness: 'suspect',
            maxClueLevel: 1,
            acquiredClueIds: ['c0', 'c1'],
            knowsTruth: false,
            evidence: '初始设定：王后怀疑国王死因',
        }),
        'detective::secret_duke_poison': normalizeBelief({
            awareness: 'unaware',
            maxClueLevel: -1,
            knowsTruth: false,
            evidence: '初始设定：尚未调查到此案',
        }),
        'guard::secret_duke_poison': normalizeBelief({
            awareness: 'false_belief',
            maxClueLevel: -1,
            knowsTruth: false,
            falseText: '国王是突发心脏恶疾自然病逝，与公爵毫无关系。',
            evidence: '初始设定：听信官方掩盖通报',
        }),
        'queen::secret_queen_letter': normalizeBelief({
            awareness: 'known',
            maxClueLevel: 0,
            acquiredClueIds: ['c0'],
            knowsTruth: true,
            evidence: '初始设定：王后亲手藏匿密信',
        }),
        'duke::secret_queen_letter': normalizeBelief({
            awareness: 'unaware',
            maxClueLevel: -1,
            knowsTruth: false,
        }),
    };

    ledger.beliefs = structuredClone(ledger.initialBeliefs);
    return ledger;
}

export function beliefKey(charId, factId) {
    return `${charId}::${factId}`;
}

export function getBelief(ledger, charId, factId) {
    const raw = ledger?.beliefs?.[beliefKey(charId, factId)];
    return normalizeBelief(raw);
}

function matchesCharacterInText(ch, text) {
    if (!text) return false;
    const names = [ch.name, ...(Array.isArray(ch.aliases) ? ch.aliases : [])]
        .map((s) => String(s || '').trim())
        .filter((s) => s.length >= 1);
    const haystack = normalizeCharacterName(text);
    return names.some((name) => {
        const needle = normalizeCharacterName(name);
        if (!/[a-z0-9]/i.test(needle) || /\p{Script=Han}/u.test(needle)) return haystack.includes(needle);
        let start = haystack.indexOf(needle);
        while (start !== -1) {
            const end = start + needle.length;
            if (!/[a-z0-9_]/i.test(haystack[start - 1] || '') && !/[a-z0-9_]/i.test(haystack[end] || '')) return true;
            start = haystack.indexOf(needle, start + 1);
        }
        return false;
    });
}

function rosterLookup(directory) {
    const names = new Map();
    const aliases = new Map();
    const index = (map, key, entry) => {
        if (!key) return;
        map.set(key, map.has(key) && map.get(key) !== entry ? null : entry);
    };
    if (directory?.available) {
        for (const entry of directory.characters || []) {
            if (!entry || entry.archived) continue;
            index(names, normalizeCharacterName(entry.name), entry);
            for (const alias of entry.aliases || []) index(aliases, normalizeCharacterName(alias), entry);
        }
    }
    return (ch) => {
        const name = normalizeCharacterName(ch.name);
        if (names.has(name)) return names.get(name);
        const matches = new Set([aliases.get(name)]);
        for (const alias of [...(ch.aliases || []), ...(ch.mergedAliases || [])]) {
            const key = normalizeCharacterName(alias);
            matches.add(names.has(key) ? names.get(key) : aliases.get(key));
        }
        if (matches.has(null)) return null;
        matches.delete(undefined);
        return matches.size === 1 ? matches.values().next().value : null;
    };
}

function externalAbsences(characters, options, findRosterEntry) {
    const directory = options.mvuDirectory;
    const playerLocation = cleanRosterLocation(directory?.playerLocation) || cleanRosterLocation(directory?.currentLocation);
    const latestText = normalizeCharacterName(options.latestText);
    const conflicts = new Set();
    if (!playerLocation) return conflicts;
    for (const ch of characters) {
        if (ch.isPlayer || options.manualPresenceOverrides?.[ch.id]?.locked) continue;
        const entry = findRosterEntry(ch);
        if (entry?.presentHint !== false || inferSpatialPresence(playerLocation, entry.location) !== false) continue;
        const aliases = [...(ch.aliases || []), ...(ch.mergedAliases || []), entry.name, ...(entry.aliases || [])];
        if (!matchesCharacterInText({ name: ch.name, aliases }, latestText)) conflicts.add(ch.id);
    }
    return conflicts;
}

/**
 * 大账本热路径动态聚焦（支撑 48 人长局群像，0 延迟膨胀）：
 *  - <= 10 人时全量探针；
 *  - > 10 人时仅聚焦「异地仍在场 + 本轮正文提及（含外号/别名）+ 当前在场 + 名录标记同场 + 首次未核实自动角色」，
 *    远方休眠角色跳过本轮探针（0 题数开销），历史认知账本完整留档，再度出场瞬间唤醒！
 */
export function selectActiveProbeCharacters(characters = [], options = {}) {
    if (!Array.isArray(characters)) return characters;
    const latestText = String(options.latestText || '');
    const maxActiveChars = Math.max(8, Number(options.maxActiveChars) || 12);
    const findRosterEntry = options.findRosterEntry || rosterLookup(options.mvuDirectory);
    const conflicts = options.externalAbsences || externalAbsences(characters, options, findRosterEntry);
    const needsRecheck = (ch) => ch.present && conflicts.has(ch.id);
    if (characters.length <= 10) {
        return conflicts.size ? [...characters].sort((a, b) => Number(needsRecheck(b)) - Number(needsRecheck(a))) : characters;
    }

    const picked = [];
    const seen = new Set();
    const pushIf = (ch) => {
        if (!ch || seen.has(ch.id) || picked.length >= maxActiveChars) return;
        seen.add(ch.id);
        picked.push(ch);
    };

    // 换场时优先复核仍在场、外部名录显示已在异地的角色。
    for (const ch of characters) {
        if (needsRecheck(ch)) pushIf(ch);
    }
    // 本轮正文（含外号/别名）明确提及的角色
    if (latestText) {
        for (const ch of characters) {
            if (matchesCharacterInText(ch, latestText)) pushIf(ch);
        }
    }
    // 当前在场角色
    for (const ch of characters) {
        if (ch.present) pushIf(ch);
    }
    // 外部名录标为同场的角色。
    for (const ch of characters) {
        if (findRosterEntry(ch)?.presentHint === true) pushIf(ch);
    }
    // 尚未完成首次位置核实的自动角色
    for (const ch of characters) {
        if (ch.autoDiscovered && ch.presenceVerified === false) pushIf(ch);
    }

    // 兜底：若当前完全没人命中（如纯风景过渡句），保留最近活跃的前 4 人
    if (picked.length === 0) {
        const recentSorted = [...characters].sort((a, b) => (Number(b.lastActiveTurn) || 0) - (Number(a.lastActiveTurn) || 0));
        for (const ch of recentSorted.slice(0, 4)) pushIf(ch);
    }

    return picked;
}

/**
 * 构建带场景隔离、热路径动态聚焦与外号识别的认知更新探针
 */
export function buildEpistemicUpdateProbes(ledger, options = {}) {
    const questions = {};
    const probeMap = {};
    const maxQuestions = Math.max(0, Math.floor(options.maxQuestions ?? 40));
    const maxQuestionChars = options.maxQuestionChars ?? 24000;
    const addQuestions = createQuestionBudget(questions, maxQuestionChars);
    const hasMeanwhile = Boolean(options.hasMeanwhile);
    const taintedFactIds = options.taintedFactIds instanceof Set ? options.taintedFactIds : new Set(options.taintedFactIds || []);
    const blockedPairs = options.blockedPairs instanceof Set ? options.blockedPairs : new Set(options.blockedPairs || []);

    const candidates = options.candidateCharacters || [];
    const candidateIds = new Set(candidates.map((c) => c.id));
    const allCharacters = [...(ledger?.characters || []), ...candidates].filter((c) => !c.isPlayer);
    const findRosterEntry = rosterLookup(options.mvuDirectory);
    const conflicts = externalAbsences(allCharacters.filter((ch) => !candidateIds.has(ch.id)), {
        ...options, manualPresenceOverrides: ledger?.manualPresenceOverrides,
    }, findRosterEntry);
    const characters = selectActiveProbeCharacters(allCharacters, {
        ...options, findRosterEntry, externalAbsences: conflicts,
    });
    const privateFacts = (ledger?.facts || []).filter((f) => f.archived || f.sensitivity !== 'public');
    const recent = [options.latestText, ...(options.recentTexts || [])].map((text) => String(text || '').normalize('NFKC').toLowerCase());
    const turn = Number(options.messageIndex);
    const rosterNames = new Map(allCharacters.map((ch) => [normalizeCharacterName(ch.name), ch]));
    const rank = (fact) => {
        let score = (fact.autoDiscovered ? 0 : 12) + (fact.pinned ? 16 : 0);
        const evidence = String(fact.summary || fact.truth || '').split(/[，。！？：；,.;!?]+/u)
            .map((part) => part.trim()).filter((part) => part.length >= 4 && part.length <= 40);
        const labels = [fact.title, fact.publicLabel, ...(fact.entities || []), ...evidence]
            .map((label) => String(label || '').normalize('NFKC').toLowerCase().trim())
            .filter((label) => label.length >= 2);
        const matched = recent.findIndex((text) => labels.some((label) =>
            !rosterNames.has(normalizeCharacterName(label)) && matchesCharacterInText({ name: label }, text)));
        if (matched >= 0) {
            score += Math.max(8, 44 - matched * 6);
        } else if ((fact.entities || []).some((entity) => {
            const ch = rosterNames.get(normalizeCharacterName(entity));
            return ch && recent.some((text) => matchesCharacterInText(ch, text));
        })) {
            score += 8;
        }
        if (Number.isSafeInteger(fact.originTurn) && Number.isFinite(turn)) {
            score += Math.max(0, 12 - Math.max(0, turn - fact.originTurn) * 2);
        }
        return score;
    };
    const facts = (ledger?.facts || []).filter((f) => !f.archived).map((f) => ({
        ...normalizeFact(f),
        autoDiscovered: f.autoDiscovered === true,
    })).map((fact) => ({ fact, score: rank(fact) })).sort((a, b) => b.score - a.score).map(({ fact }) => fact);
    const coverFacts = facts.filter((fact) => fact.sensitivity !== 'public' && !taintedFactIds.has(fact.id));
    const coverQuotes = new Map();
    for (const ev of options.autoEpistemic && coverFacts.length ? options.events || [] : []) {
        if (coverQuotes.size >= 4) break;
        if (ev.scene !== 'main' || ev.channel !== 'dialogue' || ev.truncated || typeof ev.text !== 'string') continue;
        const quotes = [...ev.text.matchAll(/「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"]+)"/gu)];
        if (quotes.length !== 1) continue;
        const text = quotes[0].slice(1).find(Boolean).replace(/\s+/gu, ' ').trim();
        if (text.length < 8 || text.length > 120 || /(?:实情|真相|内幕)是/u.test(text) ||
            !isSafeFalseNarrative(text, privateFacts)) continue;
        coverQuotes.set(`misled_${ev.id}`, { eventId: ev.id, text });
    }
    const coverEventIds = new Set();
    // 即使尚无登记秘密，只要有追踪角色就构建物理在场探针（支撑全自动反全知！）
    if (characters.length === 0) {
        return { questions, probeMap };
    }

    let count = 0;

    // 1. 主场景物理在场探针（三态区分 + MVU 空间位置实时对照）
    const directory = options.mvuDirectory;
    const mvuCurLoc = cleanRosterLocation(directory?.playerLocation) || cleanRosterLocation(directory?.currentLocation);
    const spatialSourceLabel = directory?.sourceLabels?.length ? directory.sourceLabels.join('/').slice(0, 80) : 'MVU';
    const mainPresenceCap = hasMeanwhile ? Math.ceil(maxQuestions / 2) : maxQuestions;

    for (const ch of characters) {
        if (count >= mainPresenceCap) break;
        if (candidateIds.has(ch.id)) continue;
        const qId = availableProbeId(questions, `ep_pres_${safeProbeId(ch.id)}`);
        const aliasHint = ch.aliases?.length ? `（外号/别名：${ch.aliases.join('、')}）` : '';
        const lockedPresence = ledger?.manualPresenceOverrides?.[ch.id];
        const mvuCharLoc = lockedPresence?.locked && lockedPresence.present ? '' : cleanRosterLocation(findRosterEntry(ch)?.location);
        const spatialConflict = conflicts.has(ch.id);
        const mvuSpatialHint = mvuCharLoc
            ? `【${spatialSourceLabel}空间参考：${mvuCurLoc ? `主角在「${mvuCurLoc}」，` : ''}该角色在「${mvuCharLoc}」】`
            : '';
        const isUnverifiedAuto = Boolean(ch.autoDiscovered && ch.presenceVerified === false);
        const prevStateHint = spatialConflict
            ? '【名录明确标记异地，本轮正文未提及该角色，且没有手动锁定。旧的在场记录可能属于上一场景；除非正文明确证实其已到场，否则按离场 (false) 判定】'
            : isUnverifiedAuto
            ? '【新发现角色，尚无位置记录：请完全依据正文客观判断其是否亲自在主角所在的主场景现场；仅通过广播喇叭、电话、书信、监控、幻象、梦境或他人转述出声的均不算亲自在场，必须判 false】'
            : ch.present
              ? '【当前已知状态：该角色此前在场；若本轮明确描写其已离开、或主角本人离开原场景/回宿舍独处/切换地点、或该角色仅通过广播/电话/幻象出声，均应判定为离场 (false)；否则继续判定为在场 (true)】'
              : '【当前已知状态：该角色此前处于离场状态；只有本轮明确描写其亲自来到现场、推门进入或就在门边可听见声音时，才判定为在场 (true)；仅通过广播/电话/传闻/回忆/幻象提及仍判 false】';
        const question = {
            type: 'noul',
            instructions: `根据 <RECENT_TURNS>、<ACTIVE_SCENE> 与 <LATEST_ACTION>（不含 <PARALLEL_MEANWHILE_SCENE>），判断角色「${ch.name}」${aliasHint}此刻是否亲自处于主角所在主场景的物理范围内（能直接听见或看见主场景言行）？${mvuSpatialHint}${prevStateHint}`,
            criteria: {
                true_description: `${ch.name}亲自在主场景现场、门边/走廊门缝可直接听见看见主角${spatialConflict ? '' : '，或此前已在场且双方均未离开当前场景'}。`,
                false_description: `${ch.name}已离开、身处与主角不同的遥远地点、主角已离开原场景回到独处空间（如回房睡觉）、${ch.name}仅通过广播/电话/幻象/回忆/传闻出现、仅在平行幕后场景中，或此前已离场且本轮并未到场。`,
            },
        };
        if (!addQuestions({ [qId]: question }, maxQuestionChars * (hasMeanwhile ? 0.45 : 0.65))) continue;
        probeMap[qId] = { kind: 'presence', charId: ch.id };
        count += 1;
    }

    // 1b. 若存在 <meanwhile> 平行场景，增补平行场景在场探针
    if (hasMeanwhile) {
        for (const ch of characters) {
            if (count >= maxQuestions) break;
            const qId = availableProbeId(questions, `ep_mw_pres_${safeProbeId(ch.id)}`);
            const aliasHint = ch.aliases?.length ? `（外号/别名：${ch.aliases.join('、')}）` : '';
            const question = {
                type: 'noul',
                instructions: `仅针对 <PARALLEL_MEANWHILE_SCENE> 平行幕后场景：角色「${ch.name}」${aliasHint}是否亲自在平行幕后场景的现场？`,
                criteria: {
                    true_description: `${ch.name}明确出现在 <PARALLEL_MEANWHILE_SCENE> 的现场。`,
                    false_description: `${ch.name}仅在主场景出现，或未在平行幕后场景现场。`,
                },
            };
            if (!addQuestions({ [qId]: question }, maxQuestionChars * 0.65)) continue;
            probeMap[qId] = { kind: 'meanwhile_presence', charId: ch.id };
            count += 1;
        }
    }

    // 2. 分场景秘密提及探针（存在平行场景时，主场景与平行场景严格分开问，消灭 P1-B / R37！）
    const mentionChoices = {
        none: '未以任何形式提及、暗示或呈现该秘密',
        vague_hint: '仅出现极模糊的异常迹象或零星关键词，不含具体因果',
        partial_hint: '透露了部分线索或引发怀疑，但未说明完整真相',
        explicit_disclosed: '明确说出、承认或以确凿物证直接公开了完整真相',
    };

    const mentionedFacts = new Set();
    const remaining = maxQuestions - count;
    const mentionLimit = Math.max(0, remaining - Math.floor(remaining / 2));
    const mentionEnd = count + mentionLimit;
    for (const fact of facts) {
        if (count >= mentionEnd) break;
        if (fact.autoDiscovered && allCharacters.every((ch) => {
            const belief = getBelief(ledger, ch.id, fact.id);
            return belief.awareness === 'known' && belief.knowsTruth === true;
        })) continue;
        const qId = availableProbeId(questions, `ep_fact_${safeProbeId(fact.id)}`);
        const question = {
            type: 'choice',
            instructions: hasMeanwhile
                ? `仅检查主场景 <LATEST_ACTION>（严禁参考 <PARALLEL_MEANWHILE_SCENE>）：秘密「${fact.title}」（真相：${fact.truth}）在主场景中被提及或披露到了什么程度？`
                : `仅检查 <LATEST_ACTION> 中的真实公开事件（排除内心独白与回忆）：秘密「${fact.title}」（真相：${fact.truth}）被提及或披露到了什么程度？`,
            criteria: mentionChoices,
        };
        if (!addQuestions({ [qId]: question }, maxQuestionChars * 0.75)) continue;
        probeMap[qId] = { kind: 'fact_mention_main', factId: fact.id };
        mentionedFacts.add(fact.id);
        count += 1;

        if (hasMeanwhile && count < mentionEnd) {
            const mwId = availableProbeId(questions, `ep_mw_fact_${safeProbeId(fact.id)}`);
            const meanwhileQuestion = {
                type: 'choice',
                instructions: `仅检查 <PARALLEL_MEANWHILE_SCENE>（严禁参考主场景 <LATEST_ACTION>）：秘密「${fact.title}」（真相：${fact.truth}）在平行幕后场景中被提及或披露到了什么程度？`,
                criteria: mentionChoices,
            };
            if (!addQuestions({ [mwId]: meanwhileQuestion }, maxQuestionChars * 0.75)) continue;
            probeMap[mwId] = { kind: 'fact_mention_mw', factId: fact.id };
            count += 1;
        }
    }

    const attributedQuotes = {};
    const probedCovers = coverFacts.filter((fact) => mentionedFacts.has(fact.id));
    const factChoices = Object.fromEntries(probedCovers.map((fact, index) => [
        `topic_${index}`, { id: fact.id, label: `${fact.title}（真相：${fact.truth}）` },
    ]));
    // 为每句托词指定唯一主题。预算不足时保守跳过自动误信。
    for (const [choice, cover] of coverQuotes) {
        if (coverFacts.length === 1) {
            attributedQuotes[choice] = cover;
            continue;
        }
        if (count >= maxQuestions - 1 || !probedCovers.length) break;
        const questionId = availableProbeId(questions, `ep_cover_${safeProbeId(cover.eventId)}`);
        const question = {
            type: 'choice',
            instructions: `主场景 [${cover.eventId}] 的这句台词是在为哪一个秘密编造直接掩饰？若未指向唯一主题、夹带真话或只是普通台词，选择 none。`,
            criteria: { none: '没有唯一明确的虚假掩饰对象', ...Object.fromEntries(Object.entries(factChoices).map(([id, f]) => [id, f.label])) },
        };
        if (!addQuestions({ [questionId]: question }, maxQuestionChars * 0.84)) continue;
        probeMap[questionId] = { kind: 'cover_topic' };
        attributedQuotes[choice] = { ...cover, questionId, factChoices };
        count += 1;
    }

    // 3. 逐秘密优先分配知情权变化探针。
    for (const fact of facts.filter((item) => mentionedFacts.has(item.id))) {
        if (count >= maxQuestions) break;
        for (const ch of characters) {
            if (count >= maxQuestions) break;
            const current = getBelief(ledger, ch.id, fact.id);
            if ((current.awareness === 'known' && current.knowsTruth) || current.locked) continue;

            const covers = fact.sensitivity !== 'public' && !taintedFactIds.has(fact.id) &&
                ['unaware', 'fragment'].includes(current.awareness) ? attributedQuotes : {};
            const qId = availableProbeId(questions, `ep_lrn_${safeProbeId(ch.id)}_${safeProbeId(fact.id)}`);
            const aliasHint = ch.aliases?.length ? `（外号/别名：${ch.aliases.join('、')}）` : '';
            const question = {
                type: 'choice',
                instructions: `结合角色「${ch.name}」${aliasHint}的物理位置（如隔门偷听、离场、仅在主场景或仅在平行幕后场景），判断本轮事件让「${ch.name}」对秘密「${fact.title}」（真相：${fact.truth}）新增获得了什么程度的真实认知？注意：不能跨场景听见另一个房间的对话，也不能读懂他人内心独白。`,
                criteria: {
                    none: '完全未听见/未看见，或仍毫不知情',
                    fragment: '只模糊听到零星只言片语或察觉表面异样，尚未拼出真相',
                    suspect: '听见关键矛盾或线索，开始明确怀疑但缺乏确凿实锤',
                    full_truth: '清晰听见完整坦白或亲眼见到确凿实证，已确信完整真相',
                    ...Object.fromEntries(Object.entries(covers).map(([key, cover]) => [
                        key,
                        `仅当 [${cover.eventId}] 在主场景说出了针对该秘密的明确虚假托词，且有证据表明该角色亲耳听见并相信这句表面说辞；夹带该秘密或其他秘密的实情、仅在场、客套、沉默、猜测或态度伪装都不算`,
                    ])),
                },
            };
            if (!addQuestions({ [qId]: question })) continue;
            for (const cover of Object.values(covers)) coverEventIds.add(cover.eventId);
            probeMap[qId] = { kind: 'learn', charId: ch.id, factId: fact.id, covers, provisional: candidateIds.has(ch.id) };
            count += 1;

            // R27 混合合法与非法传播来源归因探针：
            // 若该秘密在本条 AI 回复中被未授权角色越权说出，同时又有合法持密者存在，
            // 则为每个非泄密学习者加问一道来源归因题，精准放行从合法持密者处习得的真相、拦截从越权者处听来的污染传播！
            if (taintedFactIds.has(fact.id) && !blockedPairs.has(beliefKey(ch.id, fact.id)) && count < maxQuestions) {
                const authorizedHolders = allCharacters.filter((other) => {
                    if (other.id === ch.id) return false;
                    const ob = getBelief(ledger, other.id, fact.id);
                    return ob.awareness === 'known' && ob.knowsTruth === true;
                });
                const illegalLeakers = allCharacters.filter((other) => blockedPairs.has(beliefKey(other.id, fact.id)));
                if (authorizedHolders.length > 0 && illegalLeakers.length > 0) {
                    const srcId = availableProbeId(questions, `ep_src_${safeProbeId(ch.id)}_${safeProbeId(fact.id)}`);
                    const fmtWithAlias = (x) => (x.aliases?.length ? `${x.name}(${x.aliases.slice(0, 2).join('/')})` : x.name);
                    const authNames = authorizedHolders.map(fmtWithAlias).join('、');
                    const leakNames = illegalLeakers.map(fmtWithAlias).join('、');
                    const sourceQuestion = {
                        type: 'choice',
                        instructions: `针对本轮回复中「${ch.name}」${aliasHint}获知秘密「${fact.title}」的直接信息来源：它主要是从合法知情者（${authNames}）的公开披露或物证中获得的，还是从越权泄密者（${leakNames}）口中听来的？`,
                        criteria: {
                            from_authorized_holder: `直接来自合法知情者（${authNames}）的亲口承认、展示的实证或独立物证`,
                            from_unauthorized_leaker: `仅来自越权泄密者（${leakNames}）的违规发言`,
                            mixed_or_unclear: '来源混杂、无法区分或未实际获得',
                        },
                    };
                    if (!addQuestions({ [srcId]: sourceQuestion })) continue;
                    probeMap[srcId] = { kind: 'learn_source', charId: ch.id, factId: fact.id };
                    count += 1;
                }
            }
        }
    }

    return { questions, probeMap, coverEventIds: [...coverEventIds] };
}

/**
 * 评估认知探针答案，返回纯增量对象（绝不直接修改 ledger！）
 */
export function evaluateEpistemicDelta({
    ledger,
    baseBeliefs = null,
    answers = {},
    probeMap = {},
    sceneSummary = null,
    hasMeanwhile = false,
    blockedFactIds = null,
    taintedFactIds = null,
    evidenceSnippet = '',
    messageIndex = -1,
    swipeId = 0,
}) {
    const changes = [];
    const presenceUpdates = {};
    const beliefUpdates = {};

    const realityLayer = sceneSummary?.realityLayer || 'main_reality';
    const realityAccepted = sceneSummary ? sceneSummary.realityAccepted !== false : true;
    const isRealMainTimeline = realityAccepted && realityLayer === 'main_reality';

    const charPresence = new Map();
    const charMwPresence = new Map();
    const factMainMention = new Map();
    const factMwMention = new Map();
    const learnSourceMap = new Map(); // pairKey -> { choice, confidence }

    // 1. 提取主场景在场概率（仅在现实主时间线才更新长期 presenceUpdates，修复 P1-E / R38！）
    for (const [qId, info] of Object.entries(probeMap)) {
        if (info.kind === 'presence' || info.kind === 'auto_entity_presence' || info.kind === 'auto_entity_mvu_presence') {
            const charId = info.charId || info.candId;
            const p = answers[qId]?.noul;
            if (typeof p === 'number' && Number.isFinite(p)) {
                charPresence.set(charId, p);
                if (isRealMainTimeline) {
                    const ch = (ledger?.characters || []).find((c) => c.id === charId);
                    if (ch) {
                        const isUnverifiedAuto = Boolean(ch.autoDiscovered && ch.presenceVerified === false);
                        if (p >= PRESENCE_MARK_PRESENT && (!ch.present || isUnverifiedAuto)) {
                            presenceUpdates[charId] = true;
                        } else if (p <= PRESENCE_MARK_ABSENT && (ch.present || isUnverifiedAuto)) {
                            presenceUpdates[charId] = false;
                        }
                    }
                }
            }
        } else if (info.kind === 'meanwhile_presence') {
            const p = answers[qId]?.noul;
            if (typeof p === 'number' && Number.isFinite(p)) {
                charMwPresence.set(info.charId, p);
            }
        } else if (info.kind === 'fact_mention_main' || info.kind === 'fact_mention') {
            const choice = answers[qId]?.choice;
            if (choice) factMainMention.set(info.factId, choice);
        } else if (info.kind === 'fact_mention_mw') {
            const choice = answers[qId]?.choice;
            if (choice) factMwMention.set(info.factId, choice);
        } else if (info.kind === 'learn_source') {
            const ans = answers[qId];
            if (ans?.choice) {
                learnSourceMap.set(beliefKey(info.charId, info.factId), {
                    choice: ans.choice,
                    confidence: typeof ans.confidence === 'number' ? ans.confidence : 0,
                });
            }
        }
    }

    const activeBeliefs = baseBeliefs || ledger?.beliefs || {};

    // 2. 逐人逐秘密过统一授权中心
    for (const [qId, info] of Object.entries(probeMap)) {
        if (info.kind !== 'learn') continue;
        const ans = answers[qId];
        if (typeof ans?.choice !== 'string' || ans.choice === 'none' || ans.choice === 'misled') continue;

        const fact = (ledger?.facts || []).find((f) => f.id === info.factId);
        const ch = (ledger?.characters || []).find((c) => c.id === info.charId);
        if (!fact || fact.archived || !ch) continue;

        const pairKey = beliefKey(info.charId, info.factId);
        const blockedByCritic = Boolean(blockedFactIds && blockedFactIds.has(pairKey));
        let taintedFact = Boolean(taintedFactIds && taintedFactIds.has(info.factId));
        // R27：若存在来源归因探针且高置信确认直接来自合法持密者，则解除对该合法接收者的连坐拦截！
        if (taintedFact && !blockedByCritic) {
            const srcInfo = learnSourceMap.get(pairKey);
            if (srcInfo && srcInfo.choice === 'from_authorized_holder' && srcInfo.confidence >= 0.75) {
                taintedFact = false;
            }
        }

        const pMain = charPresence.get(info.charId) ?? (ch.present && !info.provisional ? 0.85 : 0.1);
        const pMw = charMwPresence.has(info.charId) ? charMwPresence.get(info.charId) : 0;

        const mainMention = factMainMention.get(info.factId);
        const mwMention = factMwMention.get(info.factId);

        let effectiveMention = mainMention;
        let isParallelOnly = false;
        let sceneEvidenceMissing = false;

        if (hasMeanwhile) {
            const inMain = pMain >= PRESENCE_MARK_PRESENT;
            const inMw = pMw >= PRESENCE_MARK_PRESENT;

            if (inMw && !inMain) {
                // 仅在平行场景的角色：只能吃平行场景的提及等级
                isParallelOnly = true;
                if (!mwMention) {
                    sceneEvidenceMissing = true;
                } else {
                    effectiveMention = mwMention;
                }
            } else if (inMain) {
                // 主场景角色：只能吃主场景的提及等级！缺主场景答案时保守拒绝，绝不蹭平行场景！(P1-B / R37)
                isParallelOnly = false;
                if (!mainMention) {
                    sceneEvidenceMissing = true;
                } else {
                    effectiveMention = mainMention;
                }
            } else {
                // 两边都不在场
                effectiveMention = mainMention || mwMention || 'none';
            }
        }

        const prev = normalizeBelief(activeBeliefs[pairKey]);
        const cover = info.covers?.[ans.choice];
        if (ans.choice.startsWith('misled_')) {
            const event = sceneSummary?.events?.find((ev) => ev.id === cover?.eventId);
            const attribution = answers[cover?.questionId];
            if (cover?.questionId &&
                (!Object.hasOwn(cover.factChoices, attribution?.choice) || cover.factChoices[attribution.choice].id !== fact.id ||
                    !(attribution.confidence >= 0.90))) continue;
            if (!cover || !isSafeFalseNarrative(cover.text, ledger.facts) || !event || !isRealMainTimeline || !(sceneSummary.deceptionProb >= 0.90) ||
                event.scene !== 'main' || event.channel !== 'dialogue' || event.nowRealStatus !== 'ok' ||
                event.nowReal < 0.85 || event.isPublic < 0.85 || (charPresence.get(ch.id) ?? 0) < 0.85 ||
                pMw >= PRESENCE_MARK_PRESENT || !(ans.confidence >= 0.90) || !mainMention ||
                mainMention === 'explicit_disclosed' || prev.locked || !['unaware', 'fragment'].includes(prev.awareness)) continue;
        } else if (!['fragment', 'suspect', 'full_truth'].includes(ans.choice)) {
            continue;
        }
        const learnChoice = cover ? 'misled' : ans.choice;
        const decision = evaluateLearningAuthorization({
            currentBelief: prev,
            fact,
            mentionChoice: cover && mainMention === 'none' ? 'vague_hint' : effectiveMention,
            learnChoice,
            verifiedFalseNarrative: cover?.text,
            learnConfidence: typeof ans.confidence === 'number' ? ans.confidence : 0,
            presenceProb: pMain,
            realityAccepted,
            realityLayer,
            isParallelOnly,
            parallelPresenceProb: pMw,
            sceneEvidenceMissing,
            blockedByCritic,
            taintedFact,
            evidenceSnippet: cover?.text || evidenceSnippet,
        });

        if (!decision.allowed) continue;

        beliefUpdates[pairKey] = decision.nextBelief;
        changes.push({
            timestamp: Date.now(),
            messageIndex,
            swipeId,
            charId: ch.id,
            charName: ch.name,
            factId: fact.id,
            factTitle: fact.title,
            from: prev.awareness,
            to: decision.nextBelief.awareness,
            knowsTruth: decision.nextBelief.knowsTruth,
            maxClueLevel: decision.nextBelief.maxClueLevel,
            learnChoice,
            confidence: Number((ans.confidence || 0).toFixed(3)),
            evidence: decision.nextBelief.evidence,
        });
    }

    return { changes, presenceUpdates, beliefUpdates, presenceMap: charPresence, mwPresenceMap: charMwPresence };
}

export function sanitizeProjectionText(text) {
    return String(text || '').replace(/<\/?(?:VEIL_CHARACTER_EPISTEMIC_STATE|VEIL_WORLD_INFO_AUGMENT|WORLDINFO_ISOLATION_GUARD|SWIPE_CORRECTION_GUARD|EPISTEMIC_BOUNDARY|CRITIC_CORRECTION)\b[^>]*>/gi, '[tag_escaped]');
}

const PROJECTION_INTROS = {
    gentle: '让对话和行动自然流动，按以下视角与认知边界演绎。每位角色只依据自己可见、可知的信息行动，禁止共享其他角色的视角、偷听玩家内心独白或得知平行场景信息。',
    standard: '以下为本轮场景的客观视角与认知边界约束。演绎时严格遵循各自可见范围，禁止跨角色共享视角、偷听玩家内心独白或跨场景全知。',
    strict: '严格隔离每位角色的视角与知情范围。任何未授权信息都不得通过台词、影射或行动泄露。严禁共享其他角色的视角、读取玩家内心独白或得知平行场景信息。',
};

/**
 * 物理认知投影：
 *  - 把在场 NPC 获准知晓的内容编排为干净提示块，绝不反向泄密离场角色或未知真相；
 *  - 统一转义内部 XML 容器标签防止提示词逃逸；
 *  - 支持零配置通用反全知边界（玩家内心独白防读心、平行场景物理隔离、非现实层隔离）。
 */
export function buildEpistemicProjection(ledger, options = {}) {
    const characters = (ledger?.characters || []).filter((c) => !c.isPlayer);
    const privateFacts = listPrivateProjectionFacts(ledger);
    const hasPrivateTruth = createPrivateTruthMatcher(privateFacts);
    const facts = (ledger?.facts || []).filter((f) => !f.archived);
    const ambient = options.ambientConstraints || {};

    const ambientLines = [];
    if (ambient.hasRecentInnerThoughts) {
        ambientLines.push('【玩家未公开心理边界】玩家内心独白与暗想并未说出口，任何在场角色都无法听见或据此作出回应。');
    }
    if (ambient.hasRecentMeanwhile) {
        ambientLines.push('【平行场景物理隔绝】近期出现的平行幕后场景与主场景物理隔绝，主场景角色绝不可引用或表现得知幕后事件。');
    }
    if (ambient.realityLayer && ambient.realityLayer !== 'main_reality') {
        ambientLines.push(`【现实层级边界】当前片段属于 ${ambient.realityLayer}（非当下现实公开事件），在场角色不可将其当作此刻现场发生之事直接反应。`);
    }

    const safeRules = (rules) => (Array.isArray(rules) ? rules : []).slice(0, 4)
        .filter((rule) => !hasPrivateTruth(rule)).map((rule) => sanitizeProjectionText(rule).slice(0, 240)).filter(Boolean);
    const swipeCorrectionRules = safeRules(options.swipeCorrectionRules);
    const worldInfoIsolationRules = safeRules(options.worldInfoIsolationRules);

    const focusChars = options.povCharacterId
        ? characters.filter((c) => c.present && c.id === options.povCharacterId)
        : characters.filter((c) => c.present);

    if (focusChars.length === 0 && ambientLines.length === 0 && swipeCorrectionRules.length === 0 && worldInfoIsolationRules.length === 0) {
        return {
            text: '',
            includedCharacters: [],
            omittedPairsCount: characters.length * facts.length,
        };
    }

    const sections = [];

    if (worldInfoIsolationRules.length > 0) {
        sections.push(
            `<WORLDINFO_ISOLATION_GUARD>\n以下世界书设定仅作上帝视角背景参考，严禁未获知情权的在场角色将其当作自身记忆直接提及或暗示：\n${worldInfoIsolationRules.map((r) => `  - ${r}`).join('\n')}\n</WORLDINFO_ISOLATION_GUARD>`,
        );
    }

    if (swipeCorrectionRules.length > 0) {
        sections.push(
            `<SWIPE_CORRECTION_GUARD>\nCRITICAL CORRECTION · 本次为重新生成，请务必避免上一版回复中的越权错误：\n${swipeCorrectionRules.map((r) => `  - ${r}`).join('\n')}\n</SWIPE_CORRECTION_GUARD>`,
        );
    }

    if (sections.length === 0 && ambientLines.length === 0 && !(focusChars.length && facts.length)) {
        return {
            text: '',
            includedCharacters: [],
            omittedPairsCount: characters.length * facts.length,
        };
    }

    const open = '<VEIL_CHARACTER_EPISTEMIC_STATE>';
    const close = '</VEIL_CHARACTER_EPISTEMIC_STATE>';
    const intro = Object.hasOwn(PROJECTION_INTROS, options.tone) ? PROJECTION_INTROS[options.tone] : PROJECTION_INTROS.standard;
    const limit = options.maxChars ?? 3200;
    const blocks = [open, intro, ...ambientLines];
    let used = [...blocks, close].join('\n').length;
    if (used > limit) return { text: '', includedCharacters: [], omittedPairsCount: focusChars.length * facts.length };
    const append = (lines, line) => {
        if (used + line.length + 1 > limit) return false;
        used += line.length + 1;
        lines.push(line);
        return true;
    };
    for (const section of sections) append(blocks, section);
    const safeIdentity = (text) => !hasPrivateTruth(text) ? sanitizeProjectionText(text).slice(0, 40) : '';
    const includedCharacters = [];
    const byCharacter = [];
    let omittedPairsCount = focusChars.length * facts.length;
    for (const ch of facts.length > 0 ? focusChars : []) {
        const safeName = safeIdentity(ch.name) || '一名在场角色';
        const aliases = (ch.aliases || []).slice(0, 4).map(safeIdentity).filter(Boolean);
        const aliasPart = aliases.length ? `（又名：${aliases.join('、')}）` : '';
        const lines = [];
        if (!append(lines, `【${safeName}${aliasPart} 当前认知边界】`)) continue;
        includedCharacters.push(ch.name);
        byCharacter.push({ ch, lines, privateMarkers: new Set() });
    }
    // 先为在场角色保留边界，再按事实轮流分配细项。
    const orderedFacts = [...facts].sort((a, b) => Number(b.pinned) - Number(a.pinned));
    for (const fact of orderedFacts) {
        for (const entry of byCharacter) {
            const belief = getBelief(ledger, entry.ch.id, fact.id);
            if (belief.awareness === 'unaware') continue;
            const redact = options.redactPrivateTruth && fact.sensitivity !== 'public';
            const detail = redact
                ? belief.knowsTruth ? '已知确凿事实（细节省略），仅依其已公开言行演绎。'
                    : '只掌握有限线索或表面说法，仍不得推断未公开内情。'
                : getAllowedProjectionForCharacter(fact, belief, { tone: options.tone, privateFacts }).text;
            if (!detail || detail.length > 360 || entry.privateMarkers.has(detail) ||
                (options.redactPrivateTruth && !redact && hasPrivateTruth(detail))) continue;
            if (append(entry.lines, '  - ' + sanitizeProjectionText(detail))) {
                omittedPairsCount -= 1;
                if (redact) entry.privateMarkers.add(detail);
            }
        }
    }
    for (const { lines } of byCharacter) {
        if (lines.length === 1) append(lines, '  - 仅凭眼前所见所闻做出反应，不掌握任何未公开内幕。');
        blocks.push(...lines);
    }

    return {
        text: [...blocks, close].join('\n'),
        includedCharacters,
        omittedPairsCount,
    };
}

export function safeProbeId(id) {
    const raw = String(id || 'x');
    const ascii = raw.replace(/[^a-zA-Z0-9]/g, '').slice(0, 14) || 'id';
    const h = shortHash(raw).slice(0, 6);
    // 为纯简短 ASCII ID（如 demo 里的 duke / queen / guard / secret_duke_poison）保留直观可读键名
    if (/^[a-zA-Z0-9_]{1,24}$/.test(raw)) {
        return raw;
    }
    return `${ascii}_${h}`;
}
