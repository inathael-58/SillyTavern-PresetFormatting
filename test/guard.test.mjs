import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    GUARDED_FIELDS,
    inspectApiUrl,
    extractProfileSnapshot,
    upsertProfileSnapshot,
    removeProfileSnapshot,
    serializeSnapshots,
    parseSnapshots,
    evaluatePreSaveCommit,
    planProfileHeal,
    isHealLooping,
} from '../lib.js';

describe('inspectApiUrl', () => {
    it('accepts valid http/https URLs including localhost, IPv4, IPv6, and ports', () => {
        for (const url of [
            'https://api.openai.com/v1',
            'http://localhost:5000/v1',
            'http://127.0.0.1:8080/v1/chat/completions',
            'http://[::1]:11434/v1',
            '  https://proxy.example.co.th:8443/api  ',
        ]) {
            const res = inspectApiUrl(url);
            assert.equal(res.ok, true, `expected valid: ${url}`);
            assert.equal(res.reason, 'ok');
            assert.equal(res.normalized, url.trim());
        }
    });

    it('handles empty and whitespace-only strings according to allowEmpty', () => {
        assert.deepEqual(inspectApiUrl('', { allowEmpty: true }), { ok: true, reason: 'empty', normalized: '' });
        assert.deepEqual(inspectApiUrl('   ', { allowEmpty: true }), { ok: true, reason: 'empty', normalized: '' });
        assert.deepEqual(inspectApiUrl(null, { allowEmpty: true }), { ok: true, reason: 'empty', normalized: '' });
        assert.deepEqual(inspectApiUrl('', { allowEmpty: false }), { ok: false, reason: 'empty_required', normalized: '' });
        assert.deepEqual(inspectApiUrl('   ', { allowEmpty: false }), { ok: false, reason: 'empty_required', normalized: '' });
    });

    it('rejects all known API key prefixes and Bearer tokens', () => {
        for (const key of [
            'sk-proj-1234567890abcdefghij',
            'AIzaSyB1234567890abcdefghij',
            'gsk_1234567890abcdefghij1234',
            'xai-1234567890abcdefghij1234',
            'hf_abcdefghijklmnopqrstuvwxyz',
            'Bearer sk-1234567890abcdef',
            'bearer token-value-123456',
        ]) {
            const res = inspectApiUrl(key);
            assert.equal(res.ok, false, `expected reject: ${key}`);
            assert.equal(res.reason, 'looks_like_api_key');
        }
    });

    it('rejects bare 24+ character tokens without a scheme', () => {
        const res = inspectApiUrl('a1b2c3d4e5f6g7h8i9j0k1l2m3n4');
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'looks_like_api_key');
    });

    it('rejects internal whitespace, missing scheme, invalid host, and embedded keys', () => {
        assert.equal(inspectApiUrl('https://api.example.com/v1 sk-12345').reason, 'contains_whitespace');
        assert.equal(inspectApiUrl('https://api.example.com/v1\nline2').reason, 'contains_whitespace');
        assert.equal(inspectApiUrl('api.example.com/v1').reason, 'missing_scheme');
        assert.equal(inspectApiUrl('ftp://example.com/v1').reason, 'missing_scheme');
        assert.equal(inspectApiUrl('https://').reason, 'invalid_url');
        assert.equal(inspectApiUrl('https://singlelabel/v1').reason, 'invalid_host');
        assert.equal(inspectApiUrl('https://sk-1234567890@api.example.com/v1').reason, 'embedded_key');
        assert.equal(inspectApiUrl('https://user:AIzaSy1234567890@api.example.com/v1').reason, 'embedded_key');
        assert.equal(inspectApiUrl('https://user:a1b2c3d4e5f6g7h8i9j0k1l2m3n4@api.example.com/v1').reason, 'embedded_key');
    });
});

