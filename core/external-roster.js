/**
 * Veil-TT 外部权威人物名录聚合器 (v0.9.0)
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
const LOCATION_TABLE_NAME_RE = /(?:时空|全局|状态|环境|场景|世界|时间|地点|位置|global|world|scene|state|time|location)/i;

const NAME_COL_RE = /^(?:姓名|角色名|人物名|角色名称|人物名称|名字|名称|人物|角色|全名|name|character|npc)$/i;
const ALIAS_COL_RE = /^(?:别名|外号|昵称|称呼|代号|绰号|化名|马甲|伪装|表层姓名|真名|别称|曾用名|称号|aliases?|nicknames?|codename|aka)$/i;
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
        if (!clean || clean.length < 1 || clean.length > 16) continue;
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

function inferSpatialPresence(currentLocation, charLocation) {
    const cur = cleanCell(currentLocation);
    const loc = cleanCell(charLocation);
    if (!cur || !loc || isPlaceholder(cur) || isPlaceholder(loc)) return null;
    const normCur = cur.replace(/[·\s\-—/\\>→>·,，。()（）\[\]【】]/g, '').toLowerCase();
    const normChar = loc.replace(/[·\s\-—/\\>→>·,，。()（）\[\]【】]/g, '').toLowerCase();
    if (normCur.length < 2 || normChar.length < 2) return null;
    if (normCur === normChar) return true;
    if (normCur.includes(normChar) || normChar.includes(normCur)) return null;
    return false;
}

function parsePresenceText(raw) {
    if (typeof raw === 'boolean') return raw;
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
    try {
        const api = win?.STBaiBaiBook;
        if (!api || typeof api.getSnapshot !== 'function') return empty;
        const snap = api.getSnapshot();
        if (!snap || typeof snap !== 'object') return empty;

        const stateLoc = cleanCell(snap.state?.location);
        const pathTail = Array.isArray(snap.state?.locationPath) && snap.state.locationPath.length > 0
            ? cleanCell(snap.state.locationPath[snap.state.locationPath.length - 1])
            : '';
        let currentLocation = !isPlaceholder(stateLoc) ? stateLoc : !isPlaceholder(pathTail) ? pathTail : '';
        let playerAliases = [];

        const playerNameLower = cleanCell(options.playerName).toLowerCase();
        const characters = [];

        if (Array.isArray(snap.npcs)) {
            for (const npc of snap.npcs) {
                if (!npc || typeof npc !== 'object') continue;
                const name = cleanCell(npc.name);
                if (!name || name.length > 20 || isPlaceholder(name)) continue;
                if (PROTAGONIST_MARKER_RE.test(name)) continue;
                if (playerNameLower && name.toLowerCase() === playerNameLower) continue;

                const loc = isPlaceholder(npc.location) ? '' : cleanCell(npc.location);
                let presentHint = null;
                if (npc.follow === true) {
                    presentHint = true;
                } else if (options.inferPresence !== false && loc && currentLocation) {
                    presentHint = inferSpatialPresence(currentLocation, loc);
                }

                // 安全白名单：只取别名/衍生简称，绝不读取 affinityInner / affinityNote / lifeDetails 等敏感字段
                const aliases = [
                    ...deriveBuiltInAliases(name),
                    ...(Array.isArray(npc.aliases) ? npc.aliases.flatMap((a) => splitAliases(a)) : splitAliases(npc.alias || npc.nickname || '')),
                ].filter((a, i, arr) => a !== name && arr.indexOf(a) === i);

                characters.push({
                    name,
                    aliases: aliases.slice(0, 8),
                    location: loc,
                    presentHint,
                    archived: false,
                    important: Boolean(npc.important),
                    source: 'baibai',
                });
            }
        }

        // 若柏宝书还挂载了自定义变量树 (snap.vars)，顺手用安全只读白名单补扫一遍
        if (snap.vars && typeof snap.vars === 'object' && !Array.isArray(snap.vars) && Object.keys(snap.vars).length > 0) {
            const fakeWin = { SillyTavern: { getContext: () => ({ chatMetadata: { variables: { stat_data: snap.vars } } }) } };
            const fromVars = extractMvuCharacterDirectory(fakeWin, [], { inferPresence: options.inferPresence });
            if (fromVars.available) {
                currentLocation ||= fromVars.currentLocation;
                playerAliases = fromVars.playerAliases;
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
    } catch {
        return empty;
    }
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
        const tableName = cleanCell(sheet.name || sheet.tableName || '');
        const rows = Array.isArray(sheet.content)
            ? sheet.content
            : Array.isArray(sheet.data)
              ? sheet.data
              : Array.isArray(sheet.rows)
                ? sheet.rows
                : [];
        if (rows.length < 2) continue;

        const header = Array.isArray(rows[0]) ? rows[0].map((c) => cleanCell(c)) : [];
        if (header.length === 0) continue;

        const isLocTable = LOCATION_TABLE_NAME_RE.test(tableName) && !/(?:纪要|总结|事件|日志|大纲|时间线|summary|chronicle|event|timeline|log)/i.test(tableName);
        const isPersonTable = PERSON_TABLE_NAME_RE.test(tableName) && !NON_PERSON_TABLE_NAME_RE.test(tableName);

        // 1. 从时空表 / 全局数据表提取主角当前地点（取最后一条有效记录）
        if (isLocTable && !isPersonTable) {
            const locIdx = header.findIndex((h) => h && LOC_COL_RE.test(h));
            if (locIdx >= 0) {
                for (let r = rows.length - 1; r >= 1; r--) {
                    const row = rows[r];
                    if (!Array.isArray(row)) continue;
                    const val = cleanCell(row[locIdx]);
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

        for (let r = 1; r < rows.length; r++) {
            const row = rows[r];
            if (!Array.isArray(row)) continue;
            const rawName = cleanCell(row[nameIdx]);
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

            const roleVal = roleIdx >= 0 ? cleanCell(row[roleIdx]) : '';
            const aliasVals = [...inlineAliases, ...aliasCols.flatMap((ci) => splitAliases(row[ci]))];

            // 主角行自动排除并收集其自称别名防误抓
            if (
                PROTAGONIST_MARKER_RE.test(name) ||
                PROTAGONIST_MARKER_RE.test(roleVal) ||
                (playerNameLower && name.toLowerCase() === playerNameLower)
            ) {
                if (!PROTAGONIST_MARKER_RE.test(name)) playerAliases.add(name);
                for (const a of aliasVals) playerAliases.add(a);
                if (!currentLocation && locIdx >= 0 && !isPlaceholder(row[locIdx])) currentLocation = cleanCell(row[locIdx]).slice(0, 40);
                continue;
            }

            const locVal = locIdx >= 0 && !isPlaceholder(row[locIdx]) ? cleanCell(row[locIdx]).slice(0, 40) : '';
            const presVal = presentIdx >= 0 ? parsePresenceText(row[presentIdx]) : null;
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
        const data = api.exportTableAsJson();
        if (!data || typeof data !== 'object') return empty;

        const sheets = [];
        for (const [key, val] of Object.entries(data)) {
            if (!val || typeof val !== 'object') continue;
            if (key === 'mate' || key === 'meta') continue;
            if (Array.isArray(val.content) || Array.isArray(val.data) || Array.isArray(val.rows)) {
                sheets.push(val);
            }
        }
        return extractDirectoryFromTableSheets(sheets, 'acu', options);
    } catch {
        return empty;
    }
}

/**
 * 3. 从记忆增强表格 (window.stMemoryEnhancement) 或聊天记录 dataTable 提取人物与地点
 */
