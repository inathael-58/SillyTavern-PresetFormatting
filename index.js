/*
 * Preset Formatting (Profile & Preset Guard) — SillyTavern UI extension
 *
 * Lean guard for SillyTavern & TauriTavern:
 *   • Per-chat Chat Completion preset locks (chat_metadata.presetFormatting.lockedPreset)
 *   • Preset version redirects & auto-migration when replacing or renaming presets
 *   • Connection Profile Guard: URL sanity guard, iOS WebKit AutoFill hardening,
 *     pre-save force commit, safe localStorage snapshots, and smart auto-heal with
 *     Chat-AutoBackup sync awareness (zero multi-device ping-pong)
 *   • Regex script keep-on guards (scoped & preset-embedded scripts)
 *   • Single-click Settings Preset cleanup from Connection Profiles (with 1-step Undo)
 */

import {
    isSamePresetFamily,
    guessOlder,
    normalizeRedirects,
    setRedirect,
    removeRedirect,
    resolveRedirect,
    parsePresetRenamedEvent,
    migrateProfilePresets,
    inspectApiUrl,
    upsertProfileSnapshot,
    removeProfileSnapshot,
    serializeSnapshots,
    parseSnapshots,
    evaluatePreSaveCommit,
    planProfileHeal,
} from './lib.js';

const MODULE = 'preset_formatting';
const FIELD = 'presetFormatting';
const LOG = '[PresetFormatting]';
const VERSION = '2.0.0'; // keep in sync with manifest.json
const BASE_URL = new URL('.', import.meta.url);
const SNAPSHOT_KEY = 'pf_cp_snapshots_v1';

const DEFAULTS = Object.freeze({
    notify: true,
    lastCleanup: null,
    scopedAlwaysOn: true,
    presetScriptsAlwaysOn: false,
    chatLock: true,
    askOnImport: true,
    redirects: Object.freeze({}),
    profileGuard: true,
    autoHealCorruptedUrl: true,
    autoHealPendingDrift: true,
});

// ---------------------------------------------------------------- helpers

const ctx = () => SillyTavern.getContext();
const $id = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function settings() {
    const ext = ctx().extensionSettings;
    if (!ext[MODULE]) ext[MODULE] = {};
    const s = ext[MODULE];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (s[k] === undefined) s[k] = k === 'redirects' ? {} : v;
    }
    if (!s.redirects || typeof s.redirects !== 'object' || Array.isArray(s.redirects)) {
        s.redirects = {};
    }
    return s;
}

const save = () => ctx().saveSettingsDebounced?.();
const flushSave = () => (typeof ctx().saveSettings === 'function' ? ctx().saveSettings() : ctx().saveSettingsDebounced?.());

const toast = {
    info: m => globalThis.toastr?.info(m, 'Preset Formatting'),
    ok: m => globalThis.toastr?.success(m, 'Preset Formatting'),
    warn: m => globalThis.toastr?.warning(m, 'Preset Formatting'),
    err: m => globalThis.toastr?.error(m, 'Preset Formatting'),
};

function debounce(fn, ms) {
    let t = null;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/*
 * Both the chat lock and "keep regex scripts on" end in a chat reload, and a reload is what triggers
 * them. Allow a few rounds per chat within LOOP_WINDOW_MS, then stop and warn instead of freezing.
 */
const LOOP_WINDOW_MS = 20_000;
const LOOP_MAX_ROUNDS = 3;

function looping(log, key) {
    const now = Date.now();
    const recent = (log.get(key) ?? []).filter(t => now - t < LOOP_WINDOW_MS);
    recent.push(now);
    log.set(key, recent);
    return recent.length > LOOP_MAX_ROUNDS;
}

const isChatCompletion = () => (ctx().mainApi ?? $id('main_api')?.value) === 'openai';
const presetManager = () => ctx().getPresetManager?.('openai') ?? null;
const currentPresetName = () => presetManager()?.getSelectedPresetName?.() ?? '';
const ccProfiles = () => (ctx().extensionSettings?.connectionManager?.profiles ?? []).filter(p => p && p.mode === 'cc');

function activeCcProfile() {
    const cm = ctx().extensionSettings?.connectionManager;
    const id = cm?.selectedProfile ?? $id('connection_profiles')?.value;
    if (!id) return null;
    const p = (cm?.profiles ?? []).find(x => x?.id === id);
    return p && p.mode === 'cc' ? p : null;
}

function downloadJson(obj, fileName) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: fileName });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---------------------------------------------------------------- preset change & version redirects

let pendingImport = null; // { at } between OAI_PRESET_IMPORT_READY and PRESET_CHANGED

async function onPresetChanged(e) {
    if (e?.apiId && e.apiId !== 'openai') return;
    syncLockUi();
    const name = e?.name ?? currentPresetName();
    if (pendingImport) {
        const fresh = Date.now() - pendingImport.at < 30_000;
        pendingImport = null;
        if (fresh) setTimeout(() => offerReplace(name, { imported: true }), 0);
    }
}

function onPresetImportReady(e) {
    const pm = presetManager();
    const name = String(e?.presetName ?? '');
    if (!pm || !name || !e?.data || typeof e.data !== 'object') return;
    if (pm.findPreset(name) !== undefined) return;
    if (settings().askOnImport) pendingImport = { at: Date.now() };
}

async function migratePresetReferences(oldName, newName) {
    const s = settings();
    s.redirects = setRedirect(s.redirects, oldName, newName);
    const pm = presetManager();
    const exists = name => pm?.findPreset(name) != null;
    const profilesUpdated = migrateProfilePresets(ccProfiles(), s.redirects, exists);
    const curLock = chatLock();
    const resolvedCur = curLock ? resolveRedirect(curLock, s.redirects) : '';
    if (curLock && resolvedCur === newName && curLock !== newName && exists(newName)) {
        await setChatLock(newName);
    }
    save();
    renderSettingsState();
    return { profilesUpdated };
}

/**
 * Make `newName` replace `oldName` while keeping `newName`'s name.
 * @param {{ deleteOld?: boolean, backup?: boolean }} opts
 */
async function replacePreset(oldName, newName, { deleteOld = true, backup = false } = {}) {
    if (!oldName || !newName || oldName === newName) return;
    const pm = presetManager();
    const { preset_names } = pm.getPresetList();
    const fresh = pm.getCompletionPresetByName(newName);
    const old = pm.getCompletionPresetByName(oldName);
    if (!fresh || !old || preset_names[newName] === undefined) throw new Error(`preset not found: ${!fresh ? newName : oldName}`);
    if (backup) downloadJson(old, `${oldName} (ก่อนแทนที่).json`);

    const cur = currentPresetName();
    if (cur === oldName) {
        await pm.selectPreset(pm.findPreset(newName));
    }

    if (deleteOld) {
        if (!(await pm.deletePreset(oldName))) toast.warn(`ลบ “${esc(oldName)}” ออกจาก server ไม่สำเร็จ ลบเองได้จากรายการ preset`);
        await ctx().eventSource.emit(ctx().event_types.PRESET_DELETED, { apiId: 'openai', name: oldName });
    }

    await migratePresetReferences(oldName, newName);
    syncLockUi();
    toast.ok(deleteOld
        ? `แทนที่ “${esc(oldName)}” ด้วย “${esc(newName)}” แล้ว · แชทที่ล็อกชื่อเดิมจะย้ายตามอัตโนมัติ`
        : `เชื่อม “${esc(oldName)}” → “${esc(newName)}” แล้ว · แชทที่ล็อกชื่อเดิมจะย้ายตามอัตโนมัติ`);
}