describe('snapshot store helpers', () => {
    it('extractProfileSnapshot strips secret-id, preset, and api_key and ignores non-cc profiles', () => {
        assert.equal(extractProfileSnapshot({ id: 'tc1', mode: 'tc', api: 'kobold' }), null);
        assert.equal(extractProfileSnapshot({ mode: 'cc', api: 'custom' }), null);
        const snap = extractProfileSnapshot({
            id: 'p1',
            name: 'My Proxy',
            mode: 'cc',
            api: 'custom',
            'api-url': '  https://proxy.example.com/v1  ',
            model: 'gpt-4o',
            proxy: '',
            'secret-id': 'sec-999',
            preset: 'MyPreset',
            api_key: 'sk-should-never-appear',
        });
        assert.deepEqual(Object.keys(snap).sort(), [...GUARDED_FIELDS].sort());
        assert.equal(snap['api-url'], 'https://proxy.example.com/v1');
        assert.equal('secret-id' in snap, false);
        assert.equal('preset' in snap, false);
        assert.equal('api_key' in snap, false);
    });

    it('upsertProfileSnapshot rejects poisoned URL without overwriting good snapshot', () => {
        const good = { id: 'p1', name: 'Proxy', mode: 'cc', api: 'custom', 'api-url': 'https://proxy.example.com/v1', model: 'm1', proxy: '' };
        const r1 = upsertProfileSnapshot({}, good, { now: 1000, source: 'manual' });
        assert.equal(r1.updated, true);
        assert.equal(r1.store.p1.revision, 1);

        const poisoned = { ...good, 'api-url': 'sk-proj-leakedkey1234567890' };
        const r2 = upsertProfileSnapshot(r1.store, poisoned, { now: 2000 });
        assert.equal(r2.updated, false);
        assert.equal(r2.reason, 'looks_like_api_key');
        assert.equal(r2.store.p1['api-url'], 'https://proxy.example.com/v1');
        assert.equal(r2.store.p1.revision, 1);
    });

    it('upsertProfileSnapshot does not bump revision when guarded fields are unchanged', () => {
        const p = { id: 'p1', name: 'Proxy', mode: 'cc', api: 'custom', 'api-url': 'https://proxy.example.com/v1', model: 'm1', proxy: '' };
        const r1 = upsertProfileSnapshot({}, p, { now: 1000 });
        const r2 = upsertProfileSnapshot(r1.store, { ...p, preset: 'OtherPreset' }, { now: 2000 });
        assert.equal(r2.updated, false);
        assert.equal(r2.reason, 'unchanged');
        assert.equal(r2.store.p1.revision, 1);

        const r3 = upsertProfileSnapshot(r2.store, { ...p, model: 'm2' }, { now: 3000 });
        assert.equal(r3.updated, true);
        assert.equal(r3.store.p1.revision, 2);
        assert.equal(r3.store.p1.model, 'm2');
    });

    it('removeProfileSnapshot removes target id without mutating input store', () => {
        const store = { p1: { id: 'p1' }, p2: { id: 'p2' } };
        const next = removeProfileSnapshot(store, 'p1');
        assert.equal('p1' in next, false);
        assert.equal('p2' in next, true);
        assert.equal('p1' in store, true);
    });

    it('serializeSnapshots and parseSnapshots round-trip valid entries and skip invalid/poisoned ones', () => {
        const r1 = upsertProfileSnapshot({}, {
            id: 'p1', name: 'Good', mode: 'cc', api: 'custom',
            'api-url': 'https://proxy.example.com/v1', model: 'm1', proxy: '',
        }, { now: 5000, source: 'manual' });
        const serialized = serializeSnapshots(r1.store);
        assert.equal(serialized.version, 1);

        const payload = {
            version: 1,
            snapshots: {
                ...serialized.snapshots,
                bad1: { id: 'bad1', name: 'Poison', mode: 'cc', api: 'custom', 'api-url': 'sk-1234567890', model: 'm', 'secret-id': 'x' },
                bad2: { id: 'bad2', name: 'TextComp', mode: 'tc', api: 'kobold', 'api-url': 'https://ok.example.com' },
            },
        };
        const parsed = parseSnapshots(JSON.stringify(payload));
        assert.equal(parsed.imported, 1);
        assert.equal(parsed.skipped, 2);
        assert.equal(parsed.snapshots.p1['api-url'], 'https://proxy.example.com/v1');
        assert.equal('bad1' in parsed.snapshots, false);
        assert.equal('bad2' in parsed.snapshots, false);
    });
});

describe('evaluatePreSaveCommit', () => {
    const live = { id: 'p1', mode: 'cc', api: 'custom', 'api-url': 'https://old.example.com/v1', proxy: '', model: 'old-m' };
    const snap = { id: 'p1', mode: 'cc', api: 'custom', 'api-url': 'https://snap.example.com/v1', proxy: '', model: 'snap-m' };

    it('blocks API key in URL and returns valid fallbackUrl from snapshot', () => {
        const res = evaluatePreSaveCommit({ api: 'custom', apiUrl: 'sk-proj-key1234567890', proxy: '', model: 'new-m' }, live, snap);
        assert.equal(res.allowSave, false);
        assert.equal(res.field, 'api-url');
        assert.equal(res.reason, 'looks_like_api_key');
        assert.equal(res.fallbackUrl, 'https://snap.example.com/v1');
    });

    it('trims URL and computes profilePatches for stale liveProfile fields', () => {
        const res = evaluatePreSaveCommit({ api: 'custom', apiUrl: '  https://new.example.com/v1  ', proxy: '', model: 'new-m' }, live, snap);
        assert.equal(res.allowSave, true);
        assert.equal(res.sanitized['api-url'], 'https://new.example.com/v1');
        assert.deepEqual(res.profilePatches, { 'api-url': 'https://new.example.com/v1', model: 'new-m' });
    });

    it('allows clearing api-url when switching from custom to native provider like openrouter', () => {
        const res = evaluatePreSaveCommit({ api: 'openrouter', apiUrl: '', proxy: '', model: 'anthropic/claude' }, live, snap);
        assert.equal(res.allowSave, true);
        assert.equal(res.sanitized['api-url'], '');
        assert.equal(res.profilePatches['api-url'], '');
    });

    it('blocks empty api-url when api is custom and blocks invalid proxy URL', () => {
        const r1 = evaluatePreSaveCommit({ api: 'custom', apiUrl: '   ', proxy: '', model: 'm' }, live, snap);
        assert.equal(r1.allowSave, false);
        assert.equal(r1.reason, 'empty_required');
        assert.equal(r1.fallbackUrl, 'https://snap.example.com/v1');

        const r2 = evaluatePreSaveCommit({ api: 'openrouter', apiUrl: '', proxy: 'AIzaSySecretKey1234567890', model: 'm' }, live, snap);
        assert.equal(r2.allowSave, false);
        assert.equal(r2.field, 'proxy');
        assert.equal(r2.reason, 'looks_like_api_key');
    });
});

