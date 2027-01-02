/**
 * Veil-TT Multi-Scene Context Framer & Event Parser
 *
 * 根因修复：
 *  - P1-C：先剥离 <thinking>/<erii_draft>/<UpdateVariable> 等噪声祖先块，再抽取合法正文里的 <meanwhile>；
 *  - P1-A (R36)：修复 limit===1 除零 NaN 蒸发两句 <meanwhile>；hasMeanwhile 从原文独立透传；
 *  - P1-D (R22)：带引号栈的状态机拆分同句混合对白与内心独白，不切引号内部，支持 dialogue->inner->dialogue；
 *  - P1-P：MVU 白名单改为精确键名 + 敏感路径黑名单，绝不做子串匹配；
 *  - P2-12：显式判断 targetIndex == null，避免 Number(null)===0 错取首条。
 */

const STRIP_BLOCKS_RE = [
    /<UpdateVariable>[\s\S]*?<\/UpdateVariable>/gi,
    /<JSONPatch>[\s\S]*?<\/JSONPatch>/gi,
    /<StatusPlaceHolderImpl\s*\/?>/gi,
    /<([a-z0-9_-]*(?:thinking|thought|cot|reasoning|analysis|draft|plan|memo|theater|whisper|options|choices|choice|branches|disclaimer|scene_card|summary|memory|status_block|stat_bar|hub|record|bbs_items|active_tweaks))\b[^>]*>[\s\S]*?<\/\1>/gi,
    /<details\b[^>]*>[\s\S]*?<\/details>/gi,
    /<style[\s\S]*?<\/style>/gi,
    /<script[\s\S]*?<\/script>/gi,
    /<!--[\s\S]*?-->/g,
];
const HIDDEN_TAG_NAME_RE = /^(?:updatevariable|jsonpatch|details|style|script|[a-z0-9_-]*(?:thinking|thought|cot|reasoning|analysis|draft|plan|memo|theater|whisper|options|choices|choice|branches|disclaimer|scene_card|summary|memory|status_block|stat_bar|hub|record|bbs_items|active_tweaks))$/i;
const TAG_OR_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][a-z0-9_-]*)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi;

