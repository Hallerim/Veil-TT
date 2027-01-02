/**
 * Veil-TT 历史老秘密两阶段回溯扫描引擎
 *
 * 1) 零 Token 本地智能初筛：扫描选定历史楼层区间，跳过寒暄流水账与已入账秘密，
 *    仅保留含平行幕后 (<meanwhile>) 或明确私密/隐瞒/密谋/暗中行动线索的高密事件；
 * 2) 决策模型分批验真：输出带来源楼层、自然标题、核心实体与置信度的候选老秘密清单，
 *    由用户勾选后一键入账并默认置顶保护，支持随时中止与撤销。
 */

import { shortHash } from './store.js';
import { computeChatChain } from './branch-ledger.js';
import { cleanMessageText, segmentEvents } from './context-framer.js';
import { normalizeFact } from './knowledge-policy.js';
import { equivalentCharacterNames, extractSecretEntities, findMentionedCharacters, formatAutoSecretTitle, isNearDuplicateTruth, normalizeCharacterName } from './auto-discovery.js';

const HISTORY_SECRET_SIGNAL_RE =
    /(?:偷偷|悄悄|暗中|暗自|暗地|私下|私密|瞒着|隐瞒|秘密|密谋|背着|偷听|偷看|偷藏|偷走|潜入|下毒|投毒|毒死|谋杀|暗杀|陷害|嫁祸|伪造|假扮|伪装|谎称|编造|掩盖|销毁|毁尸|灭迹|真相|内幕|卧底|叛徒|内鬼|密信|密室|暗格|暗门|密钥|藏进|藏在|交易|约定|不可告人|别告诉|不要告诉|不能让.{0,8}知道|没人看见|无人看见|趁.{0,12}(?:不注意|不备|转身|离开|睡着)|心想|暗想|心中暗道|表面上.{0,16}(?:实则|其实))/iu;

const COVERT_ACTION_CUE_RE =
    /(?:偷偷|悄悄|暗中|暗自|背着|趁.{0,12}(?:不注意|不备|转身|背身|离开|没看|没注意|睡着)|没人看见|无人看见|偷藏|暗自藏|藏进|偷听|偷看)/iu;

const ENGLISH_SECRET_RE = /\b(?:secret(?:ly|s)?|whisper(?:ed|ing)?|hid|hidden|poison(?:ed|ing)?|conspir(?:acy|ed|ing)|cover[- ]?up|concealed|behind\b[^.!?\n]{0,45}\bback|unbeknownst)\b/iu;
const SOLO_ACTION_RE = /(?:独自|单独|只身|没人看见|无人看见|趁.{0,20}(?:转身|背身|不注意|不备|离开|睡着)|背着|瞒着|偷(?:偷|藏)|悄悄.{0,20}(?:藏|溜|潜|下毒)|\b(?:alone|secretly\s+(?:hid|concealed|poisoned|slipped)|by (?:himself|herself|myself)|behind\b[^.!?\n]{0,45}\bback|unbeknownst)\b)/iu;
const SHARED_ACTION_RE = /(?:一起|共同|联手|合谋|对.{1,14}(?:耳语|低语|低声)|(?:与|和|同).{1,20}(?:密谋|密谈|交易|约定|商定|商量)|低声(?:告诉|商量)|告诉了|交给了|\b(?:together|conspired\s+with|whispered\s+to|agreed|confided|told|handed)\b)/iu;

const HOST_NOTICE_RE = /^(?:[【［\[]?\s*(?:系统(?:通知|消息|提示)?|system(?:\s+(?:notice|notification|message))?|notice|notification)\s*[:：】］\]]|(?:当前)?聊天(?:已|记录已|载入|加载|清除|切换)|(?:生成|请求|连接)(?:失败|错误|中止|已取消)|(?:new chat|chat (?:loaded|saved|cleared)|(?:generation|request|connection) (?:failed|aborted))\b)/iu;

function isHiddenStoryFloor(msg, text = cleanMessageText(msg?.mes ?? msg?.content ?? '')) {
    if (msg.is_user) return Boolean(text);
    return text.length >= 16 && /\p{L}/u.test(text) && !HOST_NOTICE_RE.test(text);
}