describe('planProfileHeal', () => {
    const clean = { id: 'p1', name: 'Proxy', mode: 'cc', api: 'custom', 'api-url': 'https://proxy.example.com/v1', model: 'm1', proxy: '' };
    const snap = { ...clean, savedAt: 1000, revision: 1, source: 'verified-load' };

    it('captures initial snapshot when clean profile has no snapshot yet', () => {
        const res = planProfileHeal({ liveProfile: clean, snapshot: null });
        assert.equal(res.action, 'capture');
    });

    it('performs hard heal on corrupted URL even when autoHealPendingDrift is false', () => {
        const poisoned = { ...clean, 'api-url': 'sk-proj-leaked1234567890' };
        const res = planProfileHeal({
            liveProfile: poisoned,
            snapshot: snap,
            options: { autoHealCorruptedUrl: true, autoHealPendingDrift: false, now: 5000 },
            healHistory: new Map(),
        });
        assert.equal(res.action, 'heal');
        assert.equal(res.profilePatches['api-url'], 'https://proxy.example.com/v1');
        assert.equal(res.domPatches['api-url'], 'https://proxy.example.com/v1');
    });

    it('prompts instead of inventing a URL when corrupted with no snapshot', () => {
        const poisoned = { ...clean, 'api-url': 'sk-proj-leaked1234567890' };
        const res = planProfileHeal({ liveProfile: poisoned, snapshot: null });
        assert.equal(res.action, 'prompt');
        assert.deepEqual(res.profilePatches, {});
    });

    it('returns sync_dom when liveProfile matches snapshot but DOM is stale', () => {
        const res = planProfileHeal({
            liveProfile: clean,
            snapshot: snap,
            domState: { apiUrl: 'sk-autofill-garbage', model: 'm1', proxy: '' },
        });
        assert.equal(res.action, 'sync_dom');
        assert.deepEqual(res.profilePatches, {});
        assert.deepEqual(res.domPatches, { 'api-url': 'https://proxy.example.com/v1' });
    });

    it('heals reverted fields inside pendingCommit window', () => {
        const reverted = { ...clean, model: 'old-m' };
        const pendingCommit = {
            savedAt: 10_000,
            expected: { 'api-url': 'https://proxy.example.com/v1', model: 'new-m', proxy: '' },
        };
        const res = planProfileHeal({
            liveProfile: reverted,
            snapshot: { ...snap, model: 'new-m' },
            pendingCommit,
            options: { autoHealPendingDrift: true, pendingWindowMs: 60_000, now: 20_000 },
            healHistory: new Map(),
        });
        assert.equal(res.action, 'heal');
        assert.deepEqual(res.profilePatches, { model: 'new-m' });
        assert.deepEqual(res.domPatches, { model: 'new-m' });
        assert.deepEqual(res.reasons, ['reverted_after_save']);
    });

    it('auto-captures clean external drift outside pendingCommit window to prevent CAB ping-pong', () => {
        const syncedFromOtherDevice = { ...clean, 'api-url': 'https://other-device.example.com/v1', model: 'm2' };
        const res = planProfileHeal({
            liveProfile: syncedFromOtherDevice,
            snapshot: snap,
            pendingCommit: null,
            options: { autoHealPendingDrift: true, now: 50_000 },
        });
        assert.equal(res.action, 'capture');
        assert.deepEqual(res.profilePatches, {});
    });
});

describe('isHealLooping', () => {
    it('allows 1-3 heals within 20s, returns true on 4th, and resets after 20s', () => {
        const hist = new Map();
        assert.equal(isHealLooping(hist, 'p1', { now: 1_000 }), false);
        assert.equal(isHealLooping(hist, 'p1', { now: 5_000 }), false);
        assert.equal(isHealLooping(hist, 'p1', { now: 10_000 }), false);
        assert.equal(isHealLooping(hist, 'p1', { now: 15_000 }), true);
        // After 20s window passes, resets cleanly
        assert.equal(isHealLooping(hist, 'p1', { now: 40_000 }), false);
    });
});