export function extractMemoryTableDirectory(win = globalThis, chat = [], options = {}) {
    const empty = { available: false, source: 'memory_table', currentLocation: '', playerAliases: [], characters: [] };
    try {
        const sheets = [];
        const api = win?.stMemoryEnhancement;
        if (api && typeof api.ext_getAllTables === 'function') {
            const list = api.ext_getAllTables();
            if (Array.isArray(list)) sheets.push(...list);
        }
        if (sheets.length === 0 && api && typeof api.ext_exportAllTablesAsJson === 'function') {
            const obj = api.ext_exportAllTablesAsJson();
            if (obj && typeof obj === 'object') {
                for (const val of Object.values(obj)) {
                    if (val && typeof val === 'object' && (Array.isArray(val.content) || Array.isArray(val.data) || Array.isArray(val.rows))) {
                        sheets.push(val);
                    }
                }
            }
        }

        // 兜底：若全局 API 不存在（如部分离线环境），扫描最近 12 条消息上的 dataTable
        if (sheets.length === 0 && Array.isArray(chat) && chat.length > 0) {
            const minIdx = Math.max(0, chat.length - 12);
            for (let i = chat.length - 1; i >= minIdx; i--) {
                const dt = chat[i]?.dataTable;
                if (Array.isArray(dt) && dt.length > 0) {
                    sheets.push(...dt);
                    break;
                }
            }
        }

        return extractDirectoryFromTableSheets(sheets, 'memory_table', options);
    } catch {
        return empty;
    }
}

/**
 * 4. 从 WTracker (chat[i].extra.wtracker / chatMetadata.wtracker) 白名单提取当前地点与在场人物
 */
