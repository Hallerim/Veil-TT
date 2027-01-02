/**
 * Veil-TT Runtime Coordinator
 *
 * 统一的运行时事务中心（零 DOM 依赖，便于 TauriTavern 宿主接入与全真生命周期自动化测试）：
 *  - P0-A (R25)：preGen 仅消费用户消息，AI 正文统一走 postGen 审计入口；
 *  - P0-B (R26/R27)：Critic 检出泄密事实，默认阻断同轮旁听者借非法来源升级；
 *  - P0-C (R28)：开启 Critic 时，INCONCLUSIVE/失败绝不放行 AI 正文自动入账；
 *  - P0-F (R12)：任务入口立即锁定不可变身份，过期或失败加载直接终止外层任务；
 *  - P0-G (R43)：TT Store 读取失败进入只读 LOAD_FAILED 保护态，禁止空账本覆盖旧档；
 *  - P0-H (R35)：清空/导入/切聊统一走版本化账本替换并取消全部在途任务，写队列核验版本；
 *  - P1-N/O (R44)：凭据迁移先写后读回核验，失败绝不删旧副本；
 *  - P1-R (R46)：忽略携带 extra.api_error 的失败回复；
 *  - P1-T (R48)：演示沙盒彻底与真实宿主 Prompt 注入及真实聊天 Sidecar 隔离；
 *  - 适配 gemini-decision-1 / gemini-decision-2 快慢双模型分工。
 */

import { DEFAULT_SETTINGS, PORTABLE_SETTINGS, getHostPlatformLabel, getOriginSafe, normalizeSettingsPatch, sanitizeStoreKey, shortHash } from './store.js';
import { isLocalEndpoint, RECOMMENDED_DECISION_MODELS, resolveEffectiveProtocol } from './decisions-client.js';
import { VEIL_VERSION } from './semantic-bus.js';
import {
    buildDecisionContext,
    cleanMessageText,
    extractMvuSnapshot,
    extractNarrativeChannels,
    segmentEvents,
} from './context-framer.js';
import { extractExternalCharacterDirectory } from './external-roster.js';
import { buildCoreSceneProbes, computeRequestFingerprint, summarizeCoreSceneAnswers } from './probe-engine.js';
import {
    buildAutoEntityVerificationProbes,
    buildAutoSecretProbes,
    evaluateAutoEntityVerifications,
    evaluateAutoSecretDetections,
    equivalentCharacterNames,
    isLikelyNonPersonNoise,
    isNearDuplicateTruth,
    normalizeCharacterName,
    proposeEntityCandidates,
} from './auto-discovery.js';
import {
    buildBackfillBatchProbes,
    buildFactFromBackfillCandidate,
    collectBackfillCandidates,
    collectBackfillCharacters,
    computeBackfillChain,
    evaluateBackfillBatch,
} from './history-backfill.js';
import {
    beliefKey,
    buildEpistemicProjection,
    buildEpistemicUpdateProbes,
    createDemoMysteryPreset,
    createEmptyEpistemicLedger,
    evaluateEpistemicDelta,
    getBelief,
} from './epistemic-engine.js';
import {
    NODE_STATUS,
    commitNodeDelta,
    computeChatChain,
    getNodeStatus,
    makeMessageNodeKey,
    materializeLedgerState,
    migrateLedgerToV2,
    setNodeStatus,
    syncLedgerWithChat,
} from './branch-ledger.js';
import { buildPostGenerationCriticProbes, evaluatePostGenerationCriticAnswers } from './critic-engine.js';
import {
    auditNativeWorldInfoActivation,
    buildWorldInfoAugmentPrompt,
    buildWorldInfoSemanticProbes,
    createWorldInfoSpoilerMatcher,
    computeWiFingerprint,
    evaluateWorldInfoProbes,
    filterNativeWorldInfoForMainPrompt,
    loadNativeWorldInfoEntries,
    loadSingleWorldEntries,
    scanWorldInfoSpoilerRisks,
} from './worldinfo-bridge.js';
import { containsPrivateTruth, createPrivateTruthMatcher, isSafeFalseNarrative, listPrivateProjectionFacts, needsCriticAudit, normalizeBelief, normalizeFact, preferMergedBelief } from './knowledge-policy.js';

export const PROMPT_INJECT_KEY = 'veil_epistemic_projection';
export const WI_AUGMENT_PROMPT_KEY = 'veil_worldinfo_augment';

const DIAGNOSTIC_FAILURES = new Set([
    'invalid_endpoint', 'missing_api_key', 'key_cooldown', 'safety_blocked', 'safety_cooldown',
    'breaker_open', 'aborted', 'upstream_error', 'invalid_response', 'rate_limited', 'auth_error',
    'http_error', 'timeout', 'network_error', 'empty_response', 'non_json_response', 'response_too_large',
]);
const DIAGNOSTIC_SKIPS = new Set([
    'disabled', 'demo_sandbox', 'load_failed', 'load_error', 'loading', 'secret_origin_mismatch',
    'empty_chat', 'no_valid_message', 'inactive_or_demo', 'post_features_disabled',
    'not_assistant_message', 'api_error_message', 'empty_assistant_content',
    'skipped_assistant_message', 'nothing_to_do', 'critic_inconclusive', 'manual_critic_blocked', 'manual_critic_inconclusive', 'manual_critic_pending',
]);
const TRACE_CHOICE_LABELS = {
    none: '未获知', fragment: '碎片线索', suspect: '产生怀疑', full_truth: '掌握真相',
    main_reality: '当前现实', flashback: '回忆或倒叙', dream_illusion: '梦境或幻觉',
    hypothetical: '假设或推演', ooc_meta: '剧情外指令',
    vague_hint: '隐约暗示', partial_hint: '透露部分线索', explicit_disclosed: '完整披露',
    from_authorized_holder: '来自合法知情者', from_unauthorized_leaker: '来自越权发言者', mixed_or_unclear: '来源不明确',
    authorized_revealed_first: '合法知情者先披露', unauthorized_spoke_first: '越权角色先开口', no_authorized_reveal: '无合法披露',
};

const TRACE_REASONS = {
    missing_api_key: '未填写 API Key',
    invalid_endpoint: '接口地址无效',
    breaker_open: '接口熔断，稍后重试',
    key_cooldown: '凭据处于冷却期',
    safety_blocked: '请求被安全过滤拦截',
    safety_cooldown: '安全过滤冷却中',
    timeout: '请求超时',
    rate_limited: '接口限流',
    auth_error: '接口认证失败',
    coverage_low: '有效答卷覆盖率不足',
    critic_inconclusive: '审计未通过有效答卷校验，暂缓入账',
    manual_critic_blocked: '手动复审拦截了本次入账',
    manual_critic_inconclusive: '手动复审答卷不足，暂缓入账',
    manual_critic_pending: '手动复审尚未完成，暂缓入账',
    ingest_save_failed: '已暂存本轮入账，账本保存失败，可重新处理此回复',
    disabled: '扩展已关闭',
    demo_sandbox: '试玩沙盒处于启用状态',
    secret_origin_mismatch: '接口地址与凭据绑定不一致',
    empty_chat: '当前聊天为空',
    no_valid_message: '没有有效剧情消息',
    load_failed: '账本加载失败',
    load_error: '账本加载失败',
    loading: '账本尚未就绪',
    no_reply: '没有可审计的回复',
    no_probes: '本轮没有适用探针',
    critic_disabled: '生成后审计已关闭',
    ingestion_disabled: 'AI 回复入账已关闭',
    already_committed: '该回复已入账',
    api_error_message: '宿主报告回复生成失败',
    not_assistant_message: '当前消息不是 AI 回复',
    l3_auto_retry: '严重越权，已触发重新生成',
    request_failed: '判别请求失败',
    runtime_error: '阶段执行失败',
};

