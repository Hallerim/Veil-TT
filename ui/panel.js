/**
 * Veil-TT 工作台界面
 * 界面挂载到扩展抽屉、魔术棒菜单和独立工作台浮层。
 */

import { getBelief } from '../core/epistemic-engine.js';
import { openWorldInfoEntryInTT, resolveSidecarMetaForChat, scanWorldInfoSpoilerRisks } from '../core/worldinfo-bridge.js';
import { isLocalEndpoint, RECOMMENDED_DECISION_MODELS, resolveActualRequestTarget } from '../core/decisions-client.js';
import { parseBackfillFloorRange } from '../core/history-backfill.js';
import { getOriginSafe } from '../core/store.js';

const STYLE_ID = 'veil_tt_styles_v22';
const DRAWER_ID = 'veil_tt_drawer_card';
const MODAL_ID = 'veil_tt_workbench_modal';
const WAND_ITEM_ID = 'veil_wand_menu_item';

function downloadJson(text, filename) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const BELIEF_CYCLE = ['unaware', 'fragment', 'suspect', 'known_clue', 'known_truth', 'false_belief'];

const BELIEF_META = {
    unaware: { label: '未知', cls: 'veil-b-unaware' },
    fragment: { label: '碎片', cls: 'veil-b-fragment' },
    suspect: { label: '怀疑', cls: 'veil-b-suspect' },
    known_clue: { label: '浅层已知', cls: 'veil-b-known-clue' },
    known_truth: { label: '已知真相', cls: 'veil-b-known' },
    false_belief: { label: '误信', cls: 'veil-b-false' },
};

const CHANNEL_PRESETS = {
    official: {
        label: 'Google 官方 API',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        apiProtocol: 'auto',
        proxyMode: 'auto',
        model: 'gemini-decision-1',
        criticModel: 'gemini-decision-2',
        timeoutMs: 10000,
        criticTimeoutMs: 18000,
    },
    proxy_gw: {
        label: '自定义 API 接口',
        endpointPlaceholder: 'https://your-api-host/v1 或 https://your-api-host',
        apiProtocol: 'auto',
        proxyMode: 'auto',
        model: 'gemini-decision-1',
        criticModel: 'gemini-decision-2',
        timeoutMs: 12000,
        criticTimeoutMs: 25000,
    },
    openai_compat: {
        label: 'OpenAI 兼容聊天模型',
        endpointPlaceholder: 'https://api.openai.com/v1 或任意 OpenAI 兼容地址',
        apiProtocol: 'openai_chat',
        proxyMode: 'auto',
        model: 'gpt-4o-mini',
        criticModel: '',
        timeoutMs: 20000,
        criticTimeoutMs: 28000,
    },
};

function escHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getBeliefModeKey(b) {
    if (!b || b.awareness === 'unaware') return 'unaware';
    if (b.awareness === 'known') return b.knowsTruth ? 'known_truth' : 'known_clue';
    return b.awareness;
}

