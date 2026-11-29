import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {
    DEFAULT_EXCHANGE_BYTES,
    DEFAULT_MESSAGE_BYTES,
    DEFAULT_SNAPSHOT_BYTES,
    parseRuntimeLimits,
    RuntimeConfigError,
} from '../src/limits.ts';
import {WIRE_PROFILE} from '../src/profile.ts';
import type {JsonObject} from '../src/protocol.ts';
import {
    decodeExchangeStreamFrame, encodeExchangeStreamFrame, processExchangeFrame,
} from '../src/exchange/worker.ts';

// The exchange worker takes a request from the PHP host either as one JSON line or as a VX01 binary frame,
// and refuses anything it cannot read before an import or export starts. Each refusal is an `ok: false`
// answer with a stable code (never a thrown error), echoing the request id once it could be read.

const sha256Hex = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const csv = Buffer.from('a,b\n1,2\n', 'utf8');
const workbook = {...JSON.parse(readFileSync(new URL('./fixtures/apply-request.json', import.meta.url), 'utf8')).workbook, profile: WIRE_PROFILE};
const both = ['csv', 'xlsx'] as const;

function request(overrides: JsonObject = {}, input: Buffer = csv): JsonObject {
    return {
        version: 1, request_id: 'req', operation: 'import', format: 'csv', profile_id: WIRE_PROFILE.id,
        input_b64: input.toString('base64'), input_sha256: sha256Hex(input), options: {}, ...overrides,
    };
}

const line = (value: unknown): Buffer => Buffer.from(JSON.stringify(value) + '\n', 'utf8');

async function refusal(frame: Buffer): Promise<{code: string; requestId: string | null}> {
    const response = await processExchangeFrame(frame, both);
    assert.equal(response.ok, false, `accepted: ${frame.subarray(0, 120).toString()}`);
    return {code: response.ok ? '' : response.error.code, requestId: response.request_id};
}

test('a JSON-line request is one LF-terminated, valid UTF-8 line', async () => {
    assert.equal((await processExchangeFrame(line(request()), both)).ok, true);
    assert.deepEqual(await refusal(Buffer.from(JSON.stringify(request()) + ' ', 'utf8')), {code: 'invalid_message', requestId: null});
    assert.equal((await refusal(Buffer.from(JSON.stringify(request()) + '\r\n', 'utf8'))).code, 'invalid_message');
    assert.equal((await refusal(Buffer.from('{"version":1,\n"request_id":"x"}\n', 'utf8'))).code, 'invalid_message');
    assert.equal((await refusal(Buffer.concat([Buffer.from('{"request_id":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}\n')]))).code, 'invalid_message');
    assert.equal((await refusal(Buffer.from('{"version":1,\n'))).code, 'invalid_message');
});

test('the request envelope is closed: unknown fields, versions, operations and formats are refused with the request id', async () => {
    const cases: [JsonObject, string][] = [
        [{extra: true}, 'invalid_message'],
        [{version: 2}, 'unsupported_version'],
        [{request_id: ''}, 'invalid_message'],
        [{request_id: 'r'.repeat(129)}, 'invalid_message'],
        [{operation: 'convert'}, 'invalid_message'],
        [{format: 'ods'}, 'invalid_message'],
        [{profile_id: ''}, 'invalid_message'],
        [{profile_id: 'univer-oss-basic-0'}, 'profile_mismatch'],
        [{input_b64: 7}, 'invalid_message'],
        [{input_sha256: sha256Hex(csv).toUpperCase()}, 'invalid_message'],
        [{options: []}, 'invalid_message'],
        [{input_b64: 'YSxi\n'}, 'invalid_message'],
        [{input_b64: 'YSx'}, 'invalid_message'],
        [{input_sha256: '0'.repeat(64)}, 'base_mismatch'],
    ];
    for (const [overrides, code] of cases) {
        const {code: actual, requestId} = await refusal(line(request(overrides)));
        assert.equal(actual, code, JSON.stringify(overrides));
        if (typeof (overrides.request_id ?? 'req') === 'string') assert.equal(requestId, overrides.request_id ?? 'req');
    }
    assert.equal((await processExchangeFrame(line(request()), ['xlsx'])).ok, false);
    assert.equal((await refusal(line([request()]))).code, 'invalid_message');
});

