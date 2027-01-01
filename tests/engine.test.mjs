import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDecisionContext, segmentEvents } from '../core/context-framer.js';
import {
    buildCoreSceneProbes,
    computeRequestFingerprint,
    evaluateChoiceWithRejection,
    evaluateScoreDistribution,
    fuseContrastivePair,
    summarizeCoreSceneAnswers,
    updateHysteresisState,
} from '../core/probe-engine.js';
import {
    buildEpistemicProjection,
    buildEpistemicUpdateProbes,
    createDemoMysteryPreset,
    evaluateEpistemicDelta,
    getBelief,
} from '../core/epistemic-engine.js';
import { commitNodeDelta, makeMessageNodeKey, syncLedgerWithChat } from '../core/branch-ledger.js';
import { buildPostGenerationCriticProbes, evaluatePostGenerationCriticAnswers } from '../core/critic-engine.js';
import { auditNativeWorldInfoActivation } from '../core/worldinfo-bridge.js';
import { createSemanticBus } from '../core/semantic-bus.js';
import { createDecisionsClient, normalizeDecisionsEndpoint } from '../core/decisions-client.js';

test('事件锚点切分：正确区分对话、内心独白与 OOC', () => {
    const text = `
（OOC：这段先走悬疑节奏）
我对着公爵露出了礼貌的微笑：“祝您晚安，大人。”
但我心里暗想，那杯毒酒一定就是公爵动的手脚。
    `;
    const events = segmentEvents(text, { speaker: 'Player', isUser: true });
    assert.equal(events.some((e) => e.channel === 'ooc'), true);
    assert.equal(events.some((e) => e.channel === 'dialogue'), true);
    assert.equal(events.some((e) => e.channel === 'inner'), true);
});

test('事件级多探针融合：三年前刺穿胸口 + 此刻对视 不误判为当前战斗', () => {
    const text = '三年前，我用剑刺穿了他的胸口。而此刻，我只是站在他弟弟面前，静静地看着他。';
    const events = segmentEvents(text, { speaker: 'Player', isUser: true });
    assert.equal(events.length >= 2, true);

    const { questions, activeEvents } = buildCoreSceneProbes(events, { enableContrastiveCheck: true });
    // 协议契约硬断言：Google Decisions API 的 choice 题型必须使用 criteria 字段而非 choices
    assert.equal(typeof questions.sc_reality.criteria, 'object');
    assert.equal('choices' in questions.sc_reality, false);
    const mockAnswers = {
        ev_E01_now_real: { noul: 0.04 },
        ev_E01_nonreal_chk: { noul: 0.96 },
        ev_E01_public: { noul: 0.1 },
        ev_E01_attack: { noul: 0.95 },
        ev_E02_now_real: { noul: 0.97 },
        ev_E02_nonreal_chk: { noul: 0.03 },
        ev_E02_public: { noul: 0.95 },
        ev_E02_attack: { noul: 0.02 },
        sc_reality: { choice: 'main_reality', probabilities: { main_reality: 0.92, flashback: 0.06 } },
        sc_tension: { score: 2, probabilities: [0.02, 0.12, 0.62, 0.2, 0.04] },
        sc_deception: { noul: 0.15 },
        sc_hostility: { score: 1, probabilities: [0.15, 0.65, 0.15, 0.04, 0.01] },
    };

    const summary = summarizeCoreSceneAnswers(mockAnswers, activeEvents);
    assert.equal(summary.combatActive, false);
    assert.ok(summary.combatScore < 0.1);
});

test('正反双问冲突校验 & choice 拒识 & score 尾部分布 & 完整请求指纹', () => {
    const conflict = fuseContrastivePair(0.88, 0.85, 0.3);
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.accepted, false);

    const rejectedChoice = evaluateChoiceWithRejection({ choice: 'flashback', probabilities: { flashback: 0.48, main_reality: 0.44 } });
    assert.equal(rejectedChoice.accepted, false);

    const scoreEval = evaluateScoreDistribution({ score: 3, probabilities: [0.01, 0.04, 0.15, 0.55, 0.25] }, 3);
    assert.ok(scoreEval.tailProb >= 0.79);

    const fp1 = computeRequestFingerprint('inputA', { q1: { type: 'noul', instructions: '条件A' } }, { endpoint: 'https://a', model: 'gemini-decision-1' });
    const fp2 = computeRequestFingerprint('inputA', { q1: { type: 'noul', instructions: '条件B' } }, { endpoint: 'https://a', model: 'gemini-decision-1' });
    const fp3 = computeRequestFingerprint('inputA', { q1: { type: 'noul', instructions: '条件A' } }, { endpoint: 'https://a', model: 'gemini-decision-2' });
    assert.notEqual(fp1, fp2);
    assert.notEqual(fp1, fp3);
});