async function offerReplace(newName, { imported = false } = {}) {
    const pm = presetManager();
    if (!pm || !isChatCompletion()) return;
    if (!newName) { toast.info('เลือก Chat Completion preset ก่อน'); return; }
    const { Popup, POPUP_TYPE, POPUP_RESULT } = ctx();
    const names = pm.getAllPresets().filter(n => n && n !== newName);
    if (!names.length) {
        if (!imported) toast.info('ยังไม่มี preset ตัวอื่นให้แทนที่');
        return;
    }
    const guess = guessOlder(newName, names);

    const box = document.createElement('div');
    box.className = 'pf_replace';
    box.innerHTML = `
        <h3>${imported ? `นำเข้า “${esc(newName)}” แล้ว` : `“${esc(newName)}”`}</h3>
        <p>เป็นเวอร์ชันใหม่ของ preset ไหน? เลือกตัวเก่าเพื่อคงชื่อ “${esc(newName)}” ไว้แทน และให้แชทที่ล็อกตัวเก่าย้ายมาใช้ชื่อใหม่ให้อัตโนมัติตอนเปิดแชท</p>
        <select class="text_pole pf_replace_old">
            <option value="">— ไม่ใช่ เก็บเป็น preset แยก —</option>
            ${names.map(n => `<option value="${esc(n)}"${n === guess ? ' selected' : ''}>${esc(n)}</option>`).join('')}
        </select>
        <label class="checkbox_label"><input type="checkbox" class="pf_replace_del" checked> ลบตัวเก่าออกจากรายการ</label>
        <label class="checkbox_label"><input type="checkbox" class="pf_replace_backup"> ดาวน์โหลดไฟล์ตัวเก่าเก็บไว้ก่อน</label>
        <small class="pf_note">ล็อกแชทที่ชี้ไปตัวเก่าจะอัปเดตเป็นชื่อใหม่ให้อัตโนมัติเมื่อเปิดแชท · connection profile ที่อ้างชื่อเก่าจะอัปเดตให้ทันที</small>`;
    const sel = /** @type {HTMLSelectElement} */ (box.querySelector('.pf_replace_old'));

    const res = await new Popup(box, POPUP_TYPE.CONFIRM, '', { okButton: 'แทนที่ตัวเก่า', cancelButton: 'ไม่ต้อง' }).show();
    const oldName = sel.value;
    if (res !== POPUP_RESULT.AFFIRMATIVE || !oldName) return;
    try {
        await replacePreset(oldName, newName, {
            deleteOld: !!(/** @type {HTMLInputElement} */ (box.querySelector('.pf_replace_del')).checked),
            backup: !!(/** @type {HTMLInputElement} */ (box.querySelector('.pf_replace_backup')).checked),
        });
    } catch (e) {
        console.error(LOG, 'replace preset', e);
        toast.warn('แทนที่ preset ไม่สำเร็จ ดู console');
    }
}

async function onPresetRenamed(e, arg2) {
    const info = parsePresetRenamedEvent(e, arg2);
    if (info) {
        try { await migratePresetReferences(info.oldName, info.newName); }
        catch (err) { console.error(LOG, 'preset rename migrate', err); }
    }
    syncLockUi();
    renderSettingsState();
}

// ---------------------------------------------------------------- per-chat preset lock

const hasChat = () => !!ctx().chatId;

function chatLock() {
    const v = ctx().chatMetadata?.[FIELD]?.lockedPreset;
    return typeof v === 'string' ? v : '';
}

function getChatLockState() {
    const enabled = !!settings().chatLock;
    const chatOpen = hasChat();
    const cc = isChatCompletion();
    const rawLock = chatLock();
    const resolvedLock = rawLock ? (resolveRedirect(rawLock, settings().redirects) || rawLock) : '';
    const cur = currentPresetName();
    let state = 'off';
    if (enabled && chatOpen && cc) {
        if (!rawLock) state = 'unlocked';
        else if (resolvedLock === cur) state = 'matched';
        else if (presetManager()?.findPreset(resolvedLock) == null) state = 'missing';
        else state = 'mismatch';
    }
    return {
        enabled,
        hasChat: chatOpen,
        isChatCompletion: cc,
        lockedPreset: rawLock,
        resolvedPreset: resolvedLock,
        currentPreset: cur,
        state,
    };
}

function emitLockChanged() {
    try {
        document.dispatchEvent(new CustomEvent('pf:lock-changed', { detail: getChatLockState() }));
    } catch { /* ignore listener errors */ }
}

/** @param {string} name preset to lock the open chat to, '' to unlock */
async function setChatLock(name) {
    const c = ctx();
    if (!c.chatId || !c.chatMetadata) return false;
    const meta = c.chatMetadata;
    if (name) {
        meta[FIELD] = { ...(meta[FIELD] ?? {}), lockedPreset: name };
    } else if (meta[FIELD]) {
        delete meta[FIELD].lockedPreset;
        if (!Object.keys(meta[FIELD]).length) delete meta[FIELD];
    }
    await c.saveMetadata();
    syncLockUi();
    return true;
}

async function toggleChatLock() {
    if (!hasChat()) return toast.info('เปิดแชทก่อน');
    if (!isChatCompletion()) return toast.info('ล็อก preset ใช้ได้กับ Chat Completion เท่านั้น');
    const cur = currentPresetName();
    const prev = chatLock();
    if (prev && prev === cur) {
        await setChatLock('');
        toast.info('ปลดล็อก preset ของแชทนี้แล้ว');
    } else {
        await setChatLock(cur);
        const prevMissing = !!prev && presetManager()?.findPreset(prev) == null;
        const canOfferRedirect = !!prev && prev !== cur
            && (prevMissing || isSamePresetFamily(prev, cur))
            && resolveRedirect(prev, settings().redirects) !== cur;
        if (canOfferRedirect && globalThis.toastr?.success) {
            globalThis.toastr.success(
                `ล็อก “${esc(cur)}” ไว้กับแชทนี้แล้ว<br><small>แตะที่นี่เพื่อย้ายแชทอื่นที่ล็อก “${esc(prev)}” มาเป็น “${esc(cur)}” อัตโนมัติด้วย</small>`,
                'Preset Formatting',
                {
                    timeOut: 8000, extendedTimeOut: 4000, closeButton: true, escapeHtml: false,
                    onclick: () => {
                        migratePresetReferences(prev, cur)
                            .then(() => toast.ok(`แชทที่ล็อก “${esc(prev)}” จะย้ายมาเป็น “${esc(cur)}” อัตโนมัติเมื่อเปิด`))
                            .catch(e => console.error(LOG, 'migrate redirect', e));
                    },
                },
            );
        } else {
            toast.ok(`ล็อก “${esc(cur)}” ไว้กับแชทนี้แล้ว`);
        }
    }
}

