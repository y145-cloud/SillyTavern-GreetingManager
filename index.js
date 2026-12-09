/**
 * 开场白管理器 — SillyTavern extension
 *
 * 集中查看、编辑、删除所有角色卡的主开场白 / 备选开场白 / 群聊专用开场白。
 * 写入走 SillyTavern 官方 /api/characters/merge-attributes 接口；
 * 每次保存前在浏览器 IndexedDB 里留一份历史快照，可随时载入回滚。
 *
 * License: MIT
 */

import { getContext } from '../../../extensions.js';

const MODULE = 'greeting-manager';
const VERSION = '1.1.2';

const SNAPSHOT_DB = 'tavern-greeting-manager';
const SNAPSHOT_STORE = 'snapshots';
const SNAPSHOT_PER_CHAR = 20;
const SNAPSHOT_TOTAL = 300;

/** 单栏（手机 / 平板竖屏）布局的断点，与 style.css 保持一致。 */
const MOBILE_QUERY = '(max-width: 720px)';

/** 未保存草稿在 localStorage 里的键前缀；页面被意外刷新后用它恢复。 */
const DRAFT_STORE_KEY = 'gm-draft-v1';

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

let idSeq = 0;
const nextId = () => `${Date.now().toString(36)}${(++idSeq).toString(36)}`;

/**
 * 轻量 DOM 构造器。属性支持 class / dataset / style / 事件 / 布尔属性。
 * @param {string} tag
 * @param {Record<string, any>} [props]
 * @param {...any} children
 * @returns {HTMLElement}
 */
function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') {
            node.className = value;
        } else if (key === 'dataset') {
            Object.assign(node.dataset, value);
        } else if (key === 'style') {
            node.style.cssText = value;
        } else if (key === 'value') {
            node.value = value;
        } else if (key === 'checked') {
            node.checked = Boolean(value);
        } else if (key.startsWith('on') && typeof value === 'function') {
            node.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (value === true) {
            node.setAttribute(key, '');
        } else {
            node.setAttribute(key, String(value));
        }
    }
    for (const child of children.flat()) {
        if (child === null || child === undefined || child === false) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
}

const icon = (name, extra = '') => h('i', { class: `fa-solid ${name}${extra ? ` ${extra}` : ''}` });

function iconButton(name, title, handler, extraClass = '') {
    return h('button', {
        class: `gm-icon-btn ${extraClass}`.trim(),
        type: 'button',
        title,
        'aria-label': title,
        onclick: handler,
    }, icon(name));
}

function actionButton(name, title, action, options = {}) {
    const props = {
        class: `gm-icon-btn gm-icon-sm${options.danger ? ' is-danger' : ''}`,
        type: 'button',
        title,
        'aria-label': title,
        'data-act': action,
    };
    if (options.disabled) props.disabled = true;
    return h('button', props, icon(name));
}

const charCount = (value) => Array.from(String(value ?? '')).length;

function truncate(value, max) {
    const chars = Array.from(String(value ?? ''));
    return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function debounce(fn, ms) {
    let timer = null;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), ms);
    };
}

function formatTime(ts) {
    try {
        return new Date(ts).toLocaleString(undefined, {
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
        });
    } catch {
        return String(ts);
    }
}

function stamp() {
    return new Date().toISOString().slice(0, 10);
}

function safeFileName(name) {
    return String(name || 'character').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'character';
}

function toast(message, type = 'info') {
    try {
        if (globalThis.toastr && typeof globalThis.toastr[type] === 'function') {
            globalThis.toastr[type](message, '开场白管理器', { timeOut: 3000, preventDuplicates: true });
            return;
        }
    } catch {
        /* ignore */
    }
    console.log(`[GreetingManager] ${type}: ${message}`);
}

const onceShown = new Set();
function toastOnce(key, message, type = 'info') {
    if (onceShown.has(key)) return;
    onceShown.add(key);
    toast(message, type);
}

function isMobile() {
    try {
        return window.matchMedia(MOBILE_QUERY).matches;
    } catch {
        return window.innerWidth <= 720;
    }
}

/** 手机单栏布局：列表 / 详情 两个视图切换。 */
function setDetail(on) {
    state.ui.shell?.classList.toggle('is-detail', Boolean(on));
}

function waitForElement(selector, timeout = 60000) {
    return new Promise((resolve) => {
        const existing = document.querySelector(selector);
        if (existing) {
            resolve(existing);
            return;
        }
        const started = Date.now();
        const timer = setInterval(() => {
            const element = document.querySelector(selector);
            if (element) {
                clearInterval(timer);
                resolve(element);
            } else if (Date.now() - started > timeout) {
                clearInterval(timer);
                resolve(null);
            }
        }, 250);
    });
}

/* ------------------------------------------------------------------ */
/* SillyTavern 数据访问                                                */
/* ------------------------------------------------------------------ */

const dataOf = (card) => (card && typeof card.data === 'object' && card.data ? card.data : {});
const firstOf = (card) => {
    const data = dataOf(card);
    if (typeof data.first_mes === 'string') return data.first_mes;
    return typeof card?.first_mes === 'string' ? card.first_mes : '';
};
const altsOf = (card) => {
    const list = dataOf(card).alternate_greetings;
    return Array.isArray(list) ? list.map((item) => String(item ?? '')) : [];
};
const gogOf = (card) => {
    const list = dataOf(card).group_only_greetings;
    return Array.isArray(list) ? list.map((item) => String(item ?? '')) : [];
};
const hasGogField = (card) => Object.prototype.hasOwnProperty.call(dataOf(card), 'group_only_greetings');

async function api(url, body = {}) {
    const context = getContext();
    return fetch(url, {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify(body ?? {}),
    });
}

async function apiJson(url, body = {}) {
    const response = await api(url, body);
    if (!response.ok) throw new Error(await apiErrorText(response));
    return response.json();
}

async function apiErrorText(response) {
    try {
        const payload = await response.json();
        if (typeof payload === 'string') return payload;
        return payload?.error || payload?.message || `HTTP ${response.status}`;
    } catch {
        return `HTTP ${response.status}`;
    }
}

async function fetchCharacterCard(avatar) {
    return apiJson('/api/characters/get', { avatar_url: avatar });
}

function thumbnailUrl(avatar) {
    try {
        const context = getContext();
        if (typeof context.getThumbnailUrl === 'function') {
            return context.getThumbnailUrl('avatar', avatar);
        }
    } catch {
        /* ignore */
    }
    return `/characters/${encodeURIComponent(avatar)}`;
}

function draftKey(draft) {
    return JSON.stringify([
        draft.first_mes,
        draft.alts.map((item) => item.text),
        draft.gog.map((item) => item.text),
    ]);
}

function cardKey(card) {
    return JSON.stringify([firstOf(card), altsOf(card), gogOf(card)]);
}

function draftSnapshot(draft) {
    return {
        first_mes: draft.first_mes,
        alts: draft.alts.map((item) => item.text),
        gog: draft.gog.map((item) => item.text),
        hasGog: draft.hasGog,
        wasV1: draft.wasV1,
    };
}

function cardSnapshot(card) {
    return {
        first_mes: firstOf(card),
        alts: altsOf(card),
        gog: gogOf(card),
        hasGog: hasGogField(card),
        wasV1: !(card && card.data),
    };
}

/* ------------------------------------------------------------------ */
/* 未保存草稿的本地备份（防止页面被 WebView 刷新后丢失删除/编辑）      */
/* ------------------------------------------------------------------ */

function draftStorageKey(avatar) {
    return `${DRAFT_STORE_KEY}:${avatar}`;
}

function persistDraftNow() {
    const draft = state.draft;
    if (!draft) return;
    try {
        if (!state.dirty) {
            localStorage.removeItem(draftStorageKey(draft.avatar));
            return;
        }
        localStorage.setItem(draftStorageKey(draft.avatar), JSON.stringify({
            avatar: draft.avatar,
            baselineKey: state.baselineKey,
            first_mes: draft.first_mes,
            alts: draft.alts.map((item) => item.text),
            gog: draft.gog.map((item) => item.text),
            hasGog: draft.hasGog,
            wasV1: draft.wasV1,
            savedAt: Date.now(),
        }));
    } catch (error) {
        console.debug('[GreetingManager] 本地草稿保存失败', error);
    }
}

const persistDraftDebounced = debounce(persistDraftNow, 400);

function loadPersistedDraft(avatar) {
    try {
        const raw = localStorage.getItem(draftStorageKey(avatar));
        if (!raw) return null;
        const data = JSON.parse(raw);
        if (!data || data.avatar !== avatar) return null;
        return data;
    } catch {
        return null;
    }
}