test('an export takes only a v2 workbook of the served profile', async () => {
    const exportOf = (input: Buffer) => line(request({operation: 'export'}, input));
    assert.equal((await processExchangeFrame(exportOf(Buffer.from(JSON.stringify(workbook))), both)).ok, true);
    assert.equal((await refusal(exportOf(Buffer.from([0xff, 0xfe])))).code, 'invalid_message');
    assert.equal((await refusal(exportOf(Buffer.from('[1]')))).code, 'invalid_message');
    assert.equal((await refusal(exportOf(Buffer.from(JSON.stringify({...workbook, format_version: 1}))))).code, 'unsupported_content');
    assert.equal((await refusal(exportOf(Buffer.from(JSON.stringify({...workbook, native: []}))))).code, 'unsupported_content');
    assert.equal((await refusal(exportOf(Buffer.from(JSON.stringify({...workbook, profile: {...workbook.profile, id: 'other'}}))))).code, 'profile_mismatch');
});

test('a VX01 frame carries the request as metadata and the input as raw bytes after it', async () => {
    const meta = request();
    delete meta.input_b64;
    const ok = await processExchangeFrame(encodeExchangeStreamFrame(meta, csv), both);
    assert.equal(ok.ok, true);
    assert.equal(ok.request_id, 'req');

    assert.equal((await refusal(encodeExchangeStreamFrame({...meta, input_sha256: '0'.repeat(64)}, csv))).code, 'base_mismatch');
    const frame = encodeExchangeStreamFrame(meta, csv);
    const short = Buffer.from(frame);
    short.writeUInt32BE(1, 4);
    assert.equal((await refusal(short)).code, 'invalid_message');
    const long = Buffer.from(frame);
    long.writeUInt32BE(frame.length, 4);
    assert.equal((await refusal(long)).code, 'invalid_message');
    assert.equal((await refusal(Buffer.from('VX01'))).code, 'invalid_message');
    assert.equal((await refusal(Buffer.concat([Buffer.from('VX01'), Buffer.alloc(4), Buffer.alloc(DEFAULT_MESSAGE_BYTES)]))).code, 'limit_exceeded');
});