let lockWarned = '';
const lockRounds = new Map();
let lockFightWarned = '';

async function applyChatLock() {
    syncLockUi();
    if (!settings().chatLock || !isChatCompletion()) return;
    const rawName = chatLock();
    if (!rawName) return;
    const pm = presetManager();
    if (!pm) return;
    const name = resolveRedirect(rawName, settings().redirects) || rawName;
    const value = pm.findPreset(name);
    const key = `${ctx().chatId}|${name}`;
    if (value === undefined || value === null) {
        if (lockWarned !== key) {
            lockWarned = key;
            const guess = guessOlder(name, pm.getAllPresets());
            const label = name !== rawName ? `“${esc(rawName)}” (ย้ายไป “${esc(name)}”)` : `“${esc(name)}”`;
            if (guess && globalThis.toastr?.warning) {
                globalThis.toastr.warning(
                    `แชทนี้ล็อกไว้กับ preset ${label} แต่หาไม่พบ<br><small>แตะที่นี่เพื่อย้ายล็อกเป็น “${esc(guess)}” (รวมแชทอื่นด้วย)</small>`,
                    'Preset Formatting',
                    {
                        timeOut: 10_000, extendedTimeOut: 4000, closeButton: true, escapeHtml: false,
                        onclick: () => {
                            migratePresetReferences(rawName, guess)
                                .then(() => (name !== rawName ? migratePresetReferences(name, guess) : null))
                                .then(() => applyChatLock())
                                .then(() => toast.ok(`ย้ายล็อก “${esc(rawName)}” → “${esc(guess)}” แล้ว`))
                                .catch(e => console.error(LOG, 'migrate missing lock', e));
                        },
                    },
                );
            } else {
                toast.warn(`แชทนี้ล็อกไว้กับ preset ${label} แต่หา preset นี้ไม่พบ (ถูกลบหรือเปลี่ยนชื่อ?)`);
            }
        }
        return;
    }
    if (name !== rawName) {
        console.log(LOG, 'chat lock migrated:', rawName, '→', name);
        await setChatLock(name);
        if (settings().notify) toast.info(`อัปเดตล็อกแชทจาก “${esc(rawName)}” → “${esc(name)}” แล้ว`);
    }
    if (name === currentPresetName()) return;
    if (looping(lockRounds, key)) {
        if (lockFightWarned !== key) {
            lockFightWarned = key;
            const cur = currentPresetName();
            console.warn(LOG, `chat lock: preset keeps changing back to “${cur}”; stopped switching to “${name}” for this chat`);
            toast.warn(`แชทนี้ล็อกไว้กับ “${esc(name)}” แต่มีอย่างอื่นสลับกลับเป็น “${esc(cur)}” ซ้ำ ๆ (เช่น Character Locks/STCL หรือ connection profile ที่เก็บ preset ไว้) หยุดสลับให้ในแชทนี้แล้ว กันหน้าค้าง`);
        }
        return;
    }
    console.log(LOG, 'chat lock →', name);
    await pm.selectPreset(value);
}

const applyChatLockSoon = debounce(() => applyChatLock().catch(e => console.error(LOG, 'chat lock', e)), 150);
const stclChatMemory = () => !!ctx().extensionSettings?.STCL?.moduleSettings?.enableChatMemory;

function syncLockUi() {
    const st = getChatLockState();
    const show = st.state !== 'off';
    const row = $id('pf_lock_row');
    if (row) {
        row.hidden = !show;
        if (show) {
            let text = 'แชทนี้ไม่ได้ล็อก preset';
            if (st.state === 'matched') text = `แชทนี้ล็อกไว้กับ <b>${esc(st.lockedPreset)}</b>`;
            else if (st.state === 'missing') text = `แชทนี้ล็อกไว้กับ <b>${esc(st.lockedPreset)}</b> (หา preset ไม่พบ)`;
            else if (st.state === 'mismatch') text = `แชทนี้ล็อกไว้กับ <b>${esc(st.lockedPreset)}</b> แต่ตอนนี้ใช้ <b>${esc(st.currentPreset)}</b>`;
            $id('pf_lock_state').innerHTML = text;
            $id('pf_lock_toggle').innerHTML = st.state === 'matched'
                ? '<i class="fa-solid fa-lock-open"></i> ปลดล็อก'
                : `<i class="fa-solid fa-thumbtack"></i> ล็อก ${esc(st.currentPreset)}`;
        }
    }
    const warn = $id('pf_lock_stcl');
    if (warn) warn.hidden = !(st.enabled && stclChatMemory());
    emitLockChanged();
}

function registerCommands() {
    const { SlashCommandParser, SlashCommand } = ctx();
    if (!SlashCommandParser?.addCommandObject || !SlashCommand?.fromProps) return;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'preset-lock',
        callback: async (_args, value) => {
            const arg = String(value ?? '').trim();
            if (!hasChat()) { toast.info('เปิดแชทก่อน'); return ''; }
            if (arg === 'off') { await setChatLock(''); return ''; }
            if (arg === '?') return chatLock();
            const name = arg || currentPresetName();
            if (presetManager()?.findPreset(name) == null) { toast.warn(`ไม่พบ preset “${esc(name)}”`); return ''; }
            await setChatLock(name);
            await applyChatLock();
            return name;
        },
        helpString: 'ล็อก Chat Completion preset ไว้กับแชทนี้ เปิดแชทนี้เมื่อไหร่จะสลับไป preset นั้นให้ (connection ไม่เปลี่ยน) · ไม่ใส่ชื่อ = preset ที่ใช้อยู่ · <code>off</code> = ปลดล็อก · <code>?</code> = บอกชื่อ preset ที่ล็อกไว้',
    }));
}

// ---------------------------------------------------------------- connection profile guard

const pendingCommits = new Map(); // id -> { savedAt, expected }
const healHistory = new Map();    // id -> timestamps[]

function loadSnapshots() {
    try {
        const raw = localStorage.getItem(SNAPSHOT_KEY);
        if (!raw) return {};
        return parseSnapshots(raw).snapshots;
    } catch { return {}; }
}

function saveSnapshots(store) {
    try {
        localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(serializeSnapshots(store)));
    } catch (e) {
        console.warn(LOG, 'saveSnapshots failed', e);
    }
}