function clearPersistedDraft(avatar) {
    try {
        if (avatar) localStorage.removeItem(draftStorageKey(avatar));
    } catch {
        /* ignore */
    }
}

/** 打开某张角色卡时，如果本地留有同一基线的未保存草稿，就恢复它。 */
function restorePersistedDraft() {
    const draft = state.draft;
    if (!draft) return false;
    const saved = loadPersistedDraft(draft.avatar);
    if (!saved) return false;
    // 磁盘上的卡在此期间被改过就别恢复，避免覆盖别人的修改。
    if (saved.baselineKey !== state.baselineKey) {
        clearPersistedDraft(draft.avatar);
        return false;
    }
    const restored = {
        first_mes: String(saved.first_mes ?? ''),
        alts: Array.isArray(saved.alts)
            ? saved.alts.map((text) => ({ id: nextId(), text }))
            : draft.alts,
        gog: Array.isArray(saved.gog)
            ? saved.gog.map((text) => ({ id: nextId(), text }))
            : draft.gog,
        hasGog: typeof saved.hasGog === 'boolean' ? saved.hasGog : draft.hasGog,
        wasV1: typeof saved.wasV1 === 'boolean' ? saved.wasV1 : draft.wasV1,
    };
    if (draftKey({ ...draft, ...restored }) === state.baselineKey) {
        clearPersistedDraft(draft.avatar);
        return false;
    }
    Object.assign(draft, restored);
    refreshDirty();
    return true;
}

function normalizeEntry(card) {
    const name = String(card?.name ?? card?.avatar ?? '未命名');
    const avatar = String(card?.avatar ?? '');
    const firstMes = firstOf(card);
    return {
        avatar,
        name,
        firstMes,
        altCount: altsOf(card).length,
        gogCount: gogOf(card).length,
        dateAdded: String(card?.date_added ?? card?.create_date ?? ''),
        card,
    };
}

/* ------------------------------------------------------------------ */
/* 状态                                                                */
/* ------------------------------------------------------------------ */

const state = {
    chars: [],
    selected: null,
    draft: null,
    baseline: null,
    baselineKey: '',
    loadedCard: null,
    dirty: false,
    busy: false,
    filter: '',
    greetFilter: '',
    sort: 'count',
    onlyWithGreetings: false,
    markDuplicates: false,
    shallow: false,
    enriching: false,
    enrichDone: 0,
    enrichTotal: 0,
    enrichToken: 0,
    ui: {
        modal: null,
        charList: null,
        charSearch: null,
        main: null,
        savebar: null,
        dialog: null,
        dialogOpen: false,
        dialogClose: null,
        history: null,
        historyOpen: false,
    },
};

let selectionToken = 0;

function settings() {
    const context = getContext();
    context.extensionSettings[MODULE] = context.extensionSettings[MODULE] || {};
    return context.extensionSettings[MODULE];
}

function persistSettings() {
    const store = settings();
    store.sort = state.sort;
    store.onlyWithGreetings = state.onlyWithGreetings;
    store.markDuplicates = state.markDuplicates;
    store.lastAvatar = state.selected || store.lastAvatar || null;
    try {
        getContext().saveSettingsDebounced?.();
    } catch {
        /* ignore */
    }
}

/* ------------------------------------------------------------------ */
/* 初始化                                                              */
/* ------------------------------------------------------------------ */

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
    init();
}

async function init() {
    try {
        const store = settings();
        state.sort = store.sort || 'count';
        state.onlyWithGreetings = Boolean(store.onlyWithGreetings);
        state.markDuplicates = Boolean(store.markDuplicates);

        // 手机端（TauriTavern 等）用系统返回键而不是 Esc：打开管理器时压一条历史记录，
        // 返回键先回到角色列表，再关掉管理器。
        window.addEventListener('popstate', onPopState);

        // 有未保存修改时，刷新/关闭页面前尽量拦一下；同时把草稿立刻写进 localStorage，
        // 这样即使 TauriTavern 真的把页面重载了，下次打开也能把删除/编辑恢复回来。
        window.addEventListener('beforeunload', (event) => {
            persistDraftNow();
            if (!state.dirty) return undefined;
            event.preventDefault();
            event.returnValue = '';
            return '';
        });
        window.addEventListener('pagehide', () => persistDraftNow());
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') persistDraftNow();
        });

        const container = await waitForElement('#extensions_settings2', 90000);
        if (!container) {
            console.warn('[GreetingManager] 未找到扩展设置容器 #extensions_settings2，扩展未挂载。');
            return;
        }
        container.append(buildSettingsBlock());
        console.info(`[GreetingManager] v${VERSION} 已加载`);
    } catch (error) {
        console.error('[GreetingManager] 初始化失败', error);
    }
}

function buildSettingsBlock() {
    return h('div', { class: 'gm-settings', id: 'gm_settings_block' },
        h('div', { class: 'gm-settings-text' },
            h('div', { class: 'gm-settings-title' },
                icon('fa-comment-dots'),
                h('span', {}, '开场白管理器'),
                h('span', { class: 'gm-version' }, `v${VERSION}`),
            ),
            h('div', { class: 'gm-settings-desc' },
                '集中查看、编辑、删除所有角色卡的主开场白与备选开场白；保存前自动留快照。',
            ),
            h('div', { class: 'gm-settings-stat', id: 'gm_settings_stat' }, '打开后可查看全部角色卡的开场白'),
        ),
        h('div', { class: 'gm-settings-actions' },
            h('button', {
                class: 'menu_button gm-open-btn',
                id: 'gm_open_btn',
                type: 'button',
                onclick: () => openManager(),
            }, icon('fa-list'), h('span', {}, ' 打开管理器')),
            h('button', {
                class: 'menu_button gm-open-btn gm-open-last',
                id: 'gm_open_last_btn',
                type: 'button',
                title: '直接打开上次查看的角色',
                onclick: () => openManager(settings().lastAvatar),
            }, icon('fa-clock-rotate-left')),
        ),
    );
}

/* ------------------------------------------------------------------ */
/* 弹窗骨架                                                            */
/* ------------------------------------------------------------------ */

function ensureModal() {
    if (state.ui.modal) return;

    const main = h('main', { class: 'gm-main', id: 'gm_main' });

    const charSearch = h('input', {
        class: 'gm-input gm-side-search-input',
        type: 'search',
        placeholder: '搜索角色名…',
        'aria-label': '搜索角色',
        oninput: debounce(() => {
            state.filter = charSearch.value;
            renderCharList();
        }, 120),
    });
    state.ui.charSearch = charSearch;

    const sortSelect = h('select', {
        class: 'gm-select',
        'aria-label': '排序方式',
        onchange: (event) => {
            state.sort = event.target.value;
            persistSettings();
            sortChars();
            renderCharList();
        },
    },
    h('option', { value: 'count' }, '按备选数量'),
    h('option', { value: 'name' }, '按名称'),
    h('option', { value: 'date' }, '按添加时间'),
    );
    sortSelect.value = state.sort;

    const onlyCheckbox = h('input', {
        type: 'checkbox',
        checked: state.onlyWithGreetings,
        onchange: (event) => {
            state.onlyWithGreetings = event.target.checked;
            persistSettings();
            renderCharList();
        },
    });

    const charList = h('div', { class: 'gm-char-list', id: 'gm_char_list', role: 'list' });
    state.ui.charList = charList;

    const savebar = h('div', { class: 'gm-savebar', id: 'gm_savebar', hidden: true },
        h('div', { class: 'gm-savebar-info' },
            h('span', { class: 'gm-dot' }),
            h('span', { class: 'gm-savebar-text' }, '所有修改均已保存'),
        ),
        h('div', { class: 'gm-savebar-actions' },
            h('button', {
                class: 'gm-btn', id: 'gm_revert_btn', type: 'button',
                onclick: () => revertDraft(),
            }, icon('fa-rotate-left'), ' 撤销修改'),
            h('button', {
                class: 'gm-btn gm-primary', id: 'gm_save_btn', type: 'button',
                onclick: () => saveDraft(),
            }, icon('fa-floppy-disk'), ' 保存到角色卡'),
        ),
    );
    state.ui.savebar = savebar;

    const shell = h('div', { class: 'gm-shell', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'gm_title' },
        h('header', { class: 'gm-head' },
            h('div', { class: 'gm-head-title' },
                icon('fa-comment-dots'),
                h('span', { id: 'gm_title' }, '开场白管理器'),
                h('span', { class: 'gm-badge', id: 'gm_stats' }, ''),
            ),
            h('div', { class: 'gm-head-actions' },
                iconButton('fa-file-export', '导出全部角色的开场白', () => exportAll()),
                iconButton('fa-rotate', '重新读取角色卡列表', () => refreshAll()),
                iconButton('fa-xmark', '关闭 (Esc)', () => closeManager()),
            ),
        ),
        h('div', { class: 'gm-body' },
            h('aside', { class: 'gm-side' },
                h('div', { class: 'gm-side-search' }, icon('fa-magnifying-glass'), charSearch),
                h('div', { class: 'gm-side-tools' },
                    sortSelect,
                    h('label', { class: 'gm-check' }, onlyCheckbox, h('span', {}, '仅有开场白')),
                ),
                charList,
            ),
            main,
        ),
        savebar,
    );
    state.ui.main = main;
    state.ui.shell = shell;

    const dialog = h('div', { class: 'gm-overlay gm-dialog-overlay', id: 'gm_dialog', hidden: true },
        h('div', { class: 'gm-dialog', role: 'dialog', 'aria-modal': 'true' }),
    );
    const history = h('div', { class: 'gm-overlay gm-history-overlay', id: 'gm_history', hidden: true },
        h('div', { class: 'gm-dialog gm-history', role: 'dialog', 'aria-modal': 'true' }),
    );
    state.ui.dialog = dialog;
    state.ui.history = history;

    const backdrop = h('div', { class: 'gm-backdrop', onclick: () => closeManager() });

    const root = h('div', { class: 'gm-modal', id: 'gm_modal', hidden: true },
        backdrop, shell, dialog, history,
    );
    document.body.append(root);
    state.ui.modal = root;

    // 手机上滑动列表/文本框时，别让手势冒泡到 ST 页面或 WebView 的“下拉刷新”。
    root.addEventListener('touchmove', (event) => {
        event.stopPropagation();
    }, { passive: true });

    history.addEventListener('click', (event) => {
        if (event.target === history) closeHistory();
    });

    document.addEventListener('keydown', onGlobalKeydown);

    state.ui.main.addEventListener('click', (event) => {
        onMainClick(event).catch((error) => console.error('[GreetingManager] 操作失败', error));
    });
    state.ui.main.addEventListener('input', (event) => { onMainInput(event); });
    state.ui.charList.addEventListener('click', (event) => {
        const row = event.target.closest('.gm-char');
        if (row) selectCharacter(row.dataset.avatar);
    });
}