function isHostSystemNotice(msg) {
    return msg.extra?.type === 'system' || Boolean(msg.extra?.isSmallSys || msg.extra?.api_error);
}

// 历史候选必须绑定到包含隐藏正文的来源链，实时账本继续使用宿主原始消息。
export function computeBackfillChain(chat, includeHiddenFloors = true) {
    return computeChatChain(chat.map((msg) => {
        if (!msg) return msg;
        if (isHostSystemNotice(msg)) return null;
        if (!msg.is_system) return msg;
        return includeHiddenFloors && isHiddenStoryFloor(msg) ? { ...msg, is_system: false } : null;
    }));
}

export function collectBackfillCharacters(ledger, directory, playerName) {
    const tracked = (ledger.characters || []).map((ch) => ({
        id: ch.id, name: ch.name, aliases: [...(ch.aliases || [])], isPlayer: ch.isPlayer,
    }));
    const external = new Map();
    if (!directory?.available) return { characters: tracked, external };

    const key = (name) => normalizeCharacterName(String(name || '').normalize('NFKC'));
    const playerLabels = new Set([playerName, ...(directory.playerAliases || []),
        ...tracked.filter((ch) => ch.isPlayer).flatMap((ch) => [ch.name, ...ch.aliases])].map(key));
    const ignored = new Set((ledger.ignoredCharacterNames || []).map(key));
    const roster = directory.characters.filter((entry) => typeof entry?.name === 'string' && key(entry.name) &&
        !entry.isPlayer && !playerLabels.has(key(entry.name)));
    const names = new Map();
    const aliasCounts = new Map();
    for (const { name, aliases } of roster) {
        names.set(key(name), (names.get(key(name)) || 0) + 1);
        for (const alias of new Set((aliases || []).map(key))) {
            aliasCounts.set(alias, (aliasCounts.get(alias) || 0) + 1);
        }
    }

    const characters = [...tracked];
    const ids = new Set(tracked.map((ch) => ch.id));
    for (const entry of roster) {
        const name = String(entry.name || '').trim();
        if (names.get(key(name)) !== 1 || ignored.has(key(name))) continue;
        const aliases = [...new Set((entry.aliases || []).filter((alias) => {
            const label = key(alias);
            return label && !playerLabels.has(label) && !names.has(label) && aliasCounts.get(label) === 1;
        }))].slice(0, 10);
        const matches = tracked.filter((ch) => equivalentCharacterNames(ch.name, name) ||
            (!names.has(key(ch.name)) && (aliases.some((alias) => equivalentCharacterNames(alias, ch.name)) ||
                ch.aliases.some((alias) => equivalentCharacterNames(alias, name)))));
        if (matches.length > 1 || matches[0]?.isPlayer) continue;
        if (matches.length) {
            const [owner] = matches;
            owner.aliases = [...new Set([...owner.aliases, name, ...aliases])].filter((alias) => alias !== owner.name);
            continue;
        }
        const baseId = 'hist_roster_' + shortHash(name);
        let id = baseId;
        for (let suffix = 2; ids.has(id); suffix++) id = baseId + '_' + suffix;
        ids.add(id);
        const character = { id, name, aliases };
        external.set(id, character);
        characters.push(character);
    }
    return { characters, external };
}

function historicalParticipants(event, characters) {
    if (SOLO_ACTION_RE.test(event.text) && !SHARED_ACTION_RE.test(event.text)) return [];
    return findMentionedCharacters(event.text, characters).slice(0, 3);
}

export function parseBackfillFloorRange(start, end, totalFloors, firstFloor = 1) {
    const parse = (value) => {
        const text = String(value ?? '').trim();
        return /^\d+$/u.test(text) ? Number(text) - firstFloor : NaN;
    };
    const startFloor = parse(start);
    const endFloor = parse(end);
    if (!Number.isSafeInteger(startFloor) || !Number.isSafeInteger(endFloor) ||
        startFloor < 0 || endFloor >= totalFloors || startFloor > endFloor) {
        throw new Error('请输入有效的起止楼层，起始楼不得超过结束楼，两者均须在当前聊天范围内。');
    }
    return { startFloor, endFloor };
}

/**
 * 第一阶段：纯本地 0 Token 初筛历史楼层中的高密私密候选事件并分批打包
 */