const CONTENT_CONTAINER_RE = /<(?:content|maintext|narrative)\b[^>]*>([\s\S]*?)<\/(?:content|maintext|narrative)>/gi;
const STORY_EXTRACT_RE = /<(?:story)\b[^>]*>([\s\S]*?)<\/(?:story)>/gi;
const MEANWHILE_EXTRACT_RE = /<(meanwhile|parallel_world|parallel_scene)\b[^>]*>([\s\S]*?)<\/\1>/gi;
const MEANWHILE_TAGS = new Set(['meanwhile', 'parallel_world', 'parallel_scene']);
const OOC_LINE_RE = /^\s*(?:\(\s*OOC|\[\s*OOC|（\s*OOC|\/\/\s*OOC|OOC\s*[:：])/i;
const TIME_HEADER_VALUE = String.raw`(?:\d{1,2}[:：]\d{2}(?:[:：]\d{2})?|\d{1,2}点(?:半|\d{1,2}分)?|凌晨|黎明|清晨|上午|正午|中午|午后|下午|傍晚|黄昏|午夜|深夜|[子丑寅卯辰巳午未申酉戌亥]时)`;
const PLACE_HEADER = String.raw`(?:地点|场景)[:：]\s*[\p{L}\p{N}· ]{1,24}`;
const HEADER_LINE_RE = new RegExp(String.raw`^\s*[\s#*=\-—·◆●✿★■【\[]*(?:${[
    '与此同时',
    String.raw`公元?\d{4}年(?:\d{1,2}月(?:\d{1,2}日)?)?(?:\s*[|｜]\s*[\p{L}\p{N}· ]{1,28})?`,
    String.raw`第[一二三四五六七八九十百0-9]+[卷章幕节回]|Chapter\s+\d+`,
    String.raw`时间[:：]\s*${TIME_HEADER_VALUE}(?:\s*[|｜]\s*${PLACE_HEADER})?`,
    PLACE_HEADER,
    String.raw`[\p{Script=Han}]{2,6}·[\p{Script=Han}·]{2,14}`,
].join('|')})[\s*=\-—◆●✿★■】\].。]*$`, 'iu');
const HEADER_NARRATION_RE = /(?:然后|随后|接着|突然|忽然|说道|说完|走进|走出|推开|站起|\b(?:then|said|walked|opened)\b)/iu;

function isDecorativeHeader(text) {
    return HEADER_LINE_RE.test(text) && !HEADER_NARRATION_RE.test(text);
}
const INNER_HINT_RE = /(?:心中暗想|心想|心里想|暗自思忖|内心独白|暗暗想到|心里暗暗|心里却|心里暗想|心道|腹诽|心里默念|thought to (?:himself|herself|themselves)|mentally)/i;
const SPEECH_RESUME_RE = /(?:随后|接着|然后|随即|又|转头|抬头|开口|连忙|故意|大声|低声|冷笑|微笑)?(?:说道|说|喊道|喊|道|问道|问|答道|回道|叫道|低语|笑说|冷声说|开口说|喊了一句)\s*[:：]?\s*(?=[“"「『])/;
const QUOTE_RE = /[“"「『]([^”"」』]{2,})[”"」』]/;

const ESCAPE_CONTAINER_TAGS_RE = /<\/?(?:DECISION_CONTEXT|TASK_POLICY|CANON_STATE|ACTIVE_SCENE|RECENT_TURNS|LATEST_ACTION|PARALLEL_MEANWHILE_SCENE|EXTRA_REFERENCE|CRITIC_REVIEW_CONTEXT|ASSISTANT_REPLY|PREVIOUS_USER_INNER_THOUGHTS)\b[^>]*>/gi;

// 严格精确键名白名单 + 敏感路径黑名单（杜绝 P1-P 子串误匹配）
const MVU_ALLOWED_EXACT_KEYS = new Set([
    'location', 'place', 'area', 'room', 'scene', 'current_location', 'current_scene',
    'time', 'date', 'day', 'clock', 'weather', 'season', 'chapter',
    'hp', 'mp', 'sp', 'stamina', 'energy', 'status', 'condition', 'pose', 'outfit',
    '地点', '场景', '位置', '时间', '日期', '天气', '章节', '状态', '体力', '生命', '魔力', '服装',
    '当前地点', '当前位置', '当前场景', '当前时间', '所在地点', '当前驻地', '时刻', '外界时刻', '场景日期',
]);

const MVU_FORBIDDEN_SEGMENTS = /(?:内心|心声|心理|好感|秘密|隐藏|私密|背景|剧透|真相|幕后|备注|生平|affection|affinity|thought|secret|hidden|truth|spoiler|private|internal|background|backstory|notes?|lore|^(?:gm|plot|mystery|killer|culprit|clues?|beliefs?|mood)$)/i;
const MVU_CHARACTER_CONTAINER_KEYS = new Set([
    '人物', '人物归档', '角色', '角色状态', '人物状态', '人物档案', '关键人物', '登场人物', '同行人物', '角色列表', '人物列表',
    'npc', 'npcs', 'character', 'characters', 'roster', 'characterlist', 'relations', 'companions', 'party', 'cast',
]);

const MVU_PLAYER_CONTAINER_KEYS = new Set(['主角', '玩家', 'player', 'protagonist', 'mc', 'user']);
const MVU_LOCATION_KEYS = new Set(['所在地点', '当前地点', '当前位置', '地点', '位置', 'location', 'current_location', 'currentlocation', 'place', 'room']);
const MVU_PRESENT_KEYS = new Set(['在场', '是否在场', '同处', 'present', 'is_present', 'ispresent', 'in_scene', 'inscene']);
const MVU_ALIAS_KEYS = new Set([
    '称呼', '昵称', '别名', '外号', '小名', '代号', '尊号', '道号', '名号', '化名', '马甲', '艺名', '字号',
    '表层姓名', '表层名', '当前伪装', '伪装', '原作id', '实例', '姓名',
    'alias', 'aliases', 'nickname', 'nicknames', 'codename', 'aka', 'disguise', 'surface_name',
]);
const MVU_PLACEHOLDER_ALIAS_SET = new Set(['自动', '无', '暂无', '未知', '沿用', '默认', '空', '未开启', '正常', '在世', 'none', 'null', 'auto', 'unknown', 'n/a']);
const CN_COMPOUND_SURNAMES_RE = /^(?:古月|欧阳|司马|上官|诸葛|东方|独孤|慕容|皇甫|夏侯|令狐|南宫|轩辕|公孙|长孙|宇文|尉迟|百里|呼延|端木|西门|拓跋|赫连|钟离|闻人|申屠)([一-龥]{2})$/;
const MVU_NON_CHAR_META_RE = /(?:阶段|总数|数量|上限|版本|设置|开关|规则|日志|记录|统计|说明|备注|模式|类型|标识|进度|评级|汇总)$/;

export function sanitizeForXmlContainer(text, legacyFingerprint = false) {
    const escaped = String(text || '').replace(ESCAPE_CONTAINER_TAGS_RE, '[tag_escaped]');
    return legacyFingerprint ? escaped : escaped.replace(/<\/?RECENT_ISOLATED_MEANWHILE\b[^>]*>/gi, '[tag_escaped]');
}

function stripNoiseBlocks(text, legacyFingerprint) {
    let out = String(text || '');
    if (legacyFingerprint) {
        for (const re of STRIP_BLOCKS_RE) out = out.replace(re, '\n');
        return out;
    }
    let visible = '';
    let afterRemoved = 0;
    let hiddenTag = '';
    let depth = 0;
    for (const match of out.matchAll(TAG_OR_COMMENT_RE)) {
        const [tag, closing, name] = match;
        const key = name?.toLowerCase();
        if (depth > 0) {
            if (key === hiddenTag) {
                if (closing) depth--;
                else if (!tag.endsWith('/>')) depth++;
            }
            if (!depth) afterRemoved = match.index + tag.length;
        } else if (!key || key === 'statusplaceholderimpl' || (!closing && HIDDEN_TAG_NAME_RE.test(key))) {
            visible += out.slice(afterRemoved, match.index) + '\n';
            afterRemoved = match.index + tag.length;
            if (key && key !== 'statusplaceholderimpl' && !tag.endsWith('/>')) {
                hiddenTag = key;
                depth = 1;
            }
        }
    }
    if (!depth) visible += out.slice(afterRemoved);
    const wrappedInput = /<本轮用户输入>([\s\S]*?)<\/本轮用户输入>/u.exec(visible);
    return wrappedInput ? wrappedInput[1] : visible;
}

function stripHtmlTagsOnly(text, legacyFingerprint) {
    const raw = String(text || '');
    return (legacyFingerprint ? raw : raw.replace(/<\/?(?:气运|天意|仙窍)(?=[\s/>])[^>]*>/g, '\n'))
        // 先保留安全容器标签待后续显式转义，剥离常规 HTML 及社区自定义正文/样式外壳标签（如 <ta_zh>/<scene>/<skill>/<气运>/<天意> 等）
        .replace(/<\/?(?!(?:DECISION_CONTEXT|TASK_POLICY|CANON_STATE|ACTIVE_SCENE|RECENT_TURNS|LATEST_ACTION|PARALLEL_MEANWHILE_SCENE|EXTRA_REFERENCE|CRITIC_REVIEW_CONTEXT|ASSISTANT_REPLY|PREVIOUS_USER_INNER_THOUGHTS)\b)(?:[a-z][a-z0-9_-]{0,24}|气运|天意|仙窍)\b[^>]*>/gi, '\n')
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * 分离提取主叙事正文与 <meanwhile> / <parallel_world> 平行场景正文
 * 顺序：先剥离 <thinking>/<*_draft>/<*_plan>/<UpdateVariable> 等噪声祖先块（修复 P1-C），再从合法正文抽平行场景！
 * 容器提取守卫：仅当 <content>/<maintext>/<story> 真正承载了大部分正文时才采纳，防止 30 字 <story> 章节小标题吞掉 3000 字正文！
 */
export function extractNarrativeChannels(rawText, legacyFingerprint = false) {
    const withoutNoise = stripNoiseBlocks(rawText, legacyFingerprint);
    const cleanTags = (text) => stripHtmlTagsOnly(text, legacyFingerprint);

    const meanwhileParts = [];
    const collectMeanwhile = (inner) => {
        const cleanedInner = cleanTags(inner);
        if (cleanedInner) meanwhileParts.push(cleanedInner);
        return '\n';
    };
    let withoutMeanwhile = '';
    if (legacyFingerprint) {
        withoutMeanwhile = withoutNoise.replace(MEANWHILE_EXTRACT_RE, (_match, _tag, inner) => collectMeanwhile(inner));
    } else {
        const stack = [];
        let mainStart = 0;
        let innerStart = 0;
        for (const match of withoutNoise.matchAll(TAG_OR_COMMENT_RE)) {
            const [tag, closing, name] = match;
            const key = name?.toLowerCase();
            if (!MEANWHILE_TAGS.has(key) || tag.endsWith('/>')) continue;
            if (!closing) {
                if (stack.length === 0) {
                    withoutMeanwhile += withoutNoise.slice(mainStart, match.index);
                    innerStart = match.index + tag.length;
                }
                stack.push(key);
            } else if (stack.at(-1) === key) {
                stack.pop();
                if (stack.length === 0) {
                    withoutMeanwhile += collectMeanwhile(withoutNoise.slice(innerStart, match.index));
                    mainStart = match.index + tag.length;
                }
            }
        }
        if (stack.length) collectMeanwhile(withoutNoise.slice(innerStart));
        else withoutMeanwhile += withoutNoise.slice(mainStart);
    }

    const fallbackFull = cleanTags(withoutMeanwhile);

    const pickContainerIfSubstantial = (re) => {
        const parts = [...withoutMeanwhile.matchAll(re)]
            .map((m) => cleanTags(m[1]))
            .filter(Boolean);
        if (parts.length === 0) return '';
        const joined = parts.join('\n\n');
        // 只有当容器内容占剩余总正文的合理比例时才作为主正文，避免短标题标签丢弃外部正文
        if (fallbackFull.length <= 120) {
            return joined.length >= fallbackFull.length * 0.5 ? joined : '';
        }
        return joined.length >= 80 && joined.length >= fallbackFull.length * 0.45 ? joined : '';
    };

    const mainText =
        pickContainerIfSubstantial(CONTENT_CONTAINER_RE) ||
        pickContainerIfSubstantial(STORY_EXTRACT_RE) ||
        fallbackFull;
    const meanwhileText = meanwhileParts.join('\n\n');

    return {
        mainText: sanitizeForXmlContainer(mainText, legacyFingerprint),
        meanwhileText: sanitizeForXmlContainer(meanwhileText, legacyFingerprint),
        hasMeanwhile: Boolean(meanwhileText),
    };
}

export function cleanMessageText(rawText, legacyFingerprint = false) {
    const { mainText, meanwhileText } = extractNarrativeChannels(rawText, legacyFingerprint);
    if (!meanwhileText) return mainText;
    return `${mainText}\n\n[平行幕后场景]\n${meanwhileText}`.trim();
}

function chunkLongParagraph(para, chunkMaxLen = 360) {
    if (para.length <= chunkMaxLen) return [para];
    const sentences = splitSentencesPreservingQuotes(para);
    const chunks = [];
    let buf = '';
    for (const s of sentences) {
        const piece = s.trim();
        if (!piece) continue;
        if (!buf) {
            buf = piece;
        } else if (buf.length + piece.length + 1 <= chunkMaxLen) {
            buf += piece;
        } else {
            chunks.push(buf);
            buf = piece;
        }
    }
    if (buf) chunks.push(buf);

    const finalChunks = [];
    for (const c of chunks) {
        if (c.length <= chunkMaxLen) {
            finalChunks.push(c);
        } else {
            finalChunks.push(c.slice(0, Math.floor(chunkMaxLen * 0.55)));
            finalChunks.push(c.slice(-Math.floor(chunkMaxLen * 0.45)));
        }
    }
    return finalChunks;
}

/**
 * 在引号栈外部查找首次出现的正则匹配，绝不切分引号内部！（修复 P1-D）
 */
function findOutsideQuotes(text, regex, startFrom = 0) {
    const openToClose = { '“': '”', '「': '」', '『': '』' };
    const closeSet = new Set(['”', '」', '』']);
    const stack = [];
    let asciiQuoteOpen = false;

    const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
    const gRe = new RegExp(regex.source, flags);

    // 预先构建每个索引是否处于引号外的布尔表
    const outside = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const inQ = stack.length > 0 || asciiQuoteOpen;
        outside[i] = inQ ? 0 : 1;

        if (ch === '"') {
            asciiQuoteOpen = !asciiQuoteOpen;
        } else if (openToClose[ch]) {
            stack.push(openToClose[ch]);
        } else if (closeSet.has(ch) && stack.length > 0 && stack[stack.length - 1] === ch) {
            stack.pop();
        }
    }

    gRe.lastIndex = Math.max(0, startFrom);
    let m;
    while ((m = gRe.exec(text)) !== null) {
        if (outside[m.index] === 1) {
            return m;
        }
        if (m.index === gRe.lastIndex) gRe.lastIndex += 1;
    }
    return null;
}

/**
 * 跳过从某位置开始的紧邻成对引号段，返回闭合引号之后的索引
 */
function skipImmediateQuoteSpan(text, startIdx) {
    const openToClose = { '“': '”', '「': '」', '『': '』' };
    let i = startIdx;
    while (i < text.length && /[\s:：]/.test(text[i])) i += 1;
    const ch = text[i];
    if (!ch) return startIdx;

    if (ch === '"') {
        const end = text.indexOf('"', i + 1);
        return end >= 0 ? end + 1 : text.length;
    }
    if (openToClose[ch]) {
        const closeCh = openToClose[ch];
        let depth = 1;
        for (let k = i + 1; k < text.length; k++) {
            if (text[k] === ch) depth += 1;
            else if (text[k] === closeCh) {
                depth -= 1;
                if (depth === 0) return k + 1;
            }
        }
        return text.length;
    }
    return startIdx;
}

/**
 * 状态机拆分单句中的混合通道：支持 inner->dialogue、dialogue->inner、dialogue->inner->dialogue，且绝不切引号内部！(P1-D / R22)
 */
function splitMixedDialogueAndInner(sentence) {
    const s = String(sentence || '').trim();
    if (!s) return [];

    const firstInner = findOutsideQuotes(s, INNER_HINT_RE, 0);
    if (!firstInner) {
        const isDial = QUOTE_RE.test(s);
        return [{ text: s, forcedChannel: isDial ? 'dialogue' : null }];
    }

    const segments = [];
    let cursor = 0;

    // 1. 内心触发词之前如果有公开对白/动作，先切出前段
    if (firstInner.index > 0) {
        // 向前寻找到前一个逗号/分号/句号/破折号作为自然切点
        let cutAt = firstInner.index;
        const prefix = s.slice(0, firstInner.index);
        const punctMatch = prefix.match(/.*[，,；;。！？!?—]/);
        if (punctMatch && punctMatch[0].length > 0 && prefix.length - punctMatch[0].length <= 8) {
            cutAt = punctMatch[0].length;
        }
        const before = s.slice(0, cutAt).trim();
        if (before) {
            segments.push({ text: before, forcedChannel: QUOTE_RE.test(before) ? 'dialogue' : 'narration' });
            cursor = cutAt;
        }
    }

    // 2. 内心段起始于 cursor；跳过内心提示词本身及其紧邻内心引号，检查后方是否重新转回公开对白
    const afterHintIdx = firstInner.index + firstInner[0].length;
    const afterInnerQuoteIdx = skipImmediateQuoteSpan(s, afterHintIdx);
    const searchResumeFrom = Math.max(afterHintIdx, afterInnerQuoteIdx);

    const resumeMatch = findOutsideQuotes(s, SPEECH_RESUME_RE, searchResumeFrom);
    if (resumeMatch && resumeMatch.index > cursor) {
        let resumeCut = resumeMatch.index;
        const between = s.slice(cursor, resumeMatch.index);
        const pMatch = between.match(/.*[，,；;。！？!?]/);
        if (pMatch && between.length - pMatch[0].length <= 6) {
            resumeCut = cursor + pMatch[0].length;
        }
        const innerPart = s.slice(cursor, resumeCut).trim();
        const trailingPart = s.slice(resumeCut).trim();
        if (innerPart) segments.push({ text: innerPart, forcedChannel: 'inner' });
        if (trailingPart) {
            segments.push({ text: trailingPart, forcedChannel: QUOTE_RE.test(trailingPart) ? 'dialogue' : 'narration' });
        }
    } else {
        const innerPart = s.slice(cursor).trim();
        if (innerPart) segments.push({ text: innerPart, forcedChannel: 'inner' });
    }

    return segments.length > 0 ? segments : [{ text: s, forcedChannel: null }];
}

function classifyChannel(text, forcedChannel = null) {
    if (forcedChannel) return forcedChannel;
    const t = text.trim();
    if (!t) return 'narration';
    if (OOC_LINE_RE.test(t)) return 'ooc';
    if (findOutsideQuotes(t, INNER_HINT_RE, 0)) return 'inner';
    if (QUOTE_RE.test(t)) return 'dialogue';
    if (/^\s*[*_（(].+[*_）)]\s*$/.test(t) && INNER_HINT_RE.test(t)) return 'inner';
    return 'narration';
}

function splitSentencesPreservingQuotes(paragraph) {
    const out = [];
    let buf = '';
    let quoteDepth = 0;
    let parenDepth = 0;
    const openQuotes = new Set(['“', '「', '『']);
    const closeQuotes = new Set(['”', '」', '』']);
    const openParens = new Set(['（', '(']);
    const closeParens = new Set(['）', ')']);
    const trailingClosers = new Set(['”', '」', '』', '"', '）', ')']);

    for (let i = 0; i < paragraph.length; i++) {
        const ch = paragraph[i];
        buf += ch;
        if (openQuotes.has(ch)) quoteDepth += 1;
        else if (closeQuotes.has(ch)) quoteDepth = Math.max(0, quoteDepth - 1);
        else if (ch === '"') quoteDepth = quoteDepth > 0 ? 0 : 1;
        else if (openParens.has(ch)) parenDepth += 1;
        else if (closeParens.has(ch)) parenDepth = Math.max(0, parenDepth - 1);

        if (quoteDepth === 0 && parenDepth === 0 && /[。！？!?]/.test(ch)) {
            while (i + 1 < paragraph.length && trailingClosers.has(paragraph[i + 1])) {
                i += 1;
                buf += paragraph[i];
            }
            if (buf.trim()) out.push(buf.trim());
            buf = '';
        }
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
}

/**
 * 信息密度优先 + 首尾保底的均衡抽样：
 *  - 显式处理 limit <= 0 与 limit === 1（彻底修复 P1-A / R36 除零变 NaN！）
 *  - 长篇小说超过 limit 时，死保首尾，同时优先保留含对白/内心独白/说话人标签的高剧情密度片段，不再把中段关键对话抽丢！
 */
function sampleBalanced(arr, limit) {
    if (!Array.isArray(arr) || arr.length === 0 || limit <= 0) return [];
    if (arr.length <= limit) return arr;
    if (limit === 1) return [arr[0]];

    const pickedIdx = new Set([0, arr.length - 1]);
    const dialogueQuota = Math.max(0, Math.floor((limit - 2) / 2));
    if (dialogueQuota > 0) {
        const denseIndices = [];
        for (let i = 1; i < arr.length - 1; i++) {
            const ev = arr[i];
            const txt = String(ev?.text || '');
            if (ev?.channel === 'dialogue' || ev?.channel === 'inner' || /[「『“"]/.test(txt)) {
                denseIndices.push(i);
            }
        }
        if (denseIndices.length <= dialogueQuota) {
            for (const di of denseIndices) pickedIdx.add(di);
        } else {
            for (let k = 0; k < dialogueQuota; k++) {
                const pickPos = Math.round((k * (denseIndices.length - 1)) / Math.max(1, dialogueQuota - 1));
                pickedIdx.add(denseIndices[pickPos]);
            }
        }
    }

    for (let i = 0; i < limit && pickedIdx.size < limit; i++) {
        const idx = Math.round((i * (arr.length - 1)) / (limit - 1));
        pickedIdx.add(idx);
    }
    for (let idx = 1; idx < arr.length - 1 && pickedIdx.size < limit; idx++) {
        pickedIdx.add(idx);
    }

    return [...pickedIdx].sort((a, b) => a - b).map((idx) => arr[idx]);
}

function buildRawEventsFromText(cleanText, sceneName, speaker, isUser, preserveText) {
    const out = [];
    const paragraphs = cleanText
        .split(/\n+/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0 && !isDecorativeHeader(p));

    for (const para of paragraphs) {
        if (OOC_LINE_RE.test(para)) {
            out.push({ scene: sceneName, speaker, isUser, channel: 'ooc', text: para.slice(0, 320) });
            continue;
        }
        const chunks = preserveText ? [para] : chunkLongParagraph(para, 360);
        for (const chunk of chunks) {
            const sentences = splitSentencesPreservingQuotes(chunk);
            if (sentences.length <= 2) {
                for (const s of sentences) {
                    for (const part of splitMixedDialogueAndInner(s)) {
                        const channel = classifyChannel(part.text, part.forcedChannel);
                        out.push({ scene: sceneName, speaker, isUser, channel, text: part.text });
                    }
                }
            } else {
                // 长块中分别检查是否含混合独白；无混合时保持紧凑块，有混合时细拆
                let buf = '';
                for (const s of sentences) {
                    const hasInner = Boolean(findOutsideQuotes(s, INNER_HINT_RE, 0));
                    if (hasInner) {
                        if (buf.trim()) {
                            out.push({ scene: sceneName, speaker, isUser, channel: classifyChannel(buf), text: buf.trim() });
                            buf = '';
                        }
                        for (const part of splitMixedDialogueAndInner(s)) {
                            out.push({ scene: sceneName, speaker, isUser, channel: classifyChannel(part.text, part.forcedChannel), text: part.text });
                        }
                    } else if (buf.length + s.length <= 260) {
                        buf = buf ? `${buf}${s}` : s;
                    } else {
                        if (buf.trim()) out.push({ scene: sceneName, speaker, isUser, channel: classifyChannel(buf), text: buf.trim() });
                        buf = s;
                    }
                }
                if (buf.trim()) out.push({ scene: sceneName, speaker, isUser, channel: classifyChannel(buf), text: buf.trim() });
            }
        }
    }
    return out;
}

/**
 * 将一条消息切成带锚点、通道与场景归属 (main / meanwhile) 的事件片段
 */
export function segmentEvents(rawText, options = {}) {
    const speaker = options.speaker || 'Unknown';
    const isUser = Boolean(options.isUser);
    const maxEvents = options.sample === false ? Infinity : Math.max(2, Number(options.maxEvents) || 8);

    const { mainText, meanwhileText } = extractNarrativeChannels(rawText);
    const preserveText = options.sample === false || options.preserveText === true;
    const mainRaw = mainText ? buildRawEventsFromText(mainText, 'main', speaker, isUser, preserveText) : [];
    const mwRaw = meanwhileText ? buildRawEventsFromText(meanwhileText, 'meanwhile', speaker, isUser, preserveText) : [];

    // 有平行场景时至少给平行场景保留 2 个槽位（绝不出现 budget=1 丢句）
    const mwBudget = mwRaw.length > 0 ? Math.min(mwRaw.length, Math.max(2, Math.floor(maxEvents / 3))) : 0;
    const mainBudget = Math.max(2, maxEvents - mwBudget);

    const selectedMain = sampleBalanced(mainRaw, mainBudget);
    const selectedMw = sampleBalanced(mwRaw, options.preserveText ? Math.max(mwBudget, 24) : mwBudget);
    const combined = [...selectedMain, ...selectedMw];

    return combined.map((ev, idx) => ({
        id: `E${String(idx + 1).padStart(2, '0')}`,
        ...ev,
        ...(options.sample !== false && ev.text.length > 4096
            ? { text: ev.text.slice(0, 2048) + ' … ' + ev.text.slice(-2048), truncated: true } : {}),
    }));
}

/**
 * 统一解析当前最新 MVU stat_data（兼容消息级 variables[swipe_id]、window.Mvu API 与 chatMetadata.variables）
 */
function unwrapMvuVariables(value) {
    const data = value?.stat_data ?? value?.statData ?? value?.data?.stat_data ?? value?.data?.statData ?? value;
    return data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length ? data : null;
}

export function resolveLatestMvuStatData(win = globalThis, chat = []) {
    try {
        // 1. 从 chat 尾部往前扫描最近 12 条消息，读取最近一条有效 variables（修复用户新发消息无 variables 导致漏读！）
        if (Array.isArray(chat) && chat.length > 0) {
            const minIdx = Math.max(0, chat.length - 12);
            for (let i = chat.length - 1; i >= minIdx; i--) {
                const msg = chat[i];
                const variables = msg?.variables ?? msg?.extra?.variables;
                if (!variables || typeof variables !== 'object') continue;
                const sid = Number(msg.swipe_id || 0);
                const swipeVars = Array.isArray(variables) ? variables[sid] ?? variables[0] : variables;
                const data = unwrapMvuVariables(swipeVars);
                if (data) return data;
            }
        }

    } catch {
        // 继续尝试其他来源。
    }
    try {
        const data = unwrapMvuVariables(win?.Mvu?.getMvuData?.({ type: 'message', message_id: 'latest' }));
        if (data) return data;
    } catch {
        // 继续尝试聊天元数据。
    }
    try {
        const ctx = win?.SillyTavern?.getContext?.();
        const metadata = ctx?.chatMetadata || ctx?.chat_metadata;
        return unwrapMvuVariables(metadata?.variables ?? metadata?.mvu);
    } catch {
        // 宿主元数据不可用。
    }
    return null;
}

function extractLocationFromObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
    for (const k of Object.keys(obj)) {
        if (!MVU_LOCATION_KEYS.has(k.toLowerCase())) continue;
        const v = obj[k];
        if (typeof v === 'string' && v.trim()) {
            return sanitizeForXmlContainer(v.trim().slice(0, 60));
        }
    }
    return '';
}

function extractCurrentLocationFromStatData(statData) {
    if (!statData || typeof statData !== 'object') return '';
    for (const key of ['playerLocation', 'player_location', '主角地点', '主角当前位置']) {
        const value = Object.getOwnPropertyDescriptor(statData, key)?.value;
        if (typeof value === 'string' && value.trim()) return sanitizeForXmlContainer(value.trim().slice(0, 60));
    }
    const direct = extractLocationFromObject(statData);
    if (direct) return direct;
    for (const key of ['时空', '世界状态', '当前场景', '北征态势', 'world', 'scene', 'state', '场景信息']) {
        const sub = statData[key];
        if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
            const found = extractLocationFromObject(sub);
            if (found) return found;
        }
    }
    return '';
}

function collectAliasStrings(raw, depth = 0) {
    const out = [];
    if (depth > 2 || raw === null || raw === undefined) return out;
    const pushStr = (s) => {
        for (const piece of String(s).split(/[、,，/｜|（）()「」“”"]+/)) {
            const t = piece.trim();
            if (t.length < 1 || t.length > 16) continue;
            if (MVU_PLACEHOLDER_ALIAS_SET.has(t.toLowerCase())) continue;
            if (/^\d+$/.test(t)) continue;
            out.push(t);
        }
    };
    if (typeof raw === 'string') {
        pushStr(raw);
    } else if (Array.isArray(raw)) {
        for (const item of raw) {
            if (typeof item === 'string') pushStr(item);
            else if (item && typeof item === 'object') out.push(...collectAliasStrings(item, depth + 1));
        }
    } else if (typeof raw === 'object') {
        for (const k of Object.keys(raw)) {
            if (!MVU_ALIAS_KEYS.has(k.toLowerCase()) && !/^\d+$/.test(k)) continue;
            const v = raw[k];
            if (typeof v === 'string') pushStr(v);
            else if (Array.isArray(v) || (v && typeof v === 'object')) {
                out.push(...collectAliasStrings(v, depth + 1));
            }
        }
    }
    return [...new Set(out)];
}

/**
 * 从 MVU stat_data 安全提取角色名录、主角自称与当前空间地点（绝不读取任何内心想法/秘密/真相字段！）
 */
export function extractMvuCharacterDirectory(win = globalThis, chat = [], options = {}) {
    const empty = { available: false, currentLocation: '', playerAliases: [], characters: [] };
    const statData = resolveLatestMvuStatData(win, chat);
    if (!statData) return empty;

    const currentLocation = extractCurrentLocationFromStatData(statData);
    const playerAliases = new Set();

    // 1. 提取主角姓名与称呼（彻底防误抓主角为 NPC）
    for (const k of Object.keys(statData)) {
        if (!MVU_PLAYER_CONTAINER_KEYS.has(k.toLowerCase())) continue;
        const v = statData[k];
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        for (const pk of ['姓名', '名字', '名称', 'name', 'full_name', 'fullName']) {
            if (typeof v[pk] === 'string' && v[pk].trim()) {
                const full = v[pk].trim();
                playerAliases.add(full);
                const head = full.split('·')[0].trim();
                if (head.length >= 2) playerAliases.add(head);
            }
        }
        for (const ak of MVU_ALIAS_KEYS) {
            if (v[ak] !== undefined) {
                for (const a of collectAliasStrings(v[ak])) playerAliases.add(a);
            }
        }
    }

    const playerLowerSet = new Set([...playerAliases].map((s) => s.toLowerCase()));
    const charMap = new Map(); // lowerName -> entry

    const pushCharacter = (rawName, charObj) => {
        const clean = String(rawName || '').trim();
        if (!clean || clean.length < 1 || clean.length > 20) return;
        if (clean.startsWith('$') || clean.startsWith('_')) return;
        if (MVU_NON_CHAR_META_RE.test(clean) || MVU_FORBIDDEN_SEGMENTS.test(clean) || /[<>{}。！？]/u.test(clean)) return;
        const lower = clean.toLowerCase();
        if (playerLowerSet.has(lower)) return;
        if (charMap.has(lower)) return;

        const aliases = [];
        const addAlias = (a) => {
            const t = String(a || '').trim();
            if (!t || t === clean || t.length > 16) return;
            if (MVU_PLACEHOLDER_ALIAS_SET.has(t.toLowerCase()) || MVU_FORBIDDEN_SEGMENTS.test(t) || /[<>{}。！？]/u.test(t)) return;
            if (!aliases.includes(t)) aliases.push(t);
        };
        if (clean.includes('·')) {
            const firstPart = clean.split('·')[0].trim();
            if (firstPart.length >= 2) addAlias(firstPart);
        }
        const compoundMatch = clean.match(CN_COMPOUND_SURNAMES_RE);
        if (compoundMatch?.[1]) {
            addAlias(compoundMatch[1]);
        }
        let location = '';
        let presentHint = null;
        if (charObj && typeof charObj === 'object' && !Array.isArray(charObj)) {
            const position = charObj.position ?? charObj.scene ?? charObj.state;
            location = extractLocationFromObject(charObj) || extractLocationFromObject(position);
            for (const row of [charObj, charObj.profile ?? charObj['基本信息'], position]) {
                if (!row || typeof row !== 'object') continue;
                for (const ck of Object.keys(row)) {
                    const cl = ck.toLowerCase();
                    if (MVU_ALIAS_KEYS.has(cl)) {
                        for (const alias of collectAliasStrings(row[ck])) addAlias(alias);
                    }
                    if (MVU_PRESENT_KEYS.has(cl)) {
                        const value = row[ck];
                        if (typeof value === 'boolean') presentHint ??= value;
                        else if (typeof value === 'string' && /^(?:true|yes|在场|是)$/i.test(value)) presentHint ??= true;
                        else if (typeof value === 'string' && /^(?:false|no|不在场|否)$/i.test(value)) presentHint ??= false;
                    }
                }
            }
        }

        // 若 MVU 同时给了主角当前地点与该角色所在地点，推导客观空间在场提示
        if (options.inferPresence !== false && presentHint === null && currentLocation && location) {
            const normCur = currentLocation.replace(/[·\s\-—]/g, '');
            const normChar = location.replace(/[·\s\-—]/g, '');
            if (normCur.length >= 2 && normChar.length >= 2) {
                if (normCur === normChar) presentHint = true;
                else if (!normCur.includes(normChar) && !normChar.includes(normCur)) presentHint = false;
            }
        }

        charMap.set(lower, {
            name: clean,
            aliases: aliases.slice(0, 8),
            location,
            presentHint,
            archived: Boolean(charObj?.归档),
            source: 'mvu',
        });
    };

    // 2. 扫描标准 MVU 角色容器
    for (const topKey of Object.keys(statData)) {
        if (!MVU_CHARACTER_CONTAINER_KEYS.has(topKey.toLowerCase())) continue;
        const container = statData[topKey];
        if (!container || typeof container !== 'object') continue;
        for (const key of Object.keys(container)) {
            if (/^[$_]/.test(key) || MVU_FORBIDDEN_SEGMENTS.test(key)) continue;
            const row = Object.getOwnPropertyDescriptor(container, key)?.value;
            if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
            const info = row.profile ?? row['基本信息'];
            const name = row.name ?? row.characterName ?? row['姓名'] ?? info?.name ?? info?.['姓名'];
            pushCharacter(typeof name === 'string' && name.trim() ? name : Array.isArray(container) ? '' : key, row);
        }
    }

    return {
        available: Boolean(currentLocation || playerAliases.size || charMap.size),
        currentLocation,
        playerAliases: [...playerAliases],
        characters: [...charMap.values()],
    };
}

/**
 * 安全白名单读取 MVU 变量（精确键名匹配 + 敏感路径段黑名单，绝不子串误收！）(P1-P)
 */
export function extractMvuSnapshot(win = globalThis, chat = []) {
    try {
        const rawData = resolveLatestMvuStatData(win, chat);
        if (!rawData || typeof rawData !== 'object') return null;

        const out = {};
        const sceneContainers = new Set(['时空', '世界状态', '当前场景', '北征态势', 'world', 'scene', 'state', '场景信息']);
        const visit = (obj, pathSegments = []) => {
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
            const root = pathSegments.length === 0;
            const roster = pathSegments.length === 1 && MVU_CHARACTER_CONTAINER_KEYS.has(pathSegments[0].toLowerCase());
            for (const key of Object.keys(obj)) {
                if (/^[$_]/.test(key) || MVU_FORBIDDEN_SEGMENTS.test(key)) continue;
                const lower = key.toLowerCase();
                const allowed = MVU_ALLOWED_EXACT_KEYS.has(lower);
                if (!allowed && !roster && !(root && (sceneContainers.has(lower) ||
                    MVU_CHARACTER_CONTAINER_KEYS.has(lower) || MVU_PLAYER_CONTAINER_KEYS.has(lower)))) continue;
                const value = Object.getOwnPropertyDescriptor(obj, key)?.value;
                const path = [...pathSegments, key];
                if (allowed && ['string', 'number', 'boolean'].includes(typeof value)) {
                    out[path.join('.')] = sanitizeForXmlContainer(String(value).slice(0, 80));
                } else if (root || roster) {
                    visit(value, path);
                }
            }
        };

        visit(rawData);
        return Object.keys(out).length > 0 ? out : null;
    } catch {
        return null;
    }
}

const HISTORY_INTERACTION_RE = /(?:说道|问道|答道|低语|喊道|看向|望向|转身|走向|递给|交给|告诉|握住|抓住|伸手|拔剑|推门|推开|点头|摇头|牵住|招手|拥抱|拦住|跟上|冲进|冲出|承认|质问|回应|\b(?:said|asked|replied|whispered|told|handed|grabbed|turned|stepped|nodded)\b)/i;

function compactHistoryTurn(text) {
    if (text.length <= 420) return text;
    if (text.length <= 1200) return `${text.slice(0, 210)} ... ${text.slice(-190)}`;

    const picks = [];
    let order = 0;
    const excerpt = (line, focus = 0, limit = 148) => {
        if (line.length <= limit) return line;
        const start = Math.min(Math.max(0, focus - 28), line.length - limit);
        return `${start ? '…' : ''}${line.slice(start, start + limit)}${start + limit < line.length ? '…' : ''}`;
    };
    for (const paragraph of text.split(/\n+/)) {
        if (OOC_LINE_RE.test(paragraph) || isDecorativeHeader(paragraph)) continue;
        const segments = paragraph.length > 200 ? splitSentencesPreservingQuotes(paragraph) : [paragraph];
        for (const line of segments) {
            const quote = QUOTE_RE.exec(line);
            const action = HISTORY_INTERACTION_RE.exec(line);
            const score = (quote ? 2 : 0) + (action ? 1 : 0);
            if (!score) continue;
            picks.push({ line, score, focus: quote?.index ?? action.index, order: order++ });
            picks.sort((a, b) => b.score - a.score || b.order - a.order);
            if (picks.length > 2) picks.pop();
        }
    }
    if (picks.length === 0) return `${text.slice(0, 100)} … ${text.slice(-80)}`;
    return picks.sort((a, b) => a.order - b.order)
        .map(({ line, focus }) => excerpt(line, focus))
        .join(' … ');
}

export function buildDecisionContext({
    chat = [],
    targetIndex = null,
    targetEvents = null,
    contextTurns = 4,
    maxContextChars = 6000,
    canonState = null,
    mvuSnapshot = null,
    extraReference = '',
}) {
    const readTurn = (i) => {
        const m = chat[i];
        if (!m || m.is_system) return null;
        const raw = m.mes ?? m.content ?? '';
        const channels = extractNarrativeChannels(raw);
        if (!channels.mainText && !channels.meanwhileText) return null;
        return {
            index: i,
            isUser: Boolean(m.is_user),
            speaker: m.name || (m.is_user ? 'Player' : 'Character'),
            raw,
            ...channels,
        };
    };

    const requestedIndex = targetIndex == null ? -1 : Number(targetIndex);
    let targetItem = Number.isInteger(requestedIndex) ? readTurn(requestedIndex) : null;
    const recentSlice = [];
    const historyLimit = Math.max(1, Math.trunc(contextTurns - 1) || 1);
    for (let i = (targetItem?.index ?? chat.length) - 1; i >= 0 && recentSlice.length < historyLimit; i--) {
        const turn = readTurn(i);
        if (!turn) continue;
        if (targetItem) recentSlice.push(turn);
        else targetItem = turn;
    }
    recentSlice.reverse();

    const events =
        targetEvents ||
        (targetItem
            ? segmentEvents(targetItem.raw, {
                  speaker: targetItem.speaker,
                  isUser: targetItem.isUser,
                  maxEvents: 14,
                  preserveText: true,
              })
            : []);

    const mainEvents = events.filter((e) => e.scene !== 'meanwhile');
    const mwEvents = events.filter((e) => e.scene === 'meanwhile');
    // hasMeanwhile 严格以原文通道为准，绝不因抽样退化为 false！(P1-A)
    const hasMeanwhile = Boolean(targetItem?.hasMeanwhile || mwEvents.length > 0);

    const blocks = [];
    blocks.push('<DECISION_CONTEXT>');
    blocks.push(
        '<TASK_POLICY>你正在评估角色扮演剧情状态。严格区分：1) 当前真实发生 vs 回忆/梦境/假设/OOC；2) 公开可见言行 vs 内心独白；3) 主场景 <LATEST_ACTION> 与平行幕后场景 <PARALLEL_MEANWHILE_SCENE> 物理隔绝，主场景角色绝不可能听见或看见平行幕后场景。</TASK_POLICY>',
    );

    if (canonState && typeof canonState === 'object') {
        const lines = [];
        if (Array.isArray(canonState.characters) && canonState.characters.length > 0) {
            lines.push(
                '已追踪角色: ' +
                    canonState.characters
                        .map((c) => `${sanitizeForXmlContainer(c.name)}(${c.present ? '在场' : '离场'})`)
                        .join(', '),
            );
        }
        const activeFacts = (canonState.facts || []).filter((fact) => !fact.archived);
        if (activeFacts.length > 0) {
            lines.push('待追踪秘密清单:');
            for (const f of activeFacts) {
                lines.push(`- [${sanitizeForXmlContainer(f.id)}] ${sanitizeForXmlContainer(f.title)}: ${sanitizeForXmlContainer(f.truth)}`);
            }
        }
        if (lines.length > 0) {
            blocks.push(`<CANON_STATE>\n${lines.join('\n')}\n</CANON_STATE>`);
        }
    }

    if (mvuSnapshot && Object.keys(mvuSnapshot).length > 0) {
        const pairs = Object.entries(mvuSnapshot)
            .slice(0, 12)
            .map(([k, v]) => `${sanitizeForXmlContainer(k)}=${sanitizeForXmlContainer(v)}`)
            .join('; ');
        blocks.push(`<ACTIVE_SCENE>${pairs}</ACTIVE_SCENE>`);
    }

    if (recentSlice.length > 0) {
        const historyLines = recentSlice.map((t) => {
            const roleTag = t.isUser ? 'USER' : 'CHAR';
            const snippet = compactHistoryTurn(t.mainText);
            return `[${roleTag}:${sanitizeForXmlContainer(t.speaker)}] ${snippet}`;
        });
        blocks.push(`<RECENT_TURNS>\n${historyLines.join('\n')}\n</RECENT_TURNS>`);
    }

    if (mainEvents.length > 0) {
        const evLines = mainEvents.map((ev) => `[${ev.id}][${ev.channel}][${sanitizeForXmlContainer(ev.speaker)}] ${sanitizeForXmlContainer(ev.text)}`);
        blocks.push(`<LATEST_ACTION>\n${evLines.join('\n')}\n</LATEST_ACTION>`);
    } else if (targetItem?.mainText) {
        blocks.push(`<LATEST_ACTION>[E01][narration][${sanitizeForXmlContainer(targetItem.speaker)}] ${targetItem.mainText}</LATEST_ACTION>`);
    }

    if (hasMeanwhile) {
        const mwLines =
            mwEvents.length > 0
                ? mwEvents.map((ev) => `[${ev.id}][meanwhile][${sanitizeForXmlContainer(ev.speaker)}] ${sanitizeForXmlContainer(ev.text)}`)
                : [`[MW01][meanwhile] ${(targetItem?.meanwhileText || '')}`];
        blocks.push(`<PARALLEL_MEANWHILE_SCENE>\n${mwLines.join('\n')}\n</PARALLEL_MEANWHILE_SCENE>`);
    }

    if (extraReference) {
        blocks.push(`<EXTRA_REFERENCE>\n${sanitizeForXmlContainer(extraReference).slice(0, 1200)}\n</EXTRA_REFERENCE>`);
    }

    blocks.push('</DECISION_CONTEXT>');

    // 分层预算压缩：优先压缩 EXTRA_REFERENCE 与 RECENT_TURNS，再压缩 CANON_STATE，死保 LATEST_ACTION 与 PARALLEL_MEANWHILE_SCENE 完整！(P2-14)
    let input = blocks.join('\n');
    if (input.length > maxContextChars) {
        let cur = [...blocks];
        const shrinkBlock = (prefix, closingTag, maxLen) => {
            cur = cur.map((b) => {
                if (!b.startsWith(prefix) || b.length <= maxLen) return b;
                const keep = Math.max(80, maxLen - closingTag.length - 16);
                return `${b.slice(0, keep)}\n...(已压缩)...\n${closingTag}`;
            });
        };

        shrinkBlock('<EXTRA_REFERENCE>', '</EXTRA_REFERENCE>', Math.floor(maxContextChars * 0.12));
        input = cur.join('\n');
        if (input.length > maxContextChars) {
            shrinkBlock('<RECENT_TURNS>', '</RECENT_TURNS>', Math.floor(maxContextChars * 0.18));
            input = cur.join('\n');
        }
        if (input.length > maxContextChars) {
            // 直接移除 RECENT_TURNS 与 EXTRA_REFERENCE，把预算留给当前动作与平行场景
            cur = cur.filter((b) => !b.startsWith('<RECENT_TURNS>') && !b.startsWith('<EXTRA_REFERENCE>'));
            input = cur.join('\n');
        }
        if (input.length > maxContextChars) {
            shrinkBlock('<CANON_STATE>', '</CANON_STATE>', Math.floor(maxContextChars * 0.28));
            input = cur.join('\n');
        }
        if (input.length > maxContextChars) {
            // 当前主线与平行场景可超过软预算，避免切断事件文本或标签。
            cur = cur.filter((b) => !b.startsWith('<CANON_STATE>') && !b.startsWith('<ACTIVE_SCENE>'));
            input = cur.join('\n');
        }
    }

    return {
        input,
        events,
        mainEvents,
        meanwhileEvents: mwEvents,
        hasMeanwhile,
        targetItem,
    };
}