/* ------------------------------------------------------------------ */
/* 打开 / 关闭 / 刷新                                                  */
/* ------------------------------------------------------------------ */

async function openManager(avatar) {
    ensureModal();
    if (!state.ui.modal.hidden) {
        state.ui.charSearch?.focus();
        return;
    }
    state.ui.modal.hidden = false;
    state.ui.modal.classList.add('gm-open');
    document.body.classList.add('gm-modal-open');
    document.documentElement.classList.add('gm-modal-open');
    // 手机返回键支持：管理器本身压一条历史记录。
    if (!history.state || !history.state.gmManager) {
        try {
            history.pushState({ gmManager: true }, '');
        } catch (error) {
            console.debug('[GreetingManager] pushState 不可用', error);
        }
    }
    setDetail(false);
    await refreshAll();

    const wanted = avatar || settings().lastAvatar;
    const target = state.chars.find((item) => item.avatar === wanted) || state.chars[0];
    // 手机上先停在角色列表；只有明确指定角色（例如「打开上次」）时才直接进详情。
    if (!target || (isMobile() && !avatar)) {
        state.ui.main.replaceChildren(emptyMain());
        state.ui.savebar.hidden = true;
        setTimeout(() => state.ui.charSearch?.focus(), 50);
        return;
    }
    await selectCharacter(target.avatar, { force: true });
    setDetail(true);
    setTimeout(() => state.ui.charSearch?.focus(), 50);
}

async function closeManager() {
    if (state.ui.dialogOpen) {
        state.ui.dialogClose?.(null);
        return;
    }
    if (state.dirty) {
        const choice = await showDialog({
            title: '有未保存的修改',
            body: '关闭管理器前要保存这些修改吗？',
            buttons: [
                { label: '保存并关闭', value: 'save', kind: 'primary' },
                { label: '放弃修改', value: 'discard', kind: 'danger' },
                { label: '取消', value: 'cancel' },
            ],
        });
        if (choice === 'save') {
            const saved = await saveDraft();
            if (!saved) return;
        } else if (choice !== 'discard') {
            return;
        } else {
            clearPersistedDraft(state.draft?.avatar);
        }
    }
    state.ui.modal.hidden = true;
    state.ui.modal.classList.remove('gm-open');
    document.body.classList.remove('gm-modal-open');
    document.documentElement.classList.remove('gm-modal-open');
    setDetail(false);
    state.enrichToken += 1;
    state.enriching = false;
    clearDraft();
    state.selected = null;
    // 关掉自己压进去的那条历史记录；返回键关闭时 history.state 已经没有它了。
    if (history.state && history.state.gmManager) {
        try {
            history.back();
        } catch (error) {
            console.debug('[GreetingManager] history.back 不可用', error);
        }
    }
    return true;
}

function onPopState() {
    const modal = state.ui.modal;
    if (!modal || modal.hidden) return;
    if (state.ui.dialogOpen) {
        state.ui.dialogClose?.(null);
        restoreHistoryGuard();
        return;
    }
    if (state.ui.shell?.classList.contains('is-detail') && isMobile()) {
        setDetail(false);
        restoreHistoryGuard();
        return;
    }
    closeManager().then((closed) => {
        if (!closed) restoreHistoryGuard();
    });
}

function restoreHistoryGuard() {
    if (!history.state || !history.state.gmManager) {
        try {
            history.pushState({ gmManager: true }, '');
        } catch (error) {
            console.debug('[GreetingManager] pushState 不可用', error);
        }
    }
}

function clearDraft() {
    state.draft = null;
    state.baseline = null;
    state.baselineKey = '';
    state.loadedCard = null;
    state.dirty = false;
}

async function refreshAll() {
    if (!state.ui.modal) return;
    state.ui.charList.replaceChildren(loadingNote('读取角色卡…'));
    try {
        await loadCharacters();
    } catch (error) {
        console.error('[GreetingManager] 读取角色卡失败', error);
        toast(`读取角色卡失败：${error.message}`, 'error');
    }
    renderCharList();
    updateStats();
    if (state.selected && !state.chars.some((item) => item.avatar === state.selected)) {
        clearDraft();
        state.ui.main.replaceChildren(emptyMain());
        refreshDirty();
    }
}

async function loadCharacters() {
    const context = getContext();
    let list = Array.isArray(context.characters) ? context.characters.slice() : [];

    const looksShallow = list.length > 0 && !list.some((item) => item && item.data);
    if (!list.length || looksShallow) {
        try {
            const full = await apiJson('/api/characters/all', {});
            if (Array.isArray(full) && full.length) list = full;
        } catch (error) {
            console.warn('[GreetingManager] /api/characters/all 回退失败', error);
        }
    }

    state.chars = list
        .filter((item) => item && item.avatar && item.name)
        .map((item) => normalizeEntry(item));
    state.shallow = state.chars.some((item) => item.card && item.card.shallow === true);
    sortChars();
    if (state.shallow) startEnrichment();
}

/**
 * 酒馆开启「懒加载角色列表」时，/api/characters/all 只返回浅数据，
 * 不含开场白。这里在后台用有限并发逐张读取完整角色卡，补齐列表信息。
 */
async function startEnrichment() {
    const token = ++state.enrichToken;
    const targets = state.chars
        .filter((item) => item.card && item.card.shallow === true)
        .map((item) => item.avatar);
    if (!targets.length) {
        state.enriching = false;
        return;
    }

    state.enriching = true;
    state.enrichDone = 0;
    state.enrichTotal = targets.length;
    updateStats();

    const queue = targets.slice();
    const worker = async () => {
        while (queue.length) {
            if (token !== state.enrichToken) return;
            const avatar = queue.shift();
            try {
                const card = await fetchCharacterCard(avatar);
                if (token !== state.enrichToken) return;
                updateEntry(card);
            } catch (error) {
                console.warn('[GreetingManager] 读取开场白数据失败', avatar, error);
            } finally {
                state.enrichDone += 1;
            }
        }
    };

    const workers = [];
    for (let i = 0; i < Math.min(5, targets.length); i++) workers.push(worker());
    await Promise.all(workers);

    if (token !== state.enrichToken) return;
    state.enriching = false;
    sortChars();
    renderCharList();
    updateStats();
}

