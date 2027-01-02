/**
 * Veil-TT Zero-Config Auto-Discovery Engine
 *
 * 实现“开箱即自动反全知”：
 *  1) 自动从宿主角色卡、群聊成员与近期对话中发现活跃 NPC 候选并追踪在场/离场状态；
 *  2) 通过轻量事件级探针自动捕获对话中产生的私密事件、暗中约定与平行幕后事件；
 *  3) 自动将当下在场角色设为知情、离场角色设为未知，并随分支账本无损回滚。
 */

import { availableProbeId } from './probe-engine.js';
import { shortHash } from './store.js';
import { cleanMessageText } from './context-framer.js';
import { normalizeFact } from './knowledge-policy.js';

// 比较键只用于匹配，显示名与别名保留原文。
const TRADITIONAL_NAME_CHARS = new Map(
    `
    瑪玛 麗丽 亞亚 爾尔 凱凯 薩萨 蘭兰 潔洁 華华 國国 風风 雲云 龍龙 鳳凤 劍剑 靈灵 聖圣 戰战 鐵铁 銀银
    鐘钟 陳陈 趙赵 孫孙 張张 劉刘 楊杨 黃黄 吳吴 鄭郑 謝谢 葉叶 蘇苏 盧卢 蕭萧 關关 陸陆 馬马 許许 鄧邓
    韓韩 馮冯 羅罗 韋韦 喬乔 歐欧 陽阳 東东 長长 門门 開开 見见 貝贝 車车 鳥鸟 魚鱼 麥麦 齊齐 齒齿 澤泽
    淵渊 嵐岚 塵尘 夢梦 遙遥 寧宁 靜静 櫻樱 蓮莲 藍蓝 紅红 綠绿 愛爱 義义 禮礼 樂乐 書书 畫画 詩诗 韻韵
    語语 軒轩 輝辉 曉晓 霧雾 電电 陰阴 俠侠 師师 爺爷 將将 軍军 帥帅 衛卫 醫医 藥药 館馆 閣阁 樓楼 宮宫
    鎮镇 島岛 寶宝 環环 鏡镜 燈灯 燭烛 陣阵 訣诀 錄录 記记 傳传 說说 話话 聲声 淚泪 嘆叹 驚惊 憂忧 懼惧
    覺觉 飛飞 躍跃 來来 歸归 還还 離离 別别 滅灭 絕绝 無无 盡尽 極极 巔巅 獄狱 紀纪 歲岁 時时 間间 點点
    線线 體体 與与 為为 於于 從从 對对 讓让 給给 這这 裡里 裏里 後后 發发 髮发 復复 複复 變变 轉转 換换
    動动 進进 啟启 閉闭 斷断 續续 連连 總总 結结 實实 虛虚 惡恶 醜丑 強强 舊旧 遠远 內内 邊边 頭头 腦脑
    腳脚 鬚须 鱗鳞 絲丝 繩绳 鏈链 鎖锁 鑰钥 牆墙 頂顶 階阶 橋桥 園园 灣湾 峽峡 嶺岭 嶽岳 巖岩 礦矿 銅铜
    錫锡 鉛铅 鋼钢 鑽钻 幹干 種种 穀谷 麵面 釀酿 湯汤 煙烟 燼烬 剛刚 頓顿 緊紧 緩缓 頃顷 奧奥 維维 鍾钟
    圖图 庫库 譚谭 聶聂 駱骆 曠旷 斕斓 懷怀 慶庆 煒炜 榮荣 傑杰 鵬鹏 鶴鹤 鴻鸿 濤涛 瀾澜 當当 鶯莺
    `.trim().split(/\s+/).map((pair) => [pair[0], pair[1]]),
);
const TRADITIONAL_NAME_RE = new RegExp('[' + [...TRADITIONAL_NAME_CHARS.keys()].join('') + ']', 'g');

function foldTraditionalChars(text) {
    return text.replace(TRADITIONAL_NAME_RE, (ch) => TRADITIONAL_NAME_CHARS.get(ch));
}

export function normalizeCharacterName(name) {
    return foldTraditionalChars(String(name || '').trim().toLowerCase());
}

export function equivalentCharacterNames(left, right) {
    const a = String(left || '').trim().toLowerCase();
    const b = String(right || '').trim().toLowerCase();
    if (!a || normalizeCharacterName(a) !== normalizeCharacterName(b)) return false;
    // 两个不同的繁体字可能映射到同一个简体字。
    return !a.split('').some((ch, i) =>
        ch !== b[i] && TRADITIONAL_NAME_CHARS.has(ch) && TRADITIONAL_NAME_CHARS.has(b[i]));
}

const NARRATOR_NAMES = new Set([
    'narrator', 'system', 'assistant', 'ai', 'gm', 'dm', 'story', 'bot', 'character', 'unknown',
    '旁白', '系统', '叙事', '叙述者', '主持人', '助手', '剧情',
]);

// 群像/世界观/RPG 卡片名特征：若此类名称从未在正文里作为实体动作主语出现，则视为叙事卡壳而非在场 NPC
const WORLD_CARD_SUFFIX_RE =
    /(?:prime|rpg|mod|world|simulator|sandbox|chronicle|archive|plus|pro|max|ultra|beta|alpha|v\d+(?:\.\d+)?|模拟器|世界(?:观|志)?|剧场|剧本|合集|系统|物语|纪元|传说|酒馆|群像|后宫|攻略|冒险录|设定集)$/i;

const TIME_ENTITY_WORDS = [
    '此刻', '此时', '这时', '那时', '刚才', '刚刚', '现在', '如今', '今天', '今晚', '昨天', '明天', '随后', '接着', '然后', '突然', '忽然', '顿时', '立刻', '马上',
    '昨晚', '明晚', '昨夜', '今夜', '明夜', '今早', '昨早', '明早', '当晚', '当天', '当日', '次日', '次晨', '翌日', '隔天', '前夜', '后夜',
    '片刻', '顷刻', '瞬间', '半晌', '许久', '良久', '不久', '一会儿', '稍后', '稍早', '其后', '此后', '此前', '过后', '随即', '旋即', '转眼', '转瞬', '顷刻间', '与此同时', '方才',
    '清晨', '凌晨', '拂晓', '黎明', '上午', '中午', '午后', '下午', '傍晚', '黄昏', '入夜', '深夜', '半夜', '午夜',
];
const TIME_SUBJECT_PREFIX_RE = new RegExp('^(?:' +
    [...TIME_ENTITY_WORDS].sort((a, b) => b.length - a.length).join('|') + ')');

