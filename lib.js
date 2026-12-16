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