test('VX01 enforces M=1048576, H=65536 and directional limits I/S/O', async () => {
    const outer = 1_048_576;
    const reserve = 65_536;
    const maxPayload = outer - 8 - reserve; // 983032
    const emptyMeta = JSON.stringify({padding: ''});
    const meta = {padding: 'x'.repeat(reserve - Buffer.byteLength(emptyMeta, 'utf8'))};
    const okFrame = encodeExchangeStreamFrame(meta, Buffer.alloc(maxPayload));
    assert.equal(okFrame.length, outer);
    const decoded = decodeExchangeStreamFrame(okFrame, outer, reserve);
    assert.equal(decoded.payload.length, maxPayload);

    const overMeta = {padding: meta.padding + 'y'};
    assert.throws(() => decodeExchangeStreamFrame(encodeExchangeStreamFrame(overMeta, Buffer.alloc(maxPayload - 1)), outer, reserve), {
        code: 'limit_exceeded',
    });
    assert.throws(() => decodeExchangeStreamFrame(encodeExchangeStreamFrame(meta, Buffer.alloc(maxPayload + 1)), outer, reserve), {
        code: 'limit_exceeded',
    });

    const smallLimits = parseRuntimeLimits({
        SHEETS_MAX_MESSAGE_BYTES: '1048576',
        SHEETS_MAX_SNAPSHOT_BYTES: '2048',
        SHEETS_EXCHANGE_MAX_IMPORT_BYTES: '32',
        SHEETS_EXCHANGE_MAX_EXPORT_BYTES: '32',
        SHEETS_EXCHANGE_FORMATS: 'csv',
    });
    const okImport = await processExchangeFrame(line(request({}, Buffer.from('a,b\n1,2\n'))), smallLimits.formats, smallLimits);
    assert.equal(okImport.ok, true);
    const overImport = await processExchangeFrame(line(request({}, Buffer.from('a,b\n' + 'x'.repeat(30) + '\n'))), smallLimits.formats, smallLimits);
    assert.equal(overImport.ok ? null : overImport.error.code, 'limit_exceeded');

    const smallSnapshot = parseRuntimeLimits({
        SHEETS_MAX_MESSAGE_BYTES: '1048576',
        SHEETS_MAX_SNAPSHOT_BYTES: '500',
        SHEETS_EXCHANGE_MAX_IMPORT_BYTES: '1024',
        SHEETS_EXCHANGE_MAX_EXPORT_BYTES: '1024',
        SHEETS_EXCHANGE_FORMATS: 'csv',
    });
    const overImportSnap = await processExchangeFrame(line(request({}, Buffer.from('a,b\n1,2\n'))), smallSnapshot.formats, smallSnapshot);
    assert.equal(overImportSnap.ok ? null : overImportSnap.error.code, 'limit_exceeded');
    const overExportReq = await processExchangeFrame(
        line(request({operation: 'export'}, Buffer.from(JSON.stringify(workbook)))),
        smallSnapshot.formats,
        smallSnapshot,
    );
    assert.equal(overExportReq.ok ? null : overExportReq.error.code, 'limit_exceeded');

    const overExportResp = await processExchangeFrame(
        line(request({operation: 'export'}, Buffer.from(JSON.stringify(workbook)))),
        smallLimits.formats,
        smallLimits,
    );
    assert.equal(overExportResp.ok ? null : overExportResp.error.code, 'limit_exceeded');

    // VX01 rejects payload > I even when metadata carries non-empty input_b64, and forbids input_b64 ambiguity
    const tinyImportLimits = parseRuntimeLimits({
        SHEETS_MAX_MESSAGE_BYTES: '1048576',
        SHEETS_MAX_SNAPSHOT_BYTES: '2048',
        SHEETS_EXCHANGE_MAX_IMPORT_BYTES: '4',
        SHEETS_EXCHANGE_MAX_EXPORT_BYTES: '1024',
        SHEETS_EXCHANGE_FORMATS: 'csv',
    });
    const smallCsv = Buffer.from('a\n1\n', 'utf8'); // 4 bytes <= I=4
    const fiveByteCsv = Buffer.from('a,b\n1', 'utf8'); // 5 bytes > I=4
    const ambiguousOverI = encodeExchangeStreamFrame(
        {
            version: 1,
            request_id: 'ambiguous-over-i',
            operation: 'import',
            format: 'csv',
            profile_id: WIRE_PROFILE.id,
            input_b64: smallCsv.toString('base64'),
            input_sha256: sha256Hex(smallCsv),
            options: {},
        },
        fiveByteCsv,
    );
    const ambiguousOverIRes = await processExchangeFrame(ambiguousOverI, tinyImportLimits.formats, tinyImportLimits);
    assert.equal(ambiguousOverIRes.ok ? null : ambiguousOverIRes.error.code, 'limit_exceeded');

    const ambiguousSameSize = encodeExchangeStreamFrame(
        {
            version: 1,
            request_id: 'ambiguous-same',
            operation: 'import',
            format: 'csv',
            profile_id: WIRE_PROFILE.id,
            input_b64: smallCsv.toString('base64'),
            input_sha256: sha256Hex(smallCsv),
            options: {},
        },
        smallCsv,
    );
    const ambiguousSameRes = await processExchangeFrame(ambiguousSameSize, smallLimits.formats, smallLimits);
    assert.equal(ambiguousSameRes.ok ? null : ambiguousSameRes.error.code, 'invalid_message');

    const emptyPayloadWithB64 = encodeExchangeStreamFrame(
        {
            version: 1,
            request_id: 'empty-payload-b64',
            operation: 'import',
            format: 'csv',
            profile_id: WIRE_PROFILE.id,
            input_b64: smallCsv.toString('base64'),
            input_sha256: sha256Hex(smallCsv),
            options: {},
        },
        Buffer.alloc(0),
    );
    const emptyPayloadRes = await processExchangeFrame(emptyPayloadWithB64, smallLimits.formats, smallLimits);
    assert.equal(emptyPayloadRes.ok ? null : emptyPayloadRes.error.code, 'invalid_message');

    const overExportPayloadVx01 = encodeExchangeStreamFrame(
        {
            version: 1,
            request_id: 'vx01-over-s',
            operation: 'export',
            format: 'csv',
            profile_id: WIRE_PROFILE.id,
            input_sha256: sha256Hex(Buffer.from(JSON.stringify(workbook))),
            options: {},
        },
        Buffer.from(JSON.stringify(workbook)),
    );
    const overExportVx01Res = await processExchangeFrame(overExportPayloadVx01, smallSnapshot.formats, smallSnapshot);
    assert.equal(overExportVx01Res.ok ? null : overExportVx01Res.error.code, 'limit_exceeded');
});

