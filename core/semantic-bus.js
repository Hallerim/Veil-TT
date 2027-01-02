/**
 * Veil-TT Unified Semantic Bus
 *
 * 根因修复：
 *  - P1-16：全对象图递归深度冻结；
 *  - P1-Q (R47)：对外公开的 belief() 只返回脱敏摘要（不含原始 evidence 文本，防侧信道泄露未授权上下文）；
 *                新增 resetForChat()，切聊时彻底清空上一聊天的 scene、lastCritic 与 lastWiAudit。
 */

export function deepFreeze(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (!Object.isFrozen(obj)) {
        Object.freeze(obj);
    }
    for (const key of Object.keys(obj)) {
        deepFreeze(obj[key]);
    }
    return obj;
}

function createEmptySceneSnapshot() {
    return {
        realityLayer: 'main_reality',
        realityConfidence: 1,
        realityAccepted: true,
        combatScore: 0,
        combatActive: false,
        tensionScore: 0,
        tensionTailProb: 0,
        hostilityScore: 0,
        hostilityTailProb: 0,
        deceptionProb: 0,
        conflictCount: 0,
        events: [],
    };
}

export const VEIL_VERSION = '2.0.0';

export function createSemanticBus(win = globalThis) {
    let snapshot = {
        version: VEIL_VERSION,
        updatedAt: 0,
        chatId: '',
        scene: createEmptySceneSnapshot(),
        ledger: null,
        lastCritic: null,
        lastWiAudit: null,
    };

    function buildFrozenPublicApi() {
        const sceneCopy = structuredClone(snapshot.scene);
        // 对外总线隐藏内部原始 events 文本细节，只保留统计与结构化状态 (P1-Q)
        sceneCopy.events = (sceneCopy.events || []).map((ev) => ({
            id: ev.id,
            scene: ev.scene,
            channel: ev.channel,
            nowReal: ev.nowReal,
            isPublic: ev.isPublic,
            combatScore: ev.combatScore,
        }));

        const activeFacts = (snapshot.ledger?.facts || []).filter((fact) => !fact.archived);
        const activeFactIds = new Set(activeFacts.map((fact) => fact.id));
        const beliefsSummary = {};
        for (const [k, v] of Object.entries(snapshot.ledger?.beliefs || {})) {
            if (!activeFactIds.has(k.split('::')[1])) continue;
            beliefsSummary[k] = {
                awareness: v.awareness,
                maxClueLevel: v.maxClueLevel,
                knowsTruth: Boolean(v.knowsTruth),
                locked: Boolean(v.locked),
            };
        }
        const normalizeQuery = (value) => String(value ?? '').trim().toLowerCase();
        const characters = (snapshot.ledger?.characters || []).map((c) => ({
            id: c.id, name: c.name, present: Boolean(c.present),
        }));
        const aliases = (snapshot.ledger?.characters || []).map((c) => (c.aliases || []).map(normalizeQuery));
        const facts = activeFacts.map((f) => ({ id: f.id, title: normalizeQuery(f.title) }));
        const findCharacter = (query) => {
            const key = normalizeQuery(query);
            if (!key) return null;
            const direct = characters.find((c) => normalizeQuery(c.id) === key);
            if (direct) return direct;
            const names = characters.filter((c) => normalizeQuery(c.name) === key);
            if (names.length) return names.length === 1 ? names[0] : null;
            const matches = characters.filter((_, i) => aliases[i].includes(key));
            return matches.length === 1 ? matches[0] : null;
        };
        const lookupBelief = (charQuery, factQuery) => {
            const character = findCharacter(charQuery);
            const key = normalizeQuery(factQuery);
            const fact = key && (facts.find((f) => normalizeQuery(f.id) === key) || facts.find((f) => f.title === key));
            if (!character || !fact) return null;
            return beliefsSummary[`${character.id}::${fact.id}`] ||
                { awareness: 'unaware', maxClueLevel: -1, knowsTruth: false, locked: false };
        };

        const api = {
            version: snapshot.version,
            updatedAt: snapshot.updatedAt,
            chatId: snapshot.chatId,
            scene: sceneCopy,
            characters,
            beliefs: beliefsSummary,
            lastCritic: snapshot.lastCritic
                ? {
                      overallLevel: snapshot.lastCritic.overallLevel,
                      passed: Boolean(snapshot.lastCritic.passed),
                      inconclusive: Boolean(snapshot.lastCritic.inconclusive),
                      violationCount: Array.isArray(snapshot.lastCritic.violations) ? snapshot.lastCritic.violations.length : 0,
                      timestamp: snapshot.lastCritic.timestamp || 0,
                  }
                : null,
            lastWiAudit: snapshot.lastWiAudit
                ? {
                      warningCount: Array.isArray(snapshot.lastWiAudit.warnings) ? snapshot.lastWiAudit.warnings.length : 0,
                      checkedEntries: snapshot.lastWiAudit.checkedEntries || 0,
                      timestamp: snapshot.lastWiAudit.timestamp || 0,
                  }
                : null,

            knows(charQuery, factQuery) {
                const b = lookupBelief(charQuery, factQuery);
                return b?.awareness === 'known';
            },
            knowsTruth(charQuery, factQuery) {
                const b = lookupBelief(charQuery, factQuery);
                return Boolean(b?.awareness === 'known' && b?.knowsTruth === true);
            },
            suspects(charQuery, factQuery) {
                const b = lookupBelief(charQuery, factQuery);
                return b?.awareness === 'suspect' || b?.awareness === 'fragment';
            },
            hasFalseBelief(charQuery, factQuery) {
                const b = lookupBelief(charQuery, factQuery);
                return b?.awareness === 'false_belief';
            },
            isPresent(charQuery) {
                return Boolean(findCharacter(charQuery)?.present);
            },
            belief(charQuery, factQuery) {
                const b = lookupBelief(charQuery, factQuery);
                if (!b) return null;
                // 脱敏公开：绝不泄露原始 evidence 原句切片 (P1-Q)
                return deepFreeze({
                    awareness: b.awareness,
                    maxClueLevel: b.maxClueLevel,
                    knowsTruth: Boolean(b.knowsTruth),
                    locked: Boolean(b.locked),
                });
            },
            isCombatActive() {
                return Boolean(sceneCopy.combatActive);
            },
            realityLayer() {
                return sceneCopy.realityLayer;
            },
            tension() {
                return sceneCopy.tensionScore;
            },
            hostility() {
                return sceneCopy.hostilityScore;
            },
            deception() {
                return sceneCopy.deceptionProb;
            },
        };

        return deepFreeze(api);
    }

    function publish() {
        const frozen = buildFrozenPublicApi();
        try {
            for (const name of ['VEIL', 'veil']) {
                Object.defineProperty(win, name, { value: frozen, configurable: true, enumerable: true, writable: false });
            }
        } catch {
            // ignore
        }
        return frozen;
    }

    function update(patch = {}) {
        snapshot = {
            ...snapshot,
            ...patch,
            updatedAt: Date.now(),
        };
        return publish();
    }

    /**
     * 切换聊天或重置会话时，彻底清空上一聊天的 scene / Critic / WI 审计残留 (P1-Q / R47)
     */
    function resetForChat(chatId = '', ledger = null) {
        snapshot = {
            version: VEIL_VERSION,
            updatedAt: Date.now(),
            chatId: String(chatId || ''),
            scene: createEmptySceneSnapshot(),
            ledger,
            lastCritic: null,
            lastWiAudit: null,
        };
        return publish();
    }

    publish();

    return {
        update,
        resetForChat,
        getSnapshot: () => deepFreeze(structuredClone(snapshot)),
    };
}