function reasonThai(reason) {
    switch (reason) {
        case 'looks_like_api_key': return 'ช่อง URL มีค่าคล้าย API key';
        case 'embedded_key': return 'มี API key ฝังอยู่ใน URL';
        case 'contains_whitespace': return 'ช่อง URL มีช่องว่างหรือขึ้นบรรทัดใหม่';
        case 'missing_scheme': return 'URL ไม่มี http:// หรือ https://';
        case 'empty_required': return 'Custom Endpoint ต้องระบุ URL';
        case 'invalid_host': return 'ชื่อโฮสต์ของ URL ไม่ถูกต้อง';
        case 'invalid_url': return 'รูปแบบ URL ไม่ถูกต้อง';
        default: return 'ค่า URL ไม่ถูกต้อง';
    }
}

/** Harden URL inputs against iOS WebKit AutoFill dropping API keys into the URL box. */
function hardenInputs() {
    for (const id of ['custom_api_url_text', 'openai_reverse_proxy']) {
        const el = $id(id);
        if (!el) continue;
        el.setAttribute('autocomplete', 'off');
        el.setAttribute('autocorrect', 'off');
        el.setAttribute('autocapitalize', 'off');
        el.setAttribute('spellcheck', 'false');
        el.setAttribute('data-lpignore', 'true');
    }
}

function readDomDraft(liveProfile = null) {
    const api = String($id('chat_completion_source')?.value ?? liveProfile?.api ?? '').trim();
    const apiUrlEl = $id('custom_api_url_text');
    const proxyEl = $id('openai_reverse_proxy');
    const customModelEl = $id('custom_model_id');
    const apiUrl = apiUrlEl ? String(apiUrlEl.value ?? '') : String(liveProfile?.['api-url'] ?? '');
    const proxy = proxyEl ? String(proxyEl.value ?? '') : String(liveProfile?.proxy ?? '');
    let model = String(liveProfile?.model ?? '');
    if (api === 'custom' && customModelEl) {
        model = String(customModelEl.value ?? '');
    } else if (api) {
        const sel = $id(`model_${api}_select`);
        if (sel && sel.value) model = String(sel.value);
    }
    return { api, apiUrl, proxy, model };
}

function applyDomPatches(domPatches, api = '') {
    if (!domPatches || typeof domPatches !== 'object') return;
    const setVal = (el, v) => {
        if (!el) return;
        if (String(el.value ?? '') === String(v)) return;
        el.value = String(v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    if ('api-url' in domPatches) setVal($id('custom_api_url_text'), domPatches['api-url']);
    if ('proxy' in domPatches) setVal($id('openai_reverse_proxy'), domPatches.proxy);
    if ('model' in domPatches && (api === 'custom' || $id('chat_completion_source')?.value === 'custom')) {
        setVal($id('custom_model_id'), domPatches.model);
    }
}

function onConnectionSaveCapture(e) {
    if (!settings().profileGuard || !isChatCompletion()) return;
    const btn = /** @type {HTMLElement|null} */ (e.target)?.closest?.('#connection_profiles_update_button, #connection_profiles_create_button');
    if (!btn) return;

    try { document.activeElement?.blur?.(); } catch { /* ignore */ }
    for (const id of ['custom_api_url_text', 'openai_reverse_proxy', 'custom_model_id']) {
        const el = $id(id);
        if (!el || el.offsetParent === null) continue;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const liveProfile = activeCcProfile();
    const store = loadSnapshots();
    const snapshot = liveProfile ? store[liveProfile.id] ?? null : null;
    const domDraft = readDomDraft(liveProfile);
    const res = evaluatePreSaveCommit(domDraft, liveProfile, snapshot);

    if (!res.allowSave) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (res.fallbackUrl) {
            const targetId = res.field === 'proxy' ? 'openai_reverse_proxy' : 'custom_api_url_text';
            applyDomPatches({ [res.field]: res.fallbackUrl }, domDraft.api);
            const el = $id(targetId);
            if (el) el.value = res.fallbackUrl;
        }
        toast.err(`หยุดการบันทึก Connection Profile: ${reasonThai(res.reason)}${res.fallbackUrl ? ' (คืนค่า URL เดิมให้แล้ว)' : ''}`);
        return;
    }

    // Post-click commit: ensure any missed fields land on the profile and persist snapshot immediately.
    setTimeout(() => {
        try {
            const prof = activeCcProfile();
            if (!prof) return;
            let patched = false;
            for (const f of ['api-url', 'proxy', 'model']) {
                if (res.sanitized[f] !== undefined && String(prof[f] ?? '') !== res.sanitized[f]) {
                    prof[f] = res.sanitized[f];
                    patched = true;
                }
            }
            pendingCommits.set(prof.id, { savedAt: Date.now(), expected: { ...res.sanitized } });
            const curStore = loadSnapshots();
            const up = upsertProfileSnapshot(curStore, prof, { source: 'pre-save' });
            if (up.updated) saveSnapshots(up.store);
            if (patched) flushSave();
            renderSettingsState();
        } catch (err) {
            console.error(LOG, 'post-save commit', err);
        }
    }, 0);
}

function verifyLoadedProfile() {
    if (!settings().profileGuard || !isChatCompletion()) return;
    const liveProfile = activeCcProfile();
    if (!liveProfile) return;

    const store = loadSnapshots();
    const snapshot = store[liveProfile.id] ?? null;
    const pendingCommit = pendingCommits.get(liveProfile.id) ?? null;
    const domState = {};
    const urlEl = $id('custom_api_url_text');
    const proxyEl = $id('openai_reverse_proxy');
    const modelEl = $id('custom_model_id');
    if (urlEl) domState.apiUrl = urlEl.value;
    if (proxyEl) domState.proxy = proxyEl.value;
    if (modelEl && liveProfile.api === 'custom') domState.model = modelEl.value;

    const s = settings();
    const plan = planProfileHeal({
        liveProfile,
        domState,
        snapshot,
        pendingCommit,
        options: {
            autoHealCorruptedUrl: !!s.autoHealCorruptedUrl,
            autoHealPendingDrift: !!s.autoHealPendingDrift,
        },
        healHistory,
    });

    if (plan.action === 'capture') {
        const up = upsertProfileSnapshot(store, liveProfile, { source: 'verified-load' });
        if (up.updated) {
            saveSnapshots(up.store);
            renderSettingsState();
        }
        return;
    }

    if (plan.action === 'sync_dom') {
        applyDomPatches(plan.domPatches, liveProfile.api);
        return;
    }

    if (plan.action === 'heal') {
        const prevValues = {};
        for (const [k, v] of Object.entries(plan.profilePatches)) {
            prevValues[k] = liveProfile[k];
            liveProfile[k] = v;
        }
        applyDomPatches(plan.domPatches, liveProfile.api);
        flushSave();
        const isDrift = plan.reasons.includes('reverted_after_save');
        const name = esc(liveProfile.name || liveProfile.id);
        if (isDrift && globalThis.toastr?.info) {
            globalThis.toastr.info(
                `กู้ค่าของโปรไฟล์ “${name}” ที่เด้งกลับหลัง Save คืนให้แล้ว<br><small>แตะเพื่อเก็บค่าใหม่แทน</small>`,
                'Profile Guard',
                {
                    timeOut: 8000, extendedTimeOut: 4000, closeButton: true, escapeHtml: false,
                    onclick: () => {
                        pendingCommits.delete(liveProfile.id);
                        Object.assign(liveProfile, prevValues);
                        applyDomPatches(prevValues, liveProfile.api);
                        const up = upsertProfileSnapshot(loadSnapshots(), liveProfile, { source: 'user-override' });
                        if (up.updated) saveSnapshots(up.store);
                        flushSave();
                        renderSettingsState();
                        toast.ok(`เก็บค่าใหม่ของ “${name}” ลง Snapshot แล้ว`);
                    },
                },
            );
        } else {
            toast.warn(`กู้ URL ของโปรไฟล์ “${name}” คืนจาก Snapshot แล้ว (${reasonThai(plan.reasons[0])})`);
        }
        renderSettingsState();
        return;
    }

    if (plan.action === 'prompt') {
        toast.warn(`โปรไฟล์ “${esc(liveProfile.name || liveProfile.id)}” มีช่อง URL ผิดปกติ (${reasonThai(plan.reasons[0])}) และยังไม่มี Snapshot ให้กู้คืน — กรุณาตรวจสอบช่อง Server URL`);
        return;
    }

    if (plan.action === 'halt_loop') {
        toast.warn(`หยุดกู้ค่าโปรไฟล์ “${esc(liveProfile.name || liveProfile.id)}” อัตโนมัติชั่วคราว เพราะค่าถูกเปลี่ยนกลับซ้ำหลายครั้งใน 20 วินาที`);
    }
}

const verifyLoadedProfileSoon = debounce(verifyLoadedProfile, 300);

function snapshotAllProfiles() {
    let store = loadSnapshots();
    let saved = 0;
    let skipped = 0;
    for (const p of ccProfiles()) {
        const up = upsertProfileSnapshot(store, p, { source: 'manual' });
        if (up.updated) { store = up.store; saved++; }
        else if (up.reason !== 'unchanged') skipped++;
    }
    saveSnapshots(store);
    renderSettingsState();
    const total = Object.keys(store).length;
    toast.ok(`ถ่าย Snapshot แล้ว (อัปเดต ${saved} · รวม ${total} โปรไฟล์${skipped ? ` · ข้าม ${skipped} โปรไฟล์ที่ URL ผิดปกติ` : ''})`);
    return { saved, skipped, total };
}

function exportSnapshotsFile() {
    const payload = serializeSnapshots(loadSnapshots());
    downloadJson(payload, `pf-cp-snapshots-${new Date().toISOString().slice(0, 10)}.json`);
    toast.ok(`ส่งออก Snapshot ${Object.keys(payload.snapshots).length} โปรไฟล์แล้ว`);
}

function importSnapshotsFile() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
            const text = await file.text();
            const { snapshots, imported, skipped } = parseSnapshots(text);
            const merged = { ...loadSnapshots(), ...snapshots };
            saveSnapshots(merged);
            renderSettingsState();
            toast.ok(`นำเข้า Snapshot ${imported} โปรไฟล์${skipped ? ` (ข้าม ${skipped} รายการที่ไม่สมบูรณ์)` : ''}`);
        } catch (err) {
            console.error(LOG, 'import snapshots', err);
            toast.err('อ่านไฟล์ Snapshot ไม่สำเร็จ');
        }
    });
    input.click();
}

