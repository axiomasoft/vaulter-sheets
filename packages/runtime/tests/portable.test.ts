import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {
    WIRE_PROFILE,
    SessionGuard,
    assertExchangeCapability,
    assertProfileMatches,
    canonicalize,
    defaultScheduleDispose,
    resolveExchangeCapabilities,
    utf8ByteLength,
    verifyPortableBase,
    verifyPortableCandidate,
    type PortableRuntimePorts,
} from '../src/portable.ts';

function makePorts(snapshotBytes = 1024 * 1024): PortableRuntimePorts {
    return {
        utf8ByteLength,
        sha256Hex: (text: string) => createHash('sha256').update(text, 'utf8').digest('hex'),
        scheduleDispose: defaultScheduleDispose,
        byteLimits: () => ({snapshotBytes, messageBytes: snapshotBytes}),
    };
}

test('assertProfileMatches accepts identical profile and rejects altered plugin version or order', () => {
    const exactCopy = {
        id: WIRE_PROFILE.id,
        engine: WIRE_PROFILE.engine,
        plugins: WIRE_PROFILE.plugins.map(p => ({...p})),
    };
    assert.doesNotThrow(() => assertProfileMatches(WIRE_PROFILE, exactCopy, WIRE_PROFILE.id));

    const alteredVersion = {
        ...exactCopy,
        plugins: exactCopy.plugins.map((p, i) => (i === 0 ? {...p, version: '9.9.9'} : p)),
    };
    assert.throws(
        () => assertProfileMatches(WIRE_PROFILE, alteredVersion, WIRE_PROFILE.id),
        (err: unknown) => (err as {code?: string}).code === 'profile_mismatch',
    );

    const reordered = {
        ...exactCopy,
        plugins: [...exactCopy.plugins].reverse(),
    };
    assert.throws(
        () => assertProfileMatches(WIRE_PROFILE, reordered, WIRE_PROFILE.id),
        (err: unknown) => (err as {code?: string}).code === 'profile_mismatch',
    );
});

test('verifyPortableBase and verifyPortableCandidate count UTF-8 bytes for Cyrillic/emoji and fail on +1 byte', () => {
    const workbook = {
        format_version: 2 as const,
        profile: WIRE_PROFILE,
        native: {
            id: 'wb-тест-📊',
            name: 'Бюджет 🚀 Прибыль',
            sheets: {'sheet-1': {id: 'sheet-1', name: 'Лист 1 ✅'}},
        },
        tables: [],
    };
    const canonical = canonicalize(workbook);
    const exactBytes = utf8ByteLength(canonical);
    assert.ok(exactBytes > canonical.length, 'UTF-8 byte length must exceed UTF-16 code unit length for Cyrillic/emoji');
    assert.equal(exactBytes, Buffer.byteLength(canonical, 'utf8'));

    const expectedSha = createHash('sha256').update(canonical, 'utf8').digest('hex');
    const request = {
        profile_id: WIRE_PROFILE.id,
        workbook,
        base: {generation: 1, position: 0, sha256: expectedSha},
    };

    const exactPorts = makePorts(exactBytes);
    const verified = verifyPortableBase(request, WIRE_PROFILE, exactPorts);
    assert.equal(verified.baseBytes, exactBytes);
    assert.equal(verified.baseSha256, expectedSha);

    const candidate = verifyPortableCandidate(workbook, exactPorts);
    assert.equal(candidate.candidateBytes, exactBytes);
    assert.equal(candidate.candidateSha256, expectedSha);

    const tightPorts = makePorts(exactBytes - 1);
    assert.throws(
        () => verifyPortableBase(request, WIRE_PROFILE, tightPorts),
        (err: unknown) => (err as {code?: string}).code === 'limit_exceeded',
    );
    assert.throws(
        () => verifyPortableCandidate(workbook, tightPorts),
        (err: unknown) => (err as {code?: string}).code === 'limit_exceeded',
    );
});

test('SessionGuard ignores late responses after cancel or close', () => {
    const guard = new SessionGuard();
    const s1 = guard.open();
    assert.equal(guard.isCurrent(s1), true);

    guard.cancel();
    assert.equal(guard.isCurrent(s1), false);

    const s2 = guard.open();
    assert.equal(guard.isCurrent(s1), false);
    assert.equal(guard.isCurrent(s2), true);

    guard.close();
    assert.equal(guard.isCurrent(s2), false);
    assert.equal(guard.closed, true);
});

test('partial configuration without converter permits calculate and refuses exchange before file access', () => {
    const caps = resolveExchangeCapabilities();
    assert.equal(caps.calculate, true);
    assert.equal(caps.importCsv, false);
    assert.equal(caps.exportCsv, false);
    assert.equal(caps.importXlsx, false);
    assert.equal(caps.exportXlsx, false);

    for (const op of ['import_csv', 'export_csv', 'import_xlsx', 'export_xlsx'] as const) {
        assert.throws(
            () => assertExchangeCapability(caps, op),
            (err: unknown) => (err as {code?: string}).code === 'unsupported_content',
        );
    }
});