export function extractWTrackerDirectory(win = globalThis, chat = [], options = {}) {
    const empty = { available: false, source: 'wtracker', currentLocation: '', playerAliases: [], characters: [] };
    try {
        let wtObj = null;
        if (Array.isArray(chat) && chat.length > 0) {
            const minIdx = Math.max(0, chat.length - 10);
            for (let i = chat.length - 1; i >= minIdx; i--) {
                const candidate = chat[i]?.extra?.wtracker || chat[i]?.wtracker;
                if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
                    wtObj = candidate;
                    break;
                }
            }
        }
        if (!wtObj) {
            const ctx = win?.SillyTavern?.getContext?.();
            const metaWt = ctx?.chatMetadata?.wtracker;
            if (metaWt && typeof metaWt === 'object' && !Array.isArray(metaWt)) {
                wtObj = metaWt;
            }
        }
        if (!wtObj) return empty;

        const playerNameLower = cleanCell(options.playerName).toLowerCase();
        const locRaw =
            wtObj.location ||
            wtObj.Location ||
            wtObj.current_location ||
            wtObj['当前地点'] ||
            wtObj['地点'] ||
            wtObj.scene?.location ||
            '';
        const currentLocation = !isPlaceholder(locRaw) ? cleanCell(locRaw).slice(0, 40) : '';

        const characters = [];
        const pushChar = (rawName, charLoc = '', presHint = null, aliases = []) => {
            const name = cleanCell(rawName);
            if (!name || name.length > 20 || isPlaceholder(name)) return;
            if (PROTAGONIST_MARKER_RE.test(name)) return;
            if (playerNameLower && name.toLowerCase() === playerNameLower) return;
            const existing = characters.find((c) => c.name.toLowerCase() === name.toLowerCase());
            const loc = !isPlaceholder(charLoc) ? cleanCell(charLoc).slice(0, 40) : '';
            const hint = presHint !== null ? presHint : options.inferPresence !== false && loc && currentLocation ? inferSpatialPresence(currentLocation, loc) : null;
            if (existing) {
                existing.aliases = [...new Set([...existing.aliases, ...aliases])].filter((a) => a !== name).slice(0, 8);
                existing.location ||= loc;
                existing.presentHint ??= hint;
                return;
            }
            characters.push({
                name,
                aliases: [...deriveBuiltInAliases(name), ...aliases].filter((a, i, arr) => a !== name && arr.indexOf(a) === i).slice(0, 8),
                location: loc,
                presentHint: hint,
                archived: false,
                source: 'wtracker',
            });
        };

        const presentList = wtObj.present || wtObj.Present || wtObj.charactersPresent || wtObj['在场人物'] || wtObj['在场角色'];
        if (Array.isArray(presentList)) {
            for (const item of presentList) {
                if (typeof item === 'string') pushChar(item, '', true);
                else if (item && typeof item === 'object') pushChar(item.name || item['姓名'], item.location || '', true, splitAliases(item.aliases || item.alias || ''));
            }
        } else if (typeof presentList === 'string') {
            for (const name of splitAliases(presentList)) pushChar(name, '', true);
        }

        const charContainer = wtObj.characters || wtObj.Characters || wtObj.npcs || wtObj['人物'];
        if (Array.isArray(charContainer)) {
            for (const item of charContainer) {
                if (typeof item === 'string') pushChar(item);
                else if (item && typeof item === 'object') {
                    pushChar(
                        item.name || item['姓名'],
                        item.location || item['地点'] || '',
                        parsePresenceText(item.present ?? item['在场'] ?? item.status),
                        Array.isArray(item.aliases) ? item.aliases.flatMap((a) => splitAliases(a)) : splitAliases(item.alias || ''),
                    );
                }
            }
        } else if (charContainer && typeof charContainer === 'object') {
            for (const [k, v] of Object.entries(charContainer)) {
                if (v && typeof v === 'object') {
                    pushChar(
                        v.name || k,
                        v.location || v['地点'] || '',
                        parsePresenceText(v.present ?? v['在场'] ?? v.status),
                        Array.isArray(v.aliases) ? v.aliases.flatMap((a) => splitAliases(a)) : splitAliases(v.alias || ''),
                    );
                }
            }
        }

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
    const mvu = extractMvuCharacterDirectory(win, chat, { inferPresence: false });
    const sourceOptions = { ...options, inferPresence: false };
    const baibai = extractBaiBaiBookDirectory(win, sourceOptions);
    const acu = extractAcuDatabaseDirectory(win, sourceOptions);
    const memTable = extractMemoryTableDirectory(win, chat, sourceOptions);
    const wt = extractWTrackerDirectory(win, chat, sourceOptions);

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
        if (p.dir.currentLocation && !isPlaceholder(p.dir.currentLocation)) {
            currentLocation = p.dir.currentLocation;
            break;
        }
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
                const loc = isPlaceholder(ch.location) ? '' : cleanCell(ch.location);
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
                if (!existing.location && ch.location && !isPlaceholder(ch.location)) {
                    existing.location = cleanCell(ch.location);
                }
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
