/**
 * Veil-TT Decisions API Client
 *
 * 根因修复：
 *  - P1-I (R39)：严格字段类型与范围校验，杜绝 Number(null)===0 伪造有效答卷；
 *  - P1-S (R45)：不吞响应体读取阶段的 AbortError，主动取消不污染熔断器；延迟在读完 body 后计算；
 *                normalizeDecisionsEndpoint 正确保留 query 参数；熔断器按 endpointOrigin + purpose 隔离；
 *  - 适配 gemini-decision-1 / gemini-decision-2（及带通道前缀的模型名）。
 */

import { detectHostPlatform, shortHash, getOriginSafe } from './store.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export const RECOMMENDED_DECISION_MODELS = [
    { id: 'gemini-decision-1', label: 'gemini-decision-1（快速 · 适合生成前热路径）' },
    { id: 'gemini-decision-2', label: 'gemini-decision-2（高精度 · 适合生成后精审）' },
];

export function isLocalEndpoint(urlStr) {
    try {
        const u = new URL(urlStr);
        return LOCAL_HOSTS.has(u.hostname);
    } catch {
        return false;
    }
}

/**
 * 规范化 Decisions 端点 URL：仅修正 pathname，完整保留原有子路径前缀与 query 参数，
 * 智能兼容 OpenAI 兼容 Base URL（https://host、https://host/v1、/v1/chat/completions、/v1/models、/v1beta/openai 等）。
 */
export function normalizeDecisionsEndpoint(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    try {
        const u = new URL(trimmed);
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return '';
        u.hash = '';
        let p = u.pathname.replace(/\/+$/, '');
        if (!/\/v1beta\/decisions$/i.test(p)) {
            if (/\/v1beta\/openai(?:\/(?:chat\/completions|completions|responses|models))?$/i.test(p)) {
                p = p.replace(/\/v1beta\/openai(?:\/(?:chat\/completions|completions|responses|models))?$/i, '/v1beta/decisions');
            } else if (/\/v1\/(?:chat\/completions|completions|responses|models)$/i.test(p)) {
                p = p.replace(/\/v1\/(?:chat\/completions|completions|responses|models)$/i, '/v1beta/decisions');
            } else if (/\/v1beta\/models$/i.test(p)) {
                p = p.replace(/\/v1beta\/models$/i, '/v1beta/decisions');
            } else if (/\/v1beta$/i.test(p)) {
                p = `${p}/decisions`;
            } else if (/\/v1$/i.test(p)) {
                p = p.replace(/\/v1$/i, '/v1beta/decisions');
            } else {
                p = `${p}/v1beta/decisions`;
            }
        }
        u.pathname = p;
        return u.toString();
    } catch {
        return '';
    }
}

/**
 * 规范化 OpenAI Chat 兼容端点 URL：保留自定义子路径前缀与 query 参数，
 * Google 官方域自动指向 /v1beta/openai/chat/completions，其余域自动指向 /v1/chat/completions。
 */
export function normalizeOpenAIChatEndpoint(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    try {
        const u = new URL(trimmed);
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return '';
        u.hash = '';
        let p = u.pathname.replace(/\/+$/, '');
        if (isOfficialGoogleEndpoint(trimmed)) {
            p = '/v1beta/openai/chat/completions';
        } else if (!/\/chat\/completions$/i.test(p)) {
            if (/\/v1beta\/decisions$/i.test(p)) p = p.replace(/\/v1beta\/decisions$/i, '/v1/chat/completions');
            else if (/\/v1beta\/models$/i.test(p)) p = p.replace(/\/v1beta\/models$/i, '/v1/chat/completions');
            else if (/\/v1beta\/openai(?:\/models)?$/i.test(p)) p = p.replace(/\/v1beta\/openai(?:\/models)?$/i, '/v1beta/openai/chat/completions');
            else if (/\/v1beta$/i.test(p)) p = p.replace(/\/v1beta$/i, '/v1/chat/completions');
            else if (/\/v1\/(?:models|completions|responses)$/i.test(p)) p = p.replace(/\/v1\/(?:models|completions|responses)$/i, '/v1/chat/completions');
            else if (/\/v1$/i.test(p)) p = `${p}/chat/completions`;
            else p = `${p}/v1/chat/completions`;
        }
        u.pathname = p;
        return u.toString();
    } catch {
        return '';
    }
}

/**
 * 判断本次请求应使用的实际协议：
 * - 'decisions'：强制原生 Gemini Decisions API
 * - 'openai_chat'：强制 OpenAI Chat 兼容结构化 JSON 判别
 * - 'auto'：模型名含 decision 时走原生 Decisions API；其余普通聊天模型（如 flash-lite / gpt-4o-mini / deepseek）自动走 OpenAI Chat 兼容模式
 */
export function resolveEffectiveProtocol(rawEndpoint, model, apiProtocol = 'auto') {
    const mode = String(apiProtocol || 'auto').trim().toLowerCase();
    if (mode === 'decisions' || mode === 'openai_chat') return mode;
    const m = String(model || '').trim();
    if (!m || /decision/i.test(m)) return 'decisions';
    return 'openai_chat';
}

export function resolveActualRequestTarget(rawEndpoint, model, apiProtocol = 'auto') {
    const protocol = resolveEffectiveProtocol(rawEndpoint, model, apiProtocol);
    const endpoint =
        protocol === 'openai_chat' ? normalizeOpenAIChatEndpoint(rawEndpoint) : normalizeDecisionsEndpoint(rawEndpoint);
    return { protocol, endpoint };
}

/**
 * 构造 OpenAI Chat 兼容结构化 JSON 判别请求体（适配任意普通聊天模型兜底运行 Veil）
 */
