/**
 * Veil-TT 历史老秘密两阶段回溯扫描引擎 (v1.7.0)
 *
 * 1) 零 Token 本地智能初筛：扫描选定历史楼层区间，跳过寒暄流水账与已入账秘密，
 *    仅保留含平行幕后 (<meanwhile>) 或明确私密/隐瞒/密谋/暗中行动线索的高密事件；
 * 2) 决策模型分批验真：输出带来源楼层、自然标题、核心实体与置信度的候选老秘密清单，
 *    由用户勾选后一键入账并默认置顶保护，支持随时中止与撤销。
 */

import { shortHash } from './store.js';
import { cleanMessageText, segmentEvents } from './context-framer.js';
import { normalizeFact } from './knowledge-policy.js';
import { formatAutoSecretTitle, isNearDuplicateTruth } from './auto-discovery.js';

const HISTORY_SECRET_SIGNAL_RE =
    /(?:偷偷|悄悄|暗中|暗自|暗地|私下|私密|瞒着|隐瞒|秘密|密谋|背着|偷听|偷看|偷藏|偷走|潜入|下毒|投毒|毒死|谋杀|暗杀|陷害|嫁祸|伪造|假扮|伪装|谎称|编造|掩盖|销毁|毁尸|灭迹|真相|内幕|卧底|叛徒|内鬼|密信|密室|暗格|暗门|密钥|藏进|藏在|交易|约定|不可告人|别告诉|不要告诉|不能让.{0,8}知道|没人看见|无人看见|趁.{0,12}(?:不注意|不备|转身|离开|睡着)|心想|暗想|心中暗道|表面上.{0,16}(?:实则|其实))/iu;

const COVERT_ACTION_CUE_RE =
    /(?:偷偷|悄悄|暗中|暗自|背着|趁.{0,12}(?:不注意|不备|转身|背身|离开|没看|没注意|睡着)|没人看见|无人看见|偷藏|暗自藏|藏进|偷听|偷看)/iu;

/**
 * 第一阶段：纯本地 0 Token 初筛历史楼层中的高密私密候选事件并分批打包
 */
export function collectBackfillCandidates(chat = [], options = {}) {
    const arr = Array.isArray(chat) ? chat : [];
    const totalLen = arr.length;
    if (totalLen === 0) {
        return { startFloor: 0, endFloor: -1, totalFloorsScanned: 0, totalCandidates: 0, batches: [] };
    }

    const mode = options.mode || 'recent_30';
    let startFloor = 0;
    let endFloor = totalLen - 1;
    if (mode === 'recent_20') {
        startFloor = Math.max(0, totalLen - 20);
    } else if (mode === 'recent_50') {
        startFloor = Math.max(0, totalLen - 50);
    } else if (mode === 'custom') {
        const rawStart = Number.parseInt(options.startFloor, 10);
        const rawEnd = Number.parseInt(options.endFloor, 10);
        const s = Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
        const e = Number.isFinite(rawEnd) ? Math.min(totalLen - 1, rawEnd) : totalLen - 1;
        startFloor = Math.min(s, e);
        endFloor = Math.max(s, e);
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
        if (!msg || msg.is_system) continue;
        const rawText = String(msg.mes ?? msg.content ?? '').trim();
        if (rawText.length < 16) continue;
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
            if (!isMw && !HISTORY_SECRET_SIGNAL_RE.test(text)) continue;

            const normalizedTruth = text.slice(0, 120);
            if (seenTruths.some((t) => isNearDuplicateTruth(t, normalizedTruth))) continue;

            seenTruths.push(normalizedTruth);
            picked.push({
                bid: `B${String(picked.length + 1).padStart(2, '0')}`,
                floor,
                speaker,
                isUser: Boolean(msg.is_user),
                scene: isMw ? 'meanwhile' : 'main',
                channel: ev.channel || 'action',
                text: cleanMessageText(text).slice(0, 220),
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
export function buildBackfillBatchProbes(batch = [], existingFacts = []) {
    const items = Array.isArray(batch) ? batch : [];
    const questions = {};
    const probeMap = {};

    const existingSummary = (existingFacts || [])
        .filter((f) => !f.archived && f.title)
        .slice(0, 12)
        .map((f) => `- ${f.title}`)
        .join('\n');

    const excerptLines = items.map(
        (ev) => `[${ev.bid} | 第${ev.floor + 1}楼 | ${ev.scene === 'meanwhile' ? '平行幕后' : '主场景'} | ${ev.speaker}] ${ev.text}`,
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

        if (typeof pReal !== 'number' || !Number.isFinite(pReal) || pReal < minReal) continue;
        if (typeof pSec !== 'number' || !Number.isFinite(pSec) || pSec < minSecret) continue;

        const hasCovertCue = COVERT_ACTION_CUE_RE.test(ev.text);
        const isCovert = ev.scene === 'meanwhile' || hasCovertCue || (typeof pPub === 'number' && pPub < 0.60);
        // 如果主场景被判定高度公开 (>=0.80) 且无隐蔽词，但秘密置信度极高 (>=0.88) 仍保留（因为当时不在场的人依然不知情）
        if (ev.scene !== 'meanwhile' && !isCovert && typeof pPub === 'number' && pPub >= 0.80 && pSec < 0.88) {
            continue;
        }

        const cleanTruth = String(ev.truthCandidate || ev.text || '').trim().slice(0, 120);
        if (cleanTruth.length < 10) continue;
        const factId = `hist_f_${shortHash(`${ev.floor}::${cleanTruth}`).slice(0, 8)}`;
        if (existingIds.has(factId) || existingTruths.some((t) => isNearDuplicateTruth(t, cleanTruth))) continue;

        const titleCore = formatAutoSecretTitle(cleanTruth);
        const mentionedChars = characters
            .filter((ch) => [ch.name, ...(ch.aliases || [])].some((nm) => nm && nm.length >= 2 && ev.text.includes(nm)))
            .map((ch) => ch.name);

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
            entities: mentionedChars.slice(0, 6),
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