// 常见中文非人名动作主语停用词，防止把代词/时间词/景物词误抓成角色
const STOP_ENTITY_WORDS = new Set([
    '我们', '你们', '他们', '她们', '它们', '自己', '大家', '众人', '人们', '有人', '无人', '没人', '人人', '某人', '旁人', '他人', '别人', '对方',
    ...TIME_ENTITY_WORDS,
    '这里', '那里', '门外', '门内', '屋内', '室内', '走廊', '大厅', '房间', '窗外', '远处', '眼前', '身旁', '身边', '身后', '面前', '空气', '四周', '周围', '中央', '下方', '上方', '后方', '前方', '尽头', '角落', '地面', '墙皮', '铁皮', '黑夜', '夜风', '寒风', '冷风', '白雾', '雾气', '热气', '阴影', '光柱', '光束', '灯光', '月光', '满月', '黑蛇', '冰海', '寒潮', '铁罐', '麦粥', '夜宵', '电棍', '棉服', '制服', '大衣', '手电', '锅炉',
    '声音', '脚步', '目光', '眼神', '脸色', '表情', '嘴角', '眉头', '心中', '心里', '脑海', '话音', '语气', '神色', '神情', '双手', '左手', '右手', '单手', '手掌', '手指', '双脚', '左脚', '右脚', '双腿', '胳膊', '肩膀', '呼吸', '心跳', '眼眸', '瞳仁', '脊背', '胸口', '鼻尖', '身影', '身形', '视线', '视界', '意识', '神智', '血统', '权柄', '气息', '威压', '动作', '举动', '叮嘱', '香气', '碎发', '麻花辫', '脸颊',
    '湛蓝', '深蓝', '浅蓝', '淡金', '金黄', '银灰', '银白', '雪白', '惨白', '苍白', '漆黑', '乌黑', '猩红', '暗红', '通红', '墨绿', '翠绿', '昏黄',
    '一个', '两个', '三个', '那个', '这个', '某个', '所有', '一切', '什么', '怎么', '为什么', '但是', '不过', '虽然', '然而', '因为', '所以', '如果', '于是', '原本', '终于', '几乎', '仿佛', '似乎', '显然', '竟然', '居然', '一旦', '只要', '只有', '即使', '无论', '或者', '而且',
    '微微', '轻轻', '缓缓', '慢慢', '静静', '冷冷', '淡淡', '默默', '暗暗', '悄悄', '低低', '深深', '紧紧', '狠狠', '猛地', '不禁', '不由',
    '其实', '确实', '果然', '已经', '依然', '还是', '只是', '不是', '没有', '不能', '不会', '应该', '必须', '需要', '可以', '可能',
    '知道', '听见', '看见', '发现', '以为', '觉得', '认为', '想起', '记得', '明白', '了解', '相信', '怀疑', '担心', '害怕', '希望', '想要',
    '起身', '站起', '坐下', '咧嘴', '蹙眉', '皱眉', '挑眉', '快步', '慢步', '力道', '变化', '漫天', '绯红', '一双', '半步', '转身', '抬头', '低头',
    '重新', '再次', '自然', '连忙', '急忙', '赶紧', '赶忙', '干脆', '索性', '直接', '顺手', '随手', '刻意', '故意', '无意', '悄然', '猛然', '骤然', '陡然', '倏然', '忽而',
    '下意识', '忍不住', '顺势', '反手', '随口', '脱口', '试探', '犹豫', '迟疑', '勉强', '沉默', '停顿', '开口', '闭口', '叹气', '喘息', '咽下', '吐出',
    '仰头', '仰面', '侧头', '歪头', '偏头', '垂眸', '抬眸', '垂眼', '抬眼', '眯眼', '闭眼', '睁眼', '眨眼', '抿唇', '咬唇', '撇嘴',
    '耸肩', '摊手', '摆手', '挥手', '招手', '抬手', '伸出', '收回', '攥紧', '握紧', '松开', '俯身', '弯腰', '侧身', '颔首', '踱步', '迈步', '停步', '驻足', '僵住', '怔住', '愣住',
    '孤儿', '孩童', '孩子', '女孩', '男孩', '姑娘', '丫头', '少年', '少女', '女人', '男人', '大人', '老人', '家伙', '醉鬼', '人群', '众人', '后勤', '厨房', '宿舍', '禁闭室', '值班室', '礼拜堂', '黑天鹅港',
    '柔和', '推门', '温声', '笑意', '蓝紫色', '擦干后',
]);

// 显式说话人/分镜人物格式：{角色名}「...」 / 【角色名】“...” / 行首 角色名：“...” 或 角色名:分镜叙述
const EXPLICIT_SPEAKER_RE =
    /(?:(?:\{|【|\[)([一-龥A-Za-z·]{2,12})(?:\}|】|\])\s*(?=[「『“"：:])|(?:^|\n)\s*([一-龥]{2,4}|[A-Z][a-z]{2,15})\s*[:：]\s*(?=[「『“"一-龥A-Za-z]))/g;