const scheduleListRefresh = debounce(() => {
    renderCharList();
    updateStats();
}, 180);

function sortChars() {
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    if (state.sort === 'name') {
        state.chars.sort((a, b) => collator.compare(a.name, b.name));
    } else if (state.sort === 'date') {
        state.chars.sort((a, b) => String(b.dateAdded).localeCompare(String(a.dateAdded)));
    } else {
        state.chars.sort((a, b) => (b.altCount - a.altCount) || collator.compare(a.name, b.name));
    }
}

function updateEntry(card, { resort = false } = {}) {
    const entry = normalizeEntry(card);
    const index = state.chars.findIndex((item) => item.avatar === entry.avatar);
    if (index >= 0) state.chars[index] = entry;
    else state.chars.push(entry);
    if (resort) sortChars();
    scheduleListRefresh();
    return entry;
}

function patchList(card) {
    updateEntry(card, { resort: true });
}

function updateStats() {
    const totalAlts = state.chars.reduce((sum, item) => sum + item.altCount, 0);
    const totalFirst = state.chars.filter((item) => item.firstMes.trim()).length;
    const progress = state.enriching ? ` · 读取中 ${state.enrichDone}/${state.enrichTotal}` : '';
    const modalStat = document.getElementById('gm_stats');
    if (modalStat) {
        modalStat.textContent = `${state.chars.length} 张卡 · ${totalAlts} 条备选 · ${totalFirst} 条主开场白${progress}`;
    }
    const settingsStat = document.getElementById('gm_settings_stat');
    if (settingsStat && state.chars.length) {
        settingsStat.textContent = state.enriching
            ? `${state.chars.length} 张角色卡 · 正在读取开场白 ${state.enrichDone}/${state.enrichTotal}…`
            : `${state.chars.length} 张角色卡 · ${totalAlts} 条备选开场白`;
    }
}

/* ------------------------------------------------------------------ */
/* 角色列表                                                            */
/* ------------------------------------------------------------------ */

function filteredChars() {
    const query = state.filter.trim().toLowerCase();
    return state.chars.filter((item) => {
        if (state.onlyWithGreetings && !(item.altCount > 0 || item.firstMes.trim())) return false;
        if (!query) return true;
        return item.name.toLowerCase().includes(query) || item.avatar.toLowerCase().includes(query);
    });
}

function renderCharList() {
    const host = state.ui.charList;
    if (!host) return;
    const scrollTop = host.scrollTop;
    host.replaceChildren();

    const items = filteredChars();
    if (!items.length) {
        host.append(emptyNote(state.chars.length ? '没有匹配的角色' : '还没有角色卡'));
        host.scrollTop = scrollTop;
        return;
    }

    for (const item of items) {
        const active = item.avatar === state.selected;
        const row = h('button', {
            class: `gm-char${active ? ' is-active' : ''}`,
            type: 'button',
            role: 'listitem',
            dataset: { avatar: item.avatar },
            title: item.name,
            onclick: () => selectCharacter(item.avatar),
        },
        h('img', {
            class: 'gm-char-avatar',
            src: thumbnailUrl(item.avatar),
            alt: '',
            loading: 'lazy',
            onerror: (event) => {
                const image = event.target;
                image.onerror = null;
                image.src = '/img/ai4.png';
            },
        }),
        h('span', { class: 'gm-char-main' },
            h('span', { class: 'gm-char-name' }, item.name),
            h('span', { class: 'gm-char-sub' },
                item.card && item.card.shallow
                    ? '读取开场白中…'
                    : `${item.altCount} 备选${item.firstMes.trim() ? ` · 主 ${charCount(item.firstMes)} 字` : ' · 无主开场'}`,
            ),
        ),
        item.altCount > 0 && !(item.card && item.card.shallow) ? h('span', { class: 'gm-char-chip' }, item.altCount) : null,
        );
        host.append(row);
    }
    host.scrollTop = scrollTop;
}

/* ------------------------------------------------------------------ */
/* 选中角色 / 草稿                                                     */
/* ------------------------------------------------------------------ */

async function selectCharacter(avatar, options = {}) {
    if (!avatar) return;
    if (!options.force && state.selected === avatar) return;

    if (state.dirty && !options.force) {
        const choice = await showDialog({
            title: '有未保存的修改',
            body: '切换角色会丢弃这些修改。要先保存吗？',
            buttons: [
                { label: '保存并切换', value: 'save', kind: 'primary' },
                { label: '放弃修改', value: 'discard', kind: 'danger' },
                { label: '取消', value: 'cancel' },
            ],
        });
        if (choice === 'save') {
            const saved = await saveDraft();
            if (!saved) return;
        } else if (choice !== 'discard') {
            return;
        } else {
            clearPersistedDraft(state.draft?.avatar);
        }
    }

    const token = ++selectionToken;
    state.selected = avatar;
    persistSettings();
    renderCharList();
    showMainLoading();

    try {
        let card = null;
        try {
            card = await fetchCharacterCard(avatar);
        } catch (error) {
            const cached = state.chars.find((item) => item.avatar === avatar)?.card;
            if (cached && cached.data) card = cached;
            else throw error;
        }
        if (token !== selectionToken) return;
        resetDraft(card);
        updateEntry(card);
        // 页面被意外刷新过的话，把删除/编辑恢复回来，避免白删。
        if (restorePersistedDraft()) {
            toast('已恢复上次未保存的修改（本地备份）', 'info');
        }
        renderMain();
        if (isMobile()) setDetail(true);
    } catch (error) {
        if (token !== selectionToken) return;
        console.error('[GreetingManager] 读取角色卡失败', error);
        showMainError(error);
    }
}

function resetDraft(card) {
    const draft = {
        avatar: card.avatar,
        name: String(card.name ?? card.avatar),
        first_mes: firstOf(card),
        alts: altsOf(card).map((text) => ({ id: nextId(), text })),
        gog: gogOf(card).map((text) => ({ id: nextId(), text })),
        hasGog: hasGogField(card),
        wasV1: !(card && card.data),
    };
    state.loadedCard = card;
    state.draft = draft;
    state.baseline = draftSnapshot(draft);
    state.baselineKey = draftKey(draft);
    state.dirty = false;
}

async function revertDraft() {
    if (!state.draft || !state.baseline) return;
    if (!state.dirty) {
        toast('当前没有未保存的修改');
        return;
    }
    const ok = await showDialog({
        title: '撤销所有未保存的修改？',
        body: '「主开场白」「备选开场白」「群聊专用开场白」都会回到打开时的状态。已保存到角色卡的内容不受影响。',
        buttons: [
            { label: '撤销修改', value: true, kind: 'danger' },
            { label: '取消', value: false },
        ],
    });
    if (!ok) return;

    const baseline = state.baseline;
    state.draft.first_mes = baseline.first_mes;
    state.draft.alts = baseline.alts.map((text) => ({ id: nextId(), text }));
    state.draft.gog = baseline.gog.map((text) => ({ id: nextId(), text }));
    state.draft.hasGog = baseline.hasGog;
    state.draft.wasV1 = baseline.wasV1;
    renderMain();
    toast('已撤销未保存的修改');
}

function refreshDirty() {
    const dirty = Boolean(state.draft) && draftKey(state.draft) !== state.baselineKey;
    state.dirty = dirty;
    if (state.draft) {
        if (dirty) persistDraftDebounced();
        else clearPersistedDraft(state.draft.avatar);
    }

    const bar = state.ui.savebar;
    if (!bar) return;
    bar.hidden = !state.draft;
    bar.classList.toggle('is-dirty', dirty);
    const label = bar.querySelector('.gm-savebar-text');
    if (label) label.textContent = dirty ? '有未保存的修改' : '所有修改均已保存';
    const saveButton = bar.querySelector('#gm_save_btn');
    if (saveButton) saveButton.disabled = state.busy || !dirty;
    const revertButton = bar.querySelector('#gm_revert_btn');
    if (revertButton) revertButton.disabled = state.busy || !dirty;
}

function markDirty() {
    refreshDirty();
}

function setBusy(value) {
    state.busy = value;
    state.ui.modal?.classList.toggle('is-busy', value);
    refreshDirty();
}

/* ------------------------------------------------------------------ */
/* 主区域渲染                                                          */
/* ------------------------------------------------------------------ */

