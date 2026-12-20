/*
 * Preset Formatting — pure logic (no DOM, no SillyTavern imports)
 *
 * Version-name matching and preset redirect/migration helpers so newer versions
 * of a preset can keep their own name while chat locks and profiles follow along.
 */

/** Name with version numbers and punctuation stripped, to match versions of the same preset. */
export function presetKey(name) {
    return String(name ?? '').toLowerCase()
        .replace(/(^|[^a-z0-9])v(?:er(?:sion)?)?\.?\s*\d+(?:[._-]\d+)*[a-z]?(?=$|[^a-z0-9])/g, '$1 ')
        .replace(/\d+(?:[._]\d+)+/g, ' ')
        .replace(/[\s\-_.,()[\]{}]+\d*\s*$/g, ' ')
        .replace(/[\s\-_.,()[\]{}]+/g, ' ')
        .trim();
}

/** True when two different preset names look like versions of the same preset. */
export function isSamePresetFamily(a, b) {
    if (!a || !b || a === b) return false;
    const ka = presetKey(a);
    const kb = presetKey(b);
    if (!ka || !kb) return false;
    if (ka === kb) return true;
    const shorter = Math.min(ka.length, kb.length);
    return shorter >= 4 && (ka.startsWith(kb) || kb.startsWith(ka));
}

/** Guess which preset in `names` is another version of `targetName`. */
export function guessOlder(targetName, names) {
    const k = presetKey(targetName);
    if (!k) return '';
    return names.find(n => n !== targetName && presetKey(n) === k)
        ?? names.find(n => n !== targetName && presetKey(n).length >= 4 && (k.startsWith(presetKey(n)) || presetKey(n).startsWith(k)))
        ?? '';
}

/** Keep only valid oldName -> newName string entries without self-loops. */
export function normalizeRedirects(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw)) {
        const from = typeof k === 'string' ? k.trim() : '';
        const to = typeof v === 'string' ? v.trim() : '';
        if (from && to && from !== to) out[from] = to;
    }
    return out;
}

/**
 * Record `oldName -> newName`, flattening any earlier chain pointing at `oldName`
 * and clearing any outgoing redirect on `newName` so cycles cannot form.
 */
export function setRedirect(redirects, oldName, newName) {
    const out = normalizeRedirects(redirects);
    const from = typeof oldName === 'string' ? oldName.trim() : '';
    const to = typeof newName === 'string' ? newName.trim() : '';
    if (!from || !to || from === to) return out;

    delete out[to];
    for (const [k, v] of Object.entries(out)) {
        if (v === from) {
            if (k === to) delete out[k];
            else out[k] = to;
        }
    }
    out[from] = to;
    return out;
}

/** Remove one redirect entry by its old preset name. */
export function removeRedirect(redirects, oldName) {
    const out = normalizeRedirects(redirects);
    const from = typeof oldName === 'string' ? oldName.trim() : '';
    if (from) delete out[from];
    return out;
}

/** Follow redirect chains safely (guards against hand-edited cycles). */
export function resolveRedirect(name, redirects) {
    if (typeof name !== 'string' || !name) return '';
    if (!redirects || typeof redirects !== 'object') return name;
    let cur = name;
    const seen = new Set([cur]);
    while (typeof redirects[cur] === 'string' && redirects[cur]) {
        const next = redirects[cur];
        if (seen.has(next)) break;
        seen.add(next);
        cur = next;
    }
    return cur;
}

/** Parse SillyTavern's PRESET_RENAMED event payload for Chat Completion presets. */
export function parsePresetRenamedEvent(e, arg2) {
    if (e && typeof e === 'object') {
        if (e.apiId && e.apiId !== 'openai') return null;
        const oldName = typeof e.oldName === 'string' ? e.oldName : (typeof e.old === 'string' ? e.old : '');
        const newName = typeof e.newName === 'string' ? e.newName : (typeof e.name === 'string' ? e.name : '');
        if (oldName && newName && oldName !== newName) return { oldName, newName };
        return null;
    }
    if (typeof e === 'string' && typeof arg2 === 'string' && e && arg2 && e !== arg2) {
        return { oldName: e, newName: arg2 };
    }
    return null;
}

/**
 * Rewrite `p.preset` on Chat Completion connection profiles whose preset has a redirect.
 * @param {Array<object>} profiles
 * @param {Record<string, string>} redirects
 * @param {(name: string) => boolean} [exists] optional check that the target preset exists
 * @returns {number} number of updated profiles
 */
