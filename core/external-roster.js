/**
 * Veil-TT 外部权威人物名录聚合器
 *
 * 以纯只读、零侵入方式兼容主流酒馆记忆/数据库生态，合流提取「人物全名 + 外号/伪装 + 主角/角色当前地点 + 在场提示」：
 *  1. MVU 变量（stat_data / window.Mvu / chatMetadata.variables）
 *  2. 柏宝书（globalThis.STBaiBaiBook.getSnapshot()）
 *  3. 龙血玄黄 / ACU 数据库（globalThis.AutoCardUpdaterAPI.exportTableAsJson()）
 *  4. 记忆增强表格（globalThis.stMemoryEnhancement.ext_getAllTables() / ext_exportAllTablesAsJson() / chat.dataTable）
 *
 * 安全红线（反全知防侧信道泄密）：
 *  - 严格按列/字段白名单提取：仅读取「姓名、别名/外号/伪装、地点、在场/随行状态」；
 *  - 绝不读取好感度、内心想法、隐藏秘密、阴谋动机、剧情纪要、生活档案等敏感字段，杜绝反向剧透。
 */

import { extractMvuCharacterDirectory } from './context-framer.js';

const PLACEHOLDER_VALS = new Set([
    '无', '暂无', '未知', '未明', '不详', '空', 'null', 'none', 'unknown', 'n/a', 'na', '-', '--', '—', '未设定', '无外号', '无别名', '无伪装', '无称呼', '未公布', '待定',
]);

const CN_COMPOUND_SURNAMES_RE = /^(?:欧阳|太史|端木|上官|司马|东方|独孤|南宫|万俟|闻人|夏侯|诸葛|尉迟|公羊|赫连|澹台|皇甫|宗政|濮阳|公冶|太叔|申屠|公孙|慕容|仲孙|钟离|长孙|宇文|司徒|鲜于|司空|闾丘|子车|亓官|司寇|巫马|公西|颛孙|壤驷|公良|漆雕|乐正|宰父|谷梁|拓跋|夹谷|轩辕|令狐|段干|百里|呼延|东郭|南门|羊舌|微生|公户|公玉|公仪|梁丘|公仲|公上|公门|公山|公坚|左丘|公伯|西门|公祖|第五|公乘|贯丘|公皙|南荣|东里|东宫|仲长|子书|子桑|即墨|达奚|褚师|古月)([一-龥]{1,2})$/;

const PERSON_TABLE_NAME_RE = /(?:人物|角色|同伴|队友|成员|npc|关系|名册|人员|角色表|人物表|人物信息|重要人物|人物档案|角色档案|character|roster|people|cast)/i;
const NON_PERSON_TABLE_NAME_RE = /(?:纪要|总结|事件|历程|日志|物品|道具|背包|装备|任务|悬赏|技能|功法|法术|法宝|功德|资产|财务|商店|交易|规则|设定|世界观|提示|日志|时空|全局|时间线|大纲|summary|chronicle|event|item|inventory|quest|skill|lore|timeline|global)/i;
const PRIVATE_FIELD_RE = /(?:内心|心声|心理|好感|秘密|隐藏|私密|背景|剧透|真相|幕后|生平|备注|剧情|大纲|affinity|affection|thought|spoiler|secret|private|hidden|background|backstory|description|biography|motives?|notes?|lore|^(?:bio|plot|summary)$|^meta$|^mate$|^__|^\$)/i;
const LOCATION_TABLE_NAME_RE = /(?:时空|全局|状态|环境|场景|世界|时间|地点|位置|global|world|scene|state|time|location)/i;

const NAME_COL_RE = /^(?:姓名|角色名|人物名|角色名称|人物名称|名字|名称|人物|角色|全名|name|character|npc)$/i;
const ALIAS_COL_RE = /^(?:别名|外号|昵称|称呼|代号|绰号|化名|马甲|伪装|表层姓名|别称|曾用名|称号|aliases?|nicknames?|codename|aka)$/i;
const LOC_COL_RE = /^(?:当前地点|所在地点|当前位置|所在位置|所在地|地点|位置|区域|去向|location|current_location|place|area|whereabouts)$/i;
const PRESENT_COL_RE = /^(?:在场|是否在场|随行|同行|出场|状态|presence|present|follow|status)$/i;
const ROLE_COL_RE = /^(?:身份|定位|类型|角色定位|归属|阵营|role|type)$/i;
const PROTAGONIST_MARKER_RE = /^(?:主角|玩家|本人|user|player|protagonist|mc|\{\{user\}\})$/i;