function renderMain() {
    const main = state.ui.main;
    if (!main) return;
    const previousScroll = main.querySelector('.gm-scroll')?.scrollTop ?? 0;
    main.replaceChildren();

    const draft = state.draft;
    if (!draft) {
        main.append(emptyMain());
        refreshDirty();
        return;
    }

    const scroll = h('div', { class: 'gm-scroll' },
        renderFirstSection(draft),
        renderAltSection(draft),
        renderGogSection(draft),
        h('div', { class: 'gm-tip' },
            icon('fa-circle-info'),
            h('span', {}, '修改只会在点击「保存到角色卡」后写回角色卡文件。保存后需要在酒馆里刷新角色，或新建聊天才能看到新开场白。'),
        ),
    );

    main.append(renderCharHeader(draft), scroll);
    renderGreetingList('alt');
    renderGreetingList('gog');
    updateCounts();
    refreshDirty();
    scroll.scrollTop = previousScroll;
}

function renderCharHeader(draft) {
    return h('div', { class: 'gm-char-header' },
        h('button', {
            class: 'gm-btn gm-back-btn', type: 'button', 'aria-label': '返回角色列表', title: '返回角色列表',
            onclick: () => setDetail(false),
        }, icon('fa-arrow-left')),
        h('img', {
            class: 'gm-char-big-avatar',
            src: thumbnailUrl(draft.avatar),
            alt: '',
            onerror: (event) => {
                const image = event.target;
                image.onerror = null;
                image.src = '/img/ai4.png';
            },
        }),
        h('div', { class: 'gm-char-ident' },
            h('h2', { class: 'gm-char-title' }, draft.name),
            h('div', { class: 'gm-char-subtitle', dataset: { role: 'subtitle' } }, subtitleText(draft)),
        ),
        h('div', { class: 'gm-char-actions' },
            h('button', { class: 'gm-btn', type: 'button', onclick: () => openHistory() },
                icon('fa-clock-rotate-left'), ' 历史快照'),
            h('button', { class: 'gm-btn', type: 'button', onclick: () => exportCurrent() },
                icon('fa-file-export'), ' 导出'),
            h('button', { class: 'gm-btn', type: 'button', title: '从磁盘重新读取这张角色卡（会丢弃未保存的修改）', onclick: () => reloadCharacter() },
                icon('fa-rotate'), ' 重新读取'),
        ),
    );
}

function subtitleText(draft) {
    const parts = [
        `${draft.alts.length} 条备选开场白`,
        `主开场白 ${charCount(draft.first_mes)} 字`,
    ];
    if (draft.hasGog || draft.gog.length) parts.push(`${draft.gog.length} 条群聊开场白`);
    return parts.join(' · ');
}

function updateCounts() {
    const draft = state.draft;
    const main = state.ui.main;
    if (!draft || !main) return;
    const setRole = (role, value) => {
        const node = main.querySelector(`[data-role="${role}"]`);
        if (node) node.textContent = String(value);
    };
    setRole('alt-count', draft.alts.length);
    setRole('gog-count', draft.gog.length);
    const subtitle = main.querySelector('[data-role="subtitle"]');
    if (subtitle) subtitle.textContent = subtitleText(draft);
}

function renderFirstSection(draft) {
    const preview = h('div', { class: 'gm-text gm-first-preview', dir: 'auto' }, draft.first_mes || '(空)');
    const textarea = h('textarea', {
        class: 'gm-textarea gm-first-input',
        rows: 6,
        spellcheck: false,
        placeholder: '主开场白（first_mes）…',
    });
    textarea.value = draft.first_mes;

    const counter = h('span', { class: 'gm-muted', dataset: { role: 'first-count' } }, `${charCount(draft.first_mes)} 字`);
    const toggle = h('button', { class: 'gm-link', type: 'button' }, '编辑');
    const editor = h('div', { class: 'gm-editor' }, preview, textarea);

    const warn = h('div', {
        class: 'gm-warn',
        hidden: Boolean(draft.first_mes.trim()),
    }, icon('fa-triangle-exclamation'), h('span', {}, ' 主开场白为空，新建对话时可能没有开场内容。'));

    toggle.addEventListener('click', () => {
        const editing = editor.classList.toggle('is-editing');
        toggle.textContent = editing ? '收起' : '编辑';
        if (editing) {
            textarea.focus();
            textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        }
    });
    preview.addEventListener('click', () => {
        if (!editor.classList.contains('is-editing')) toggle.click();
    });
    textarea.addEventListener('input', () => {
        draft.first_mes = textarea.value;
        preview.textContent = textarea.value || '(空)';
        counter.textContent = `${charCount(textarea.value)} 字`;
        warn.hidden = Boolean(textarea.value.trim());
        updateCounts();
        markDirty();
    });

    return h('section', { class: 'gm-card' },
        h('div', { class: 'gm-card-head' },
            h('h3', {}, icon('fa-quote-left'), ' 主开场白'),
            counter,
        ),
        editor,
        warn,
    );
}

function renderAltSection(draft) {
    const search = h('input', {
        class: 'gm-input gm-search-input',
        type: 'search',
        placeholder: '筛选内容…',
        'aria-label': '筛选备选开场白',
        value: state.greetFilter,
    });
    search.addEventListener('input', debounce(() => {
        state.greetFilter = search.value;
        renderGreetingList('alt');
    }, 120));

    const duplicateCheckbox = h('input', {
        type: 'checkbox',
        checked: state.markDuplicates,
        onchange: (event) => {
            state.markDuplicates = event.target.checked;
            persistSettings();
            renderGreetingList('alt');
        },
    });

    return h('section', { class: 'gm-card' },
        h('div', { class: 'gm-card-head' },
            h('h3', {}, icon('fa-layer-group'), ' 备选开场白',
                h('span', { class: 'gm-pill', dataset: { role: 'alt-count' } }, draft.alts.length)),
            h('div', { class: 'gm-card-tools' },
                h('div', { class: 'gm-search-sm' }, icon('fa-magnifying-glass'), search),
                h('label', { class: 'gm-check', title: '高亮内容完全相同的开场白' }, duplicateCheckbox, h('span', {}, '标记重复')),
                h('button', {
                    class: 'gm-btn gm-primary', type: 'button',
                    onclick: () => addGreeting('alt'),
                }, icon('fa-plus'), ' 新增'),
            ),
        ),
        h('div', { class: 'gm-greets', id: 'gm_greets' }),
    );
}

function renderGogSection(draft) {
    const open = draft.gog.length > 0;
    return h('details', { class: 'gm-card gm-details', open },
        h('summary', { class: 'gm-card-head gm-summary' },
            h('h3', {}, icon('fa-users'), ' 群聊专用开场白',
                h('span', { class: 'gm-pill', dataset: { role: 'gog-count' } }, draft.gog.length)),
            h('span', { class: 'gm-muted gm-summary-hint' },
                draft.hasGog ? '' : '（角色卡尚无此字段，新增后自动创建）'),
        ),
        h('div', { class: 'gm-details-body' },
            h('div', { class: 'gm-card-tools gm-card-tools-bottom' },
                h('button', {
                    class: 'gm-btn gm-primary', type: 'button',
                    onclick: () => addGreeting('gog'),
                }, icon('fa-plus'), ' 新增'),
                h('span', { class: 'gm-muted' }, '群聊触发开场时随机使用其中一条。'),
            ),
            h('div', { class: 'gm-greets', id: 'gm_gog_list' }),
        ),
    );
}

/* ------------------------------------------------------------------ */
/* 开场白列表                                                          */
/* ------------------------------------------------------------------ */