function scanAndHealAll() {
    const store = loadSnapshots();
    let healed = 0;
    let unrecoverable = 0;
    const active = activeCcProfile();
    for (const p of ccProfiles()) {
        const check = inspectApiUrl(p['api-url'], { allowEmpty: p.api !== 'custom' });
        if (check.ok) continue;
        const snap = store[p.id];
        const snapOk = snap && inspectApiUrl(snap['api-url'], { allowEmpty: p.api !== 'custom' }).ok;
        if (snapOk) {
            p['api-url'] = snap['api-url'];
            if (active && active.id === p.id) applyDomPatches({ 'api-url': snap['api-url'] }, p.api);
            healed++;
        } else {
            unrecoverable++;
        }
    }
    if (healed) flushSave();
    renderSettingsState();
    if (!healed && !unrecoverable) toast.ok('ไม่พบ Connection Profile ที่ช่อง URL พัง');
    else toast.info(`กู้คืนได้ ${healed} โปรไฟล์${unrecoverable ? ` · อีก ${unrecoverable} โปรไฟล์ยังไม่มี Snapshot` : ''}`);
    return { healed, unrecoverable };
}

function onCabCpSynced(e) {
    const id = e?.detail?.id;
    const profile = e?.detail?.profile;
    if (!id || !profile) return;
    pendingCommits.delete(id);
    const up = upsertProfileSnapshot(loadSnapshots(), profile, { source: 'cab-sync' });
    if (up.updated) {
        saveSnapshots(up.store);
        renderSettingsState();
    }
}

function onCabCpDeleted(e) {
    const id = e?.detail?.id;
    if (!id) return;
    pendingCommits.delete(id);
    const next = removeProfileSnapshot(loadSnapshots(), id);
    saveSnapshots(next);
    renderSettingsState();
}

// ---------------------------------------------------------------- keep regex scripts switched on

let enforcing = false;
const enforceRounds = new Map();
let enforceWarned = '';

const allOn = scripts => scripts.map(x => (x?.disabled ? { ...x, disabled: false } : x));
const anyOff = scripts => Array.isArray(scripts) && scripts.some(x => x?.disabled);

async function enforceRegexOn() {
    const s = settings();
    if (enforcing || (!s.scopedAlwaysOn && !s.presetScriptsAlwaysOn)) return;
    const c = ctx();
    const scopedOff = s.scopedAlwaysOn && c.characterId !== undefined && c.characterId !== null && !c.groupId
        && anyOff(c.characters?.[c.characterId]?.data?.extensions?.regex_scripts);
    const presetOff = s.presetScriptsAlwaysOn && isChatCompletion()
        && anyOff(presetManager()?.readPresetExtensionField({ path: 'regex_scripts' }));
    if (!scopedOff && !presetOff) return;
    const key = String(c.chatId ?? '');
    if (looping(enforceRounds, key)) {
        if (enforceWarned !== key) {
            enforceWarned = key;
            console.warn(LOG, 'regex scripts keep getting switched off again; stopped switching them on for this chat');
            toast.warn('regex ของการ์ด/preset ถูกปิดซ้ำทุกครั้งที่เปิดกลับ หยุดเปิดกลับให้ในแชทนี้แล้ว กันหน้าค้าง');
        }
        return;
    }
    enforcing = true;
    const turnedOn = [];
    try {
        if (s.scopedAlwaysOn && c.characterId !== undefined && c.characterId !== null && !c.groupId) {
            const scripts = c.characters?.[c.characterId]?.data?.extensions?.regex_scripts;
            if (anyOff(scripts)) {
                await c.writeExtensionField(c.characterId, 'regex_scripts', allOn(scripts));
                turnedOn.push(`scoped ${scripts.filter(x => x?.disabled).length}`);
            }
        }
        const pm = presetManager();
        if (s.presetScriptsAlwaysOn && pm && isChatCompletion()) {
            const scripts = pm.readPresetExtensionField({ path: 'regex_scripts' });
            if (anyOff(scripts)) {
                await pm.writePresetExtensionField({ path: 'regex_scripts', value: allOn(scripts) });
                turnedOn.push(`preset ${scripts.filter(x => x?.disabled).length}`);
            }
        }
        if (turnedOn.length) {
            console.log(LOG, 'regex scripts switched back on:', turnedOn.join(', '));
            await c.reloadCurrentChat();
        }
    } catch (e) {
        console.error(LOG, 'could not switch regex scripts on', e);
    } finally {
        enforcing = false;
    }
}