export function buildOpenAIChatDecisionPayload({ model, input, questions = {}, includeResponseFormat = true }) {
    const compactQuestions = {};
    for (const [qId, spec] of Object.entries(questions || {})) {
        if (!spec || typeof spec !== 'object') continue;
        if (spec.type === 'noul') {
            compactQuestions[qId] = {
                type: 'noul',
                instructions: spec.instructions || '',
                true: spec.criteria?.true_description || '',
                false: spec.criteria?.false_description || '',
            };
        } else if (spec.type === 'choice') {
            compactQuestions[qId] = {
                type: 'choice',
                instructions: spec.instructions || '',
                choices: spec.criteria || spec.choices || {},
            };
        } else if (spec.type === 'score') {
            compactQuestions[qId] = {
                type: 'score',
                instructions: spec.instructions || '',
                levels: Array.isArray(spec.criteria) ? spec.criteria : [],
            };
        }
    }

    const qCount = Object.keys(compactQuestions).length;
    const systemPrompt = [
        'You are a strict semantic classifier for a roleplay epistemic engine.',
        'Evaluate every question in QUESTIONS against CONTEXT objectively and return ONLY one valid JSON object (no markdown fences, no commentary).',
        'Output schema: keys MUST match every question ID in QUESTIONS exactly:',
        '- For type="noul": {"noul": <float 0.00 to 1.00 representing probability of true>}',
        '- For type="choice": {"choice": "<exact key from choices>", "confidence": <float 0.00 to 1.00>}',
        '- For type="score": {"score": <integer 0 to levels.length-1>, "confidence": <float 0.00 to 1.00>}',
        'Never omit any question ID. Never output null.',
    ].join('\n');

    const userPrompt = `CONTEXT:\n${String(input || '')}\n\nQUESTIONS:\n${JSON.stringify(compactQuestions)}`;

    const payload = {
        model,
        temperature: 0,
        max_tokens: Math.min(2048, Math.max(384, qCount * 46 + 128)),
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ],
    };
    if (includeResponseFormat) {
        payload.response_format = { type: 'json_object' };
    }
    return payload;
}

function extractJsonObjectFromText(rawText) {
    const text = rawText.replace(/"(?:\\[\s\S]|[^"\\])*"|<(think|thought)>[\s\S]*?<\/\1>/gi,
        (part, tag) => tag ? '' : part).trim();
    const fence = text.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
    const body = fence ? fence[1].trim() : text;
    try {
        const parsed = JSON.parse(body);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        // 兼容正文前后的说明文字，拒绝由数组或损坏的 JSON 包住的对象。
        const wrapper = body.match(/^([^{}\[\]`]*)(\{[\s\S]*\})([^{}\[\]`]*)$/);
        if (fence || !wrapper || !(wrapper[1].trim() || wrapper[3].trim())) return null;
        try {
            return JSON.parse(wrapper[2]);
        } catch {
            return null;
        }
    }
}

function readChatNumber(value) {
    if (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
        value = Number(value);
    }
    return isStrictFiniteNumber(value) ? value : null;
}

function readChatBoolean(value) {
    if (typeof value === 'string') value = value.trim().toLowerCase();
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return null;
}

function firstAnswerField(answer, ...fields) {
    const field = fields.find((key) => Object.hasOwn(answer, key));
    return field === undefined ? undefined : answer[field];
}

/**
 * 将 OpenAI Chat 兼容响应解析并规整为与原生 Decisions API 一致的 rawAnswers 结构
 */
export function parseOpenAIChatAnswers(chatResponse, requestedQuestions = {}) {
    requestedQuestions = requestedQuestions || {};
    const choice0 = Array.isArray(chatResponse?.choices) ? chatResponse.choices[0] : null;
    if (choice0?.finish_reason === 'length' || choice0?.finish_reason === 'content_filter' || choice0?.message?.refusal) return null;
    let rawContent = choice0?.message?.content;
    if (Array.isArray(rawContent)) {
        rawContent = rawContent.map((part) => {
            if (typeof part === 'string') return part;
            return (part?.type == null || part.type === 'text' || part.type === 'output_text') && typeof part?.text === 'string' ? part.text : '';
        }).join('');
    }
    if (typeof rawContent !== 'string' || !rawContent.trim()) return null;

    const parsed = extractJsonObjectFromText(rawContent);
    if (!parsed) return null;
    const wrapped = !Object.hasOwn(requestedQuestions, 'answers') && Object.hasOwn(parsed, 'answers');
    const root = wrapped ? parsed.answers : parsed;
    if (!root || typeof root !== 'object' || Array.isArray(root)) return null;

    const normalized = {};
    for (const [qId, spec] of Object.entries(requestedQuestions)) {
        if (!Object.hasOwn(root, qId)) continue;
        const val = root[qId];
        if (val == null || Array.isArray(val)) continue;
        const record = typeof val === 'object';
        if (spec?.type === 'noul') {
            const input = record ? firstAnswerField(val, 'noul', 'probability', 'prob', 'value', 'answer') : val;
            const bool = readChatBoolean(input);
            const p = bool === null ? readChatNumber(input) : bool ? (record ? 0.92 : 0.95) : (record ? 0.08 : 0.05);
            if (!isProbability(p)) continue;
            const conf = record && Object.hasOwn(val, 'confidence')
                ? readChatNumber(val.confidence) : Number(Math.abs(p * 2 - 1).toFixed(4));
            if (isProbability(conf)) normalized[qId] = { type: 'noul', noul: p, confidence: conf };
        } else if (spec?.type === 'choice' || spec?.type === 'score') {
            const isChoice = spec.type === 'choice';
            const conf = record && Object.hasOwn(val, 'confidence')
                ? readChatNumber(val.confidence) : isChoice ? 0.82 : 0.8;
            if (!isProbability(conf)) continue;
            const allowed = isChoice ? Object.keys(spec.criteria || spec.choices || {}) : [];
            const maxLevel = Array.isArray(spec.criteria) && spec.criteria.length > 0 ? spec.criteria.length - 1 : 4;
            const input = record ? (isChoice ? firstAnswerField(val, 'choice', 'value', 'answer') :
                firstAnswerField(val, 'score', 'level')) : val;
            const choice = typeof input === 'string' ? input.trim() : '';
            const score = isChoice ? null : readChatNumber(input);
            if (isChoice ? !choice || (allowed.length && !allowed.includes(choice)) :
                !Number.isInteger(score) || score < 0 || score > maxLevel) continue;

            let probabilities;
            if (record && Object.hasOwn(val, 'probabilities')) {
                const raw = val.probabilities;
                if (isChoice ? !raw || typeof raw !== 'object' || Array.isArray(raw) : !Array.isArray(raw)) continue;
                if (isChoice) {
                    probabilities = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, readChatNumber(value)]));
                } else {
                    probabilities = raw.map(readChatNumber);
                }
            } else if (isChoice && allowed.length) {
                const rest = allowed.length > 1 ? (1 - conf) / (allowed.length - 1) : 0;
                probabilities = Object.fromEntries(allowed.map((key) =>
                    [key, key === choice ? conf : Number(rest.toFixed(4))]));
            } else if (!isChoice) {
                const rest = maxLevel > 0 ? (1 - conf) / maxLevel : 0;
                probabilities = Array.from({ length: maxLevel + 1 }, (_, index) =>
                    index === score ? conf : Number(rest.toFixed(4)));
            }
            const answer = isChoice ? { type: 'choice', choice } : { type: 'score', score };
            normalized[qId] = { ...answer, confidence: conf, ...(probabilities === undefined ? {} : { probabilities }) };
        }
    }
    return validateAndNormalizeAnswers(normalized, requestedQuestions).answers;
}