function duplicateIds(items) {
    const counts = new Map();
    for (const item of items) {
        const key = item.text.trim();
        if (!key) continue;
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    const duplicates = new Set();
    for (const item of items) {
        const key = item.text.trim();
        if (key && (counts.get(key) || 0) > 1) duplicates.add(item.id);
    }
    return duplicates;
}

function renderGreetingList(kind) {
    const draft = state.draft;
    if (!draft) return;
    const host = document.getElementById(kind === 'gog' ? 'gm_gog_list' : 'gm_greets');
    if (!host) return;

    host.replaceChildren();
    const items = kind === 'gog' ? draft.gog : draft.alts;
    const query = kind === 'alt' ? state.greetFilter.trim().toLowerCase() : '';
    const duplicates = kind === 'alt' && state.markDuplicates ? duplicateIds(items) : new Set();

    let shown = 0;
    items.forEach((item, index) => {
        if (query && !item.text.toLowerCase().includes(query)) return;
        shown += 1;
        host.append(greetItem(item, index, kind, duplicates, items.length));
    });

    if (!items.length) {
        host.append(emptyNote(kind === 'alt'
            ? '还没有备选开场白。点击「新增」创建第一条。'
            : '还没有群聊专用开场白。'));
    } else if (!shown) {
        host.append(emptyNote('没有匹配的开场白。'));
    }
}

function greetItem(item, index, kind, duplicates, total) {
    const article = h('article', {
        class: `gm-greet${duplicates.has(item.id) ? ' has-dup' : ''}`,
        dataset: { id: item.id, kind },
    });

    const textarea = h('textarea', {
        class: 'gm-textarea gm-greet-input',
        rows: 4,
        spellcheck: false,
        placeholder: '开场白内容…',
    });
    textarea.value = item.text;

    const preview = h('div', { class: 'gm-text gm-greet-text', dir: 'auto' }, item.text || '(空开场白)');
    const chars = h('span', { class: 'gm-greet-chars' }, `${charCount(item.text)} 字`);

    const header = h('header', { class: 'gm-greet-head' },
        h('span', { class: 'gm-idx' }, String(index + 1)),
        chars,
        duplicates.has(item.id) ? h('span', { class: 'gm-flag' }, '重复') : null,
        h('div', { class: 'gm-greet-actions' },
            actionButton('fa-arrow-up', '上移', 'up', { disabled: index === 0 }),
            actionButton('fa-arrow-down', '下移', 'down', { disabled: index === total - 1 }),
            actionButton('fa-copy', '复制一份', 'duplicate'),
            actionButton('fa-clipboard', '复制内容到剪贴板', 'copy'),
            actionButton('fa-trash-can', '删除', 'delete', { danger: true }),
            h('button', { class: 'gm-btn gm-btn-sm gm-toggle', type: 'button', 'data-act': 'toggle' }, '编辑'),
        ),
    );

    article.append(header, preview, textarea);
    return article;
}

function emptyNote(text) {
    return h('div', { class: 'gm-empty-note' }, text);
}

function loadingNote(text) {
    return h('div', { class: 'gm-loading' }, icon('fa-spinner', 'fa-spin'), h('span', {}, text));
}

/* ------------------------------------------------------------------ */
/* 开场白编辑操作                                                      */
/* ------------------------------------------------------------------ */

function listFor(kind) {
    return kind === 'gog' ? state.draft.gog : state.draft.alts;
}

function addGreeting(kind) {
    const draft = state.draft;
    if (!draft) return;
    const list = listFor(kind);
    const item = { id: nextId(), text: '' };
    list.push(item);
    if (kind === 'gog') draft.hasGog = true;
    // 新增的空开场白不应该被筛选条件藏起来
    if (kind === 'alt' && state.greetFilter) {
        state.greetFilter = '';
        const filterInput = state.ui.main?.querySelector('.gm-search-input');
        if (filterInput) filterInput.value = '';
    }

    markDirty();
    if (kind === 'gog') {
        const details = state.ui.main.querySelector('.gm-details');
        if (details) details.open = true;
    }
    renderGreetingList(kind);
    updateCounts();

    const node = state.ui.main.querySelector(`.gm-greet[data-id="${item.id}"]`);
    if (node) {
        node.classList.add('is-editing');
        const toggle = node.querySelector('.gm-toggle');
        if (toggle) toggle.textContent = '完成';
        node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        node.querySelector('textarea')?.focus();
    }
}

async function deleteGreeting(kind, index) {
    const draft = state.draft;
    const list = listFor(kind);
    const item = list[index];
    if (!draft || !item) return;

    const preview = h('div', { class: 'gm-dialog-quote' },
        h('div', { class: 'gm-muted' }, kind === 'gog' ? '群聊专用开场白' : `备选开场白 #${index + 1}`),
        h('div', { class: 'gm-text' }, truncate(item.text, 280) || '(空)'),
    );

    const choice = await showDialog({
        title: '删除这条开场白？',
        body: h('div', {}, preview,
            h('p', { class: 'gm-muted' }, '只从角色卡中移除，不影响已有的聊天记录。')),
        buttons: [
            { label: '删除并保存', value: 'save', kind: 'danger' },
            { label: '仅改草稿', value: 'draft' },
            { label: '取消', value: 'cancel' },
        ],
    });
    if (choice !== 'save' && choice !== 'draft') return;

    list.splice(index, 1);
    markDirty();
    renderGreetingList(kind);
    updateCounts();

    if (choice === 'save') {
        const saved = await saveDraft();
        if (!saved) {
            toast('已从草稿中删除，但还没写回角色卡，请点「保存到角色卡」重试', 'warning');
        }
    } else {
        toast('已从草稿中删除，点击「保存到角色卡」后生效', 'info');
    }
}

async function copyGreeting(item) {
    const text = String(item.text ?? '');
    if (!text) {
        toast('这条开场白是空的', 'warning');
        return;
    }
    try {
        await navigator.clipboard.writeText(text);
        toast('已复制到剪贴板', 'success');
    } catch {
        const helper = h('textarea', { style: 'position:fixed;left:-9999px;top:0;' });
        helper.value = text;
        document.body.append(helper);
        helper.select();
        try {
            document.execCommand('copy');
            toast('已复制到剪贴板', 'success');
        } catch {
            toast('复制失败，请手动选择文本', 'error');
        }
        helper.remove();
    }
}

async function onMainClick(event) {
    const target = event.target.closest('[data-act]');
    if (!target) return;
    const action = target.dataset.act;

    const article = target.closest('.gm-greet');
    if (!article) return;
    const id = article.dataset.id;
    const kind = article.dataset.kind === 'gog' ? 'gog' : 'alt';
    const list = listFor(kind);
    const index = list.findIndex((item) => item.id === id);
    if (index < 0) return;

    switch (action) {
        case 'up': {
            if (index === 0) return;
            [list[index - 1], list[index]] = [list[index], list[index - 1]];
            markDirty();
            renderGreetingList(kind);
            break;
        }
        case 'down': {
            if (index === list.length - 1) return;
            [list[index + 1], list[index]] = [list[index], list[index + 1]];
            markDirty();
            renderGreetingList(kind);
            break;
        }
        case 'duplicate': {
            const copy = { id: nextId(), text: list[index].text };
            list.splice(index + 1, 0, copy);
            markDirty();
            renderGreetingList(kind);
            updateCounts();
            state.ui.main.querySelector(`.gm-greet[data-id="${copy.id}"]`)?.scrollIntoView({ block: 'nearest' });
            break;
        }
        case 'copy': {
            await copyGreeting(list[index]);
            break;
        }
        case 'delete': {
            await deleteGreeting(kind, index);
            break;
        }
        case 'toggle': {
            const editing = article.classList.toggle('is-editing');
            target.textContent = editing ? '完成' : '编辑';
            if (editing) {
                const textarea = article.querySelector('textarea');
                textarea?.focus();
                if (textarea) textarea.setSelectionRange(textarea.value.length, textarea.value.length);
            }
            break;
        }
        default:
            break;
    }
}

function onMainInput(event) {
    const target = event.target;
    if (!(target instanceof HTMLTextAreaElement)) return;
    const draft = state.draft;
    if (!draft) return;

    if (target.classList.contains('gm-first-input')) return; // 单独处理

    if (target.classList.contains('gm-greet-input')) {
        const article = target.closest('.gm-greet');
        const item = listFor(article.dataset.kind).find((entry) => entry.id === article.dataset.id);
        if (!item) return;
        item.text = target.value;
        const preview = article.querySelector('.gm-greet-text');
        if (preview) preview.textContent = target.value || '(空开场白)';
        const chars = article.querySelector('.gm-greet-chars');
        if (chars) chars.textContent = `${charCount(target.value)} 字`;
        markDirty();
    }
}

/* ------------------------------------------------------------------ */
/* 保存                                                                */
/* ------------------------------------------------------------------ */

async function saveDraft() {
    const draft = state.draft;
    if (!draft) return false;
    if (state.busy) return false;
    if (!state.dirty) {
        toast('没有需要保存的修改');
        return true;
    }

    // 先把草稿写进 localStorage：万一 WebView 在请求途中刷新，也不会丢掉这次删除。
    persistDraftNow();

    if (!draft.first_mes.trim()) {
        const proceed = await showDialog({
            title: '主开场白为空',
            body: '这张卡的主开场白是空的，保存后部分客户端可能无法直接开始新对话。确定继续保存吗？',
            buttons: [
                { label: '继续保存', value: true, kind: 'primary' },
                { label: '返回编辑', value: false },
            ],
        });
        if (!proceed) return false;
    }

    setBusy(true);
    const avatar = draft.avatar;
    const name = draft.name;
    try {
        let fresh = null;
        try {
            fresh = await fetchCharacterCard(avatar);
        } catch (error) {
            console.warn('[GreetingManager] 保存前读取最新角色卡失败，跳过冲突检测', error);
        }

        if (fresh && cardKey(fresh) !== state.baselineKey) {
            const choice = await showDialog({
                title: '角色卡已被外部修改',
                body: '磁盘上的开场白与打开管理器时不一致（可能刚在酒馆的角色编辑面板里改过）。要如何处理？',
                buttons: [
                    { label: '用当前内容覆盖', value: 'overwrite', kind: 'danger' },
                    { label: '重新加载磁盘版本', value: 'reload' },
                    { label: '取消', value: 'cancel' },
                ],
            });
            if (choice === 'reload') {
                resetDraft(fresh);
                renderMain();
                toast('已重新加载磁盘上的版本', 'info');
                return false;
            }
            if (choice !== 'overwrite') return false;
            state.baselineKey = cardKey(fresh);
        }

        // 保存前的历史快照
        await saveSnapshot(fresh ? cardSnapshot(fresh) : state.baseline, 'before-save');

        const payload = {
            avatar,
            first_mes: draft.first_mes,
            data: {
                first_mes: draft.first_mes,
                alternate_greetings: draft.alts.map((item) => item.text),
            },
        };
        if (draft.hasGog || draft.gog.length) {
            payload.data.group_only_greetings = draft.gog.map((item) => item.text);
        }
        if (draft.wasV1) {
            payload.alternate_greetings = draft.alts.map((item) => item.text);
        }

        // keepalive：就算页面在写入期间被 WebView 刷新，这个请求也会继续完成。
        // 但 Chromium 对 keepalive 请求体有 64KB 上限，大角色卡会直接失败，这时退回普通请求。
        const requestInit = {
            method: 'POST',
            headers: getContext().getRequestHeaders(),
            body: JSON.stringify(payload),
        };
        let response;
        try {
            response = await fetch('/api/characters/merge-attributes', { ...requestInit, keepalive: true });
        } catch (error) {
            console.debug('[GreetingManager] keepalive 保存失败，改为普通请求', error);
            response = await fetch('/api/characters/merge-attributes', requestInit);
        }
        if (!response.ok) {
            toast(`保存失败：${await apiErrorText(response)}`, 'error');
            return false;
        }

        let updated = null;
        try {
            updated = await fetchCharacterCard(avatar);
        } catch (error) {
            console.warn('[GreetingManager] 保存后回读角色卡失败', error);
        }

        if (updated) {
            patchList(updated);
            resetDraft(updated);
        } else {
            state.baseline = draftSnapshot(draft);
            state.baselineKey = draftKey(draft);
        }

        try {
            const context = getContext();
            // 不主动 emit CHARACTER_EDITED：部分第三方扩展监听到它后会刷新整个页面，
            // 在 TauriTavern 上表现就是“一保存/删除就刷新”。这里只同步本地角色数组。
            if (typeof context.getOneCharacter === 'function') await context.getOneCharacter(avatar);
        } catch (error) {
            console.warn('[GreetingManager] 同步酒馆角色列表失败', error);
        }

        renderMain();
        renderCharList();
        toast(`已保存「${name}」的开场白`, 'success');
        return true;
    } catch (error) {
        console.error('[GreetingManager] 保存失败', error);
        toast(`保存失败：${error.message}`, 'error');
        return false;
    } finally {
        setBusy(false);
        refreshDirty();
    }
}

async function reloadCharacter() {
    const draft = state.draft;
    if (!draft) return;
    if (state.dirty) {
        const ok = await showDialog({
            title: '重新读取角色卡？',
            body: '未保存的修改会丢失。',
            buttons: [
                { label: '重新读取', value: true, kind: 'danger' },
                { label: '取消', value: false },
            ],
        });
        if (!ok) return;
    }
    try {
        const card = await fetchCharacterCard(draft.avatar);
        resetDraft(card);
        renderMain();
        toast('已从磁盘重新读取', 'info');
    } catch (error) {
        toast(`重新读取失败：${error.message}`, 'error');
    }
}

/* ------------------------------------------------------------------ */
/* 快照（IndexedDB）                                                   */
/* ------------------------------------------------------------------ */

let dbPromise = null;

function snapshotDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        if (!('indexedDB' in globalThis)) {
            reject(new Error('IndexedDB 不可用'));
            return;
        }
        const request = indexedDB.open(SNAPSHOT_DB, 1);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) {
                const store = db.createObjectStore(SNAPSHOT_STORE, { keyPath: 'id', autoIncrement: true });
                store.createIndex('avatar', 'avatar', { unique: false });
                store.createIndex('ts', 'ts', { unique: false });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('打开快照数据库失败'));
    }).catch((error) => {
        dbPromise = null;
        throw error;
    });
    return dbPromise;
}

