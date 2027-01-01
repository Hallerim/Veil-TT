/**
 * Veil-TT Zero-Config Auto-Discovery Engine (v0.3.0)
 *
 * 实现“开箱即自动反全知”：
 *  1) 自动从宿主角色卡、群聊成员与近期对话中发现活跃 NPC 候选并追踪在场/离场状态；
 *  2) 通过轻量事件级探针自动捕获对话中产生的私密事件、暗中约定与平行幕后事件；
 *  3) 自动将当下在场角色设为知情、离场角色设为未知，并随分支账本无损回滚。
 */

import { shortHash } from './store.js';
import { cleanMessageText } from './context-framer.js';
import { normalizeFact } from './knowledge-policy.js';

const NARRATOR_NAMES = new Set([
    'narrator', 'system', 'assistant', 'ai', 'gm', 'dm', 'story', 'bot', 'character', 'unknown',
    '旁白', '系统', '叙事', '叙述者', '主持人', '助手', '剧情',
]);

// 群像/世界观/RPG 卡片名特征：若此类名称从未在正文里作为实体动作主语出现，则视为叙事卡壳而非在场 NPC
const WORLD_CARD_SUFFIX_RE =
    /(?:prime|rpg|mod|world|simulator|sandbox|chronicle|archive|plus|pro|max|ultra|beta|alpha|v\d+(?:\.\d+)?|模拟器|世界|剧场|剧本|合集|系统|物语|纪元|传说|酒馆|群像|后宫|攻略)$/i;

// 常见中文非人名动作主语停用词，防止把代词/时间词/景物词误抓成角色
const STOP_ENTITY_WORDS = new Set([
    '我们', '你们', '他们', '她们', '它们', '自己', '大家', '众人', '人们', '有人', '无人', '没人', '人人', '某人', '旁人', '他人', '别人', '对方',
    '此刻', '此时', '这时', '那时', '刚才', '刚刚', '现在', '如今', '今天', '今晚', '昨天', '明天', '随后', '接着', '然后', '突然', '忽然', '顿时', '立刻', '马上',
    '这里', '那里', '门外', '门内', '屋内', '室内', '走廊', '大厅', '房间', '窗外', '远处', '眼前', '身旁', '身边', '身后', '面前', '空气', '四周', '周围', '中央', '下方', '上方', '后方', '前方', '尽头', '角落', '地面', '墙皮', '铁皮', '黑夜', '夜风', '寒风', '冷风', '白雾', '雾气', '热气', '阴影', '光柱', '光束', '灯光', '月光', '满月', '黑蛇', '冰海', '寒潮', '铁罐', '麦粥', '夜宵', '电棍', '棉服', '制服', '大衣', '手电', '锅炉',
    '声音', '脚步', '目光', '眼神', '脸色', '表情', '嘴角', '眉头', '心中', '心里', '脑海', '话音', '语气', '神色', '神情', '双手', '左手', '右手', '单手', '手掌', '手指', '双脚', '左脚', '右脚', '双腿', '胳膊', '肩膀', '呼吸', '心跳', '眼眸', '瞳仁', '脊背', '胸口', '鼻尖', '身影', '身形', '视线', '视界', '意识', '神智', '血统', '权柄', '气息', '威压', '动作', '举动', '叮嘱', '香气', '碎发', '麻花辫', '脸颊',
    '湛蓝', '深蓝', '浅蓝', '淡金', '金黄', '银灰', '银白', '雪白', '惨白', '苍白', '漆黑', '乌黑', '猩红', '暗红', '通红', '墨绿', '翠绿', '昏黄',
    '一个', '两个', '三个', '那个', '这个', '某个', '所有', '一切', '什么', '怎么', '为什么', '但是', '不过', '虽然', '然而', '因为', '所以', '如果', '于是', '原本', '终于', '几乎', '仿佛', '似乎', '显然', '竟然', '居然', '一旦', '只要', '只有', '即使', '无论', '或者', '而且',
    '微微', '轻轻', '缓缓', '慢慢', '静静', '冷冷', '淡淡', '默默', '暗暗', '悄悄', '低低', '深深', '紧紧', '狠狠', '猛地', '不禁', '不由',
    '其实', '确实', '果然', '已经', '依然', '还是', '只是', '不是', '没有', '不能', '不会', '应该', '必须', '需要', '可以', '可能',
    '知道', '听见', '看见', '发现', '以为', '觉得', '认为', '想起', '记得', '明白', '了解', '相信', '怀疑', '担心', '害怕', '希望', '想要',
    '孤儿', '孩童', '孩子', '女孩', '男孩', '姑娘', '丫头', '少年', '少女', '女人', '男人', '大人', '老人', '家伙', '醉鬼', '人群', '众人', '后勤', '厨房', '宿舍', '禁闭室', '值班室', '礼拜堂', '黑天鹅港',
]);