export function collectBackfillCandidates(chat = [], options = {}) {
    const arr = Array.isArray(chat) ? chat : [];
    const { includeHiddenFloors = true } = options;
    const totalLen = arr.length;
    const mode = options.mode || 'recent_30';
    if (totalLen === 0 && mode !== 'custom') {
        return { startFloor: 0, endFloor: -1, totalFloorsScanned: 0, totalCandidates: 0, batches: [] };
    }

    let startFloor = 0;
    let endFloor = totalLen - 1;
    if (mode === 'recent_20') {
        startFloor = Math.max(0, totalLen - 20);
    } else if (mode === 'recent_50') {
        startFloor = Math.max(0, totalLen - 50);
    } else if (mode === 'custom') {
        ({ startFloor, endFloor } = parseBackfillFloorRange(options.startFloor, options.endFloor, totalLen, 0));
    } else {
        startFloor = Math.max(0, totalLen - 30);
    }

    const existingTruths = (options.existingFacts || []).map((f) => String(f?.truth || '').trim()).filter(Boolean);
    const maxCandidates = Math.max(1, Math.min(48, Number(options.maxCandidates) || 24));
    const batchSize = Math.max(1, Math.min(8, Number(options.batchSize) || 6));

    const picked = [];
    const seenTruths = [...existingTruths];
    let scannedFloors = 0;

    for (let floor = startFloor; floor <= endFloor; floor++) {
        const msg = arr[floor];
        if (!msg || isHostSystemNotice(msg) || (msg.is_system && !includeHiddenFloors)) continue;
        const rawText = String(msg.mes ?? msg.content ?? '').trim();
        if (rawText.length < 16) continue;
        if (msg.is_system && !isHiddenStoryFloor(msg)) continue;
        scannedFloors += 1;

        const speaker = msg.is_user ? (options.playerName || '玩家') : (msg.name || '角色');
        const events = segmentEvents(rawText, {
            speaker,
            isUser: Boolean(msg.is_user),
            maxEvents: 10,
        });

        for (const ev of events) {
            if (picked.length >= maxCandidates) break;
            if (!ev || ev.channel === 'ooc' || ev.channel === 'inner') continue;
            const text = String(ev.text || '').trim();
            if (text.length < 14) continue;

            const isMw = ev.scene === 'meanwhile';
            if (!isMw && !HISTORY_SECRET_SIGNAL_RE.test(text) && !ENGLISH_SECRET_RE.test(text)) continue;

            const normalizedTruth = cleanMessageText(text).slice(0, 220);
            if (seenTruths.some((t) => isNearDuplicateTruth(t, normalizedTruth))) continue;

            seenTruths.push(normalizedTruth);
            picked.push({
                bid: `B${String(picked.length + 1).padStart(2, '0')}`,
                floor,
                speaker,
                isUser: Boolean(msg.is_user),
                scene: isMw ? 'meanwhile' : 'main',
                channel: ev.channel || 'action',
                text: normalizedTruth,
                truthCandidate: normalizedTruth,
            });
        }
        if (picked.length >= maxCandidates) break;
    }

    const batches = [];
    for (let i = 0; i < picked.length; i += batchSize) {
        batches.push(picked.slice(i, i + batchSize));
    }

    return {
        startFloor,
        endFloor,
        totalFloorsScanned: scannedFloors,
        totalCandidates: picked.length,
        batches,
    };
}

/**
 * 构建单批历史候选事件的轻量判别输入与探针
 */