const enforceRegexOnSoon = debounce(enforceRegexOn, 400);

// ---------------------------------------------------------------- connection profile preset cleanup (1-step undo)

async function cleanProfilePresets() {
    const field = 'preset';
    const targets = ccProfiles().filter(p => p[field] !== undefined || !(p.exclude ?? []).includes(field));
    if (!targets.length) {
        toast.info('ไม่มี Connection Profile ที่เก็บ Settings Preset ไว้แล้ว');
        return;
    }
    const withValues = ccProfiles().filter(p => p[field] !== undefined);
    const ok = await ctx().Popup.show.confirm(
        'ล้าง Settings Preset ออกจาก Connection Profile',
        `จะลบ <b>Settings Preset</b> ออกจาก Chat Completion profile ทั้งหมด (${withValues.length} โปรไฟล์ที่มีค่านี้อยู่) และตั้งไม่ให้บันทึกค่านี้อีกเวลากด Update เพื่อไม่ให้ทับล็อกแชท<br><small>กดย้อนกลับได้จากหน้าตั้งค่านี้</small>`,
    );
    if (!ok) return;
    const backup = [];
    for (const p of targets) {
        const entry = { id: p.id, values: {}, exclude: Array.isArray(p.exclude) ? [...p.exclude] : null };
        if (p[field] !== undefined) entry.values[field] = p[field];
        delete p[field];
        p.exclude = [...new Set([...(p.exclude ?? []), field])];
        backup.push(entry);
    }
    settings().lastCleanup = { at: Date.now(), fields: [field], entries: backup };
    save();
    renderSettingsState();
    toast.ok(`ล้าง Settings Preset ออกจาก ${withValues.length} โปรไฟล์แล้ว`);
}

function undoCleanup() {
    const s = settings();
    const last = s.lastCleanup;
    if (!last) return;
    const profiles = ctx().extensionSettings?.connectionManager?.profiles ?? [];
    let n = 0;
    for (const entry of last.entries) {
        const p = profiles.find(x => x.id === entry.id);
        if (!p) continue;
        Object.assign(p, entry.values);
        if (entry.exclude) p.exclude = entry.exclude; else delete p.exclude;
        n++;
    }
    s.lastCleanup = null;
    save();
    renderSettingsState();
    toast.ok(`คืนค่าให้ ${n} โปรไฟล์แล้ว`);
}

// ---------------------------------------------------------------- settings panel