// 显式说话人格式：{角色名}「...」 / 【角色名】“...” / 行首 角色名：“...”
const EXPLICIT_SPEAKER_RE =
    /(?:(?:\{|【|\[)([一-龥A-Za-z·]{2,12})(?:\}|】|\])\s*(?=[「『“"：:])|(?:^|\n)\s*([一-龥]{2,5}|[A-Z][a-z]{2,15})\s*[:：]\s*(?=[「『“"]))/g;

// 中文强动作/神态/生理描写引导模式（非贪婪匹配人名，仅保留明确指向有意识人物的动作/神态，杜绝物体误抓；含右引号后紧跟人物动作）
const CN_SUBJECT_ACTION_RE =
    /(?:^|[，,。！？!?\n\s“”"「」『』])([一-龥]{2,4}?)(?=(?:说道|笑道|冷笑|轻笑|低声|压低声音|问道|反问|追问|喊道|怒吼|咆哮|低语|喃喃|叹了口气|叹息|皱眉|皱起眉头|挑眉|抬头|低头|转身|回头|推开门|推门|走出|走进|走过来|走远|离开|停下脚步|点了点头|摇了摇头|咬牙|脸色|眼神|目光|拔剑|拔出|伸手|举起|冷声|沉声|轻声|淡淡地|平静地|紧张地|惊恐地|披着|提着|冲出|抓住|抓到|上前|淡金色的(?:眼眸|瞳仁|眸子)|深蓝色的(?:眼眸|瞳仁|眸子)|眼眸|瞳仁|眸子))/g;

// 中文定语修饰的人名模式（严格要求后接人物专属动作/神态，杜绝“的小脸。”“的时候，”等普通名词误报）
const CN_DE_ENTITY_RE =
    /的([一-龥]{2,4}?)(?=(?:终于跑|原本已经|立刻横跨|披着|提着|抓到|抓住|上前|淡金色的(?:眼眸|瞳仁|眸子)|深蓝色的(?:眼眸|瞳仁|眸子)|眼眸|瞳仁|脸色|眼神|目光|转身|回头|冷笑|说道|低声|皱眉|冲出|点了点头|摇了摇头|伸手|举起))/g;

// 中文对话/动作对象引导模式：例如 “对身旁的蕾娜塔说” / “对身旁的王后亲口承认” / “告诉侦探”
const CN_OBJECT_ADDRESSEE_RE =
    /(?:(?:对|向|朝|给|和|与|跟)(?:身旁的|身边的|面前的|眼前的|一旁的|角落里的)?([一-龥]{2,4}?)(?=(?:(?:亲口|亲自|偷偷|悄悄|暗自|私下|低声|轻声|冷声|沉声|大声|微微|缓缓)?(?:说|道|低语|承认|耳语|招手|摇头|点头|笑道|问道|提醒|保证|解释|递|塞|示意)))|(?:告诉|提醒|警告|询问|质问|交给|塞给|递给)([一-龥]{2,4}?)(?=[，,。！？!?\s：:的说一那这把]))/g;

const MODIFIER_NOISE_RE = /(?:亲口|亲自|低声|轻声|冷声|沉声|大声|暗自|偷偷|悄悄|私下|突然|忽然|微微|缓缓|轻轻|静静|淡淡|转身|回头|走远|离开|原本|终于|立刻|猛地|淡金|深蓝|苍白|瘦削|细瘦|宽大|厚重|冰冷|温热)/;

// 绝对非单个具名人物的尾字（复数“们”、介词及纯空间/器物/物理量尾字，注意保留“衣/雪/风/光/影”等常见人名尾字）
const NON_PERSON_SUFFIX_RE = /[们的了着吗呢吧啊哦嘛啦压被把将向对从往在处里外内旁边间廊厅室房门窗墙灯罐瓶杯棍靴鞋服帽味感气雾声]$/;

const EN_STOP_WORDS = new Set([
    'the', 'he', 'she', 'they', 'we', 'you', 'it', 'this', 'that', 'these', 'those', 'there', 'here',
    'someone', 'anyone', 'everyone', 'nobody', 'somebody', 'everybody', 'people', 'others', 'another',
    'then', 'now', 'soon', 'later', 'suddenly', 'quietly', 'softly', 'slowly', 'finally', 'meanwhile',
    'however', 'though', 'although', 'because', 'before', 'after', 'while', 'when', 'where', 'inside', 'outside',
    'just', 'only', 'still', 'already', 'never', 'always', 'perhaps', 'maybe', 'nothing', 'something',
    'voice', 'shadow', 'figure', 'person', 'stranger', 'guard', 'narrator', 'system', 'chapter', 'scene',
]);

// 英文强动作与对话对象模式：例如 "Arthur turned away" / "Elena whispered to Marcus"
const EN_SUBJECT_ACTION_RE =
    /\b([A-Z][a-z]{2,15})\s+(?:said|whispered|murmured|asked|replied|answered|laughed|smiled|frowned|nodded|shook|turned|walked|stepped|left|entered|opened|closed|pointed|stared|glanced|sighed|shouted|yelled|admitted|confessed|told)\b/g;

const EN_OBJECT_ADDRESSEE_RE =
    /\b(?:to|toward|towards|at|with|told|asked|warned|reminded|handed|gave)\s+([A-Z][a-z]{2,15})\b/g;

function extractPlayerSelfAliases(chat = [], playerName = '') {
    const aliases = new Set();
    if (playerName) {
        const cleanP = String(playerName).trim().toLowerCase();
        if (cleanP) aliases.add(cleanP);
    }
    for (const msg of chat || []) {
        if (!msg || !msg.is_user) continue;
        const text = String(msg.mes ?? msg.content ?? '');
        if (!text) continue;
        // 提取玩家开局档案中声明的主角本名（如“主角身份：安娜塔西亚·谢韦尔斯卡娅”）
        const idMatch = text.match(/主角(?:身份|姓名|名字|名称)?[:：]\s*([一-龥A-Za-z·]{2,20})/);
        if (idMatch?.[1]) {
            const full = idMatch[1].trim();
            aliases.add(full.toLowerCase());
            const firstPart = full.split('·')[0];
            if (firstPart && firstPart.length >= 2) aliases.add(firstPart.toLowerCase());
        }
        // 提取主角昵称（如“喜欢别人亲昵地喊她“塔莎”” / “昵称：塔莎”）
        const nickRe = /(?:昵称|小名|代号|喊她|喊他|叫她|叫他|唤她|唤他)[:：为成]?\s*[“"「『]?([一-龥A-Za-z]{2,8})[”"」』]?/g;
        let nm;
        while ((nm = nickRe.exec(text)) !== null) {
            if (nm[1]) aliases.add(nm[1].trim().toLowerCase());
        }
    }
    return aliases;
}

function isValidEntityName(name, playerAliases = new Set(), ignoredSet = new Set()) {
    const clean = String(name || '').trim();
    if (!clean || clean.length < 2 || clean.length > 16) return false;
    const lower = clean.toLowerCase();
    if (NARRATOR_NAMES.has(lower)) return false;
    if (playerAliases.has(lower)) return false;
    for (const pa of playerAliases) {
        if (pa.length >= 2 && (lower.startsWith(pa) || pa.startsWith(lower))) return false;
    }
    if (ignoredSet.has(lower)) return false;
    if (/^[a-zA-Z]+$/.test(clean)) {
        if (clean.length < 3 || EN_STOP_WORDS.has(lower)) return false;
        return true;
    }
    if (STOP_ENTITY_WORDS.has(clean)) return false;
    if (MODIFIER_NOISE_RE.test(clean)) return false;
    // 剔除以代词、虚词或明显动作副词开头的伪主语（如“我压”“他轻”“你低”）
    if (/^[我你他她它咱俺的了着在把被对向从与和将不没很太更最也又都就还却只才已仍再正]/.test(clean)) return false;
    if (NON_PERSON_SUFFIX_RE.test(clean)) return false;
    return true;
}

function isDuplicateOfExisting(name, existingNamesList) {
    const lower = String(name || '').trim().toLowerCase();
    for (const ex of existingNamesList) {
        if (!ex) continue;
        if (lower === ex) return true;
        // 拦截“王后亲口”“公爵微笑”等以已有角色名为前缀的伪派生幽灵角色，或“黑天鹅港护士长”与“护士长”重叠
        if (ex.length >= 2 && (lower.startsWith(ex) || lower.endsWith(ex))) return true;
    }
    return false;
}

function countOccurrences(haystack, needle) {
    if (!haystack || !needle) return 0;
    let count = 0;
    let pos = 0;
    while ((pos = haystack.indexOf(needle, pos)) !== -1) {
        count += 1;
        pos += needle.length;
    }
    return count;
}

/**
 * 从宿主角色信息与近期聊天自动发现追踪人物候选（纯本地零成本）
 */
export function discoverCharactersFromContext({
    hostCharacterNames = [],
    chat = [],
    existingCharacters = [],
    ignoredNames = [],
    playerName = '',
    maxAutoCharacters = 8,
}) {
    const ignoredSet = new Set((ignoredNames || []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));
    const playerAliases = extractPlayerSelfAliases(chat, playerName);
    const existingSet = new Set();
    for (const c of existingCharacters || []) {
        existingSet.add(String(c.name || '').trim().toLowerCase());
        for (const a of c.aliases || []) existingSet.add(String(a || '').trim().toLowerCase());
    }

    const existingList = [...existingSet];
    const existingAutoCount = (existingCharacters || []).filter((c) => c.autoDiscovered).length;
    const budget = Math.max(0, maxAutoCharacters - existingAutoCount);
    if (budget === 0) return [];

    const recent = (chat || []).slice(-12);
    const cleanedEntries = [];
    for (const msg of recent) {
        if (!msg || msg.is_system) continue;
        const cleaned = cleanMessageText(msg.mes ?? msg.content ?? '');
        cleanedEntries.push({ msg, cleaned });
    }
    const combinedText = cleanedEntries.map((x) => x.cleaned).filter(Boolean).join('\n');

    const candidateScores = new Map(); // name -> score

    const addScore = (name, delta) => {
        const clean = String(name || '').trim();
        if (!isValidEntityName(clean, playerAliases, ignoredSet)) return;
        if (isDuplicateOfExisting(clean, existingList)) return;
        candidateScores.set(clean, (candidateScores.get(clean) || 0) + delta);
    };

    // 1. 宿主当前角色卡名 / 群聊成员名（过滤群像/世界观/RPG 叙事卡壳名）
    for (const rawName of hostCharacterNames || []) {
        const clean = String(rawName || '').trim();
        if (WORLD_CARD_SUFFIX_RE.test(clean) && countOccurrences(combinedText, clean) === 0) continue;
        addScore(clean, 10);
    }

    // 2. 近期聊天消息的发言者名、显式说话人标签、高频文学动作主语
    for (const { msg, cleaned } of cleanedEntries) {
        if (!msg.is_user && msg.name) {
            const spk = String(msg.name).trim();
            if (!(WORLD_CARD_SUFFIX_RE.test(spk) && countOccurrences(combinedText, spk) === 0)) {
                addScore(spk, 6);
            }
        }
        if (!cleaned) continue;

        EXPLICIT_SPEAKER_RE.lastIndex = 0;
        let m;
        while ((m = EXPLICIT_SPEAKER_RE.exec(cleaned)) !== null) {
            const cand = m[1] || m[2];
            if (cand) addScore(cand, 6);
        }

        CN_SUBJECT_ACTION_RE.lastIndex = 0;
        while ((m = CN_SUBJECT_ACTION_RE.exec(cleaned)) !== null) {
            addScore(m[1], 2);
        }

        CN_DE_ENTITY_RE.lastIndex = 0;
        while ((m = CN_DE_ENTITY_RE.exec(cleaned)) !== null) {
            const cand = m[1];
            // “的+人名”模式必须要求该词在近期正文中出现 >= 2 次，杜绝偶发普通名词误报
            if (cand && countOccurrences(combinedText, cand) >= 2) {
                addScore(cand, 2);
            }
        }

        CN_OBJECT_ADDRESSEE_RE.lastIndex = 0;
        while ((m = CN_OBJECT_ADDRESSEE_RE.exec(cleaned)) !== null) {
            const cand = m[1] || m[2];
            if (cand) addScore(cand, 2);
        }

        EN_SUBJECT_ACTION_RE.lastIndex = 0;
        while ((m = EN_SUBJECT_ACTION_RE.exec(cleaned)) !== null) {
            addScore(m[1], 2);
        }

        EN_OBJECT_ADDRESSEE_RE.lastIndex = 0;
        while ((m = EN_OBJECT_ADDRESSEE_RE.exec(cleaned)) !== null) {
            addScore(m[1], 2);
        }
    }

    // 合并同源候选（例如同时出现“护士长”与“黑天鹅港护士长”时保留更简洁的核心称呼并累加权重）
    const rawRanked = [...candidateScores.entries()]
        .filter(([, score]) => score >= 2)
        .sort((a, b) => b[1] - a[1]);

    const merged = [];
    for (const [name, score] of rawRanked) {
        const lower = name.toLowerCase();
        const existingIdx = merged.findIndex(([exName]) => {
            const exLower = exName.toLowerCase();
            return exLower.length >= 2 && (lower.endsWith(exLower) || exLower.endsWith(lower) || lower.startsWith(exLower));
        });
        if (existingIdx >= 0) {
            // 优先保留更短的核心称呼（如“护士长”替代“黑天鹅港护士长”）
            const [exName, exScore] = merged[existingIdx];
            const preferred = name.length < exName.length ? name : exName;
            merged[existingIdx] = [preferred, exScore + score];
        } else {
            merged.push([name, score]);
        }
    }

    const ranked = merged.sort((a, b) => b[1] - a[1]).slice(0, budget);

    return ranked.map(([name]) => ({
        id: `auto_c_${shortHash(name).slice(0, 8)}`,
        name,
        aliases: [],
        isPlayer: false,
        present: false,
        initialPresent: false,
        autoDiscovered: true,
        presenceVerified: false,
    }));
}

const SECRET_SIGNAL_RE =
    /(?:秘密|真相|瞒着|隐瞒|暗中|私下|悄悄|偷偷|低声|压低声音|没人看见|无人看见|挡住.{0,8}视线|掩护|偷跑|逃出|禁闭|藏起|偷藏|暗格|密信|毒酒|权柄|回溯|悬停|倒流|约定|交易|亲口承认|别告诉|别让|绝不能|secret|whisper|hidden|confess|hide)/i;

function pickAutoSecretEvents(mainEvents, limit) {
    if (mainEvents.length <= limit) return mainEvents;
    if (limit <= 1) return [mainEvents[mainEvents.length - 1]];

    const pickedIdx = new Set();
    // 1. 优先挑出高信号私密/隐蔽事件（最多占一半配额，确保长文前中段秘密绝不被 slice(-3) 丢弃）
    const signalQuota = Math.max(1, Math.ceil(limit / 2));
    const scored = mainEvents
        .map((ev, idx) => ({ idx, hit: SECRET_SIGNAL_RE.test(ev.text || '') ? 1 : 0 }))
        .filter((x) => x.hit > 0);
    for (const s of scored.slice(0, signalQuota)) {
        pickedIdx.add(s.idx);
    }

    // 2. 剩余名额采用首-中-尾均衡采样补足
    for (let i = 0; i < limit && pickedIdx.size < limit; i++) {
        const idx = Math.round((i * (mainEvents.length - 1)) / (limit - 1));
        pickedIdx.add(idx);
    }
    for (let idx = mainEvents.length - 1; idx >= 0 && pickedIdx.size < limit; idx--) {
        pickedIdx.add(idx);
    }

    return [...pickedIdx].sort((a, b) => a - b).map((idx) => mainEvents[idx]);
}

/**
 * 构建事件级“自动私密事件捕获”探针（0 输出 token，顺路合并在同一次 Decisions 请求里）
 */
export function buildAutoSecretProbes(events = [], options = {}) {
    const questions = {};
    const probeMap = {};
    const maxEventChecks = Math.max(1, Number(options.maxEventChecks) || 4);

    const mainEvents = (events || []).filter((e) => e.scene !== 'meanwhile' && e.channel !== 'ooc' && e.channel !== 'inner');
    const mwEvents = (events || []).filter((e) => e.scene === 'meanwhile' && e.channel !== 'ooc');

    const pickedMain = pickAutoSecretEvents(mainEvents, maxEventChecks);
    for (const ev of pickedMain) {
        if (!ev.text || ev.text.length < 8) continue;
        const qId = `as_sec_${ev.id}`;
        questions[qId] = {
            type: 'noul',
            instructions: `仅针对主场景事件 [${ev.id}]：它是否首次产生了 <CANON_STATE> 已有秘密清单中尚未记录的全新私密/隐蔽事件（如私密坦白、隐藏真相、暗中交易、秘密约定、暗中掩护/包庇、偷藏物品、私下动用隐藏能力等仅限局内人知晓的新内幕）？如果只是延续或复述已有秘密，或仅为公开日常对话/广播/纯风景描写，请判 false。`,
            criteria: {
                true_description: `[${ev.id}] 首次产生了一个全新秘密、暗中约定、暗中掩护/包庇、偷藏物件、私下施展隐藏能力或局外人不应知晓的新内幕。`,
                false_description: `[${ev.id}] 只是普通日常寒暄、全员可见的公开广播/大场面、常规动作、或仅在提及/延续 <CANON_STATE> 中早已记录过的旧秘密。`,
            },
        };
        probeMap[qId] = { kind: 'auto_secret_main', eventId: ev.id, text: ev.text, scene: 'main' };
    }

    // 平行幕后场景事件：天然与主场景物理隔绝，只要包含实质剧情事件即自动捕获为隔离秘密！
    for (const ev of mwEvents.slice(0, 2)) {
        if (!ev.text || ev.text.length < 8) continue;
        const qId = `as_mw_${ev.id}`;
        questions[qId] = {
            type: 'noul',
            instructions: `仅针对平行幕后场景 [${ev.id}]：它是否描写了发生在主场景之外的具体行动、密谋、对话或关键事件（主场景角色绝不应该知道）？`,
            criteria: {
                true_description: `[${ev.id}] 描写了主场景之外实际发生的角色对话、密谋、计划或具体行动。`,
                false_description: `[${ev.id}] 仅为纯风景空镜或无实质信息的过渡描写。`,
            },
        };
        probeMap[qId] = { kind: 'auto_secret_mw', eventId: ev.id, text: ev.text, scene: 'meanwhile' };
    }

    return { questions, probeMap };
}

/**
 * 评估自动私密事件探针，生成可随分支账本回滚的 autoFacts 与初始知情权分配
 */
export function evaluateAutoSecretDetections({
    answers = {},
    probeMap = {},
    ledger = null,
    presenceMap = new Map(),
    mwPresenceMap = new Map(),
    sceneSummary = null,
    originNodeKey = '',
    ignoredFactIds = [],
    threshold = 0.78,
}) {
    const addedFacts = [];
    const beliefUpdates = {};

    const realityLayer = sceneSummary?.realityLayer || 'main_reality';
    const realityAccepted = sceneSummary ? sceneSummary.realityAccepted !== false : true;
    if (!realityAccepted || realityLayer !== 'main_reality') {
        return { addedFacts, beliefUpdates };
    }

    const ignoredSet = new Set(ignoredFactIds || []);
    const existingFactIds = new Set((ledger?.facts || []).map((f) => f.id));
    const existingTruths = (ledger?.facts || []).map((f) => String(f.truth || '').trim());
    const characters = (ledger?.characters || []).filter((c) => !c.isPlayer);

    for (const [qId, info] of Object.entries(probeMap)) {
        const p = answers?.[qId]?.noul;
        if (typeof p !== 'number' || !Number.isFinite(p) || p < threshold) continue;

        // 对主场景事件额外检查公开可见性（若本轮有对应的 ev_XXX_public 探针且明确低于 0.55，说明属于未公开心理/隐秘动作，不授给在场他人！）
        if (info.scene === 'main' && info.eventId) {
            const pubAns = answers?.[`ev_${info.eventId}_public`]?.noul;
            if (typeof pubAns === 'number' && Number.isFinite(pubAns) && pubAns < 0.55) {
                continue;
            }
        }

        const cleanTruth = String(info.text || '').trim().slice(0, 120);
        if (cleanTruth.length < 8) continue;

        // 幂等去重：已有相同或高度重叠的秘密则不重复创建
        const factId = `auto_f_${shortHash(cleanTruth).slice(0, 8)}`;
        if (ignoredSet.has(factId) || existingFactIds.has(factId)) continue;
        if (existingTruths.some((t) => t && (t.includes(cleanTruth.slice(0, 18)) || cleanTruth.includes(t.slice(0, 18))))) {
            continue;
        }

        const isMw = info.scene === 'meanwhile';

        // 只有当存在信息不对称（平行场景，或者主场景确实有离场角色，或者明确属于私下秘密）时注册
        const hasAbsentChar = characters.some((ch) => {
            const pr = isMw
                ? mwPresenceMap.has(ch.id) ? mwPresenceMap.get(ch.id) : 0
                : presenceMap.has(ch.id) ? presenceMap.get(ch.id) : ch.present ? 0.85 : 0.1;
            return pr < 0.45;
        });

        // 即使当前所有已追踪角色都在场，高置信私密事件 (>= 0.85) 也值得记录，以便后续新入场角色自动受防全知保护
        if (!isMw && !hasAbsentChar && p < 0.85) continue;

        const shortTitle = cleanTruth.replace(/[“"”‘'’\s]+/g, '').slice(0, 14);
        const fact = normalizeFact({
            id: factId,
            title: `${isMw ? '幕后事件' : '私密事件'}：${shortTitle}${cleanTruth.length > 14 ? '…' : ''}`,
            publicLabel: isMw ? '另一处发生的不明动静' : '某件私下发生的异常之事',
            truth: cleanTruth,
            clues: [],
            sensitivity: 'secret',
        });
        fact.autoDiscovered = true;
        fact.originNodeKey = originNodeKey;
        fact.originScene = info.scene;

        addedFacts.push(fact);
        existingFactIds.add(factId);
        existingTruths.push(cleanTruth);

        // 自动分配知情权：当下身处对应场景的角色自动获知，未在场角色保持 unaware！
        for (const ch of characters) {
            const pr = isMw
                ? mwPresenceMap.has(ch.id) ? mwPresenceMap.get(ch.id) : 0
                : presenceMap.has(ch.id) ? presenceMap.get(ch.id) : ch.present ? 0.85 : 0.1;

            if (pr >= 0.65) {
                beliefUpdates[`${ch.id}::${factId}`] = {
                    awareness: 'known',
                    maxClueLevel: -1,
                    acquiredClueIds: [],
                    knowsTruth: true,
                    falseText: '',
                    evidence: `自动捕获：事件发生时身处${isMw ? '平行场景' : '现场'}`,
                    locked: false,
                    updatedAt: Date.now(),
                };
            }
        }
    }

    return { addedFacts, beliefUpdates };
}