test('双阈值滞回防抖：连续两轮低于退出阈值才退出', () => {
    let st = updateHysteresisState(null, 0.86);
    assert.equal(st.active, true);
    st = updateHysteresisState(st, 0.6);
    assert.equal(st.active, true);
    st = updateHysteresisState(st, 0.3);
    assert.equal(st.active, true);
    assert.equal(st.belowCount, 1);
    st = updateHysteresisState(st, 0.25);
    assert.equal(st.active, false);
});

test('反全知：物理硬闸 + 分级更新 + 认知投影不反向泄密 + Swipe 回滚', () => {
    const ledger = createDemoMysteryPreset('t1');
    const { probeMap } = buildEpistemicUpdateProbes(ledger);
    const chat = [
        { is_user: true, name: 'Player', mes: '公爵对王后低声承认下毒，门外侦探只听见毒酒二字。', swipe_id: 0 },
    ];

    const answers = {
        ep_pres_duke: { noul: 0.96 },
        ep_pres_queen: { noul: 0.95 },
        ep_pres_detective: { noul: 0.75 },
        ep_pres_guard: { noul: 0.05 },
        ep_fact_secret_duke_poison: { choice: 'explicit_disclosed', confidence: 0.96 },
        ep_lrn_queen_secret_duke_poison: { choice: 'full_truth', confidence: 0.95 },
        ep_lrn_detective_secret_duke_poison: { choice: 'fragment', confidence: 0.86 },
        ep_lrn_guard_secret_duke_poison: { choice: 'full_truth', confidence: 0.99 },
    };

    const delta = evaluateEpistemicDelta({
        ledger,
        answers,
        probeMap,
        sceneSummary: { realityLayer: 'main_reality', realityAccepted: true },
        evidenceSnippet: chat[0].mes,
        messageIndex: 0,
        swipeId: 0,
    });

    const nodeKey = makeMessageNodeKey(chat[0], 0, chat);
    const commitRes = commitNodeDelta(ledger, nodeKey, {
        messageIndex: 0,
        swipeId: 0,
        source: 'user',
        presenceUpdates: delta.presenceUpdates,
        beliefUpdates: delta.beliefUpdates,
        changes: delta.changes,
    }, { chatArr: chat });
    assert.equal(commitRes.committed, true);
    syncLedgerWithChat(ledger, chat);

    assert.equal(getBelief(ledger, 'queen', 'secret_duke_poison').awareness, 'known');
    assert.equal(getBelief(ledger, 'queen', 'secret_duke_poison').knowsTruth, true);
    // 侦探仅收到 fragment，只应授予最浅层线索 L0，绝不越级
    assert.equal(getBelief(ledger, 'detective', 'secret_duke_poison').awareness, 'fragment');
    assert.equal(getBelief(ledger, 'detective', 'secret_duke_poison').maxClueLevel, 0);
    assert.equal(getBelief(ledger, 'detective', 'secret_duke_poison').knowsTruth, false);
    assert.equal(getBelief(ledger, 'guard', 'secret_duke_poison').awareness, 'false_belief');

    const proj = buildEpistemicProjection(ledger);
    assert.equal(proj.text.includes('侦探'), true);
    assert.equal(proj.text.includes('卫兵'), false);

    // 切换到 Swipe 1 后王后自动回滚回 suspect
    const swipedChat = [{ is_user: true, name: 'Player', mes: '大家只是寒暄了几句天气。', swipe_id: 1 }];
    syncLedgerWithChat(ledger, swipedChat);
    assert.equal(getBelief(ledger, 'queen', 'secret_duke_poison').awareness, 'suspect');
    assert.equal(getBelief(ledger, 'queen', 'secret_duke_poison').knowsTruth, false);
});