function renderSettings() {
    const host = $id('extensions_settings2') ?? $id('extensions_settings');
    if (!host || $id('pf_settings')) return;
    const s = settings();
    host.insertAdjacentHTML('beforeend', `
    <div id="pf_settings" class="pf_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Preset Formatting <small class="pf_version">v${VERSION}</small></b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="pf_set_title">ล็อก preset ประจำแชท</div>
                <label class="checkbox_label"><input type="checkbox" id="pf_chatlock"> เปิดแชทที่ล็อกไว้แล้วสลับไป preset นั้นให้</label>
                <div id="pf_lock_row" class="pf_set_row">
                    <span id="pf_lock_state"></span>
                    <div id="pf_lock_toggle" class="menu_button"></div>
                </div>
                <small class="pf_note">ล็อกแค่ preset ไม่แตะ connection · กดหมุดข้างช่อง preset บน Chat Top Bar หรือพิมพ์ <code>/preset-lock</code> ก็ได้ · branch ที่แตกจากแชทจะได้ล็อกเดิมติดไปด้วย</small>
                <small id="pf_lock_stcl" class="pf_note pf_warn" hidden>Character Locks (STCL) เปิด "Remember per chat" อยู่ มันจะสลับ preset ตามที่ตัวเองจำไว้ แย่งกับล็อกนี้และทำให้แชทรีโหลดซ้ำ ปิด Remember per chat ของ STCL ถ้าจะใช้ล็อกของที่นี่</small>
                <div class="pf_set_row">
                    <span id="pf_bind_state"></span>
                    <div id="pf_bind_toggle" class="menu_button"></div>
                </div>

                <div class="pf_set_title">ย้ายล็อก preset เก่า → ใหม่</div>
                <label class="checkbox_label"><input type="checkbox" id="pf_askimport"> นำเข้า preset แล้วถามว่าเป็นเวอร์ชันใหม่ของตัวไหน</label>
                <small class="pf_note">เมื่อแทนที่หรือเปลี่ยนชื่อ preset ระบบจะจำคู่ไว้ให้เอง แชทที่ล็อกชื่อเดิมจะย้ายมาชื่อใหม่อัตโนมัติเมื่อเปิดแชท หรือเพิ่มคู่เองด้านล่างก็ได้</small>
                <div class="pf_btns">
                    <div id="pf_replace_cur" class="menu_button" title="ให้ preset ปัจจุบันมาแทนตัวเก่าโดยคงชื่อใหม่ไว้ ล็อกแชทเดิมจะย้ายตามอัตโนมัติ"><i class="fa-solid fa-code-compare"></i> เป็นเวอร์ชันใหม่ของ…</div>
                </div>
                <div id="pf_redir_list" class="pf_redir_list"></div>
                <div class="pf_redir_form">
                    <div class="pf_redir_field">
                        <span class="pf_redir_lbl">เก่า</span>
                        <input type="text" id="pf_redir_from" class="text_pole" list="pf_redir_from_list" placeholder="ชื่อ preset เก่า">
                        <datalist id="pf_redir_from_list"></datalist>
                    </div>
                    <div class="pf_redir_field">
                        <span class="pf_redir_lbl">ใหม่</span>
                        <select id="pf_redir_to" class="text_pole"></select>
                        <div id="pf_redir_add" class="menu_button" title="เพิ่มการย้ายล็อกแชทอัตโนมัติ"><i class="fa-solid fa-plus"></i> เพิ่ม</div>
                    </div>
                </div>

                <div class="pf_set_title">ป้องกัน Connection Profile (Profile Guard)</div>
                <label class="checkbox_label"><input type="checkbox" id="pf_guard_on"> เปิด Profile Guard (กันช่อง URL เป็น API key + บังคับบันทึกค่าก่อนเซฟ)</label>
                <label class="checkbox_label"><input type="checkbox" id="pf_guard_heal_url"> แก้ URL ที่พังคืนจาก Snapshot อัตโนมัติ</label>
                <label class="checkbox_label"><input type="checkbox" id="pf_guard_heal_drift"> กู้ค่าที่เด้งกลับอัตโนมัติหลังกด Save</label>
                <div id="pf_snap_status" class="pf_status_line">Snapshot ที่บันทึกไว้: 0 โปรไฟล์</div>
                <div class="pf_btns">
                    <div id="pf_snap_now" class="menu_button"><i class="fa-solid fa-camera"></i> ถ่าย Snapshot ตอนนี้</div>
                    <div id="pf_snap_export" class="menu_button"><i class="fa-solid fa-download"></i> ส่งออก JSON</div>
                    <div id="pf_snap_import" class="menu_button"><i class="fa-solid fa-upload"></i> นำเข้า JSON</div>
                    <div id="pf_snap_heal" class="menu_button"><i class="fa-solid fa-kit-medical"></i> ตรวจและกู้ค่าที่พัง</div>
                </div>
                <small class="pf_note">ล้าง Settings Preset ออกจาก Connection Profile เพื่อไม่ให้การสลับท่อเชื่อมต่อมาทับล็อกแชท (<span id="pf_clean_count">0 โปรไฟล์</span>)</small>
                <div class="pf_btns">
                    <div id="pf_clean_run" class="menu_button"><i class="fa-solid fa-broom"></i> ล้าง Settings Preset ออกจากทุก Connection Profile</div>
                    <div id="pf_clean_undo" class="menu_button" hidden><i class="fa-solid fa-rotate-left"></i> ย้อนกลับ</div>
                </div>

                <div class="pf_set_title">Regex scripts</div>
                <label class="checkbox_label"><input type="checkbox" id="pf_scoped_on"> เปิด Scoped scripts (regex ในการ์ดตัวละคร) เสมอ</label>
                <label class="checkbox_label"><input type="checkbox" id="pf_presetrx_on"> เปิด Preset scripts (regex ในไฟล์ preset) เสมอ</label>
                <label class="checkbox_label"><input type="checkbox" id="pf_notify"> แจ้งเตือนเมื่อย้ายล็อกแชทอัตโนมัติ</label>

                <div class="pf_set_title">เวอร์ชัน &amp; อัปเดต</div>
                <div class="pf_btns">
                    <div id="pf_reload" class="menu_button"><i class="fa-solid fa-rotate"></i> โหลดเวอร์ชันล่าสุด</div>
                </div>
            </div>
        </div>
    </div>`);

    const bind = (id, key, after) => {
        const el = /** @type {HTMLInputElement} */ ($id(id));
        el.checked = !!s[key];
        el.addEventListener('change', () => { s[key] = el.checked; save(); after?.(); });
    };
    bind('pf_chatlock', 'chatLock', () => { syncLockUi(); applyChatLockSoon(); });
    bind('pf_askimport', 'askOnImport');
    bind('pf_guard_on', 'profileGuard');
    bind('pf_guard_heal_url', 'autoHealCorruptedUrl');
    bind('pf_guard_heal_drift', 'autoHealPendingDrift');
    bind('pf_scoped_on', 'scopedAlwaysOn', enforceRegexOn);
    bind('pf_presetrx_on', 'presetScriptsAlwaysOn', enforceRegexOn);
    bind('pf_notify', 'notify');

    $id('pf_lock_toggle').addEventListener('click', () => toggleChatLock());
    $id('pf_replace_cur').addEventListener('click', () => offerReplace(currentPresetName()));

    $id('pf_redir_add').addEventListener('click', async () => {
        const fromEl = /** @type {HTMLInputElement} */ ($id('pf_redir_from'));
        const toEl = /** @type {HTMLSelectElement} */ ($id('pf_redir_to'));
        const from = fromEl.value.trim();
        const to = toEl.value.trim();
        if (!from || !to) { toast.info('ใส่ชื่อ preset เก่าและเลือกตัวใหม่ก่อน'); return; }
        if (from === to) { toast.info('ชื่อเก่ากับชื่อใหม่เหมือนกัน'); return; }
        await migratePresetReferences(from, to);
        fromEl.value = '';
        applyChatLockSoon();
        toast.ok(`แชทที่ล็อก “${esc(from)}” จะย้ายมาเป็น “${esc(to)}” อัตโนมัติเมื่อเปิด`);
    });
    $id('pf_redir_list').addEventListener('click', e => {
        const btn = /** @type {HTMLElement|null} */ (e.target)?.closest?.('.pf_redir_del');
        if (!btn) return;
        const from = btn.dataset.from;
        if (!from) return;
        settings().redirects = removeRedirect(settings().redirects, from);
        save();
        renderSettingsState();
        toast.info(`ยกเลิกการย้ายล็อกของ “${esc(from)}” แล้ว`);
    });

    $id('pf_snap_now').addEventListener('click', snapshotAllProfiles);
    $id('pf_snap_export').addEventListener('click', exportSnapshotsFile);
    $id('pf_snap_import').addEventListener('click', importSnapshotsFile);
    $id('pf_snap_heal').addEventListener('click', scanAndHealAll);
    $id('pf_clean_run').addEventListener('click', cleanProfilePresets);
    $id('pf_clean_undo').addEventListener('click', undoCleanup);
    $id('pf_reload').addEventListener('click', reloadWithFreshFiles);

    $id('pf_bind_toggle').addEventListener('click', () => {
        const label = document.querySelector('label[for="bind_preset_to_connection"]');
        if (label) label.click(); else $('#bind_preset_to_connection').prop('checked', (_, v) => !v).trigger('input');
        setTimeout(renderSettingsState, 50);
    });
    $('#bind_preset_to_connection').on('input change', () => setTimeout(renderSettingsState, 0));

    $id('pf_settings').querySelector('.inline-drawer-toggle').addEventListener('click', () => setTimeout(renderSettingsState, 0));
    renderSettingsState();
}

function renderRedirectsUi() {
    const list = $id('pf_redir_list');
    if (list) {
        const entries = Object.entries(normalizeRedirects(settings().redirects));
        list.innerHTML = entries.length
            ? entries.map(([from, to]) => `
                <div class="pf_redir_item">
                    <span class="pf_redir_pair"><b>${esc(from)}</b> <i class="fa-solid fa-arrow-right"></i> <b>${esc(to)}</b></span>
                    <div class="menu_button pf_redir_del" data-from="${esc(from)}" title="ลบคู่นี้"><i class="fa-solid fa-xmark"></i></div>
                </div>`).join('')
            : '<small class="pf_note">ยังไม่มีรายการย้ายล็อก</small>';
    }
    const pm = presetManager();
    const presets = pm?.getAllPresets?.().filter(Boolean) ?? [];
    const curLock = chatLock();
    const fromOpts = curLock && !presets.includes(curLock) ? [curLock, ...presets] : presets;
    const dl = $id('pf_redir_from_list');
    if (dl) dl.innerHTML = fromOpts.map(n => `<option value="${esc(n)}"></option>`).join('');
    const toSel = /** @type {HTMLSelectElement|null} */ ($id('pf_redir_to'));
    if (toSel) {
        const prev = toSel.value;
        const cur = currentPresetName();
        toSel.innerHTML = presets.length
            ? presets.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('')
            : '<option value="">(ยังไม่มี preset)</option>';
        if (prev && presets.includes(prev)) toSel.value = prev;
        else if (cur && presets.includes(cur)) toSel.value = cur;
    }
}

