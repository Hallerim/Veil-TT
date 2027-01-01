/**
 * Veil-TT Unified Semantic Bus (v0.2.1)
 *
 * 根因修复：
 *  - P1-16：全对象图递归深度冻结；
 *  - P1-Q (R47)：对外公开的 belief() 只返回脱敏摘要（不含原始 evidence 文本，防侧信道泄露未授权上下文）；
 *                新增 resetForChat()，切聊时彻底清空上一聊天的 scene、lastCritic 与 lastWiAudit。
 */

import { getBelief } from './epistemic-engine.js';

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

export function createSemanticBus(win = globalThis) {
    let snapshot = {
        version: '0.3.2',
        updatedAt: 0,
        chatId: '',
        scene: createEmptySceneSnapshot(),
        ledger: null,
        lastCritic: null,
        lastWiAudit: null,
    };

    function findCharacter(charQuery) {
        const q = String(charQuery || '').trim().toLowerCase();
        if (!q || !snapshot.ledger?.characters) return null;
        return snapshot.ledger.characters.find(
            (c) =>
                c.id.toLowerCase() === q ||
                c.name.toLowerCase() === q ||
                (Array.isArray(c.aliases) && c.aliases.some((a) => String(a).toLowerCase() === q)),
        );
    }

    function findFact(factQuery) {
        const q = String(factQuery || '').trim().toLowerCase();
        if (!q || !snapshot.ledger?.facts) return null;
        return snapshot.ledger.facts.find((f) => f.id.toLowerCase() === q || f.title.toLowerCase() === q);
    }

    function lookupBelief(charQuery, factQuery) {
        const ch = findCharacter(charQuery);
        const fact = findFact(factQuery);
        if (!ch || !fact || !snapshot.ledger) return null;
        return getBelief(snapshot.ledger, ch.id, fact.id);
    }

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

        const beliefsSummary = {};
        for (const [k, v] of Object.entries(snapshot.ledger?.beliefs || {})) {
            beliefsSummary[k] = {
                awareness: v.awareness,
                maxClueLevel: v.maxClueLevel,
                knowsTruth: Boolean(v.knowsTruth),
                locked: Boolean(v.locked),
            };
        }

        const api = {
            version: snapshot.version,
            updatedAt: snapshot.updatedAt,
            chatId: snapshot.chatId,
            scene: sceneCopy,
            characters: (snapshot.ledger?.characters || []).map((c) => ({
                id: c.id,
                name: c.name,
                present: Boolean(c.present),
            })),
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
                return Boolean(snapshot.scene.combatActive);
            },
            realityLayer() {
                return snapshot.scene.realityLayer;
            },
            tension() {
                return snapshot.scene.tensionScore;
            },
            hostility() {
                return snapshot.scene.hostilityScore;
            },
            deception() {
                return snapshot.scene.deceptionProb;
            },
        };

        return deepFreeze(api);
    }

    function publish() {
        const frozen = buildFrozenPublicApi();
        try {
            win.VEIL = frozen;
            win.veil = frozen;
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
            version: '0.3.2',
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