// 中文强动作/神态/生理描写引导模式（非贪婪匹配人名，仅保留明确指向有意识人物的动作/神态，杜绝物体误抓；含右引号后紧跟人物动作）
const CN_SUBJECT_ACTION_RE =
    /(?:^|[，,。！？!?；;\s“”"「」『』])((?![把将被向朝对从往在的])[一-龥]{2,4}?)(?=(?:说道|笑道|冷笑|轻笑|低声|压低声音|问道|反问|追问|喊道|怒吼|咆哮|低语|喃喃|叹了口气|叹息|皱眉|皱起眉头|挑眉|抬头|低头|转身|回头|迎(?:上前|上来|过去|了上来|向|着)|推开门|推门|走出|走进|走过来|走远|离开|停下脚步|点了点头|摇了摇头|咬牙|脸色|眼神|目光|拔剑|拔出|伸手|举起|冷声|沉声|轻声|淡淡地|平静地|紧张地|惊恐地|披着|提着|冲出|抓住|抓到|上前|淡金色的(?:眼眸|瞳仁|眸子)|深蓝色的(?:眼眸|瞳仁|眸子)|眼眸|瞳仁|眸子))/g;

// 中文定语修饰的人名模式（严格要求后接人物专属动作/神态，杜绝“的小脸。”“的时候，”等普通名词误报）
const CN_DE_ENTITY_RE =
    /的([一-龥]{2,4}?)(?=(?:终于跑|原本已经|立刻横跨|披着|提着|抓到|抓住|上前|淡金色的(?:眼眸|瞳仁|眸子)|深蓝色的(?:眼眸|瞳仁|眸子)|眼眸|瞳仁|脸色|眼神|目光|转身|回头|冷笑|说道|低声|皱眉|冲出|点了点头|摇了摇头|伸手|举起))/g;

// 中文对话/动作对象引导模式（禁用裸单字“道/说”，彻底杜绝“梦道/剑道/甬道/传说”截断误报！）
const CN_OBJECT_ADDRESSEE_RE =
    /(?:(?:对|向|朝|给|和|与|跟)(?:身旁的|身边的|面前的|眼前的|一旁的|角落里的)?((?![把被的])[一-龥]{2,4}?)(?=(?:(?:亲口|亲自|偷偷|悄悄|暗自|私下|低声|轻声|冷声|沉声|大声|微微|缓缓)?(?:说道|说了一|说了声|说[：:“"「『]|低语|承认|耳语|招手|摇头|点头|笑道|问道|提醒|保证|解释|递给|塞给|示意)))|(?:告诉|提醒|警告|询问|质问|交给|塞给|递给)((?![把被的])[一-龥]{2,4}?)(?=[，,。！？!?；;\s：:]|$|说(?:道|了|[:：])|一[句声件张封把份条本杯块颗个]|[这那][件封张份条个本把]|把[手门纸信]))/g;

const MODIFIER_WORDS = new Set([
    '亲口', '亲自', '低声', '轻声', '冷声', '沉声', '大声', '暗自', '偷偷', '私下', '瘦削', '细瘦', '宽大', '厚重',
    '冰冷', '温热', '像是', '炼制', '自创', '百倍', '一下', '一声', '一步', '一眼', '一口', '一阵', '一会', '起来',
    '下去', '出来', '进去', '过来', '过去', '不住', '没能', '无法', '只能', '只好', '却是', '便是', '则是',
]);
const MODIFIER_PHRASE_RE = /^(?:(?:自然|平静|平淡|冷静|缓慢|飞快|认真|严肃|紧张|惊恐|轻柔|小心|轻快|郑重|悄然|猛然|突兀|生硬|很快)地|(?:微微|缓缓|轻轻|静静|淡淡|慢慢|悄悄|偷偷|下意识|忍不住|连忙|重新|顺手|随手)[一-龥]{1,4}|(?:低声|轻声|冷声|沉声|大声|亲口|突然|忽然|刚刚)(?:[地的]|[问说笑答喊道]{1,2})?)$/;
const ACTION_PHRASE_RE = /^(?:([一-龥])[了一]\1|[仰低抬歪偏侧望眯抿咬提抱拉撑靠站坐蹲想着看笑折推握拿捏举伸抓盯垂听端摇点停等转穿披走跑跃迈眨顿闻摸拍叹说问][了着](?:[一-龥]{0,3})|[折推拉放拿看听笑喊走跑迈跳转抬低停翻摸伸退进][一-龥]{0,2}(?:一下|一声|一步|一眼|起来|下去|出来|进去|过来|过去)|(?:放在|搁在|摆在|落在|站在|坐在|望向|看向|转向)[一-龥]{0,4})$/;
const FRAGMENT_NOISE_RE = /^(?:[我你他她它咱俺的了着把被地得][一-龥]+|[将对向朝从往在](?:纸|门|窗|桌|墙|地|远处|四周|身后|眼前)[一-龥]{0,3}|(?:窗外|门外|身后|四周|前方|远处)(?:看|望|走|瞧|张望)|(?:不|没|很|太|也|又|都|就|还|却|只|才|已|再|正)(?:[轻重低高冷热慢急]|[想问说看听站坐走笑哭忙要能会敢]|[一-龥]地)|[一二三四五六七八九十百千万半](?:[个双名位条张只件步声阵眼口次转]|[两三四五六七八九十百千万])[一-龥]{0,3}|[一-龥]+[们的了着吗呢吧啊哦嘛啦])$/;
const NARRATIVE_FRAGMENT_RE = /^(?:(?:方才|刚才)?[那这](?:名|位|个|些|人)[一-龥]{0,2}|只(?:轻轻|微微|缓缓|静静|淡淡|稍稍)|带着[一-龥]{0,2}|又[将把][一-龥]{0,2}|[红橙黄绿青蓝紫黑白灰银金]{1,3}色)$/u;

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
        const cleanP = normalizeCharacterName(playerName);
        if (cleanP) aliases.add(cleanP);
    }
    for (const msg of chat || []) {
        if (!msg || !msg.is_user || msg.is_system) continue;
        const text = cleanMessageText(msg.mes ?? msg.content ?? '');
        if (!text) continue;
        // 提取玩家开局档案中声明的主角本名（如“主角身份：安娜塔西亚·谢韦尔斯卡娅”）
        const idMatch = text.match(/主角(?:身份|姓名|名字|名称)?[:：]\s*([一-龥A-Za-z·]{2,20})/);
        if (idMatch?.[1]) {
            const full = idMatch[1].trim();
            aliases.add(normalizeCharacterName(full));
            const firstPart = full.split('·')[0];
            if (firstPart && firstPart.length >= 2) aliases.add(normalizeCharacterName(firstPart));
        }
        // 提取主角昵称（如“喜欢别人亲昵地喊她“塔莎”” / “昵称：塔莎”）
        const nickRe = /(?:昵称|小名|代号|喊她|喊他|叫她|叫他|唤她|唤他)[:：为成]?\s*[“"「『]?([一-龥A-Za-z]{2,8})[”"」』]?/g;
        let nm;
        while ((nm = nickRe.exec(text)) !== null) {
            if (nm[1]) aliases.add(normalizeCharacterName(nm[1]));
        }
    }
    return aliases;
}

/**
 * 判断名称是否明显属于非人名噪声（副词、动补短语、虚词、场景物体等），供候选过滤与旧账本一键清理共用
 */
export function isLikelyNonPersonNoise(name) {
    const clean = String(name || '').trim();
    if (!clean || clean.length < 2 || clean.length > 16) return true;
    const lower = normalizeCharacterName(clean);
    if (NARRATOR_NAMES.has(lower)) return true;
    if (/^[a-zA-Z]+$/.test(clean)) {
        return clean.length < 3 || EN_STOP_WORDS.has(lower);
    }
    return STOP_ENTITY_WORDS.has(lower) || MODIFIER_WORDS.has(lower) ||
        MODIFIER_PHRASE_RE.test(lower) || ACTION_PHRASE_RE.test(lower) ||
        FRAGMENT_NOISE_RE.test(lower) || NARRATIVE_FRAGMENT_RE.test(lower);
}

function isValidEntityName(name, playerAliases = new Set(), ignoredSet = new Set()) {
    const clean = String(name || '').trim();
    if (isLikelyNonPersonNoise(clean)) return false;
    const lower = normalizeCharacterName(clean);
    if (playerAliases.has(lower)) return false;
    const strippedTitle = lower.replace(/(?:先生|女士|小姐|姑娘|公子|大人|殿下)$/u, '');
    if (strippedTitle !== lower && playerAliases.has(strippedTitle)) return false;
    if (ignoredSet.has(lower)) return false;
    return true;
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

const WORD_SEGMENTER = typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh', { granularity: 'word' })
    : null;

function indexWordMentions(text, record) {
    for (const { segment, index, isWordLike } of WORD_SEGMENTER?.segment(text) || []) {
        if (isWordLike) record(segment, index);
    }
    // 分词器可能拆开独立出现的生僻人名，额外保留标点或空白界定的短词。
    for (const match of text.matchAll(/[\p{L}\p{N}·]+/gu)) {
        if (match[0].length >= 2 && match[0].length <= 20) record(match[0], match.index);
    }
}

/**
 * 第一阶段：MVU 角色名录优先 + 本地粗召回候选实体（供语义实体门禁核验，也支撑长局 LRU 换位）
 */
export function proposeEntityCandidates({
    hostCharacterNames = [],
    chat = [],
    existingCharacters = [],
    ignoredNames = [],
    rejectedNames = [],
    playerName = '',
    mvuDirectory = null,
    maxCandidates = 6,
}) {
    const userIgnored = new Set((ignoredNames || []).map(normalizeCharacterName).filter(Boolean));
    const ignoredSet = new Set([...userIgnored, ...(rejectedNames || []).map(normalizeCharacterName)]);
    const playerAliases = extractPlayerSelfAliases(chat, playerName);
    for (const pa of mvuDirectory?.playerAliases || []) {
        const cleanP = normalizeCharacterName(pa);
        if (cleanP) playerAliases.add(cleanP);
    }

    const roster = mvuDirectory?.available && Array.isArray(mvuDirectory.characters)
        ? mvuDirectory.characters.filter((entry) => {
            const key = normalizeCharacterName(entry?.name);
            return key && !playerAliases.has(key);
        })
        : [];
    const hasUsableRoster = roster.some((entry) => !entry.archived && !userIgnored.has(normalizeCharacterName(entry.name)));
    const rosterNameCounts = new Map();
    const rosterAliasCounts = new Map();
    for (const entry of roster) {
        const key = normalizeCharacterName(entry?.name);
        rosterNameCounts.set(key, (rosterNameCounts.get(key) || 0) + 1);
        for (const alias of new Set((entry?.aliases || []).map(normalizeCharacterName))) {
            rosterAliasCounts.set(alias, (rosterAliasCounts.get(alias) || 0) + 1);
        }
    }
    const exactName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    const sameName = (a, b) => exactName(a, b) ||
        ((rosterNameCounts.get(normalizeCharacterName(a)) || 0) < 2 && equivalentCharacterNames(a, b));
    const uniqueRosterAliases = (entry) => (entry.aliases || []).filter((alias) => {
        const key = normalizeCharacterName(alias);
        return key && !rosterNameCounts.has(key) && rosterAliasCounts.get(key) === 1;
    });
    const tracked = existingCharacters || [];
    const isTracked = (name) => tracked.some((c) => sameName(c.name, name) ||
        (c.mergedAliases || []).some((alias) => exactName(alias, name) || equivalentCharacterNames(alias, name))) ||
        (!rosterNameCounts.has(normalizeCharacterName(name)) &&
            tracked.some((c) => (c.aliases || []).some((alias) => sameName(alias, name))));

    const recent = (chat || []).filter((msg) => msg && !msg.is_system).slice(-12);
    const cleanedEntries = [];
    for (const msg of recent) {
        const cleaned = cleanMessageText(msg.mes ?? msg.content ?? '');
        cleanedEntries.push({ msg, cleaned });
    }
    const combinedText = cleanedEntries.map((x) => x.cleaned).filter(Boolean).join('\n');
    const normalizedText = normalizeCharacterName(combinedText);

    const candidateScores = new Map();
    const mvuMetaByName = new Map(); // name -> { aliases, location, presentHint }
    const mentionOffsets = new Map();
    const directCandidates = new Map();
    let messageOffset = 0;

    const recordMention = (name, index) => {
        const key = normalizeCharacterName(name);
        if (!mentionOffsets.has(key)) mentionOffsets.set(key, new Map());
        mentionOffsets.get(key).set(messageOffset + index, name);
    };
    const addScore = (name, delta, index) => {
        const clean = String(name || '').trim();
        if (!isValidEntityName(clean, playerAliases, ignoredSet)) return false;
        if (isTracked(clean)) return true;
        if (index == null) {
            const key = normalizeCharacterName(clean);
            if (!directCandidates.has(key)) directCandidates.set(key, new Set());
            directCandidates.get(key).add(clean);
        } else if (hasUsableRoster) {
            recordMention(clean, index);
        }
        candidateScores.set(clean, (candidateScores.get(clean) || 0) + delta);
        return true;
    };

    // 0. MVU 联动零误差人物发现：仅激活近期正文提及或 MVU 明确在当前地点的角色，绝不把未出场的几十个远方角色一次性塞爆热路径！
    if (roster.length > 0) {
        for (const mc of roster) {
            const clean = String(mc?.name || '').trim();
            if (!clean) continue;
            const key = normalizeCharacterName(clean);
            if (userIgnored.has(key) || isTracked(clean)) continue;
            const aliases = uniqueRosterAliases(mc);
            if (aliases.some(isTracked)) continue;

            const mentionedInRecent = [clean, ...aliases].some((token) => {
                const key = normalizeCharacterName(token);
                return key.length >= 2 && normalizedText.includes(key);
            });
            const atCurrentLocation = mc.presentHint === true && !mc.archived;

            if (mentionedInRecent || atCurrentLocation) {
                const importanceBonus = mc.important ? 4 : 0;
                // 正文刚提及的角色优先级必须高于“仅同地点但本轮未开口的库内路人”，防同城龙套挤掉当前发言者
                const baseBoost =
                    atCurrentLocation && mentionedInRecent
                        ? 32
                        : mentionedInRecent
                          ? 26
                          : atCurrentLocation
                            ? 18
                            : 16;
                const boost = baseBoost + importanceBonus;
                candidateScores.set(clean, (candidateScores.get(clean) || 0) + boost);
                mvuMetaByName.set(clean, {
                    aliases,
                    location: String(mc.location || ''),
                    presentHint: mc.presentHint ?? null,
                });
            }
        }
    }

    const bodyNames = new Set();
    const scoreBodyName = (name, delta, index) => {
        const accepted = addScore(name, delta, index);
        if (accepted) bodyNames.add(normalizeCharacterName(name));
        return accepted;
    };
    for (const { cleaned } of cleanedEntries) {
        if (!cleaned) continue;
        if (hasUsableRoster) indexWordMentions(cleaned, recordMention);
        const folded = foldTraditionalChars(cleaned);
        const nameOffset = (match, candidate) => match.index + match[0].length - candidate.length;
        const originalName = (match, candidate) => {
            const start = nameOffset(match, candidate);
            return cleaned.slice(start, start + candidate.length);
        };

        EXPLICIT_SPEAKER_RE.lastIndex = 0;
        let m;
        while ((m = EXPLICIT_SPEAKER_RE.exec(cleaned)) !== null) {
            const cand = m[1] || m[2];
            if (cand && (m[1] || !/(?:说道|问道|答道|喊道|笑道|低语)$/.test(foldTraditionalChars(cand)))) {
                scoreBodyName(cand, 6);
            }
        }

        CN_SUBJECT_ACTION_RE.lastIndex = 0;
        const subjectSpans = [];
        while ((m = CN_SUBJECT_ACTION_RE.exec(folded)) !== null) {
            const prefix = TIME_SUBJECT_PREFIX_RE.exec(m[1])?.[0] || '';
            const skip = m[1].length - prefix.length >= 2 ? prefix.length : 0;
            const name = originalName(m, m[1]).slice(skip);
            const start = nameOffset(m, m[1]) + skip;
            if (scoreBodyName(name, 2, start)) subjectSpans.push({ start, end: start + name.length });
        }

        CN_DE_ENTITY_RE.lastIndex = 0;
        while ((m = CN_DE_ENTITY_RE.exec(folded)) !== null) {
            const cand = originalName(m, m[1]);
            if (hasUsableRoster || countOccurrences(combinedText, cand) >= 2) {
                scoreBodyName(cand, 2, nameOffset(m, m[1]));
            }
        }

        CN_OBJECT_ADDRESSEE_RE.lastIndex = 0;
        while ((m = CN_OBJECT_ADDRESSEE_RE.exec(folded)) !== null) {
            // 避免从已识别的主语姓名中间另抓一个称呼。
            if (subjectSpans.some(({ start, end }) => start <= m.index && m.index < end)) continue;
            const cand = m[1] || m[2];
            if (cand) scoreBodyName(originalName(m, cand), 2, nameOffset(m, cand));
        }

        EN_SUBJECT_ACTION_RE.lastIndex = 0;
        while ((m = EN_SUBJECT_ACTION_RE.exec(cleaned)) !== null) {
            scoreBodyName(m[1], 2, m.index);
        }

        EN_OBJECT_ADDRESSEE_RE.lastIndex = 0;
        while ((m = EN_OBJECT_ADDRESSEE_RE.exec(cleaned)) !== null) {
            scoreBodyName(m[1], 2, nameOffset(m, m[1]));
        }
        messageOffset += cleaned.length + 1;
    }

    const metadata = [
        ...(hostCharacterNames || []).map((name) => ({ name, score: 10 })),
        ...cleanedEntries.filter(({ msg }) => !msg.is_user).map(({ msg }) => ({ name: msg.name, score: 6 })),
    ].filter(({ name }) => isValidEntityName(name, playerAliases, ignoredSet));
    const metadataNames = new Set(metadata.map(({ name }) => normalizeCharacterName(name)));
    const canUseSingleSpeaker = metadataNames.size === 1 && bodyNames.size === 0 &&
        ![...mvuMetaByName.keys()].some((name) => normalizedText.includes(normalizeCharacterName(name)));
    for (const { name, score } of metadata) {
        const inBody = normalizedText.includes(normalizeCharacterName(name));
        if (inBody || (canUseSingleSpeaker && !WORLD_CARD_SUFFIX_RE.test(String(name).trim()))) addScore(name, score);
    }

    const rawRanked = [...candidateScores.entries()]
        .filter(([name, score]) => {
            if (score < 2) return false;
            if (!hasUsableRoster || mvuMetaByName.has(name)) return true;
            const key = normalizeCharacterName(name);
            const mentions = mentionOffsets.get(key);
            const explicitForms = directCandidates.get(key);
            if (explicitForms && [...explicitForms].some((form) => equivalentCharacterNames(form, name))) return true;
            return mentions && [...mentions.values()].filter((form) => equivalentCharacterNames(form, name)).length >= 2;
        })
        .sort((a, b) => b[1] - a[1]);

    const variantsByKey = new Map();
    for (const [name] of rawRanked) {
        const key = normalizeCharacterName(name);
        if (!variantsByKey.has(key)) variantsByKey.set(key, []);
        variantsByKey.get(key).push(name);
    }
    const ambiguousKeys = new Set([...variantsByKey].filter(([, variants]) =>
        variants.some((a) => variants.some((b) => !equivalentCharacterNames(a, b))))
        .map(([key]) => key));
    const sameCandidateName = (a, b) => exactName(a, b) ||
        (!ambiguousKeys.has(normalizeCharacterName(a)) && sameName(a, b));

    const merged = [];
    for (const [name, score] of rawRanked) {
        const meta = mvuMetaByName.get(name);
        const match = merged.find((entry) => {
            if (meta && entry.meta) return sameCandidateName(entry.name, name);
            if (entry.variants.every((variant) => sameCandidateName(variant, name))) return true;
            if (entry.meta?.aliases.some((alias) => sameCandidateName(alias, name))) return true;
            if (meta?.aliases.some((alias) => sameCandidateName(alias, entry.name))) return true;
            return false;
        });
        if (!match) {
            merged.push({ name, score, meta, variants: [name] });
            continue;
        }
        if (meta && !match.meta) match.name = name;
        match.meta ||= meta;
        match.score += score;
        match.variants.push(name);
    }

    return merged
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(0, Number(maxCandidates) || 4))
        .map(({ name, score, meta: mvuMeta, variants }) => {
            return {
                id: `auto_c_${shortHash(name).slice(0, 8)}`,
                name,
                score,
                verifiedByMvu: Boolean(mvuMeta),
                aliases: [...new Set([...(mvuMeta?.aliases || []), ...variants.filter((variant) => variant !== name)])],
                mvuLocation: mvuMeta?.location || '',
                mvuPresentHint: mvuMeta?.presentHint ?? null,
            };
        });
}

/**
 * 兼容离线/纯本地调用的直接角色发现（复用 proposeEntityCandidates）
 */
export function discoverCharactersFromContext({
    hostCharacterNames = [],
    chat = [],
    existingCharacters = [],
    ignoredNames = [],
    rejectedNames = [],
    playerName = '',
    mvuDirectory = null,
    maxAutoCharacters = 8,
}) {
    const existingAutoCount = (existingCharacters || []).filter((c) => c.autoDiscovered).length;
    const budget = Math.max(0, maxAutoCharacters - existingAutoCount);
    if (budget === 0) return [];

    const candidates = proposeEntityCandidates({
        hostCharacterNames,
        chat,
        existingCharacters,
        ignoredNames,
        rejectedNames,
        playerName,
        mvuDirectory,
        maxCandidates: budget,
    });

    return candidates.map((c) => ({
        id: c.id,
        name: c.name,
        aliases: c.aliases || [],
        isPlayer: false,
        present: false,
        initialPresent: false,
        autoDiscovered: true,
        presenceVerified: false,
        discoveredByMvu: Boolean(c.verifiedByMvu),
    }));
}

/**
 * 第二阶段：Decisions 语义实体门禁 + 同步物理在场探针（0 额外请求；MVU 认证真人物直接免验真仅问物理在场！）
 */
export function buildAutoEntityVerificationProbes(candidates = [], options = {}) {
    const questions = {};
    const probeMap = {};
    const playerName = String(options.playerName || '').trim();
    const maxChecks = Math.max(0, Number(options.maxChecks) || 6);

    for (const cand of (candidates || []).slice(0, maxChecks)) {
        if (!cand?.id || !cand?.name) continue;
        const hashSuffix = shortHash(cand.name).slice(0, 8);
        const entQId = availableProbeId(questions, `ad_ent_${hashSuffix}`);
        const presQId = availableProbeId(questions, `ad_pres_${hashSuffix}`);
        const aliasHint = cand.aliases?.length ? `（别名：${cand.aliases.join('、')}）` : '';
        const locHint = cand.mvuLocation ? `【外部名录记录该角色所在地点：${cand.mvuLocation}】` : '';

        if (cand.verifiedByMvu) {
            // MVU 角色名录已确认是真人物：省掉 ad_ent_* 验真题，直接用 ad_pres_* 确认此刻物理在场！
            probeMap[presQId] = {
                kind: 'auto_entity_mvu_presence',
                candId: cand.id,
                name: cand.name,
                aliases: cand.aliases || [],
                mvuPresentHint: cand.mvuPresentHint ?? null,
            };
        } else {
            questions[entQId] = {
                type: 'noul',
                instructions: `判断「${cand.name}」在当前剧情里是否是一位独立具名的 NPC 角色（真实存在的人物/智慧个体，且不是玩家主角本人${playerName ? `「${playerName}」` : ''}）？注意：副词/状语（如「自然地」「重新」「连忙」）、动作或动补短语（如「折了一下」「仰着头」「顿了顿」）、作品/世界观标题、地点名词、招式/功法/流派、物品、身体部位或复数泛指词，一律判 false。`,
                criteria: {
                    true_description: `「${cand.name}」是故事中除玩家主角之外的一位独立具名角色/NPC。`,
                    false_description: `「${cand.name}」是副词/状语、动作/动补短语、作品/卡片标题、场景地点、招式/流派/物品、身体部位、复数群体，或玩家主角本人。`,
                },
            };
            probeMap[entQId] = { kind: 'auto_entity_verify', candId: cand.id, name: cand.name, aliases: cand.aliases || [], presQId };
            probeMap[presQId] = { kind: 'auto_entity_presence', candId: cand.id, name: cand.name };
        }

        questions[presQId] = {
            type: 'noul',
            instructions: `${cand.verifiedByMvu ? '' : `假设「${cand.name}」是剧情人物：`}根据 <RECENT_TURNS>、<ACTIVE_SCENE> 与 <LATEST_ACTION>（不含 <PARALLEL_MEANWHILE_SCENE>），判断「${cand.name}」${aliasHint}此刻是否亲自处于主角所在主场景的物理范围内（能直接听见或看见主场景言行）？${locHint}仅通过广播、电话、书信、传闻、幻象、梦境提及或在异地的必须判 false。`,
            criteria: {
                true_description: `「${cand.name}」亲自在当前主场景现场或门边，能直接看见听见主角言行。`,
                false_description: `「${cand.name}」不在主场景现场、身处其他地点、仅通过广播/电话/传闻/幻象/梦境出现、或并非真实人物。`,
            },
        };
    }

    return { questions, probeMap };
}

/**
 * 评估语义实体门禁与 MVU 联动结果，并支持长局自动角色槽位满时的安全 LRU 淘汰腾位
 */
export function evaluateAutoEntityVerifications({
    answers = {},
    probeMap = {},
    ledger = null,
    currentTurnIndex = 0,
    maxAutoCharacters = 48,
    approveThreshold = 0.84,
    rejectThreshold = 0.45,
    presentThreshold = 0.65,
    absentThreshold = 0.40,
}) {
    const approvedCharacters = [];
    const presenceUpdates = {};
    const rejectedNames = [];
    const evictedCharIds = [];

    const existingIds = new Set((ledger?.characters || []).map((c) => c.id));
    const existingNamesLower = new Set((ledger?.characters || []).map((c) => String(c.name || '').trim().toLowerCase()));

    const admitCandidate = (candId, name, aliases, presQId, discoveredByMvu, fallbackPresentHint = null) => {
        const lower = String(name || '').trim().toLowerCase();
        if (existingIds.has(candId) || existingNamesLower.has(lower)) return;

        const pPres = answers?.[presQId]?.noul;
        let verified = false;
        let isPresent = false;
        if (typeof pPres === 'number' && Number.isFinite(pPres)) {
            if (pPres >= presentThreshold) {
                verified = true;
                isPresent = true;
                presenceUpdates[candId] = true;
            } else if (pPres <= absentThreshold) {
                verified = true;
                isPresent = false;
                presenceUpdates[candId] = false;
            }
        } else if (typeof fallbackPresentHint === 'boolean') {
            verified = true;
            isPresent = fallbackPresentHint;
            presenceUpdates[candId] = fallbackPresentHint;
        }

        approvedCharacters.push({
            id: candId,
            name,
            aliases: Array.isArray(aliases) ? aliases : [],
            isPlayer: false,
            present: isPresent,
            initialPresent: false,
            autoDiscovered: true,
            discoveredByMvu: Boolean(discoveredByMvu),
            presenceVerified: verified,
            lastActiveTurn: currentTurnIndex,
        });
        existingIds.add(candId);
        existingNamesLower.add(lower);
    };

    for (const [qId, info] of Object.entries(probeMap || {})) {
        if (info.kind === 'auto_entity_mvu_presence') {
            admitCandidate(info.candId, info.name, info.aliases, qId, true, info.mvuPresentHint);
            continue;
        }
        if (info.kind !== 'auto_entity_verify') continue;
        const pEnt = answers?.[qId]?.noul;
        if (typeof pEnt !== 'number' || !Number.isFinite(pEnt)) continue;

        if (pEnt <= rejectThreshold) {
            rejectedNames.push(info.name);
            continue;
        }
        if (pEnt < approveThreshold) continue;

        admitCandidate(info.candId, info.name, info.aliases, info.presQId, false, null);
    }

    // 长局安全 LRU 换位：当自动角色总数超过上限时，仅淘汰“当前离场 + 未人工锁定 + 无独占活跃秘密”的最冷门旧自动龙套
    const currentAutoChars = (ledger?.characters || []).filter((c) => c.autoDiscovered && !c.isPlayer);
    let overflow = currentAutoChars.length + approvedCharacters.length - maxAutoCharacters;
    if (overflow > 0 && approvedCharacters.length > 0) {
        const lockedPresence = ledger?.manualPresenceOverrides || {};
        const lockedBeliefs = ledger?.manualOverrides || {};
        const activeFacts = ledger?.facts || [];

        const evictable = currentAutoChars
            .filter((ch) => {
                if (ch.present) return false;
                if (lockedPresence[ch.id]?.locked) return false;
                if (Object.keys(lockedBeliefs).some((k) => k.startsWith(`${ch.id}::`) && lockedBeliefs[k]?.locked)) {
                    return false;
                }
                // 若该角色是某个活跃秘密的唯一知情者，绝不淘汰！
                const hasExclusiveTruth = activeFacts.some((f) => {
                    const b = ledger?.beliefs?.[`${ch.id}::${f.id}`];
                    if (!b?.knowsTruth) return false;
                    const otherHolders = (ledger?.characters || []).filter(
                        (o) => o.id !== ch.id && ledger?.beliefs?.[`${o.id}::${f.id}`]?.knowsTruth,
                    );
                    return otherHolders.length === 0;
                });
                return !hasExclusiveTruth;
            })
            .sort((a, b) => (Number(a.lastActiveTurn) || 0) - (Number(b.lastActiveTurn) || 0));

        for (const victim of evictable) {
            if (overflow <= 0) break;
            evictedCharIds.push(victim.id);
            overflow -= 1;
        }
        // 若仍超出上限（在场/锁定角色已满），截断本次新入册数量以严守上限
        if (overflow > 0) {
            const keepCount = Math.max(0, approvedCharacters.length - overflow);
            const dropped = approvedCharacters.splice(keepCount);
            for (const d of dropped) delete presenceUpdates[d.id];
        }
    }

    return {
        approvedCharacters,
        presenceUpdates,
        rejectedNames,
        evictedCharIds,
    };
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

    const mainEvents = (events || []).filter((e) => e.scene !== 'meanwhile' && e.channel !== 'ooc' && e.channel !== 'inner' && e.text?.trim().length >= 8);
    const mwEvents = (events || []).filter((e) => e.scene === 'meanwhile' && e.channel !== 'ooc' && e.channel !== 'inner');

    const pickedMain = pickAutoSecretEvents(mainEvents, maxEventChecks);
    for (const ev of pickedMain) {
        const qId = `as_sec_${ev.id}`;
        questions[qId] = {
            type: 'noul',
            instructions: `仅针对主场景事件 [${ev.id}]：它是否首次产生了 <CANON_STATE> 已有秘密清单中尚未记录的全新私密/隐蔽事件（如私密坦白、隐藏真相、暗中交易、秘密约定、暗中掩护/包庇、偷藏物品、私下动用隐藏能力等仅限局内人知晓的新内幕）？如果只是延续或复述已有秘密，或仅为公开日常对话/广播/纯风景描写，请判 false。`,
            criteria: {
                true_description: `[${ev.id}] 首次产生了一个全新秘密、暗中约定、暗中掩护/包庇、偷藏物件、私下施展隐藏能力或局外人不应知晓的新内幕。`,
                false_description: `[${ev.id}] 只是普通日常寒暄、全员可见的公开广播/大场面、常规动作、或仅在提及/延续 <CANON_STATE> 中早已记录过的旧秘密。`,
            },
        };
        probeMap[qId] = { kind: 'auto_secret_main', eventId: ev.id, text: ev.text, scene: 'main', channel: ev.channel };
    }

    // 平行幕后场景事件：天然与主场景物理隔绝，过滤极短纯标题行，仅对有实质内容的事件自动捕获为隔离秘密！
    const substantialMw = mwEvents.filter((ev) => String(ev.text || '').trim().length >= 16);
    for (const ev of substantialMw.slice(0, 2)) {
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

function buildCharBigrams(str) {
    const clean = String(str || '').replace(/[“”"‘’'《》「」『』（）()，,。！？!?：:；;\s]+/g, '').toLowerCase();
    const set = new Set();
    for (let i = 0; i < clean.length - 1; i++) {
        set.add(clean.slice(i, i + 2));
    }
    return set;
}

export function isNearDuplicateTruth(a, b) {
    const sa = String(a || '').trim();
    const sb = String(b || '').trim();
    if (!sa || !sb) return false;
    if (sa === sb) return true;
    const ba = buildCharBigrams(sa);
    const bb = buildCharBigrams(sb);
    if (ba.size < 4 || bb.size < 4) return false;
    let inter = 0;
    for (const g of ba) {
        if (bb.has(g)) inter += 1;
    }
    const union = ba.size + bb.size - inter;
    return union > 0 && inter / union >= 0.55;
}

export function findMentionedCharacters(text, characters = []) {
    const body = normalizeCharacterName(String(text || '').normalize('NFKC'));
    const names = new Map();
    for (const ch of characters.filter((item) => !item.isPlayer)) {
        for (const name of [ch.name, ...(ch.aliases || [])]) {
            const key = normalizeCharacterName(String(name || '').normalize('NFKC'));
            if (!key) continue;
            if (!names.has(key)) names.set(key, new Set());
            names.get(key).add(ch);
        }
    }
    const mentions = [];
    for (const [key, matches] of names) {
        const literal = key.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
        const pattern = /\p{Script=Han}/u.test(key) ? literal : '(?<![\\p{Script=Latin}\\p{N}_])' + literal + '(?![\\p{Script=Latin}\\p{N}_])';
        const character = matches.size === 1 ? matches.values().next().value : null;
        for (const match of body.matchAll(new RegExp(pattern, 'gu'))) {
            mentions.push({ start: match.index, end: match.index + key.length, character });
        }
    }
    const ordered = mentions.sort((left, right) => left.start - right.start || right.end - left.end);
    const found = new Set();
    let end = 0;
    for (const mention of ordered) {
        if (mention.start < end) continue;
        end = mention.end;
        if (mention.character) found.add(mention.character);
    }
    return [...found];
}

const SECRET_ENTITY_STOP = new Set([
    '秘密', '私密', '私下', '密谋', '计划', '真相', '内幕', '事件', '事情', '行动', '消息', '东西', '一起',
    '偷偷', '悄悄', '暗中', '隐瞒', '知道', '决定', '准备', '藏进', '藏在', '达成', '交易', '告诉', '交给',
    '一枚', '一份', '一张', '一把', '一封', '那个', '他们', '她们', '当时', '然后', '一个人', '参与者', '知情人',
]);
const SECRET_ENGLISH_STOP = new Set(
    'about after again along another asked before behind being could decided everyone from going handed have herself himself hidden inside into just knew know later made might must never nothing only other outside over people planned replied right round said secret secretly should someone something still that their them then there these they thing this those together told turned under until upon very wanted were what when where which while whispered will with without would your'.split(' '),
);
const secretWordSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;

export function extractSecretEntities(text, characters = []) {
    const body = String(text || '').normalize('NFKC').slice(0, 360);
    const mentioned = findMentionedCharacters(body, characters);
    const characterKeys = new Set(mentioned.flatMap((ch) => [ch.name, ...(ch.aliases || [])]).map(normalizeCharacterName));
    const tokens = [...(secretWordSegmenter?.segment(body) || [])].filter(({ isWordLike }) => isWordLike).map(({ segment }) => segment);
    const terms = new Map();
    const add = (term, score) => {
        const key = normalizeCharacterName(term);
        if (!key || characterKeys.has(key) || SECRET_ENTITY_STOP.has(key) || SECRET_ENGLISH_STOP.has(key)) return;
        if (score > (terms.get(key)?.score || 0)) terms.set(key, { term, score });
    };
    for (const [, term] of body.matchAll(/[《「『“]([\p{L}\p{N}· -]{2,24})[》」』”]/gu)) add(term, 10);
    const objectSuffix = /(?:档案|账本|账册|钥匙|印章|卷轴|名册|密函|药剂|证物|仓库|钟楼|地窖|密室|书架|夹层|暗格|港口|遗迹|据点)$/u;
    for (const match of body.matchAll(/\b[A-Z][a-z]{2,}(?:[ -][A-Z][a-z]{2,}){1,2}\b/g)) add(match[0], 8);
    for (const [index, word] of tokens.entries()) {
        if (/^[\p{Script=Han}]{2,10}$/u.test(word)) {
            const previous = tokens[index - 1];
            if (objectSuffix.test(word)) {
                if (word.length >= 3) add(word, 5);
                if (previous && /^[\p{Script=Han}]{2,6}$/u.test(previous) &&
                    !STOP_ENTITY_WORDS.has(previous) && !SECRET_ENTITY_STOP.has(previous) &&
                    !characterKeys.has(normalizeCharacterName(previous)) && body.includes(previous + word)) {
                    add(previous + word, 9);
                    if (terms.get(normalizeCharacterName(word))?.score === 5) terms.delete(normalizeCharacterName(word));
                }
            } else if (!STOP_ENTITY_WORDS.has(word) && word.length >= 3) {
                add(word, 4);
            }
        } else if (/^[a-z][a-z\d-]{4,23}$/i.test(word)) {
            add(word, /^[A-Z]/.test(word) ? 6 : 3);
        }
    }
    const names = mentioned.slice(0, 3).map((ch) => ch.name);
    const ranked = [...terms.values()].sort((a, b) => b.score - a.score);
    const selected = [];
    for (const { term } of ranked) {
        const key = normalizeCharacterName(term);
        if (selected.some((known) => normalizeCharacterName(known).includes(key))) continue;
        selected.push(term);
    }
    return [...names, ...selected].slice(0, 8);
}

export function formatAutoSecretTitle(truth) {
    const leadingPunctuation = /^[\p{P}\s]+/u;
    const trailingPunctuation = /[\p{P}\s]+$/u;
    const original = truth.replace(leadingPunctuation, '').replace(/\s+/g, ' ').trim();
    const afterIntro = original
        .replace(/^(?:(?:就在|正值|正当)[^，,。]{2,16}[，,]|(?:与此同时|沉默(?:了)?许久后|过了一会儿|片刻之后|没过多久|几乎同一刻|紧接着|随后|突然|忽然)[，,]\s*)+/u, '')
        .replace(leadingPunctuation, '');
    const body = /[\p{L}\p{N}]/u.test(afterIntro) ? afterIntro : original;
    const chars = Array.from(body);
    const maxLength = 24;
    const minPause = 12;
    if (chars.length <= 16) return body.replace(trailingPunctuation, '');

    const cut = chars.findIndex((ch, i) => {
        if (i < minPause || i > maxLength || !/[，,.。！？!?；;：:、…]/u.test(ch)) return false;
        const next = chars[i + 1] || '';
        if (ch === '.') return (!next || /\s/.test(next)) &&
            !/\b(?:[a-z]|mr|mrs|ms|dr|st|vs)$/i.test(chars.slice(0, i).join(''));
        return !(/[,，:：]/u.test(ch) && /\d/.test(chars[i - 1]) && /\d/.test(next));
    });
    if (cut >= 0) {
        const rest = chars.slice(cut).join('').replace(leadingPunctuation, '');
        return chars.slice(0, cut).join('').replace(trailingPunctuation, '') + (rest ? '…' : '');
    }
    if (chars.length <= maxLength) return body.replace(trailingPunctuation, '');
    const prefix = chars.slice(0, maxLength).join('');
    let wordEnd = prefix.lastIndexOf(' ');
    for (const { index, segment, isWordLike } of WORD_SEGMENTER?.segment(body) || []) {
        const end = index + segment.length;
        if (end > prefix.length) break;
        if (isWordLike && !/^(?:a|an|the|of|to|and|or|in|at|on|for|with|by)$/i.test(segment)) wordEnd = end;
    }
    return (wordEnd >= minPause ? body.slice(0, wordEnd) : prefix).replace(trailingPunctuation, '') + '…';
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

        if (info.eventId && Array.isArray(sceneSummary?.events)) {
            const evEval = sceneSummary.events.find((e) => e.id === info.eventId);
            if (evEval?.nowRealStatus !== 'ok' || !(evEval.nowReal > 0.5)) continue;
        }

        // 对主场景事件检查公开可见性：
        // 1) ev_XXX_public < 0.55：决策模型直接判定为非公开隐秘动作；
        // 2) ev_XXX_public < 0.72 且文本含明确“偷偷/悄悄/趁人转身/偷藏”等背身隐蔽动作词：保守视为隐秘动作；
        // 这类事件照常登记为自动秘密，但绝不能因为“在场”就把真相误授给在场旁观者！
        let isCovertMain = false;
        let publicConfirmed = false;
        if (info.scene === 'main' && info.eventId) {
            const pubAns = answers?.[`ev_${info.eventId}_public`]?.noul;
            const hasCovertCue =
                /(?:偷偷|悄悄|暗中|背着|趁.{0,12}(?:不注意|不备|转身|背身|离开|没看|没注意)|没人看见|无人看见|偷藏|暗自藏|藏进)/i.test(
                    String(info.text || ''),
                );
            if (typeof pubAns === 'number' && Number.isFinite(pubAns)) {
                const covertAction = hasCovertCue && (info.channel !== 'dialogue' || pubAns < 0.72);
                publicConfirmed = pubAns >= 0.72 && !covertAction;
                if (pubAns < 0.55 || covertAction) {
                    isCovertMain = true;
                }
            } else if (hasCovertCue) {
                isCovertMain = true;
            }
        }

        const cleanTruth = String(info.text || '').trim().slice(0, 120);
        if (cleanTruth.length < 8) continue;

        // 幂等去重：已有相同或高相似度 (2-gram Jaccard >= 0.55) 秘密则不重复创建
        const factId = `auto_f_${shortHash(cleanTruth).slice(0, 8)}`;
        if (ignoredSet.has(factId) || existingFactIds.has(factId)) continue;
        if (existingTruths.some((t) => isNearDuplicateTruth(t, cleanTruth))) {
            continue;
        }

        const isMw = info.scene === 'meanwhile';

        // 只有当存在信息不对称（平行场景、背身隐秘动作、主场景有离场角色，或高置信私密事件）时注册
        const hasAbsentChar = characters.some((ch) => {
            const pr = isMw
                ? mwPresenceMap.has(ch.id) ? mwPresenceMap.get(ch.id) : 0
                : presenceMap.has(ch.id) ? presenceMap.get(ch.id) : ch.present ? 0.85 : 0.1;
            return pr < 0.45;
        });

        // 即使当前所有已追踪角色都在场，高置信私密事件 (>= 0.85) 或背身隐秘动作 (isCovertMain) 也值得记录，以防在场或新入场角色全知读心
        if (!isMw && !isCovertMain && !hasAbsentChar && p < 0.85) continue;

        const titleCore = formatAutoSecretTitle(cleanTruth);
        const fact = normalizeFact({
            id: factId,
            title: titleCore ? `${isMw ? '幕后事件' : '私密事件'}：${titleCore}` : isMw ? '幕后事件' : '私密事件',
            publicLabel: isMw ? '另一处发生的不明动静' : '某件私下发生的异常之事',
            truth: cleanTruth,
            entities: extractSecretEntities(info.text, characters),
            clues: [],
            sensitivity: 'secret',
        });
        fact.autoDiscovered = true;
        fact.covert = isCovertMain;
        fact.originNodeKey = originNodeKey;
        fact.originScene = info.scene;

        addedFacts.push(fact);
        existingFactIds.add(factId);
        existingTruths.push(cleanTruth);

        // 自动分配知情权：
        // - 背身隐秘动作 (isCovertMain)：现场旁观者并未看见，绝不因在场而误授 known！
        // - 公开可见的现场密谋/平行幕后事件：当下身处对应场景的角色自动获知，未在场角色保持 unaware！
        if (isMw || publicConfirmed) {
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
    }

    return { addedFacts, beliefUpdates };
}