function renderSettingsState() {
    if (!$id('pf_settings')) return;
    const bound = !!(/** @type {HTMLInputElement} */ ($id('bind_preset_to_connection'))?.checked);
    $id('pf_bind_state').innerHTML = bound
        ? '<i class="fa-solid fa-link pf_bad_text"></i> <b>ผูกอยู่</b> — เปลี่ยน preset แล้ว connection จะเปลี่ยนตาม'
        : '<i class="fa-solid fa-link-slash pf_good_text"></i> <b>ไม่ผูก</b> — เปลี่ยน preset แล้ว connection อยู่นิ่ง';
    $id('pf_bind_toggle').innerHTML = bound ? '<i class="fa-solid fa-link-slash"></i> เลิกผูก' : '<i class="fa-solid fa-link"></i> ผูกกลับ';

    const snapCount = Object.keys(loadSnapshots()).length;
    const snapEl = $id('pf_snap_status');
    if (snapEl) snapEl.textContent = `Snapshot ที่บันทึกไว้: ${snapCount} โปรไฟล์`;

    const presetCount = ccProfiles().filter(p => p.preset !== undefined).length;
    const cleanCountEl = $id('pf_clean_count');
    if (cleanCountEl) cleanCountEl.textContent = presetCount ? `${presetCount} โปรไฟล์ที่มีค่านี้อยู่` : 'ไม่มีโปรไฟล์ที่มีค่านี้อยู่';

    const last = settings().lastCleanup;
    const undo = $id('pf_clean_undo');
    if (undo) {
        undo.hidden = !last;
        if (last) undo.title = `ย้อนการล้าง Settings Preset เมื่อ ${new Date(last.at).toLocaleString()}`;
    }

    syncLockUi();
    renderRedirectsUi();
}

// ---------------------------------------------------------------- stale-code check

let versionCheckedAt = 0;
let versionToastShown = false;

async function checkForNewVersion() {
    if (versionToastShown || Date.now() - versionCheckedAt < 10 * 60_000) return;
    versionCheckedAt = Date.now();
    let remote;
    try {
        const res = await fetch(new URL('manifest.json', BASE_URL), { cache: 'no-store' });
        if (!res.ok) return;
        remote = String((await res.json())?.version ?? '');
    } catch { return; }
    if (!remote || remote === VERSION) return;
    versionToastShown = true;
    globalThis.toastr?.info(`ติดตั้ง v${esc(remote)} ไว้แล้ว แต่หน้านี้ยังรัน v${VERSION} อยู่<br>แตะที่นี่เพื่อโหลดเวอร์ชันใหม่`, 'Preset Formatting', {
        timeOut: 0, extendedTimeOut: 0, closeButton: true, escapeHtml: false,
        onclick: () => reloadWithFreshFiles(),
    });
}

async function reloadWithFreshFiles() {
    try {
        await Promise.all(['index.js', 'lib.js', 'style.css', 'manifest.json'].map(f =>
            fetch(new URL(f, BASE_URL), { cache: 'reload' }).catch(() => null)));
    } finally {
        location.reload();
    }
}

// ---------------------------------------------------------------- init

function init() {
    if (globalThis.PresetFormatting) return; // loaded twice
    settings();
    renderSettings();
    hardenInputs();

    const { eventSource, event_types: E } = ctx();
    if (E.PRESET_CHANGED) {
        eventSource.on(E.PRESET_CHANGED, onPresetChanged);
        eventSource.on(E.PRESET_CHANGED, () => enforceRegexOnSoon());
    }
    if (E.OAI_PRESET_CHANGED_AFTER) eventSource.on(E.OAI_PRESET_CHANGED_AFTER, () => syncLockUi());
    if (E.CHAT_CHANGED) {
        eventSource.on(E.CHAT_CHANGED, () => enforceRegexOnSoon());
        eventSource.on(E.CHAT_CHANGED, () => { syncLockUi(); applyChatLockSoon(); });
    }
    if (E.OAI_PRESET_IMPORT_READY) eventSource.on(E.OAI_PRESET_IMPORT_READY, onPresetImportReady);
    if (E.MAIN_API_CHANGED) eventSource.on(E.MAIN_API_CHANGED, () => { hardenInputs(); syncLockUi(); });
    if (E.PRESET_RENAMED) eventSource.on(E.PRESET_RENAMED, onPresetRenamed);
    if (E.PRESET_DELETED) eventSource.on(E.PRESET_DELETED, () => { syncLockUi(); renderSettingsState(); });
    if (E.CONNECTION_PROFILE_LOADED) eventSource.on(E.CONNECTION_PROFILE_LOADED, () => { hardenInputs(); verifyLoadedProfileSoon(); });

    document.addEventListener('click', onConnectionSaveCapture, true);
    document.addEventListener('chatautobackup:cp-synced', onCabCpSynced);
    document.addEventListener('chatautobackup:cp-deleted', onCabCpDeleted);

    const apiBlock = $id('rm_api_block');
    if (apiBlock) new MutationObserver(() => hardenInputs()).observe(apiBlock, { childList: true, subtree: true });

    registerCommands();
    let started = false;
    const start = () => {
        if (started) return;
        started = true;
        hardenInputs();
        renderSettingsState();
        applyChatLockSoon();
        verifyLoadedProfileSoon();
    };
    if (E.APP_READY) eventSource.once(E.APP_READY, start);
    setTimeout(start, 8000);

    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForNewVersion(); });
    setTimeout(checkForNewVersion, 3000);

    globalThis.PresetFormatting = {
        VERSION,
        checkForNewVersion,
        reloadWithFreshFiles,
        settings,
        getChatLock: chatLock,
        setChatLock,
        toggleChatLock,
        getChatLockState,
        applyChatLock,
        replacePreset,
        offerReplace,
        resolveRedirect: name => resolveRedirect(name, settings().redirects),
        migratePresetReferences,
        guard: {
            getSnapshots: loadSnapshots,
            snapshotAll: snapshotAllProfiles,
            exportSnapshots: exportSnapshotsFile,
            importSnapshots: importSnapshotsFile,
            scanAndHeal: scanAndHealAll,
            hardenInputs,
        },
    };
    console.log(LOG, 'loaded', `v${VERSION}`);
}

if (typeof jQuery === 'function') jQuery(init); else init();