function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
        #${DRAWER_ID} {
            border: 1px solid rgba(130, 156, 220, 0.25);
            border-radius: 10px;
            padding: 10px 12px;
            margin: 8px 0;
            background: linear-gradient(145deg, rgba(22, 26, 40, 0.9), rgba(16, 20, 32, 0.92));
            color: #e6ecfa;
            font-size: 13px;
        }
        #${DRAWER_ID} code, #${MODAL_ID} code {
            color: #cfe0ff !important;
            background: rgba(111, 148, 255, 0.16) !important;
            border: 1px solid rgba(111, 148, 255, 0.26);
            padding: 1px 5px;
            border-radius: 4px;
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            font-size: 0.92em;
        }
        #${DRAWER_ID} .veil-drawer-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin-bottom: 8px;
        }
        #${DRAWER_ID} .veil-badge {
            font-size: 11px;
            padding: 2px 7px;
            border-radius: 999px;
            background: rgba(110, 142, 251, 0.18);
            color: #b7ccff;
            border: 1px solid rgba(110, 142, 251, 0.35);
        }
        #${DRAWER_ID} .veil-badge.ok { background: rgba(46, 204, 113, 0.16); color: #9ff0bf; border-color: rgba(46, 204, 113, 0.35); }
        #${DRAWER_ID} .veil-badge.warn { background: rgba(243, 156, 18, 0.18); color: #ffd08a; border-color: rgba(243, 156, 18, 0.4); }
        #${DRAWER_ID} .veil-badge.err { background: rgba(231, 76, 60, 0.2); color: #ffb1a8; border-color: rgba(231, 76, 60, 0.45); }
        #${DRAWER_ID} .veil-mini-row, #${MODAL_ID} .veil-mini-row {
            display: flex;
            gap: 6px;
            flex-wrap: wrap;
            align-items: center;
        }
        .veil-btn {
            cursor: pointer;
            border: 1px solid rgba(155, 178, 235, 0.3);
            background: rgba(44, 54, 82, 0.78);
            color: #eef3ff;
            border-radius: 7px;
            padding: 5px 10px;
            font-size: 12px;
            transition: background 0.15s ease;
        }
        .veil-btn:hover { background: rgba(65, 82, 128, 0.9); }
        .veil-btn.primary { background: #4a6cf7; border-color: #6f8dff; color: #fff; }
        .veil-btn.primary:hover { background: #5a7aff; }
        .veil-btn.danger { background: rgba(185, 52, 52, 0.78); border-color: rgba(240, 100, 100, 0.45); }
        .veil-btn.active { background: #3b5bdb; border-color: #82a0ff; color: #fff; }
        #${MODAL_ID} {
            position: fixed;
            inset: 0;
            z-index: 99990;
            background: rgba(8, 10, 18, 0.72);
            backdrop-filter: blur(5px);
            display: none;
            align-items: center;
            justify-content: center;
            padding: 18px;
        }
        #${MODAL_ID}.open { display: flex; }
        #${MODAL_ID} .veil-dialog {
            width: min(1040px, 96vw);
            height: min(760px, 92vh);
            max-height: calc(100dvh - 36px);
            max-width: 100%;
            background: #141824;
            color: #e9eefb;
            border: 1px solid rgba(130, 156, 220, 0.32);
            border-radius: 14px;
            display: flex;
            flex-direction: column;
            overflow: hidden;
            box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
            font-size: 13px;
        }
        #${MODAL_ID} .veil-header {
            padding: 12px 16px;
            background: #1b2133;
            border-bottom: 1px solid rgba(130, 156, 220, 0.2);
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
        }
        #${MODAL_ID} .veil-title-row {
            display: flex;
            align-items: center;
            flex: 1 1 auto;
            min-width: 0;
            gap: 8px;
        }
        #${MODAL_ID} .veil-title-row strong {
            font-size: 15px;
            flex: none;
            white-space: nowrap;
            word-break: keep-all;
        }
        #veil_modal_status_line {
            min-width: 0;
            font-size: 12px;
            color: #9eb3e0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        #${MODAL_ID} .veil-tabs {
            display: flex;
            gap: 6px;
            padding: 8px 14px;
            background: #161b2a;
            border-bottom: 1px solid rgba(130, 156, 220, 0.16);
            flex: none;
            flex-wrap: wrap;
        }
        #${MODAL_ID} .veil-tab {
            padding: 6px 12px;
            border-radius: 8px;
            cursor: pointer;
            background: transparent;
            color: #9eb0d8;
            border: 1px solid transparent;
            font-size: 12.5px;
        }
        #${MODAL_ID} .veil-tab.active {
            background: rgba(74, 108, 247, 0.22);
            color: #ffffff;
            border-color: rgba(110, 146, 255, 0.45);
        }
        #${MODAL_ID} .veil-body {
            flex: 1;
            min-height: 0;
            overflow-y: auto;
            padding: 14px 16px;
        }
        #${MODAL_ID} .veil-grid-2 {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
            gap: 12px;
        }
        #${MODAL_ID} .veil-field [hidden] { display: none; }
        #${MODAL_ID} .veil-inline-input { display: flex; gap: 6px; }
        #${MODAL_ID} .veil-inline-input > input { flex: 1; min-width: 0; }
        #${MODAL_ID} .veil-box {
            background: #1a2030;
            border: 1px solid rgba(130, 156, 220, 0.18);
            border-radius: 10px;
            padding: 12px;
            margin-bottom: 12px;
        }
        #${MODAL_ID} .veil-box h4 {
            margin: 0 0 8px 0;
            font-size: 13.5px;
            color: #c8d8ff;
        }
        #${MODAL_ID} .veil-field {
            display: flex;
            flex-direction: column;
            gap: 4px;
            margin-bottom: 8px;
        }
        #${MODAL_ID} .veil-field label {
            font-size: 12px;
            color: #a9b9de;
        }
        #${MODAL_ID} .veil-input, #${MODAL_ID} .veil-textarea, #${MODAL_ID} .veil-select {
            background: #0f131d;
            color: #eef3ff;
            border: 1px solid rgba(130, 156, 220, 0.28);
            border-radius: 7px;
            padding: 6px 9px;
            font-size: 12.5px;
            width: 100%;
            box-sizing: border-box;
        }
        #${MODAL_ID} .veil-textarea { min-height: 64px; resize: vertical; font-family: inherit; }
        #${MODAL_ID} .veil-meter {
            height: 7px;
            background: #0d1018;
            border-radius: 999px;
            overflow: hidden;
            margin-top: 4px;
        }
        #${MODAL_ID} .veil-meter > div { height: 100%; background: linear-gradient(90deg, #4a6cf7, #6ad0ff); }
        #${MODAL_ID} .veil-meter.hot > div { background: linear-gradient(90deg, #f39c12, #e74c3c); }
        #${MODAL_ID} table.veil-table { width: 100%; border-collapse: collapse; font-size: 12px; }
        #${MODAL_ID} table.veil-table th, #${MODAL_ID} table.veil-table td {
            border: 1px solid rgba(130, 156, 220, 0.18);
            padding: 6px 8px;
            text-align: left;
            vertical-align: middle;
        }
        #${MODAL_ID} table.veil-table th { background: #141927; color: #bfd0f5; }
        #${MODAL_ID} .veil-trace, #${MODAL_ID} .veil-backfill-copy { min-width: 0; overflow-wrap: anywhere; }
        #${MODAL_ID} .veil-trace table { table-layout: fixed; }
        #${MODAL_ID} .veil-trace th:nth-child(2) { width: 45%; }
        #${MODAL_ID} .veil-trace th:nth-child(3) { width: 14%; }
        #${MODAL_ID} .veil-trace td { white-space: normal; }
        #${MODAL_ID} .veil-backfill-copy { flex: 1; font-size: 12px; line-height: 1.45; }
        #${MODAL_ID} .veil-matrix-scroll {
            max-width: 100%;
            overflow-x: auto;
            overscroll-behavior-x: contain;
            -webkit-overflow-scrolling: touch;
        }
        #${MODAL_ID} .veil-matrix-fact { min-width: 220px; overflow-wrap: anywhere; }
        #${MODAL_ID} .veil-matrix-character { min-width: 144px; }
        #${MODAL_ID} .veil-matrix-identity,
        #${MODAL_ID} .veil-matrix-actions {
            display: flex;
            flex-wrap: nowrap;
            align-items: center;
            gap: 5px;
            white-space: nowrap;
        }
        #${MODAL_ID} .veil-matrix-name {
            max-width: 16rem;
            overflow: hidden;
            text-overflow: ellipsis;
            color: #e9eefb;
        }
        #${MODAL_ID} .veil-matrix-actions { margin-top: 4px; }
        #${MODAL_ID} .veil-matrix-actions .veil-btn {
            flex: 0 0 auto;
            min-width: 28px;
            min-height: 32px;
            padding: 3px 6px;
            font-size: 11px;
        }
        #${MODAL_ID} .veil-matrix-source { font-size: 10.5px; color: #a9d5ff; }
        #${MODAL_ID} .veil-matrix-source.roster { color: #95edb7; }
        #${MODAL_ID} .veil-roster-preview { margin: 8px 0; overflow-wrap: anywhere; }
        .veil-cell-group { display: inline-flex; gap: 4px; align-items: center; }
        .veil-pill {
            display: inline-block;
            padding: 3px 8px;
            border-radius: 999px;
            font-size: 11.5px;
            cursor: pointer;
            border: 1px solid transparent;
            user-select: none;
        }
        .veil-lock-btn {
            cursor: pointer;
            border: 1px solid rgba(130, 156, 220, 0.25);
            background: transparent;
            color: #96a8cf;
            border-radius: 6px;
            padding: 2px 5px;
            font-size: 11px;
        }
        .veil-lock-btn.locked { background: rgba(243, 156, 18, 0.2); color: #ffd48f; border-color: rgba(243, 156, 18, 0.45); }
        .veil-b-unaware { background: rgba(130, 140, 165, 0.18); color: #a7b2cc; border-color: rgba(130, 140, 165, 0.35); }
        .veil-b-fragment { background: rgba(52, 152, 219, 0.2); color: #8ed1ff; border-color: rgba(52, 152, 219, 0.4); }
        .veil-b-suspect { background: rgba(241, 196, 15, 0.2); color: #ffe07d; border-color: rgba(241, 196, 15, 0.4); }
        .veil-b-known-clue { background: rgba(26, 188, 156, 0.22); color: #7ef5dd; border-color: rgba(26, 188, 156, 0.42); }
        .veil-b-known { background: rgba(46, 204, 113, 0.22); color: #95f5bc; border-color: rgba(46, 204, 113, 0.42); }
        .veil-b-false { background: rgba(231, 76, 60, 0.22); color: #ffaaa0; border-color: rgba(231, 76, 60, 0.45); }
        #${MODAL_ID} pre.veil-pre {
            background: #0d111b;
            border: 1px solid rgba(130, 156, 220, 0.2);
            border-radius: 8px;
            padding: 10px;
            white-space: pre-wrap;
            word-break: break-word;
            max-height: 220px;
            overflow-y: auto;
            font-size: 12px;
            color: #d6e2ff;
            margin: 0;
        }
        .veil-alert-item {
            padding: 8px 10px;
            border-radius: 8px;
            background: rgba(231, 76, 60, 0.14);
            border: 1px solid rgba(231, 76, 60, 0.35);
            margin-bottom: 8px;
        }
        .veil-alert-item.warn { background: rgba(243, 156, 18, 0.14); border-color: rgba(243, 156, 18, 0.38); }
        .veil-alert-item.ok { background: rgba(46, 204, 113, 0.13); border-color: rgba(46, 204, 113, 0.32); }
        @media (max-width: 720px) {
            #${MODAL_ID} {
                padding: env(safe-area-inset-top, 0px) 0 env(safe-area-inset-bottom, 0px) 0;
                align-items: stretch;
            }
            #${MODAL_ID} .veil-dialog {
                width: 100vw;
                max-width: 100vw;
                height: 100dvh;
                max-height: calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
                border-radius: 0;
                border: none;
            }
            #${MODAL_ID} .veil-header { padding: 10px 12px; }
            #${MODAL_ID} .veil-tabs {
                overflow-x: auto;
                max-width: 100%;
                overscroll-behavior-x: contain;
                -webkit-overflow-scrolling: touch;
                flex-wrap: nowrap;
                padding: 6px 10px;
            }
            #${MODAL_ID} .veil-tab {
                white-space: nowrap;
                flex: 0 0 auto;
                padding: 8px 12px;
            }
            #${MODAL_ID} .veil-body {
                padding: 12px;
                -webkit-overflow-scrolling: touch;
            }
            #${MODAL_ID} .veil-grid-2 {
                grid-template-columns: minmax(0, 1fr);
            }
            #${MODAL_ID} .veil-btn {
                min-height: 36px;
                padding: 7px 12px;
            }
            #${MODAL_ID} .veil-table-wrap {
                overflow-x: auto;
                -webkit-overflow-scrolling: touch;
            }
            #${MODAL_ID} .veil-matrix-fact { min-width: 156px; }
        }
    `;
    document.head.appendChild(style);
    return style;
}

export function createVeilUI(controller) {
    let activeTab = 'overview';
    let advancedSettingsOpen = false;
    let lastSettingsStatus = '';
    let modalEl = null;
    let styleEl = null;
    let drawerEl = null;
    let lastLabOutput = '点击下方按钮，使用当前表单配置直接测试接口连通性与反全知判别（不会覆盖已保存设置）。';
    let pendingConfirmAction = '';
    let settingsFormDirty = false;
    let modelFetchAbort = null;
    let lastPickedWorld = '';
    let wiFilterWorld = '';
    let wiSearchKeyword = '';
    let selectedWiEntry = '';
    let modalDraftDirty = false;
    let renderedLedger;
    let renderedChatId;
    let renderedLoadState;
    let renderedDemoState;
    let matrixScope;
    let modalSession = 0;
    let modalOpener = null;
    const pendingLedgerActions = new Set();
    let savingSettings = false;
    let backfillRunning = false;
    let backfillStatus = '';
    let backfillCandidates = [];
    let backfillMode = 'recent_30';
    let backfillRange = { start: '', end: '' };
    let backfillRunId = 0;

    function isUserEditingInsideModal() {
        if (!modalEl || !modalEl.classList.contains('open')) return false;
        const active = document.activeElement;
        if (!active || !modalEl.contains(active)) return false;
        return ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(active.tagName);
    }

    function mount() {
        styleEl ??= injectStyles();
        mountDrawer();
        mountWandMenuItem();
        mountModal();
        ensureDeferredMountObserver();
        refresh();
    }

    let drawerMountObserver = null;
    let wandMenuEl = null;

    function findPreferredDrawerContainer() {
        return (
            document.getElementById('extensions_settings2') ||
            document.getElementById('extensions_settings') ||
            null
        );
    }

    function ensureDeferredMountObserver() {
        if (drawerMountObserver || typeof MutationObserver !== 'function' || !document.body) return;
        const observer = new MutationObserver(() => {
            if (drawerMountObserver !== observer) return;
            const target = findPreferredDrawerContainer();
            if (target && drawerEl?.parentElement !== target) {
                mountDrawer();
                renderDrawer();
            }
            const extMenu = document.getElementById('extensionsMenu');
            if (extMenu && (wandMenuEl?.parentElement !== extMenu || !extMenu.querySelector(`#${WAND_ITEM_ID}`))) {
                mountWandMenuItem();
            }
        });
        drawerMountObserver = observer;
        observer.observe(document.body, { childList: true, subtree: true });
    }

    function mountDrawer() {
        const container = findPreferredDrawerContainer();
        if (!container) {
            ensureDeferredMountObserver();
            return;
        }

        let el = document.getElementById(DRAWER_ID);
        if (!el) {
            el = document.createElement('div');
            el.id = DRAWER_ID;
            container.prepend(el);
        } else if (el.parentElement !== container) {
            container.prepend(el);
        }
        drawerEl = el;
    }

    /**
     * 魔术棒快捷入口（三端原生通用）：
     *  - TauriTavern / 原版 SillyTavern：挂载到输入框左侧魔术棒菜单 #extensionsMenu
     *  - 咕咕酒馆 (GuGu Universe)：#extensionsMenu 子项会自动同步到顶栏「快捷栏」
     */
    function mountWandMenuItem() {
        const extMenu = document.getElementById('extensionsMenu');
        if (!extMenu) {
            ensureDeferredMountObserver();
            return;
        }
        let item = document.getElementById(WAND_ITEM_ID);
        if (item && item.parentElement !== extMenu) {
            item.remove();
            item = null;
        }
        if (!item) {
            item = document.createElement('div');
            item.id = WAND_ITEM_ID;
            item.className = 'list-group-item flex-container flexGap5 interactable';
            item.setAttribute('role', 'button');
            item.setAttribute('tabindex', '0');
            item.title = '打开 Veil 反全知工作台';
            item.innerHTML = `
                <i class="fa-solid fa-eye-slash extensionsMenuExtensionButton"></i>
                <span id="veil_wand_label">Veil 帷幕</span>
            `;
            const onActivate = (ev) => {
                ev.preventDefault();
                openModal('overview');
            };
            item.addEventListener('click', onActivate);
            item.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') onActivate(ev);
            });
            extMenu.appendChild(item);
        }
        wandMenuEl = item;
        renderWandMenuLabel();
    }

    function renderWandMenuLabel() {
        if (!wandMenuEl) return;
        const labelEl = wandMenuEl.querySelector('#veil_wand_label');
        if (!labelEl) return;
        const state = controller.getState();
        const s = state.settings;
        const suffix = state.lastCritic && !state.lastCritic.inconclusive && state.lastCritic.overallLevel === 'L3'
            ? '（抓到越权）'
            : s.enabled
              ? '（运行中）'
              : '';
        labelEl.textContent = `Veil 帷幕${suffix}`;
    }

    function unmount() {
        closeModal();
        if (drawerMountObserver) {
            drawerMountObserver.disconnect();
            drawerMountObserver = null;
        }
        wandMenuEl?.remove();
        wandMenuEl = null;
        drawerEl?.remove();
        drawerEl = null;
        modalEl?.remove();
        modalEl = null;
        styleEl?.remove();
        styleEl = null;
    }

    function mountModal() {
        let el = document.getElementById(MODAL_ID);
        if (!el) {
            el = document.createElement('div');
            el.id = MODAL_ID;
            el.innerHTML = `
                <div class="veil-dialog" role="dialog" aria-modal="true" aria-label="Veil 工作台">
                    <div class="veil-header">
                        <div class="veil-title-row">
                            <strong>Veil 帷幕</strong>
                            <span id="veil_modal_status_line"></span>
                        </div>
                        <button type="button" class="veil-btn" id="veil_wb_close" style="white-space:nowrap;flex-shrink:0;">关闭</button>
                    </div>
                    <div class="veil-tabs" id="veil_tabs_bar">
                        <button type="button" class="veil-tab" data-tab="overview">状态总览</button>
                        <button type="button" class="veil-tab" data-tab="epistemic">角色与秘密</button>
                        <button type="button" class="veil-tab" data-tab="critic">泄密审计</button>
                        <button type="button" class="veil-tab" data-tab="worldinfo">世界书</button>
                        <button type="button" class="veil-tab" data-tab="settings">接口配置</button>
                    </div>
                    <div class="veil-body" id="veil_tab_content"></div>
                </div>
            `;
            document.body.appendChild(el);
            el.querySelector('#veil_wb_close').addEventListener('click', closeModal);
            el.addEventListener('click', (ev) => {
                if (ev.target === el) closeModal();
            });
            el.addEventListener('keydown', (ev) => {
                if (ev.key === 'Escape') {
                    ev.preventDefault();
                    ev.stopPropagation();
                    closeModal();
                } else if (ev.key === 'Tab') {
                    const controls = [...el.querySelectorAll('button, select, textarea, input, [tabindex="0"]')]
                        .filter((control) => !control.disabled && control.getClientRects().length && control.tabIndex >= 0);
                    const first = controls[0];
                    const last = controls.at(-1);
                    if (ev.shiftKey ? document.activeElement === first : document.activeElement === last) {
                        ev.preventDefault();
                        (ev.shiftKey ? last : first)?.focus();
                    }
                }
            });
            const rememberDraft = ({ target }) => {
                if (activeTab === 'epistemic' && ['INPUT', 'TEXTAREA'].includes(target?.tagName)) modalDraftDirty = true;
                if (activeTab === 'worldinfo' && /^veil_wi_(?:instr|true|false|fact|thresh)$/.test(target?.id || '')) modalDraftDirty = true;
            };
            el.addEventListener('input', rememberDraft);
            el.addEventListener('change', rememberDraft);
            el.querySelectorAll('.veil-tab').forEach((btn) => {
                btn.addEventListener('click', () => {
                    modelFetchAbort?.abort();
                    modalSession += 1;
                    activeTab = btn.dataset.tab;
                    pendingConfirmAction = '';
                    settingsFormDirty = false;
                    renderModalBody();
                });
            });
        }
        modalEl = el;
    }

    function openModal(tab) {
        if (tab && tab !== activeTab) {
            modelFetchAbort?.abort();
            activeTab = tab;
        }
        if (!modalEl) mountModal();
        if (!modalEl.classList.contains('open')) modalOpener = document.activeElement;
        modalSession += 1;
        modalEl.classList.add('open');
        pendingConfirmAction = '';
        renderModalBody();
        modalEl.querySelector('#veil_wb_close')?.focus?.();
    }

    function closeModal() {
        modalSession += 1;
        resetBackfill();
        modelFetchAbort?.abort();
        const keyInput = modalEl?.querySelector('#veil_set_keys');
        if (keyInput) keyInput.value = '';
        const headersInput = modalEl?.querySelector('#veil_set_custom_headers');
        if (headersInput) headersInput.value = '';
        advancedSettingsOpen = false;
        lastSettingsStatus = '';
        pendingConfirmAction = '';
        settingsFormDirty = false;
        modalDraftDirty = false;
        modalEl?.classList.remove('open');
        if (modalOpener?.isConnected) modalOpener.focus?.();
        modalOpener = null;
    }

    function resetBackfill() {
        backfillRunId += 1;
        if (backfillRunning) controller.cancelHistoryBackfill?.();
        backfillRunning = false;
        backfillStatus = '';
        backfillCandidates = [];
        backfillRange = { start: '', end: '' };
    }

    function renderDrawer() {
        if (!drawerEl) return;
        const state = controller.getState();
        const s = state.settings;
        const m = state.metrics;

        let badgeText = '未启用';
        let badgeCls = '';
        if (state.ledgerLoadState === 'LOAD_FAILED') {
            badgeText = '读取失败(只读)';
            badgeCls = 'err';
        } else if (state.ledgerLoadState === 'LOADING') {
            badgeText = '读取中';
        } else if (state.isDemoSandbox) {
            badgeText = '试玩沙盒';
            badgeCls = 'warn';
        } else if (s.enabled) {
            if (m.breakerOpen) {
                badgeText = '熔断保护';
                badgeCls = 'err';
            } else if (!state.hasApiKey && !isLocalEndpoint(s.endpoint)) {
                badgeText = '待填 Key';
                badgeCls = 'warn';
            } else if (s.shadowMode) {
                badgeText = '仅预览模式';
                badgeCls = 'warn';
            } else {
                badgeText = '运行中';
                badgeCls = 'ok';
            }
        }

        const criticBadge = state.lastCritic
            ? state.lastCritic.inconclusive
                ? '<span class="veil-badge warn">审计未完成</span>'
                : state.lastCritic.overallLevel === 'L0'
                  ? '<span class="veil-badge ok">审计正常</span>'
                  : `<span class="veil-badge err">越权 ${escHtml(state.lastCritic.overallLevel)}</span>`
            : '';

        const markup = `
            <div class="veil-drawer-head">
                <strong>Veil 帷幕</strong>
                <div class="veil-mini-row">
                    <span class="veil-badge ${badgeCls}">${badgeText}</span>
                    ${criticBadge}
                </div>
            </div>
            <div style="font-size:12px;color:#a9b8db;margin-bottom:8px;line-height:1.5;">
                人物 ${state.ledger?.characters?.length || 0} · 秘密 ${state.ledger?.facts?.length || 0} · 延迟 ${m.lastLatencyMs || 0}ms · ${escHtml(state.hostPlatformLabel || 'Host')}
            </div>
            <div class="veil-mini-row">
                <button type="button" class="veil-btn primary" id="veil_open_wb">打开工作台</button>
                <button type="button" class="veil-btn" id="veil_quick_toggle">${s.enabled ? '暂停' : '启用'}</button>
                <button type="button" class="veil-btn" id="veil_open_settings">接口配置</button>
            </div>
        `;

        if (drawerEl.veilRenderedMarkup === markup) return;
        drawerEl.veilRenderedMarkup = markup;
        drawerEl.innerHTML = markup;
        drawerEl.querySelector('#veil_open_wb')?.addEventListener('click', () => openModal('overview'));
        drawerEl.querySelector('#veil_open_settings')?.addEventListener('click', () => openModal('settings'));
        drawerEl.querySelector('#veil_quick_toggle')?.addEventListener('click', async () => {
            await controller.updateSettings({ enabled: !s.enabled });
            refresh(true);
        });
    }

    function renderRosterPreviewResult(preview) {
        return preview ? `<details open>
                <summary>${escHtml(preview.sources.join(' · ') || '未检测到外部名录')} · ${preview.names.length} 人</summary>
                <div>${escHtml(preview.names.join('、') || '暂无可用角色')}</div>
            </details>` : '';
    }

    function renderRosterPreview(state) {
        if (!controller.previewExternalRoster) return '';
        const ready = state.ledgerLoadState === 'READY' && !state.isDemoSandbox && state.canEditLedger !== false;
        return `<div class="veil-roster-preview">
            <button type="button" class="veil-btn" data-sync-roster ${ready ? '' : 'disabled'}>同步外部名录预览</button>
            <div data-roster-preview-result>${renderRosterPreviewResult(state.rosterPreview)}</div>
        </div>`;
    }

    function bindRosterPreview(container, state) {
        container.querySelector('[data-sync-roster]')?.addEventListener('click', () => {
            const before = controller.getState();
            if (before.chatId !== state.chatId || before.isDemoSandbox || before.ledgerLoadState !== 'READY') return;
            if (!controller.previewExternalRoster()) return;
            const current = controller.getState();
            const result = container.querySelector('[data-roster-preview-result]');
            if (result && current.chatId === state.chatId && !current.isDemoSandbox) {
                result.innerHTML = renderRosterPreviewResult(current.rosterPreview);
            }
        });
    }

    function renderOverviewTab(container) {
        const state = controller.getState();
        const inspectorOpen = container.querySelector('#veil_decision_inspector')?.open === true;
        const sc = state.scene;
        const m = state.metrics;
        const proj = state.lastProjection;
        const diagnostics = controller.buildDiagnosticsReport?.();
        const isPreviewOnly = !state.settings.enabled || state.settings.shadowMode || !state.settings.enableEpistemicProjection || state.isDemoSandbox;
        let setupHint = '';
        if (state.needsApiKeyRebind) {
            setupHint = 'API 地址的来源已变更，请为新地址重新填写 API Key 并保存。';
        } else if (!getOriginSafe(state.settings.endpoint)) {
            setupHint = '请填写 API 地址，选好主模型后保存。';
        } else if (!state.hasApiKey && !isLocalEndpoint(state.settings.endpoint)) {
            setupHint = '请填写 API Key 并保存。';
        } else if (!state.settings.enabled) {
            setupHint = '请勾选「启用 Veil」并保存。';
        }

        const meter = (label, ratio, valText, hot = false) => `
            <div style="margin-bottom:8px;">
                <div style="display:flex;justify-content:space-between;font-size:12px;">
                    <span>${label}</span><strong>${valText}</strong>
                </div>
                <div class="veil-meter ${hot ? 'hot' : ''}"><div style="width:${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%"></div></div>
            </div>
        `;

        const eventRows = (sc.events || [])
            .map(
                (ev) => `
                <tr>
                    <td>${escHtml(ev.id)}</td>
                    <td>${escHtml(ev.scene === 'meanwhile' ? '平行场景' : '主场景')} / ${escHtml(ev.channel)}</td>
                    <td>${(ev.nowReal * 100).toFixed(0)}%</td>
                    <td>${(ev.isPublic * 100).toFixed(0)}%</td>
                    <td>${(ev.combatScore * 100).toFixed(0)}%</td>
                </tr>`,
            )
            .join('');

        container.innerHTML = `
            ${!state.isDemoSandbox && setupHint ? `<div class="veil-alert-item warn veil-mini-row" role="status">
                <span>${setupHint}</span>
                <button type="button" class="veil-btn primary" id="veil_overview_settings">去接口配置</button>
            </div>` : ''}
            ${
                state.ledgerLoadState === 'LOAD_FAILED'
                    ? `<div class="veil-alert-item" style="display:flex;justify-content:space-between;align-items:center;">
                        <span>读取当前聊天账本失败，已锁定只读以防覆盖存档。</span>
                        <button type="button" class="veil-btn primary" id="veil_retry_load_ov">重试加载</button>
                       </div>`
                    : ''
            }
            <div class="veil-grid-2">
                <div class="veil-box">
                    <h4>当前场景判别</h4>
                    <div style="font-size:12px;color:#9eb3e0;margin-bottom:8px;">
                        现实层: <b>${escHtml(sc.realityLayer || 'main_reality')}</b> (${((sc.realityConfidence || 0) * 100).toFixed(0)}%)
                        · 战斗: <b>${sc.combatActive ? '进行中' : '未开始'}</b>
                    </div>
                    ${meter('战斗分值', sc.combatScore || 0, `${((sc.combatScore || 0) * 100).toFixed(0)}%`, (sc.combatScore || 0) >= 0.7)}
                    ${meter('紧张程度', (sc.tensionScore || 0) / 4, `${(sc.tensionScore || 0).toFixed(2)} / 4`, (sc.tensionScore || 0) >= 2.5)}
                    ${meter('敌意强度', (sc.hostilityScore || 0) / 4, `${(sc.hostilityScore || 0).toFixed(2)} / 4`, (sc.hostilityScore || 0) >= 2.5)}
                    ${meter('隐瞒 / 撒谎', sc.deceptionProb || 0, `${((sc.deceptionProb || 0) * 100).toFixed(0)}%`, (sc.deceptionProb || 0) >= 0.7)}
                </div>

                <div class="veil-box">
                    <h4>运行状态</h4>
                    <div style="line-height:1.8;font-size:12.5px;">
                        主模型 / 精审模型: <code>${escHtml(diagnostics?.models.main || '—')}</code> / <code>${escHtml(diagnostics?.models.critic || '—')}</code><br/>
                        名录联动来源: <b>${escHtml(Array.isArray(state.linkedSources) && state.linkedSources.length ? state.linkedSources.join(' · ') : '纯剧情自动发现')}</b><br/>
                        成功 / 超时 / 过滤 / 取消: <b>${m.successCalls || 0}</b> / <b>${m.timeoutCalls || 0}</b> / <b>${m.blockedCalls || 0}</b> / <b>${m.abortedCalls || 0}</b><br/>
                        最近延迟 / 输入 Token: <b>${m.lastLatencyMs || 0} ms</b> / <b>${m.lastInputTokens || 0}</b><br/>
                        最近事件: <code>${escHtml(diagnostics?.recentEvents.at(-1)?.reason || '—')}</code>
                    </div>
                    <div class="veil-mini-row" style="margin-top:10px;">
                        <button type="button" class="veil-btn" id="veil_btn_reset_breaker">重置熔断</button>
                        ${diagnostics ? '<button type="button" class="veil-btn" id="veil_copy_diagnostics">复制诊断信息</button>' : ''}
                    </div>
                    ${renderRosterPreview(state)}
                    ${diagnostics ? `<div class="veil-mini-row" style="margin-top:8px;">
                        <span>协议 ${escHtml(diagnostics.connection.protocolMode)} · 秘密 ${diagnostics.ledger.activeFacts} 活跃 / ${diagnostics.ledger.archivedFacts} 已归档 · 世界书 ${diagnostics.worldInfo.worlds} 本</span>
                        <span id="veil_diagnostics_status" role="status"></span>
                    </div>` : ''}
                </div>
            </div>

            ${
                eventRows
                    ? `<div class="veil-box">
                        <h4>事件分片评估</h4>
                        <table class="veil-table">
                            <thead><tr><th>编号</th><th>场景 / 通道</th><th>现实发生</th><th>公开可见</th><th>攻击分值</th></tr></thead>
                            <tbody>${eventRows}</tbody>
                        </table>
                       </div>`
                    : ''
            }

            <div class="veil-box">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
                    <h4 style="margin:0;">${isPreviewOnly ? '认知边界预览（当前未发送给主模型）' : '本轮发送给主模型的认知边界'}</h4>
                    ${proj.text ? '<button type="button" class="veil-btn" id="veil_copy_proj_btn" style="white-space:nowrap;">复制边界</button>' : ''}
                </div>
                <pre class="veil-pre">${escHtml(proj.text || '（无内容：当前没有在场追踪角色或尚未添加秘密）')}</pre>
            </div>

            ${(() => {
                const traces = state.decisionTraces || {};
                const renderTraceSection = (title, tr) => {
                    if (!tr) return `<div style="font-size:12px;color:#8d9ec4;margin-bottom:6px;">${escHtml(title)}：暂无本轮记录</div>`;
                    const badgeColor = (tone) => (tone === 'err' ? 'err' : tone === 'warn' ? 'warn' : tone === 'ok' ? 'ok' : '');
                    const rows = (tr.items || [])
                        .map(
                            (it) => `<tr>
                                <td><span class="veil-badge">${escHtml(it.category)}</span></td>
                                <td>${escHtml(it.label)}</td>
                                <td><b>${escHtml(it.scoreText)}</b></td>
                                <td><span class="veil-badge ${badgeColor(it.tone)}">${escHtml(it.verdict)}</span></td>
                            </tr>`,
                        )
                        .join('');
                    const time = Number.isFinite(tr.timestamp) ? new Date(tr.timestamp).toLocaleString() : '—';
                    const status = ({ running: '运行中', completed: '已完成', failed: '失败', skipped: '跳过', inconclusive: '答卷不足' })[tr.status] || '';
                    const source = tr.source === 'manual' ? ' · 手动复审' : tr.source === 'auto' ? ' · 自动审计' : '';
                    return `<div class="veil-trace" style="margin-top:8px;">
                        <div style="font-size:12px;color:#b8c7eb;margin-bottom:6px;">
                            <b>${escHtml(title)}</b>${source} · ${escHtml(time)} · ${escHtml(status)}
                            <div>${escHtml(tr.model || '—')}（${escHtml(tr.protocol || 'auto')}）· ${escHtml(tr.answeredCount)}/${escHtml(tr.totalQuestions)} 题 · ${escHtml(tr.latencyMs)}ms${tr.inputTokens ? ' · ' + escHtml(tr.inputTokens) + ' tok' : ''}${tr.cached ? ' · 命中缓存' : ''}</div>
                            ${tr.missingCount ? '<div>缺答 ' + escHtml(tr.missingCount) + ' 题</div>' : ''}
                            ${tr.invalidCount ? '<div>答卷无效 ' + escHtml(tr.invalidCount) + ' 题</div>' : ''}
                            ${tr.skippedByBudgetCount ? '<div>预算外未审角色–秘密组合：' + escHtml(tr.skippedByBudgetCount) + '</div>' : ''}
                            ${tr.error ? '<div class="veil-badge warn">' + escHtml(tr.error) + '</div>' : ''}
                        </div>
                        ${
                            rows
                                ? `<div style="overflow-x:auto;"><table class="veil-table"><thead><tr><th>类别</th><th>判别项</th><th>分值</th><th>结论</th></tr></thead><tbody>${rows}</tbody></table></div>`
                                : ''
                        }
                    </div>`;
                };
                const totalItems = (traces.preGen?.items?.length || 0) + (traces.critic?.items?.length || 0) + (traces.postGen?.items?.length || 0);
                return `<details class="veil-box" id="veil_decision_inspector" ${inspectorOpen ? 'open' : ''}>
                    <summary style="cursor:pointer;font-size:13px;font-weight:600;color:#cfe0ff;">
                        决策模型判别明细${totalItems ? '（最近共 ' + totalItems + ' 项）' : ''}
                    </summary>
                    ${renderTraceSection('生成前判别（场景 / 在场 / 秘密）', traces.preGen)}
                    ${renderTraceSection('生成后审计（越权 / 读心 / 串场）', traces.critic)}
                    ${renderTraceSection('AI 回复入账（场景 / 在场 / 秘密）', traces.postGen)}
                </details>`;
            })()}
        `;

        bindRosterPreview(container, state);
        container.querySelector('#veil_overview_settings')?.addEventListener('click', () => openModal('settings'));
        container.querySelector('#veil_copy_diagnostics')?.addEventListener('click', async (ev) => {
            const status = container.querySelector('#veil_diagnostics_status');
            try {
                const report = JSON.stringify(controller.buildDiagnosticsReport(), null, 2);
                if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(report);
                } else {
                    const field = document.createElement('textarea');
                    field.value = report;
                    field.readOnly = true;
                    field.style.cssText = 'position:absolute;opacity:0;pointer-events:none;';
                    container.appendChild(field);
                    try {
                        field.select();
                        if (!document.execCommand?.('copy')) throw new Error('剪贴板不可用');
                    } finally {
                        field.remove();
                        ev.currentTarget?.focus?.();
                    }
                }
                status.textContent = '已复制诊断信息';
            } catch {
                status.textContent = '复制失败';
            }
        });
        container.querySelector('#veil_copy_proj_btn')?.addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            try {
                await navigator.clipboard.writeText(proj.text || '');
                btn.textContent = '已复制 ✓';
                setTimeout(() => {
                    btn.textContent = '复制边界';
                }, 1500);
            } catch {
                btn.textContent = '复制失败';
            }
        });
        container.querySelector('#veil_btn_reset_breaker')?.addEventListener('click', () => {
            controller.resetBreaker();
            refresh(true);
        });
        container.querySelector('#veil_retry_load_ov')?.addEventListener('click', async () => {
            await controller.retryLoadLedger();
            refresh(true);
        });
    }

    function renderEpistemicTab(container) {
        const state = controller.getState();
        const ledger = state.ledger;
        const chars = ledger?.characters || [];
        const facts = ledger?.facts || [];
        const sameMatrixScope = matrixScope?.chatId === state.chatId && matrixScope?.demo === state.isDemoSandbox &&
            matrixScope?.loadState === state.ledgerLoadState;
        const scrollLeft = sameMatrixScope ? container.querySelector('.veil-matrix-scroll')?.scrollLeft || 0 : 0;
        matrixScope = { chatId: state.chatId, demo: state.isDemoSandbox, loadState: state.ledgerLoadState };
        const readOnly = state.ledgerLoadState !== 'READY' && !state.isDemoSandbox;
        const mergeableChars = chars.filter((ch) => !ch.isPlayer);
        const mergeDisabled = readOnly || mergeableChars.length < 2;
        const mergeOptions = mergeableChars.map((ch) =>
            `<option value="${escHtml(ch.id)}">${escHtml(ch.name)}${ch.aliases?.length ? `（${escHtml(ch.aliases.slice(0, 2).join('、'))}）` : ''}</option>`
        ).join('');

        const readOnlyBanner = state.ledgerLoadState === 'LOADING' && !state.isDemoSandbox
            ? '<div class="veil-alert-item" role="status">正在加载当前聊天账本…</div>'
            : readOnly ? `<div class="veil-alert-item" style="display:flex;justify-content:space-between;align-items:center;">
                <span>读取存档失败，当前处于只读保护，请重试加载避免覆盖原数据。</span>
                <button type="button" class="veil-btn primary" id="veil_retry_load_ep">重试加载</button>
               </div>`
            : '';

        const sandboxBanner = state.isDemoSandbox
            ? `<div class="veil-alert-item ok" style="display:flex;justify-content:space-between;align-items:center;">
                <span>当前处于独立试玩沙盒，不会影响你的真实聊天记录与设定。</span>
                <button type="button" class="veil-btn primary" id="veil_exit_demo">退出试玩</button>
               </div>`
            : ledger?.checkpointBroken
              ? `<div class="veil-alert-item warn">
                    <span>检测到早期历史消息已被删除或改动（早于检查点），请核对上方角色知情权是否需要手动调整。</span>
                 </div>`
              : '';

        const headerCells = chars
            .map(
                (c) => `
                <th scope="col" class="veil-matrix-character">
                    <div class="veil-matrix-identity">
                        <span class="veil-matrix-name" title="${escHtml(c.name)}">${escHtml(c.name)}</span>
                        ${c.discoveredByMvu ? '<span class="veil-matrix-source roster">名录</span>' : c.autoDiscovered ? '<span class="veil-matrix-source">自动</span>' : ''}
                    </div>
                    <div class="veil-matrix-actions">
                        <button type="button" class="veil-btn" data-toggle-pres="${escHtml(c.id)}" aria-pressed="${Boolean(c.present)}" ${readOnly ? 'disabled' : ''}>
                            ${c.present ? '在场' : '离场'}
                        </button>
                        <button type="button" class="veil-btn" data-edit-alias="${escHtml(c.id)}" title="${escHtml(c.aliases?.length ? `外号：${c.aliases.join('、')}` : '设置外号')}" ${readOnly ? 'disabled' : ''}>外号</button>
                        <button type="button" class="veil-btn danger" data-del-char="${escHtml(c.id)}" aria-label="删除 ${escHtml(c.name)}" ${readOnly ? 'disabled' : ''}>×</button>
                    </div>
                </th>`,
            )
            .join('');

        const rowsHtml = facts
            .map((f) => {
                const cells = chars
                    .map((c) => {
                        const b = getBelief(ledger, c.id, f.id);
                        const modeKey = getBeliefModeKey(b);
                        const meta = BELIEF_META[modeKey] || BELIEF_META.unaware;
                        return `
                            <td>
                                <div class="veil-cell-group">
                                    <span class="veil-pill ${meta.cls}" data-cycle-char="${escHtml(c.id)}" data-cycle-fact="${escHtml(f.id)}" title="点击切换认知状态">
                                        ${meta.label}
                                    </span>
                                    <button type="button" class="veil-lock-btn ${b.locked ? 'locked' : ''}" data-lock-char="${escHtml(c.id)}" data-lock-fact="${escHtml(f.id)}" title="${b.locked ? '已锁定（自动推演不会覆盖）' : '点击锁定当前状态'}" ${readOnly ? 'disabled' : ''}>
                                        ${b.locked ? '锁' : '开'}
                                    </button>
                                </div>
                            </td>`;
                    })
                    .join('');
                return `
                    <tr>
                        <td class="veil-matrix-fact">
                            <div style="display:flex;justify-content:space-between;gap:6px;align-items:flex-start;">
                                <div>
                                    <strong>${escHtml(f.title)}</strong>
                                    ${f.pinned ? '<span class="veil-badge ok">置顶</span>' : ''}
                                    ${f.archived ? '<span class="veil-badge">已归档</span>' : ''}
                                    ${f.autoDiscovered ? '<span style="font-size:10.5px;color:#8ec5ff;margin-left:4px;">自动捕获</span>' : ''}
                                    ${f.publicLabel ? `<span style="font-size:11px;color:#8ec5ff;"> · 公开代称：${escHtml(f.publicLabel)}</span>` : ''}
                                    <div style="font-size:11.5px;color:#9eb0d8;margin-top:2px;">真相：${escHtml(f.truth)}</div>
                                    ${f.clues?.length ? `<div style="font-size:11px;color:#7e93bf;">${f.clues.length} 级线索</div>` : ''}
                                </div>
                                <div class="veil-mini-row">
                                    ${controller.setFactPinned ? `<button type="button" class="veil-btn" data-pin-fact="${escHtml(f.id)}" ${readOnly ? 'disabled' : ''}>${f.pinned ? '取消置顶' : '置顶'}</button>` : ''}
                                    <button type="button" class="veil-btn" data-archive-fact="${escHtml(f.id)}" ${readOnly ? 'disabled' : ''}>${f.archived ? '恢复' : '归档'}</button>
                                    <button type="button" class="veil-btn danger" style="padding:2px 6px;font-size:11px;" data-del-fact="${escHtml(f.id)}" ${readOnly ? 'disabled' : ''}>删</button>
                                </div>
                            </div>
                        </td>
                        ${cells}
                    </tr>`;
            })
            .join('');

        const activeFactIds = new Set(facts.filter((fact) => !fact.archived).map((fact) => fact.id));
        const logsHtml = (ledger?.historyLog || [])
            .filter((change) => activeFactIds.has(change.factId))
            .slice(0, 10)
            .map(
                (h) =>
                    `<div style="font-size:12px;padding:4px 0;border-bottom:1px solid rgba(130,156,220,0.12);">
                        <b>${escHtml(h.charName)}</b> · ${escHtml(h.factTitle)}：${escHtml(h.from)} → <b>${escHtml(h.to)}${h.knowsTruth ? '(真相)' : ''}</b>
                    </div>`,
            )
            .join('');

        container.innerHTML = `
            ${readOnlyBanner}
            ${sandboxBanner}
            <div class="veil-box">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
                    <h4 style="margin:0;">知情权矩阵（点击标签切换，点“锁”防自动覆盖）</h4>
                    <div class="veil-mini-row">
                        <button type="button" class="veil-btn primary" id="veil_load_demo">试玩演示剧本</button>
                        <button type="button" class="veil-btn" id="veil_export_json">导出备份</button>
                        <button type="button" class="veil-btn" id="veil_import_btn" ${readOnly ? 'disabled' : ''}>导入备份</button>
                        <input type="file" id="veil_import_file" accept=".json,application/json" style="display:none;" />
                        ${state.prunableCharacterCount ? `<button type="button" class="veil-btn" id="veil_prune_noise_chars" ${readOnly ? 'disabled' : ''}>清理 ${state.prunableCharacterCount} 个疑似误抓词</button>` : ''}
                        ${mergeableChars.some((ch) => ch.present) && controller.markAllCharactersAbsent ? `<button type="button" class="veil-btn" id="veil_mark_all_absent" ${state.canEditLedger ? '' : 'disabled'}>${pendingConfirmAction === 'mark_all_absent' ? '确认全离场？' : '全部离场'}</button>` : ''}
                        ${state.canUndoLedger ? '<button type="button" class="veil-btn primary" id="veil_undo_ledger">撤销上次账本操作</button>' : ''}
                        <button type="button" class="veil-btn danger" id="veil_clear_ledger" ${readOnly ? 'disabled' : ''}>${pendingConfirmAction === 'clear_ledger' ? '确认清空？' : '清空当前'}</button>
                    </div>
                </div>
                ${renderRosterPreview(state)}
                ${
                    chars.length || facts.length
                        ? `<div class="veil-matrix-scroll" role="region" aria-label="知情权矩阵" tabindex="0">
                            <table class="veil-table">
                                <thead><tr><th scope="col" class="veil-matrix-fact">秘密</th>${headerCells}</tr></thead>
                                <tbody>${rowsHtml || '<tr><td>暂无秘密</td></tr>'}</tbody>
                            </table>
                           </div>`
                        : '<div style="color:#8d9ec4;padding:8px 0;">开启「全自动反全知」后，开始对话会自动识别出场人物与私密事件；也可在下方手动补充或点击「试玩演示剧本」。</div>'
                }
            </div>

            ${controller.scanHistorySecrets ? `
            <details class="veil-box" id="veil_history_backfill_box" ${backfillCandidates.length || backfillRunning || backfillStatus ? 'open' : ''}>
                <summary style="cursor:pointer;font-size:13px;font-weight:600;color:#cfe0ff;">
                    扫描历史老秘密
                </summary>
                <div style="font-size:12px;color:#9eb0d8;margin:8px 0;line-height:1.5;">
                    隐藏的剧情楼层也会参与初筛。决策模型分批核验秘密与参与者，确认导入后自动置顶。
                </div>
                <div class="veil-mini-row" style="margin-bottom:8px;">
                    <select class="veil-select" id="veil_backfill_mode" style="width:auto;min-width:130px;" ${backfillRunning || readOnly || state.isDemoSandbox ? 'disabled' : ''}>
                        <option value="recent_20" ${backfillMode === 'recent_20' ? 'selected' : ''}>最近 20 楼</option>
                        <option value="recent_30" ${backfillMode === 'recent_30' ? 'selected' : ''}>最近 30 楼</option>
                        <option value="recent_50" ${backfillMode === 'recent_50' ? 'selected' : ''}>最近 50 楼</option>
                        <option value="custom" ${backfillMode === 'custom' ? 'selected' : ''}>自定义楼层区间</option>
                    </select>
                    <input class="veil-input" id="veil_backfill_start" type="number" min="1" max="${escHtml(state.chatFloors)}" step="1" aria-label="起始楼" placeholder="起始楼" value="${escHtml(backfillRange.start)}" style="width:84px;${backfillMode === 'custom' ? '' : 'display:none;'}" />
                    <input class="veil-input" id="veil_backfill_end" type="number" min="1" max="${escHtml(state.chatFloors)}" step="1" aria-label="结束楼" placeholder="结束楼" value="${escHtml(backfillRange.end)}" style="width:84px;${backfillMode === 'custom' ? '' : 'display:none;'}" />
                    <button type="button" class="veil-btn primary" id="veil_backfill_run_btn" ${backfillRunning || readOnly || state.isDemoSandbox ? 'disabled' : ''}>${backfillRunning ? '扫描中…' : '开始扫描'}</button>
                    ${backfillRunning ? '<button type="button" class="veil-btn danger" id="veil_backfill_cancel_btn">取消扫描</button>' : ''}
                </div>
                ${backfillStatus ? `<div id="veil_backfill_status" style="font-size:12px;color:#b8c7eb;margin-bottom:8px;">${escHtml(backfillStatus)}</div>` : '<div id="veil_backfill_status" style="font-size:12px;color:#b8c7eb;"></div>'}
                ${
                    backfillCandidates.length
                        ? `<div id="veil_backfill_list" style="display:flex;flex-direction:column;gap:6px;margin-top:8px;">
                            ${backfillCandidates
                                .map(
                                    (item, idx) => `<div style="display:flex;gap:8px;align-items:flex-start;padding:8px;border:1px solid rgba(130,156,220,0.2);border-radius:8px;background:#101522;">
                                        <input type="checkbox" aria-label="导入第 ${idx + 1} 条候选" data-backfill-idx="${idx}" ${item.selected === false ? '' : 'checked'} style="margin-top:3px;" />
                                        <div class="veil-backfill-copy">
                                            <div><strong>${escHtml(item.title)}</strong> <span class="veil-badge ok">${Math.round((item.confidence || 0) * 100)}%</span> ${item.covert ? '<span class="veil-badge warn">隐蔽/幕后</span>' : ''}</div>
                                            <div style="color:#9eb0d8;margin-top:2px;">${escHtml(item.truth)}</div>
                                            <div style="color:#b8c7eb;margin-top:3px;">当年知情：${escHtml(item.knownCharNames?.join('、') || '未确认')}</div>
                                            ${item.knownCharIds?.length ? `<label class="veil-mini-row">
                                                <input type="checkbox" data-backfill-known="${idx}" ${item.applyKnownCharacters === false ? '' : 'checked'} />
                                                应用建议知情者（导入后可在矩阵修改）
                                            </label>` : ''}
                                        </div>
                                    </div>`,
                                )
                                .join('')}
                            <div class="veil-mini-row" style="margin-top:4px;">
                                <button type="button" class="veil-btn primary" id="veil_backfill_import_btn" ${readOnly ? 'disabled' : ''}>导入所选老秘密（自动置顶）</button>
                                <button type="button" class="veil-btn" id="veil_backfill_clear_btn">清空列表</button>
                            </div>
                           </div>`
                        : ''
                }
            </details>` : ''}

            <div class="veil-grid-2">
                <div class="veil-box">
                    <h4>添加追踪人物</h4>
                    <div class="veil-field">
                        <label>角色名称</label>
                        <input class="veil-input" id="veil_new_char_name" placeholder="例如：侦探" ${readOnly ? 'disabled' : ''} />
                    </div>
                    <div class="veil-field">
                        <label>常用别名（可选，逗号分隔）</label>
                        <input class="veil-input" id="veil_new_char_alias" placeholder="例如：福尔摩斯, 调查官" ${readOnly ? 'disabled' : ''} />
                    </div>
                    <button type="button" class="veil-btn primary" id="veil_add_char_btn" ${readOnly ? 'disabled' : ''}>添加人物</button>
                    <h4>合并重复角色</h4>
                    <div class="veil-field">
                        <label for="veil_merge_primary">保留角色</label>
                        <select class="veil-select" id="veil_merge_primary" ${mergeDisabled ? 'disabled' : ''}>
                            <option value="">选择要保留的角色</option>${mergeOptions}
                        </select>
                    </div>
                    <div class="veil-field">
                        <label for="veil_merge_duplicate">并入上方角色</label>
                        <select class="veil-select" id="veil_merge_duplicate" ${mergeDisabled ? 'disabled' : ''}>
                            <option value="">选择要并入的角色</option>${mergeOptions}
                        </select>
                    </div>
                    <button type="button" class="veil-btn primary" id="veil_merge_char_btn" disabled>合并角色</button>
                </div>

                <div class="veil-box">
                    <h4>添加秘密</h4>
                    <div class="veil-field">
                        <label>秘密标题</label>
                        <input class="veil-input" id="veil_new_fact_title" placeholder="例如：国王毒酒案" ${readOnly ? 'disabled' : ''} />
                    </div>
                    <div class="veil-field">
                        <label>公开代称（可选，不含真相，供低认知模糊提及）</label>
                        <input class="veil-input" id="veil_new_fact_public" placeholder="例如：国王暴毙一事" ${readOnly ? 'disabled' : ''} />
                    </div>
                    <div class="veil-field">
                        <label>完整真相（仅授权角色可见）</label>
                        <input class="veil-input" id="veil_new_fact_truth" placeholder="例如：公爵亲自准备了毒酒" ${readOnly ? 'disabled' : ''} />
                    </div>
                    <div class="veil-field">
                        <label>分级线索（可选，每行一条，由浅入深）</label>
                        <textarea class="veil-textarea" id="veil_new_fact_levels" placeholder="L0: 国王突然暴毙&#10;L1: 宫廷传言与饮酒有关" ${readOnly ? 'disabled' : ''}></textarea>
                    </div>
                    <div class="veil-field">
                        <label>掩盖说辞（可选，误信状态用）</label>
                        <input class="veil-input" id="veil_new_fact_false" placeholder="例如：国王是突发心疾自然病逝" ${readOnly ? 'disabled' : ''} />
                    </div>
                    <button type="button" class="veil-btn primary" id="veil_add_fact_btn" ${readOnly ? 'disabled' : ''}>添加秘密</button>
                </div>
            </div>

            ${logsHtml ? `<div class="veil-box"><h4>当前分支认知变化记录</h4>${logsHtml}</div>` : ''}
        `;

        const matrix = container.querySelector('.veil-matrix-scroll');
        if (matrix) matrix.scrollLeft = scrollLeft;
        bindRosterPreview(container, state);
        container.querySelector('#veil_retry_load_ep')?.addEventListener('click', async () => {
            await controller.retryLoadLedger();
            refresh(true);
        });
        const scope = modalSession;
        const sameView = () => scope === modalSession && controller.getState().chatId === state.chatId;
        const canApply = () => {
            const current = controller.getState();
            return sameView() && current.ledger === ledger &&
                (current.isDemoSandbox || current.ledgerLoadState === 'READY') && current.canEditLedger !== false;
        };
        const bindAction = (target, perform, { event = 'click', refreshAfter = true } = {}) => {
            const button = typeof target === 'string' ? container.querySelector(target) : target;
            button?.addEventListener(event, async (ev) => {
                if (button.disabled || pendingLedgerActions.has(state.chatId) || !canApply()) return;
                if (typeof target === 'string' && container.querySelector(target) !== button) return;
                pendingLedgerActions.add(state.chatId);
                button.disabled = true;
                try {
                    await perform(ev);
                } catch (err) {
                    if (sameView()) alert(err?.message || err);
                } finally {
                    pendingLedgerActions.delete(state.chatId);
                    button.disabled = false;
                    if (refreshAfter && sameView()) refresh(true);
                }
            });
        };
        bindAction('#veil_prune_noise_chars', () => controller.pruneNoiseCharacters());
        container.querySelector('#veil_load_demo')?.addEventListener('click', async () => {
            await controller.enterDemoSandbox();
            refresh(true);
        });
        container.querySelector('#veil_exit_demo')?.addEventListener('click', async () => {
            await controller.exitDemoSandbox();
            refresh(true);
        });
        bindAction('#veil_undo_ledger', () => controller.undoLastLedgerReplace());
        container.querySelector('#veil_export_json')?.addEventListener('click', () => {
            downloadJson(controller.exportLedgerJson(), `veil-ledger-${Date.now()}.json`);
        });
        container.querySelector('#veil_import_btn')?.addEventListener('click', () => {
            container.querySelector('#veil_import_file')?.click();
        });
        bindAction('#veil_import_file', async (ev) => {
            const file = ev.target?.files?.[0];
            if (!file) return;
            ev.target.value = '';
            const text = await file.text();
            if (canApply()) await controller.importLedgerJson(text);
        }, { event: 'change' });
        const bindConfirmation = (selector, action, perform) => {
            bindAction(selector, async (ev) => {
                if (ev?.detail > 1) return;
                if (pendingConfirmAction !== action) {
                    pendingConfirmAction = action;
                    renderModalBody();
                    container.querySelector(selector)?.focus?.();
                    return;
                }
                pendingConfirmAction = '';
                try {
                    await perform();
                } finally {
                    if (sameView()) refresh(true);
                }
            }, { refreshAfter: false });
        };
        bindConfirmation('#veil_mark_all_absent', 'mark_all_absent', () => controller.markAllCharactersAbsent());
        bindConfirmation('#veil_clear_ledger', 'clear_ledger', () => controller.clearLedger());

        bindAction('#veil_add_char_btn', async () => {
            const name = container.querySelector('#veil_new_char_name')?.value?.trim();
            const aliases = container.querySelector('#veil_new_char_alias')?.value?.trim();
            if (!name) return;
            await controller.addCharacter(name, aliases);
        });

        const mergePrimary = container.querySelector('#veil_merge_primary');
        const mergeDuplicate = container.querySelector('#veil_merge_duplicate');
        const mergeButton = container.querySelector('#veil_merge_char_btn');
        if (mergePrimary && mergeDuplicate && mergeButton) {
            const updateMergeButton = () => {
                mergeButton.disabled = mergeDisabled || !mergePrimary.value || !mergeDuplicate.value ||
                    mergePrimary.value === mergeDuplicate.value;
            };
            updateMergeButton();
            mergePrimary.addEventListener('change', updateMergeButton);
            mergeDuplicate.addEventListener('change', updateMergeButton);
            bindAction('#veil_merge_char_btn', () => controller.mergeCharacters(mergePrimary.value, mergeDuplicate.value));
        }

        bindAction('#veil_add_fact_btn', async () => {
            const title = container.querySelector('#veil_new_fact_title')?.value?.trim();
            const publicLabel = container.querySelector('#veil_new_fact_public')?.value?.trim();
            const truth = container.querySelector('#veil_new_fact_truth')?.value?.trim();
            const levelsText = container.querySelector('#veil_new_fact_levels')?.value || '';
            const falseNarrative = container.querySelector('#veil_new_fact_false')?.value?.trim();
            if (!title || !truth) return;
            await controller.addFact({ title, publicLabel, truth, levelsText, falseNarrative });
        });

        container.querySelectorAll('[data-toggle-pres]').forEach((btn) => {
            bindAction(btn, () => controller.togglePresence(btn.dataset.togglePres));
        });

        container.querySelectorAll('[data-edit-alias]').forEach((btn) => {
            bindAction(btn, async () => {
                const cid = btn.dataset.editAlias;
                const ch = (ledger?.characters || []).find((c) => c.id === cid);
                if (!ch) return;
                const currentStr = (ch.aliases || []).join('、');
                const input = prompt(`设置「${ch.name}」的外号/别名（多个用逗号或顿号分隔）：`, currentStr);
                if (input === null || !canApply()) return;
                await controller.updateCharacterAliases?.(cid, input);
            });
        });

        container.querySelectorAll('[data-del-char]').forEach((btn) => {
            bindAction(btn, async () => {
                if (confirm('确认删除该追踪角色？') && canApply()) await controller.removeCharacter(btn.dataset.delChar);
            });
        });

        container.querySelectorAll('[data-pin-fact]').forEach((btn) => {
            bindAction(btn, async () => {
                const fact = facts.find((item) => item.id === btn.dataset.pinFact);
                if (fact) await controller.setFactPinned?.(fact.id, !fact.pinned);
            });
        });

        container.querySelectorAll('[data-archive-fact]').forEach((btn) => {
            bindAction(btn, async () => {
                const fact = facts.find((item) => item.id === btn.dataset.archiveFact);
                if (fact) await controller.setFactArchived(fact.id, !fact.archived);
            });
        });

        const bfModeSel = container.querySelector('#veil_backfill_mode');
        bfModeSel?.addEventListener('change', () => {
            backfillMode = bfModeSel.value || 'recent_30';
            const isCustom = backfillMode === 'custom';
            const sEl = container.querySelector('#veil_backfill_start');
            const eEl = container.querySelector('#veil_backfill_end');
            if (sEl) sEl.style.display = isCustom ? '' : 'none';
            if (eEl) eEl.style.display = isCustom ? '' : 'none';
        });
        container.querySelector('#veil_backfill_cancel_btn')?.addEventListener('click', () => {
            controller.cancelHistoryBackfill?.();
        });
        container.querySelector('#veil_backfill_clear_btn')?.addEventListener('click', () => {
            backfillCandidates = [];
            backfillStatus = '';
            refresh(true);
        });
        container.querySelector('#veil_backfill_run_btn')?.addEventListener('click', async () => {
            if (backfillRunning || pendingLedgerActions.has(state.chatId) || !canApply()) return;
            const mode = container.querySelector('#veil_backfill_mode')?.value || 'recent_30';
            backfillMode = mode;
            backfillRange = {
                start: container.querySelector('#veil_backfill_start')?.value || '',
                end: container.querySelector('#veil_backfill_end')?.value || '',
            };
            let range = {};
            if (mode === 'custom') {
                try {
                    range = parseBackfillFloorRange(backfillRange.start, backfillRange.end, controller.getState().chatFloors);
                } catch (error) {
                    backfillStatus = error.message;
                    refresh(true);
                    return;
                }
            }
            const runId = ++backfillRunId;
            const currentScan = () => {
                const current = controller.getState();
                return runId === backfillRunId && current.chatId === state.chatId && current.ledger === ledger;
            };
            backfillRunning = true;
            backfillCandidates = [];
            backfillStatus = '正在本地初筛历史楼层…';
            refresh(true);
            try {
                const res = await controller.scanHistorySecrets({
                    mode,
                    ...range,
                    onProgress: ({ batchIndex, totalBatches, screenedEvents, foundCount }) => {
                        if (!currentScan()) return;
                        backfillStatus = `扫描中：第 ${batchIndex}/${totalBatches} 批（初筛 ${screenedEvents} 段，已发现 ${foundCount} 条候选老秘密）…`;
                        const stEl = modalEl?.querySelector('#veil_backfill_status');
                        if (stEl) stEl.textContent = backfillStatus;
                    },
                });
                if (!currentScan()) return;
                backfillCandidates = (res.candidates || []).map((candidate) => ({ ...candidate }));
                backfillStatus = res.aborted
                    ? `已取消扫描（已发现 ${backfillCandidates.length} 条候选）。`
                    : backfillCandidates.length
                      ? `扫描完成（共检查 ${res.scannedFloors} 楼、初筛 ${res.screenedEvents} 段）：发现 ${backfillCandidates.length} 条候选老秘密，勾选后即可导入。`
                      : `扫描完成（共检查 ${res.scannedFloors} 楼、初筛 ${res.screenedEvents} 段）：未发现尚未记录的新老秘密。`;
                if (res.failedBatches) {
                    backfillStatus = res.ok
                        ? `部分扫描失败（${res.failedBatches} 批），已获得 ${backfillCandidates.length} 条候选。`
                        : `扫描失败（${res.failedBatches} 批无有效答卷），请重试。`;
                }
            } catch (err) {
                if (currentScan()) {
                    backfillStatus = `扫描失败：${err?.message || err}`;
                }
            } finally {
                if (currentScan()) {
                    backfillRunning = false;
                    refresh(true);
                }
            }
        });
        const bindBackfillSelection = (attribute, field) => {
            for (const checkbox of container.querySelectorAll('[' + attribute + ']')) {
                const candidate = backfillCandidates[Number(checkbox.getAttribute(attribute))];
                if (candidate) checkbox.addEventListener('change', () => { candidate[field] = checkbox.checked; });
            }
        };
        bindBackfillSelection('data-backfill-idx', 'selected');
        bindBackfillSelection('data-backfill-known', 'applyKnownCharacters');
        bindAction('#veil_backfill_import_btn', async () => {
            const picked = backfillCandidates.filter((candidate) => candidate.selected !== false);
            if (!picked.length) return;
            const { importedCount } = await controller.importBackfillSecrets(picked);
            if (!sameView()) return;
            synchronizeModalScope();
            backfillCandidates = [];
            backfillStatus = importedCount > 0 ? `已成功导入 ${importedCount} 条老秘密并自动置顶保护（可撤销）。` : '所选老秘密均已存在于当前账本中。';
        });

        container.querySelectorAll('[data-del-fact]').forEach((btn) => {
            bindAction(btn, async () => {
                if (confirm('确认删除该秘密？') && canApply()) await controller.removeFact(btn.dataset.delFact);
            });
        });

        container.querySelectorAll('[data-cycle-char]').forEach((pill) => {
            bindAction(pill, async () => {
                const charId = pill.dataset.cycleChar;
                const factId = pill.dataset.cycleFact;
                const curr = getBeliefModeKey(getBelief(ledger, charId, factId));
                const next = BELIEF_CYCLE[(BELIEF_CYCLE.indexOf(curr) + 1) % BELIEF_CYCLE.length];
                await controller.setManualBelief(charId, factId, next);
            });
        });

        container.querySelectorAll('[data-lock-char]').forEach((btn) => {
            bindAction(btn, () => controller.toggleBeliefLock(btn.dataset.lockChar, btn.dataset.lockFact));
        });
    }

    function renderCriticTab(container) {
        const state = controller.getState();
        const critic = state.lastCritic;
        const wiAudit = state.lastWiAudit;

        let criticBlock = '<div style="color:#8d9ec4;">AI 回复完成后，这里会显示越权泄密与读心术审计结果。</div>';
        if (critic) {
            const covText = `覆盖 ${critic.checkedCount ?? 0}/${critic.expectedCount ?? 0} (${((critic.coverageRate ?? 1) * 100).toFixed(0)}%)`;
            const modelText = critic.model ? ` · 模型 ${escHtml(critic.model)}` : '';
            const extraNote = critic.skippedByBudgetCount ? ` · 超预算未审 ${critic.skippedByBudgetCount} 项` : '';
            if (critic.inconclusive) {
                criticBlock = `
                    <div class="veil-alert-item warn">
                        <strong>审计未完成 (${escHtml(critic.overallLevel)})</strong> · ${covText}${modelText}${extraNote}
                        <div style="font-size:12px;margin-top:4px;">${escHtml(critic.error || '部分关键审计项缺少有效回复，本次高风险传播已暂缓入账。')}</div>
                    </div>`;
            } else if (critic.passed) {
                criticBlock = `<div class="veil-alert-item ok"><strong>未发现越权泄密或读心术 (${escHtml(critic.overallLevel)})</strong> · ${covText}${modelText}${extraNote}</div>`;
            } else {
                criticBlock = critic.violations
                    .map(
                        (v) => `
                        <div class="veil-alert-item">
                            <strong>[${escHtml(v.level)}] ${escHtml(v.label)}</strong> · 置信度 ${(v.probability * 100).toFixed(1)}%${modelText}
                        </div>`,
                    )
                    .join('');
            }
        }

        const wiWarningsHtml =
            wiAudit?.warnings?.length > 0
                ? wiAudit.warnings
                      .map(
                          (w) => `
                          <div class="veil-alert-item">
                              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                                  <div>
                                      <strong>${escHtml(w.comment)}</strong>（${escHtml(w.world)}）
                                      <div style="font-size:12px;margin-top:2px;">${escHtml(w.reason)}</div>
                                  </div>
                                  <button type="button" class="veil-btn" data-open-wi-world="${escHtml(w.world)}" data-open-wi-uid="${escHtml(w.uid)}">打开词条</button>
                              </div>
                          </div>`,
                      )
                      .join('')
                : `<div class="veil-alert-item ok">最近一次原生世界书激活（检查 ${wiAudit?.checkedEntries || 0} 条）未发现泄密风险。</div>`;

        const recentChanges = Array.isArray(state.recentChanges) ? state.recentChanges : [];
        const changeRows = recentChanges
            .map(
                (ch) => `
                <tr>
                    <td>#${ch.messageIndex}</td>
                    <td>${escHtml(ch.charName)}</td>
                    <td>${escHtml(ch.factTitle)}</td>
                    <td>${escHtml(ch.from)} → <b>${escHtml(ch.to)}${ch.knowsTruth ? '(真相)' : ''}</b></td>
                    <td style="font-size:11.5px;color:#9eb3e0;">${escHtml(ch.evidence || '-')}</td>
                </tr>`,
            )
            .join('');

        container.innerHTML = `
            <div class="veil-box">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap;">
                    <h4 style="margin:0;">生成后越权与读心审计</h4>
                    <button type="button" class="veil-btn primary" id="veil_manual_critic_btn" style="white-space:nowrap;">立即复审最新 AI 回复</button>
                </div>
                ${criticBlock}
            </div>
            <div class="veil-box">
                <h4>原生世界书防泄密审计</h4>
                ${wiWarningsHtml}
            </div>
            <div class="veil-box">
                <h4>最近认知变更时间线</h4>
                ${
                    changeRows
                        ? `<table class="veil-table">
                            <thead><tr><th>楼层</th><th>角色</th><th>秘密</th><th>认知变化</th><th>触发摘录</th></tr></thead>
                            <tbody>${changeRows}</tbody>
                           </table>`
                        : '<div style="color:#8d9ec4;font-size:12px;">暂无角色认知变更记录。</div>'
                }
            </div>
        `;

        const criticScope = modalSession;
        const sameCriticView = () => criticScope === modalSession && controller.getState().ledger === state.ledger;
        container.querySelector('#veil_manual_critic_btn')?.addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            if (btn.disabled || pendingLedgerActions.has(state.chatId) || !sameCriticView()) return;
            pendingLedgerActions.add(state.chatId);
            btn.disabled = true;
            btn.textContent = '复审中…';
            try {
                const res = await controller.runManualCriticNow();
                if (sameCriticView() && !res?.ok && res?.error) alert(res.error);
            } catch (err) {
                if (sameCriticView()) alert(err?.message || err);
            } finally {
                pendingLedgerActions.delete(state.chatId);
                if (sameCriticView()) refresh(true);
            }
        });

        container.querySelectorAll('[data-open-wi-world]').forEach((btn) => {
            btn.addEventListener('click', () => {
                openWorldInfoEntryInTT(btn.dataset.openWiWorld, btn.dataset.openWiUid);
            });
        });
    }

    function renderWorldInfoTab(container) {
        const state = controller.getState();
        const availableWorlds = state.availableWiWorlds || [];
        const entries = state.loadedWiEntries || [];
        const loadedWorlds = state.loadedWiWorlds || [...new Set(entries.map((e) => e.world))];
        const sidecarMap = state.wiSidecarMap || {};
        const facts = state.ledger?.facts || [];
        const evals = state.lastWiEvaluations || [];

        const worldSelectOptions =
            '<option value="">选择世界书 / MOD 书追加加载...</option>' +
            availableWorlds
                .map((w) => {
                    const loadedMark = loadedWorlds.includes(w) ? '✓ ' : '';
                    return `<option value="${escHtml(w)}" ${w === lastPickedWorld ? 'selected' : ''}>${loadedMark}${escHtml(w)}</option>`;
                })
                .join('');

        const loadedWorldChips = loadedWorlds
            .map((w) => {
                const cnt = entries.filter((e) => e.world === w).length;
                return `<span class="veil-badge ok" style="display:inline-flex;align-items:center;gap:4px;padding:3px 8px;">
                    <span>${escHtml(w)} (${cnt})</span>
                    <button type="button" data-unload-world="${escHtml(w)}" title="移出此书" style="background:none;border:none;color:inherit;cursor:pointer;padding:0 2px;font-weight:700;line-height:1;">×</button>
                </span>`;
            })
            .join('');

        const worldFilterOptions =
            '<option value="">全部已加载书</option>' +
            loadedWorlds.map((w) => `<option value="${escHtml(w)}" ${w === wiFilterWorld ? 'selected' : ''}>仅看：${escHtml(w)}</option>`).join('');

        const filterEntries = () => {
            const q = wiSearchKeyword.trim().toLowerCase();
            return entries.filter((e) => (!wiFilterWorld || e.world === wiFilterWorld) && (!q ||
                String(e.comment || '').toLowerCase().includes(q) ||
                String(e.world || '').toLowerCase().includes(q) ||
                (Array.isArray(e.key) && e.key.some((k) => String(k).toLowerCase().includes(q)))));
        };
        const renderEntryOptions = (list) => list.map((e) => {
            const key = `${e.world}::${e.uid}`;
            const meta = resolveSidecarMetaForChat(sidecarMap[key], state.chatId);
            const mark = meta?.enabled ? '★ ' : '';
            const disTag = e.disabled ? '[原生停用] ' : '';
            return `<option value="${escHtml(key)}"${key === selectedWiEntry ? ' selected' : ''}>${mark}${disTag}[${escHtml(e.world)}] ${escHtml(e.comment)}</option>`;
        }).join('') || '<option value="">无匹配词条</option>';
        const filteredEntries = filterEntries();
        const optionsHtml = renderEntryOptions(filteredEntries);

        const factOptions =
            '<option value="">不绑定秘密（公开词条）</option>' +
            facts.map((f) => `<option value="${escHtml(f.id)}">绑定秘密：${escHtml(f.title)}</option>`).join('');

        const configuredRows = Object.entries(sidecarMap)
            .map(([k, rawMeta]) => {
                const meta = resolveSidecarMetaForChat(rawMeta, state.chatId);
                const [world, uid] = k.split('::');
                const entry = entries.find((e) => e.world === world && e.uid === uid);
                const bindingBadge =
                    meta?.bindingState === 'bound'
                        ? `已绑定 (${escHtml(meta.linkedFactId)})`
                        : meta?.bindingState === 'sensitive_unbound'
                          ? '⚠ 其他聊天敏感词条（当前默认拦截）'
                          : '公开词条';
                return `
                    <tr>
                        <td>${escHtml(entry?.comment || k)}</td>
                        <td>${escHtml(meta?.instructions || '')}</td>
                        <td>${bindingBadge}</td>
                        <td>
                            <button type="button" class="veil-btn" data-open-wi-world="${escHtml(world)}" data-open-wi-uid="${escHtml(uid)}">定位</button>
                        </td>
                    </tr>`;
            })
            .join('');

        const evalRows = evals
            .map(
                (ev) => `
                <tr>
                    <td>${escHtml(ev.comment)}</td>
                    <td>${(ev.probability * 100).toFixed(1)}%</td>
                    <td>${ev.shadowMatch ? '仅预览命中' : ev.requestedNativeActivation ? '已注入补充' : ev.blockedByEpistemic ? '认知拦截' : '未触发'}</td>
                    <td>${escHtml(ev.gateReason || ev.transition)}</td>
                </tr>`,
            )
            .join('');

        container.innerHTML = `
            <div class="veil-box">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap;">
                    <h4 style="margin:0;">原生世界书语义补充（共 ${availableWorlds.length} 本 · 已加载 ${loadedWorlds.length} 本 / ${entries.length} 条）</h4>
                    <button type="button" class="veil-btn" id="veil_scan_wi_btn" style="white-space:nowrap;">同步已启用书单</button>
                </div>
                ${
                    state.isDemoSandbox
                        ? '<div class="veil-alert-item warn">请先退出试玩沙盒后再编辑真实世界书规则。</div>'
                        : `
                            <div class="veil-field">
                                <label>支持同时加载多本世界书与 MOD 书（自动读取主书 + 附加 MOD 书 + 全局书，也可继续追加）</label>
                                <div style="display:flex;gap:6px;">
                                    <select class="veil-select" id="veil_wi_world_picker" style="flex:1;min-width:0;">${worldSelectOptions}</select>
                                    <button type="button" class="veil-btn" id="veil_load_world_btn" style="white-space:nowrap;">追加此书</button>
                                </div>
                                ${
                                    loadedWorldChips
                                        ? `<div class="veil-mini-row" style="margin-top:8px;">${loadedWorldChips}</div>`
                                        : ''
                                }
                            </div>
                            ${
                                entries.length
                                    ? `
                                    <div class="veil-mini-row" style="margin-bottom:8px;">
                                        <button type="button" class="veil-btn" id="veil_scan_spoilers">扫描剧透风险词条</button>
                                    </div>
                                    <div id="veil_spoiler_results" aria-live="polite"></div>
                                    <div class="veil-grid-2" style="margin-bottom:8px;">
                                        <div class="veil-field" style="margin-bottom:0;">
                                            <label>按书筛选</label>
                                            <select class="veil-select" id="veil_wi_filter_world">${worldFilterOptions}</select>
                                        </div>
                                        <div class="veil-field" style="margin-bottom:0;">
                                            <label id="veil_wi_search_count">搜索词条（匹配 ${filteredEntries.length} / ${entries.length} 条）</label>
                                            <input class="veil-input" id="veil_wi_search" value="${escHtml(wiSearchKeyword)}" placeholder="输入词条名或关键词快速筛选..." />
                                        </div>
                                    </div>
                                    <div class="veil-field">
                                        <label>选择词条</label>
                                        <select class="veil-select" id="veil_wi_select">${optionsHtml || '<option value="">无匹配词条</option>'}</select>
                                        <div id="veil_wi_preview" style="margin-top:6px;padding:8px 10px;border-radius:8px;background:rgba(12,18,32,0.58);border:1px solid rgba(111,148,255,0.16);font-size:11.5px;line-height:1.45;color:#a9bbd9;white-space:pre-wrap;word-break:break-word;"></div>
                                    </div>
                                    <div class="veil-field">
                                        <label>语义触发条件</label>
                                        <input class="veil-input" id="veil_wi_instr" placeholder="例如：当前处于宫廷晚宴或讨论国王死因时激活" />
                                    </div>
                                    <div class="veil-grid-2">
                                        <div class="veil-field">
                                            <label>正例说明（可选）</label>
                                            <input class="veil-input" id="veil_wi_true" placeholder="应触发的场景" />
                                        </div>
                                        <div class="veil-field">
                                            <label>反例说明（可选）</label>
                                            <input class="veil-input" id="veil_wi_false" placeholder="不应触发的场景" />
                                        </div>
                                    </div>
                                    <div class="veil-grid-2">
                                        <div class="veil-field">
                                            <label>秘密门控（按当前聊天隔离）</label>
                                            <select class="veil-select" id="veil_wi_fact">${factOptions}</select>
                                        </div>
                                        <div class="veil-field">
                                            <label>进入阈值 (0.5 ~ 0.99)</label>
                                            <input class="veil-input" id="veil_wi_thresh" type="number" step="0.02" min="0.5" max="0.99" value="0.82" />
                                        </div>
                                    </div>
                                    <div class="veil-mini-row">
                                        <button type="button" class="veil-btn primary" id="veil_save_wi_meta">保存规则</button>
                                        <button type="button" class="veil-btn danger" id="veil_del_wi_meta">移除规则</button>
                                    </div>`
                                    : '<div style="color:#8d9ec4;font-size:12px;">请从上方选择一本世界书并点击「加载此书」，即可为其中词条配置语义触发或秘密门控。</div>'
                            }`
                }
            </div>

            ${
                configuredRows
                    ? `<div class="veil-box">
                        <h4>已配置的语义词条</h4>
                        <table class="veil-table">
                            <thead><tr><th>词条</th><th>触发条件</th><th>门控状态</th><th>操作</th></tr></thead>
                            <tbody>${configuredRows}</tbody>
                        </table>
                       </div>`
                    : ''
            }

            ${
                evalRows
                    ? `<div class="veil-box">
                        <h4>最近一轮评估</h4>
                        <table class="veil-table">
                            <thead><tr><th>词条</th><th>概率</th><th>状态</th><th>说明</th></tr></thead>
                            <tbody>${evalRows}</tbody>
                        </table>
                       </div>`
                    : ''
            }
        `;

        container.querySelectorAll('[data-open-wi-world]').forEach((btn) => {
            btn.addEventListener('click', () => {
                openWorldInfoEntryInTT(btn.dataset.openWiWorld, btn.dataset.openWiUid);
            });
        });

        container.querySelector('#veil_load_world_btn')?.addEventListener('click', async () => {
            const worldName = container.querySelector('#veil_wi_world_picker')?.value;
            if (!worldName) return;
            lastPickedWorld = worldName;
            await controller.loadWorldEntriesByName(worldName);
            refresh(true);
        });

        container.querySelectorAll('[data-unload-world]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const w = btn.dataset.unloadWorld;
                if (w) {
                    if (wiFilterWorld === w) wiFilterWorld = '';
                    controller.unloadWorldEntriesByName?.(w);
                    refresh(true);
                }
            });
        });

        container.querySelector('#veil_wi_filter_world')?.addEventListener('change', (ev) => {
            wiFilterWorld = ev.target?.value || '';
            refresh(true);
        });

        const rebuildEntrySelect = () => {
            const selection = container.querySelector('#veil_wi_select');
            if (!selection) return;
            const nextList = filterEntries();
            selection.innerHTML = renderEntryOptions(nextList);
            const label = container.querySelector('#veil_wi_search_count');
            if (label) label.textContent = `搜索词条（匹配 ${nextList.length} / ${entries.length} 条）`;
        };
        container.querySelector('#veil_wi_search')?.addEventListener('input', (ev) => {
            wiSearchKeyword = ev.target?.value || '';
            const selection = container.querySelector('#veil_wi_select');
            const previous = selection?.value;
            rebuildEntrySelect();
            if (selection?.value !== previous) fillSidecarForm();
        });

        // 切换词条时先重置表单，修复 P2-05 残留上一个词条内容的问题
        const fillSidecarForm = () => {
            const sel = container.querySelector('#veil_wi_select')?.value;
            selectedWiEntry = sel || '';
            modalDraftDirty = false;
            const meta = resolveSidecarMetaForChat(sidecarMap[sel], state.chatId);
            const entry = entries.find((e) => `${e.world}::${e.uid}` === sel);
            const previewEl = container.querySelector('#veil_wi_preview');
            if (previewEl) {
                if (!entry) {
                    previewEl.textContent = '未选中词条。';
                } else {
                    const keys = [...(entry.key || []), ...(entry.keysecondary || [])].filter(Boolean);
                    const keyLine = keys.length ? `触发关键词：${keys.slice(0, 8).join(' / ')}${keys.length > 8 ? ` 等 ${keys.length} 项` : ''}` : '触发关键词：无（常驻或脚本控制）';
                    const rawBody = String(entry.content || '').replace(/\s+/g, ' ').trim();
                    const snippet = rawBody.length > 220 ? `${rawBody.slice(0, 220)}...` : rawBody || '（词条正文为空）';
                    previewEl.textContent = `${keyLine}\n内容预览：${snippet}`;
                }
            }
            const iInstr = container.querySelector('#veil_wi_instr');
            if (!iInstr) return;
            iInstr.value = meta?.instructions || '';
            container.querySelector('#veil_wi_true').value = meta?.trueDescription || '';
            container.querySelector('#veil_wi_false').value = meta?.falseDescription || '';
            container.querySelector('#veil_wi_fact').value = meta?.linkedFactId || '';
            container.querySelector('#veil_wi_thresh').value = meta?.enterThreshold ?? 0.82;
        };

        container.querySelector('#veil_wi_select')?.addEventListener('change', fillSidecarForm);
        fillSidecarForm();

        container.querySelector('#veil_scan_spoilers')?.addEventListener('click', () => {
            const results = container.querySelector('#veil_spoiler_results');
            if (!results) return;
            const risks = scanWorldInfoSpoilerRisks(entries, facts, sidecarMap, state.chatId);
            results.innerHTML = risks.length
                ? `<ul>${risks.map((risk, i) =>
                    `<li><button type="button" class="veil-btn" data-risk-index="${i}">[${escHtml(risk.world)}] ${escHtml(risk.label)}</button> · ${escHtml(risk.factTitle)}</li>`
                ).join('')}</ul>`
                : '<p>已加载词条中未发现明显的未绑定剧透风险。</p>';
            results.querySelectorAll('[data-risk-index]').forEach((button) => {
                button.addEventListener('click', () => {
                    const risk = risks[Number(button.dataset.riskIndex)];
                    if (!risk) return;
                    const selection = container.querySelector('#veil_wi_select');
                    const worldFilter = container.querySelector('#veil_wi_filter_world');
                    const search = container.querySelector('#veil_wi_search');
                    if (!selection || !worldFilter || !search) return;
                    wiFilterWorld = worldFilter.value = '';
                    wiSearchKeyword = search.value = '';
                    selectedWiEntry = risk.key;
                    rebuildEntrySelect();
                    selection.value = risk.key;
                    if (selection.value !== risk.key) return;
                    fillSidecarForm();
                    const factSelect = container.querySelector('#veil_wi_fact');
                    if (factSelect) {
                        factSelect.value = risk.factId;
                        modalDraftDirty = true;
                    }
                    (factSelect || selection).focus?.();
                });
            });
        });

        container.querySelector('#veil_scan_wi_btn')?.addEventListener('click', async () => {
            await controller.reloadWorldInfoEntries();
            refresh(true);
        });

        container.querySelector('#veil_save_wi_meta')?.addEventListener('click', async () => {
            const key = container.querySelector('#veil_wi_select')?.value;
            if (!key) return;
            try {
                await controller.saveWiSidecar(key, {
                    instructions: container.querySelector('#veil_wi_instr')?.value?.trim() || '',
                    trueDescription: container.querySelector('#veil_wi_true')?.value?.trim() || '',
                    falseDescription: container.querySelector('#veil_wi_false')?.value?.trim() || '',
                    linkedFactId: container.querySelector('#veil_wi_fact')?.value || '',
                    enterThreshold: Number(container.querySelector('#veil_wi_thresh')?.value) || 0.82,
                });
                refresh(true);
            } catch (err) {
                alert(err?.message || err);
            }
        });

        container.querySelector('#veil_del_wi_meta')?.addEventListener('click', async () => {
            const key = container.querySelector('#veil_wi_select')?.value;
            if (!key) return;
            try {
                await controller.deleteWiSidecar(key);
                refresh(true);
            } catch (err) {
                alert(err?.message || err);
            }
        });
    }

    function renderSettingsTab(container) {
        const state = controller.getState();
        const s = state.settings;
        let fetched = state.fetchedModelsEndpoint === s.endpoint?.trim() && Array.isArray(state.fetchedModels) ? state.fetchedModels : [];

        const mergeModelOptions = (remoteModels) => {
            const mergedOptionItems = [];
            const seenModelIds = new Set();
            for (const fm of remoteModels) {
                if (!fm?.id || seenModelIds.has(fm.id)) continue;
                seenModelIds.add(fm.id);
                mergedOptionItems.push({
                    id: fm.id,
                    label: fm.isDecision ? `★ [决策模型] ${fm.id}` : fm.id,
                    isDecision: Boolean(fm.isDecision),
                });
            }
            for (const rm of RECOMMENDED_DECISION_MODELS) {
                if (seenModelIds.has(rm.id)) continue;
                seenModelIds.add(rm.id);
                mergedOptionItems.push({ id: rm.id, label: rm.label, isDecision: true });
            }

            return mergedOptionItems;
        };
        let mergedOptionItems = mergeModelOptions(fetched);
        const buildGroupedPickerHtml = (keyword = '') => {
            const q = String(keyword || '').trim().toLowerCase();
            const matchFn = (m) => !q || m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q);
            const decItems = mergedOptionItems.filter((m) => m.isDecision && matchFn(m));
            const otherItems = mergedOptionItems.filter((m) => !m.isDecision && matchFn(m));
            const totalMatched = decItems.length + otherItems.length;
            let html = `<option value="">从远端列表手动选择（匹配 ${totalMatched} / ${mergedOptionItems.length} 个）...</option>`;
            if (decItems.length > 0) {
                html += `<optgroup label="★ 识别到的决策模型 (${decItems.length})">${decItems
                    .map((m) => `<option value="${escHtml(m.id)}">${escHtml(m.label)}</option>`)
                    .join('')}</optgroup>`;
            }
            if (otherItems.length > 0) {
                html += `<optgroup label="全部其他远端模型 · 任意命名可选 (${otherItems.length})">${otherItems
                    .map((m) => `<option value="${escHtml(m.id)}">${escHtml(m.id)}</option>`)
                    .join('')}</optgroup>`;
            }
            return html;
        };

        const buildDatalist = () => mergedOptionItems.map((m) => `<option value="${escHtml(m.id)}">${escHtml(m.label)}</option>`).join('');
        const pickerOptions = buildGroupedPickerHtml('');

        const resolvedTarget = resolveActualRequestTarget(s.endpoint || '', s.model || 'gemini-decision-1', s.apiProtocol || 'auto');
        const protoTag = resolvedTarget.protocol === 'openai_chat' ? 'OpenAI Chat 结构化判别' : 'Gemini Decisions 零输出';

        container.innerHTML = `
            ${
                state.needsApiKeyRebind
                    ? `<div class="veil-alert-item warn" style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                        <span>请为新的 API 地址重新填写 API Key 并保存。</span>
                       </div>`
                    : ''
            }

            <div class="veil-box">
                <h4>接口与判别模型配置</h4>
                <div class="veil-mini-row" style="margin-bottom:10px;">
                    <label><input type="checkbox" id="veil_chk_enabled" ${s.enabled ? 'checked' : ''} /> 启用 Veil</label>
                    <label><input type="checkbox" id="veil_chk_auto" ${s.enableAutoDiscovery !== false ? 'checked' : ''} /> 全自动反全知（自动发现人物与私密事件）</label>
                </div>
                <div class="veil-field">
                    <label for="veil_set_endpoint">API 地址</label>
                    <div class="veil-inline-input">
                        <input class="veil-input" id="veil_set_endpoint" value="${escHtml(s.endpoint)}" placeholder="https://generativelanguage.googleapis.com 或 https://your-api-host/v1" />
                        <button type="button" class="veil-btn primary" id="veil_fetch_models_btn" style="white-space:nowrap;">拉取模型</button>
                    </div>
                </div>
                <div class="veil-field">
                    <label id="veil_model_filter_label" for="veil_model_filter" ${fetched.length ? '' : 'hidden'}>筛选模型列表</label>
                    <input class="veil-input" id="veil_model_filter" ${fetched.length ? '' : 'hidden'} placeholder="输入模型名或渠道名筛选" />
                </div>
                <div class="veil-field">
                    <label for="veil_set_model">主模型</label>
                    <input class="veil-input" id="veil_set_model" list="veil_model_options" value="${escHtml(s.model)}" placeholder="gemini-decision-1 或 渠道/自定义模型名" />
                    <select class="veil-select" id="veil_pick_main_model" style="margin-top:5px;" ${fetched.length ? '' : 'hidden'}>${pickerOptions}</select>
                </div>
                <datalist id="veil_model_options">${buildDatalist()}</datalist>
                <div class="veil-field">
                    <label for="veil_set_keys">API Key（${state.hasApiKey ? '已保存' : '未配置'}，多个 Key 用逗号分隔）</label>
                    <div class="veil-inline-input">
                        <input class="veil-input" type="password" id="veil_set_keys" placeholder="${state.hasApiKey ? '已安全保存（如需更换请重新输入）' : '输入网关 Key 或 Google AI Studio API Key'}" autocomplete="off" />
                    </div>
                </div>
                <div style="font-size:11.5px;color:#8c9ec6;margin-bottom:10px;">
                    启用后会将最近 ${escHtml(s.contextTurns)} 轮清洗后的剧情正文发往你配置的端点做判别。
                </div>
                <div class="veil-mini-row">
                    <button type="button" class="veil-btn primary" id="veil_save_settings_btn">保存配置</button>
                    <span id="veil_settings_status" role="status">${escHtml(lastSettingsStatus)}</span>
                </div>
            </div>

            <details class="veil-box" id="veil_advanced_settings" ${advancedSettingsOpen ? 'open' : ''}>
                <summary style="cursor:pointer;font-weight:600;">高级配置与调优（默认已最优，按需展开）</summary>
                <div style="margin-top:12px;">
                    <div class="veil-mini-row">
                        <span style="font-size:11.5px;color:#9eb0d8;">快速预设：</span>
                        <button type="button" class="veil-btn" data-preset="official">Google 官方 API</button>
                        <button type="button" class="veil-btn" data-preset="proxy_gw">自定义 API 接口</button>
                        <button type="button" class="veil-btn" data-preset="openai_compat">OpenAI 兼容模型</button>
                    </div>
                    <div id="veil_ep_resolved_hint" style="font-size:11px;color:#8fa4cc;margin-top:4px;word-break:break-all;">
                        ${resolvedTarget.endpoint ? `实际主请求 [${protoTag}]：${escHtml(resolvedTarget.endpoint)}` : '请输入有效的 http(s) API 地址'}
                    </div>
                    <div class="veil-field">
                        <label>接口协议模式（无决策模型额度时，可直接用便宜快模型走 OpenAI Chat 兼容模式）</label>
                        <select class="veil-select" id="veil_set_protocol">
                            <option value="auto" ${(s.apiProtocol || 'auto') === 'auto' ? 'selected' : ''}>自动识别（含 decision 走 Decisions API，其他聊天模型自动走 OpenAI Chat 兼容）</option>
                            <option value="decisions" ${s.apiProtocol === 'decisions' ? 'selected' : ''}>强制 Gemini Decisions 协议（0 输出 Token · 自定义别名决策模型选此项）</option>
                            <option value="openai_chat" ${s.apiProtocol === 'openai_chat' ? 'selected' : ''}>强制 OpenAI Chat 兼容协议（支持任意 Flash-Lite / GPT-4o-mini / DeepSeek / 本地模型）</option>
                        </select>
                    </div>
                    <div class="veil-field">
                        <label>生成后精审模型（可选，留空跟随主模型，支持从下拉列表任选）</label>
                        <input class="veil-input" id="veil_set_critic_model" list="veil_model_options" value="${escHtml(s.criticModel || '')}" placeholder="留空跟随主模型，或填任意自定义模型名" />
                        <select class="veil-select" id="veil_pick_critic_model" style="margin-top:5px;" ${fetched.length ? '' : 'hidden'}>${pickerOptions}</select>
                    </div>
                    <div class="veil-grid-2">
                        <div class="veil-field">
                            <label>网络请求模式（当前宿主：${escHtml(state.hostPlatformLabel || 'Host')} · 存储：${escHtml(state.storageBackend || 'auto')}）</label>
                            <select class="veil-select" id="veil_set_proxy">
                                <option value="auto" ${s.proxyMode === 'auto' ? 'selected' : ''}>自动（按宿主环境智能选择直连或宿主代理）</option>
                                <option value="proxy" ${s.proxyMode === 'proxy' ? 'selected' : ''}>优先走宿主代理 (/proxy/)</option>
                                <option value="direct" ${s.proxyMode === 'direct' ? 'selected' : ''}>仅浏览器直连</option>
                            </select>
                        </div>
                        <div class="veil-field">
                            <label>读取最近轮数</label>
                            <input class="veil-input" type="number" id="veil_set_turns" min="1" max="12" value="${escHtml(s.contextTurns)}" />
                        </div>
                    </div>

                    <div class="veil-grid-2">
                        <div class="veil-field">
                            <label>热路径超时 (ms)</label>
                            <input class="veil-input" type="number" id="veil_set_timeout" min="3000" max="60000" value="${escHtml(s.timeoutMs)}" />
                        </div>
                        <div class="veil-field">
                            <label>精审超时 (ms，用 decision-2 建议 25000)</label>
                            <input class="veil-input" type="number" id="veil_set_critic_timeout" min="5000" max="90000" value="${escHtml(s.criticTimeoutMs || 22000)}" />
                        </div>
                    </div>

                    <div class="veil-field">
                        <label for="veil_set_projection_tone">认知边界注入语气</label>
                        <select class="veil-select" id="veil_set_projection_tone">
                            <option value="gentle" ${s.projectionTone === 'gentle' ? 'selected' : ''}>柔和 · 自然演绎</option>
                            <option value="standard" ${(s.projectionTone || 'standard') === 'standard' ? 'selected' : ''}>标准 · 客观边界</option>
                            <option value="strict" ${s.projectionTone === 'strict' ? 'selected' : ''}>严格 · 禁止越权暗示</option>
                        </select>
                    </div>

                    <div style="display:flex;flex-wrap:wrap;gap:14px;margin:10px 0;">
                        <label><input type="checkbox" id="veil_chk_auto_epistemic" ${s.autoEpistemic !== false ? 'checked' : ''} /> 自动记录听信的掩盖说辞</label>
                        <label><input type="checkbox" id="veil_chk_shadow" ${s.shadowMode ? 'checked' : ''} /> 仅预览模式（不注入提示词）</label>
                        <label><input type="checkbox" id="veil_chk_proj" ${s.enableEpistemicProjection ? 'checked' : ''} /> 注入角色认知边界</label>
                        <label><input type="checkbox" id="veil_chk_critic" ${s.enablePostCritic ? 'checked' : ''} /> 生成后越权审计</label>
                        <label><input type="checkbox" id="veil_chk_auto_retry" ${s.autoRetryOnL3 === true ? 'checked' : ''} /> L3 自动重生成（每个用户楼层最多一次）</label>
                        <label><input type="checkbox" id="veil_chk_ai_ingest" ${s.enableAssistantIngestion !== false ? 'checked' : ''} /> AI 回复传播入账</label>
                        <label><input type="checkbox" id="veil_chk_wi" ${s.enableWorldInfoAugment ? 'checked' : ''} /> 世界书语义补充</label>
                        <label><input type="checkbox" id="veil_chk_contrast" ${s.enableContrastiveCheck ? 'checked' : ''} /> 正反双问校验</label>
                    </div>
                    <div class="veil-field">
                        <label for="veil_set_critic_threshold">越权审计阈值（0.01–1）</label>
                        <input class="veil-input" id="veil_set_critic_threshold" type="number" min="0.01" max="1" step="0.01" value="${escHtml(s.criticThreshold)}" />
                    </div>
                    <div class="veil-field">
                        <label for="veil_set_custom_headers">自定义请求头（JSON，仅用于当前 API 来源）</label>
                        <textarea class="veil-input" id="veil_set_custom_headers" rows="3" spellcheck="false" autocomplete="off" placeholder='{"X-Example":"value"}'>${escHtml(s.customHeadersJson || '')}</textarea>
                    </div>
                    <div class="veil-mini-row" style="margin-bottom:12px;">
                        <button type="button" class="veil-btn danger" id="veil_clear_key_btn" style="white-space:nowrap;">清除 API Key</button>
                        <button type="button" class="veil-btn" id="veil_export_settings_btn">导出配置</button>
                        <button type="button" class="veil-btn" id="veil_import_settings_btn">导入配置</button>
                        <input type="file" id="veil_import_settings_file" accept=".json,application/json" hidden />
                    </div>
                    <h4>接口测试（使用当前表单临时试跑，不覆盖已保存设置）</h4>
                    <div class="veil-mini-row" style="margin-bottom:10px;">
                        <button type="button" class="veil-btn primary" id="veil_test_ping">测试主模型连通</button>
                        <button type="button" class="veil-btn" id="veil_test_critic_ping">测试精审模型连通</button>
                        <button type="button" class="veil-btn" id="veil_test_anti_omni">顺序运行 4 项反全知测试</button>
                    </div>
                    <pre class="veil-pre" id="veil_lab_output">${escHtml(lastLabOutput)}</pre>
                </div>
            </details>
        `;

        const advanced = container.querySelector('#veil_advanced_settings');
        advanced?.addEventListener('toggle', () => { advancedSettingsOpen = advanced.open; });
        const endpointInput = container.querySelector('#veil_set_endpoint');
        const headersInput = container.querySelector('#veil_set_custom_headers');
        let headersOrigin = getOriginSafe(s.endpoint);
        let headersEdited = false;
        const syncHeadersOrigin = () => {
            const origin = getOriginSafe(endpointInput?.value);
            if (!origin || origin === headersOrigin) return;
            if (headersInput) headersInput.value = '';
            headersOrigin = origin;
            headersEdited = false;
        };
        endpointInput?.addEventListener('input', syncHeadersOrigin);
        headersInput?.addEventListener('input', () => {
            headersOrigin = getOriginSafe(endpointInput?.value);
            headersEdited = true;
        });
        const setSettingsStatus = (message) => {
            lastSettingsStatus = message;
            const status = container.querySelector('#veil_settings_status');
            if (status) status.textContent = message;
        };
        const collectForm = () => {
            const rawKey = container.querySelector('#veil_set_keys')?.value?.trim();
            const endpoint = endpointInput?.value?.trim() || '';
            const criticThreshold = Number(container.querySelector('#veil_set_critic_threshold')?.value);
            return {
                patch: {
                    endpoint,
                    ...(headersEdited && headersOrigin && headersOrigin === getOriginSafe(endpoint)
                        ? { customHeadersJson: headersInput.value.trim() } : {}),
                    ...(criticThreshold >= 0.01 && criticThreshold <= 1 ? { criticThreshold } : {}),
                    apiProtocol: container.querySelector('#veil_set_protocol')?.value || 'auto',
                    model: container.querySelector('#veil_set_model')?.value?.trim() || 'gemini-decision-1',
                    criticModel: container.querySelector('#veil_set_critic_model')?.value?.trim() || '',
                    proxyMode: container.querySelector('#veil_set_proxy')?.value || 'auto',
                    timeoutMs: Number(container.querySelector('#veil_set_timeout')?.value) || 12000,
                    criticTimeoutMs: Number(container.querySelector('#veil_set_critic_timeout')?.value) || 22000,
                    contextTurns: Number(container.querySelector('#veil_set_turns')?.value) || 4,
                    enabled: Boolean(container.querySelector('#veil_chk_enabled')?.checked),
                    enableAutoDiscovery: Boolean(container.querySelector('#veil_chk_auto')?.checked),
                    shadowMode: Boolean(container.querySelector('#veil_chk_shadow')?.checked),
                    enableEpistemicProjection: Boolean(container.querySelector('#veil_chk_proj')?.checked),
                    projectionTone: container.querySelector('#veil_set_projection_tone')?.value || 'standard',
                    enablePostCritic: Boolean(container.querySelector('#veil_chk_critic')?.checked),
                    autoEpistemic: Boolean(container.querySelector('#veil_chk_auto_epistemic')?.checked),
                    autoRetryOnL3: Boolean(container.querySelector('#veil_chk_auto_retry')?.checked),
                    enableAssistantIngestion: Boolean(container.querySelector('#veil_chk_ai_ingest')?.checked),
                    enableWorldInfoAugment: Boolean(container.querySelector('#veil_chk_wi')?.checked),
                    enableContrastiveCheck: Boolean(container.querySelector('#veil_chk_contrast')?.checked),
                },
                newKey: rawKey ? rawKey : undefined,
            };
        };

        container.querySelectorAll('input, select, textarea').forEach((el) => {
            el.addEventListener('input', () => {
                settingsFormDirty = true;
            });
            el.addEventListener('change', () => {
                settingsFormDirty = true;
            });
        });

        const updateEpHint = () => {
            const raw = container.querySelector('#veil_set_endpoint')?.value?.trim() || '';
            const curModel = container.querySelector('#veil_set_model')?.value?.trim() || 'gemini-decision-1';
            const curProto = container.querySelector('#veil_set_protocol')?.value || 'auto';
            const hint = container.querySelector('#veil_ep_resolved_hint');
            if (!hint) return;
            const target = resolveActualRequestTarget(raw, curModel, curProto);
            const tag = target.protocol === 'openai_chat' ? 'OpenAI Chat 结构化判别' : 'Gemini Decisions 零输出';
            hint.textContent = target.endpoint ? `实际主请求 [${tag}]：${target.endpoint}` : '请输入有效的 http(s) API 地址';
        };
        container.querySelector('#veil_set_endpoint')?.addEventListener('input', updateEpHint);
        container.querySelector('#veil_set_model')?.addEventListener('input', updateEpHint);
        container.querySelector('#veil_set_protocol')?.addEventListener('change', updateEpHint);

        const filter = container.querySelector('#veil_model_filter');
        const refreshModelOptions = () => {
            const html = buildGroupedPickerHtml(filter.value);
            for (const id of ['veil_pick_main_model', 'veil_pick_critic_model']) {
                const picker = container.querySelector('#' + id);
                picker.innerHTML = html;
                picker.hidden = fetched.length === 0;
            }
            container.querySelector('#veil_model_options').innerHTML = buildDatalist();
            container.querySelector('#veil_model_filter_label').hidden = fetched.length === 0;
            filter.hidden = fetched.length === 0;
        };
        filter.addEventListener('input', refreshModelOptions);
        const onModelSourceChange = () => {
            modelFetchAbort?.abort();
            fetched = [];
            mergedOptionItems = mergeModelOptions(fetched);
            refreshModelOptions();
        };
        for (const id of ['veil_set_endpoint', 'veil_set_keys', 'veil_set_protocol', 'veil_set_proxy']) {
            container.querySelector('#' + id).addEventListener('input', onModelSourceChange);
        }

        container.querySelector('#veil_pick_main_model')?.addEventListener('change', (ev) => {
            const v = ev.target?.value;
            if (v) {
                container.querySelector('#veil_set_model').value = v;
                updateEpHint();
                settingsFormDirty = true;
            }
        });

        container.querySelector('#veil_pick_critic_model')?.addEventListener('change', (ev) => {
            const v = ev.target?.value;
            if (v) {
                container.querySelector('#veil_set_critic_model').value = v;
                settingsFormDirty = true;
            }
        });

        container.querySelector('#veil_fetch_models_btn')?.addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            const { patch, newKey } = collectForm();
            modelFetchAbort?.abort();
            const abortCtrl = new AbortController();
            modelFetchAbort = abortCtrl;
            btn.disabled = true;
            btn.textContent = '拉取中...';
            const pre = container.querySelector('#veil_lab_output');
            setSettingsStatus('正在拉取模型…');
            if (pre) pre.textContent = '正在拉取远端模型列表...';
            settingsFormDirty = true;
            try {
                const res = await controller.fetchAvailableModels({ patch, newKey, signal: abortCtrl.signal });
                if (!btn.isConnected || abortCtrl.signal.aborted) return;
                if (res.ok) {
                    fetched = res.models;
                    mergedOptionItems = mergeModelOptions(fetched);
                    refreshModelOptions();
                    lastLabOutput = `拉取成功（${res.latencyMs}ms · ${res.route}）\n来源：${res.sourceUrl}\n共 ${fetched.length} 个模型，其中 ${res.decisionModels.length} 个识别为决策模型。`;
                    setSettingsStatus(`已拉取 ${fetched.length} 个模型。`);
                } else {
                    lastLabOutput = `拉取模型失败：${res.error || '未知错误'}`;
                    setSettingsStatus(lastLabOutput);
                }
                if (pre) pre.textContent = lastLabOutput;
            } catch {
                if (btn.isConnected && !abortCtrl.signal.aborted) {
                    setSettingsStatus('拉取模型失败，请重试。');
                    if (pre) pre.textContent = lastSettingsStatus;
                }
            } finally {
                if (modelFetchAbort === abortCtrl) {
                    modelFetchAbort = null;
                    btn.disabled = false;
                    btn.textContent = '拉取模型';
                    if (btn.isConnected && abortCtrl.signal.aborted) {
                        setSettingsStatus('已取消拉取模型。');
                        if (pre) pre.textContent = lastSettingsStatus;
                    }
                }
            }
        });

        container.querySelectorAll('[data-preset]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const p = CHANNEL_PRESETS[btn.dataset.preset];
                if (!p) return;
                onModelSourceChange();
                settingsFormDirty = true;
                const epInput = container.querySelector('#veil_set_endpoint');
                if (p.endpoint) epInput.value = p.endpoint;
                else if (p.endpointPlaceholder) epInput.placeholder = p.endpointPlaceholder;
                syncHeadersOrigin();
                if (p.apiProtocol) container.querySelector('#veil_set_protocol').value = p.apiProtocol;
                container.querySelector('#veil_set_proxy').value = p.proxyMode;
                container.querySelector('#veil_set_model').value = p.model;
                container.querySelector('#veil_set_critic_model').value = p.criticModel;
                updateEpHint();
                container.querySelector('#veil_set_timeout').value = p.timeoutMs;
                container.querySelector('#veil_set_critic_timeout').value = p.criticTimeoutMs;
                lastLabOutput = `已填入「${p.label}」推荐参数，核对端点与 Key 后点击“保存配置”。`;
                const pre = container.querySelector('#veil_lab_output');
                if (pre) pre.textContent = lastLabOutput;
            });
        });

        container.querySelector('#veil_clear_key_btn')?.addEventListener('click', async () => {
            const res = await controller.clearAllSecrets();
            lastLabOutput = res?.ok ? '已清除已保存的 API Key。' : `清除失败：${res?.error || '未知错误'}`;
            setSettingsStatus(lastLabOutput);
            refresh(true);
        });

        const scope = modalSession;
        const settingsViewIsCurrent = () => scope === modalSession && activeTab === 'settings';
        const applySettings = async (operation, doneMessage) => {
            if (savingSettings || !settingsViewIsCurrent()) return;
            savingSettings = true;
            try {
                if (await operation() === false || !settingsViewIsCurrent()) return;
                settingsFormDirty = false;
                lastLabOutput = doneMessage;
                setSettingsStatus(doneMessage);
                refresh(true);
            } catch (err) {
                if (settingsViewIsCurrent()) {
                    lastLabOutput = `操作失败：${err?.message || err}`;
                    setSettingsStatus(lastLabOutput);
                    const output = container.querySelector('#veil_lab_output');
                    if (output) output.textContent = lastLabOutput;
                }
            } finally {
                savingSettings = false;
            }
        };
        container.querySelector('#veil_save_settings_btn')?.addEventListener('click', () => {
            const { patch, newKey } = collectForm();
            return applySettings(() => controller.updateSettings(patch, newKey), '配置已保存。');
        });

        container.querySelector('#veil_export_settings_btn')?.addEventListener('click', () => {
            downloadJson(controller.exportSettingsJson(), 'veil-settings.json');
        });
        const settingsFile = container.querySelector('#veil_import_settings_file');
        container.querySelector('#veil_import_settings_btn')?.addEventListener('click', () => settingsFile?.click());
        settingsFile?.addEventListener('change', async () => {
            const file = settingsFile.files?.[0];
            if (!file) return;
            settingsFile.value = '';
            await applySettings(async () => {
                const json = await file.text();
                if (!settingsViewIsCurrent()) return false;
                await controller.importSettingsJson(json);
            }, '配置已导入。');
        });

        container.querySelector('#veil_test_ping')?.addEventListener('click', async () => {
            const form = collectForm();
            const pre = container.querySelector('#veil_lab_output');
            if (pre) pre.textContent = `正在测试主模型 (${form.patch.model})...`;
            const res = await controller.runConnectionProbe(form);
            lastLabOutput = res.ok
                ? `主模型连通成功 (${res.model}) | 延迟 ${res.latencyMs}ms | 通道 ${res.route} | 输入 ${res.usage?.total_input_tokens || 0} tok`
                : `主模型测试失败：${res.error}`;
            if (pre) pre.textContent = lastLabOutput;
        });

        container.querySelector('#veil_test_critic_ping')?.addEventListener('click', async () => {
            const form = collectForm();
            const target = form.patch.criticModel || form.patch.model;
            const pre = container.querySelector('#veil_lab_output');
            if (pre) pre.textContent = `正在测试精审模型 (${target})...`;
            const res = await controller.runConnectionProbe({ ...form, modelOverride: target });
            lastLabOutput = res.ok
                ? `精审模型连通成功 (${res.model}) | 延迟 ${res.latencyMs}ms | 通道 ${res.route} | 输入 ${res.usage?.total_input_tokens || 0} tok`
                : `精审模型测试失败：${res.error}`;
            if (pre) pre.textContent = lastLabOutput;
        });

        container.querySelector('#veil_test_anti_omni')?.addEventListener('click', async () => {
            const form = collectForm();
            const pre = container.querySelector('#veil_lab_output');
            if (pre) pre.textContent = '正在顺序执行 4 项反全知测试，请稍候...';
            const report = await controller.runMiniAntiOmniBenchmark(form);
            lastLabOutput = report;
            if (pre) pre.textContent = lastLabOutput;
        });
    }

    function renderModalHeaderStatus() {
        if (!modalEl) return;
        const state = controller.getState();
        const statusLine = modalEl.querySelector('#veil_modal_status_line');
        if (statusLine) {
            statusLine.textContent = `${state.isDemoSandbox ? '试玩沙盒' : state.settings.enabled ? '运行中' : '未启用'} · ${state.settings.model}${state.settings.criticModel ? ` / ${state.settings.criticModel}` : ''}`;
        }
    }

    function renderModalBody() {
        if (!modalEl || !modalEl.classList.contains('open')) return;
        synchronizeModalScope();
        modalDraftDirty = false;
        renderModalHeaderStatus();

        modalEl.querySelectorAll('.veil-tab').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.tab === activeTab);
        });

        const body = modalEl.querySelector('#veil_tab_content');
        if (!body) return;

        if (activeTab === 'overview') renderOverviewTab(body);
        else if (activeTab === 'epistemic') renderEpistemicTab(body);
        else if (activeTab === 'critic') renderCriticTab(body);
        else if (activeTab === 'worldinfo') renderWorldInfoTab(body);
        else if (activeTab === 'settings') renderSettingsTab(body);
    }

    function synchronizeModalScope() {
        const { ledger, chatId, ledgerLoadState, isDemoSandbox } = controller.getState();
        const changedChat = chatId !== renderedChatId || ledgerLoadState !== renderedLoadState || isDemoSandbox !== renderedDemoState;
        const changed = changedChat || ledger !== renderedLedger;
        if (changed) {
            pendingConfirmAction = '';
            selectedWiEntry = '';
            lastPickedWorld = '';
            wiFilterWorld = '';
            wiSearchKeyword = '';
            if (changedChat || backfillRunning) resetBackfill();
            modalDraftDirty = false;
            renderedLedger = ledger;
            renderedChatId = chatId;
            renderedLoadState = ledgerLoadState;
            renderedDemoState = isDemoSandbox;
        }
        return changed;
    }

    function refresh(force = false) {
        renderDrawer();
        renderWandMenuLabel();
        if (modalEl && modalEl.classList.contains('open')) {
            const scopeChanged = synchronizeModalScope();
            // 用户正在表单里输入，或设置页有未保存改动时，绝不整块重绘覆盖草稿 (P2-04)
            if (!force && ((activeTab === 'settings' && settingsFormDirty) ||
                (!scopeChanged && (isUserEditingInsideModal() || modalDraftDirty)))) {
                renderModalHeaderStatus();
                return;
            }
            renderModalBody();
        }
    }

    return {
        mount,
        unmount,
        openModal,
        closeModal,
        refresh,
    };
}