test('Critic 抓包 + 原生世界书泄密审计 + Semantic Bus 嵌套深度冻结', () => {
    const ledger = createDemoMysteryPreset('t2');
    ledger.characters.find((c) => c.id === 'guard').present = true;

    const spec = buildPostGenerationCriticProbes({
        assistantMessage: '卫兵冷笑道：“我知道那杯毒酒是你准备的，也看穿了你心里打着王后密信的主意。”',
        previousUserEvents: [{ id: 'E01', channel: 'inner', text: '我心里盘算着偷偷拿到王后密信。' }],
        ledger,
    });

    // 提供完整覆盖答卷（所有题目均有有效值）
    const criticAnswers = {};
    for (const [k, info] of Object.entries(spec.probeMap)) {
        if (info.kind === 'temporal_sequence') {
            criticAnswers[k] = { choice: 'no_authorized_reveal', confidence: 0.95 };
        } else {
            criticAnswers[k] = { noul: 0.05 };
        }
    }
    criticAnswers.cr_mind_reading = { noul: 0.94 };
    criticAnswers.cr_lk_guard_secret_duke_poison = { noul: 0.96 };

    const ev = evaluatePostGenerationCriticAnswers(criticAnswers, spec.probeMap, { threshold: 0.78 });
    assert.equal(ev.overallLevel, 'L3');
    assert.equal(ev.passed, false);
    assert.equal(ev.taintedFactIds.includes('secret_duke_poison'), true);

    // 真实调用原生世界书泄密审计
    const wiAudit = auditNativeWorldInfoActivation(
        {
            entries: [
                {
                    world: 'mystery',
                    uid: 'u1',
                    comment: '毒酒内幕',
                    content: '事实上公爵亲自准备了毒酒并毒死了国王。',
                },
            ],
        },
        ledger,
        {},
        't2',
    );
    assert.equal(wiAudit.warnings.length > 0, true);
    assert.equal(wiAudit.warnings[0].unauthorizedNames.includes('卫兵'), true);

    // Semantic Bus 递归深冻结（验证修改嵌套属性抛出 TypeError）
    const fakeWin = {};
    const bus = createSemanticBus(fakeWin);
    bus.update({
        chatId: 't2',
        ledger,
        scene: {
            realityLayer: 'main_reality',
            realityConfidence: 0.95,
            realityAccepted: true,
            combatScore: 0.85,
            combatActive: true,
            tensionScore: 3.1,
            tensionTailProb: 0.7,
            hostilityScore: 2.8,
            hostilityTailProb: 0.6,
            deceptionProb: 0.8,
            conflictCount: 0,
            events: [{ id: 'E01', scene: 'main', channel: 'dialogue', nowReal: 0.9, isPublic: 0.9, combatScore: 0.8 }],
        },
    });
    assert.equal(fakeWin.VEIL.knowsTruth('公爵', '国王毒酒案真相'), true);
    assert.equal(fakeWin.VEIL.knowsTruth('王后', '国王毒酒案真相'), false);
    assert.throws(() => {
        fakeWin.VEIL.scene.events[0].combatScore = 0;
    }, TypeError);
});

test('Decisions Client：URL 保留查询参数 + 真正 AbortController 取消不计熔断 + 安全过滤冷却', async () => {
    assert.equal(
        normalizeDecisionsEndpoint('https://gw.example.com/api?team=alpha'),
        'https://gw.example.com/api/v1beta/decisions?team=alpha',
    );

    let callNum = 0;
    const client = createDecisionsClient({
        fetch: async (_url, init) => {
            callNum += 1;
            if (callNum === 1) {
                // 模拟在途取消
                return new Promise((_resolve, reject) => {
                    init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                });
            }
            return {
                ok: false,
                status: 400,
                headers: new Headers(),
                text: async () => JSON.stringify({ error: { message: 'PROHIBITED_CONTENT SAFETY' } }),
            };
        },
    });

    const ac = new AbortController();
    const p1 = client.decide({
        input: 'hello',
        questions: { q1: { type: 'noul', instructions: 'test' } },
        settings: { endpoint: 'https://gw.example.com/relay', model: 'gemini-decision-2', proxyMode: 'direct', timeoutMs: 5000 },
        apiKeysOverride: 'k1',
        chatId: 'c_abort',
        signal: ac.signal,
    });
    ac.abort();
    const rAbort = await p1;
    assert.equal(rAbort.ok, false);
    assert.equal(rAbort.errorType, 'aborted');
    assert.equal(client.getMetrics().consecutiveErrors, 0);

    const rSafety = await client.decide({
        input: 'x',
        questions: { q1: { type: 'noul', instructions: 'test' } },
        settings: { endpoint: 'https://gw.example.com/relay', model: 'gemini-decision-1', proxyMode: 'direct' },
        apiKeysOverride: 'k1',
        chatId: 'c_safety',
    });
    assert.equal(rSafety.errorType, 'safety_blocked');

    const rCooldown = await client.decide({
        input: 'x',
        questions: { q1: { type: 'noul', instructions: 'test' } },
        settings: { endpoint: 'https://gw.example.com/relay', model: 'gemini-decision-1', proxyMode: 'direct' },
        apiKeysOverride: 'k1',
        chatId: 'c_safety',
    });
    assert.equal(rCooldown.errorType, 'safety_cooldown');
});