export function migrateProfilePresets(profiles, redirects, exists = null) {
    if (!Array.isArray(profiles)) return 0;
    let count = 0;
    for (const p of profiles) {
        if (!p || p.mode !== 'cc' || typeof p.preset !== 'string' || !p.preset) continue;
        const target = resolveRedirect(p.preset, redirects);
        if (!target || target === p.preset) continue;
        if (typeof exists === 'function' && !exists(target)) continue;
        p.preset = target;
        count++;
    }
    return count;
}

// ---------------------------------------------------------------- connection profile guard

export const GUARDED_FIELDS = Object.freeze(['id', 'name', 'mode', 'api', 'api-url', 'model', 'proxy']);

const API_KEY_PREFIX_RE = /^(?:sk-|AIza|gsk_|xai-|hf_)/;
const BEARER_PREFIX_RE = /^bearer\s+/i;
const BARE_TOKEN_RE = /^[A-Za-z0-9_-]{24,}$/;

function looksLikeKeyValue(v) {
    const s = String(v ?? '').trim();
    if (!s) return false;
    return API_KEY_PREFIX_RE.test(s) || BEARER_PREFIX_RE.test(s) || BARE_TOKEN_RE.test(s);
}

/**
 * Inspect an `api-url` or `proxy` value to catch API keys accidentally pasted or
 * AutoFilled into URL fields, or malformed endpoints.
 */
export function inspectApiUrl(raw, { allowEmpty = true } = {}) {
    if (raw == null) {
        return allowEmpty
            ? { ok: true, reason: 'empty', normalized: '' }
            : { ok: false, reason: 'empty_required', normalized: '' };
    }
    const s = String(raw).trim();
    if (!s) {
        return allowEmpty
            ? { ok: true, reason: 'empty', normalized: '' }
            : { ok: false, reason: 'empty_required', normalized: '' };
    }
    if (BEARER_PREFIX_RE.test(s) || API_KEY_PREFIX_RE.test(s)) {
        return { ok: false, reason: 'looks_like_api_key', normalized: s };
    }
    if (/\s/.test(s)) {
        return { ok: false, reason: 'contains_whitespace', normalized: s };
    }
    if (!s.includes('://') && BARE_TOKEN_RE.test(s)) {
        return { ok: false, reason: 'looks_like_api_key', normalized: s };
    }
    if (!/^https?:\/\//i.test(s)) {
        return { ok: false, reason: 'missing_scheme', normalized: s };
    }
    let url;
    try { url = new URL(s); } catch {
        return { ok: false, reason: 'invalid_url', normalized: s };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { ok: false, reason: 'invalid_url', normalized: s };
    }
    const host = url.hostname.toLowerCase();
    const isIpv6 = /^\[[0-9a-f:]+\]$/.test(host);
    if (!host || (host !== 'localhost' && !isIpv6 && (!host.includes('.') || host === '.'))) {
        return { ok: false, reason: 'invalid_host', normalized: s };
    }
    for (const part of [url.username, url.password]) {
        if (!part) continue;
        let decoded = part;
        try { decoded = decodeURIComponent(part); } catch { /* keep raw */ }
        if (looksLikeKeyValue(part) || looksLikeKeyValue(decoded)) {
            return { ok: false, reason: 'embedded_key', normalized: s };
        }
    }
    return { ok: true, reason: 'ok', normalized: s };
}

/** Extract allowlisted string fields for a Chat Completion (`mode === 'cc'`) profile. */
export function extractProfileSnapshot(profile) {
    if (!profile || typeof profile !== 'object') return null;
    const id = typeof profile.id === 'string' ? profile.id.trim() : '';
    if (!id || profile.mode !== 'cc') return null;
    const out = {};
    for (const f of GUARDED_FIELDS) {
        const v = profile[f];
        if (f === 'api-url') out[f] = typeof v === 'string' ? v.trim() : '';
        else if (f === 'id') out[f] = id;
        else out[f] = typeof v === 'string' ? v : '';
    }
    return out;
}

/** Insert or update a profile snapshot, refusing to overwrite with a poisoned URL. */
export function upsertProfileSnapshot(store, profile, { now = Date.now(), source = 'verified-load', allowEmptyCustomUrl = false } = {}) {
    const base = store && typeof store === 'object' ? store : {};
    const snap = extractProfileSnapshot(profile);
    if (!snap) return { store: base, updated: false, reason: 'invalid_profile', check: null };
    const check = inspectApiUrl(snap['api-url'], { allowEmpty: snap.api !== 'custom' || allowEmptyCustomUrl });
    if (!check.ok) return { store: base, updated: false, reason: check.reason, check };
    snap['api-url'] = check.normalized;
    const prev = base[snap.id];
    if (prev && GUARDED_FIELDS.every(f => String(prev[f] ?? '') === String(snap[f] ?? ''))) {
        return { store: base, updated: false, reason: 'unchanged', check };
    }
    const next = {
        ...base,
        [snap.id]: {
            ...snap,
            savedAt: now,
            revision: (Number(prev?.revision) || 0) + 1,
            source: String(source || 'verified-load'),
        },
    };
    return { store: next, updated: true, reason: 'ok', check };
}