async function dbAdd(record) {
    const db = await snapshotDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SNAPSHOT_STORE, 'readwrite');
        const request = tx.objectStore(SNAPSHOT_STORE).add(record);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        tx.onabort = () => reject(tx.error || new Error('写入快照失败'));
    });
}

async function dbAll(avatar) {
    const db = await snapshotDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SNAPSHOT_STORE, 'readonly');
        const store = tx.objectStore(SNAPSHOT_STORE);
        const request = avatar ? store.index('avatar').getAll(avatar) : store.getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
    });
}

async function dbDelete(id) {
    const db = await snapshotDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SNAPSHOT_STORE, 'readwrite');
        const request = tx.objectStore(SNAPSHOT_STORE).delete(id);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
    });
}

async function saveSnapshot(snapshot, kind) {
    if (!snapshot) return false;
    const draft = state.draft;
    if (!draft) return false;
    const record = {
        avatar: draft.avatar,
        name: draft.name,
        ts: Date.now(),
        kind: kind || 'manual',
        first_mes: String(snapshot.first_mes ?? ''),
        alts: Array.isArray(snapshot.alts) ? snapshot.alts.map(String) : [],
        gog: Array.isArray(snapshot.gog) ? snapshot.gog.map(String) : [],
        hasGog: Boolean(snapshot.hasGog),
    };
    try {
        await dbAdd(record);
        await pruneSnapshots(record.avatar);
        return true;
    } catch (error) {
        console.warn('[GreetingManager] 快照写入失败', error);
        toastOnce('snapshot-fail', '快照保存失败（浏览器存储不可用），本次修改仍会写入角色卡', 'warning');
        return false;
    }
}

async function pruneSnapshots(avatar) {
    try {
        const list = (await dbAll(avatar)).sort((a, b) => b.ts - a.ts);
        for (const record of list.slice(SNAPSHOT_PER_CHAR)) {
            await dbDelete(record.id);
        }
        const all = (await dbAll()).sort((a, b) => b.ts - a.ts);
        for (const record of all.slice(SNAPSHOT_TOTAL)) {
            await dbDelete(record.id);
        }
    } catch (error) {
        console.warn('[GreetingManager] 清理旧快照失败', error);
    }
}

async function openHistory() {
    if (!state.draft) return;
    state.ui.history.hidden = false;
    state.ui.historyOpen = true;
    await renderHistory();
}

function closeHistory() {
    state.ui.history.hidden = true;
    state.ui.historyOpen = false;
    state.ui.history.firstElementChild?.replaceChildren();
}

async function renderHistory() {
    const draft = state.draft;
    if (!draft) return;
    const card = state.ui.history.firstElementChild;
    card.replaceChildren(loadingNote('读取快照…'));

    let list = [];
    let error = null;
    try {
        list = await dbAll(draft.avatar);
    } catch (err) {
        error = err;
    }
    list.sort((a, b) => b.ts - a.ts);

    const body = h('div', { class: 'gm-history-list' });
    if (error) {
        body.append(h('div', { class: 'gm-empty-note' }, `读取快照失败：${error.message}`));
    } else if (!list.length) {
        body.append(h('div', { class: 'gm-empty-note' }, '还没有快照。每次点击「保存到角色卡」前都会自动记录一份。'));
    } else {
        for (const record of list) body.append(snapshotRow(record));
    }

    card.replaceChildren(
        h('div', { class: 'gm-dialog-head' },
            h('div', {},
                h('h3', {}, '历史快照'),
                h('div', { class: 'gm-muted' }, `${draft.name} · 本浏览器内保存 ${list.length} 条`),
            ),
            iconButton('fa-xmark', '关闭', () => closeHistory()),
        ),
        body,
        h('div', { class: 'gm-dialog-actions' },
            h('button', {
                class: 'gm-btn', type: 'button',
                onclick: async () => {
                    await saveSnapshot(draftSnapshot(draft), 'manual');
                    toast('已为当前版本保存快照', 'success');
                    await renderHistory();
                },
            }, icon('fa-camera'), ' 为当前版本存一份'),
            h('button', { class: 'gm-btn gm-primary', type: 'button', onclick: () => closeHistory() }, '关闭'),
        ),
    );
}