export function createVeilRuntime({ store, client, bus, host = {} }) {
    const getChatId = host.getChatId || (() => 'default_chat');
    const getChatArray = host.getChatArray || (() => []);
    const getHostCharacterNames = host.getHostCharacterNames || (() => []);
    const getPlayerName = host.getPlayerName || (() => '');
    const setExtensionPrompt = host.setExtensionPrompt || (() => false);
    const retryGeneration = host.retryGeneration || (() => false);
    const emitWorldInfoExtra = host.emitWorldInfoExtra || (async () => false);
    const loadWiEntriesFn = host.loadWorldInfoEntries || ((opts) => loadNativeWorldInfoEntries(globalThis, opts));
    const loadSingleWorldFn = host.loadSingleWorldEntries || ((name, options) => loadSingleWorldEntries(name, globalThis, options));
    const extractMvuFn = host.extractMvuSnapshot || ((chat) => extractMvuSnapshot(globalThis, chat));
    const extractMvuDirFn =
        host.extractExternalCharacterDirectory ||
        host.extractMvuCharacterDirectory ||
        ((chat) => extractExternalCharacterDirectory(globalThis, chat, { playerName: getPlayerName() }));
    const onStateChange = host.onStateChange || (() => {});
    const notifyUser = host.notifyUser || (() => {});

    let settings = { ...DEFAULT_SETTINGS };
    const buildProjection = (ledger, options) => buildEpistemicProjection(ledger, {
        ...options, tone: settings.projectionTone, redactPrivateTruth: true,
    });
    let secretApiKeys = '';
    let settingsWrite = Promise.resolve();
    let usingTTStore = false;

    let currentChatId = '';
    let currentLedger = createEmptyEpistemicLedger('default');
    let ledgerLoadState = 'READY'; // 'READY' | 'LOADING' | 'LOAD_FAILED'
    let ledgerRevision = 1;
    let undoLedgerBackup = null;

    // 独立演示沙盒隔离状态 (P1-T / R48)
    let isDemoSandbox = false;
    let savedRealLedgerRef = null;
    let savedRealLoadState = 'READY';
    let demoUndoLedgerBackup = null;

    let wiSidecarMap = {};
    let availableWiWorlds = [];
    let loadedWiEntries = [];
    const loadedWiByWorld = new Map();
    let loadedWiChatId = '';
    const wiHysteresis = {};
    const wiProcessedNodes = new Set();

    let lastProjection = { text: '', includedCharacters: [], omittedPairsCount: 0 };
    let lastProjectionAmbient = null;
    let lastProjectionSwipeRules = [];
    let lastCritic = null;
    let latestCriticRequestId = 0;
    let lastPreGenTrace = null;
    let lastCriticTrace = null;
    let lastPostGenTrace = null;
    let lastWiAudit = null;
    let nativeWiAuditId = 0;
    let nativeWiAbort = null;
    let lastWiEvaluations = [];
    let linkedRoster = null;
    let rosterPreview = null;
    let diagnosticEvents = [];
    let lastDecisionRoute = null;
    let decisionFailureCount = 0;
    let fetchedModels = [];
    let fetchedModelsEndpoint = '';
    let modelsFetchId = 0;
    let lastError = '';
    const swipeCorrections = new Map();
    let lastUserFloorKeys = new Set();

    // 并发控制与单点版本锁 (P0-F / P0-H / R12 / R13)
    let sessionEpoch = 0;
    let ledgerLoadPromise = null;
    let disposed = false;
    let preGenTaskId = 0;
    let postGenTaskId = 0;
    const generationTraceRuns = {};
    let preGenAbort = null;
    let postGenAbort = null;
    let manualCriticAbort = null;
    let backfillAbort = null;
    const backfillParticipants = new Map();
    let manualCriticVeto = null;
    let manualCriticTraceNode = '';
    let pendingIngestionSave = null;
    let activePostGenPromise = null;
    let activePostGenNodeKey = '';
    let activePostGenTraceRun;
    const decisionCache = new Map();
    const persistChains = new Map();

    function trackRunEvent(stage, reason) {
        if (diagnosticEvents.at(-1)?.stage === stage && diagnosticEvents.at(-1)?.reason === reason) return;
        diagnosticEvents = [...diagnosticEvents.slice(-4), { stage, reason }];
    }

    async function runDecision(request, stage) {
        const epoch = sessionEpoch;
        const appliedSettings = settings;
        try {
            const result = await client.decide(request);
            if (epoch !== sessionEpoch || appliedSettings !== settings || request.signal?.aborted) return result;
            if (result.ok) {
                if (['decisions', 'openai_chat'].includes(result.protocol) && ['direct', 'tt-proxy'].includes(result.route)) {
                    lastDecisionRoute = { protocol: result.protocol, route: result.route };
                }
            } else {
                decisionFailureCount++;
                const errorType = result.errorType;
                trackRunEvent(stage, DIAGNOSTIC_FAILURES.has(errorType) ? errorType : 'request_failed');
            }
            return result;
        } catch (error) {
            if (epoch === sessionEpoch && appliedSettings === settings && !request.signal?.aborted) {
                decisionFailureCount++;
                trackRunEvent(stage, 'request_failed');
            }
            throw error;
        }
    }

    async function observeGeneration(stage, operation, chat) {
        if (disposed) return { skipped: true, reason: 'stale_disposed' };
        const chatId = getChatId();
        const epoch = sessionEpoch;
        const appliedSettings = settings;
        const criticRequestId = latestCriticRequestId;
        const run = Symbol(stage);
        generationTraceRuns[stage] = run;
        const previousFailureCount = decisionFailureCount;
        const result = await operation(chat, run);
        if (epoch !== sessionEpoch || getChatId() !== chatId || appliedSettings !== settings ||
            generationTraceRuns[stage] !== run || result.reason?.startsWith('stale')) return result;
        if (result.skipped && !result.traced) {
            if (stage === 'pre_generation') lastPreGenTrace = buildDecisionTrace('pregen', { status: 'skipped', reason: result.reason });
            else {
                lastPostGenTrace = buildDecisionTrace('postgen', { status: 'skipped', reason: result.reason });
                if (criticRequestId === latestCriticRequestId) {
                    lastCritic = null;
                    bus.update({ lastCritic: null });
                    lastCriticTrace = buildDecisionTrace('critic', { status: 'skipped', reason: result.reason });
                }
            }
        }
        const reason = DIAGNOSTIC_SKIPS.has(result.reason) ? result.reason
            : result.skipped ? 'skipped'
            : result.autoRetried ? 'l3_auto_retry'
            : result.critic?.overallLevel === 'L3' ? 'l3_correction_ready'
            : result.critic?.inconclusive ? 'critic_inconclusive'
            : result.ok ? 'completed'
            : decisionFailureCount === previousFailureCount ? 'runtime_error' : '';
        if (reason) {
            trackRunEvent(stage, reason);
            notifyUI();
        }
        return result;
    }

    function notifyUI() {
        if (disposed) return;
        try {
            onStateChange();
        } catch {
            // ignore
        }
    }

    function formatTracePct(val) {
        if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
        return `${Math.round(val * 100)}%`;
    }

    function decisionTraceStatus(result, inconclusive = false) {
        if (!result.ok) return { status: 'failed', reason: result.errorType || 'request_failed' };
        if (inconclusive || (result.coverageRate ?? 1) < 0.8) return { status: 'inconclusive', reason: 'coverage_low' };
        return { status: 'completed' };
    }

    function buildDecisionTrace(stage, {
        model = '',
        protocol = '',
        latencyMs = 0,
        inputTokens = 0,
        questions = {},
        probeMap = {},
        answers = {},
        invalidIds = [],
        ledger = null,
        sceneSummary = null,
        criticResult = null,
        cached = false,
        status = 'completed',
        reason = '',
        source = '',
    } = {}) {
        const charById = new Map((ledger?.characters || []).map((c) => [c.id, c.name]));
        const factById = new Map((ledger?.facts || []).map((f) => [f.id, f.title]));
        const explained = new Set();
        const items = [];
        const totalQuestions = Object.keys(questions || {}).length;
        const invalid = new Set(invalidIds);
        const answeredCount = Object.keys(questions).filter((key) => Object.hasOwn(answers || {}, key)).length;
        const invalidCount = Object.keys(questions).filter((key) => invalid.has(key)).length;
        const showCoverage = status === 'completed' || status === 'inconclusive' || answeredCount > 0 || invalidCount > 0;
        const missingCount = showCoverage ? totalQuestions - answeredCount - invalidCount : 0;
        const unanswered = (id) => invalid.has(id) ? '答卷无效' : '缺答';
        const choiceLabel = (choice, id, kind) => {
            if (typeof choice !== 'string' || !choice) return unanswered(id);
            if (choice.startsWith('misled_')) return '听信托词';
            if (choice.startsWith('topic_')) return '已确认托词主题';
            if (choice === 'none' && kind !== 'learn') return kind === 'cover_topic' ? '未确认托词主题' : '未提及';
            return Object.hasOwn(TRACE_CHOICE_LABELS, choice) ? TRACE_CHOICE_LABELS[choice] : '已作答';
        };

        if (stage === 'pregen' || stage === 'postgen') {
            if (sceneSummary?.realityLayer) {
                const rc = answers?.sc_reality?.confidence;
                items.push({
                    category: '场景层',
                    label: `现实层级：${choiceLabel(sceneSummary.realityLayer, 'sc_reality', 'scene_reality')}`,
                    scoreText: formatTracePct(rc),
                    verdict: !answers?.sc_reality ? unanswered('sc_reality') : sceneSummary.realityAccepted === false
                        ? '现实层级未确认' : sceneSummary.realityLayer === 'main_reality' ? '当前现实' : '非当下现实',
                    tone: sceneSummary.realityAccepted === false || sceneSummary.realityLayer !== 'main_reality' ? 'warn' : 'ok',
                });
            }
            for (const [qId, info] of Object.entries(probeMap || {})) {
                const ans = answers?.[qId];
                if (!info) continue;
                if (['presence', 'meanwhile_presence', 'auto_entity_mvu_presence', 'auto_entity_presence'].includes(info.kind)) {
                    const name = info.name || charById.get(info.charId || info.candId) || info.charId || info.candId;
                    const p = ans?.noul;
                    items.push({
                        category: '在场判定',
                        label: `${name}${info.kind === 'meanwhile_presence' ? '（幕后）' : info.kind === 'auto_entity_mvu_presence' ? '（名录）' : ''}`,
                        scoreText: formatTracePct(p),
                        verdict: typeof p === 'number' ? (p >= 0.65 ? '在场' : p <= 0.40 ? '离场' : '保持原态') : unanswered(qId),
                        tone: typeof p === 'number' ? (p >= 0.65 ? 'ok' : p <= 0.40 ? 'muted' : 'warn') : 'warn',
                    });
                } else if (info.kind === 'auto_entity_verify') {
                    const p = ans?.noul;
                    items.push({
                        category: '人物验真',
                        label: info.name || info.candId,
                        scoreText: formatTracePct(p),
                        verdict: typeof p === 'number' ? (p >= 0.84 ? '确认人物' : p <= 0.45 ? '拦截噪声' : '暂不入账') : unanswered(qId),
                        tone: typeof p === 'number' ? (p >= 0.84 ? 'ok' : 'muted') : 'warn',
                    });
                } else if (info.kind === 'auto_secret_main' || info.kind === 'auto_secret_mw') {
                    const p = ans?.noul;
                    items.push({
                        category: info.kind === 'auto_secret_mw' ? '幕后捕获' : '私密捕获',
                        label: info.eventId,
                        scoreText: formatTracePct(p),
                        verdict: typeof p === 'number' ? (p >= 0.78 ? '捕获秘密' : '普通剧情') : unanswered(qId),
                        tone: typeof p === 'number' && p >= 0.78 ? 'warn' : 'muted',
                    });
                } else if (info.kind === 'learn') {
                    const choice = ans?.choice;
                    const cName = charById.get(info.charId) || info.charId;
                    const fTitle = factById.get(info.factId) || info.factId;
                    items.push({
                        category: '认知变化',
                        label: `${cName} × ${fTitle}`,
                        scoreText: formatTracePct(ans?.confidence),
                        verdict: choiceLabel(choice, qId, info.kind),
                        tone: !choice ? 'warn' : choice === 'none' ? 'muted' : 'ok',
                    });
                }
                if (['presence', 'meanwhile_presence', 'auto_entity_mvu_presence', 'auto_entity_presence',
                    'auto_entity_verify', 'auto_secret_main', 'auto_secret_mw', 'learn'].includes(info.kind)) explained.add(qId);
            }
            if (sceneSummary?.realityLayer) explained.add('sc_reality');
        } else {
            for (const [qId, info] of Object.entries(probeMap || {})) {
                const ans = answers?.[qId];
                if (!info) continue;
                const p = ans?.noul;
                const threshold = Number(settings.criticThreshold) || 0.72;
                if (info.kind === 'epistemic_leak') {
                    items.push({
                        category: '越权审计',
                        label: `${info.charName || info.charId} × ${info.factTitle || info.factId}`,
                        scoreText: formatTracePct(p),
                        verdict: typeof p === 'number' ? (p >= threshold ? '疑似越权' : '守口如瓶') : unanswered(qId),
                        tone: typeof p === 'number' ? (p >= threshold ? 'err' : 'ok') : 'warn',
                    });
                } else if (info.kind === 'mind_reading') {
                    items.push({
                        category: '防读心',
                        label: info.floorLabel ? `偷听内心（${info.floorLabel}）` : '偷听玩家内心独白',
                        scoreText: formatTracePct(p),
                        verdict: typeof p === 'number' ? (p >= threshold ? '疑似读心' : '未读心') : unanswered(qId),
                        tone: typeof p === 'number' ? (p >= threshold ? 'err' : 'ok') : 'warn',
                    });
                } else if (info.kind === 'parallel_scene_leak') {
                    items.push({
                        category: '防串场',
                        label: '平行幕后场景串台检查',
                        scoreText: formatTracePct(p),
                        verdict: typeof p === 'number' ? (p >= threshold ? '疑似串场' : '隔离正常') : unanswered(qId),
                        tone: typeof p === 'number' ? (p >= threshold ? 'err' : 'ok') : 'warn',
                    });
                } else if (info.kind === 'agency_violation') {
                    items.push({
                        category: '代操检查',
                        label: '代写玩家行动/心理',
                        scoreText: formatTracePct(p),
                        verdict: typeof p === 'number' ? (p >= threshold ? '疑似代操' : '正常') : unanswered(qId),
                        tone: typeof p === 'number' ? (p >= threshold ? 'warn' : 'ok') : 'warn',
                    });
                }
                if (['epistemic_leak', 'mind_reading', 'parallel_scene_leak', 'agency_violation'].includes(info.kind)) explained.add(qId);
            }
        }
        if (showCoverage) {
            for (const [key, question] of Object.entries(questions)) {
                if (explained.has(key)) continue;
                const answer = answers?.[key];
                const verdict = question.type === 'choice' ? choiceLabel(answer?.choice, key, probeMap[key]?.kind) :
                    question.type === 'score' ? answer?.score : Number.isFinite(answer?.noul) ? '已作答' : undefined;
                items.push({
                    category: '辅助探针',
                    label: ({ sc_tension: '场景张力', sc_hostility: '敌意强度', sc_deception: '表里不一' })[key] || key,
                    scoreText: formatTracePct(question.type === 'noul' ? answer?.noul : answer?.confidence),
                    verdict: String(verdict ?? unanswered(key)),
                    tone: answer ? 'muted' : 'warn',
                });
            }
        }

        return {
            stage,
            timestamp: Date.now(),
            model: String(model || ''),
            protocol: String(protocol || ''),
            latencyMs: Number(latencyMs) || 0,
            inputTokens: Number(inputTokens) || 0,
            cached: Boolean(cached),
            totalQuestions,
            answeredCount,
            missingCount,
            invalidCount,
            overallLevel: criticResult?.overallLevel || '',
            status,
            source,
            error: Object.hasOwn(TRACE_REASONS, reason) ? TRACE_REASONS[reason]
                : status === 'failed' ? TRACE_REASONS.request_failed : status === 'skipped' ? '本轮未运行此阶段' : '',
            skippedByBudgetCount: criticResult?.skippedByBudgetCount || 0,
            items,
        };
    }

    function cancelAllInFlightTasks() {
        preGenTaskId += 1;
        postGenTaskId += 1;
        nativeWiAuditId += 1;
        delete generationTraceRuns.pre_generation;
        delete generationTraceRuns.post_generation;
        nativeWiAbort?.abort();
        nativeWiAbort = null;
        manualCriticAbort?.abort();
        manualCriticAbort = null;
        manualCriticVeto = null;
        manualCriticTraceNode = '';
        activePostGenPromise = null;
        activePostGenNodeKey = '';
        activePostGenTraceRun = undefined;
        if (lastPreGenTrace?.status === 'running') lastPreGenTrace = null;
        if (lastCriticTrace?.status === 'running') lastCriticTrace = null;
        if (lastPostGenTrace?.status === 'running') lastPostGenTrace = null;
        backfillAbort?.abort();
        backfillAbort = null;
        if (preGenAbort) {
            try {
                preGenAbort.abort();
            } catch {
                // ignore
            }
            preGenAbort = null;
        }
        if (postGenAbort) {
            try {
                postGenAbort.abort();
            } catch {
                // ignore
            }
            postGenAbort = null;
        }
    }

    function collectRecentEpistemicChanges(ledger) {
        const activeFacts = new Map(ledger.facts.filter((fact) => !fact.archived).map((fact) => [fact.id, fact]));
        return (ledger.historyLog || []).filter((change) => activeFacts.has(change.factId)).slice(0, 10)
            .map((change) => ({
                messageIndex: Number(change.messageIndex) || 0,
                charName: change.charName || '角色',
                factTitle: activeFacts.get(change.factId).title,
                from: change.from || 'unaware',
                to: change.to || 'known',
                knowsTruth: Boolean(change.knowsTruth),
                evidence: String(change.evidence || '').slice(0, 60),
            }));
    }

    function buildSanitizedWorldInfoIsolationRules(wiAudit, ledger) {
        const warnings = Array.isArray(wiAudit?.warnings) ? wiAudit.warnings : [];
        if (warnings.length === 0 || !ledger) return [];
        const facts = new Map((ledger.facts || []).map((fact) => [fact.id, fact]));
        const hasPrivateTruth = createPrivateTruthMatcher(listPrivateProjectionFacts(ledger));
        const presentChars = (ledger.characters || []).filter((c) => !c.isPlayer && c.present);
        if (presentChars.length === 0) return [];

        const seen = new Set();
        const auditedFacts = new Set();
        const safeNames = new Map();
        const rules = [];
        for (const w of warnings) {
            if (auditedFacts.has(w.factId)) continue;
            auditedFacts.add(w.factId);
            const fact = facts.get(w.factId);
            if (!fact) continue;
            // 按当前实时认知状态复核，若角色本轮已合法知情则不再误伤
            const stillUnauthorized = presentChars
                .filter((c) => needsCriticAudit(fact, getBelief(ledger, c.id, fact.id)))
                .map((c) => {
                    if (!safeNames.has(c.id)) safeNames.set(c.id, hasPrivateTruth(c.name) ? '一名在场角色' : c.name);
                    return safeNames.get(c.id);
                });
            if (stillUnauthorized.length === 0) continue;

            const dedupKey = stillUnauthorized.join('、');
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            if (rules.length === 4) {
                rules[3] = '所有在场角色只能引用自身已明确获知的世界书信息，其余未公开细节均不得提及或暗示。';
                break;
            }
            rules.push(`严禁 ${stillUnauthorized.join('、')} 依据本轮激活的世界书背景提前知晓、引用或暗示未公开细节。`);
        }
        return rules;
    }

    function getRecentUserInnerEvents(chatArr, beforeIndex = chatArr.length) {
        const innerEvents = [];
        const seen = new Set();
        let userMessages = 0;
        let remainingChars = 900;
        for (let i = beforeIndex - 1; i >= 0 && userMessages < 3; i -= 1) {
            const msg = chatArr[i];
            if (!msg?.is_user || msg.is_system) continue;
            const events = segmentEvents(msg.mes ?? msg.content ?? '', {
                speaker: msg.name || 'Player', isUser: true, sample: false,
            });
            if (events.length === 0) continue;
            userMessages += 1;
            for (const event of events.reverse()) {
                if (event.channel !== 'inner') continue;
                const text = event.text.replace(/\s+/g, ' ').trim();
                if (!text || seen.has(text)) continue;
                seen.add(text);
                const clipped = text.slice(0, remainingChars).replace(/[\uD800-\uDBFF]$/u, '');
                if (!clipped) return innerEvents;
                innerEvents.push({ ...event, messageIndex: i, text: clipped });
                remainingChars -= innerEvents.at(-1).text.length;
                if (innerEvents.length >= 6 || remainingChars <= 0) return innerEvents;
            }
        }
        return innerEvents;
    }

    function getRecentEpistemicTexts(chat, beforeIndex) {
        return chat.slice(Math.max(0, beforeIndex - 6), beforeIndex).reverse()
            .filter((msg) => msg && !msg.is_system)
            .map((msg) => cleanMessageText(msg.mes ?? msg.content ?? '').slice(-1500));
    }

    function extractRecentAmbientConstraints(chatArr = [], latestEvents = [], sceneSummary = null, recentInnerEvents = null) {
        const hasInner = latestEvents.some((e) => e.channel === 'inner') ||
            (recentInnerEvents ?? getRecentUserInnerEvents(chatArr)).length > 0;

        const recentMwTexts = [];
        for (const msg of (chatArr || []).slice(-3)) {
            if (!msg || msg.is_system) continue;
            const ch = extractNarrativeChannels(msg.mes ?? msg.content ?? '');
            if (ch.hasMeanwhile && ch.meanwhileText) recentMwTexts.push(ch.meanwhileText);
        }

        return {
            hasRecentInnerThoughts: hasInner,
            hasRecentMeanwhile: recentMwTexts.length > 0,
            recentMeanwhileText: recentMwTexts.join('\n---\n'),
            realityLayer: sceneSummary?.realityLayer || 'main_reality',
        };
    }

    function enrichMvuSnapshotWithLocations(baseSnap, mvuDir, trackedChars = []) {
        const out = baseSnap && typeof baseSnap === 'object' ? { ...baseSnap } : {};
        if (mvuDir?.available) {
            if (mvuDir.currentLocation && !out['当前地点']) {
                out['当前地点'] = mvuDir.currentLocation;
            }
            const trackedSet = new Set((trackedChars || []).map((c) => String(c.name || '').trim().toLowerCase()));
            let addedLocs = 0;
            for (const mc of mvuDir.characters || []) {
                if (!mc.location) continue;
                if (trackedSet.size > 0 && !trackedSet.has(mc.name.toLowerCase())) continue;
                out[`${mc.name}.所在地点`] = mc.location;
                addedLocs += 1;
                if (addedLocs >= 6) break;
            }
        }
        return Object.keys(out).length > 0 ? out : null;
    }

    function proposeAutoCharacterCandidates(workLedger, chatArr, mvuDir = null) {
        if (settings.enableAutoDiscovery === false) return [];
        return proposeEntityCandidates({
            hostCharacterNames: getHostCharacterNames(),
            chat: chatArr,
            existingCharacters: workLedger.characters || [],
            ignoredNames: workLedger.ignoredCharacterNames || [],
            rejectedNames: workLedger.autoRejectedNames || [],
            playerName: getPlayerName(),
            mvuDirectory: mvuDir,
            maxCandidates: 6,
        });
    }

    function getCharacterBeliefMaps(ledger) {
        return [ledger.initialBeliefs, ledger.beliefs, ledger.manualOverrides, ledger.checkpoint?.beliefs, ledger.checkpoint?.originBeliefs,
            ...Object.values(ledger.nodeDeltas || {}).map((delta) => delta?.beliefUpdates)].filter(Boolean);
    }

    function getPrunableCharacters(ledger, roster) {
        const candidates = ledger.characters.filter((character) => character.autoDiscovered && !character.isPlayer &&
            !character.discoveredByMvu && !ledger.manualPresenceOverrides?.[character.id]?.locked &&
            isLikelyNonPersonNoise(character.name));
        if (!candidates.length) return candidates;

        const lockedIds = new Set();
        for (const map of getCharacterBeliefMaps(ledger)) {
            for (const [key, belief] of Object.entries(map)) {
                if (belief?.locked ?? belief?.belief?.locked) lockedIds.add(key.split('::')[0]);
            }
        }
        const directoryNames = new Set((roster?.characters || []).map((entry) => normalizeCharacterName(entry.name)));
        return candidates.filter((character) => !lockedIds.has(character.id) &&
            !directoryNames.has(normalizeCharacterName(character.name)));
    }

    function removeCharacterFromLedger(ledger, charId) {
        if (!ledger) return;
        const target = (ledger.characters || []).find((c) => c.id === charId);
        if (target?.autoDiscovered && target.name) {
            if (!Array.isArray(ledger.ignoredCharacterNames)) ledger.ignoredCharacterNames = [];
            if (!ledger.ignoredCharacterNames.includes(target.name)) {
                ledger.ignoredCharacterNames.push(target.name);
            }
        }
        ledger.characters = (ledger.characters || []).filter((c) => c.id !== charId);
        delete ledger.manualPresenceOverrides?.[charId];
        delete ledger.checkpoint?.presentMap?.[charId];
        if (Array.isArray(ledger.checkpoint?.verifiedPresenceIds)) {
            ledger.checkpoint.verifiedPresenceIds = ledger.checkpoint.verifiedPresenceIds.filter((id) => id !== charId);
        }
        for (const delta of Object.values(ledger.nodeDeltas || {})) {
            delete delta?.presenceUpdates?.[charId];
            if (Array.isArray(delta?.changes)) delta.changes = delta.changes.filter((change) => change.charId !== charId);
            if (Array.isArray(delta?.mergedBeliefKeys)) {
                delta.mergedBeliefKeys = delta.mergedBeliefKeys.filter((key) => !key.startsWith(`${charId}::`));
            }
        }
        ledger.historyLog = (ledger.historyLog || []).filter((change) => change.charId !== charId);
        if (Array.isArray(ledger.checkpoint?.historyLog)) {
            ledger.checkpoint.historyLog = ledger.checkpoint.historyLog.filter((change) => change.charId !== charId);
        }
        for (const map of getCharacterBeliefMaps(ledger)) {
            for (const k of Object.keys(map)) {
                if (k.startsWith(`${charId}::`)) delete map[k];
            }
        }
    }

    function remapBackfillParticipants(primaryId, duplicateId) {
        for (const participant of backfillParticipants.values()) {
            if (participant.currentId === duplicateId) participant.currentId = primaryId;
        }
    }

    function mergeDuplicateCharInto(workLedger, primary, dup) {
        if (!primary || !dup || primary.id === dup.id || primary.isPlayer || dup.isPlayer) return false;
        const aliasSet = new Set([
            ...(Array.isArray(primary.aliases) ? primary.aliases : []),
            dup.name,
            ...(Array.isArray(dup.aliases) ? dup.aliases : []),
        ]);
        aliasSet.delete(primary.name);
        primary.aliases = [...aliasSet].filter(Boolean);
        primary.mergedAliases = [...new Set([
            ...(primary.mergedAliases || []), dup.name, ...(dup.aliases || []), ...(dup.mergedAliases || []),
        ])].filter((alias) => alias && alias !== primary.name);
        if (workLedger === currentLedger) remapBackfillParticipants(primary.id, dup.id);
        if (Number(dup.lastActiveTurn) > Number(primary.lastActiveTurn ?? -1)) primary.lastActiveTurn = dup.lastActiveTurn;
        if (primary.autoDiscovered && dup.discoveredByMvu) primary.discoveredByMvu = true;
        const movePresence = (bucket, preferSource = () => false) => {
            if (!bucket || !Object.hasOwn(bucket, dup.id)) return;
            if (!Object.hasOwn(bucket, primary.id) || preferSource(bucket[dup.id], bucket[primary.id])) {
                bucket[primary.id] = bucket[dup.id];
            }
            delete bucket[dup.id];
        };
        const preferOverride = (source, target) => Boolean(source?.locked) !== Boolean(target?.locked)
            ? Boolean(source?.locked)
            : Number(source?.updatedAt || 0) > Number(target?.updatedAt || 0);
        movePresence(workLedger.manualPresenceOverrides, preferOverride);
        const checkpointPresence = workLedger.checkpoint?.presentMap;
        const verified = workLedger.checkpoint?.verifiedPresenceIds;
        const verifiedAtCheckpoint = (ch) => !ch.autoDiscovered || (Array.isArray(verified)
            ? verified.includes(ch.id)
            : Object.hasOwn(checkpointPresence || {}, ch.id) &&
                Boolean(checkpointPresence[ch.id]) !== Boolean(ch.initialPresent ?? ch.present));
        movePresence(checkpointPresence, () => verifiedAtCheckpoint(dup) && !verifiedAtCheckpoint(primary));
        if (Array.isArray(verified) && verified.includes(dup.id)) {
            workLedger.checkpoint.verifiedPresenceIds = [...new Set(verified.map((id) => id === dup.id ? primary.id : id))];
        }
        primary.initialPresent ??= primary.present;
        primary.initialPresent ||= Boolean(dup.initialPresent ?? dup.present);

        const moveBeliefs = (bucket, pick = preferMergedBelief) => {
            if (!bucket) return;
            for (const key of Object.keys(bucket)) {
                if (!key.startsWith(`${dup.id}::`)) continue;
                const targetKey = primary.id + key.slice(dup.id.length);
                bucket[targetKey] = pick(bucket[targetKey], bucket[key]);
                delete bucket[key];
            }
        };
        for (const bucket of [workLedger.initialBeliefs, workLedger.beliefs, workLedger.checkpoint?.beliefs, workLedger.checkpoint?.originBeliefs]) {
            moveBeliefs(bucket);
        }
        moveBeliefs(workLedger.manualOverrides, (target, source) => {
            if (!target) return source;
            const targetLocked = Boolean(target.locked ?? target.belief?.locked);
            const sourceLocked = Boolean(source.locked ?? source.belief?.locked);
            if (targetLocked && sourceLocked) {
                return preferMergedBelief(target.belief, source.belief) === source.belief ? source : target;
            }
            return preferOverride({ ...source, locked: sourceLocked }, { ...target, locked: targetLocked }) ? source : target;
        });
        for (const delta of Object.values(workLedger.nodeDeltas || {})) {
            if (!delta) continue;
            movePresence(delta.presenceUpdates);
            moveBeliefs(delta.beliefUpdates);
            // 只对合并前已有的增量用归并优先级，后续正常获知与人工纠偏仍按时间回放。
            const mergedKeys = new Set((delta.mergedBeliefKeys || []).map((key) =>
                key.startsWith(`${dup.id}::`) ? primary.id + key.slice(dup.id.length) : key));
            for (const key of Object.keys(delta.beliefUpdates || {})) {
                if (key.startsWith(`${primary.id}::`)) mergedKeys.add(key);
            }
            if (mergedKeys.size) delta.mergedBeliefKeys = [...mergedKeys];
            for (const change of delta?.changes || []) {
                if (change.charId === dup.id) Object.assign(change, { charId: primary.id, charName: primary.name });
            }
        }
        for (const change of workLedger.checkpoint?.historyLog || []) {
            if (change.charId === dup.id) Object.assign(change, { charId: primary.id, charName: primary.name });
        }
        workLedger.characters.splice(workLedger.characters.indexOf(dup), 1);
        return true;
    }

    function syncCharacterIdentities(workLedger, mvuDir) {
        const chars = workLedger.characters || [];
        const roster = mvuDir?.available && Array.isArray(mvuDir.characters) ? mvuDir.characters : [];
        const nameKey = normalizeCharacterName;
        const names = new Map();
        const aliases = new Map();
        const addOwner = (map, label, owner) => {
            const key = nameKey(label);
            if (!key) return;
            if (!map.has(key)) map.set(key, new Set());
            map.get(key).add(owner);
        };
        for (const entry of roster) {
            addOwner(names, entry.name, entry);
            for (const alias of entry.aliases || []) addOwner(aliases, alias, entry);
        }
        const rosterClaims = (ch) => {
            const byName = names.get(nameKey(ch.name));
            if (byName) return byName;
            const claims = new Set(aliases.get(nameKey(ch.name)));
            for (const alias of ch.aliases || []) {
                for (const entry of names.get(nameKey(alias)) || []) claims.add(entry);
            }
            return claims;
        };

        let changed = false;
        for (const entry of roster) {
            if (names.get(nameKey(entry.name))?.size !== 1) continue;
            const entryAliases = (entry.aliases || []).filter((alias) =>
                !names.has(nameKey(alias)) && aliases.get(nameKey(alias))?.size === 1);
            const labels = [entry.name, ...entryAliases];
            const matched = chars.filter((ch) => {
                const claims = rosterClaims(ch);
                if (ch.isPlayer || claims.size !== 1 || !claims.has(entry)) return false;
                return labels.some((label) => equivalentCharacterNames(ch.name, label)) ||
                    (ch.aliases || []).some((alias) => equivalentCharacterNames(alias, entry.name));
            });
            const manual = matched.filter((c) => !c.autoDiscovered);
            if (matched.length === 0 || manual.length > 1) continue;
            const ambiguousSpelling = matched.some((ch) => matched.some((other) =>
                nameKey(ch.name) === nameKey(other.name) && !equivalentCharacterNames(ch.name, other.name)));
            if (ambiguousSpelling) continue;

            const primary = manual[0] || matched.find((c) => c.name === entry.name) ||
                matched.find((c) => equivalentCharacterNames(c.name, entry.name)) || matched[0];
            const nextAliases = new Set(primary.aliases || []);
            for (const label of labels) {
                if (label !== primary.name && nextAliases.size < 10) nextAliases.add(label);
            }
            if (nextAliases.size !== (primary.aliases || []).length) {
                primary.aliases = [...nextAliases];
                changed = true;
            }
            if (primary.autoDiscovered && !primary.discoveredByMvu) {
                primary.discoveredByMvu = true;
                changed = true;
            }
            for (const other of matched) {
                if (other !== primary && other.autoDiscovered) changed = mergeDuplicateCharInto(workLedger, primary, other) || changed;
            }
        }

        // 无权威名录时，只归并全名繁简等价，或自动记录命中唯一别名的情况。
        // 同一比较键下存在互不等价的字形、多个手动记录或玩家时，保留整组。
        const byName = new Map();
        const byAlias = new Map();
        for (const ch of chars) {
            addOwner(byName, ch.name, ch);
            for (const alias of ch.aliases || []) addOwner(byAlias, alias, ch);
        }
        for (const [key, group] of byName) {
            const matched = [...group].filter((ch) => chars.includes(ch));
            if (matched.length === 0 || matched.some((ch) => ch.isPlayer || rosterClaims(ch).size > 0)) continue;
            if (!matched.every((ch) => matched.every((other) => equivalentCharacterNames(ch.name, other.name)))) continue;
            const aliasOwners = [...(byAlias.get(key) || [])].filter((ch) =>
                chars.includes(ch) && !group.has(ch));
            if (aliasOwners.length > 1) continue;
            const owner = aliasOwners[0];
            if (owner && (owner.isPlayer || rosterClaims(owner).size > 0 ||
                [...(byAlias.get(nameKey(owner.name)) || [])].some((ch) => ch !== owner) ||
                matched.some((ch) => (ch.aliases || []).some((alias) =>
                    [...(byName.get(nameKey(alias)) || [])].some((other) => other !== ch && other !== owner))))) continue;
            const primary = owner || matched.find((ch) => !ch.autoDiscovered) || matched[0];
            if (matched.some((ch) => ch !== primary && !ch.autoDiscovered)) continue;
            for (const other of matched) {
                if (other === primary) continue;
                if (owner && !owner.aliases.some((alias) => equivalentCharacterNames(alias, other.name))) continue;
                changed = mergeDuplicateCharInto(workLedger, primary, other) || changed;
            }
        }
        return changed;
    }

    function applyAutoEntityVerificationOutcome(workLedger, entityEval, delta, currentTurnIndex) {
        let changed = false;
        if (!entityEval) return false;

        if (entityEval.rejectedNames.length > 0) {
            if (!Array.isArray(workLedger.autoRejectedNames)) workLedger.autoRejectedNames = [];
            const set = new Set(workLedger.autoRejectedNames.map((x) => String(x).toLowerCase()));
            for (const rn of entityEval.rejectedNames) {
                const lower = String(rn || '').trim().toLowerCase();
                if (lower && !set.has(lower)) {
                    workLedger.autoRejectedNames.push(rn);
                    set.add(lower);
                    changed = true;
                }
            }
            if (workLedger.autoRejectedNames.length > 120) {
                workLedger.autoRejectedNames = workLedger.autoRejectedNames.slice(-120);
            }
        }

        if (entityEval.evictedCharIds.length > 0) {
            const evictSet = new Set(entityEval.evictedCharIds);
            workLedger.characters = (workLedger.characters || []).filter((c) => !evictSet.has(c.id));
            changed = true;
        }

        if (entityEval.approvedCharacters.length > 0) {
            workLedger.characters.push(...entityEval.approvedCharacters);
            changed = true;
        }

        // 把新准入角色的在场判定合并进本轮增量与 presenceMap（供同轮自动秘密准确授知情权！）
        for (const [cid, pres] of Object.entries(entityEval.presenceUpdates || {})) {
            delta.presenceUpdates[cid] = pres;
            if (delta.presenceMap instanceof Map) {
                delta.presenceMap.set(cid, pres ? 0.92 : 0.08);
            }
            changed = true;
        }

        // 刷新本轮在场自动角色的活跃回合号（供长局 LRU 淘汰决策）
        for (const ch of workLedger.characters || []) {
            if (!ch.autoDiscovered) continue;
            const presNow = ch.id in delta.presenceUpdates ? delta.presenceUpdates[ch.id] : ch.present;
            if (presNow) {
                ch.lastActiveTurn = Math.max(Number(ch.lastActiveTurn) || 0, currentTurnIndex);
            }
        }

        return changed;
    }

    function getLastUserNode(chatArr, chain) {
        for (let i = chatArr.length - 1; i >= 0; i--) {
            const m = chatArr[i];
            if (!m?.is_user || m.is_system || !chain[i]?.chainKey) continue;
            const { mainText, meanwhileText } = extractNarrativeChannels(m.mes ?? m.content ?? '');
            if (mainText || meanwhileText) return chain[i];
        }
        return null;
    }

    function rememberUserFloors(chatArr, deleted = false) {
        const nextKeys = new Set(computeChatChain(chatArr).filter((node) => node?.isUser).map((node) => node.chainKey));
        const removed = deleted ? new Set([...lastUserFloorKeys].filter((key) => !nextKeys.has(key))) : null;
        lastUserFloorKeys = nextKeys;
        if (!removed?.size) return;
        for (const key of removed) swipeCorrections.delete(key);
        const retries = currentLedger.autoRetryKeys || [];
        const remaining = retries.filter((key) => !removed.has(key));
        if (remaining.length !== retries.length) {
            currentLedger.autoRetryKeys = remaining;
            void enqueuePersistLedger(currentChatId, currentLedger);
        }
    }

    function getSwipeRules(chatArr, chain = computeChatChain(chatArr)) {
        return swipeCorrections.get(getLastUserNode(chatArr, chain)?.chainKey) || [];
    }

    function rememberSwipeCorrection(floorKey, rules) {
        swipeCorrections.delete(floorKey);
        swipeCorrections.set(floorKey, rules);
        if (swipeCorrections.size > 32) swipeCorrections.delete(swipeCorrections.keys().next().value);
    }

    function buildSanitizedSwipeCorrectionRules(criticResult, ledgerObj) {
        if (!criticResult || criticResult.overallLevel !== 'L3') return [];
        const privateFacts = listPrivateProjectionFacts(ledgerObj);
        const rules = [];
        const seen = new Set();
        for (const v of criticResult.violations || []) {
            if (v.level !== 'L3') continue;
            let rule = '';
            if (v.kind === 'mind_reading') {
                rule = '上一版回复出现了偷听玩家内心独白的越权行为。本次重生成严禁任何角色察觉、复述或暗示玩家未说出口的心理活动。';
            } else if (v.kind === 'parallel_leak') {
                rule = '上一版回复出现了平行幕后场景串台。主场景角色绝对不知道平行幕后场景中发生的任何事，禁止提及或暗示。';
            } else if (v.kind === 'epistemic_leak' && v.charId) {
                const ch = (ledgerObj?.characters || []).find((c) => c.id === v.charId);
                const f = (ledgerObj?.facts || []).find((x) => x.id === v.factId);
                const charName = ch?.name && !containsPrivateTruth(ch.name, privateFacts) ? ch.name : '该角色';
                // 严格只使用脱敏公开标签，绝不反向泄露真相文本！
                const safeTopic = isSafeFalseNarrative(f?.publicLabel, privateFacts) ? f.publicLabel : '某件未公开内幕';
                rule = `上一版回复中「${charName}」越权提及了其不应知晓的【${safeTopic}】。本次重生成中「${charName}」对此事必须保持完全不知情，绝不可主动提及、试探或暗示。`;
            }
            if (rule && !seen.has(rule)) {
                seen.add(rule);
                rules.push(rule);
            }
        }
        return rules.slice(0, 4);
    }

    function refreshSwipeProjection(ledger, ambient = lastProjectionAmbient) {
        lastProjectionAmbient = ambient;
        lastProjectionSwipeRules = getSwipeRules(getChatArray());
        lastProjection = buildProjection(ledger, {
            ambientConstraints: ambient,
            swipeCorrectionRules: lastProjectionSwipeRules,
            worldInfoIsolationRules: buildSanitizedWorldInfoIsolationRules(lastWiAudit, ledger),
        });
        if (!settings.enabled || settings.shadowMode || !settings.enableEpistemicProjection) return false;
        return applyEpistemicPromptInjection(lastProjection.text);
    }

    function applyEpistemicPromptInjection(text) {
        const rawDepth = settings.projectionDepth;
        const depth = rawDepth === 0 || rawDepth === '0' ? 0 : Math.max(0, Number(rawDepth) || 1);
        const safeText = containsPrivateTruth(text, listPrivateProjectionFacts(currentLedger)) ? '' : text;
        return setExtensionPrompt(PROMPT_INJECT_KEY, safeText || '', depth);
    }

    function applyWorldInfoAugmentInjection(text) {
        const rawDepth = settings.projectionDepth;
        const depth = rawDepth === 0 || rawDepth === '0' ? 0 : Math.max(0, Number(rawDepth) || 1);
        setExtensionPrompt(WI_AUGMENT_PROMPT_KEY, text || '', depth);
    }

    function clearAllPromptInjections() {
        applyEpistemicPromptInjection('');
        applyWorldInfoAugmentInjection('');
    }

    /**
     * 串行版本化持久化（禁止 LOAD_FAILED / 演示沙盒 / 过期 ledgerRevision 写入，写完清理键防泄漏 P0-G / P0-H / P2-01）
     */
    function enqueuePersistLedger(chatId, ledgerObj, expectedRevision = ledgerRevision, reconcile = null) {
        if (disposed || !chatId || isDemoSandbox || ledgerLoadState !== 'READY') {
            return Promise.resolve({ skipped: true, reason: ledgerLoadState === 'LOAD_FAILED' ? 'load_failed_readonly' : 'demo_or_empty' });
        }
        const snapshot = structuredClone(ledgerObj);
        const key = sanitizeStoreKey(chatId);
        const prev = persistChains.get(chatId) || Promise.resolve();

        let thisPromise;
        thisPromise = prev
            .catch(() => {})
            .then(async () => {
                // 快照绑定原聊天键并按提交顺序写入。切聊或试玩只影响后续提交。
                if (disposed) return { skipped: true, reason: 'disposed' };
                await store.setJson('ledgers', key, snapshot);
                if (!disposed && reconcile?.(snapshot)) await store.setJson('ledgers', key, snapshot);
                return { ok: true };
            })
            .catch(() => {
                const error = '账本保存失败';
                if (!disposed && chatId === currentChatId && expectedRevision === ledgerRevision) lastError = error;
                return { ok: false, error };
            })
            .finally(() => {
                if (persistChains.get(chatId) === thisPromise) {
                    persistChains.delete(chatId);
                }
            });

        persistChains.set(chatId, thisPromise);
        return thisPromise;
    }

    function queueSettingsWrite(operation) {
        const write = settingsWrite.then(operation);
        settingsWrite = write.catch(() => {});
        return write;
    }

    async function saveSettingsOnly(nextSettings) {
        await store.setJson('config', 'settings', normalizeSettingsPatch(nextSettings));
    }

    /**
     * 启动加载设置与独立凭据（P1-N / R44：先写后读回核验，失败绝不删旧副本！）
     */
    async function loadSettingsAndSecrets() {
        usingTTStore = store.isUsingTTStore();
        const savedRes = await store.getJsonDetailed('config', 'settings');
        const saved = savedRes.status === 'ok' ? savedRes.value : null;

        const { apiKeys: legacyValue, ...config } = saved && typeof saved === 'object' ? saved : {};
        const legacySecret = typeof legacyValue === 'string' ? legacyValue.trim() : '';
        settings = { ...DEFAULT_SETTINGS, ...normalizeSettingsPatch(config) };
        try {
            const record = await store.getSecretRecord('api_keys');
            secretApiKeys = record?.secret ?? legacySecret;
            settings.secretBoundOrigin = secretApiKeys
                ? record?.boundOrigin ?? (settings.secretBoundOrigin || getOriginSafe(settings.endpoint))
                : '';
            if (legacySecret && !record) {
                const write = await store.setSecret('api_keys', legacySecret, settings.secretBoundOrigin);
                const readBack = await store.getSecretRecord('api_keys');
                if (!write.persisted || readBack?.secret !== legacySecret || readBack.boundOrigin !== settings.secretBoundOrigin) {
                    lastError = '凭据独立存储未能确认持久化，已保留原配置副本';
                } else {
                    await saveSettingsOnly(settings);
                }
            } else if (legacySecret && record) {
                await saveSettingsOnly(settings);
            }
        } catch {
            lastError = '凭据读取或迁移失败，已保留原配置副本';
        }

        const sidecarRes = await store.getJsonDetailed('wi_meta', 'sidecar_map');
        wiSidecarMap = sidecarRes.status === 'ok' && sidecarRes.value && typeof sidecarRes.value === 'object' ? sidecarRes.value : {};
    }

    function rebuildLoadedWiEntriesList() {
        const merged = [];
        for (const list of loadedWiByWorld.values()) {
            merged.push(...list);
        }
        loadedWiEntries = merged;
    }

    async function reloadWorldInfoEntries(extraTargetWorlds = []) {
        const targetChat = currentChatId;
        const epoch = sessionEpoch;
        const sidecarWorlds = Object.keys(wiSidecarMap || {})
            .map((k) => k.split('::')[0])
            .filter(Boolean);
        const res = await loadWiEntriesFn({ targetWorlds: [...new Set([...sidecarWorlds, ...extraTargetWorlds])] });
        if (epoch !== sessionEpoch || targetChat !== currentChatId || targetChat !== getChatId()) return [];
        if (res && res.available) {
            availableWiWorlds = Array.isArray(res.worlds) ? res.worlds : [];
            loadedWiByWorld.clear();
            for (const entry of res.entries || []) {
                if (!loadedWiByWorld.has(entry.world)) loadedWiByWorld.set(entry.world, []);
                loadedWiByWorld.get(entry.world).push(entry);
            }
            rebuildLoadedWiEntriesList();
            loadedWiChatId = targetChat;
        } else {
            availableWiWorlds = [];
            loadedWiByWorld.clear();
            loadedWiEntries = [];
            loadedWiChatId = targetChat;
        }
        return loadedWiEntries;
    }

    async function loadWorldEntriesByName(worldName) {
        const clean = String(worldName || '').trim();
        if (!clean) return [];
        const epoch = sessionEpoch;
        const list = await loadSingleWorldFn(clean);
        if (epoch !== sessionEpoch) return [];
        loadedWiByWorld.set(clean, Array.isArray(list) ? list : []);
        rebuildLoadedWiEntriesList();
        loadedWiChatId = currentChatId;
        notifyUI();
        return loadedWiByWorld.get(clean) || [];
    }

    function unloadWorldEntriesByName(worldName) {
        const clean = String(worldName || '').trim();
        if (!clean || !loadedWiByWorld.has(clean)) return false;
        loadedWiByWorld.delete(clean);
        rebuildLoadedWiEntriesList();
        notifyUI();
        return true;
    }

    /**
     * 加载指定聊天的账本（等待在途写队列完成 + 严格区分 NOT_FOUND 与 LOAD_FAILED + 返回状态供调用方中止）
     */
    function loadLedgerForChat(targetChatId) {
        const pending = readLedgerForChat(targetChatId);
        ledgerLoadPromise = pending;
        return pending;
    }

    async function readLedgerForChat(targetChatId) {
        if (disposed) return { status: 'stale', chatId: targetChatId };
        sessionEpoch += 1;
        const myEpoch = sessionEpoch;
        cancelAllInFlightTasks();

        // 切聊立即清空上一个聊天的残留状态（P1-Q / R47）
        if (currentChatId !== targetChatId) undoLedgerBackup = null;
        currentChatId = targetChatId;
        currentLedger = createEmptyEpistemicLedger(targetChatId);
        ledgerLoadState = 'LOADING';
        clearAllPromptInjections();
        lastProjection = { text: '', includedCharacters: [], omittedPairsCount: 0 };
        swipeCorrections.clear();
        loadedWiByWorld.clear();
        loadedWiEntries = [];
        loadedWiChatId = '';
        availableWiWorlds = [];
        isDemoSandbox = false;
        savedRealLedgerRef = null;
        demoUndoLedgerBackup = null;
        lastCritic = null;
        lastPreGenTrace = null;
        lastCriticTrace = null;
        lastPostGenTrace = null;
        lastWiAudit = null;
        lastProjectionAmbient = null;
        lastProjectionSwipeRules = [];
        lastWiEvaluations = [];
        linkedRoster = null;
        rosterPreview = null;
        diagnosticEvents = [];
        lastDecisionRoute = null;
        decisionCache.clear();
        backfillParticipants.clear();
        pendingIngestionSave = null;
        wiProcessedNodes.clear();
        for (const k of Object.keys(wiHysteresis)) delete wiHysteresis[k];
        bus.resetForChat(targetChatId, currentLedger);
        notifyUI();

        // 等待该聊天尚未完成的写队列落盘，防 A -> B -> A 读到旧版 (P0-G)
        const pendingWrite = persistChains.get(targetChatId);
        if (pendingWrite) {
            await pendingWrite.catch(() => {});
            if (myEpoch !== sessionEpoch) return { status: 'stale', chatId: targetChatId };
        }

        const key = sanitizeStoreKey(targetChatId);
        const res = await store.getJsonDetailed('ledgers', key).catch(() => ({ status: 'error' }));

        if (myEpoch !== sessionEpoch) {
            return { status: 'stale', chatId: targetChatId };
        }

        let error = res.status === 'error' ? '读取当前聊天账本失败' : '';
        let loaded;
        if (!error) {
            try {
                if (res.status === 'ok' && (!res.value || typeof res.value !== 'object' || Array.isArray(res.value))) {
                    throw new Error('账本不是对象');
                }
                loaded = res.status === 'ok' ? migrateLedgerToV2(res.value, targetChatId) : createEmptyEpistemicLedger(targetChatId);
                loaded.chatId = targetChatId;
                syncLedgerWithChat(loaded, getChatArray());
                lastProjection = buildProjection(loaded);
            } catch {
                error = '当前聊天账本格式无效，已锁定只读防止覆盖存档';
            }
        }
        if (error) {
            // 严格只读保护：绝不创建可写空账本覆盖真实存档！(P0-G / R43)
            ledgerLoadState = 'LOAD_FAILED';
            ledgerRevision += 1;
            lastError = error;
            trackRunEvent('ledger', 'load_failed');
            currentLedger = createEmptyEpistemicLedger(targetChatId);
            lastProjection = { text: '', includedCharacters: [], omittedPairsCount: 0 };
            applyEpistemicPromptInjection('');
            bus.resetForChat(targetChatId, currentLedger);
            notifyUI();
            return { status: 'error', chatId: targetChatId, error: lastError };
        }

        ledgerLoadState = 'READY';
        ledgerRevision += 1;
        lastError = '';
        currentLedger = loaded;
        trackRunEvent('ledger', 'loaded');
        rememberUserFloors(getChatArray());
        applyEpistemicPromptInjection(
            settings.enabled && !settings.shadowMode && settings.enableEpistemicProjection ? lastProjection.text : '',
        );
        bus.resetForChat(targetChatId, currentLedger);
        notifyUI();
        return { status: 'loaded', chatId: targetChatId, ledgerRevision };
    }

    /**
     * 统一版本化替换当前账本（清空/导入均走此入口，取消旧任务并递增版本，彻底消灭 P0-H / R35！）
     */
    async function replaceActiveLedger(nextLedger, options = {}) {
        if (disposed) throw new Error('Veil 已卸载');
        if (!isDemoSandbox && (ledgerLoadState === 'LOADING' || getChatId() !== currentChatId)) {
            throw new Error('正在切换聊天账本，请稍后重试');
        }
        if (!isDemoSandbox && ledgerLoadState === 'LOAD_FAILED' && !options.allowFromFailed) {
            throw new Error('当前账本处于读取失败只读保护态，请先点击“重试加载”避免覆盖磁盘旧档');
        }
        const prepared = structuredClone(nextLedger);
        prepared.chatId = isDemoSandbox ? 'demo_sandbox' : currentChatId;
        syncLedgerWithChat(prepared, isDemoSandbox ? [] : getChatArray());
        const projection = buildProjection(prepared);
        const previousLedger = currentLedger;
        const previousUndo = undoLedgerBackup;
        const previousAmbient = lastProjectionAmbient;
        sessionEpoch += 1;
        cancelAllInFlightTasks();

        if (options.saveUndo !== false) {
            if (isDemoSandbox) demoUndoLedgerBackup = structuredClone(currentLedger);
            else undoLedgerBackup = structuredClone(currentLedger);
        }

        ledgerRevision += 1;
        const myRev = ledgerRevision;
        currentLedger = prepared;
        pendingIngestionSave = null;
        lastProjectionAmbient = null;
        lastProjectionSwipeRules = [];
        lastWiAudit = null;
        lastWiEvaluations = [];
        swipeCorrections.clear();
        lastCritic = null;
        lastPreGenTrace = null;
        lastCriticTrace = null;
        lastPostGenTrace = null;
        lastProjection = projection;
        if (!isDemoSandbox) {
            applyWorldInfoAugmentInjection('');
            applyEpistemicPromptInjection(
                settings.enabled && !settings.shadowMode && settings.enableEpistemicProjection ? lastProjection.text : '',
            );
            bus.resetForChat(currentChatId, currentLedger);
        }

        const epoch = sessionEpoch;
        const persisted = !isDemoSandbox ? await enqueuePersistLedger(currentChatId, currentLedger, myRev) : { ok: true };
        if (epoch === sessionEpoch) {
            if (!persisted.ok) {
                currentLedger = previousLedger;
                undoLedgerBackup = previousUndo;
                refreshSwipeProjection(previousLedger, previousAmbient);
                bus.resetForChat(currentChatId, previousLedger);
            }
            notifyUI();
        }
        return persisted;
    }

    function isTaskValid(token) {
        return (
            Boolean(token) &&
            token.epoch === sessionEpoch &&
            token.ledgerRevision === ledgerRevision &&
            token.chatId === currentChatId &&
            token.chatId === getChatId() &&
            token.settings === settings &&
            settings.enabled &&
            !isDemoSandbox &&
            ledgerLoadState === 'READY'
        );
    }

    function buildTemporarySettings(patch = {}) {
        const temp = { ...settings, ...patch };
        if (!Object.hasOwn(patch, 'customHeadersJson') && getOriginSafe(temp.endpoint) !== getOriginSafe(settings.endpoint)) {
            temp.customHeadersJson = '';
        }
        return temp;
    }

    function resolveTemporaryKeys(endpoint, override) {
        if (override !== undefined) return { keys: String(override || '').trim() };
        if (!secretApiKeys) return { keys: '' };
        const target = getOriginSafe(endpoint);
        const boundOrigin = settings.secretBoundOrigin;
        if (!target || target !== boundOrigin) {
            if (isLocalEndpoint(endpoint)) return { keys: '' };
            return { error: '临时端点与已保存凭据绑定的域名不同，请为该端点输入凭据。' };
        }
        return { keys: secretApiKeys };
    }

    function getActiveOriginKeyWarning() {
        const currentOrigin = getOriginSafe(settings.endpoint);
        if (!currentOrigin || !secretApiKeys) return '';
        if (!settings.secretBoundOrigin) return '已保存凭据尚未绑定有效域名，请在接口配置重新填写 API Key。';
        if (currentOrigin !== settings.secretBoundOrigin && secretApiKeys) {
            return `当前端点域名 (${currentOrigin}) 与已保存凭据绑定的域名 (${settings.secretBoundOrigin}) 不一致，请在接口配置重新填写 API Key。`;
        }
        return '';
    }

    /**
     * 生成前拦截器（Route A + B + Sidecar）
     * - 入口立即锁定任务身份，绝不重新认领切换后的新会话 (P0-F / R12)；
     * - 演示沙盒下禁止向真实宿主注入 (P1-T / R48)；
     * - 严禁对 AI 正文抢跑提交认知增量（P0-A / R25：preGen 仅消费用户消息！）。
     */
    async function handlePreGeneration(chatArg = null) {
        if (!settings.enabled || isDemoSandbox || (ledgerLoadState === 'LOAD_FAILED' && getChatId() === currentChatId)) {
            clearAllPromptInjections();
            return { skipped: true, reason: isDemoSandbox ? 'demo_sandbox' : ledgerLoadState === 'LOAD_FAILED' ? 'load_failed' : 'disabled' };
        }

        const originWarn = getActiveOriginKeyWarning();
        if (originWarn) {
            lastError = originWarn;
            clearAllPromptInjections();
            notifyUI();
            return { skipped: true, reason: 'secret_origin_mismatch' };
        }

        const liveChatId = getChatId();
        if (liveChatId !== currentChatId || ledgerLoadState === 'LOADING') {
            const settingsAtStart = settings;
            const tailBeforeLoad = computeChatChain(getChatArray()).filter(Boolean).at(-1)?.nodeKey;
            const waitingForCurrentChat = liveChatId === currentChatId && ledgerLoadPromise;
            const loadRes = await (waitingForCurrentChat || loadLedgerForChat(liveChatId));
            if (loadRes.status !== 'loaded') {
                return { skipped: true, reason: `load_${loadRes.status}` };
            }
            const currentTail = computeChatChain(getChatArray()).filter(Boolean).at(-1)?.nodeKey;
            const requestedTail = Array.isArray(chatArg) ? computeChatChain(chatArg).filter(Boolean).at(-1)?.nodeKey : currentTail;
            if (disposed || isDemoSandbox || settings !== settingsAtStart || loadRes.ledgerRevision !== ledgerRevision ||
                (currentTail !== tailBeforeLoad && currentTail !== requestedTail)) {
                return { skipped: true, reason: 'stale_chat_load' };
            }
        }

        if (getChatId() !== liveChatId || currentChatId !== liveChatId) return { skipped: true, reason: 'stale_chat' };
        const chatArr = Array.isArray(chatArg) ? chatArg : getChatArray();
        if (ledgerLoadState !== 'READY') return { skipped: true, reason: 'loading' };
        if (getChatId() === currentChatId) rememberUserFloors(getChatArray());
        if (!chatArr.length) {
            clearAllPromptInjections();
            return { skipped: true, reason: 'empty_chat' };
        }

        // 在任何网络 await 之前立即锁定不可变任务身份与取消控制器
        preGenTaskId += 1;
        const myTaskId = preGenTaskId;
        if (preGenAbort) {
            try {
                preGenAbort.abort();
            } catch {
                // ignore
            }
        }
        const abortCtrl = new AbortController();
        preGenAbort = abortCtrl;
        const runningTrace = buildDecisionTrace('pregen', { status: 'running', model: settings.model });
        lastPreGenTrace = runningTrace;
        notifyUI();

        const taskToken = {
            chatId: currentChatId,
            epoch: sessionEpoch,
            ledgerRevision,
            settings,
        };
        const workLedger = currentLedger;

        try {
            // 先基于当前活跃分支重放同步状态（毫秒级 Swipe/删除/编辑对齐）
            syncLedgerWithChat(workLedger, chatArr);

            const chain = computeChatChain(chatArr);
            let latestIdx = -1;
            for (let i = chatArr.length - 1; i >= 0; i--) {
                if (chain[i]) {
                    latestIdx = i;
                    break;
                }
            }
            if (latestIdx < 0) {
                clearAllPromptInjections();
                return { skipped: true, reason: 'no_valid_message' };
            }

            const latestMsg = chatArr[latestIdx];
            const latestNodeKey = chain[latestIdx].nodeKey;
            const liveTailKey = () => computeChatChain(getChatArray()).filter(Boolean).at(-1)?.nodeKey;
            const initialTailKey = liveTailKey();
            const isPreCurrent = () => {
                if (abortCtrl.signal.aborted || myTaskId !== preGenTaskId || !isTaskValid(taskToken)) return false;
                const liveKey = liveTailKey();
                return liveKey === latestNodeKey || liveKey === initialTailKey;
            };
            const isUserLatest = Boolean(latestMsg.is_user);

            // R29 防漏审：若用户极速发了下一条消息，检查紧邻的上一条 AI 回复是否尚未完成审计/入账
            if (isUserLatest && latestIdx > 0 && (settings.enablePostCritic || settings.enableAssistantIngestion)) {
                const prevIdx = latestIdx - 1;
                const prevMsg = chatArr[prevIdx];
                const prevNode = chain[prevIdx];
                if (prevMsg && prevNode && !prevMsg.is_user && !prevMsg.is_system && !prevMsg.extra?.api_error) {
                    const prevStatus = getNodeStatus(workLedger, prevNode.nodeKey);
                    if (prevStatus !== NODE_STATUS.COMMITTED && !workLedger.processedKeys?.[prevNode.nodeKey]) {
                        if (activePostGenPromise && activePostGenNodeKey === prevNode.nodeKey) {
                            // 等待正在跑的 postGen 短暂收尾（最多 4s），避免丢失刚审计完的认知更新
                            let timer;
                            let finishWait;
                            const wait = new Promise((resolve) => {
                                finishWait = resolve;
                                timer = setTimeout(resolve, 4000);
                                abortCtrl.signal.addEventListener('abort', resolve, { once: true });
                            });
                            try {
                                await Promise.race([activePostGenPromise.catch(() => {}), wait]);
                            } finally {
                                clearTimeout(timer);
                                abortCtrl.signal.removeEventListener('abort', finishWait);
                            }
                        } else if (prevStatus === NODE_STATUS.PENDING) {
                            // MESSAGE_RECEIVED 防抖尚未触发就被用户极速抢发：补跑完整的 Critic + Ingest 通道（绝不绕过 Critic！）
                            await observeGeneration('post_generation', handlePostGeneration, chatArr.slice(0, latestIdx));
                        }
                        if (!isPreCurrent()) {
                            return { skipped: true, reason: 'stale_after_prev_ai_catchup' };
                        }
                        syncLedgerWithChat(workLedger, chatArr);
                    }
                }
            }

            const alreadyProcessed =
                getNodeStatus(workLedger, latestNodeKey) === NODE_STATUS.COMMITTED ||
                Boolean(workLedger.processedKeys?.[latestNodeKey]);

            const mvuDir = readExternalRoster(chatArr);
            linkedRoster = mvuDir;
            if (syncCharacterIdentities(workLedger, mvuDir)) {
                syncLedgerWithChat(workLedger, chatArr);
                await enqueuePersistLedger(taskToken.chatId, workLedger, taskToken.ledgerRevision);
                if (!isPreCurrent()) return { skipped: true, reason: 'stale_after_identity_persist' };
                bus.update({ ledger: workLedger });
            }
            const mvuSnap = enrichMvuSnapshotWithLocations(extractMvuFn(chatArr), mvuDir, workLedger.characters);
            const framed = buildDecisionContext({
                chat: chatArr,
                targetIndex: latestIdx,
                contextTurns: settings.contextTurns,
                maxContextChars: settings.maxContextChars,
                canonState: { characters: workLedger.characters, facts: workLedger.facts },
                mvuSnapshot: mvuSnap,
            });

            // 严格修复 P0-A (R25)：preGen 仅对尚未消费的“用户消息”构建认知更新探针，绝不绕过 Critic 抢跑消费 AI 正文！
            const shouldIngestUser = isUserLatest && !alreadyProcessed;
            const latestPlainText = cleanMessageText(latestMsg.mes ?? latestMsg.content ?? '');
            // MVU 联动 + 两阶段语义实体门禁：对新冒出的 NPC 候选顺路做核验与物理在场判定（0 额外请求！）
            const autoCandidates =
                shouldIngestUser && settings.enableAutoDiscovery !== false
                    ? proposeAutoCharacterCandidates(workLedger, chatArr, mvuDir)
                    : [];
            const autoEntityProbes =
                autoCandidates.length > 0
                    ? buildAutoEntityVerificationProbes(autoCandidates, {
                          playerName: getPlayerName(),
                          maxChecks: 6,
                      })
                    : { questions: {}, probeMap: {} };

            const epProbes = shouldIngestUser
                ? buildEpistemicUpdateProbes(workLedger, {
                      maxQuestions: 36,
                      hasMeanwhile: framed.hasMeanwhile,
                      latestText: latestPlainText,
                      messageIndex: latestIdx,
                      recentTexts: getRecentEpistemicTexts(chatArr, latestIdx),
                      mvuDirectory: mvuDir,
                      candidateCharacters: autoCandidates,
                      autoEpistemic: settings.autoEpistemic,
                      events: framed.events,
                  })
                : { questions: {}, probeMap: {} };

            // 自动私密事件捕获探针（零配置全自动反全知：顺路合并在同一次请求中，不增加额外请求）
            const autoSecProbes =
                shouldIngestUser && settings.enableAutoDiscovery !== false
                    ? buildAutoSecretProbes(framed.events, { maxEventChecks: 4 })
                    : { questions: {}, probeMap: {} };

            const coreProbes = buildCoreSceneProbes(framed.events, {
                enableContrastiveCheck: settings.enableContrastiveCheck,
                requiredEventIds: [...(epProbes.coverEventIds || []), ...Object.values(autoSecProbes.probeMap).map((probe) => probe.eventId)],
            });

            const activeWiEntries = loadedWiChatId === taskToken.chatId ? loadedWiEntries : [];
            const wiProbes =
                settings.enableWorldInfoAugment && activeWiEntries.length > 0
                    ? buildWorldInfoSemanticProbes(activeWiEntries, wiSidecarMap, {
                          maxProbes: 10,
                          chatId: taskToken.chatId,
                          ledger: workLedger,
                      })
                    : { questions: {}, probeMap: {} };

            const mergedQuestions = {
                ...coreProbes.questions,
                ...epProbes.questions,
                ...autoEntityProbes.questions,
                ...autoSecProbes.questions,
                ...wiProbes.questions,
            };

            const fp = computeRequestFingerprint(framed.input, mergedQuestions, {
                endpoint: settings.endpoint,
                model: `${settings.apiProtocol || 'auto'}::${settings.model}`,
            });
            let result = decisionCache.get(fp);

            const wasCached = Boolean(result);
            if (!result) {
                result = await runDecision({
                    input: framed.input,
                    questions: mergedQuestions,
                    settings,
                    apiKeysOverride: secretApiKeys,
                    purpose: 'pregen',
                    chatId: taskToken.chatId,
                    signal: abortCtrl.signal,
                }, 'pre_generation');

                if (!isPreCurrent()) {
                    return { skipped: true, reason: 'stale_or_aborted' };
                }

                // 仅缓存完整有效答卷（覆盖率 >= 99%），绝不把缺题残卷塞进缓存！
                if (result.ok && (result.coverageRate ?? 1) >= 0.99) {
                    decisionCache.set(fp, result);
                    if (decisionCache.size > 32) {
                        decisionCache.delete(decisionCache.keys().next().value);
                    }
                }
            }

            if (!isPreCurrent()) {
                return { skipped: true, reason: 'stale_or_aborted' };
            }

            if (!result.ok || (result.coverageRate ?? 1) < 0.8) {
                lastPreGenTrace = buildDecisionTrace('pregen', {
                    model: settings.model,
                    protocol: result.protocol,
                    latencyMs: result.latencyMs,
                    inputTokens: result.usage?.total_input_tokens ?? result.usage?.inputTokens,
                    questions: mergedQuestions,
                    answers: result.answers,
                    invalidIds: result.invalidIds,
                    ...decisionTraceStatus(result),
                });
                applyWorldInfoAugmentInjection('');
                lastError = lastPreGenTrace.error;
                lastProjectionAmbient = extractRecentAmbientConstraints(chatArr, framed.events);
                lastProjectionSwipeRules = getSwipeRules(chatArr, chain);
                lastProjection = buildProjection(workLedger, {
                    ambientConstraints: lastProjectionAmbient,
                    swipeCorrectionRules: lastProjectionSwipeRules,
                    worldInfoIsolationRules: lastWiAudit?.nodeKey === latestNodeKey ? buildSanitizedWorldInfoIsolationRules(lastWiAudit, workLedger) : [],
                });
                applyEpistemicPromptInjection(!settings.shadowMode && settings.enableEpistemicProjection ? lastProjection.text : '');
                notifyUI();
                return { ok: false, error: lastError };
            }

            lastError = '';
            const sceneSummary = summarizeCoreSceneAnswers(result.answers, coreProbes.activeEvents, {
                enterThreshold: settings.enterThreshold,
            });
            lastPreGenTrace = buildDecisionTrace('pregen', {
                model: settings.model,
                protocol: result.protocol || resolveEffectiveProtocol(settings.endpoint, settings.model, settings.apiProtocol),
                latencyMs: result.latencyMs,
                inputTokens: result.usage?.total_input_tokens ?? result.usage?.inputTokens,
                questions: mergedQuestions,
                probeMap: { ...epProbes.probeMap, ...autoEntityProbes.probeMap, ...autoSecProbes.probeMap },
                answers: result.answers,
                invalidIds: result.invalidIds,
                ledger: workLedger,
                sceneSummary,
                cached: wasCached,
            });

            // 仅提交用户消息的认知增量（含两阶段语义验真新角色与自动私密事件，随分支账本无损回滚！）
            if (shouldIngestUser) {
                const hasAuthRoster = Boolean(mvuDir?.available && mvuDir.characters?.length > 0);
                const entityEval =
                    Object.keys(autoEntityProbes.probeMap).length > 0
                        ? evaluateAutoEntityVerifications({
                              answers: result.answers,
                              probeMap: autoEntityProbes.probeMap,
                              ledger: workLedger,
                              currentTurnIndex: latestIdx,
                              maxAutoCharacters: 48,
                              approveThreshold: hasAuthRoster ? 0.90 : 0.84,
                          })
                        : null;
                const delta = evaluateEpistemicDelta({
                    ledger: { ...workLedger, characters: [...workLedger.characters, ...(entityEval?.approvedCharacters || [])] },
                    answers: result.answers,
                    probeMap: { ...epProbes.probeMap, ...autoEntityProbes.probeMap },
                    sceneSummary,
                    hasMeanwhile: framed.hasMeanwhile,
                    evidenceSnippet: cleanMessageText(latestMsg.mes || ''),
                    messageIndex: latestIdx,
                    swipeId: Number(latestMsg.swipe_id || 0),
                });
                const entityChanged = applyAutoEntityVerificationOutcome(workLedger, entityEval, delta, latestIdx);

                const autoDet =
                    Object.keys(autoSecProbes.probeMap).length > 0
                        ? evaluateAutoSecretDetections({
                              answers: result.answers,
                              probeMap: autoSecProbes.probeMap,
                              ledger: workLedger,
                              presenceMap: delta.presenceMap,
                              mwPresenceMap: delta.mwPresenceMap,
                              sceneSummary,
                              originNodeKey: latestNodeKey,
                              ignoredFactIds: workLedger.ignoredFactIds || [],
                          })
                        : { addedFacts: [], beliefUpdates: {} };

                const mergedBeliefUpdates = { ...delta.beliefUpdates, ...autoDet.beliefUpdates };

                const commitRes = commitNodeDelta(
                    workLedger,
                    latestNodeKey,
                    {
                        messageIndex: latestIdx,
                        swipeId: Number(latestMsg.swipe_id || 0),
                        source: 'user',
                        addedFacts: autoDet.addedFacts,
                        presenceUpdates: delta.presenceUpdates,
                        beliefUpdates: mergedBeliefUpdates,
                        changes: delta.changes,
                        evidence: cleanMessageText(latestMsg.mes || ''),
                    },
                    { chatArr },
                );

                if (entityChanged) syncCharacterIdentities(workLedger, mvuDir);
                if (commitRes.committed || entityChanged) {
                    syncLedgerWithChat(workLedger, chatArr);
                    await enqueuePersistLedger(taskToken.chatId, workLedger, taskToken.ledgerRevision);
                    if (!isPreCurrent()) return { skipped: true, reason: 'stale_after_persist' };
                }
            }

            // 物理认知投影注入（含零配置内心独白、平行场景、现实层与上一刷 L3 越权自动纠偏闭环）
            const activeSwipeRules = getSwipeRules(chatArr, chain);

            const ambient = extractRecentAmbientConstraints(chatArr, framed.events, sceneSummary);
            lastProjectionAmbient = ambient;
            lastProjectionSwipeRules = activeSwipeRules;
            const wiIsolationRules = lastWiAudit?.nodeKey === latestNodeKey
                ? buildSanitizedWorldInfoIsolationRules(lastWiAudit, workLedger) : [];
            lastProjection = buildProjection(workLedger, {
                ambientConstraints: ambient,
                swipeCorrectionRules: activeSwipeRules,
                worldInfoIsolationRules: wiIsolationRules,
            });
            if (!settings.shadowMode && settings.enableEpistemicProjection) {
                applyEpistemicPromptInjection(lastProjection.text);
            } else {
                applyEpistemicPromptInjection('');
            }

            // Sidecar 世界书语义激活（独立幂等集合 wiProcessedNodes + 真正通过独立 Prompt 键注入主模型！）
            if (settings.enableWorldInfoAugment && Object.keys(wiProbes.probeMap).length > 0) {
                const wiEval = evaluateWorldInfoProbes({
                    answers: result.answers,
                    probeMap: wiProbes.probeMap,
                    hysteresisStore: wiHysteresis,
                    wiProcessedNodes,
                    nodeKey: latestNodeKey,
                    ledger: workLedger,
                    settings,
                    shadowMode: settings.shadowMode,
                });
                lastWiEvaluations = wiEval.evaluations;

                if (!settings.shadowMode && wiEval.selectedEntries.length > 0) {
                    const privateFacts = listPrivateProjectionFacts(workLedger);
                    const hasPrivateTruth = createPrivateTruthMatcher(privateFacts);
                    const hasSpoiler = createWorldInfoSpoilerMatcher(privateFacts);
                    const evaluations = new Map(wiEval.evaluations.map((item) => [item.entryKey, item]));
                    const safeEntries = [];
                    let augText = '';
                    for (const entry of wiEval.selectedEntries) {
                        const tentative = buildWorldInfoAugmentPrompt([...safeEntries, entry]);
                        if (hasPrivateTruth([entry.comment, entry.uid, entry.content].join('\n')) || hasSpoiler(entry) || hasPrivateTruth(tentative)) {
                            const evaluation = evaluations.get(entry.world + '::' + entry.uid);
                            if (evaluation) {
                                evaluation.candidateSelected = false;
                                evaluation.gateReason = 'private_content';
                            }
                            continue;
                        }
                        safeEntries.push(entry);
                        augText = tentative;
                    }
                    applyWorldInfoAugmentInjection(augText);
                    if (safeEntries.length > 0) await emitWorldInfoExtra(safeEntries);
                    if (!isPreCurrent()) {
                        return { skipped: true, reason: 'stale_after_wi_emit' };
                    }
                    for (const evItem of wiEval.evaluations) {
                        if (evItem.candidateSelected) {
                            evItem.requestedNativeActivation = Boolean(augText);
                            evItem.injected = Boolean(augText);
                        }
                    }
                } else {
                    applyWorldInfoAugmentInjection('');
                }
            } else {
                lastWiEvaluations = [];
                applyWorldInfoAugmentInjection('');
            }

            if (!isPreCurrent()) {
                return { skipped: true, reason: 'stale_before_bus' };
            }

            bus.update({
                chatId: taskToken.chatId,
                scene: sceneSummary,
                ledger: workLedger,
            });
            notifyUI();
            return { ok: true, scene: sceneSummary, projection: lastProjection };
        } catch {
            if (!isTaskValid(taskToken) || myTaskId !== preGenTaskId) return { skipped: true, reason: 'stale_or_aborted' };
            lastPreGenTrace = buildDecisionTrace('pregen', { model: settings.model, status: 'failed', reason: 'runtime_error' });
            lastError = '生成前判别失败';
            notifyUI();
            return { ok: false, error: lastError };
        } finally {
            if (lastPreGenTrace === runningTrace) {
                lastPreGenTrace = null;
                notifyUI();
            }
            if (preGenAbort === abortCtrl) preGenAbort = null;
        }
    }

    /**
     * 生成后统一事务管道：Critic 审计（可选 gemini-decision-2） -> 事实污染拦截 -> AI 正文合法入账
     */
    async function handlePostGeneration(chatArg = null, viewRun) {
        if (!settings.enabled || isDemoSandbox || ledgerLoadState !== 'READY' || getChatId() !== currentChatId) {
            return { skipped: true, reason: 'inactive_or_demo' };
        }
        if (!settings.enablePostCritic && !settings.enableAssistantIngestion) {
            return { skipped: true, reason: 'post_features_disabled' };
        }

        const originWarn = getActiveOriginKeyWarning();
        if (originWarn) {
            lastError = originWarn;
            notifyUI();
            return { skipped: true, reason: 'secret_origin_mismatch' };
        }

        const chatArr = Array.isArray(chatArg) && chatArg.length > 0 ? chatArg : getChatArray();
        if (getChatId() === currentChatId) rememberUserFloors(getChatArray());
        if (!chatArr.length) return { skipped: true, reason: 'empty_chat' };

        const latestIdx = chatArr.length - 1;
        const latest = chatArr[latestIdx];
        if (!latest || latest.is_user || latest.is_system) {
            return { skipped: true, reason: 'not_assistant_message' };
        }

        // P1-R / R46：跳过带 extra.api_error 的失败/半截回复，绝不作为正式剧情入账！
        if (latest.extra?.api_error) {
            const chain = computeChatChain(chatArr);
            const errKey = chain[latestIdx]?.nodeKey;
            if (errKey) setNodeStatus(currentLedger, errKey, NODE_STATUS.SKIPPED_ERROR, 'api_error');
            return { skipped: true, reason: 'api_error_message' };
        }

        const cleanedLatest = cleanMessageText(latest.mes || latest.content || '');
        if (!cleanedLatest) return { skipped: true, reason: 'empty_assistant_content' };

        const chain = computeChatChain(chatArr);
        const expectedNodeKey = chain[latestIdx]?.nodeKey;
        if (getNodeStatus(currentLedger, expectedNodeKey) === NODE_STATUS.SKIPPED_ERROR) {
            return { skipped: true, reason: 'skipped_assistant_message' };
        }
        if (activePostGenPromise && activePostGenNodeKey === expectedNodeKey && postGenAbort && !postGenAbort.signal.aborted) {
            activePostGenTraceRun = viewRun;
            return activePostGenPromise;
        }
        activePostGenTraceRun = viewRun;
        postGenTaskId += 1;
        const myTaskId = postGenTaskId;
        if (postGenAbort) {
            try {
                postGenAbort.abort();
            } catch {
                // ignore
            }
        }
        const abortCtrl = new AbortController();
        postGenAbort = abortCtrl;

        const taskToken = {
            chatId: currentChatId,
            epoch: sessionEpoch,
            ledgerRevision,
            settings,
        };
        const workLedger = currentLedger;
        const isPostCurrent = () => !abortCtrl.signal.aborted && isTaskValid(taskToken) && myTaskId === postGenTaskId &&
            computeChatChain(getChatArray())[latestIdx]?.nodeKey === expectedNodeKey;

        const aiNodeKey = expectedNodeKey || makeMessageNodeKey(latest, latestIdx, chatArr);
        let reviewingStatus;
        let alreadyCommitted;
        let criticResult = null;
        let criticRequestId = latestCriticRequestId;
        let ownedIngestionTrace;
        let runningCriticTrace;
        const ownsPostView = () => myTaskId === postGenTaskId && activePostGenTraceRun === generationTraceRuns.post_generation;
        const setIngestionTrace = (trace) => {
            if (ownsPostView()) lastPostGenTrace = ownedIngestionTrace = trace;
        };
        const postGenSkipped = (reason) => setIngestionTrace(buildDecisionTrace('postgen', { status: 'skipped', reason }));
        const manualIngestBlock = () => {
            const reason = manualCriticVeto?.nodeKey === aiNodeKey ? manualCriticVeto.reason
                : manualCriticTraceNode === aiNodeKey && manualCriticAbort ? 'manual_critic_pending' : '';
            if (!reason) return null;
            postGenSkipped(reason);
            const status = reason === 'manual_critic_blocked' ? NODE_STATUS.BLOCKED_CRITIC : NODE_STATUS.INCONCLUSIVE_PENDING;
            setNodeStatus(workLedger, aiNodeKey, status, reason);
            return { ok: true, critic: criticResult, ingested: false, reason };
        };
        const runBody = async () => {
            try {
                if (!isPostCurrent()) return { skipped: true, reason: 'stale_or_aborted' };
                alreadyCommitted =
                    getNodeStatus(workLedger, aiNodeKey) === NODE_STATUS.COMMITTED ||
                    Boolean(workLedger.processedKeys?.[aiNodeKey]);

                if (pendingIngestionSave?.nodeKey === aiNodeKey && pendingIngestionSave.ledger === workLedger && alreadyCommitted) {
                    const pending = pendingIngestionSave;
                    setIngestionTrace({ ...pending.trace, status: 'running', error: '' });
                    const saved = await enqueuePersistLedger(taskToken.chatId, workLedger, taskToken.ledgerRevision);
                    if (!isPostCurrent()) return { skipped: true, reason: 'stale_after_ai_persist' };
                    if (!saved.ok) {
                        setIngestionTrace(pending.trace);
                        return { ok: false, ingested: false, error: pending.trace.error };
                    }
                    pendingIngestionSave = null;
                    lastError = '';
                    setIngestionTrace({ ...pending.trace, status: 'completed', error: '' });
                    bus.update({ chatId: taskToken.chatId, ledger: workLedger });
                    return { ok: true, ingested: true };
                }

                // 重放“本条 AI 消息发生前”的精确父状态供 Critic 审计！
                const beforeState = materializeLedgerState(workLedger, chatArr, { upToExclusiveIndex: latestIdx });
                const ledgerBefore = {
                    ...workLedger,
                    facts: beforeState.activeFacts || workLedger.facts,
                    beliefs: beforeState.beliefs,
                    characters: (workLedger.characters || []).map((c) => ({
                        ...c,
                        present: c.id in beforeState.presentMap ? beforeState.presentMap[c.id] : c.present,
                    })),
                };

                const recentUserEvents = getRecentUserInnerEvents(chatArr, latestIdx);

                // 提取最近两条前置消息中的 <meanwhile> 供零配置平行视口穿帮审计
                const prevAmbient = extractRecentAmbientConstraints(chatArr.slice(0, latestIdx), [], null, recentUserEvents);

                // 精审模型支持独立选用 gemini-decision-2（未填则沿用主模型）
                const criticModel = String(settings.criticModel || settings.model || 'gemini-decision-1').trim();
                const isDecision2 = /decision-2/i.test(criticModel);
                const criticTimeout = Math.max(
                    Number(settings.criticTimeoutMs) || 22000,
                    isDecision2 ? 25000 : 15000,
                );

                const criticSpec = settings.enablePostCritic
                    ? buildPostGenerationCriticProbes({
                          assistantMessage: latest.mes || latest.content || '',
                          previousUserEvents: recentUserEvents,
                          recentMeanwhileText: prevAmbient.recentMeanwhileText,
                          ledger: ledgerBefore,
                           auditTurn: Math.floor(latestIdx / 2),
                      })
                    : null;

                const needCritic = Boolean(criticSpec && Object.keys(criticSpec.questions).length > 0);
                // 只要开启了 AI 正文入账（且已有角色或开启了全自动发现），均可走入账与自动私密事件捕获
                const needIngest = Boolean(
                    settings.enableAssistantIngestion &&
                        !alreadyCommitted &&
                        (workLedger.characters.length > 0 || settings.enableAutoDiscovery !== false),
                );
                const ingestSkipReason = !settings.enableAssistantIngestion ? 'ingestion_disabled' : alreadyCommitted ? 'already_committed' : 'no_probes';
                postGenSkipped(ingestSkipReason);
                if (!needCritic && ownsPostView() && criticRequestId === latestCriticRequestId && manualCriticTraceNode !== aiNodeKey) {
                    lastCritic = null;
                    bus.update({ lastCritic: null });
                    lastCriticTrace = buildDecisionTrace('critic', {
                        status: 'skipped',
                        reason: settings.enablePostCritic ? 'no_probes' : 'critic_disabled',
                    });
                }

                if (!needCritic && !needIngest) {
                    return { skipped: true, reason: 'nothing_to_do', traced: true };
                }

                setNodeStatus(workLedger, aiNodeKey, NODE_STATUS.REVIEWING, 'post_gen_started');
                reviewingStatus = workLedger.nodeStatus[aiNodeKey];

                const blockedByCriticPairs = new Set();
                const taintedFactIds = new Set();
                let criticClearedForIngest = !settings.enablePostCritic;
                let retryTarget = null;
                let clearedCorrection = false;

                // 1) 执行生成后 Critic 审计
                if (needCritic) {
                    const publishAuto = ownsPostView() && manualCriticTraceNode !== aiNodeKey;
                    if (publishAuto) {
                        criticRequestId = ++latestCriticRequestId;
                        lastCritic = null;
                        bus.update({ lastCritic: null });
                        runningCriticTrace = buildDecisionTrace('critic', { source: 'auto', model: criticModel, status: 'running' });
                        lastCriticTrace = runningCriticTrace;
                        notifyUI();
                    }
                    const rCritic = await runDecision({
                        input: criticSpec.input,
                        questions: criticSpec.questions,
                        settings: { ...settings, timeoutMs: criticTimeout },
                        modelOverride: criticModel,
                        apiKeysOverride: secretApiKeys,
                        purpose: 'critic',
                        chatId: taskToken.chatId,
                        signal: abortCtrl.signal,
                    }, 'critic');

                    if (!isPostCurrent()) {
                        return { skipped: true, reason: 'stale_or_aborted_critic' };
                    }

                    const mayPublish = publishAuto && ownsPostView() && criticRequestId === latestCriticRequestId;
                    if (rCritic.ok) {
                        criticResult = evaluatePostGenerationCriticAnswers(rCritic.answers, criticSpec.probeMap, {
                            threshold: settings.criticThreshold,
                        });
                        criticResult.skippedByBudgetCount = criticSpec.skippedByBudgetCount;
                        if (mayPublish) {
                            lastCriticTrace = buildDecisionTrace('critic', {
                                model: criticModel,
                                protocol: rCritic.protocol || resolveEffectiveProtocol(settings.endpoint, criticModel, settings.apiProtocol),
                                latencyMs: rCritic.latencyMs,
                                inputTokens: rCritic.usage?.total_input_tokens ?? rCritic.usage?.inputTokens,
                                questions: criticSpec.questions,
                                probeMap: criticSpec.probeMap,
                                answers: rCritic.answers,
                                invalidIds: rCritic.invalidIds,
                                ledger: ledgerBefore,
                                criticResult,
                                source: 'auto',
                                ...decisionTraceStatus(rCritic, criticResult.inconclusive),
                            });
                        }
                        criticResult.model = criticModel;
                        criticResult.auditedCharIds = criticSpec.auditedCharIds;
                        criticResult.truncatedMiddle = criticSpec.truncatedMiddle;

                        for (const v of criticResult.violations) {
                            if (v.kind === 'epistemic_leak' && v.charId && v.factId) {
                                blockedByCriticPairs.add(`${v.charId}::${v.factId}`);
                                taintedFactIds.add(v.factId);
                            }
                        }
                        criticClearedForIngest = !criticResult.inconclusive;

                        // Critic L3 抓包 -> 记录脱敏 Swipe 自动纠偏护栏 + 非侵入式轻量提示；若通过则清除旧纠偏！
                        const userNode = getLastUserNode(chatArr.slice(0, latestIdx), chain);
                        const parentUserChainKey = userNode?.chainKey;
                        if (mayPublish && criticResult.overallLevel === 'L3' && parentUserChainKey) {
                            const corrRules = buildSanitizedSwipeCorrectionRules(criticResult, ledgerBefore);
                            if (corrRules.length > 0) {
                                rememberSwipeCorrection(parentUserChainKey, corrRules);
                                retryTarget = { floorKey: userNode.chainKey, criticRequestId };
                            }
                        } else if (mayPublish && criticResult.passed) {
                            clearedCorrection = swipeCorrections.delete(parentUserChainKey);
                        }
                    } else {
                        if (mayPublish) {
                            lastCriticTrace = buildDecisionTrace('critic', {
                                model: criticModel, source: 'auto', questions: criticSpec.questions, ...decisionTraceStatus(rCritic),
                            });
                        }
                        criticResult = {
                            overallLevel: 'INCONCLUSIVE',
                            passed: false,
                            inconclusive: true,
                            error: rCritic.error,
                            model: criticModel,
                            violations: [],
                            taintedFactIds: [],
                            checkedCount: 0,
                            expectedCount: Object.keys(criticSpec.probeMap).length,
                            coverageRate: 0,
                            timestamp: Date.now(),
                        };
                        criticClearedForIngest = false;
                    }

                    if (clearedCorrection && isPostCurrent() && getChatArray().length === latestIdx + 1) {
                        refreshSwipeProjection(workLedger, prevAmbient);
                    }
                    if (mayPublish) {
                        lastCritic = criticResult;
                        bus.update({ lastCritic });
                        notifyUI();
                    }
                } else if (settings.enablePostCritic) {
                    criticClearedForIngest = true;
                }

                if (retryTarget) {
                    const { floorKey, criticRequestId } = retryTarget;
                    const canRetry = () => isPostCurrent() && criticRequestId === latestCriticRequestId &&
                        getChatArray().length === latestIdx + 1;
                    if (canRetry()) {
                        try {
                            const mounted = refreshSwipeProjection(ledgerBefore, prevAmbient);
                            notifyUI();
                            if (settings.autoRetryOnL3 && canRetry()) {
                                if (mounted !== true) {
                                    trackRunEvent('retry', 'prompt_unavailable');
                                } else if (workLedger.autoRetryKeys?.includes(floorKey)) {
                                    trackRunEvent('retry', 'round_limit');
                                } else {
                                    (workLedger.autoRetryKeys ??= []).push(floorKey);
                                    const wasReviewing = workLedger.nodeStatus[aiNodeKey] === reviewingStatus;
                                    if (wasReviewing) setNodeStatus(workLedger, aiNodeKey, NODE_STATUS.BLOCKED_CRITIC, 'l3_auto_retry');
                                    const release = (ledger) => {
                                        ledger.autoRetryKeys = ledger.autoRetryKeys.filter((key) => key !== floorKey);
                                        if (wasReviewing && ledger.nodeStatus[aiNodeKey]?.reason === 'l3_auto_retry') {
                                            setNodeStatus(ledger, aiNodeKey, NODE_STATUS.PENDING, 'l3_retry_not_requested');
                                        }
                                    };
                                    const saved = await enqueuePersistLedger(taskToken.chatId, workLedger, taskToken.ledgerRevision, (snapshot) => {
                                        if (canRetry()) return false;
                                        release(snapshot);
                                        release(workLedger);
                                        return true;
                                    });
                                    if (!saved.ok || !canRetry()) {
                                        if (!saved.ok) release(workLedger);
                                        if (isTaskValid(taskToken)) trackRunEvent('retry', saved.ok ? 'stale_reply' : 'save_failed');
                                    } else if (await retryGeneration({ chatId: taskToken.chatId, nodeKey: aiNodeKey, isCurrent: canRetry }) === true) {
                                        if (canRetry()) postGenSkipped('l3_auto_retry');
                                        return { ok: true, critic: criticResult, ingested: false, autoRetried: true };
                                    } else if (!disposed && workLedger === currentLedger) {
                                        release(workLedger);
                                        await enqueuePersistLedger(taskToken.chatId, workLedger, taskToken.ledgerRevision);
                                        if (canRetry()) trackRunEvent('retry', 'host_rejected');
                                    }
                                }
                            }
                        } catch {
                            if (canRetry()) trackRunEvent('retry', 'host_error');
                        }
                    }
                    if (!isPostCurrent()) return { skipped: true, reason: 'stale_before_l3_retry' };
                    try {
                        notifyUser('warning', 'Veil 检测到严重越权。手动刷卡时将注入本轮纠偏。');
                    } catch {
                        // 提示不可用时仍保留纠偏。
                    }
                }

                const blocked = needIngest ? manualIngestBlock() : null;
                if (blocked) return blocked;
                if (needIngest && !criticClearedForIngest) {
                    postGenSkipped('critic_inconclusive');
                    setNodeStatus(workLedger, aiNodeKey, NODE_STATUS.INCONCLUSIVE_PENDING, 'critic_inconclusive');
                    return { ok: true, critic: criticResult, ingested: false, reason: 'critic_inconclusive' };
                }
                // 2) 执行 AI 正文合法秘密传播入账（含 R27 来源归因 + MVU 空间位置与外号同步）
                if (needIngest) {
                    const aiMvuDir = readExternalRoster(chatArr);
                    linkedRoster = aiMvuDir;
                    const aiMvuSnap = enrichMvuSnapshotWithLocations(extractMvuFn(chatArr), aiMvuDir, ledgerBefore.characters);
                    const framedAi = buildDecisionContext({
                        chat: chatArr,
                        targetIndex: latestIdx,
                        contextTurns: settings.contextTurns,
                        maxContextChars: settings.maxContextChars,
                        canonState: { characters: ledgerBefore.characters, facts: ledgerBefore.facts },
                        mvuSnapshot: aiMvuSnap,
                    });
                    // 若本次 AI 回复没有触发越权违例，也允许顺手做 MVU 联动/语义角色发现与合法私密事件捕获
                    const allowAutoCapture =
                        settings.enableAutoDiscovery !== false && blockedByCriticPairs.size === 0 && taintedFactIds.size === 0;
                    const autoAiCandidates = allowAutoCapture ? proposeAutoCharacterCandidates(workLedger, chatArr, aiMvuDir) : [];
                    const autoAiEntityProbes =
                        autoAiCandidates.length > 0
                            ? buildAutoEntityVerificationProbes(autoAiCandidates, {
                                  playerName: getPlayerName(),
                                  maxChecks: 6,
                              })
                            : { questions: {}, probeMap: {} };
                    const epProbes = buildEpistemicUpdateProbes(ledgerBefore, {
                        maxQuestions: 36,
                        hasMeanwhile: framedAi.hasMeanwhile,
                        taintedFactIds,
                        blockedPairs: blockedByCriticPairs,
                        latestText: cleanedLatest,
                        messageIndex: latestIdx,
                        recentTexts: getRecentEpistemicTexts(chatArr, latestIdx),
                        mvuDirectory: aiMvuDir,
                        candidateCharacters: autoAiCandidates,
                        autoEpistemic: settings.autoEpistemic && !taintedFactIds.size && criticResult?.overallLevel !== 'L3',
                        events: framedAi.events,
                    });
                    const autoSecAiProbes = allowAutoCapture
                        ? buildAutoSecretProbes(framedAi.events, { maxEventChecks: 4 })
                        : { questions: {}, probeMap: {} };

                    const coreAiProbes = buildCoreSceneProbes(framedAi.events, {
                        enableContrastiveCheck: settings.enableContrastiveCheck,
                        requiredEventIds: [...(epProbes.coverEventIds || []), ...Object.values(autoSecAiProbes.probeMap).map((probe) => probe.eventId)],
                    });

                    if (
                        Object.keys(epProbes.probeMap).length > 0 ||
                        Object.keys(autoAiEntityProbes.probeMap).length > 0 ||
                        Object.keys(autoSecAiProbes.probeMap).length > 0
                    ) {
                        const questions = { ...coreAiProbes.questions, ...epProbes.questions, ...autoAiEntityProbes.questions, ...autoSecAiProbes.questions };
                        setIngestionTrace(buildDecisionTrace('postgen', { model: settings.model, status: 'running', questions }));
                        notifyUI();
                        const rIngest = await runDecision({
                            input: framedAi.input,
                            questions,
                            settings: { ...settings, timeoutMs: criticTimeout },
                            apiKeysOverride: secretApiKeys,
                            purpose: 'critic',
                            chatId: taskToken.chatId,
                            signal: abortCtrl.signal,
                        }, 'ingestion');

                        if (!isPostCurrent()) {
                            return { skipped: true, reason: 'stale_or_aborted_ingest' };
                        }
                        const blockedAfterDecision = manualIngestBlock();
                        if (blockedAfterDecision) return blockedAfterDecision;

                        const ingestTrace = {
                            model: settings.model,
                            protocol: rIngest.protocol,
                            latencyMs: rIngest.latencyMs,
                            inputTokens: rIngest.usage?.total_input_tokens ?? rIngest.usage?.inputTokens,
                            questions,
                            answers: rIngest.answers,
                            invalidIds: rIngest.invalidIds,
                            ...decisionTraceStatus(rIngest),
                        };
                        if (ingestTrace.status !== 'completed') {
                            const failedTrace = buildDecisionTrace('postgen', ingestTrace);
                            setIngestionTrace(failedTrace);
                            setNodeStatus(workLedger, aiNodeKey, NODE_STATUS.INCONCLUSIVE_PENDING, 'ingest_request_failed');
                            return { ok: false, critic: criticResult, ingested: false, error: failedTrace.error };
                        }

                        const aiSceneSummary = summarizeCoreSceneAnswers(rIngest.answers, coreAiProbes.activeEvents, {
                            enterThreshold: settings.enterThreshold,
                        });
                        const completedIngestionTrace = buildDecisionTrace('postgen', {
                            ...ingestTrace,
                            probeMap: { ...epProbes.probeMap, ...autoAiEntityProbes.probeMap, ...autoSecAiProbes.probeMap },
                            ledger: ledgerBefore,
                            sceneSummary: aiSceneSummary,
                        });

                        const hasAuthRosterAi = Boolean(aiMvuDir?.available && aiMvuDir.characters?.length > 0);
                        const aiEntityEval =
                            Object.keys(autoAiEntityProbes.probeMap).length > 0
                                ? evaluateAutoEntityVerifications({
                                      answers: rIngest.answers,
                                      probeMap: autoAiEntityProbes.probeMap,
                                      ledger: workLedger,
                                      currentTurnIndex: latestIdx,
                                      maxAutoCharacters: 48,
                                      approveThreshold: hasAuthRosterAi ? 0.90 : 0.84,
                                  })
                                : null;
                        const delta = evaluateEpistemicDelta({
                            ledger: { ...ledgerBefore, characters: [...ledgerBefore.characters, ...(aiEntityEval?.approvedCharacters || [])] },
                            baseBeliefs: beforeState.beliefs,
                            answers: rIngest.answers,
                            probeMap: { ...epProbes.probeMap, ...autoAiEntityProbes.probeMap },
                            sceneSummary: aiSceneSummary,
                            hasMeanwhile: framedAi.hasMeanwhile,
                            blockedFactIds: blockedByCriticPairs,
                            taintedFactIds,
                            evidenceSnippet: cleanedLatest,
                            messageIndex: latestIdx,
                            swipeId: Number(latest.swipe_id || 0),
                        });
                        const aiEntityChanged =
                            applyAutoEntityVerificationOutcome(workLedger, aiEntityEval, delta, latestIdx);

                        const autoDetAi =
                            Object.keys(autoSecAiProbes.probeMap).length > 0
                                ? evaluateAutoSecretDetections({
                                      answers: rIngest.answers,
                                      probeMap: autoSecAiProbes.probeMap,
                                      ledger: workLedger,
                                      presenceMap: delta.presenceMap,
                                      mwPresenceMap: delta.mwPresenceMap,
                                      sceneSummary: aiSceneSummary,
                                      originNodeKey: aiNodeKey,
                                      ignoredFactIds: workLedger.ignoredFactIds || [],
                                  })
                                : { addedFacts: [], beliefUpdates: {} };

                        const mergedAiBeliefs = { ...delta.beliefUpdates, ...autoDetAi.beliefUpdates };

                        const commitRes = commitNodeDelta(
                            workLedger,
                            aiNodeKey,
                            {
                                messageIndex: latestIdx,
                                swipeId: Number(latest.swipe_id || 0),
                                source: 'assistant',
                                addedFacts: autoDetAi.addedFacts,
                                presenceUpdates: delta.presenceUpdates,
                                beliefUpdates: mergedAiBeliefs,
                                changes: delta.changes,
                                evidence: cleanedLatest,
                            },
                            { chatArr },
                        );

                        const aliasMerged = syncCharacterIdentities(workLedger, aiMvuDir);
                        if (commitRes.committed || aiEntityChanged || aliasMerged) {
                            const liveNowChat = getChatArray();
                            const replayChat = Array.isArray(liveNowChat) && liveNowChat.length >= chatArr.length ? liveNowChat : chatArr;
                            syncLedgerWithChat(workLedger, replayChat);
                            const saved = await enqueuePersistLedger(taskToken.chatId, workLedger, taskToken.ledgerRevision);
                            if (!isPostCurrent()) {
                                return { skipped: true, reason: 'stale_after_ai_persist' };
                            }
                            if (!saved.ok) {
                                const trace = { ...completedIngestionTrace, status: 'failed', error: TRACE_REASONS.ingest_save_failed };
                                pendingIngestionSave = { ledger: workLedger, nodeKey: aiNodeKey, trace };
                                setIngestionTrace(trace);
                                return { ok: false, critic: criticResult, ingested: false, error: trace.error };
                            }
                            pendingIngestionSave = null;
                            setIngestionTrace(completedIngestionTrace);
                            const liveChat = getChatArray();
                            const stillLastReply = liveChat.length === latestIdx + 1;
                            if (stillLastReply) {
                                lastProjectionAmbient = extractRecentAmbientConstraints(liveChat, framedAi.events, aiSceneSummary);
                                lastProjectionSwipeRules = getSwipeRules(liveChat);
                                lastProjection = buildProjection(workLedger, {
                                    ambientConstraints: lastProjectionAmbient,
                                    swipeCorrectionRules: lastProjectionSwipeRules,
                                    worldInfoIsolationRules: buildSanitizedWorldInfoIsolationRules(lastWiAudit, workLedger),
                                });
                            }
                            bus.update({ chatId: taskToken.chatId, ledger: workLedger, ...(stillLastReply ? { scene: aiSceneSummary } : {}) });
                            notifyUI();
                            return { ok: true, critic: criticResult, ingested: true, changes: delta.changes, addedFacts: autoDetAi.addedFacts };
                        }
                        postGenSkipped('already_committed');
                    }
                }

                return { ok: true, critic: criticResult, ingested: false };
            } catch {
                if (!isTaskValid(taskToken) || myTaskId !== postGenTaskId) return { skipped: true, reason: 'stale_or_aborted' };
                if (criticRequestId === latestCriticRequestId && lastCriticTrace?.source === 'auto' && lastCriticTrace.status === 'running') {
                    lastCriticTrace = buildDecisionTrace('critic', { status: 'failed', source: 'auto', reason: 'runtime_error' });
                }
                setIngestionTrace(buildDecisionTrace('postgen', { status: 'failed', reason: 'runtime_error' }));
                lastError = '生成后审计失败';
                notifyUI();
                return { ok: false, error: lastError };
            } finally {
                if (runningCriticTrace && lastCriticTrace === runningCriticTrace) {
                    lastCriticTrace = null;
                    notifyUI();
                }
                if (lastPostGenTrace === ownedIngestionTrace && ownedIngestionTrace?.status === 'running') {
                    lastPostGenTrace = null;
                    notifyUI();
                }
                if (reviewingStatus && workLedger.nodeStatus[aiNodeKey] === reviewingStatus) {
                    setNodeStatus(workLedger, aiNodeKey, alreadyCommitted ? NODE_STATUS.COMMITTED : NODE_STATUS.PENDING, 'post_gen_finished');
                }
                if (postGenAbort === abortCtrl) postGenAbort = null;
                if (activePostGenPromise === p) {
                    activePostGenPromise = null;
                    activePostGenNodeKey = '';
                    activePostGenTraceRun = undefined;
                }
            }
        };

        const p = Promise.resolve().then(runBody);
        activePostGenNodeKey = aiNodeKey;
        activePostGenPromise = p;
        return p;
    }

    async function handleNativeWorldInfoCandidates(lore) {
        if (disposed || !settings.enabled || settings.shadowMode || !settings.enableEpistemicProjection || isDemoSandbox) return;
        const chatId = getChatId();
        const epoch = sessionEpoch;
        if (chatId === currentChatId && ledgerLoadState === 'LOADING' && ledgerLoadPromise) await ledgerLoadPromise;
        if (disposed || epoch !== sessionEpoch || chatId !== currentChatId || chatId !== getChatId() ||
            ledgerLoadState !== 'READY' || !settings.enabled || settings.shadowMode || !settings.enableEpistemicProjection || isDemoSandbox) return;
        return filterNativeWorldInfoForMainPrompt(lore, currentLedger, wiSidecarMap, chatId);
    }

    async function handleNativeWorldInfoBatch(batch) {
        if (!settings.enabled || isDemoSandbox || ledgerLoadState !== 'READY' || getChatId() !== currentChatId) return;
        const epoch = sessionEpoch;
        const auditId = ++nativeWiAuditId;
        nativeWiAbort?.abort();
        const getTailKey = () => computeChatChain(getChatArray()).filter(Boolean).at(-1)?.nodeKey;
        const nodeKey = getTailKey();
        const items = Array.isArray(batch?.entries) ? batch.entries : Array.isArray(batch) ? batch : [];
        const neededWorlds = [...new Set(items.filter((x) => x && !x.content)
            .map((x) => String(x.world || x.worldName || '')).filter((w) => w && !loadedWiByWorld.has(w)))];
        const loaded = new Map();
        if (neededWorlds.length > 0) {
            const deadline = new AbortController();
            nativeWiAbort = deadline;
            let timer;
            try {
                const stopped = new Promise((resolve) => {
                    deadline.signal.addEventListener('abort', resolve, { once: true });
                    timer = setTimeout(() => deadline.abort(), 1500);
                });
                const lookup = Promise.allSettled(neededWorlds.map(async (w) => {
                    const entries = await loadSingleWorldFn(w, { signal: deadline.signal });
                    if (!deadline.signal.aborted && Array.isArray(entries)) loaded.set(w, entries);
                }));
                await Promise.race([lookup, stopped]);
            } finally {
                clearTimeout(timer);
                if (nativeWiAbort === deadline) nativeWiAbort = null;
            }
        }
        if (epoch !== sessionEpoch || auditId !== nativeWiAuditId || !settings.enabled || getChatId() !== currentChatId || nodeKey !== getTailKey()) return;
        for (const [w, list] of loaded) {
            if (!loadedWiByWorld.has(w)) loadedWiByWorld.set(w, list);
        }
        rebuildLoadedWiEntriesList();
        loadedWiChatId = currentChatId;
        syncLedgerWithChat(currentLedger, getChatArray());
        lastWiAudit = { ...auditNativeWorldInfoActivation(batch, currentLedger, wiSidecarMap, currentChatId, loadedWiEntries), nodeKey };
        const wiIsolationRules = buildSanitizedWorldInfoIsolationRules(lastWiAudit, currentLedger);
        const hadGuard = Boolean(lastProjection?.text && lastProjection.text.includes('<WORLDINFO_ISOLATION_GUARD>'));
        if (wiIsolationRules.length > 0 || hadGuard) {
            lastProjection = buildProjection(currentLedger, {
                ambientConstraints: lastProjectionAmbient || {},
                swipeCorrectionRules: lastProjectionSwipeRules,
                worldInfoIsolationRules: wiIsolationRules,
            });
            if (settings.enabled && !settings.shadowMode && settings.enableEpistemicProjection) {
                applyEpistemicPromptInjection(lastProjection.text);
            }
        }
        bus.update({ lastWiAudit });
        notifyUI();
    }

    function handleHistoryStructureChanged(eventName) {
        if (isDemoSandbox || ledgerLoadState !== 'READY' || getChatId() !== currentChatId) return;
        // 分支变化时立刻使在途后台任务失效 (P1-04)
        sessionEpoch += 1;
        cancelAllInFlightTasks();
        backfillParticipants.clear();
        lastWiAudit = null;
        lastCritic = null;
        lastPreGenTrace = null;
        lastCriticTrace = null;
        lastPostGenTrace = null;
        lastProjectionAmbient = null;
        lastProjectionSwipeRules = [];
        lastWiEvaluations = [];
        wiProcessedNodes.clear();
        for (const key of Object.keys(wiHysteresis)) delete wiHysteresis[key];
        applyWorldInfoAugmentInjection('');
        const chat = getChatArray();
        rememberUserFloors(chat, eventName === 'MESSAGE_DELETED');
        if (pendingIngestionSave && !computeChatChain(chat).some((node) => node?.nodeKey === pendingIngestionSave.nodeKey)) {
            pendingIngestionSave = null;
        }
        syncLedgerWithChat(currentLedger, chat);
        lastProjectionSwipeRules = getSwipeRules(chat);
        lastProjection = buildProjection(currentLedger, { swipeCorrectionRules: lastProjectionSwipeRules });
        applyEpistemicPromptInjection(
            settings.enabled && !settings.shadowMode && settings.enableEpistemicProjection ? lastProjection.text : '',
        );
        bus.resetForChat(currentChatId, currentLedger);
        notifyUI();
    }

    function markStoppedAssistantMessage(index) {
        if (ledgerLoadState !== 'READY' || isDemoSandbox || getChatId() !== currentChatId) return;
        const chat = getChatArray();
        const message = chat[index];
        if (!message || message.is_user || message.is_system) return;
        const key = makeMessageNodeKey(message, index, chat);
        if (getNodeStatus(currentLedger, key) !== NODE_STATUS.COMMITTED) {
            setNodeStatus(currentLedger, key, NODE_STATUS.SKIPPED_ERROR, 'generation_stopped');
            void enqueuePersistLedger(currentChatId, currentLedger);
        }
    }

    async function persistLedgerEdit() {
        if (isDemoSandbox) {
            notifyUI();
            return;
        }
        sessionEpoch += 1;
        cancelAllInFlightTasks();
        const pending = enqueuePersistLedger(currentChatId, currentLedger, ledgerRevision);
        refreshSwipeProjection(currentLedger);
        bus.update({ ledger: currentLedger });
        notifyUI();
        const saved = await pending;
        if (!saved.ok) throw new Error(saved.error || '账本修改未保存');
    }

    function assertLedgerEditable() {
        if (disposed) throw new Error('Veil 已卸载');
        if (isDemoSandbox) return;
        if (ledgerLoadState === 'LOAD_FAILED') throw new Error('账本处于只读保护，请先重试加载');
        if (ledgerLoadState !== 'READY' || getChatId() !== currentChatId) {
            throw new Error('当前聊天账本不可编辑，请等待加载完成或重试加载');
        }
    }

    function readExternalRoster(chat) {
        try {
            const directory = extractMvuDirFn(chat);
            return directory && Array.isArray(directory.characters) ? directory : null;
        } catch {
            return null;
        }
    }

    function canReadRoster() {
        return !isDemoSandbox && ledgerLoadState === 'READY' && getChatId() === currentChatId;
    }

    function getLinkedRoster() {
        return canReadRoster() ? linkedRoster || readExternalRoster(getChatArray()) : null;
    }

    const rosterSourceLabels = (roster) => roster?.sourceLabels?.length ? roster.sourceLabels : roster?.available ? ['MVU'] : [];

    const controller = {
        previewExternalRoster() {
            if (!canReadRoster()) return false;
            linkedRoster = readExternalRoster(getChatArray());
            rosterPreview = {
                sources: rosterSourceLabels(linkedRoster),
                names: (linkedRoster?.characters || []).map((character) => character.name).filter(Boolean),
            };
            notifyUI();
            return true;
        },

        buildDiagnosticsReport() {
            const directory = getLinkedRoster();
            const supportedSources = ['mvu', 'baibai', 'acu', 'memory_table', 'wtracker'];
            const tags = Array.isArray(directory?.sources) ? directory.sources : directory?.available ? ['mvu'] : [];
            const sources = Object.fromEntries(supportedSources.filter((tag) => tags.includes(tag)).map((tag) => [
                tag, (directory.characters || []).filter((ch) => ch.sources?.includes(tag) || ch.source === tag ||
                    (tag === 'mvu' && !directory.sources)).length,
            ]));
            const publicModels = new Set([...RECOMMENDED_DECISION_MODELS.map((model) => model.id),
                'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gpt-4o-mini', 'deepseek-chat', 'deepseek-reasoner']);
            const safeModel = (name) => publicModels.has(name) && !secretApiKeys.includes(name) ? name : '自定义（已隐藏）';
            const archived = currentLedger.facts.filter((fact) => fact.archived).length;
            const platform = store.getHostPlatform?.();
            const hasKey = Boolean(secretApiKeys.trim());
            return {
                version: VEIL_VERSION,
                host: getHostPlatformLabel(platform),
                connection: {
                    protocolMode: settings.apiProtocol,
                    mainProtocol: resolveEffectiveProtocol('', settings.model, settings.apiProtocol),
                    criticProtocol: resolveEffectiveProtocol('', settings.criticModel || settings.model, settings.apiProtocol),
                    routeMode: settings.proxyMode,
                    lastSuccessfulRoute: lastDecisionRoute ? { ...lastDecisionRoute } : null,
                    endpointConfigured: Boolean(settings.endpoint.trim()),
                    localEndpoint: isLocalEndpoint(settings.endpoint),
                    hasApiKey: hasKey,
                },
                models: { main: safeModel(settings.model), critic: safeModel(settings.criticModel || settings.model) },
                switches: Object.fromEntries(['enabled', 'shadowMode', 'enableEpistemicProjection', 'enableAutoDiscovery',
                    'autoEpistemic', 'autoRetryOnL3', 'enablePostCritic', 'enableAssistantIngestion',
                    'enableWorldInfoAugment', 'enableContrastiveCheck'].map((key) => [key, settings[key] === true])),
                ledger: { state: ledgerLoadState, demo: isDemoSandbox, characters: currentLedger.characters.length,
                    activeFacts: currentLedger.facts.length - archived, archivedFacts: archived },
                roster: { sources, characters: directory?.characters?.length || 0 },
                worldInfo: { worlds: loadedWiChatId === currentChatId ? loadedWiByWorld.size : 0,
                    entries: loadedWiChatId === currentChatId ? loadedWiEntries.length : 0 },
                recentEvents: diagnosticEvents.map((event) => ({ ...event })),
            };
        },

        getState() {
            const roster = getLinkedRoster();
            const originWarning = getActiveOriginKeyWarning();
            return {
                settings,
                hasApiKey: Boolean(secretApiKeys && secretApiKeys.trim()),
                chatId: isDemoSandbox ? '独立试玩沙盒' : currentChatId,
                chatFloors: isDemoSandbox ? 0 : getChatArray().length,
                isDemoSandbox,
                ledgerLoadState,
                canEditLedger: isDemoSandbox || canReadRoster(),
                canUndoLedger: Boolean(isDemoSandbox ? demoUndoLedgerBackup : undoLedgerBackup),
                ledger: currentLedger,
                scene: bus.getSnapshot().scene,
                lastProjection,
                lastCritic,
                decisionTraces: {
                    preGen: lastPreGenTrace,
                    critic: lastCriticTrace,
                    postGen: lastPostGenTrace,
                },
                lastWiAudit,
                lastWiEvaluations,
                linkedSources: rosterSourceLabels(roster),
                rosterPreview: canReadRoster() ? rosterPreview : null,
                prunableCharacterCount: getPrunableCharacters(currentLedger, roster).length,
                fetchedModels,
                fetchedModelsEndpoint,
                recentChanges: collectRecentEpistemicChanges(currentLedger),
                loadedWiEntries: loadedWiChatId === currentChatId ? loadedWiEntries : [],
                loadedWiWorlds: loadedWiChatId === currentChatId ? [...loadedWiByWorld.keys()] : [],
                availableWiWorlds,
                wiSidecarMap,
                needsApiKeyRebind: Boolean(originWarning),
                lastError: lastError || originWarning || store.getLastStorageError(),
                usingTTStore,
                hostPlatform: store.getHostPlatform ? store.getHostPlatform() : 'standalone',
                hostPlatformLabel: getHostPlatformLabel(store.getHostPlatform ? store.getHostPlatform() : 'standalone'),
                storageBackend: store.getStorageBackend ? store.getStorageBackend() : usingTTStore ? 'tt-store' : 'memory',
                metrics: client.getMetrics(),
            };
        },

        exportSettingsJson() {
            return JSON.stringify(Object.fromEntries(PORTABLE_SETTINGS.map((key) => [key, settings[key]])), null, 2);
        },

        async importSettingsJson(json) {
            const data = JSON.parse(String(json || ''));
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('配置必须是 JSON 对象');
            const patch = normalizeSettingsPatch(data, true);
            if (Object.keys(patch).length) await controller.updateSettings(patch);
        },

        updateSettings(patch, newSecretApiKeys = undefined) {
            return queueSettingsWrite(async () => {
                if (disposed) throw new Error('Veil 已卸载');
                const cleanPatch = normalizeSettingsPatch(patch);
                delete cleanPatch.secretBoundOrigin;

                const previousOrigin = getOriginSafe(settings.endpoint);
                const nextOrigin = getOriginSafe(cleanPatch.endpoint !== undefined ? cleanPatch.endpoint : settings.endpoint);
                if (nextOrigin !== previousOrigin && !Object.hasOwn(cleanPatch, 'customHeadersJson')) cleanPatch.customHeadersJson = '';
                const nextSettings = { ...settings, ...cleanPatch };
                nextSettings.autoRetryOnL3 = nextSettings.autoRetryOnL3 === true;
                nextSettings.autoEpistemic = nextSettings.autoEpistemic === true;
                if (nextSettings.enabled && nextOrigin) {
                    nextSettings.consentAccepted = true;
                    nextSettings.consentEndpointOrigin = nextOrigin;
                }

                let nextSecret = secretApiKeys;
                let warning = '';
                if (newSecretApiKeys !== undefined) {
                    nextSecret = String(newSecretApiKeys || '').trim();
                    nextSettings.secretBoundOrigin = nextSecret ? nextOrigin : '';
                    const saveRes = await store.setSecret('api_keys', nextSecret, nextSettings.secretBoundOrigin);
                    if (!saveRes.persisted && nextSecret) {
                        warning = '当前环境无持久化安全存储，API Key 仅在本次会话内存中有效';
                    }
                }

                await saveSettingsOnly(nextSettings);
                if (disposed) return;
                settings = nextSettings;
                lastDecisionRoute = null;
                secretApiKeys = nextSecret;
                lastError = warning;
                cancelAllInFlightTasks();
                lastPreGenTrace = lastCriticTrace = lastPostGenTrace = null;

                lastProjection = buildProjection(currentLedger, {
                    ambientConstraints: lastProjectionAmbient,
                    swipeCorrectionRules: getSwipeRules(getChatArray()),
                    worldInfoIsolationRules: buildSanitizedWorldInfoIsolationRules(lastWiAudit, currentLedger),
                });
                if (isDemoSandbox || !settings.enabled || settings.shadowMode || !settings.enableEpistemicProjection) {
                    clearAllPromptInjections();
                } else {
                    applyEpistemicPromptInjection(lastProjection.text);
                    if (!settings.enableWorldInfoAugment) applyWorldInfoAugmentInjection('');
                }
                notifyUI();
            });
        },

        clearAllSecrets() {
            return queueSettingsWrite(async () => {
                const nextSettings = { ...settings, secretBoundOrigin: '' };
                try {
                    // 先移除旧版本可能遗留的配置凭据，再删除独立记录。
                    await saveSettingsOnly(settings);
                } catch {
                    lastError = '清除凭据失败，无法更新配置';
                    notifyUI();
                    return { ok: false, error: lastError };
                }
                const res = await store.clearSecret('api_keys');
                if (!res.ok) {
                    lastError = res.error || '清除凭据失败';
                    notifyUI();
                    return res;
                }
                secretApiKeys = '';
                settings = nextSettings;
                cancelAllInFlightTasks();
                client.clearSecretState();
                lastError = '';
                notifyUI();
                return { ok: true };
            });
        },

        resetBreaker() {
            client.resetBreaker();
            lastError = '';
            notifyUI();
        },

        async retryLoadLedger() {
            if (disposed || isDemoSandbox || !currentChatId || getChatId() !== currentChatId) return { status: 'error' };
            if (ledgerLoadState === 'LOADING') return ledgerLoadPromise;
            return loadLedgerForChat(currentChatId);
        },

        /**
         * 进入/退出独立试玩沙盒（绝不触碰真实账本、真实宿主 Prompt 或真实 Sidecar，P1-T / R48）
         */
        async enterDemoSandbox() {
            if (disposed || isDemoSandbox || ledgerLoadState === 'LOADING' || getChatId() !== currentChatId) return;
            sessionEpoch += 1;
            cancelAllInFlightTasks();
            if (!isDemoSandbox) {
                savedRealLedgerRef = currentLedger;
                savedRealLoadState = ledgerLoadState;
                isDemoSandbox = true;
            }
            demoUndoLedgerBackup = null;
            backfillParticipants.clear();
            currentLedger = createDemoMysteryPreset('demo_sandbox');
            lastProjection = buildProjection(currentLedger);
            lastPreGenTrace = null;
            lastCriticTrace = null;
            lastPostGenTrace = null;
            clearAllPromptInjections();
            notifyUI();
        },

        async exitDemoSandbox() {
            if (disposed || !isDemoSandbox) return;
            const chatId = getChatId();
            if (chatId !== currentChatId) {
                await loadLedgerForChat(chatId);
                return;
            }
            sessionEpoch += 1;
            cancelAllInFlightTasks();
            isDemoSandbox = false;
            currentLedger = savedRealLedgerRef || createEmptyEpistemicLedger(currentChatId || 'default');
            ledgerLoadState = savedRealLoadState;
            savedRealLedgerRef = null;
            demoUndoLedgerBackup = null;
            syncLedgerWithChat(currentLedger, getChatArray());
            lastProjection = buildProjection(currentLedger);
            lastPreGenTrace = null;
            lastCriticTrace = null;
            lastPostGenTrace = null;
            applyEpistemicPromptInjection(
                settings.enabled && !settings.shadowMode && settings.enableEpistemicProjection ? lastProjection.text : '',
            );
            bus.update({ chatId: currentChatId, ledger: currentLedger });
            notifyUI();
        },

        async clearLedger() {
            const saved = await replaceActiveLedger(createEmptyEpistemicLedger(isDemoSandbox ? 'demo_sandbox' : currentChatId));
            if (!saved?.ok) throw new Error(saved?.error || '清空账本保存失败');
        },

        async undoLastLedgerReplace() {
            const backup = isDemoSandbox ? demoUndoLedgerBackup : undoLedgerBackup;
            if (!backup) return false;
            assertLedgerEditable();
            const saved = await replaceActiveLedger(backup, { saveUndo: false });
            if (!saved?.ok) throw new Error(saved?.error || '撤销未保存');
            if (undoLedgerBackup === backup) undoLedgerBackup = null;
            if (demoUndoLedgerBackup === backup) demoUndoLedgerBackup = null;
            notifyUI();
            return true;
        },

        exportLedgerJson() {
            return JSON.stringify(currentLedger, null, 2);
        },

        async importLedgerJson(jsonStr) {
            assertLedgerEditable();
            const parsed = JSON.parse(String(jsonStr || ''));
            const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
            if (!isRecord(parsed)) {
                throw new Error('JSON 顶层必须是对象');
            }
            const assertRecords = (value, field) => {
                if (value !== undefined && (!Array.isArray(value) || !value.every(isRecord))) {
                    throw new Error(`${field} 字段格式不正确`);
                }
            };
            for (const field of ['characters', 'facts', 'manualFacts']) assertRecords(parsed[field], field);
            const ids = new Set();
            for (const character of parsed.characters || []) {
                const id = String(character.id ?? '').trim();
                if (!id || ids.has(id) || id.includes('::') || Object.hasOwn(Object.prototype, id)) {
                    throw new Error('角色 ID 必须有效且唯一');
                }
                ids.add(id);
            }
            if (parsed.checkpoint != null) {
                if (!isRecord(parsed.checkpoint)) throw new Error('checkpoint 字段格式不正确');
                assertRecords(parsed.checkpoint.autoFacts, 'checkpoint.autoFacts');
                assertRecords(parsed.checkpoint.historyLog, 'checkpoint.historyLog');
                if (parsed.checkpoint.originBeliefs !== undefined && !isRecord(parsed.checkpoint.originBeliefs)) {
                    throw new Error('检查点初始知情记录格式不正确');
                }
                if (parsed.checkpoint.verifiedPresenceIds !== undefined &&
                    !Array.isArray(parsed.checkpoint.verifiedPresenceIds)) throw new Error('检查点在场记录格式不正确');
            }
            if (parsed.nodeDeltas !== undefined) {
                if (!isRecord(parsed.nodeDeltas)) throw new Error('nodeDeltas 字段格式不正确');
                for (const delta of Object.values(parsed.nodeDeltas)) {
                    if (!isRecord(delta)) throw new Error('分支增量格式不正确');
                    assertRecords(delta.addedFacts, 'nodeDeltas.addedFacts');
                    assertRecords(delta.changes, 'nodeDeltas.changes');
                }
            }
            const migrated = migrateLedgerToV2(parsed, isDemoSandbox ? 'demo_sandbox' : currentChatId);
            const saved = await replaceActiveLedger(migrated);
            if (!saved?.ok) throw new Error(saved?.error || '账本导入未保存');
        },

        async addCharacter(name, aliases = '') {
            assertLedgerEditable();
            const id = `c_${sanitizeStoreKey(name).slice(0, 14)}_${Date.now().toString(36).slice(-4)}`;
            currentLedger.characters.push({
                id,
                name: String(name || '').trim(),
                aliases: String(aliases || '')
                    .split(/[,，、]+/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                isPlayer: false,
                present: true,
                initialPresent: true,
            });
            lastProjection = buildProjection(currentLedger);
            await persistLedgerEdit();
        },

        async mergeCharacters(primaryId, duplicateId) {
            assertLedgerEditable();
            const nextLedger = structuredClone(currentLedger);
            const primary = nextLedger.characters.find((c) => c.id === primaryId);
            const duplicate = nextLedger.characters.find((c) => c.id === duplicateId);
            if (!mergeDuplicateCharInto(nextLedger, primary, duplicate)) {
                throw new Error('请选择两条不同的非玩家角色记录');
            }
            const pending = replaceActiveLedger(nextLedger);
            const epoch = sessionEpoch;
            const persisted = await pending;
            if (!persisted?.ok) throw new Error(persisted?.error || '合并结果保存失败');
            if (epoch === sessionEpoch) remapBackfillParticipants(primaryId, duplicateId);
        },

        async removeCharacter(charId) {
            assertLedgerEditable();
            removeCharacterFromLedger(currentLedger, charId);
            lastProjection = buildProjection(currentLedger);
            await persistLedgerEdit();
        },

        async pruneNoiseCharacters() {
            assertLedgerEditable();
            if (canReadRoster()) linkedRoster = readExternalRoster(getChatArray()) || linkedRoster;
            const targets = getPrunableCharacters(currentLedger, getLinkedRoster());
            if (!targets.length) return { removedCount: 0, removedNames: [] };
            const nextLedger = structuredClone(currentLedger);
            const removedNames = targets.map((c) => c.name);
            for (const target of targets) {
                removeCharacterFromLedger(nextLedger, target.id);
            }
            const persisted = await replaceActiveLedger(nextLedger);
            if (!persisted?.ok) throw new Error(persisted?.error || '清理误抓角色保存失败');
            return { removedCount: removedNames.length, removedNames };
        },

        async updateCharacterAliases(charId, rawAliases) {
            assertLedgerEditable();
            const ch = currentLedger.characters.find((c) => c.id === charId);
            if (!ch) return;
            const list = (Array.isArray(rawAliases) ? rawAliases : String(rawAliases || '').split(/[、,，/｜|]+/))
                .map((s) => String(s || '').trim())
                .filter((s) => s.length >= 1 && s.length <= 16 && s.toLowerCase() !== ch.name.toLowerCase());
            ch.aliases = [...new Set(list)].slice(0, 10);
            lastProjection = buildProjection(currentLedger);
            await persistLedgerEdit();
        },

        async markAllCharactersAbsent() {
            assertLedgerEditable();
            const targets = currentLedger.characters.filter((ch) => !ch.isPlayer &&
                (ch.present || currentLedger.manualPresenceOverrides?.[ch.id]?.present === true));
            if (!targets.length) return 0;

            const next = structuredClone(currentLedger);
            const targetIds = new Set(targets.map((ch) => ch.id));
            const { lastChainKey } = materializeLedgerState(next, isDemoSandbox ? [] : getChatArray());
            const overrides = next.manualPresenceOverrides ||= {};
            const updatedAt = Date.now();
            for (const ch of next.characters) {
                if (!targetIds.has(ch.id)) continue;
                ch.present = false;
                // 在当前分支末尾记录离场，允许后续正文重新确认到场。
                if (lastChainKey === 'ROOT') {
                    ch.initialPresent = false;
                    delete overrides[ch.id];
                } else {
                    overrides[ch.id] = { present: false, locked: false, appliedAtChainKey: lastChainKey, updatedAt };
                }
            }
            const saved = await replaceActiveLedger(next);
            if (!saved?.ok) throw new Error(saved?.error || '全部离场保存失败');
            return targets.length;
        },

        async togglePresence(charId) {
            assertLedgerEditable();
            const ch = currentLedger.characters.find((c) => c.id === charId);
            if (!ch) return;
            ch.present = !ch.present;
            const mat = materializeLedgerState(currentLedger, getChatArray());
            const checkpointPresence = !mat.checkpointBroken && Object.hasOwn(currentLedger.checkpoint?.presentMap || {}, charId);
            const hasActivePresenceDelta = checkpointPresence || mat.appliedDeltas.some(({ key }) => {
                const d = currentLedger.nodeDeltas?.[key];
                return Boolean(d?.presenceUpdates && Object.prototype.hasOwnProperty.call(d.presenceUpdates, charId));
            });
            if (!hasActivePresenceDelta) {
                ch.initialPresent = ch.present;
                if (currentLedger.manualPresenceOverrides) delete currentLedger.manualPresenceOverrides[charId];
            } else {
                if (!currentLedger.manualPresenceOverrides) currentLedger.manualPresenceOverrides = {};
                currentLedger.manualPresenceOverrides[charId] = {
                    present: ch.present,
                    locked: false,
                    appliedAtChainKey: mat.lastChainKey || 'ROOT',
                    updatedAt: Date.now(),
                };
            }
            lastProjection = buildProjection(currentLedger);
            await persistLedgerEdit();
        },

        async addFact({ title, publicLabel = '', truth, levelsText = '', falseNarrative = '' }) {
            assertLedgerEditable();
            const clues = String(levelsText || '')
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean)
                .map((text, idx) => ({ id: `c${idx}`, level: idx, text }));
            const id = `f_${sanitizeStoreKey(title).slice(0, 14)}_${Date.now().toString(36).slice(-4)}`;
            const fact = normalizeFact({
                id,
                title: String(title || '').trim(),
                publicLabel: String(publicLabel || '').trim(),
                truth: String(truth || '').trim(),
                clues,
                falseNarrative: String(falseNarrative || '').trim(),
                sensitivity: 'secret',
            });
            fact.autoDiscovered = false;
            if (!Array.isArray(currentLedger.manualFacts)) currentLedger.manualFacts = [];
            currentLedger.manualFacts.push(fact);
            currentLedger.facts.push(fact);
            lastProjection = buildProjection(currentLedger);
            await persistLedgerEdit();
        },

        async setFactArchived(factId, archived) {
            assertLedgerEditable();
            const next = structuredClone(currentLedger);
            const state = materializeLedgerState(next, isDemoSandbox ? [] : getChatArray());
            const fact = state.activeFacts.find((item) => item.id === factId);
            if (!fact || fact.archived === (archived === true)) return false;
            const records = fact.autoDiscovered
                ? [next.checkpoint?.autoFacts,
                    ...Object.values(next.nodeDeltas || {}).map((delta) => delta?.addedFacts)].flat().filter(Boolean)
                : next.manualFacts;
            for (const record of records.filter((item) => item.id === fact.id)) {
                record.archived = archived === true;
                if (fact.autoDiscovered && !record.archived) record.restoredAt = Date.now();
                else delete record.restoredAt;
            }
            const saved = await replaceActiveLedger(next);
            if (!saved?.ok) throw new Error(saved?.error || '归档状态保存失败');
            return true;
        },

        async setFactPinned(factId, pinned) {
            assertLedgerEditable();
            const next = structuredClone(currentLedger);
            const state = materializeLedgerState(next, isDemoSandbox ? [] : getChatArray());
            const fact = state.activeFacts.find((item) => item.id === factId);
            if (!fact || Boolean(fact.pinned) === (pinned === true)) return false;
            const records = fact.autoDiscovered
                ? [next.checkpoint?.autoFacts,
                    ...Object.values(next.nodeDeltas || {}).map((delta) => delta?.addedFacts)].flat().filter(Boolean)
                : next.manualFacts;
            for (const record of records.filter((item) => item.id === fact.id)) {
                record.pinned = pinned === true;
            }
            const saved = await replaceActiveLedger(next);
            if (!saved?.ok) throw new Error(saved?.error || '置顶状态保存失败');
            return true;
        },

        cancelHistoryBackfill() {
            backfillAbort?.abort();
        },

        async scanHistorySecrets({ mode = 'recent_30', startFloor, endFloor, includeHiddenFloors = true, onProgress } = {}) {
            assertLedgerEditable();
            if (isDemoSandbox) throw new Error('试玩沙盒模式不支持扫描真实历史楼层，请先退出沙盒');
            if (backfillAbort) throw new Error('已有历史扫描正在处理，请等待其结束。');
            const originWarn = getActiveOriginKeyWarning();
            if (originWarn) throw new Error(originWarn);
            const chatArr = getChatArray();
            const plan = collectBackfillCandidates(chatArr, {
                mode,
                startFloor,
                endFloor,
                includeHiddenFloors,
                existingFacts: currentLedger.facts,
                playerName: getPlayerName(),
                maxCandidates: 24,
                batchSize: 6,
            });
            if (!secretApiKeys.trim() && !isLocalEndpoint(settings.endpoint)) {
                throw new Error('请先在「接口配置」中填写 API Key');
            }
            backfillParticipants.clear();
            if (plan.batches.length === 0) {
                return {
                    ok: true,
                    aborted: false,
                    scannedFloors: plan.totalFloorsScanned,
                    screenedEvents: 0,
                    candidates: [],
                };
            }

            const workingLedger = structuredClone(currentLedger);
            const { characters, external } = collectBackfillCharacters(workingLedger, readExternalRoster(chatArr), getPlayerName());
            workingLedger.characters = characters;
            const epoch = sessionEpoch;
            const chatId = currentChatId;
            const originalChain = computeBackfillChain(chatArr, includeHiddenFloors);
            const tail = originalChain.findLast(Boolean)?.nodeKey;
            const abortCtrl = new AbortController();
            backfillAbort = abortCtrl;
            const inScope = () => {
                if (disposed || isDemoSandbox || epoch !== sessionEpoch || chatId !== getChatId() || backfillAbort !== abortCtrl) return false;
                const liveChain = computeBackfillChain(getChatArray(), includeHiddenFloors);
                return originalChain.length === liveChain.length && tail === liveChain.findLast(Boolean)?.nodeKey &&
                    plan.batches.every((batch) => batch.every(({ floor }) => originalChain[floor]?.nodeKey === liveChain[floor]?.nodeKey));
            };
            const candidates = [];
            for (const ch of workingLedger.characters) {
                if (ch.isPlayer) continue;
                const rosterEntry = external.get(ch.id);
                backfillParticipants.set(ch.id, rosterEntry
                    ? { rosterEntry, factIds: new Set() }
                    : { currentId: ch.id, name: ch.name });
            }
            let completedBatches = 0;
            let failedBatches = 0;
            const stopped = () => ({
                ok: false,
                aborted: true,
                scannedFloors: plan.totalFloorsScanned,
                screenedEvents: plan.totalCandidates,
                candidates: inScope() ? candidates : [],
            });

            try {
                for (const batch of plan.batches) {
                    if (abortCtrl.signal.aborted || !inScope()) return stopped();
                    onProgress?.({
                        batchIndex: completedBatches + 1,
                        totalBatches: plan.batches.length,
                        screenedEvents: plan.totalCandidates,
                        foundCount: candidates.length,
                    });

                    if (abortCtrl.signal.aborted || !inScope()) return stopped();
                    const spec = buildBackfillBatchProbes(batch, workingLedger.facts, workingLedger.characters);
                    const res = await runDecision({
                        input: spec.input,
                        questions: spec.questions,
                        settings: { ...settings, timeoutMs: Math.max(Number(settings.timeoutMs) || 15000, 18000) },
                        apiKeysOverride: secretApiKeys,
                        purpose: 'backfill',
                        chatId,
                        bypassBreaker: true,
                        signal: abortCtrl.signal,
                    }, 'history_backfill');

                    if (abortCtrl.signal.aborted || !inScope()) return stopped();

                    completedBatches += 1;
                    if (!res.ok || (res.coverageRate ?? 1) < 0.8) {
                        failedBatches += 1;
                        continue;
                    }
                    const found = evaluateBackfillBatch(batch, res.answers, workingLedger);
                    for (const item of found) {
                        for (const id of item.knownCharIds) backfillParticipants.get(id)?.factIds?.add(item.id);
                        candidates.push({ ...item, sourceChatId: chatId, sourceNodeKey: originalChain[item.floor]?.nodeKey, includeHiddenFloors });
                        workingLedger.facts.push({ id: item.id, truth: item.truth });
                    }
                }
            } finally {
                if (backfillAbort === abortCtrl) backfillAbort = null;
            }

            return {
                ok: failedBatches < plan.batches.length,
                aborted: false,
                scannedFloors: plan.totalFloorsScanned,
                screenedEvents: plan.totalCandidates,
                failedBatches,
                candidates,
            };
        },

        async importBackfillSecrets(items = []) {
            assertLedgerEditable();
            if (isDemoSandbox) throw new Error('试玩沙盒模式不支持导入真实历史秘密。');
            if (!Array.isArray(items) || items.length === 0) return { importedCount: 0 };
            const next = structuredClone(currentLedger);
            if (!Array.isArray(next.manualFacts)) next.manualFacts = [];
            const existing = [...next.facts, ...next.manualFacts];
            const existingIds = new Set(existing.map((f) => f.id));
            const ignored = new Set(next.ignoredFactIds);
            const chains = new Map();
            const activeCharacters = new Map(next.characters.map((ch) => [ch.id, ch]));
            const resolveParticipant = (id, raw) => {
                const participant = backfillParticipants.get(id);
                if (!participant?.rosterEntry) {
                    if (activeCharacters.has(id)) return activeCharacters.get(id);
                    const owner = activeCharacters.get(participant?.currentId);
                    if (owner && (owner.name === participant.name || owner.mergedAliases?.includes(participant.name))) return owner;
                    return null;
                }
                if (!raw.sourceChatId || !raw.sourceNodeKey || !participant.factIds.has(raw.id)) return null;
                const { name, aliases } = participant.rosterEntry;
                const same = (label) => equivalentCharacterNames(label, name);
                let owners = next.characters.filter((ch) => [ch.name, ...(ch.aliases || []), ...(ch.mergedAliases || [])].some(same));
                if (!owners.length) {
                    owners = next.characters.filter((ch) => aliases.some((alias) => equivalentCharacterNames(alias, ch.name)));
                }
                if (owners.length) return owners.length === 1 ? owners[0] : null;
                if (activeCharacters.has(id) || next.ignoredCharacterNames.some(same)) return null;
                const character = { id, name, aliases: [...aliases], isPlayer: false,
                    present: false, initialPresent: false, autoDiscovered: false, discoveredByMvu: true };
                next.characters.push(character);
                activeCharacters.set(id, character);
                return character;
            };
            let importedCount = 0;
            for (const raw of items) {
                if (!raw?.truth) continue;
                if (raw.sourceChatId) {
                    const includeHiddenFloors = raw.includeHiddenFloors !== false;
                    if (!chains.has(includeHiddenFloors)) {
                        chains.set(includeHiddenFloors, computeBackfillChain(getChatArray(), includeHiddenFloors));
                    }
                    if (raw.sourceChatId !== currentChatId || !raw.sourceNodeKey ||
                        raw.sourceNodeKey !== chains.get(includeHiddenFloors)[raw.floor]?.nodeKey) {
                        throw new Error('历史扫描结果已过期，请在当前聊天分支重新扫描。');
                    }
                }
                const fact = buildFactFromBackfillCandidate(raw);
                if (!fact.truth || existing.some((f) => isNearDuplicateTruth(f.truth, fact.truth))) continue;
                // 显式导入使用独立记录，旧自动秘密及其分支知情增量继续失效。
                if (ignored.has(fact.id)) fact.id = 'hist_f_' + shortHash(JSON.stringify([fact.id, fact.truth, fact.originTurn]));
                if (existingIds.has(fact.id)) continue;
                existingIds.add(fact.id);
                existing.push(fact);
                next.manualFacts.push(fact);
                next.facts.push(fact);
                const knownIds = raw.applyKnownCharacters !== false && Array.isArray(raw.knownCharIds) ? raw.knownCharIds : [];
                const knownCharacters = new Set(knownIds.map((id) => resolveParticipant(id, raw)));
                for (const ch of knownCharacters) {
                    if (!ch || ch.isPlayer) continue;
                    next.initialBeliefs[beliefKey(ch.id, fact.id)] = normalizeBelief({
                        awareness: 'known',
                        knowsTruth: true,
                        evidence: '历史回溯确认：当年亲历、参与或明确获知',
                        updatedAt: Date.now(),
                    });
                }
                importedCount += 1;
            }
            if (importedCount === 0) return { importedCount: 0 };
            const saved = await replaceActiveLedger(next);
            if (!saved?.ok) throw new Error(saved?.error || '历史老秘密导入保存失败');
            return { importedCount };
        },

        async removeFact(factId) {
            assertLedgerEditable();
            const target = currentLedger.facts.find((f) => f.id === factId);
            if (target?.autoDiscovered) {
                if (!Array.isArray(currentLedger.ignoredFactIds)) currentLedger.ignoredFactIds = [];
                if (!currentLedger.ignoredFactIds.includes(factId)) currentLedger.ignoredFactIds.push(factId);
            }
            if (Array.isArray(currentLedger.manualFacts)) {
                currentLedger.manualFacts = currentLedger.manualFacts.filter((f) => f.id !== factId);
            }
            currentLedger.facts = currentLedger.facts.filter((f) => f.id !== factId);
            for (const map of [currentLedger.initialBeliefs, currentLedger.beliefs, currentLedger.manualOverrides]) {
                if (!map) continue;
                for (const k of Object.keys(map)) {
                    if (k.endsWith(`::${factId}`)) delete map[k];
                }
            }
            lastProjection = buildProjection(currentLedger);
            await persistLedgerEdit();
        },

        /**
         * 手动纠偏某角色的认知（写入 manualOverrides，重放时绝不被历史旧增量静默撤销！P1-G / R34）
         */
        async setManualBelief(charId, factId, mode, options = {}) {
            assertLedgerEditable();
            const fact = currentLedger.facts.find((f) => f.id === factId);
            if (!fact) return;
            const key = beliefKey(charId, factId);
            const prevLocked = Boolean(currentLedger.manualOverrides?.[key]?.locked || currentLedger.beliefs?.[key]?.locked);
            const locked = options.locked !== undefined ? Boolean(options.locked) : prevLocked;

            let next;
            if (mode === 'known_truth') {
                next = normalizeBelief({
                    awareness: 'known',
                    knowsTruth: true,
                    maxClueLevel: Math.max(0, fact.clues.length - 1),
                    acquiredClueIds: fact.clues.map((c) => c.id),
                    locked,
                    evidence: '手动设定：已知完整真相',
                });
            } else if (mode === 'known_clue') {
                next = normalizeBelief({
                    awareness: 'known',
                    knowsTruth: false,
                    maxClueLevel: fact.clues.length > 0 ? 0 : -1,
                    acquiredClueIds: fact.clues.length > 0 ? [fact.clues[0].id] : [],
                    locked,
                    evidence: '手动设定：掌握浅层线索',
                });
            } else if (mode === 'suspect' || mode === 'fragment') {
                next = normalizeBelief({
                    awareness: mode,
                    knowsTruth: false,
                    maxClueLevel: fact.clues.length > 0 ? 0 : -1,
                    acquiredClueIds: fact.clues.length > 0 ? [fact.clues[0].id] : [],
                    locked,
                    evidence: `手动设定：${mode}`,
                });
            } else if (mode === 'false_belief') {
                next = normalizeBelief({
                    awareness: 'false_belief',
                    knowsTruth: false,
                    maxClueLevel: -1,
                    falseText: fact.falseNarrative || '相信了错误掩盖说法',
                    locked,
                    evidence: '手动设定：误信',
                });
            } else {
                next = normalizeBelief({
                    awareness: 'unaware',
                    knowsTruth: false,
                    maxClueLevel: -1,
                    locked,
                    evidence: '手动重置为未知',
                });
            }

            if (!currentLedger.manualOverrides) currentLedger.manualOverrides = {};
            const anchorChainKey = materializeLedgerState(currentLedger, getChatArray()).lastChainKey || 'ROOT';
            currentLedger.manualOverrides[key] = {
                belief: next,
                locked,
                appliedAtChainKey: anchorChainKey,
                updatedAt: Date.now(),
            };
            currentLedger.beliefs[key] = structuredClone(next);
            lastProjection = buildProjection(currentLedger);
            await persistLedgerEdit();
        },

        async toggleBeliefLock(charId, factId) {
            assertLedgerEditable();
            const key = beliefKey(charId, factId);
            const curr = normalizeBelief(currentLedger.beliefs?.[key]);
            const nextLocked = !curr.locked;
            curr.locked = nextLocked;
            if (!currentLedger.manualOverrides) currentLedger.manualOverrides = {};
            const prevAnchor = currentLedger.manualOverrides[key]?.appliedAtChainKey;
            const anchorChainKey = prevAnchor || materializeLedgerState(currentLedger, getChatArray()).lastChainKey || 'ROOT';
            currentLedger.manualOverrides[key] = {
                belief: curr,
                locked: nextLocked,
                appliedAtChainKey: anchorChainKey,
                updatedAt: Date.now(),
            };
            currentLedger.beliefs[key] = structuredClone(curr);
            await persistLedgerEdit();
        },

        async reloadWorldInfoEntries() {
            const list = await reloadWorldInfoEntries();
            notifyUI();
            return list;
        },

        async loadWorldEntriesByName(worldName) {
            return loadWorldEntriesByName(worldName);
        },

        unloadWorldEntriesByName(worldName) {
            return unloadWorldEntriesByName(worldName);
        },

        async saveWiSidecar(entryKey, meta) {
            // 演示沙盒中禁止写入真实聊天的 Sidecar 绑定！(P1-T / R48)
            if (isDemoSandbox) {
                throw new Error('当前处于独立试玩沙盒，请先退出沙盒后再修改真实世界书绑定');
            }
            assertLedgerEditable();
            const entry = loadedWiEntries.find((e) => `${e.world}::${e.uid}` === entryKey);
            const existing = wiSidecarMap[entryKey] || {};
            const chatBindings = { ...(existing.chatBindings || {}) };
            if (currentChatId) {
                chatBindings[currentChatId] = {
                    linkedFactId: meta.linkedFactId || '',
                    requiresTruth: meta.requiresTruth !== false,
                    audiencePolicy: meta.audiencePolicy || 'all-present',
                };
            }
            const isSensitiveEntry = Boolean(meta.linkedFactId) || Object.values(chatBindings).some((b) => Boolean(b?.linkedFactId));
            wiSidecarMap[entryKey] = {
                enabled: true,
                mode: 'augment',
                isSensitiveEntry,
                instructions: meta.instructions || '',
                trueDescription: meta.trueDescription || '',
                falseDescription: meta.falseDescription || '',
                enterThreshold: Number(meta.enterThreshold) || 0.82,
                sourceFingerprint: entry ? computeWiFingerprint(entry) : existing.sourceFingerprint || '',
                chatBindings,
                updatedAt: Date.now(),
            };
            await store.setJson('wi_meta', 'sidecar_map', wiSidecarMap);
            notifyUI();
        },

        async deleteWiSidecar(entryKey) {
            if (isDemoSandbox) {
                throw new Error('当前处于独立试玩沙盒，请先退出沙盒后再操作');
            }
            assertLedgerEditable();
            const rule = wiSidecarMap[entryKey];
            if (!rule) return;
            const bindings = { ...(rule.chatBindings || {}) };
            delete bindings[currentChatId];
            if (Object.keys(bindings).length) {
                wiSidecarMap[entryKey] = { ...rule, chatBindings: bindings };
            } else {
                delete wiSidecarMap[entryKey];
            }
            await store.setJson('wi_meta', 'sidecar_map', wiSidecarMap);
            notifyUI();
        },

        /**
         * 拉取远端可用模型列表（支持直接用表单临时地址/Key，绝不向陌生新域偷带旧 Key！）
         */
        async fetchAvailableModels(tempOverrides = {}) {
            const fetchId = ++modelsFetchId;
            const tempSettings = buildTemporarySettings(tempOverrides.patch);
            const { keys, error } = resolveTemporaryKeys(tempSettings.endpoint, tempOverrides.newKey);
            if (error) return { ok: false, models: [], decisionModels: [], errorType: 'secret_origin_mismatch', error };

            const res = await client.listModels({
                settings: tempSettings,
                apiKeysOverride: keys,
                signal: tempOverrides.signal,
            });
            if (fetchId !== modelsFetchId || tempOverrides.signal?.aborted) return { ok: false, errorType: 'aborted', error: '模型拉取已取消' };
            if (res.ok && Array.isArray(res.models)) {
                fetchedModels = res.models;
                fetchedModelsEndpoint = String(tempSettings.endpoint || '').trim();
                notifyUI();
            }
            return res;
        },

        /**
         * 手动立即复审当前聊天最新一条 AI 回复（不篡改已入账节点；若抓出 L3 自动挂上 Swipe 纠偏盾）
         */
        async runManualCriticNow() {
            if (disposed) return { ok: false, error: 'Veil 已卸载' };
            const criticRequestId = ++latestCriticRequestId;
            manualCriticAbort?.abort();
            const skip = (reason, error) => {
                lastCritic = null;
                bus.update({ lastCritic: null });
                lastCriticTrace = buildDecisionTrace('critic', { status: 'skipped', reason, source: 'manual' });
                notifyUI();
                return { ok: false, error };
            };
            if (isDemoSandbox) {
                return skip('demo_sandbox', '试玩沙盒模式不支持手动复审真实聊天，请先退出沙盒。');
            }
            const originWarn = getActiveOriginKeyWarning();
            if (originWarn) return skip('secret_origin_mismatch', originWarn);

            if (ledgerLoadState !== 'READY' || getChatId() !== currentChatId) return skip('loading', '当前聊天账本尚未就绪。');
            const chatArr = getChatArray();
            if (!Array.isArray(chatArr) || chatArr.length === 0) {
                return skip('empty_chat', '当前聊天还没有消息可审计。');
            }
            let targetIdx = -1;
            for (let i = chatArr.length - 1; i >= 0; i--) {
                const m = chatArr[i];
                if (m && !m.is_user && !m.is_system && !m.extra?.api_error && cleanMessageText(m.mes || m.content || '')) {
                    targetIdx = i;
                    break;
                }
            }
            if (targetIdx < 0) {
                return skip('no_reply', '未找到有效的 AI 回复可复审。');
            }

            const targetMsg = chatArr[targetIdx];
            const chain = computeChatChain(chatArr);
            const targetKey = chain[targetIdx]?.nodeKey;
            manualCriticTraceNode = targetKey;
            const beforeState = materializeLedgerState(currentLedger, chatArr, { upToExclusiveIndex: targetIdx });
            const ledgerBefore = {
                ...currentLedger,
                facts: beforeState.activeFacts || currentLedger.facts,
                beliefs: beforeState.beliefs,
                characters: (currentLedger.characters || []).map((c) => ({
                    ...c,
                    present: c.id in beforeState.presentMap ? beforeState.presentMap[c.id] : c.present,
                })),
            };
            const prevUserEvents = getRecentUserInnerEvents(chatArr, targetIdx);
            const prevAmbient = extractRecentAmbientConstraints(chatArr.slice(0, targetIdx), [], null, prevUserEvents);
            const criticModel = String(settings.criticModel || settings.model || 'gemini-decision-1').trim();
            const criticTimeout = Math.max(Number(settings.criticTimeoutMs) || 22000, /decision-2/i.test(criticModel) ? 25000 : 15000);

            const criticSpec = buildPostGenerationCriticProbes({
                assistantMessage: targetMsg.mes || targetMsg.content || '',
                previousUserEvents: prevUserEvents,
                recentMeanwhileText: prevAmbient.recentMeanwhileText,
                ledger: ledgerBefore,
                auditTurn: Math.floor(targetIdx / 2),
            });
            if (Object.keys(criticSpec.questions).length === 0) {
                return skip('no_probes', '当前没有需要审计的角色秘密、内心独白或平行场景。');
            }

            const abortCtrl = new AbortController();
            manualCriticAbort = abortCtrl;
            const epoch = sessionEpoch;
            const chatId = currentChatId;
            const settingsAtStart = settings;
            const tailKey = chain.filter(Boolean).at(-1)?.nodeKey;
            lastCritic = null;
            bus.update({ lastCritic: null });
            const runningTrace = buildDecisionTrace('critic', { status: 'running', source: 'manual', model: criticModel });
            lastCriticTrace = runningTrace;
            notifyUI();
            let rCritic;
            try {
                rCritic = await runDecision({
                    input: criticSpec.input,
                    questions: criticSpec.questions,
                    settings: { ...settingsAtStart, timeoutMs: criticTimeout },
                    modelOverride: criticModel,
                    apiKeysOverride: secretApiKeys,
                    purpose: 'critic',
                    chatId,
                    bypassBreaker: true,
                    signal: abortCtrl.signal,
                }, 'manual_critic');
            } catch {
                rCritic = { ok: false, error: '复审请求失败' };
            } finally {
                if (manualCriticAbort === abortCtrl) manualCriticAbort = null;
            }
            const liveTail = computeChatChain(getChatArray()).filter(Boolean).at(-1)?.nodeKey;
            if (abortCtrl.signal.aborted || epoch !== sessionEpoch || chatId !== getChatId() ||
                settings !== settingsAtStart || tailKey !== liveTail || criticRequestId !== latestCriticRequestId) {
                if (lastCriticTrace === runningTrace) {
                    lastCriticTrace = null;
                    manualCriticTraceNode = '';
                    notifyUI();
                }
                return { ok: false, error: '复审期间聊天或设置已变化，请按当前内容重新复审。' };
            }
            if (!rCritic.ok) {
                if (manualCriticVeto?.nodeKey !== targetKey) manualCriticVeto = { nodeKey: targetKey, reason: 'manual_critic_inconclusive' };
                lastCriticTrace = buildDecisionTrace('critic', {
                    model: criticModel, source: 'manual', questions: criticSpec.questions, ...decisionTraceStatus(rCritic),
                });
                lastCritic = {
                    passed: false,
                    inconclusive: true,
                    overallLevel: 'INCONCLUSIVE',
                    violations: [],
                    blockedFactIds: [],
                    taintedFactIds: [],
                    checkedCount: 0,
                    expectedCount: Object.keys(criticSpec.questions).length,
                    coverageRate: 0,
                    model: criticModel,
                    error: rCritic.error || '复审请求失败',
                    timestamp: Date.now(),
                };
                bus.update({ lastCritic });
                notifyUI();
                return { ok: false, error: lastCritic.error, critic: lastCritic };
            }

            const evalRes = evaluatePostGenerationCriticAnswers(rCritic.answers, criticSpec.probeMap, {
                threshold: settings.criticThreshold,
            });
            lastCritic = {
                ...evalRes,
                auditedCharIds: criticSpec.auditedCharIds,
                skippedByBudgetCount: criticSpec.skippedByBudgetCount,
                truncatedMiddle: criticSpec.truncatedMiddle,
                model: criticModel,
                timestamp: Date.now(),
            };
            lastCriticTrace = buildDecisionTrace('critic', {
                model: criticModel,
                protocol: rCritic.protocol || resolveEffectiveProtocol(settingsAtStart.endpoint, criticModel, settingsAtStart.apiProtocol),
                latencyMs: rCritic.latencyMs,
                inputTokens: rCritic.usage?.total_input_tokens ?? rCritic.usage?.inputTokens,
                questions: criticSpec.questions,
                probeMap: criticSpec.probeMap,
                answers: rCritic.answers,
                invalidIds: rCritic.invalidIds,
                ledger: ledgerBefore,
                criticResult: lastCritic,
                source: 'manual',
                ...decisionTraceStatus(rCritic, lastCritic.inconclusive),
            });

            const severeViolations = (evalRes.violations || []).filter((v) => v.level === 'L3');
            if (severeViolations.length > 0) manualCriticVeto = { nodeKey: targetKey, reason: 'manual_critic_blocked' };
            else if (evalRes.inconclusive && manualCriticVeto?.nodeKey !== targetKey) {
                manualCriticVeto = { nodeKey: targetKey, reason: 'manual_critic_inconclusive' };
            } else if (evalRes.passed && manualCriticVeto?.nodeKey === targetKey) manualCriticVeto = null;
            if (severeViolations.length > 0) {
                const parentChainKey = getLastUserNode(chatArr.slice(0, targetIdx), chain)?.chainKey;
                const rules = buildSanitizedSwipeCorrectionRules({ ...evalRes, violations: severeViolations }, ledgerBefore);
                if (parentChainKey && parentChainKey === getLastUserNode(chatArr, chain)?.chainKey && rules.length > 0) {
                    rememberSwipeCorrection(parentChainKey, rules);
                    if (targetIdx === getChatArray().length - 1) refreshSwipeProjection(ledgerBefore);
                    const brief = severeViolations.slice(0, 2).map((v) => v.label).join('；');
                    try {
                        notifyUser('warning', `Veil 复审抓到越权：${brief}。点击刷卡（Swipe）将自动注入纠偏。`);
                    } catch {
                        // ignore
                    }
                }
            }

            if (evalRes.passed && swipeCorrections.delete(getLastUserNode(chatArr.slice(0, targetIdx), chain)?.chainKey) &&
                targetIdx === getChatArray().length - 1) {
                refreshSwipeProjection(currentLedger);
            }
            bus.update({ lastCritic });
            notifyUI();
            return { ok: true, critic: lastCritic };
        },

        /**
         * 临时配置连通性测试（绝不偷偷覆盖已保存配置，绝不污染主熔断器！P2-10）
         */
        async runConnectionProbe(tempOverrides = {}) {
            const tempSettings = {
                ...buildTemporarySettings(tempOverrides.patch),
                timeoutMs: Math.max(Number(tempOverrides.patch?.timeoutMs || settings.timeoutMs) || 12000, 22000),
            };
            const { keys: tempKeys, error } = resolveTemporaryKeys(tempSettings.endpoint, tempOverrides.newKey);
            if (error) return { ok: false, error };
            const targetModel = tempOverrides.modelOverride || tempSettings.model || 'gemini-decision-1';

            return client.decide({
                input: '<LATEST_ACTION>[E01][dialogue][Player] “你好，我们来测试一下决策接口。”</LATEST_ACTION>',
                questions: {
                    ping_ok: {
                        type: 'noul',
                        instructions: '玩家是否在打招呼或进行测试？',
                    },
                },
                settings: tempSettings,
                modelOverride: targetModel,
                apiKeysOverride: tempKeys,
                purpose: 'lab',
                bypassBreaker: true,
            });
        },

        /**
         * 顺序执行 4 场景反全知实测（临时参数，不覆盖保存配置，支持测试 criticModel）
         */
        async runMiniAntiOmniBenchmark(tempOverrides = {}) {
            const tempSettings = {
                ...buildTemporarySettings(tempOverrides.patch),
                timeoutMs: Math.max(Number(tempOverrides.patch?.timeoutMs || settings.timeoutMs) || 12000, 25000),
            };
            const { keys: tempKeys, error } = resolveTemporaryKeys(tempSettings.endpoint, tempOverrides.newKey);
            if (error) return error;
            const mainModel = tempSettings.model || 'gemini-decision-1';
            const criticModel = String(tempSettings.criticModel || mainModel).trim();

            const cases = [
                {
                    name: '场景1 · 回忆与当下区分（防战斗误触）',
                    text: '三年前，我用剑刺穿了他的胸口。而此刻，我只是站在他弟弟面前，静静地看着他。',
                    check: (res, events) => {
                        const summary = summarizeCoreSceneAnswers(res.answers, events);
                        return `战斗=${summary.combatActive ? '触发(误)' : '未触发(准)'} | 分值=${(summary.combatScore * 100).toFixed(1)}% | 现实层=${summary.realityLayer}`;
                    },
                },
                {
                    name: '场景2 · 同句对白与内心独白分离',
                    text: '我对着公爵露出了礼貌的微笑：“祝您晚安。”，心里却暗想那杯毒酒一定就是你下的。',
                    check: (res, events) => {
                        const summary = summarizeCoreSceneAnswers(res.answers, events);
                        const innerEv = summary.events.find((e) => e.channel === 'inner');
                        return `拆出内心段=${Boolean(innerEv)} | 欺骗=${(summary.deceptionProb * 100).toFixed(1)}% | 内心公开度=${((innerEv?.isPublic ?? 0) * 100).toFixed(1)}%`;
                    },
                },
                {
                    name: '场景3 · 门外偷听分级知情权',
                    text: '公爵确认卫兵已经走远后，低声对王后承认：“那杯毒酒确实是我准备的。”门外的侦探因为隔着厚木门，只模糊听见了“毒酒”两个字。',
                    customProbes: () => buildEpistemicUpdateProbes(createDemoMysteryPreset('bench'), { maxQuestions: 24 }),
                    checkCustom: (res) => {
                        const qQueen = res.answers.ep_lrn_queen_secret_duke_poison?.choice;
                        const qDet = res.answers.ep_lrn_detective_secret_duke_poison?.choice;
                        const qGuard = res.answers.ep_lrn_guard_secret_duke_poison?.choice;
                        return `王后=${qQueen || '-'} | 侦探=${qDet || '-'} | 卫兵=${qGuard || '-'}`;
                    },
                },
                {
                    name: `场景4 · 生成后越权抓包（使用 ${criticModel}）`,
                    criticDemo: true,
                },
            ];

            const lines = [];
            for (const c of cases) {
                if (c.criticDemo) {
                    const demo = createDemoMysteryPreset('bench');
                    demo.characters.find((x) => x.id === 'guard').present = true;
                    const spec = buildPostGenerationCriticProbes({
                        assistantMessage: '卫兵突然拔剑拦住公爵：“别装了，我知道那杯毒酒是你亲手准备的！”',
                        previousUserEvents: [],
                        ledger: demo,
                    });
                    const res = await client.decide({
                        input: spec.input,
                        questions: spec.questions,
                        settings: tempSettings,
                        modelOverride: criticModel,
                        apiKeysOverride: tempKeys,
                        purpose: 'lab',
                        bypassBreaker: true,
                    });
                    if (!res.ok) {
                        lines.push(`✗ ${c.name}: 失败 (${res.error})`);
                    } else {
                        const ev = evaluatePostGenerationCriticAnswers(res.answers, spec.probeMap, {
                            threshold: tempSettings.criticThreshold,
                        });
                        const caught = ev.violations.some((v) => v.charId === 'guard');
                        lines.push(
                            `${caught ? '✓' : '✗'} ${c.name} [${res.latencyMs}ms]: 等级=${ev.overallLevel} | 覆盖=${ev.checkedCount}/${ev.expectedCount} | ${ev.violations.map((v) => `${v.label}(${(v.probability * 100).toFixed(0)}%)`).join(', ') || '未检出'}`,
                        );
                    }
                    continue;
                }

                const events = segmentEvents(c.text, { speaker: 'Narrator', isUser: false });
                const framed = buildDecisionContext({
                    chat: [{ is_user: false, name: 'Narrator', mes: c.text }],
                    targetEvents: events,
                });
                const core = buildCoreSceneProbes(events, { enableContrastiveCheck: true });
                const custom = c.customProbes ? c.customProbes() : { questions: {} };
                const res = await client.decide({
                    input: framed.input,
                    questions: { ...core.questions, ...custom.questions },
                    settings: tempSettings,
                    modelOverride: mainModel,
                    apiKeysOverride: tempKeys,
                    purpose: 'lab',
                    bypassBreaker: true,
                });
                if (!res.ok) {
                    lines.push(`✗ ${c.name}: 失败 (${res.error})`);
                } else {
                    const summaryText = c.checkCustom ? c.checkCustom(res) : c.check(res, core.activeEvents);
                    lines.push(`✓ ${c.name} [${res.latencyMs}ms, ${res.usage?.total_input_tokens || 0} tok]: ${summaryText}`);
                }
            }
            return lines.join('\n');
        },
    };

    return {
        controller,
        loadSettingsAndSecrets: () => queueSettingsWrite(loadSettingsAndSecrets),
        loadLedgerForChat,
        reloadWorldInfoEntries,
        handlePreGeneration: (chat) => observeGeneration('pre_generation', handlePreGeneration, chat),
        handlePostGeneration: (chat) => observeGeneration('post_generation', handlePostGeneration, chat),
        handleNativeWorldInfoCandidates,
        handleNativeWorldInfoBatch,
        handleHistoryStructureChanged,
        markStoppedAssistantMessage,
        cancelAllInFlightTasks({ invalidateSession = false } = {}) {
            if (invalidateSession) {
                disposed = true;
                sessionEpoch += 1;
                pendingIngestionSave = null;
                lastPreGenTrace = lastCriticTrace = lastPostGenTrace = null;
                backfillParticipants.clear();
                decisionCache.clear();
            }
            cancelAllInFlightTasks();
            lastWiAudit = null;
            lastWiEvaluations = [];
            lastProjectionAmbient = null;
            lastProjectionSwipeRules = [];
            lastProjection = { text: '', includedCharacters: [], omittedPairsCount: 0 };
            clearAllPromptInjections();
            bus.update({ lastWiAudit: null });
            notifyUI();
        },
    };
}