/** Return a copy of `store` without `id`. */
export function removeProfileSnapshot(store, id) {
    const out = { ...(store && typeof store === 'object' ? store : {}) };
    if (id && id in out) delete out[id];
    return out;
}

/** Serialize snapshot store into versioned JSON payload (allowlisted fields only). */
export function serializeSnapshots(store) {
    const snapshots = {};
    for (const [id, entry] of Object.entries(store || {})) {
        const snap = extractProfileSnapshot(entry);
        if (!snap) continue;
        snapshots[id] = {
            ...snap,
            savedAt: Number(entry.savedAt) || 0,
            revision: Number(entry.revision) || 1,
            source: typeof entry.source === 'string' ? entry.source : 'verified-load',
        };
    }
    return { version: 1, snapshots };
}

/** Parse and sanitize exported/stored snapshot JSON, skipping invalid or poisoned entries. */
export function parseSnapshots(rawJson) {
    let parsed = rawJson;
    if (typeof rawJson === 'string') {
        try { parsed = JSON.parse(rawJson); } catch { return { snapshots: {}, imported: 0, skipped: 0 }; }
    }
    const map = parsed && typeof parsed === 'object'
        ? (parsed.snapshots && typeof parsed.snapshots === 'object' ? parsed.snapshots : null)
        : null;
    if (!map) return { snapshots: {}, imported: 0, skipped: 0 };
    const snapshots = {};
    let imported = 0;
    let skipped = 0;
    for (const entry of Object.values(map)) {
        const snap = extractProfileSnapshot(entry);
        if (!snap) { skipped++; continue; }
        const check = inspectApiUrl(snap['api-url'], { allowEmpty: snap.api !== 'custom' });
        if (!check.ok) { skipped++; continue; }
        snap['api-url'] = check.normalized;
        snapshots[snap.id] = {
            ...snap,
            savedAt: Number(entry.savedAt) || 0,
            revision: Number(entry.revision) || 1,
            source: typeof entry.source === 'string' ? entry.source : 'import',
        };
        imported++;
    }
    return { snapshots, imported, skipped };
}

/** Evaluate DOM draft values before allowing Connection Manager Save/Update to proceed. */
export function evaluatePreSaveCommit(domDraft, liveProfile = null, existingSnapshot = null) {
    const api = String(domDraft?.api ?? liveProfile?.api ?? '').trim();
    const urlCheck = inspectApiUrl(domDraft?.apiUrl, { allowEmpty: api !== 'custom' });
    if (!urlCheck.ok) {
        let fallbackUrl = '';
        for (const cand of [existingSnapshot?.['api-url'], liveProfile?.['api-url']]) {
            if (!cand) continue;
            const c = inspectApiUrl(cand, { allowEmpty: false });
            if (c.ok) { fallbackUrl = c.normalized; break; }
        }
        return { allowSave: false, reason: urlCheck.reason, field: 'api-url', fallbackUrl };
    }
    const proxyCheck = inspectApiUrl(domDraft?.proxy, { allowEmpty: true });
    if (!proxyCheck.ok) {
        let fallbackUrl = '';
        for (const cand of [existingSnapshot?.proxy, liveProfile?.proxy]) {
            if (!cand) continue;
            const c = inspectApiUrl(cand, { allowEmpty: false });
            if (c.ok) { fallbackUrl = c.normalized; break; }
        }
        return { allowSave: false, reason: proxyCheck.reason, field: 'proxy', fallbackUrl };
    }
    const sanitized = {
        'api-url': urlCheck.normalized,
        proxy: proxyCheck.normalized,
        model: String(domDraft?.model ?? '').trim(),
    };
    const profilePatches = {};
    if (liveProfile && typeof liveProfile === 'object') {
        for (const f of ['api-url', 'proxy', 'model']) {
            if (String(liveProfile[f] ?? '') !== sanitized[f]) {
                profilePatches[f] = sanitized[f];
            }
        }
    }
    return { allowSave: true, reason: 'ok', sanitized, profilePatches };
}

/** Sliding-window loop detector: returns true when `profileId` exceeds `limit` heals within `windowMs`. */
export function isHealLooping(historyMap, profileId, { now = Date.now(), limit = 3, windowMs = 20_000 } = {}) {
    if (!historyMap || !profileId) return false;
    const recent = (historyMap.get(profileId) ?? []).filter(t => now - t < windowMs);
    recent.push(now);
    historyMap.set(profileId, recent);
    return recent.length > limit;
}