test('parseRuntimeLimits validates defaults, inheritance, formats sorting, and strict bounds', () => {
    const defaults = parseRuntimeLimits({});
    assert.deepEqual(defaults, {
        snapshotBytes: DEFAULT_SNAPSHOT_BYTES,
        messageBytes: DEFAULT_MESSAGE_BYTES,
        importBytes: DEFAULT_EXCHANGE_BYTES,
        exportBytes: DEFAULT_EXCHANGE_BYTES,
        formats: [],
        metadataReserveBytes: 65_536,
    });

    const inherited = parseRuntimeLimits({
        SHEETS_EXCHANGE_MAX_BYTES: '1048576',
        SHEETS_EXCHANGE_MAX_EXPORT_BYTES: '2097152',
        SHEETS_EXCHANGE_FORMATS: ' xlsx , CSV , xlsx ',
    });
    assert.equal(inherited.importBytes, 1_048_576);
    assert.equal(inherited.exportBytes, 2_097_152);
    assert.deepEqual(inherited.formats, ['csv', 'xlsx']);

    const disabledProfile = parseRuntimeLimits({
        SHEETS_MAX_MESSAGE_BYTES: '16384',
        SHEETS_MAX_SNAPSHOT_BYTES: '16383',
        SHEETS_EXCHANGE_FORMATS: '',
    });
    assert.equal(disabledProfile.snapshotBytes, 16_383);
    assert.deepEqual(disabledProfile.formats, []);

    const edgeExchange = parseRuntimeLimits({
        SHEETS_MAX_MESSAGE_BYTES: '1048576',
        SHEETS_MAX_SNAPSHOT_BYTES: '983032',
        SHEETS_EXCHANGE_MAX_IMPORT_BYTES: '983032',
        SHEETS_EXCHANGE_MAX_EXPORT_BYTES: '983032',
        SHEETS_EXCHANGE_FORMATS: 'csv',
    });
    assert.equal(edgeExchange.metadataReserveBytes, 65_536);

    for (const badEnv of [
        {SHEETS_MAX_SNAPSHOT_BYTES: '0'},
        {SHEETS_MAX_SNAPSHOT_BYTES: '0500'},
        {SHEETS_MAX_SNAPSHOT_BYTES: '00'},
        {SHEETS_MAX_MESSAGE_BYTES: '1023'},
        {SHEETS_MAX_MESSAGE_BYTES: '016384'},
        {SHEETS_EXCHANGE_MAX_IMPORT_BYTES: '0'},
        {SHEETS_EXCHANGE_MAX_IMPORT_BYTES: '0500'},
        {SHEETS_EXCHANGE_MAX_EXPORT_BYTES: '0'},
        {SHEETS_EXCHANGE_MAX_EXPORT_BYTES: '0500'},
        {SHEETS_EXCHANGE_MAX_BYTES: '0500'},
        {SHEETS_EXCHANGE_MAX_BYTES: '2097152.9'},
        {SHEETS_EXCHANGE_MAX_BYTES: 'lots'},
        {SHEETS_EXCHANGE_FORMATS: 'csv,ods'},
        {SHEETS_MAX_MESSAGE_BYTES: '1048576', SHEETS_MAX_SNAPSHOT_BYTES: '983033', SHEETS_EXCHANGE_FORMATS: 'csv'},
        {SHEETS_MAX_MESSAGE_BYTES: '1048576', SHEETS_MAX_SNAPSHOT_BYTES: '983032', SHEETS_EXCHANGE_MAX_IMPORT_BYTES: '983033', SHEETS_EXCHANGE_FORMATS: 'csv'},
        {SHEETS_MAX_MESSAGE_BYTES: '1048576', SHEETS_MAX_SNAPSHOT_BYTES: '983032', SHEETS_EXCHANGE_MAX_EXPORT_BYTES: '1048575', SHEETS_EXCHANGE_FORMATS: 'csv'},
    ]) {
        assert.throws(() => parseRuntimeLimits(badEnv), RuntimeConfigError, JSON.stringify(badEnv));
    }
});
