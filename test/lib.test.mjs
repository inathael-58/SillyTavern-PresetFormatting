import test from 'node:test';
import assert from 'node:assert/strict';
import {
    presetKey,
    isSamePresetFamily,
    guessOlder,
    normalizeRedirects,
    setRedirect,
    removeRedirect,
    resolveRedirect,
    parsePresetRenamedEvent,
    migrateProfilePresets,
} from '../lib.js';

test('presetKey strips version numbers across English, underscores, and Thai names', () => {
    assert.equal(presetKey('Kyoto RP v2'), 'kyoto rp');
    assert.equal(presetKey('Kyoto RP v1.4.2b'), 'kyoto rp');
    assert.equal(presetKey('Kyoto_RP_v3'), 'kyoto rp');
    assert.equal(presetKey('Kyoto RP (ver 2.0)'), 'kyoto rp');
    assert.equal(presetKey('พรีเซ็ตแชท v1.5'), 'พรีเซ็ตแชท');
    assert.equal(presetKey('พรีเซ็ตแชทv2.0'), 'พรีเซ็ตแชท');
    assert.equal(presetKey('Dev2 Preset'), 'dev2 preset');
});

test('isSamePresetFamily and guessOlder match related preset versions', () => {
    assert.equal(isSamePresetFamily('Kyoto RP v1', 'Kyoto RP v2'), true);
    assert.equal(isSamePresetFamily('พรีเซ็ตหลัก 1.0', 'พรีเซ็ตหลัก 2.1'), true);
    assert.equal(isSamePresetFamily('Kyoto RP v1', 'Kyoto RP v1'), false);
    assert.equal(isSamePresetFamily('Kyoto RP v1', 'Tokyo Noir v1'), false);

    assert.equal(
        guessOlder('Kyoto RP v2.0', ['Tokyo Noir v1', 'Kyoto RP v1.5', 'Default']),
        'Kyoto RP v1.5',
    );
    assert.equal(
        guessOlder('Kyoto RP v1.5', ['Tokyo Noir v1', 'Kyoto RP v2.0', 'Default']),
        'Kyoto RP v2.0',
    );
});

test('setRedirect flattens multi-hop chains and prevents cycles', () => {
    let r = {};
    r = setRedirect(r, 'Kyoto v1', 'Kyoto v2');
    assert.deepEqual(r, { 'Kyoto v1': 'Kyoto v2' });

    r = setRedirect(r, 'Kyoto v2', 'Kyoto v3');
    assert.deepEqual(r, { 'Kyoto v1': 'Kyoto v3', 'Kyoto v2': 'Kyoto v3' });
    assert.equal(resolveRedirect('Kyoto v1', r), 'Kyoto v3');
    assert.equal(resolveRedirect('Kyoto v2', r), 'Kyoto v3');
    assert.equal(resolveRedirect('Kyoto v3', r), 'Kyoto v3');

    // Reversing back to v1 must not leave a cycle
    r = setRedirect(r, 'Kyoto v3', 'Kyoto v1');
    assert.deepEqual(r, { 'Kyoto v2': 'Kyoto v1', 'Kyoto v3': 'Kyoto v1' });
    assert.equal(resolveRedirect('Kyoto v2', r), 'Kyoto v1');
    assert.equal(resolveRedirect('Kyoto v3', r), 'Kyoto v1');
    assert.equal(resolveRedirect('Kyoto v1', r), 'Kyoto v1');
});

test('resolveRedirect handles hand-edited cycles and missing entries safely', () => {
    const cyclic = { A: 'B', B: 'A' };
    assert.equal(resolveRedirect('A', cyclic), 'B');
    assert.equal(resolveRedirect('Unknown', cyclic), 'Unknown');
    assert.equal(resolveRedirect('', cyclic), '');
});

test('normalizeRedirects and removeRedirect clean invalid entries', () => {
    const clean = normalizeRedirects({ A: 'B', Same: 'Same', Empty: '', '': 'X', Num: 123 });
    assert.deepEqual(clean, { A: 'B' });
    assert.deepEqual(removeRedirect(clean, 'A'), {});
});

test('parsePresetRenamedEvent supports object and positional payloads and filters apiId', () => {
    assert.deepEqual(
        parsePresetRenamedEvent({ oldName: 'v1', newName: 'v2', apiId: 'openai' }),
        { oldName: 'v1', newName: 'v2' },
    );
    assert.equal(
        parsePresetRenamedEvent({ oldName: 'v1', newName: 'v2', apiId: 'textgenerationwebui' }),
        null,
    );
    assert.deepEqual(parsePresetRenamedEvent('v1', 'v2'), { oldName: 'v1', newName: 'v2' });
    assert.equal(parsePresetRenamedEvent({ oldName: 'v1', newName: 'v1' }), null);
});

test('migrateProfilePresets updates only cc profiles whose target exists', () => {
    const profiles = [
        { id: '1', mode: 'cc', preset: 'Kyoto v1' },
        { id: '2', mode: 'cc', preset: 'Kyoto v2' },
        { id: '3', mode: 'cc', preset: 'Other' },
        { id: '4', mode: 'tc', preset: 'Kyoto v1' },
        { id: '5', mode: 'cc', preset: 'MissingTargetOld' },
    ];
    const redirects = {
        'Kyoto v1': 'Kyoto v3',
        'Kyoto v2': 'Kyoto v3',
        MissingTargetOld: 'Deleted v2',
    };
    const existing = new Set(['Kyoto v3', 'Other']);
    const updated = migrateProfilePresets(profiles, redirects, name => existing.has(name));
    assert.equal(updated, 2);
    assert.equal(profiles[0].preset, 'Kyoto v3');
    assert.equal(profiles[1].preset, 'Kyoto v3');
    assert.equal(profiles[2].preset, 'Other');
    assert.equal(profiles[3].preset, 'Kyoto v1');
    assert.equal(profiles[4].preset, 'MissingTargetOld');
});