/**
 * 从任意 Base URL / OpenAI URL / Decisions URL 推导同源模型列表接口（优先 Gemini /v1beta/models，其次 OpenAI /v1/models）
 */
export function deriveModelsListEndpoints(raw, protocol = 'decisions') {
    const normDec = normalizeDecisionsEndpoint(raw);
    if (!normDec) return [];
    try {
        const u1 = new URL(normDec);
        u1.pathname = u1.pathname.replace(/\/v1beta\/decisions$/i, '/v1beta/models');
        const chat = new URL(normalizeOpenAIChatEndpoint(raw));
        chat.pathname = chat.pathname.replace(/\/chat\/completions$/i, '/models');
        if (protocol === 'openai_chat') return [...new Set([chat.toString(), u1.toString()])];
        if (isOfficialGoogleEndpoint(normDec)) return [u1.toString()];
        return [...new Set([u1.toString(), chat.toString()])];
    } catch {
        return [];
    }
}

/**
 * 解析 Gemini ({ models: [...] }) 或 OpenAI 兼容 ({ data: [...] }) 模型列表，
 * 去重并把支持 Decisions 的模型置顶标星。
 */
export function parseModelsListResponse(payload) {
    const map = new Map();
    const pushItem = (rawId, isDecisionFlag = false, displayName = '') => {
        if (typeof rawId !== 'string') return;
        const cleaned = rawId.trim();
        if (!cleaned) return;
        const isDecision = Boolean(isDecisionFlag || /decision/i.test(cleaned));
        const existing = map.get(cleaned);
        if (!existing) {
            map.set(cleaned, {
                id: cleaned,
                isDecision,
                displayName: (typeof displayName === 'string' && displayName.trim()) || cleaned,
            });
        } else if (isDecision && !existing.isDecision) {
            existing.isDecision = true;
        }
    };

    if (Array.isArray(payload?.models)) {
        for (const m of payload.models) {
            if (!m || typeof m !== 'object') continue;
            const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
            const isDec = methods.some((method) => typeof method === 'string' && /decision/i.test(method));
            pushItem(typeof m.name === 'string' ? m.name.replace(/^models\//i, '') : m.id, isDec, m.displayName || m.name || m.id);
        }
    }
    if (Array.isArray(payload?.data)) {
        for (const m of payload.data) {
            if (typeof m === 'string') pushItem(m, false, m);
            else if (m && typeof m === 'object') {
                const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
                const isDec = methods.some((method) => typeof method === 'string' && /decision/i.test(method));
                const id = typeof m.id === 'string' && m.id.trim() ? m.id : m.name;
                pushItem(id, isDec, m.displayName || id);
            }
        }
    }

    const models = [...map.values()].sort((a, b) => {
        if (a.isDecision !== b.isDecision) return a.isDecision ? -1 : 1;
        return a.id.localeCompare(b.id);
    });
    const decisionModels = models.filter((m) => m.isDecision);
    return { models, decisionModels };
}

export function isOfficialGoogleEndpoint(urlStr) {
    try {
        const h = new URL(String(urlStr || '').trim()).hostname.toLowerCase();
        return h.replace(/\.$/, '') === 'generativelanguage.googleapis.com';
    } catch {
        return false;
    }
}

export function parseApiKeys(raw) {
    return String(raw || '')
        .split(/[\r\n,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
}

export function parseCustomHeaders(rawJson) {
    const text = String(rawJson || '').trim();
    if (!text) return {};
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const safe = {};
        for (const [k, v] of Object.entries(parsed)) {
            const key = String(k).trim();
            if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) continue;
            safe[key] = String(v ?? '').replace(/[\r\n]/g, ' ');
        }
        return safe;
    } catch {
        return {};
    }
}

function isStrictFiniteNumber(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

function isProbability(value) {
    return isStrictFiniteNumber(value) && value >= 0 && value <= 1;
}

/**
 * 严格校验并规范化单题回答：
 * - 拒绝 null / "" / NaN / 越界值，杜绝 Number(null) === 0 (P1-I / R39)
 */
export function validateAndNormalizeAnswers(rawAnswers, requestedQuestions = {}) {
    const validAnswers = {};
    const expectedIds = Object.keys(requestedQuestions);
    const missingIds = [];
    const invalidIds = [];

    if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
        return {
            ok: false,
            answers: {},
            expectedCount: expectedIds.length,
            validCount: 0,
            coverageRate: 0,
            missingIds: expectedIds,
            invalidIds: [],
        };
    }

    for (const qId of expectedIds) {
        const spec = requestedQuestions[qId];
        const ans = rawAnswers[qId];
        if (!Object.hasOwn(rawAnswers, qId) || ans == null) {
            missingIds.push(qId);
            continue;
        }
        if (typeof ans !== 'object' || Array.isArray(ans)) {
            invalidIds.push(qId);
            continue;
        }

        if (spec?.type === 'noul') {
            if (!isStrictFiniteNumber(ans.noul) || ans.noul < 0 || ans.noul > 1) {
                invalidIds.push(qId);
                continue;
            }
            const conf = isProbability(ans.confidence)
                ? ans.confidence
                : Number(Math.abs(ans.noul * 2 - 1).toFixed(4));
            validAnswers[qId] = { ...ans, noul: ans.noul, confidence: conf };
        } else if (spec?.type === 'choice') {
            const criteriaMap = spec.criteria && typeof spec.criteria === 'object' ? spec.criteria : spec.choices;
            const allowedChoices = criteriaMap && typeof criteriaMap === 'object' ? Object.keys(criteriaMap) : [];
            if (typeof ans.choice !== 'string' || !ans.choice || (allowedChoices.length > 0 && !allowedChoices.includes(ans.choice))) {
                invalidIds.push(qId);
                continue;
            }

            let derivedConf = null;
            const probs = ans.probabilities;
            if (probs != null && (typeof probs !== 'object' || Array.isArray(probs) ||
                !Object.entries(probs).every(([key, value]) =>
                    (allowedChoices.length === 0 || allowedChoices.includes(key)) && isProbability(value)))) {
                invalidIds.push(qId);
                continue;
            }
            if (isProbability(ans.confidence)) {
                derivedConf = ans.confidence;
            } else if (probs && Object.hasOwn(probs, ans.choice) && isProbability(probs[ans.choice])) {
                derivedConf = probs[ans.choice];
            }
            if (derivedConf === null) {
                invalidIds.push(qId);
                continue;
            }

            validAnswers[qId] = { ...ans, choice: ans.choice, confidence: derivedConf };
        } else if (spec?.type === 'score') {
            const levelCount = Array.isArray(spec.criteria) && spec.criteria.length > 0 ? spec.criteria.length : null;
            const maxLevel = levelCount === null ? 254 : levelCount - 1;
            if (!isStrictFiniteNumber(ans.score) || ans.score < 0 || ans.score > maxLevel) {
                invalidIds.push(qId);
                continue;
            }
            // 原生评分返回小数期望值及 0 起始的索引映射，兼容答卷使用稠密数组。
            const rawProbs = ans.probabilities;
            let probs = rawProbs;
            if (rawProbs && typeof rawProbs === 'object' && !Array.isArray(rawProbs)) {
                const keys = Object.keys(rawProbs);
                if (keys.length <= maxLevel + 1 && keys.every((key, index) => key === String(index))) {
                    probs = keys.map((key) => rawProbs[key]);
                }
            }
            if ((!Number.isInteger(ans.score) && probs == null) ||
                (probs != null && (!Array.isArray(probs) || probs.length <= ans.score || probs.length > maxLevel + 1 ||
                    (levelCount !== null && probs.length !== levelCount) || !Array.from(probs).every(isProbability)))) {
                invalidIds.push(qId);
                continue;
            }
            const conf = isProbability(ans.confidence) ? ans.confidence : 0.7;
            validAnswers[qId] = { ...ans, score: ans.score, probabilities: probs, confidence: conf };
        } else {
            validAnswers[qId] = ans;
        }
    }

    const validCount = Object.keys(validAnswers).length;
    const expectedCount = expectedIds.length;
    const coverageRate = expectedCount > 0 ? validCount / expectedCount : 1;

    return {
        ok: expectedCount === 0 || validCount > 0,
        answers: validAnswers,
        expectedCount,
        validCount,
        coverageRate,
        missingIds,
        invalidIds,
    };
}

const DECISION_RESPONSE_LIMIT = 1024 * 1024;
const MODEL_LIST_RESPONSE_LIMIT = 2 * 1024 * 1024;
const MODEL_LIST_TOTAL_LIMIT = 8 * 1024 * 1024;

async function readBoundedResponse(response, signal, maxBytes) {
    const tooLarge = () => Object.assign(new Error('响应超过大小限制'), { code: 'response_too_large' });
    signal.throwIfAborted();
    if (Number(response.headers?.get?.('content-length')) > maxBytes) {
        void response.body?.cancel?.().catch(() => {});
        throw tooLarge();
    }
    const reader = response.body?.getReader?.();
    if (!reader) {
        const text = await response.text();
        signal.throwIfAborted();
        const bytes = new TextEncoder().encode(text).byteLength;
        if (bytes > maxBytes) throw tooLarge();
        return { text, bytes };
    }

    const decoder = new TextDecoder();
    const chunks = [];
    let bytes = 0;
    const stop = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    try {
        for (;;) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > maxBytes) {
                stop();
                throw tooLarge();
            }
            chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
        return { text: chunks.join(''), bytes };
    } finally {
        signal.removeEventListener('abort', stop);
        reader.releaseLock();
    }
}

export function createDecisionsClient(options = {}) {
    const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    const getHostHeaders = options.getHostHeaders ?? (() => {
        try {
            const ctx = globalThis.SillyTavern?.getContext?.();
            if (ctx && typeof ctx.getRequestHeaders === 'function') {
                return ctx.getRequestHeaders() || {};
            }
        } catch {
            // ignore
        }
        return {};
    });

    const keyCooldownUntil = new Map();
    const safetyBlockedUntil = new Map();
    let proxyUnavailableInSession = false;

    function hostLikelyHasLocalProxy() {
        const hostWin = options.win ?? globalThis;
        const platform = detectHostPlatform(hostWin);
        // TauriTavern 与 咕咕酒馆 (GuGu Universe) 原生提供同源 /proxy/<encodedUrl> 转发；
        // 原版 SillyTavern 默认没有通用 /proxy/ 路由，优先直连省去一次无意义的 404 探测！
        return platform === 'tauritavern' || platform === 'gugu';
    }
    // 按 endpointOrigin + purpose 隔离熔断器（实验室测试绝不污染主聊天健康状态）
    const breakers = new Map();
    let rrCursor = 0;

    const metrics = {
        totalCalls: 0,
        successCalls: 0,
        failedCalls: 0,
        abortedCalls: 0,
        timeoutCalls: 0,
        blockedCalls: 0,
        lastLatencyMs: 0,
        lastInputTokens: 0,
        lastCoverageRate: 1,
        lastError: '',
        lastErrorType: '',
        lastRoute: '',
        lastModel: '',
    };

    function getBreaker(bucketKey) {
        if (!breakers.has(bucketKey)) {
            breakers.set(bucketKey, { consecutiveErrors: 0, openUntil: 0 });
        }
        return breakers.get(bucketKey);
    }

    function pruneCooldowns(now = Date.now()) {
        for (const [k, until] of keyCooldownUntil.entries()) {
            if (until <= now) keyCooldownUntil.delete(k);
        }
        for (const [k, until] of safetyBlockedUntil.entries()) {
            if (until <= now) safetyBlockedUntil.delete(k);
        }
    }

    function pickKey(keys, origin) {
        const now = Date.now();
        pruneCooldowns(now);
        if (!keys.length) return keyCooldownUntil.has(`${origin}::${shortHash('')}`) ? null : '';
        for (let i = 0; i < keys.length; i++) {
            const idx = (rrCursor + i) % keys.length;
            const k = keys[idx];
            const kHash = `${origin}::${shortHash(k)}`;
            const until = keyCooldownUntil.get(kHash) || 0;
            if (until <= now) {
                rrCursor = (idx + 1) % keys.length;
                return k;
            }
        }
        return null;
    }

    function markKeyCooldown(key, ms, origin) {
        keyCooldownUntil.set(`${origin}::${shortHash(key)}`, Date.now() + ms);
    }

    function buildAttemptPlan(endpoint, proxyMode, apiKey, customHeaders, protocol = 'decisions') {
        const remoteHeaders = {
            'Content-Type': 'application/json',
            ...customHeaders,
        };
        if (apiKey) {
            const officialGoogle = isOfficialGoogleEndpoint(endpoint);
            const hasHeader = (name) => Object.keys(remoteHeaders).some((key) => key.toLowerCase() === name);
            if (protocol === 'decisions' && !hasHeader('x-goog-api-key')) remoteHeaders['x-goog-api-key'] = apiKey;
            if ((protocol === 'openai_chat' || !officialGoogle) && !hasHeader('authorization')) {
                remoteHeaders.Authorization = `Bearer ${apiKey}`;
            }
        }

        const directAttempt = { route: 'direct', url: endpoint, headers: remoteHeaders };

        // 走 TT 原生 /proxy/ 时，仅提取必要的宿主 CSRF 头，不把杂项头全量塞给远端 (P1-11)
        const hostRaw = getHostHeaders();
        const proxyHostHeaders = {};
        for (const [hk, hv] of Object.entries(hostRaw)) {
            if (/^(x-csrf-token|csrf-token)$/i.test(hk)) {
                proxyHostHeaders[hk] = hv;
            }
        }
        const proxyHeaders = { ...proxyHostHeaders, ...remoteHeaders };
        const proxyAttempt = {
            route: 'tt-proxy',
            url: `/proxy/${encodeURIComponent(endpoint)}`,
            headers: proxyHeaders,
        };

        if (proxyMode === 'direct') return [directAttempt];
        if (proxyMode === 'proxy') return [proxyAttempt];
        if (isLocalEndpoint(endpoint)) return [directAttempt];
        if (proxyUnavailableInSession || !hostLikelyHasLocalProxy()) {
            return [directAttempt, proxyAttempt];
        }
        return [proxyAttempt, directAttempt];
    }

    function parseRetryAfterMs(res) {
        try {
            const ra = res.headers?.get?.('retry-after');
            if (!ra) return 0;
            const secs = Number(ra);
            if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 120000);
            const dateMs = Date.parse(ra) - Date.now();
            if (Number.isFinite(dateMs) && dateMs > 0) return Math.min(dateMs, 120000);
        } catch {
            // ignore
        }
        return 0;
    }

    function isLikelySafetyBlock(status, rawText) {
        if (status !== 400 && status !== 403 && status !== 422) return false;
        return /\b(?:SAFETY|PROHIBITED_CONTENT|HARM_CATEGORY(?:_[A-Z_]+)?|CONTENT_FILTER|CONTENT_POLICY_VIOLATION)\b/i.test(String(rawText || ''));
    }

    function resetBreaker(bucketKey = null) {
        if (bucketKey) {
            breakers.delete(bucketKey);
        } else {
            breakers.clear();
        }
        safetyBlockedUntil.clear();
        metrics.lastError = '';
        metrics.lastErrorType = '';
    }

    function clearSecretState() {
        keyCooldownUntil.clear();
    }

    async function decide({
        input,
        questions,
        settings,
        apiKeysOverride = undefined,
        modelOverride = '',
        purpose = 'pregen',
        chatId = 'global',
        signal = null,
        bypassBreaker = false,
    }) {
        const selectedModel = String(modelOverride || settings?.model || 'gemini-decision-1').trim() || 'gemini-decision-1';
        const { protocol, endpoint } = resolveActualRequestTarget(settings?.endpoint, selectedModel, settings?.apiProtocol || 'auto');
        if (!endpoint) {
            return { ok: false, errorType: 'invalid_endpoint', error: '未配置有效的 API 端点地址' };
        }

        const keys = parseApiKeys(apiKeysOverride !== undefined ? apiKeysOverride : settings?.apiKeys);
        if (keys.length === 0 && !isLocalEndpoint(endpoint)) {
            return { ok: false, errorType: 'missing_api_key', error: '未配置 API Key，已阻止向公网端点发送请求' };
        }

        const now = Date.now();
        pruneCooldowns(now);

        const origin = getOriginSafe(endpoint) || 'unknown';
        const { pathname } = new URL(endpoint);
        const bucketKey = `${origin}::${pathname}::${protocol}::${purpose}`;
        const br = getBreaker(bucketKey);

        if (!bypassBreaker && purpose !== 'lab' && br.openUntil > now) {
            return {
                ok: false,
                errorType: 'breaker_open',
                error: `服务熔断保护中（剩余 ${Math.ceil((br.openUntil - now) / 1000)}s）`,
            };
        }

        const chatCooldown = safetyBlockedUntil.get(chatId) || 0;
        if (!bypassBreaker && purpose !== 'lab' && chatCooldown > now) {
            return {
                ok: false,
                errorType: 'safety_cooldown',
                error: `当前对话处于内容过滤冷却期（剩余 ${Math.ceil((chatCooldown - now) / 1000)}s）`,
            };
        }

        if (signal?.aborted) {
            metrics.abortedCalls += 1;
            return { ok: false, errorType: 'aborted', error: '请求在发送前已取消' };
        }

        const customHeaders = parseCustomHeaders(settings?.customHeadersJson);
        const baseTimeoutMs = Math.min(90000, Math.max(1500, Number(settings?.timeoutMs) || 12000));
        // OpenAI Chat 兼容模式需要生成 JSON 输出，自动确保足够超时窗口（但尊重短超时单测设置）
        const timeoutMs = protocol === 'openai_chat' && baseTimeoutMs >= 6000 ? Math.max(baseTimeoutMs, 18000) : baseTimeoutMs;
        // 远端偶发慢节点超时时自动重试一次（仅在长超时 >= 6000ms 且未主动取消时触发）
        const maxTimeoutRetries = timeoutMs >= 6000 ? 1 : 0;

        let includeResponseFormat = true;
        let apiKey = pickKey(keys, origin);
        if (apiKey === null) return { ok: false, errorType: 'key_cooldown', error: '所有已配置凭据均处于冷却期' };
        const makePayload = () =>
            protocol === 'openai_chat'
                ? buildOpenAIChatDecisionPayload({ model: selectedModel, input, questions, includeResponseFormat })
                : { model: selectedModel, input: String(input || ''), questions };

        metrics.totalCalls += 1;
        metrics.lastModel = selectedModel;
        const t0 = Date.now();
        const reportSafetyBlock = () => {
            if (purpose !== 'lab') safetyBlockedUntil.set(chatId, Date.now() + 30000);
            metrics.blockedCalls += 1;
            metrics.lastError = '内容触发安全过滤，本轮跳过';
            metrics.lastErrorType = 'safety_blocked';
            return { ok: false, errorType: 'safety_blocked', error: '内容触发安全过滤，本轮已自动跳过' };
        };
        let lastErrMsg = '未知错误';
        let lastErrType = 'network_error';

        for (let retryRound = 0; retryRound <= maxTimeoutRetries; retryRound++) {
            const attempts = buildAttemptPlan(endpoint, settings?.proxyMode || 'auto', apiKey, customHeaders, protocol);
            // preGen 热路径第二次重试封顶 8s（OpenAI Chat 放宽至 15s），避免最坏等待过久
            const roundTimeoutMs =
                retryRound > 0 && purpose === 'pregen' ? Math.min(timeoutMs, protocol === 'openai_chat' ? 15000 : 8000) : timeoutMs;
            let shouldRetryTimeout = false;
            let shouldRetryNoJsonFormat = false;

            for (const attempt of attempts) {
                const localAbort = new AbortController();
                let timedOut = false;
                let callerAborted = false;

                const onExternalAbort = () => {
                    callerAborted = true;
                    localAbort.abort();
                };
                if (signal) {
                    if (signal.aborted) {
                        metrics.abortedCalls += 1;
                        return { ok: false, errorType: 'aborted', error: '请求已取消' };
                    }
                    signal.addEventListener('abort', onExternalAbort, { once: true });
                }

                const timer = setTimeout(() => {
                    timedOut = true;
                    localAbort.abort();
                }, roundTimeoutMs);

                try {
                    const res = await fetchImpl(attempt.url, {
                        method: 'POST',
                        headers: attempt.headers,
                        body: JSON.stringify(makePayload()),
                        signal: localAbort.signal,
                        redirect: 'error',
                    });

                    localAbort.signal.throwIfAborted();
                    if (res.status === 429) {
                        const retryMs = parseRetryAfterMs(res) || 60000;
                        if (purpose !== 'lab') markKeyCooldown(apiKey, retryMs, origin);
                        void res.body?.cancel?.().catch(() => {});
                        lastErrType = 'rate_limited';
                        lastErrMsg = `429 限流（冷却 ${Math.ceil(retryMs / 1000)}s）`;
                        break;
                    }
                    const { text: rawText } = await readBoundedResponse(res, localAbort.signal, DECISION_RESPONSE_LIMIT);
                    const latencyMs = Date.now() - t0;

                    if (res.ok) {
                        let data = null;
                        try {
                            data = JSON.parse(rawText);
                        } catch {
                            data = null;
                        }

                        // 若同源 /proxy/ 被前端 SPA 路由兜底返回了 200 HTML 首页，立刻标记代理不可用并回退到直连！
                        const isHtml = /text\/html/i.test(res.headers?.get?.('content-type') || '') || /^\s*<(?:!doctype\s+html|html\b)/i.test(rawText);
                        if (isHtml && attempt.route === 'tt-proxy' && attempts.length > 1) {
                            proxyUnavailableInSession = true;
                            lastErrMsg = '宿主 /proxy/ 返回非 JSON（疑似无此路由），自动回退直连';
                            continue;
                        }

                        if (!data || typeof data !== 'object' || Array.isArray(data)) {
                            lastErrType = !rawText.trim() ? 'empty_response' : isHtml ? 'non_json_response' : 'invalid_response';
                            lastErrMsg = !rawText.trim() ? '上游响应为空' : isHtml ? '上游返回 HTML 而非 JSON' : '响应缺少有效 JSON 对象';
                            break;
                        }
                        if (data?.choices?.[0]?.finish_reason === 'content_filter' || data?.promptFeedback?.blockReason ||
                            (data?.error && isLikelySafetyBlock(400, JSON.stringify(data.error)))) {
                            return reportSafetyBlock();
                        }
                        if (data?.error) {
                            lastErrType = 'upstream_error';
                            lastErrMsg = '上游返回错误对象';
                            break;
                        }
                        if (protocol === 'openai_chat' && (!Array.isArray(data?.choices) || !data.choices[0] ||
                            data.choices[0].finish_reason === 'length')) {
                            lastErrType = 'invalid_response';
                            lastErrMsg = data?.choices?.[0]?.finish_reason === 'length'
                                ? 'OpenAI 兼容模型达到输出长度上限，答卷已截断'
                                : 'OpenAI 兼容模型未返回候选答卷（choices 为空）';
                            break;
                        }
                        const rawAnswers =
                            protocol === 'openai_chat' ? parseOpenAIChatAnswers(data, questions) : data?.answers;
                        const validated = validateAndNormalizeAnswers(rawAnswers, questions);
                        if (!validated.ok || (protocol === 'openai_chat' && validated.validCount !== validated.expectedCount)) {
                            lastErrType = 'invalid_response';
                            lastErrMsg =
                                protocol === 'openai_chat'
                                    ? `OpenAI 兼容模型未按要求返回完整 JSON 答卷（${validated.validCount}/${validated.expectedCount}）`
                                    : `响应缺少有效答卷（${validated.validCount}/${validated.expectedCount}）`;
                            break;
                        }

                        const inputTokens = Number(data?.usage?.total_input_tokens ?? data?.usage?.prompt_tokens ?? 0);
                        const totalTokens = Number(data?.usage?.total_tokens ?? inputTokens);

                        if (purpose !== 'lab') {
                            br.consecutiveErrors = 0;
                            br.openUntil = 0;
                        }
                        metrics.successCalls += 1;
                        metrics.lastLatencyMs = latencyMs;
                        metrics.lastInputTokens = inputTokens;
                        metrics.lastCoverageRate = validated.coverageRate;
                        metrics.lastRoute = attempt.route;
                        metrics.lastError = '';
                        metrics.lastErrorType = '';

                        return {
                            ok: true,
                            protocol,
                            route: attempt.route,
                            model: selectedModel,
                            latencyMs,
                            answers: validated.answers,
                            coverageRate: validated.coverageRate,
                            validCount: validated.validCount,
                            expectedCount: validated.expectedCount,
                            missingIds: validated.missingIds,
                            invalidIds: validated.invalidIds,
                            usage: {
                                ...(data?.usage || {}),
                                total_input_tokens: inputTokens,
                                total_tokens: totalTokens,
                            },
                            raw: data,
                        };
                    }

                    // 部分 OpenAI 兼容网关不支持 response_format: json_object（返回 400/422）：自动去掉后无感重试一次！
                    if (
                        protocol === 'openai_chat' &&
                        includeResponseFormat &&
                        (res.status === 400 || res.status === 422) &&
                        /response_format|json_object/i.test(rawText)
                    ) {
                        includeResponseFormat = false;
                        shouldRetryNoJsonFormat = true;
                        break;
                    }

                    if (isLikelySafetyBlock(res.status, rawText)) return reportSafetyBlock();
                    if (res.status === 401 || res.status === 403) {
                        if (purpose !== 'lab') markKeyCooldown(apiKey, 60000, origin);
                        lastErrType = 'auth_error';
                        lastErrMsg = `HTTP ${res.status} 认证失败，请检查 API Key 或网关权限`;
                        break;
                    }

                    if (
                        attempt.route === 'tt-proxy' &&
                        (res.status === 404 || res.status === 405 || res.status === 501 || res.status === 502) &&
                        attempts.length > 1
                    ) {
                        if (res.status === 404 || res.status === 405 || res.status === 501) {
                            proxyUnavailableInSession = true;
                        }
                        lastErrMsg = `宿主 /proxy/ 不可用 (HTTP ${res.status})，尝试直连回退`;
                        continue;
                    }

                    lastErrType = 'http_error';
                    lastErrMsg = `上游返回 HTTP ${res.status}`;
                    break;
                } catch (err) {
                    if (callerAborted || signal?.aborted || (!timedOut && err?.name === 'AbortError')) {
                        metrics.abortedCalls += 1;
                        metrics.lastErrorType = 'aborted';
                        return { ok: false, errorType: 'aborted', error: '请求已主动取消' };
                    }
                    if (timedOut) {
                        lastErrType = 'timeout';
                        lastErrMsg = `请求超时 (>${roundTimeoutMs}ms)`;
                        if (retryRound < maxTimeoutRetries) {
                            shouldRetryTimeout = true;
                        } else {
                            metrics.timeoutCalls += 1;
                        }
                        break;
                    }
                    if (err?.code === 'response_too_large') {
                        lastErrType = err.code;
                        lastErrMsg = err.message;
                        break;
                    }
                    lastErrType = 'network_error';
                    lastErrMsg = '网络请求或响应体读取失败';
                    if (attempts.length > 1 && attempt !== attempts[attempts.length - 1]) {
                        continue;
                    }
                    break;
                } finally {
                    clearTimeout(timer);
                    if (signal) signal.removeEventListener('abort', onExternalAbort);
                }
            }

            if (shouldRetryNoJsonFormat) {
                retryRound -= 1;
                continue;
            }
            if (!shouldRetryTimeout) break;
            apiKey = pickKey(keys, origin) ?? apiKey;
        }

        if (purpose !== 'lab') {
            br.consecutiveErrors += 1;
            if (br.consecutiveErrors >= 3) {
                br.openUntil = Date.now() + 60000;
            }
        }
        metrics.failedCalls += 1;
        metrics.lastError = lastErrMsg;
        metrics.lastErrorType = lastErrType;
        return { ok: false, errorType: lastErrType, error: lastErrMsg };
    }

    /**
     * 拉取远端可用模型列表（自动探测 Gemini /v1beta/models 与 OpenAI 兼容 /v1/models）
     */
    async function listModels({ settings, apiKeysOverride = undefined, signal = null } = {}) {
        const failure = (errorType, error) => ({ ok: false, models: [], decisionModels: [], errorType, error });
        const cancelled = () => failure('aborted', '已取消拉取');
        if (signal?.aborted) return cancelled();
        const rawEp = String(settings?.endpoint || '').trim();
        const protocol = resolveEffectiveProtocol(rawEp, settings?.model, settings?.apiProtocol);
        const candidateUrls = deriveModelsListEndpoints(rawEp, protocol);
        if (candidateUrls.length === 0) {
            return failure('invalid_endpoint', '请先填写有效的 API 地址（如 https://域名/v1 或 https://域名）');
        }
        const keys = parseApiKeys(apiKeysOverride ?? settings?.apiKeys);
        const origin = getOriginSafe(candidateUrls[0]);
        const apiKey = pickKey(keys, origin);
        if (apiKey === null) return failure('key_cooldown', '所有已配置凭据均处于冷却期');
        const customHeaders = parseCustomHeaders(settings?.customHeadersJson);
        const timeoutMs = Math.max(4000, Math.min(20000, Number(settings?.timeoutMs) || 12000));
        const t0 = Date.now();
        let lastErr = failure('invalid_models_list', '未获取到模型列表');

        for (const modelUrl of candidateUrls) {
            const listProtocol = /\/v1beta\/models$/i.test(new URL(modelUrl).pathname) ? 'decisions' : 'openai_chat';
            const attempts = buildAttemptPlan(modelUrl, settings?.proxyMode || 'auto', apiKey, customHeaders, listProtocol);
            for (const attempt of attempts) {
                const localAbort = new AbortController();
                const onExtAbort = () => localAbort.abort();
                if (signal) {
                    if (signal.aborted) return cancelled();
                    signal.addEventListener('abort', onExtAbort, { once: true });
                }
                const timer = setTimeout(() => localAbort.abort(), timeoutMs);
                let paginationStarted = false;
                try {
                    const headers = { ...attempt.headers };
                    delete headers['Content-Type'];
                    const res = await fetchImpl(attempt.url, {
                        method: 'GET',
                        headers,
                        signal: localAbort.signal,
                        redirect: 'error',
                    });
                    localAbort.signal.throwIfAborted();
                    if (res.status === 429) {
                        const retryMs = parseRetryAfterMs(res) || 60000;
                        markKeyCooldown(apiKey, retryMs, origin);
                        void res.body?.cancel?.().catch(() => {});
                        return failure('rate_limited', `429 限流（冷却 ${Math.ceil(retryMs / 1000)}s）`);
                    }
                    const { text: rawText, bytes } = await readBoundedResponse(res, localAbort.signal, MODEL_LIST_RESPONSE_LIMIT);
                    let remainingBytes = MODEL_LIST_TOTAL_LIMIT - bytes;
                    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();

                    if (attempt.route === 'tt-proxy' && (res.status === 404 || res.status === 405 || res.status === 501 || res.status === 502 || (res.ok && (ct.includes('text/html') || /^\s*<!doctype\s+html/i.test(rawText))))) {
                        if (res.status !== 502) proxyUnavailableInSession = true;
                        if (attempts.length > 1) continue;
                    }

                    if (!res.ok) {
                        lastErr = failure('http_error', `上游返回 HTTP ${res.status}`);
                        break;
                    }

                    let parsed = null;
                    try {
                        parsed = JSON.parse(rawText);
                    } catch {
                        lastErr = rawText.trim() ? failure('non_json_response', '响应不是有效 JSON') : failure('empty_response', '上游响应为空');
                        break;
                    }

                    if (parsed?.error) {
                        lastErr = failure('upstream_error', '上游返回错误对象');
                        break;
                    }
                    if (Array.isArray(parsed?.models) && parsed.nextPageToken != null && parsed.nextPageToken !== '') {
                        paginationStarted = true;
                        const seenTokens = new Set();
                        const allModels = [...parsed.models];
                        let pageToken = parsed.nextPageToken;
                        while (pageToken != null && pageToken !== '') {
                            if (typeof pageToken !== 'string' || pageToken.length > 4096 || seenTokens.has(pageToken) || seenTokens.size >= 99) {
                                throw new Error('invalid_model_pagination');
                            }
                            seenTokens.add(pageToken);
                            const pageUrl = new URL(modelUrl);
                            pageUrl.searchParams.set('pageToken', pageToken);
                            const nextUrl = attempt.route === 'direct' ? pageUrl.toString() : `/proxy/${encodeURIComponent(pageUrl)}`;
                            const pageResponse = await fetchImpl(nextUrl, { method: 'GET', headers, signal: localAbort.signal, redirect: 'error' });
                            const body = await readBoundedResponse(pageResponse, localAbort.signal, Math.min(MODEL_LIST_RESPONSE_LIMIT, remainingBytes));
                            remainingBytes -= body.bytes;
                            const page = JSON.parse(body.text);
                            if (!pageResponse.ok || page?.error || !Array.isArray(page?.models)) {
                                throw new Error('invalid_model_pagination');
                            }
                            for (const model of page.models) allModels.push(model);
                            pageToken = page.nextPageToken;
                        }
                        parsed = { models: allModels, data: parsed.data };
                    }
                    const { models, decisionModels } = parseModelsListResponse(parsed);
                    if (models.length > 0) {
                        return {
                            ok: true,
                            models,
                            decisionModels,
                            sourceUrl: new URL(modelUrl).origin + new URL(modelUrl).pathname,
                            resolvedEndpoint: resolveActualRequestTarget(rawEp, settings?.model, protocol).endpoint,
                            route: attempt.route,
                            latencyMs: Date.now() - t0,
                        };
                    }
                    lastErr = Array.isArray(parsed?.models) || Array.isArray(parsed?.data)
                        ? failure('empty_models_list', '远端未返回有效的模型条目')
                        : failure('invalid_models_list', '模型列表响应缺少 models 或 data 数组');
                    break;
                } catch (err) {
                    if (signal?.aborted || (!localAbort.signal.aborted && err?.name === 'AbortError')) return cancelled();
                    if (err?.code === 'response_too_large') return failure(err.code, err.message);
                    lastErr = localAbort.signal.aborted ? failure('timeout', '拉取模型超时') :
                        paginationStarted ? failure('invalid_model_pagination', '模型列表分页响应无效或超过 100 页') :
                            failure('network_error', '网络请求或响应体读取失败');
                    if (paginationStarted) return { ...lastErr, latencyMs: Date.now() - t0 };
                    if (attempts.length > 1 && attempt !== attempts[attempts.length - 1]) continue;
                } finally {
                    clearTimeout(timer);
                    if (signal) signal.removeEventListener('abort', onExtAbort);
                }
            }
        }

        return { ...lastErr, latencyMs: Date.now() - t0 };
    }

    return {
        decide,
        listModels,
        resetBreaker,
        clearSecretState,
        getMetrics: () => {
            const anyOpen = [...breakers.values()].some((b) => b.openUntil > Date.now());
            const maxConsec = [...breakers.values()].reduce((m, b) => Math.max(m, b.consecutiveErrors), 0);
            return {
                ...metrics,
                breakerOpen: anyOpen,
                consecutiveErrors: maxConsec,
            };
        },
    };
}