export function buildBackfillBatchProbes(batch = [], existingFacts = [], characters = []) {
    const items = Array.isArray(batch) ? batch : [];
    const questions = {};
    const probeMap = {};

    const existingSummary = (existingFacts || [])
        .filter((f) => !f.archived && f.title)
        .slice(0, 12)
        .map((f) => '- ' + String(f.title).replace(/[\r\n<>]/g, ' ').slice(0, 80))
        .join('\n');

    const excerptLines = items.map(
        (ev) => `[${ev.bid} | 第${ev.floor + 1}楼 | ${ev.scene === 'meanwhile' ? '平行幕后' : '主场景'} | ${String(ev.speaker).replace(/[\r\n<>\[\]]/g, ' ').slice(0, 60)}] ${String(ev.text).replace(/[<>]/g, (char) => char === '<' ? '＜' : '＞')}`,
    );

    const input = [
        existingSummary ? `<EXISTING_SECRETS>\n${existingSummary}\n</EXISTING_SECRETS>` : '',
        `<HISTORY_EXCERPTS>\n${excerptLines.join('\n')}\n</HISTORY_EXCERPTS>`,
    ]
        .filter(Boolean)
        .join('\n\n');

    for (const ev of items) {
        const realId = `bf_real_${ev.bid}`;
        const pubId = `bf_pub_${ev.bid}`;
        const secId = `bf_sec_${ev.bid}`;

        questions[realId] = {
            type: 'noul',
            instructions: `仅针对历史片段 [${ev.bid}]：它描写的是故事现实时间线里真实发生过的事件或行动吗？如果是梦境、幻象、纯假设推理或角色嘴上编造的虚构比喻，请判 false。`,
            criteria: {
                true_description: `[${ev.bid}] 是在故事现实世界里真实发生过的具体行动、对话或幕后事件。`,
                false_description: `[${ev.bid}] 只是梦境、幻觉、假设、回忆里的虚构比喻或旁白空镜。`,
            },
        };

        questions[secId] = {
            type: 'noul',
            instructions: `仅针对历史片段 [${ev.bid}]：它是否包含一个值得后续长期防范角色越权剧透的“重要秘密/未公开内幕/暗中行动/密谋约定”（且不是 <EXISTING_SECRETS> 中已经记录过的旧秘密）？普通寒暄或人人皆知的公开常事请判 false。`,
            criteria: {
                true_description: `[${ev.bid}] 涉及私密真相、暗中藏匿/交易/偷听、幕后密谋或仅限少数人知晓的关键内幕。`,
                false_description: `[${ev.bid}] 只是日常寒暄、全员公开常事、普通情绪描写，或与已有秘密重复。`,
            },
        };

        if (ev.scene !== 'meanwhile') {
            questions[pubId] = {
                type: 'noul',
                instructions: `仅针对主场景历史片段 [${ev.bid}]：这件事发生时是否是当场公开让所有在场旁观者都能直接看见或听见的？如果是背着人偷偷做、暗中隐瞒或私下密谈，请判 false。`,
                criteria: {
                    true_description: `[${ev.bid}] 是当场大庭广众公开进行的言行。`,
                    false_description: `[${ev.bid}] 是偷偷摸摸、背着旁人、私下密谈或刻意隐瞒的隐蔽行为。`,
                },
            };
        }

        const participants = historicalParticipants(ev, characters);
        for (const [idx, ch] of participants.entries()) {
            const mentionedAliases = (ch.aliases || []).filter((alias) =>
                findMentionedCharacters(ev.text, [{ name: alias }]).length > 0);
            const name = [ch.name, ...mentionedAliases.slice(0, 4)].map((value) => String(value).slice(0, 60)).join(' / ');
            questions['bf_know_' + ev.bid + '_' + idx] = {
                type: 'noul',
                instructions: '只看历史片段 [' + ev.bid + ']。正文是否明确证明「' + name + '」当年亲手参与、亲眼目睹、亲耳听见完整秘密，或当时被明确告知完整秘密？',
                criteria: {
                    true_description: '角色亲历、参与或明确获知了该秘密的完整内容。',
                    false_description: '角色只是被提到、是被隐瞒的对象、虽在场却未察觉、事后才得知，或证据不足。',
                },
            };
        }
        probeMap[secId] = {
            kind: 'backfill_secret',
            item: ev,
            realId,
            pubId: ev.scene === 'meanwhile' ? '' : pubId,
        };
    }

    return { input, questions, probeMap };
}

/**
 * 评估单批历史扫描答卷，输出待用户勾选确认的老秘密清单
 */