const PRESENT_TRUE_RE = /^(?:是|在场|在身边|在身旁|同行|随行|已到场|现场|同处|跟随|已随行|已同行|true|yes|present|here|following)$/i;
const PRESENT_FALSE_RE = /^(?:否|不在场|不在|离场|已离场|已离开|异地|身处异地|远方|失联|失踪|未出场|未到场|不在身边|不在身旁|不随行|未随行|不同行|未同行|已故|死亡|已死|休眠|false|no|absent|away|dead)$/i;

function cleanCell(raw) {
    if (typeof raw !== 'string') return '';
    return String(raw)
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function ownField(record, keys) {
    for (const key of keys) {
        if (!record) continue;
        const value = Object.getOwnPropertyDescriptor(record, key)?.value;
        if (value != null && value !== '') return value;
    }
    return undefined;
}

const NAME_FIELDS = ['name', 'characterName', 'npcName', 'displayName', 'fullName', '姓名', '名字', '角色名', '人物名'];
const ALIAS_FIELDS = ['alias', 'aliases', 'nickname', 'nicknames', 'aka', '称呼', '别名', '外号', '昵称', '化名', '伪装', '表层姓名'];
const LOCATION_FIELDS = ['location', 'Location', 'currentLocation', 'current_location', 'place', '当前地点', '所在地点', '位置', '地点'];
const PRESENCE_FIELDS = ['present', 'inScene', 'in_scene', 'presence', 'isPresent', 'status', '在场', '是否在场', '随行'];

function readLocation(record, fields = LOCATION_FIELDS) {
    const raw = ownField(record, fields);
    const label = typeof raw === 'object' ? ownField(raw, ['name', 'label', '地点']) : raw;
    const path = ownField(record, ['locationPath', 'location_path', '地点路径']);
    const location = cleanCell(label) || (Array.isArray(path) ? cleanCell(path.at(-1)) : '');
    return cleanRosterLocation(location);
}

export function cleanRosterLocation(raw) {
    const location = cleanCell(raw);
    return location.length <= 60 && !isPlaceholder(location) && !/[<>{}。！？]/u.test(location) ? location : '';
}

function readPlayerLocation(record) {
    return readLocation(record, ['playerLocation', 'player_location', '主角地点', '主角当前位置']) || readLocation(record);
}

function readRosterRows(container) {
    if (Array.isArray(container)) return container.map((value) => [undefined, value]);
    if (container && typeof container === 'object') {
        return Object.keys(container).filter((key) => !PRIVATE_FIELD_RE.test(key)).map((key) => [key, Object.getOwnPropertyDescriptor(container, key)?.value]);
    }
    return [];
}

function readOptional(reader) {
    try {
        return reader();
    } catch {
        return null;
    }
}

function addRosterPeople(people, container, options = {}) {
    const { source, playerName, playerAliases = new Set(), present = null } = options;
    const rows = typeof container === 'string' && present === true
        ? splitAliases(container).map((name) => [undefined, name]) : readRosterRows(container);
    for (const [key, raw] of rows) {
        const row = raw && typeof raw === 'object' ? raw : null;
        if (key && !row && !(present === true && raw === true)) continue;
        const profile = ownField(row, ['profile', 'identity', 'publicInfo', '公开信息', '基本信息']);
        const scene = ownField(row, ['position', 'scene', 'state', '场景']);
        const name = cleanCell(ownField(row, NAME_FIELDS) || ownField(profile, NAME_FIELDS) || (typeof raw === 'string' ? raw : key));
        if (!name || name.length > 20 || isPlaceholder(name) || PRIVATE_FIELD_RE.test(name) || /[<>{}。！？]/u.test(name)) continue;
        const aliases = [...new Set([row, profile].flatMap((record) =>
            ALIAS_FIELDS.flatMap((field) => splitAliases(ownField(record, [field])))))];
        const id = name.toLowerCase();
        if (PROTAGONIST_MARKER_RE.test(name) || id === playerName) {
            for (const alias of aliases) playerAliases.add(alias);
            continue;
        }
        const existing = people.get(id);
        const follow = parsePresenceText(ownField(row, ['follow', 'following', 'isFollowing', '同行']));
        const hint = present ?? parsePresenceText(ownField(row, PRESENCE_FIELDS) ?? ownField(scene, PRESENCE_FIELDS)) ??
            (follow === true ? true : null);
        people.set(id, {
            name,
            aliases: [...new Set([...(existing?.aliases || []), ...deriveBuiltInAliases(name), ...aliases])]
                .filter((alias) => alias !== name).slice(0, 8),
            location: existing?.location || readLocation(row) || readLocation(scene),
            presentHint: present ?? existing?.presentHint ?? hint,
            archived: false,
            important: existing?.important || ownField(row, ['important']) === true,
            source,
        });
    }
}

function isPlaceholder(val) {
    const s = cleanCell(val);
    if (!s) return true;
    return PLACEHOLDER_VALS.has(s.toLowerCase());
}

function splitAliases(raw) {
    if (Array.isArray(raw)) return raw.filter((v) => typeof v === 'string').flatMap(splitAliases);
    const s = cleanCell(raw);
    if (!s || isPlaceholder(s)) return [];
    const out = [];
    for (const part of s.split(/[、,，;；/|｜]+/)) {
        const clean = part.replace(/^[“”"‘’'《》「」『』()（）\[\]【】]+|[“”"‘’'《》「」『』()（）\[\]【】]+$/g, '').trim();
        if (!clean || clean.length > 16 || PRIVATE_FIELD_RE.test(clean) || /[<>{}。！？]/u.test(clean)) continue;
        if (isPlaceholder(clean)) continue;
        if (!out.includes(clean)) out.push(clean);
    }
    return out;
}

function deriveBuiltInAliases(name) {
    const out = [];
    const clean = cleanCell(name);
    if (!clean) return out;
    if (clean.includes('·')) {
        const head = clean.split('·')[0].trim();
        if (head.length >= 2 && head !== clean) out.push(head);
    }
    const compound = clean.match(CN_COMPOUND_SURNAMES_RE);
    if (compound?.[1] && compound[1] !== clean) {
        out.push(compound[1]);
    }
    return out;
}

function unpackRosterTables(raw, depth = 0) {
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { return []; }
    }
    if (!raw || typeof raw !== 'object' || depth > 2) return [];
    if (Array.isArray(raw)) return raw;
    if (raw.rows || raw.content || raw.data && Array.isArray(raw.data)) {
        if (raw.name || raw.tableName || raw.columns || raw.headers) return [raw];
    }
    const sheets = [];
    for (const key of Object.keys(raw)) {
        if (PRIVATE_FIELD_RE.test(key)) continue;
        const entry = Object.getOwnPropertyDescriptor(raw, key)?.value;
        if (['sheets', 'tables', 'data'].includes(key)) {
            sheets.push(...unpackRosterTables(entry, depth + 1));
        } else if (entry && typeof entry === 'object') {
            const name = cleanCell(entry.name || entry.tableName || entry.title || key);
            if (PRIVATE_FIELD_RE.test(name)) continue;
            const rows = entry.content ?? entry.rows ?? entry.data;
            if (Array.isArray(rows)) sheets.push({ name, rows, columns: entry.columns ?? entry.headers });
        }
    }
    return sheets;
}

export function inferSpatialPresence(currentLocation, charLocation) {
    const cur = cleanRosterLocation(currentLocation);
    const loc = cleanRosterLocation(charLocation);
    if (!cur || !loc) return null;
    const normCur = cur.replace(/[·\s\-—/\\>→>·,，。()（）\[\]【】]/g, '').toLowerCase();
    const normChar = loc.replace(/[·\s\-—/\\>→>·,，。()（）\[\]【】]/g, '').toLowerCase();
    if (!normCur || !normChar) return null;
    if (normCur === normChar) return true;
    if (normCur.includes(normChar) || normChar.includes(normCur)) return null;
    return false;
}

function parsePresenceText(raw) {
    if (typeof raw === 'boolean') return raw;
    if (raw === 0 || raw === 1) return raw === 1;
    const s = cleanCell(raw);
    if (!s || isPlaceholder(s)) return null;
    if (PRESENT_TRUE_RE.test(s)) return true;
    if (PRESENT_FALSE_RE.test(s)) return false;
    return null;
}

/**
 * 1. 从柏宝书 (ST-BaiBai-Book) 公开只读快照提取人物与地点
 */
export function extractBaiBaiBookDirectory(win = globalThis, options = {}) {
    const empty = { available: false, source: 'baibai', currentLocation: '', playerAliases: [], characters: [] };
    const read = (snapshot) => {
        if (!snapshot || typeof snapshot !== 'object') return empty;
        const data = ownField(snapshot, ['data']);
        const layers = [snapshot, data, ownField(snapshot, ['summary']), ownField(data, ['summary'])];
        const people = new Map();
        const playerName = cleanCell(options.playerName).toLowerCase();
        const playerNames = new Set();
        let currentLocation = '';
        for (const layer of layers) {
            if (!layer || typeof layer !== 'object') continue;
            currentLocation ||= readPlayerLocation(layer) || readPlayerLocation(ownField(layer, ['state'])) ||
                readPlayerLocation(ownField(layer, ['scene']));
            for (const field of ['npcs', 'characters', 'npcList', 'roster', '人物', '角色']) {
                addRosterPeople(people, ownField(layer, [field]), { source: 'baibai', playerName, playerAliases: playerNames });
            }
            addRosterPeople(people, ownField(layer, ['presentCharacters', 'charactersPresent', '在场人物']),
                { source: 'baibai', playerName, playerAliases: playerNames, present: true });
        }
        let playerAliases = [...playerNames];
        const characters = [...people.values()].map((person) => ({
            ...person,
            presentHint: person.presentHint ?? (options.inferPresence !== false ? inferSpatialPresence(currentLocation, person.location) : null),
        }));
        const vars = ownField(data, ['vars']) || ownField(snapshot, ['vars']);

        // 若柏宝书还挂载了自定义变量树 (snap.vars)，顺手用安全只读白名单补扫一遍
        if (vars && typeof vars === 'object' && !Array.isArray(vars) && Object.keys(vars).length > 0) {
            const fakeWin = { SillyTavern: { getContext: () => ({ chatMetadata: { variables: { stat_data: vars } } }) } };
            const fromVars = readOptional(() => extractMvuCharacterDirectory(fakeWin, [], { inferPresence: options.inferPresence }));
            if (fromVars?.available) {
                currentLocation ||= fromVars.currentLocation;
                playerAliases = [...new Set([...playerAliases, ...fromVars.playerAliases])];
                for (const vc of fromVars.characters || []) {
                    if (!characters.some((c) => c.name.toLowerCase() === vc.name.toLowerCase())) {
                        characters.push({ ...vc, source: 'baibai' });
                    }
                }
            }
        }

        if (!currentLocation && characters.length === 0 && playerAliases.length === 0) return empty;
        return {
            available: true,
            source: 'baibai',
            currentLocation,
            playerAliases,
            characters,
        };
    };
    const primary = readOptional(() => read(win?.STBaiBaiBook?.getSnapshot?.()));
    if (primary?.characters.length) return primary;
    const fallback = readOptional(() => read(win?.STBaiBaiBook?.getSummary?.()));
    if (!fallback?.available) return primary || empty;
    return {
        ...fallback,
        currentLocation: primary?.currentLocation || fallback.currentLocation,
        playerAliases: [...new Set([...(primary?.playerAliases || []), ...fallback.playerAliases])],
    };
}

/**
 * 通用二维表格解析器（兼容 ACU / 龙血玄黄数据库 + 记忆增强表格 + chat.dataTable）
 */
export function extractDirectoryFromTableSheets(sheets = [], sourceTag = 'table_db', options = {}) {
    const empty = { available: false, source: sourceTag, currentLocation: '', playerAliases: [], characters: [] };
    if (!Array.isArray(sheets) || sheets.length === 0) return empty;

    const playerNameLower = cleanCell(options.playerName).toLowerCase();
    const playerAliases = new Set();
    let currentLocation = '';
    const rawChars = [];

    for (const sheet of sheets) {
        if (!sheet || typeof sheet !== 'object') continue;
        const tableName = cleanCell(sheet.name || sheet.tableName || sheet.title || '');
        if (PRIVATE_FIELD_RE.test(tableName)) continue;
        const rows = [sheet.content, sheet.rows, sheet.data].find(Array.isArray) || [];
        if (!rows.length) continue;
        const embeddedHeader = Array.isArray(rows[0]) && !Array.isArray(sheet.columns ?? sheet.headers);
        const columns = embeddedHeader ? rows[0] : sheet.columns ?? sheet.headers ??
            (rows[0] && typeof rows[0] === 'object' ? Object.keys(rows[0]) : []);
        if (!Array.isArray(columns) || !columns.length) continue;
        const columnKey = (column) => typeof column === 'string' ? column : ownField(column, ['key', 'name', 'id']);
        const header = columns.map((column) => {
            const key = columnKey(column);
            if (typeof key === 'string' && PRIVATE_FIELD_RE.test(key)) return '';
            return cleanCell(typeof column === 'string' ? column : ownField(column, ['label', 'name']) || key);
        });
        const readCell = (row, idx) => {
            const key = Array.isArray(row) ? idx : columnKey(columns[idx]);
            return (typeof key === 'number' || (typeof key === 'string' && !PRIVATE_FIELD_RE.test(key)))
                ? ownField(row, [key]) : undefined;
        };
        const start = embeddedHeader ? 1 : 0;

        const isLocTable = LOCATION_TABLE_NAME_RE.test(tableName) && !/(?:纪要|总结|事件|日志|大纲|时间线|summary|chronicle|event|timeline|log)/i.test(tableName);
        const isPersonTable = PERSON_TABLE_NAME_RE.test(tableName) && !NON_PERSON_TABLE_NAME_RE.test(tableName);

        // 1. 从时空表 / 全局数据表提取主角当前地点（取最后一条有效记录）
        if (isLocTable && !isPersonTable) {
            const locIdx = header.findIndex((h) => h && LOC_COL_RE.test(h));
            if (locIdx >= 0) {
                for (let r = rows.length - 1; r >= start; r--) {
                    const row = rows[r];
                    if (!row || typeof row !== 'object') continue;
                    const val = cleanCell(readCell(row, locIdx));
                    if (val && !isPlaceholder(val) && val.length <= 40) {
                        currentLocation = val;
                        break;
                    }
                }
            }
        }

        // 2. 从人物表提取角色全名 + 外号 + 地点 + 在场状态（严格白名单列！）
        const nameIdx = header.findIndex((h) => h && NAME_COL_RE.test(h));
        if (nameIdx < 0) continue;
        // 避免误把物品表/技能表的“名称”列当成人物：表名需符合人物表，或表头含明确的“姓名/角色名/人物名”
        const strictPersonHeader = /^(?:姓名|角色名|人物名|角色名称|人物名称|全名|character|npc)$/i.test(header[nameIdx]);
        if (!isPersonTable && !strictPersonHeader) continue;
        if (NON_PERSON_TABLE_NAME_RE.test(tableName)) continue;

        const aliasCols = [];
        let locIdx = -1;
        let presentIdx = -1;
        let roleIdx = -1;
        header.forEach((h, idx) => {
            if (!h || idx === nameIdx) return;
            if (h.split(/\s*[/／、]\s*/).every((part) => ALIAS_COL_RE.test(part))) aliasCols.push(idx);
            if (locIdx < 0 && LOC_COL_RE.test(h)) locIdx = idx;
            if (presentIdx < 0 && PRESENT_COL_RE.test(h)) presentIdx = idx;
            if (roleIdx < 0 && ROLE_COL_RE.test(h)) roleIdx = idx;
        });

        for (let r = start; r < rows.length; r++) {
            const row = rows[r];
            if (!row || typeof row !== 'object') continue;
            const rawName = cleanCell(readCell(row, nameIdx));
            if (!rawName || rawName.length > 20 || isPlaceholder(rawName)) continue;

            // 剔除括号附注中的别名并拆入 aliases，例如 "陈墨瞳（诺诺）" -> name="陈墨瞳", alias="诺诺"
            let name = rawName;
            const inlineAliases = [];
            const parenMatch = rawName.match(/^([^()（）]{1,16})[（(]([^()（）]{1,16})[）)]$/);
            if (parenMatch) {
                name = cleanCell(parenMatch[1]);
                inlineAliases.push(...splitAliases(parenMatch[2]));
            }
            if (!name || name.length > 20 || isPlaceholder(name)) continue;

            const roleVal = roleIdx >= 0 ? cleanCell(readCell(row, roleIdx)) : '';
            const aliasVals = [...inlineAliases, ...aliasCols.flatMap((ci) => splitAliases(readCell(row, ci)))];

            // 主角行自动排除并收集其自称别名防误抓
            if (
                PROTAGONIST_MARKER_RE.test(name) ||
                PROTAGONIST_MARKER_RE.test(roleVal) ||
                (playerNameLower && name.toLowerCase() === playerNameLower)
            ) {
                if (!PROTAGONIST_MARKER_RE.test(name)) playerAliases.add(name);
                for (const a of aliasVals) playerAliases.add(a);
                if (!currentLocation && locIdx >= 0 && !isPlaceholder(readCell(row, locIdx))) currentLocation = cleanCell(readCell(row, locIdx)).slice(0, 40);
                continue;
            }

            const locVal = locIdx >= 0 && !isPlaceholder(readCell(row, locIdx)) ? cleanCell(readCell(row, locIdx)).slice(0, 40) : '';
            const presVal = presentIdx >= 0 ? parsePresenceText(readCell(row, presentIdx)) : null;
            const allAliases = [...deriveBuiltInAliases(name), ...aliasVals].filter(
                (a, i, arr) => a !== name && arr.indexOf(a) === i,
            );

            rawChars.push({
                name,
                aliases: allAliases.slice(0, 8),
                location: locVal,
                presentHint: presVal,
                archived: false,
                source: sourceTag,
            });
        }
    }

    // 用同源提取到的 currentLocation 给缺 presentHint 的角色推导空间在场提示
    const characters = rawChars.map((c) => {
        let hint = c.presentHint;
        if (hint === null && options.inferPresence !== false && currentLocation && c.location) {
            hint = inferSpatialPresence(currentLocation, c.location);
        }
        return { ...c, presentHint: hint };
    });

    if (!currentLocation && characters.length === 0 && playerAliases.size === 0) return empty;
    return {
        available: true,
        source: sourceTag,
        currentLocation,
        playerAliases: [...playerAliases],
        characters,
    };
}

/**
 * 2. 从龙血玄黄 / ACU 数据库 (window.AutoCardUpdaterAPI.exportTableAsJson) 提取人物与时空地点
 */
export function extractAcuDatabaseDirectory(win = globalThis, options = {}) {
    const empty = { available: false, source: 'acu', currentLocation: '', playerAliases: [], characters: [] };
    try {
        const api = win?.AutoCardUpdaterAPI;
        if (!api || typeof api.exportTableAsJson !== 'function') return empty;
        const sheets = unpackRosterTables(api.exportTableAsJson());
        return extractDirectoryFromTableSheets(sheets, 'acu', options);
    } catch {
        return empty;
    }
}

/**
 * 3. 从记忆增强表格 (window.stMemoryEnhancement) 或聊天记录 dataTable 提取人物与地点
 */
export function extractMemoryTableDirectory(win = globalThis, chat = [], options = {}) {
    const readers = [
        () => win?.stMemoryEnhancement?.ext_getAllTables?.(),
        () => win?.stMemoryEnhancement?.ext_exportAllTablesAsJson?.(),
    ];
    for (const message of chat.slice(-12).reverse()) {
        readers.push(() => message?.dataTable, () => message?.extra?.dataTable);
    }
    let firstAvailable;
    for (const read of readers) {
        const directory = readOptional(() => extractDirectoryFromTableSheets(unpackRosterTables(read()), 'memory_table', options));
        if (directory?.characters.length) return directory;
        if (directory?.available) firstAvailable ||= directory;
    }
    return firstAvailable || extractDirectoryFromTableSheets([], 'memory_table', options);
}

/**
 * 4. 从 WTracker (chat[i].extra.wtracker / chatMetadata.wtracker) 白名单提取当前地点与在场人物
 */
export function extractWTrackerDirectory(win = globalThis, chat = [], options = {}) {
    const empty = { available: false, source: 'wtracker', currentLocation: '', playerAliases: [], characters: [] };
    try {
        const readTracker = (raw) => {
            if (typeof raw === 'string' && raw.trim().startsWith('{')) {
                try { raw = JSON.parse(raw); } catch { return []; }
            }
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
            return [...['snapshot', 'data', 'tracker', 'scene'].map((key) => ownField(raw, [key])), raw]
                .filter((layer) => layer && typeof layer === 'object');
        };
        const candidates = [];
        for (let i = chat.length - 1; i >= Math.max(0, chat.length - 10); i--) {
            candidates.push(() => chat[i]?.extra?.wtracker ?? chat[i]?.extra?.wTracker ?? chat[i]?.wtracker);
        }
        candidates.push(() => {
            const metadata = win?.SillyTavern?.getContext?.()?.chatMetadata;
            return metadata?.wtracker ?? metadata?.wTracker;
        });
        let currentLocation = '';
        const people = new Map();
        const playerName = cleanCell(options.playerName).toLowerCase();
        for (const candidate of candidates) {
            const layers = readOptional(() => readTracker(candidate())) || [];
            for (const layer of layers) {
                currentLocation ||= readPlayerLocation(layer);
                for (const field of ['present', 'Present', 'charactersPresent', 'presentCharacters', '在场人物', '在场角色']) {
                    addRosterPeople(people, ownField(layer, [field]), { source: 'wtracker', playerName, present: true });
                }
                for (const field of ['characters', 'Characters', 'npcs', 'roster', '人物', '角色']) {
                    addRosterPeople(people, ownField(layer, [field]), { source: 'wtracker', playerName });
                }
            }
            if (currentLocation || people.size) break;
        }
        const characters = [...people.values()].map((person) => ({
            ...person,
            presentHint: person.presentHint ?? (options.inferPresence !== false ? inferSpatialPresence(currentLocation, person.location) : null),
        }));

        if (!currentLocation && characters.length === 0) return empty;
        return { available: true, source: 'wtracker', currentLocation, playerAliases: [], characters };
    } catch {
        return empty;
    }
}

/**
 * 五源合一统一权威人物名录聚合（MVU + 柏宝书 + ACU/龙血玄黄数据库 + 记忆增强表格 + WTracker）
 * 返回结构完全向下兼容原 extractMvuCharacterDirectory，并附带 `sources` 列表供面板展示。
 */
export function extractExternalCharacterDirectory(win = globalThis, chat = [], options = {}) {
    const mvu = readOptional(() => extractMvuCharacterDirectory(win, chat, { inferPresence: false }));
    const sourceOptions = { ...options, inferPresence: false };
    const baibai = readOptional(() => extractBaiBaiBookDirectory(win, sourceOptions));
    const acu = readOptional(() => extractAcuDatabaseDirectory(win, sourceOptions));
    const memTable = readOptional(() => extractMemoryTableDirectory(win, chat, sourceOptions));
    const wt = readOptional(() => extractWTrackerDirectory(win, chat, sourceOptions));

    const packs = [
        { tag: 'mvu', label: 'MVU', dir: mvu },
        { tag: 'baibai', label: '柏宝书', dir: baibai },
        { tag: 'acu', label: 'ACU数据库', dir: acu },
        { tag: 'memory_table', label: '记忆表格', dir: memTable },
        { tag: 'wtracker', label: 'WTracker', dir: wt },
    ].filter((p) => p.dir && p.dir.available);

    if (packs.length === 0) {
        return { available: false, sources: [], sourceLabels: [], currentLocation: '', playerAliases: [], characters: [] };
    }

    const sources = packs.map((p) => p.tag);
    const sourceLabels = packs.map((p) => p.label);

    // 主角当前地点按权威度优先取非空：MVU > 柏宝书 > ACU > 记忆表格
    let currentLocation = '';
    for (const p of packs) {
        currentLocation = cleanRosterLocation(p.dir.currentLocation);
        if (currentLocation) break;
    }

    // 汇总主角自称集合，过滤跨源残留的主角条目
    const playerAliasesSet = new Set();
    if (options.playerName) playerAliasesSet.add(cleanCell(options.playerName));
    for (const p of packs) {
        for (const pa of p.dir.playerAliases || []) {
            if (pa) playerAliasesSet.add(pa);
        }
    }
    const playerLowerSet = new Set([...playerAliasesSet].map((s) => s.toLowerCase()));

    const mergedList = [];
    const findExisting = (name, aliases, source) => {
        const key = name.toLowerCase();
        const exact = mergedList.find((item) => item.name.toLowerCase() === key);
        if (exact) return exact;
        const aliasKeys = new Set(aliases.map((s) => s.toLowerCase()));
        const matches = mergedList.filter((item) => !item.sources.includes(source) &&
            (aliasKeys.has(item.name.toLowerCase()) || item.aliases.some((a) => a.toLowerCase() === key)));
        return matches.length === 1 ? matches[0] : null;
    };

    for (const p of packs) {
        for (const ch of p.dir.characters || []) {
            const cleanName = cleanCell(ch.name);
            if (!cleanName || PROTAGONIST_MARKER_RE.test(cleanName) || playerLowerSet.has(cleanName.toLowerCase())) continue;
            const aliases = (ch.aliases || []).map(cleanCell).filter((a) => a && !playerLowerSet.has(a.toLowerCase()) && !PROTAGONIST_MARKER_RE.test(a));
            const existing = findExisting(cleanName, aliases, p.tag);
            if (!existing) {
                const loc = cleanRosterLocation(ch.location);
                const hint = typeof ch.presentHint === 'boolean' ? ch.presentHint : null;
                mergedList.push({
                    name: cleanName,
                    aliases: [...new Set([...aliases, ...deriveBuiltInAliases(cleanName).filter((a) => !playerLowerSet.has(a.toLowerCase()))])]
                        .filter((a) => a && a !== cleanName)
                        .slice(0, 8),
                    location: loc,
                    presentHint: hint,
                    archived: Boolean(ch.archived),
                    important: Boolean(ch.important),
                    source: ch.source || p.tag,
                    sources: [p.tag],
                });
            } else {
                // 跨源合并：合并外号、补全缺失地点与在场提示
                const aliasSet = new Set([
                    ...(existing.aliases || []),
                    ...(cleanName !== existing.name ? [cleanName] : []),
                    ...aliases,
                ]);
                aliasSet.delete(existing.name);
                existing.aliases = [...aliasSet].filter(Boolean).slice(0, 8);
                existing.location ||= cleanRosterLocation(ch.location);
                if (existing.presentHint === null && typeof ch.presentHint === 'boolean') {
                    existing.presentHint = ch.presentHint;
                }
                if (ch.important) existing.important = true;
                if (!ch.archived) existing.archived = false;
                if (!existing.sources.includes(p.tag)) existing.sources.push(p.tag);
            }
        }
    }

    return {
        available: true,
        sources,
        sourceLabels,
        currentLocation,
        playerAliases: [...playerAliasesSet].filter(Boolean),
        characters: mergedList.map((ch) => ({ ...ch, presentHint: ch.presentHint ?? inferSpatialPresence(currentLocation, ch.location) })),
    };
}