function snapshotRow(record) {
    const sample = String(record.first_mes || record.alts?.[0] || '(空)');
    return h('div', { class: 'gm-snap' },
        h('div', { class: 'gm-snap-head' },
            h('span', { class: 'gm-snap-time' }, formatTime(record.ts)),
            h('span', { class: `gm-tag${record.kind === 'manual' ? ' is-manual' : ''}` }, record.kind === 'manual' ? '手动' : '自动'),
            h('span', { class: 'gm-snap-meta' }, `${record.alts?.length ?? 0} 条备选 · 主 ${charCount(record.first_mes)} 字`),
        ),
        h('div', { class: 'gm-text gm-snap-preview' }, truncate(sample, 160) || '(空)'),
        h('div', { class: 'gm-snap-actions' },
            h('button', {
                class: 'gm-btn gm-btn-sm', type: 'button',
                onclick: () => loadSnapshot(record),
            }, icon('fa-download'), ' 载入'),
            h('button', {
                class: 'gm-btn gm-btn-sm gm-danger', type: 'button',
                onclick: () => deleteSnapshot(record),
            }, icon('fa-trash-can'), ' 删除记录'),
        ),
    );
}

async function loadSnapshot(record) {
    const ok = await showDialog({
        title: '载入这份快照？',
        body: '当前未保存的修改会被替换；载入后需要再点「保存到角色卡」才会写回磁盘。载入前会自动再存一份当前版本。',
        buttons: [
            { label: '载入', value: true, kind: 'primary' },
            { label: '取消', value: false },
        ],
    });
    if (!ok || !state.draft) return;

    await saveSnapshot(draftSnapshot(state.draft), 'manual');
    const draft = state.draft;
    draft.first_mes = String(record.first_mes ?? '');
    draft.alts = (record.alts || []).map((text) => ({ id: nextId(), text: String(text) }));
    draft.gog = (record.gog || []).map((text) => ({ id: nextId(), text: String(text) }));
    // 老记录没有 hasGog 字段时保留当前卡片的字段状态，避免误清空群聊开场白
    if (typeof record.hasGog === 'boolean') draft.hasGog = record.hasGog;
    else draft.hasGog = draft.hasGog || draft.gog.length > 0;
    closeHistory();
    renderMain();
    toast('快照已载入草稿，点击「保存到角色卡」生效', 'info');
}

async function deleteSnapshot(record) {
    const ok = await showDialog({
        title: '删除这条快照记录？',
        body: `${formatTime(record.ts)} 的快照将从这个浏览器中移除，不可恢复。`,
        buttons: [
            { label: '删除', value: true, kind: 'danger' },
            { label: '取消', value: false },
        ],
    });
    if (!ok) return;
    try {
        await dbDelete(record.id);
        await renderHistory();
        toast('快照记录已删除', 'info');
    } catch (error) {
        toast(`删除快照失败：${error.message}`, 'error');
    }
}

/* ------------------------------------------------------------------ */
/* 对话框                                                              */
/* ------------------------------------------------------------------ */

function showDialog({ title, body, buttons = [{ label: '好的', value: true, kind: 'primary' }] }) {
    return new Promise((resolve) => {
        const overlay = state.ui.dialog;
        if (!overlay) {
            resolve(null);
            return;
        }
        const card = overlay.firstElementChild;

        const finish = (value) => {
            overlay.hidden = true;
            state.ui.dialogOpen = false;
            state.ui.dialogClose = null;
            card.replaceChildren();
            resolve(value);
        };
        state.ui.dialogClose = (value) => finish(value);

        card.replaceChildren(
            h('div', { class: 'gm-dialog-head' },
                h('h3', {}, title),
                iconButton('fa-xmark', '关闭', () => finish(null)),
            ),
            h('div', { class: 'gm-dialog-body' }, typeof body === 'string' ? h('p', {}, body) : body),
            h('div', { class: 'gm-dialog-actions' },
                ...buttons.map((button) => h('button', {
                    class: `gm-btn${button.kind === 'primary' ? ' gm-primary' : button.kind === 'danger' ? ' gm-danger' : ''}`,
                    type: 'button',
                    onclick: () => finish(button.value),
                }, button.label)),
            ),
        );

        overlay.hidden = false;
        state.ui.dialogOpen = true;
        requestAnimationFrame(() => card.querySelector('.gm-dialog-actions .gm-btn')?.focus());
    });
}

/* ------------------------------------------------------------------ */
/* 导出                                                                */
/* ------------------------------------------------------------------ */

function greetingExportEntry(card) {
    return {
        avatar: card.avatar,
        name: card.name,
        first_mes: firstOf(card),
        alternate_greetings: altsOf(card),
        group_only_greetings: gogOf(card),
    };
}

function downloadJson(payload, filename) {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = h('a', { href: url, download: filename });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function exportCurrent() {
    const draft = state.draft;
    if (!draft) return;
    const payload = {
        tool: 'greeting-manager',
        version: VERSION,
        exported_at: new Date().toISOString(),
        characters: [{
            avatar: draft.avatar,
            name: draft.name,
            first_mes: draft.first_mes,
            alternate_greetings: draft.alts.map((item) => item.text),
            group_only_greetings: draft.gog.map((item) => item.text),
        }],
    };
    downloadJson(payload, `greetings-${safeFileName(draft.name)}-${stamp()}.json`);
    toast('已导出当前角色的开场白', 'success');
}

async function exportAll() {
    if (!state.chars.length) {
        toast('还没有读取到角色卡', 'warning');
        return;
    }
    const ok = await showDialog({
        title: '导出全部角色卡的开场白？',
        body: `将逐个读取 ${state.chars.length} 张角色卡，只导出开场白数据，不会修改任何文件。`,
        buttons: [
            { label: '开始导出', value: true, kind: 'primary' },
            { label: '取消', value: false },
        ],
    });
    if (!ok) return;

    setBusy(true);
    const characters = [];
    let failed = 0;
    try {
        for (const entry of state.chars) {
            try {
                const card = await fetchCharacterCard(entry.avatar);
                characters.push(greetingExportEntry(card));
            } catch (error) {
                failed += 1;
                console.warn('[GreetingManager] 导出失败', entry.avatar, error);
            }
        }
    } finally {
        setBusy(false);
    }

    if (!characters.length) {
        toast('导出失败：没有读取到任何角色卡', 'error');
        return;
    }
    downloadJson({
        tool: 'greeting-manager',
        version: VERSION,
        exported_at: new Date().toISOString(),
        characters,
    }, `greetings-all-${stamp()}.json`);
    toast(`已导出 ${characters.length} 张角色卡${failed ? `，${failed} 张读取失败` : ''}`, failed ? 'warning' : 'success');
}

/* ------------------------------------------------------------------ */
/* 键盘 / 空状态                                                       */
/* ------------------------------------------------------------------ */

function onGlobalKeydown(event) {
    if (!state.ui.modal || state.ui.modal.hidden) return;

    if (event.key === 'Escape') {
        if (state.ui.dialogOpen) {
            state.ui.dialogClose?.(null);
            event.preventDefault();
            return;
        }
        if (state.ui.historyOpen) {
            closeHistory();
            event.preventDefault();
            return;
        }
        closeManager();
        event.preventDefault();
        return;
    }

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!state.ui.dialogOpen && state.draft) saveDraft();
    }
}

function emptyMain() {
    return h('div', { class: 'gm-main-empty' },
        icon('fa-comment-dots'),
        h('h2', {}, '选择一个角色开始'),
        h('p', {}, '从左侧列表选择角色卡，即可查看、编辑、删除它的开场白。'),
        h('p', { class: 'gm-muted' }, '所有修改都走酒馆官方接口写入角色卡，并在保存前自动留快照。'),
    );
}

function showMainLoading() {
    state.ui.main.replaceChildren(h('div', { class: 'gm-main-empty' }, loadingNote('读取角色卡…')));
}

function showMainError(error) {
    state.ui.main.replaceChildren(h('div', { class: 'gm-main-empty' },
        icon('fa-triangle-exclamation'),
        h('h2', {}, '读取失败'),
        h('p', {}, error.message || String(error)),
        h('button', {
            class: 'gm-btn gm-primary', type: 'button',
            onclick: () => selectCharacter(state.selected, { force: true }),
        }, icon('fa-rotate'), ' 重试'),
    ));
}


