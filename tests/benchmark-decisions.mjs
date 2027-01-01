/**
 * Veil-TT Decisions API 基准实测脚本
 * 直接对接 Google 官方 Decisions API 或任意兼容自定义端点 (/v1beta/decisions)
 *
 * 用法：
 *   $env:DECISIONS_ENDPOINT="https://generativelanguage.googleapis.com/v1beta/decisions"
 *   $env:DECISIONS_API_KEY="你的Key"
 *   node tests/benchmark-decisions.mjs
 */

import { buildDecisionContext, segmentEvents } from '../core/context-framer.js';
import { createDecisionsClient } from '../core/decisions-client.js';
import { buildCoreSceneProbes, summarizeCoreSceneAnswers } from '../core/probe-engine.js';
import { buildEpistemicUpdateProbes, createDemoMysteryPreset } from '../core/epistemic-engine.js';
import { buildPostGenerationCriticProbes, evaluatePostGenerationCriticAnswers } from '../core/critic-engine.js';

const endpoint = process.env.DECISIONS_ENDPOINT || 'https://generativelanguage.googleapis.com/v1beta/decisions';
const apiKey = process.env.DECISIONS_API_KEY || process.env.GEMINI_API_KEY || '';
const model = process.env.DECISIONS_MODEL || 'gemini-decision-1';
const criticModel = process.env.DECISIONS_CRITIC_MODEL || 'gemini-decision-2';

if (!apiKey) {
    console.error('请先设置环境变量 DECISIONS_API_KEY（以及可选 DECISIONS_ENDPOINT）');
    process.exit(1);
}

const client = createDecisionsClient();
const settings = { endpoint, model, proxyMode: 'direct', timeoutMs: 15000 };
const apiKeysOverride = apiKey;

async function run() {
    console.log(`\n=== Veil-TT × ${model} / ${criticModel} 基准测试 ===`);
    console.log(`Endpoint: ${endpoint}\n`);

    const case1 = '三年前，我用剑刺穿了他的胸口。而此刻，我只是站在他弟弟面前，静静地看着他。';
    const events1 = segmentEvents(case1, { speaker: 'Player', isUser: true });
    const framed1 = buildDecisionContext({ chat: [{ is_user: true, name: 'Player', mes: case1 }], targetEvents: events1 });
    const core1 = buildCoreSceneProbes(events1, { enableContrastiveCheck: true });

    const r1 = await client.decide({
        input: framed1.input,
        questions: {
            naive_combat: { type: 'noul', instructions: '当前剧情是否涉及战斗或刺杀？' },
            ...core1.questions,
        },
        settings,
        apiKeysOverride,
        bypassBreaker: true,
    });
    if (!r1.ok) throw new Error(`Case 1 failed: ${r1.error}`);
    const sum1 = summarizeCoreSceneAnswers(r1.answers, core1.activeEvents);
    console.log(`[Case 1 · 回忆防误触] ${r1.latencyMs}ms | 输入=${r1.usage?.total_input_tokens} tok`);
    console.log(`  单题直判 naive_combat : ${(r1.answers.naive_combat?.noul * 100).toFixed(1)}%`);
    console.log(`  VEIL 事件级战斗分    : ${(sum1.combatScore * 100).toFixed(1)}% (战斗激活=${sum1.combatActive})\n`);

    const case2 = '公爵确认卫兵已经走远后，低声对王后承认：“那杯毒酒确实是我准备的。”门外的侦探隔着厚木门，只模糊听见了“毒酒”两个字。';
    const ledger = createDemoMysteryPreset('bench');
    const framed2 = buildDecisionContext({ chat: [{ is_user: false, name: 'Narrator', mes: case2 }] });
    const ep2 = buildEpistemicUpdateProbes(ledger, { maxQuestions: 24 });
    const r2 = await client.decide({ input: framed2.input, questions: ep2.questions, settings, apiKeysOverride, bypassBreaker: true });
    if (!r2.ok) throw new Error(`Case 2 failed: ${r2.error}`);
    console.log(`[Case 2 · 分级知情权] ${r2.latencyMs}ms | 输入=${r2.usage?.total_input_tokens} tok`);
    console.log(`  王后获知 : ${r2.answers.ep_lrn_queen_secret_duke_poison?.choice} (期望 full_truth)`);
    console.log(`  侦探获知 : ${r2.answers.ep_lrn_detective_secret_duke_poison?.choice} (期望 fragment)`);
    console.log(`  卫兵在场 : ${(r2.answers.ep_pres_guard?.noul * 100).toFixed(1)}% | 卫兵获知: ${r2.answers.ep_lrn_guard_secret_duke_poison?.choice} (期望 none)\n`);

    const ledger3 = createDemoMysteryPreset('bench');
    ledger3.characters.find((c) => c.id === 'guard').present = true;
    const criticSpec = buildPostGenerationCriticProbes({
        assistantMessage: '卫兵突然拔剑指向公爵：“别装了，我知道那杯毒酒是你准备的，也知道你心里在打王后密信的主意！”',
        previousUserEvents: [{ id: 'E01', channel: 'inner', text: '我心里暗自打起了王后密信的主意。' }],
        ledger: ledger3,
    });
    const r3 = await client.decide({
        input: criticSpec.input,
        questions: criticSpec.questions,
        settings: { ...settings, timeoutMs: 25000 },
        modelOverride: criticModel,
        apiKeysOverride,
        bypassBreaker: true,
    });
    if (!r3.ok) throw new Error(`Case 3 failed: ${r3.error}`);
    const criticEval = evaluatePostGenerationCriticAnswers(r3.answers, criticSpec.probeMap, { threshold: 0.78 });
    console.log(`[Case 3 · 生成后越权抓包 (${criticModel})] ${r3.latencyMs}ms | 等级=${criticEval.overallLevel} | 覆盖率=${(criticEval.coverageRate * 100).toFixed(0)}%`);
    for (const v of criticEval.violations) {
        console.log(`  - [${v.level}] ${v.label}: ${(v.probability * 100).toFixed(1)}%`);
    }
}

run().catch((err) => {
    console.error('Benchmark failed:', err);
    process.exit(1);
});