export function evaluateBackfillBatch(batch = [], answers = {}, ledger = null, options = {}) {
    const minReal = Number(options.minReal) || 0.70;
    const minSecret = Number(options.minSecret) || 0.76;
    const existingTruths = (ledger?.facts || []).map((f) => String(f?.truth || '').trim()).filter(Boolean);
    const existingIds = new Set((ledger?.facts || []).map((f) => f.id));
    const characters = (ledger?.characters || []).filter((c) => !c.isPlayer);
    const results = [];

    for (const ev of batch || []) {
        const pReal = answers?.[`bf_real_${ev.bid}`]?.noul;
        const pSec = answers?.[`bf_sec_${ev.bid}`]?.noul;
        const pPub = ev.scene === 'meanwhile' ? 0 : answers?.[`bf_pub_${ev.bid}`]?.noul;

        if (!Number.isFinite(pReal) || pReal < minReal || pReal > 1) continue;
        if (!Number.isFinite(pSec) || pSec < minSecret || pSec > 1) continue;
        if (!Number.isFinite(pPub) || pPub < 0 || pPub > 1) continue;

        const hasCovertCue = COVERT_ACTION_CUE_RE.test(ev.text) || ENGLISH_SECRET_RE.test(ev.text);
        const isCovert = ev.scene === 'meanwhile' || hasCovertCue || (typeof pPub === 'number' && pPub < 0.60);
        // 如果主场景被判定高度公开 (>=0.80) 且无隐蔽词，但秘密置信度极高 (>=0.88) 仍保留（因为当时不在场的人依然不知情）
        if (ev.scene !== 'meanwhile' && !isCovert && typeof pPub === 'number' && pPub >= 0.80 && pSec < 0.88) {
            continue;
        }

        const cleanTruth = String(ev.truthCandidate || ev.text || '').trim().slice(0, 220);
        if (cleanTruth.length < 10) continue;
        const factId = `hist_f_${shortHash(`${ev.floor}::${cleanTruth}`).slice(0, 8)}`;
        if (existingIds.has(factId) || existingTruths.some((t) => isNearDuplicateTruth(t, cleanTruth))) continue;

        const titleCore = formatAutoSecretTitle(cleanTruth);
        const knownCharacters = historicalParticipants(ev, characters).filter((ch, index) => {
            const confidence = answers?.['bf_know_' + ev.bid + '_' + index]?.noul;
            return Number.isFinite(confidence) && confidence >= 0.82 && confidence <= 1;
        });

        results.push({
            id: factId,
            floor: ev.floor,
            scene: ev.scene,
            covert: isCovert,
            title: titleCore
                ? `第${ev.floor + 1}楼${ev.scene === 'meanwhile' ? '幕后' : '旧密'}：${titleCore}`
                : `第${ev.floor + 1}楼历史秘密`,
            publicLabel: ev.scene === 'meanwhile' ? '早先另一处发生的不明动静' : '早先私下发生的一桩隐秘旧事',
            truth: cleanTruth,
            summary: `[第${ev.floor + 1}楼] ${cleanTruth}`,
            entities: extractSecretEntities(ev.text, characters),
            knownCharIds: knownCharacters.map((ch) => ch.id),
            knownCharNames: knownCharacters.map((ch) => ch.name),
            confidence: Number(pSec.toFixed(3)),
            nowReal: Number(pReal.toFixed(3)),
        });

        existingIds.add(factId);
        existingTruths.push(cleanTruth);
    }

    return results;
}

/**
 * 将用户勾选确认的老秘密候选转化为标准持久化秘密记录（默认置顶免疫淘汰）
 */
export function buildFactFromBackfillCandidate(item = {}) {
    const fact = normalizeFact({
        id: String(item.id || `hist_f_${shortHash(String(item.truth || Date.now())).slice(0, 8)}`),
        title: String(item.title || '历史老秘密').trim(),
        publicLabel: String(item.publicLabel || '早先私下发生的一桩隐秘旧事').trim(),
        truth: String(item.truth || '').trim(),
        summary: String(item.summary || '').trim(),
        entities: Array.isArray(item.entities) ? item.entities : [],
        clues: [],
        originTurn: Number.isSafeInteger(item.floor) ? item.floor : undefined,
        pinned: true,
        sensitivity: 'secret',
    });
    fact.autoDiscovered = false; // 手动确认入账的老秘密归入 manualFacts，永久受保护且支持置顶/归档/删除
    fact.covert = Boolean(item.covert);
    fact.originScene = item.scene === 'meanwhile' ? 'meanwhile' : 'main';
    return fact;
}