/**
 * Decide how to reconcile a loaded connection profile against its local snapshot, DOM state,
 * and any recent local save (`pendingCommit`), without ping-ponging across Chat-AutoBackup syncs.
 */
export function planProfileHeal({ liveProfile, domState = null, snapshot = null, pendingCommit = null, options = {}, healHistory = new Map() }) {
    const {
        autoHealCorruptedUrl = true,
        autoHealPendingDrift = true,
        pendingWindowMs = 60_000,
        now = Date.now(),
    } = options || {};

    if (!liveProfile || liveProfile.mode !== 'cc') {
        return { action: 'noop', reasons: [], profilePatches: {}, domPatches: {} };
    }

    const allowEmptyUrl = liveProfile.api !== 'custom';
    const liveUrlCheck = inspectApiUrl(liveProfile['api-url'], { allowEmpty: allowEmptyUrl });

    // Case A: Corrupted liveProfile['api-url']
    if (!liveUrlCheck.ok) {
        const snapValid = snapshot && inspectApiUrl(snapshot['api-url'], { allowEmpty: allowEmptyUrl }).ok;
        if (snapValid) {
            if (autoHealCorruptedUrl) {
                if (isHealLooping(healHistory, liveProfile.id, { now })) {
                    return { action: 'halt_loop', reasons: [liveUrlCheck.reason], profilePatches: {}, domPatches: {} };
                }
                const restored = String(snapshot['api-url'] ?? '');
                return {
                    action: 'heal',
                    reasons: [liveUrlCheck.reason],
                    profilePatches: { 'api-url': restored },
                    domPatches: { 'api-url': restored },
                };
            }
            return { action: 'prompt', reasons: [liveUrlCheck.reason], profilePatches: {}, domPatches: {} };
        }
        return { action: 'prompt', reasons: [liveUrlCheck.reason], profilePatches: {}, domPatches: {} };
    }

    // Case B: Clean liveProfile, no snapshot yet
    if (!snapshot) {
        return { action: 'capture', reasons: ['initial'], profilePatches: {}, domPatches: {} };
    }

    // Case C: Clean liveProfile differs from snapshot (Drift)
    const liveSnap = extractProfileSnapshot(liveProfile);
    const differs = liveSnap && GUARDED_FIELDS.some(f => String(liveSnap[f] ?? '') !== String(snapshot[f] ?? ''));
    if (differs) {
        const withinPending = pendingCommit
            && pendingCommit.expected
            && (now - Number(pendingCommit.savedAt || 0)) <= pendingWindowMs;
        if (withinPending) {
            const reverted = {};
            for (const f of ['api-url', 'model', 'proxy']) {
                if (pendingCommit.expected[f] !== undefined && String(liveProfile[f] ?? '') !== String(pendingCommit.expected[f])) {
                    reverted[f] = String(pendingCommit.expected[f]);
                }
            }
            if (Object.keys(reverted).length && autoHealPendingDrift) {
                if (isHealLooping(healHistory, liveProfile.id, { now })) {
                    return { action: 'halt_loop', reasons: ['reverted_after_save'], profilePatches: {}, domPatches: {} };
                }
                return {
                    action: 'heal',
                    reasons: ['reverted_after_save'],
                    profilePatches: reverted,
                    domPatches: { ...reverted },
                };
            }
        }
        // Legitimate external change (e.g. synced from another device via Chat-AutoBackup) -> adopt without ping-pong
        return { action: 'capture', reasons: ['external_change'], profilePatches: {}, domPatches: {} };
    }

    // Case D: Clean liveProfile matches snapshot, but DOM inputs are stale/corrupted
    if (domState && typeof domState === 'object') {
        const domPatches = {};
        if (domState.apiUrl !== undefined && String(domState.apiUrl).trim() !== String(liveProfile['api-url'] ?? '').trim()) {
            domPatches['api-url'] = String(liveProfile['api-url'] ?? '');
        }
        if (domState.model !== undefined && String(domState.model).trim() !== String(liveProfile.model ?? '').trim()) {
            domPatches.model = String(liveProfile.model ?? '');
        }
        if (domState.proxy !== undefined && String(domState.proxy).trim() !== String(liveProfile.proxy ?? '').trim()) {
            domPatches.proxy = String(liveProfile.proxy ?? '');
        }
        if (Object.keys(domPatches).length) {
            return { action: 'sync_dom', reasons: ['dom_stale'], profilePatches: {}, domPatches };
        }
    }

    return { action: 'noop', reasons: [], profilePatches: {}, domPatches: {} };
}

