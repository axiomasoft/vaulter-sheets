import assert from 'node:assert/strict';
import {fork, spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {request as httpRequest} from 'node:http';
import type {AddressInfo} from 'node:net';
import {dirname, resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {UniverWorkbookSession} from '../src/engine/univer.ts';
import {processFrame} from '../src/frame.ts';
import {parseRuntimeLimits} from '../src/limits.ts';
import {decodeRequest, shiftRefRange} from '../src/operation.ts';
import {canonicalize, sha256Canonical, type JsonObject} from '../src/protocol.ts';
import {DEFAULT_LIMITS, WIRE_PROFILE} from '../src/profile.ts';
import {createRuntimeHttpServer} from '../src/server.ts';

function request(name: string): JsonObject {
    const input = JSON.parse(readFileSync(new URL(`./fixtures/${name}-request.json`, import.meta.url), 'utf8'));
    input.workbook.profile = WIRE_PROFILE;
    input.base.sha256 = sha256Canonical(input.workbook);
    return input;
}

for (const [pattern, display] of [['yyyy-mm-dd', '2025-01-02'], [';;;', '']] as const) {
    test(`formats a date serial with the column number format ${pattern}`, () => {
        const input = request('apply');
        const native = (input.workbook as JsonObject).native as JsonObject;
        const styles = (native.styles ?? {}) as JsonObject;
        styles.colDate = {n: {pattern}};
        native.styles = styles;
        const detail = (native.sheets as JsonObject).detail as JsonObject;
        detail.columnData = {'0': {s: 'colDate'}};
        const rows = detail.cellData as JsonObject;
        (rows['1'] as JsonObject)['0'] = {t: 2, v: 45659};
        const session = UniverWorkbookSession.open(native);
        try {
            const cell = session.readback('detail', {row: 2, column: 1});
            assert.equal(cell.number_format, pattern);
            assert.equal(cell.value, 45659);
            assert.equal(cell.display_text, display);
        } finally {
            session.dispose();
        }
    });
}

test('bounds the cells inserted on an unbound sheet before applying the row insertion', async () => {
    const input = request('apply');
    const workbook = input.workbook as JsonObject;
    const sheets = (workbook.native as JsonObject).sheets as JsonObject;
    (sheets.detail as JsonObject).columnCount = 100;
    workbook.tables = [];
    (input.base as JsonObject).sha256 = sha256Canonical(workbook);
    input.limits = {max_cells_per_command: 100};
    const insert = {kind: 'insert_row_before', sheet_id: 'detail', row: 2, count: 1};
    input.commands = [insert];
    const allowed = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(allowed.ok, true);

    input.commands = [{...insert, count: 2}];
    const rejected = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(rejected.ok ? null : rejected.error.code, 'limit_exceeded');

    input.commands = [{...insert, count: DEFAULT_LIMITS.max_cells_per_command + 1}];
    assert.throws(() => decodeRequest(input), {code: 'limit_exceeded'});
});

test('rejects a two-cell formula fill under a one-cell budget', async () => {
    const input = request('scope-changed');
    const [fill] = input.commands as JsonObject[];
    fill.scope = 'fixed_members';
    input.limits = {max_cells_per_command: 1};
    const rejected = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(rejected.ok ? null : rejected.error.code, 'limit_exceeded');
    assert.throws(() => decodeRequest(input), {code: 'limit_exceeded'});

    input.limits = {max_cells_per_command: 2};
    const allowed = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.ok(allowed.ok && allowed.operation === 'apply');
    assert.deepEqual(allowed.checks.cells.map(cell => cell.a1), ['D2', 'D4']);
});

test('calculates the authoritative value and rejects a changed logical row set', async () => {
    const applied = await processFrame(Buffer.from(JSON.stringify(request('apply')) + '\n'));
    assert.equal(applied.ok, true, JSON.stringify(applied));
    if (applied.ok && applied.operation === 'apply') {
        const read = request('apply');
        read.operation = 'read';
        delete read.commands;
        read.workbook = JSON.parse(JSON.stringify(applied.workbook));
        (read.base as JsonObject).sha256 = applied.candidate_sha256;
        read.selector = {ranges: [{sheet_id: 'summary', range: 'B2'}]};
        const result = await processFrame(Buffer.from(JSON.stringify(read) + '\n'));
        assert.equal(result.ok && result.operation === 'read' && result.data.ranges[0].cells[0].value, 41, JSON.stringify(result));
        assert.equal(applied.candidate_sha256, sha256Canonical(applied.workbook));
    } else {
        assert.fail('expected an apply candidate');
    }
    const conflict = await processFrame(Buffer.from(JSON.stringify(request('scope-changed')) + '\n'));
    assert.equal(conflict.ok ? null : conflict.error.code, 'scope_changed');
});

test('reads rich literal, formula error and spill fields from a sparse selector', async () => {
    const input = request('apply');
    input.operation = 'read';
    delete input.commands;
    const workbook = input.workbook as JsonObject;
    const sheets = (workbook.native as JsonObject).sheets as Record<string, JsonObject>;
    sheets.detail.cellData = {0: {
        0: {v: 0.25, s: {n: {pattern: '0%'}}},
        1: {f: '=1/0'},
        2: {f: '="#DIV/0!"'},
        3: {f: '=SEQUENCE(3)'},
    }};
    input.base = {generation: 0, position: 42, sha256: sha256Canonical(workbook)};
    input.selector = {sparse: true, ranges: [{sheet_id: 'detail', range: 'A1:D10'}]};
    const result = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    if (!result.ok || result.operation !== 'read') assert.fail(JSON.stringify(result));
    const cells = new Map(result.data.ranges[0].cells.map(cell => [cell.a1, cell]));
    assert.equal(cells.size, 6);
    assert.equal(cells.get('A1')?.literal, 0.25);
    assert.equal(cells.get('A1')?.display_text, '25%');
    assert.equal(cells.get('A1')?.number_format, '0%');
    assert.equal(cells.get('B1')?.calc_error, '#DIV/0!');
    assert.equal(cells.get('B1')?.literal, null);
    assert.equal(cells.get('C1')?.value, '#DIV/0!');
    assert.equal(cells.get('C1')?.calc_error, null);
    assert.equal(cells.get('D1')?.value, 1);
    assert.equal(cells.get('D2')?.value, 2);
    assert.equal(cells.get('D3')?.value, 3);
    assert.equal(cells.get('D3')?.formula, null);
    assert.equal(cells.get('D3')?.literal, null);
    assert.equal(cells.get('D3')?.display_text, '3');
    assert.equal(cells.get('D3')?.calculated_position, 42);

    input.limits = {max_cells_per_command: 5};
    const limited = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(limited.ok ? null : limited.error.code, 'limit_exceeded');
});

test('rejects duplicate keys, missing LF and lossy integer tokens', async () => {
    for (const bytes of ['{"version":1,"version":1}\n', '{}', '{"counter":9007199254740993}\n']) {
        const result = await processFrame(Buffer.from(bytes));
        assert.equal(result.ok ? null : result.error.code, 'invalid_message');
    }
});

test('preserves optional opaque resources on a cell write and refuses structural shifts', async () => {
    const input = request('apply');
    const workbook = input.workbook as JsonObject;
    const native = workbook.native as JsonObject;
    const optional = {name: 'unknown.fixture', data: '{"unchanged":true}'};
    (native.resources as JsonObject[]).push(optional);
    (input.base as JsonObject).sha256 = sha256Canonical(workbook);
    const apply = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(apply.ok && apply.operation === 'apply', true);
    if (apply.ok && apply.operation === 'apply') {
        assert.deepEqual((apply.workbook.native.resources as JsonObject[]).find(item => item.name === optional.name), optional);
    }
    input.commands = [{kind: 'insert_row_before', sheet_id: 'detail', row: 3, count: 1}];
    const structural = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(structural.ok ? null : structural.error.code, 'unsupported_content');
    const mandatory = request('apply');
    const mandatoryBook = mandatory.workbook as JsonObject;
    ((mandatoryBook.native as JsonObject).resources as JsonObject[]).push({...optional, required: true});
    (mandatory.base as JsonObject).sha256 = sha256Canonical(mandatoryBook);
    const rejected = await processFrame(Buffer.from(JSON.stringify(mandatory) + '\n'));
    assert.equal(rejected.ok ? null : rejected.error.code, 'unsupported_content');
});

test('emits checks.cells for already-matching fill_formula targets and verifies expected_inputs', async () => {
    const baseReq = request('scope-changed');
    const wb = baseReq.workbook as JsonObject;
    const sheets = (wb.native as JsonObject).sheets as JsonObject;
    const expenses = sheets.expenses as JsonObject;
    const cellData = expenses.cellData as JsonObject;
    // Remove inserted row r-telecom2 so table has 2 rows (row 2 and row 3) and pre-seed D2 with =C2-B2.
    cellData['2'] = {'1': {t: 2, v: 200}, '2': {t: 2, v: 180}};
    delete cellData['3'];
    // Add an upstream formula column E2=60+60 referenced by C2? First test D2 preseeded as =C2-B2 while D3 is empty.
    (cellData['1'] as JsonObject)['3'] = {f: '=C2-B2', t: 2, v: 20};
    ((wb.tables as JsonObject[])[0] as JsonObject).rows = [
        {row_id: 'r-telecom', row: 2},
        {row_id: 'r-travel', row: 3},
    ];
    (baseReq.base as JsonObject).sha256 = sha256Canonical(wb);
    baseReq.commands = [
        {
            kind: 'fill_formula',
            sheet_id: 'expenses',
            table_id: 'costs',
            scope: 'fixed_members',
            row_ids: ['r-telecom', 'r-travel'],
            destination_column_id: 'delta',
            expression: {op: 'subtract', left_column_id: 'actual', right_column_id: 'plan'},
            expected_destination: [{formula: '=C2-B2'}, null],
            expected_inputs: [
                {left: {content: {number: 120}, value: 120}, right: {content: {number: 100}, value: 100}},
                {left: {content: {number: 180}, value: 180}, right: {content: {number: 200}, value: 200}},
            ],
        },
    ];

    const partialWrite = await processFrame(Buffer.from(JSON.stringify(baseReq) + '\n'));
    assert.equal(partialWrite.ok, true, JSON.stringify(partialWrite));
    if (partialWrite.ok && partialWrite.operation === 'apply') {
        assert.deepEqual(partialWrite.changed_ranges, [{sheet_id: 'expenses', range: 'D3'}]);
        assert.equal(partialWrite.checks.cells.length, 2);
        assert.equal(partialWrite.checks.cells[0].a1, 'D2');
        assert.equal(partialWrite.checks.cells[0].formula, '=C2-B2');
        assert.equal(partialWrite.checks.cells[0].value, 20);
        assert.equal(partialWrite.checks.cells[1].a1, 'D3');
        assert.equal(partialWrite.checks.cells[1].formula, '=C3-B3');
        assert.equal(partialWrite.checks.cells[1].value, -20);

        // Second pass where both D2 and D3 already match: changed_ranges is [] while checks.cells still contains both.
        const noopReq = JSON.parse(JSON.stringify(baseReq));
        noopReq.workbook = JSON.parse(JSON.stringify(partialWrite.workbook));
        noopReq.base.sha256 = partialWrite.candidate_sha256;
        noopReq.commands[0].expected_destination = [{formula: '=C2-B2'}, {formula: '=C3-B3'}];
        const noopWrite = await processFrame(Buffer.from(JSON.stringify(noopReq) + '\n'));
        assert.equal(noopWrite.ok, true, JSON.stringify(noopWrite));
        if (noopWrite.ok && noopWrite.operation === 'apply') {
            assert.deepEqual(noopWrite.changed_ranges, []);
            assert.equal(noopWrite.checks.cells.length, 2);
            assert.deepEqual(noopWrite.checks.cells.map(c => c.a1), ['D2', 'D3']);
        }
    }

    // Changed literal operand triggers precondition_failed.
    const changedLiteralReq = JSON.parse(JSON.stringify(baseReq));
    changedLiteralReq.workbook.native.sheets.expenses.cellData['1']['2'].v = 130;
    changedLiteralReq.base.sha256 = sha256Canonical(changedLiteralReq.workbook);
    const literalRejected = await processFrame(Buffer.from(JSON.stringify(changedLiteralReq) + '\n'));
    assert.equal(literalRejected.ok ? null : literalRejected.error.code, 'precondition_failed');

    // Formula operand whose upstream cell changed (even with stale cache 120) triggers precondition_failed after settle().
    const formulaInputReq = JSON.parse(JSON.stringify(baseReq));
    formulaInputReq.workbook.native.sheets.expenses.cellData['1']['4'] = {t: 2, v: 130};
    formulaInputReq.workbook.native.sheets.expenses.cellData['1']['2'] = {f: '=E2', t: 2, v: 120};
    formulaInputReq.base.sha256 = sha256Canonical(formulaInputReq.workbook);
    formulaInputReq.commands[0].expected_inputs[0].left = {content: {formula: '=E2'}, value: 120};
    const formulaRejected = await processFrame(Buffer.from(JSON.stringify(formulaInputReq) + '\n'));
    assert.equal(formulaRejected.ok ? null : formulaRejected.error.code, 'precondition_failed');
});

test('checks settled fill_formula operands before destination writes can change them', async () => {
    const input = request('scope-changed');
    const workbook = input.workbook as JsonObject;
    const sheets = (workbook.native as JsonObject).sheets as JsonObject;
    const cellData = (sheets.expenses as JsonObject).cellData as JsonObject;
    const row3 = cellData['2'] as JsonObject;
    row3['2'] = {f: '=SUM(D2,E3)', t: 2, v: 120};
    row3['4'] = {t: 2, v: 100};
    (input.base as JsonObject).sha256 = sha256Canonical(workbook);

    const [fill] = input.commands as JsonObject[];
    fill.scope = 'fixed_members';
    fill.row_ids = ['r-telecom', 'r-telecom2'];
    fill.expected_inputs = [
        {left: {content: {number: 120}, value: 120}, right: {content: {number: 100}, value: 100}},
        {left: {content: {formula: '=SUM(D2,E3)'}, value: 120}, right: {content: {number: 40}, value: 40}},
    ];

    // Filling D2 with 20 would bring C3 back to the approved 120.
    const rejected = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(rejected.ok ? null : rejected.error.code, 'precondition_failed');
    if (!rejected.ok) {
        assert.deepEqual(rejected.error.detail, {
            sheet_id: 'expenses', a1: 'C3', row_id: 'r-telecom2', operand: 'left', expected_value: 120, actual_value: 100,
        });
    }

    row3['2'] = {f: '=SUM(D2,E3)', t: 2, v: 100};
    row3['4'] = {t: 2, v: 120};
    (input.base as JsonObject).sha256 = sha256Canonical(workbook);
    const accepted = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.ok(accepted.ok && accepted.operation === 'apply', JSON.stringify(accepted));
    assert.deepEqual(accepted.checks.cells.map(({a1, value}) => ({a1, value})), [
        {a1: 'D2', value: 20},
        {a1: 'D3', value: 100},
    ]);
});

test('save() sorts native.resources by name then id', () => {
    const input = request('apply');
    const native = structuredClone((input.workbook as JsonObject).native) as JsonObject;
    const resources = native.resources as JsonObject[];
    native.resources = [...resources].reverse();
    const session = UniverWorkbookSession.open(native);
    try {
        const saved = session.save().resources as JsonObject[];
        const keys = saved.map(item => `${String(item.name)}\u0000${item.id ?? ''}`);
        const ordered = [...keys].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
        assert.deepEqual(keys, ordered);
        assert.ok(keys.length > 1);
        assert.notEqual(keys[0], keys[keys.length - 1]);
    } finally {
        session.dispose();
    }
});

test('a defined name that points at a deleted sheet becomes #REF!', async () => {
    const input = request('apply');
    const workbook = input.workbook as JsonObject;
    const native = workbook.native as JsonObject;
    const definedNames = (native.resources as JsonObject[]).find(resource => resource.name === 'SHEET_DEFINED_NAME_PLUGIN');
    assert.ok(definedNames);
    const namesIn: Record<string, JsonObject> = {};
    for (const [name, expression] of Object.entries({
        Prices: '=SUM(detail!$C$2:$C$3)',
        Caption: '="Detail!A1"',
        Mixed: '=IF(TRUE, "quoted ""Detail!A1""", SUM(Detail!A1,Summary!B2))',
        Foreign: "='[other]Detail'!A1",
    })) {
        namesIn[name] = {id: name, name, formulaOrRefString: expression, localSheetId: 'AllDefaultWorkbook'};
    }
    definedNames.data = JSON.stringify(namesIn);
    const summary = (native.sheets as JsonObject).summary as JsonObject;
    const cellData = summary.cellData as JsonObject;
    (cellData['1'] as JsonObject)['2'] = {f: '=SUM(Prices)', t: 2};
    workbook.tables = [];
    (input.base as JsonObject).sha256 = sha256Canonical(input.workbook);
    input.commands = [{kind: 'delete_sheet', sheet_id: 'detail'}];

    const res = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok || res.operation !== 'apply') return;
    const saved = (res.workbook.native.resources as JsonObject[]).find(resource => resource.name === 'SHEET_DEFINED_NAME_PLUGIN');
    const names = JSON.parse(String(saved?.data ?? '{}')) as Record<string, {formulaOrRefString: string}>;
    assert.equal(names.Prices?.formulaOrRefString, '=SUM(#REF!)');
    assert.equal(names.Caption?.formulaOrRefString, '="Detail!A1"');
    assert.equal(names.Mixed?.formulaOrRefString, '=IF(TRUE, "quoted ""Detail!A1""", SUM(#REF!,Summary!B2))');
    assert.equal(names.Foreign?.formulaOrRefString, "='[other]Detail'!A1");
    const summaryOut = (res.workbook.native.sheets as JsonObject).summary as JsonObject;
    const total = ((summaryOut.cellData as JsonObject)['1'] as JsonObject)['2'] as JsonObject;
    assert.equal(total.v, '#REF!', JSON.stringify(total));
});

test('executes set_boolean, structural row/column/sheet ops, format, merge/unmerge, and freeze in FORCED mode', async () => {
    const input = request('apply');
    const wb = input.workbook as JsonObject;
    (wb.native as JsonObject).locale = 'ruRU';
    const sheets = (wb.native as JsonObject).sheets as JsonObject;
    (sheets.detail as JsonObject).cellData = {
        '0': {'0': {t: 1, v: 'Flag'}, '1': {t: 1, v: 'X'}, '2': {t: 1, v: 'Y'}},
        '1': {'0': {t: 3, v: 0}, '1': {t: 2, v: 10}, '2': {t: 2, v: 20}},
        '2': {'0': {t: 3, v: 1}, '1': {t: 2, v: 30}, '2': {t: 2, v: 40}},
    };
    wb.tables = [{
        table_id: 't1', sheet_id: 'detail', header_row: 1,
        columns: [{column_id: 'flag', column: 1}, {column_id: 'x', column: 2}, {column_id: 'y', column: 3}],
        rows: [{row_id: 'r1', row: 2}, {row_id: 'r2', row: 3}],
    }];
    (input.base as JsonObject).sha256 = sha256Canonical(wb);
    input.commands = [
        {kind: 'set_boolean', sheet_id: 'detail', row: 2, column: 1, expected: {boolean: false}, value: true},
        {kind: 'set_formula', sheet_id: 'detail', row: 2, column: 4, expected: null, formula: '=AND(A2,B2=10)'},
        {kind: 'insert_column_before', sheet_id: 'detail', column: 2, count: 1},
        {kind: 'delete_column', sheet_id: 'detail', column: 2, count: 1},
        {kind: 'delete_row', sheet_id: 'detail', row: 3, count: 1},
        {kind: 'set_format', sheet_id: 'detail', start_row: 1, start_column: 1, end_row: 2, end_column: 2, format: {
            font: {bold: true, italic: true, size: 12, color: '#112233'},
            fill: '#EEEEEE',
            borders: {all: {style: 'thin', color: '#000000'}},
            alignment: {horizontal: 'right', vertical: 'middle', wrap: true},
            numFmt: '#,##0.00',
        }},
        {kind: 'merge_cells', sheet_id: 'detail', start_row: 4, start_column: 1, end_row: 5, end_column: 2},
        {kind: 'unmerge_cells', sheet_id: 'detail', start_row: 4, start_column: 1, end_row: 5, end_column: 2},
        {kind: 'set_freeze', sheet_id: 'detail', row_count: 1, column_count: 1},
        {kind: 'add_sheet', sheet_id: 'extra', name: 'Extra', index: 1, row_count: 20, column_count: 8},
        {kind: 'rename_sheet', sheet_id: 'extra', name: 'ExtraRenamed', expected_name: 'Extra'},
        {kind: 'delete_sheet', sheet_id: 'extra'},
    ];
    const res = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(res.ok, true, JSON.stringify(res));
    if (res.ok && res.operation === 'apply') {
        assert.equal(res.workbook.native.locale, 'ruRU');
        const boolCheck = res.checks.cells.find(c => c.sheet_id === 'detail' && c.a1 === 'A2');
        const formulaCheck = res.checks.cells.find(c => c.sheet_id === 'detail' && c.a1 === 'D2');
        assert.equal(boolCheck?.value, true);
        assert.equal(formulaCheck?.value, true);
        assert.deepEqual(res.workbook.tables[0].rows, [{row_id: 'r1', row: 2}]);
        const detailOut = (res.workbook.native.sheets as JsonObject).detail as JsonObject;
        assert.deepEqual(detailOut.freeze, {startRow: 1, startColumn: 1, ySplit: 1, xSplit: 1});
        assert.deepEqual(detailOut.mergeData, []);
    }
});

test('fill_formula supports add, multiply, divide, sum, average, if and safe template while rejecting unsafe templates', async () => {
    const baseReq = request('scope-changed');
    const wb = baseReq.workbook as JsonObject;
    const expenses = ((wb.native as JsonObject).sheets as JsonObject).expenses as JsonObject;
    expenses.cellData = {
        '0': {'0': {t: 1, v: 'Item'}, '1': {t: 2, v: 1}, '2': {t: 2, v: 2}, '3': {t: 2, v: 3}},
        '1': {'0': {t: 1, v: 'Tel'}, '1': {t: 2, v: 10}, '2': {t: 2, v: 20}},
        '2': {'0': {t: 1, v: 'Trv'}, '1': {t: 2, v: 5}, '2': {t: 2, v: 15}},
    };
    wb.tables = [{
        table_id: 'costs', sheet_id: 'expenses', header_row: 1,
        columns: [
            {column_id: 'plan', column: 2},
            {column_id: 'actual', column: 3},
            {column_id: 'delta', column: 4},
        ],
        rows: [{row_id: 'r1', row: 2}, {row_id: 'r2', row: 3}],
    }];
    (baseReq.base as JsonObject).sha256 = sha256Canonical(wb);

    for (const [expression, expectedValues] of [
        [{op: 'add', left_column_id: 'actual', right_column_id: 'plan'}, [30, 20]],
        [{op: 'multiply', left_column_id: 'actual', right_column_id: 'plan'}, [200, 75]],
        [{op: 'divide', left_column_id: 'actual', right_column_id: 'plan'}, [2, 3]],
        [{op: 'sum', column_ids: ['plan', 'actual']}, [30, 20]],
        [{op: 'average', column_ids: ['plan', 'actual']}, [15, 10]],
        [{op: 'if', condition: {left_column_id: 'actual', comparator: '>', right_value: 18}, then_column_id: 'actual', else_value: 0}, [20, 0]],
        [{op: 'template', template: '=({a}+{b})*2', params: {a: 'plan', b: 'actual'}}, [60, 40]],
    ] as const) {
        const req = JSON.parse(JSON.stringify(baseReq));
        req.commands = [{
            kind: 'fill_formula', sheet_id: 'expenses', table_id: 'costs', scope: 'fixed_members',
            row_ids: ['r1', 'r2'], destination_column_id: 'delta', expression, expected_destination: [null, null],
        }];
        const res = await processFrame(Buffer.from(JSON.stringify(req) + '\n'));
        assert.equal(res.ok, true, JSON.stringify(res));
        if (res.ok && res.operation === 'apply') {
            assert.deepEqual(res.checks.cells.map(c => c.value), expectedValues);
        }
    }

    for (const badTemplate of ['=A2+1', '=WEBSERVICE("https://x")', '={missing}+1']) {
        const badReq = JSON.parse(JSON.stringify(baseReq));
        badReq.commands = [{
            kind: 'fill_formula', sheet_id: 'expenses', table_id: 'costs', scope: 'fixed_members',
            row_ids: ['r1'], destination_column_id: 'delta',
            expression: {op: 'template', template: badTemplate, params: {a: 'plan'}},
            expected_destination: [null],
        }];
        assert.throws(() => decodeRequest(badReq), {code: 'invalid_message'});
    }
});

test('shifts value-based CF ranges on structural ops, allows untouched-sheet CF, and preserves SHEET_HYPER_LINK_PLUGIN', async () => {
    const input = request('apply');
    const wb = input.workbook as JsonObject;
    (wb.native as JsonObject).resources = [
        {name: 'SHEET_CONDITIONAL_FORMATTING_PLUGIN', data: JSON.stringify({
            detail: [{rule: {type: 'highlightCell', subType: 'number', operator: 'greaterThan', value: 5}, ranges: [{startRow: 1, startColumn: 0, endRow: 3, endColumn: 1, rangeType: 0}], cfId: 'cf1', stopIfTrue: false}],
        })},
        {name: 'SHEET_HYPER_LINK_PLUGIN', data: '{}'},
    ];
    (input.base as JsonObject).sha256 = sha256Canonical(wb);
    input.commands = [{kind: 'insert_row_before', sheet_id: 'detail', row: 2, count: 1}];
    const res = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(res.ok, true, JSON.stringify(res));
    if (res.ok && res.operation === 'apply') {
        const resList = res.workbook.native.resources as JsonObject[];
        const cf = resList.find(r => r.name === 'SHEET_CONDITIONAL_FORMATTING_PLUGIN');
        const parsed = JSON.parse(String(cf?.data));
        assert.equal(parsed.detail[0].ranges[0].startRow, 2);
        assert.equal(parsed.detail[0].ranges[0].endRow, 4);
        assert.ok(resList.some(r => r.name === 'SHEET_HYPER_LINK_PLUGIN'));
    }
});

function budgetAddition(left: string, right: string): JsonObject {
    const input = request('apply');
    const workbook = JSON.parse(readFileSync(new URL('./fixtures/budget-v2.json', import.meta.url), 'utf8'));
    const command = JSON.parse(readFileSync(new URL('./fixtures/owner-add.json', import.meta.url), 'utf8'));
    if (left !== 'rent' && right !== 'rent') workbook.tables[0].columns[2].column_id = 'left';
    if (left === 'right' || right === 'right') workbook.tables[0].columns[3].column_id = 'right';
    command.expression = {op: 'add', left_column_id: left, right_column_id: right};
    const reserved = [left, right].some(id => id === 'left' || id === 'right');
    command.expected_inputs = command.expected_inputs.map((row: Record<string, JsonObject>) => {
        const operand = (id: string) => row[id === 'left' ? 'rent' : id === 'right' ? 'utilities' : id];
        return reserved ? {left: operand(left), right: operand(right)} : {[left]: operand(left), [right]: operand(right)};
    });
    input.workbook = workbook;
    (input.base as JsonObject).sha256 = sha256Canonical(workbook);
    input.commands = [command];
    return input;
}

for (const [left, right, formula, values] of [
    ['left', 'left', '=C2+C2', [800, 700]],
    ['right', 'rent', '=D2+C2', [450, 390]],
    ['right', 'left', '=D2+C2', [450, 390]],
    ['rent', 'rent', '=C2+C2', [800, 700]],
    ['rent', 'utilities', '=C2+D2', [450, 390]],
] as const) {
    test(`adds budget columns ${left}+${right} by stable ID`, async () => {
        const input = budgetAddition(left, right);
        const result = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
        assert.ok(result.ok && result.operation === 'apply', JSON.stringify(result));
        assert.deepEqual(result.checks.cells.map(cell => cell.a1), ['E2', 'E3']);
        assert.equal(result.checks.cells[0].formula, formula);
        assert.deepEqual(result.checks.cells.map(cell => cell.value), values);
        const read = {...input, operation: 'read', workbook: result.workbook,
            base: {...input.base as JsonObject, sha256: result.candidate_sha256},
            selector: {ranges: [{sheet_id: 'budget', range: 'E4:F4'}]},
        };
        Reflect.deleteProperty(read, 'commands');
        const march = await processFrame(Buffer.from(JSON.stringify(read) + '\n'));
        assert.ok(march.ok && march.operation === 'read', JSON.stringify(march));
        assert.deepEqual(march.data.ranges[0].cells.map(cell => cell.value), [77, 88]);
    });
}

test('rejects ambiguous or swapped binary expectations before writing', async () => {
    const input = budgetAddition('right', 'left');
    const command = (input.commands as JsonObject[])[0];
    const [first, second] = command.expected_inputs as JsonObject[];
    const invalidExpectations: JsonObject[] = [{}, {left: first.left}];
    for (const invalid of invalidExpectations) {
        command.expected_inputs = [invalid, second];
        assert.throws(() => decodeRequest(input), {code: 'invalid_message'});
    }
    command.expected_inputs = [{left: first.right, right: first.left}, second];
    const result = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
    assert.equal(result.ok ? null : result.error.code, 'precondition_failed');
});

function readWithPadding(padding: string, range: string, id = 'p'): JsonObject {
    const source = JSON.parse(readFileSync(new URL('./fixtures/budget-v2.json', import.meta.url), 'utf8')) as JsonObject;
    const native = source.native as JsonObject;
    native.sheetOrder = ['grid'];
    const grid = (native.sheets as JsonObject).grid as JsonObject;
    native.sheets = {grid};
    grid.cellData = {0: {1: {v: padding, t: 1}}};
    source.tables = [];
    source.profile = {...WIRE_PROFILE};
    return {
        version: 1,
        request_id: id,
        operation: 'read',
        profile_id: WIRE_PROFILE.id,
        base: {generation: 0, position: 0, sha256: sha256Canonical(source)},
        workbook: source,
        selector: {ranges: [{sheet_id: 'grid', range}]},
    };
}

function rawHttpPost(
    port: number,
    path: string,
    body: Buffer,
    headers: Record<string, string> = {},
): Promise<{status: number; headers: Record<string, string | string[] | undefined>; body: Buffer}> {
    return new Promise((resolvePromise, reject) => {
        const req = httpRequest({
            host: '127.0.0.1',
            port,
            path,
            method: 'POST',
            headers: {
                Authorization: 'Bearer test-token',
                'Content-Type': 'application/json',
                'Content-Length': String(body.length),
                ...headers,
            },
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolvePromise({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
            }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

test('enforces M=16384 transport boundaries (including LF), UTF-8 bytes, gzip, CLI and HTTP', async () => {
    const limit = 16_384;
    const frame = (value: unknown): Buffer => Buffer.from(JSON.stringify(value) + '\n', 'utf8');
    const emptyBytes = frame(readWithPadding('', 'A1:A1')).length;

    assert.equal(frame(readWithPadding('я', 'A1:A1')).length - emptyBytes, 2);

    const exactReq = frame(readWithPadding('x'.repeat(limit - emptyBytes), 'A1:A1'));
    assert.equal(exactReq.length, limit);
    const exactFrameRes = await processFrame(exactReq, limit);
    assert.equal(exactFrameRes.ok, true);
    assert.ok(frame(exactFrameRes).length < limit);

    const overReq = frame(readWithPadding('x'.repeat(limit + 1 - emptyBytes), 'A1:A1'));
    assert.equal(overReq.length, limit + 1);
    const overFrameRes = await processFrame(overReq, limit);
    assert.equal(overFrameRes.ok ? null : overFrameRes.error.code, 'limit_exceeded');

    assert.equal((await processFrame(exactReq.subarray(0, -1), limit)).ok ? null : 'invalid_message', 'invalid_message');
    const doubleLf = Buffer.concat([frame(readWithPadding('a', 'A1:A1')), Buffer.from('\n', 'utf8')]);
    const doubleLfRes = await processFrame(doubleLf, limit);
    assert.equal(doubleLfRes.ok ? null : doubleLfRes.error.code, 'invalid_message');

    // Construct short requests whose responses are exact M and M+1 bytes.
    const measure = async (padding: string, id: string): Promise<Buffer> => {
        const res = await processFrame(frame(readWithPadding(padding, 'B1:B1', id)), limit * 2);
        assert.equal(res.ok, true);
        return frame(res);
    };
    const baseline = (await measure('x', 'p')).length;
    const step = (await measure('xx', 'p')).length - baseline;
    assert.ok(step > 0);
    const exactRespReq = (() => {
        const diff = limit - baseline;
        return frame(readWithPadding('x'.repeat(1 + Math.floor(diff / step)), 'B1:B1', 'p'.repeat(1 + (diff % step))));
    })();
    const overRespReq = (() => {
        const diff = limit + 1 - baseline;
        return frame(readWithPadding('x'.repeat(1 + Math.floor(diff / step)), 'B1:B1', 'r'.repeat(1 + (diff % step))));
    })();
    assert.ok(exactRespReq.length < limit && overRespReq.length < limit);
    assert.equal((await processFrame(exactRespReq, limit * 2).then(frame)).length, limit);
    assert.equal((await processFrame(overRespReq, limit * 2).then(frame)).length, limit + 1);

    // CLI boundary checks with M=16384, S=16383, formats=[]
    const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/cli.ts');
    const env = {
        ...process.env,
        SHEETS_MAX_MESSAGE_BYTES: String(limit),
        SHEETS_MAX_SNAPSHOT_BYTES: String(limit - 1),
        SHEETS_EXCHANGE_FORMATS: '',
    };
    const runCli = (args: string[], input: Buffer | string) => spawnSync(process.execPath, [cliPath, ...args], {
        input,
        env,
        timeout: 15_000,
    });

    const capsRun = runCli(['--capabilities'], '');
    assert.equal(capsRun.status, 0, capsRun.stderr.toString('utf8'));
    assert.match(capsRun.stdout.toString('utf8'), /^[^\r\n]+\n$/);
    const cliCaps = JSON.parse(capsRun.stdout.toString('utf8'));
    assert.deepEqual(cliCaps, {
        ready: true,
        limits: {snapshot_bytes: limit - 1, message_bytes: limit, import_bytes: 33_554_432, export_bytes: 33_554_432},
        formats: [],
    });

    const cliExactReq = runCli([], exactReq);
    assert.equal(cliExactReq.status, 0);
    assert.equal(JSON.parse(cliExactReq.stdout.toString('utf8')).ok, true);

    const cliOverReq = runCli([], overReq);
    assert.equal(cliOverReq.status, 0);
    assert.ok(cliOverReq.stdout.length < 1024);
    assert.equal(JSON.parse(cliOverReq.stdout.toString('utf8')).error.code, 'limit_exceeded');

    const cliExactResp = runCli([], exactRespReq);
    assert.equal(cliExactResp.status, 0);
    assert.equal(cliExactResp.stdout.length, limit);
    assert.equal(JSON.parse(cliExactResp.stdout.toString('utf8')).ok, true);

    const cliOverResp = runCli([], overRespReq);
    assert.equal(cliOverResp.status, 0);
    assert.ok(cliOverResp.stdout.length < 1024);
    const parsedOverResp = JSON.parse(cliOverResp.stdout.toString('utf8'));
    assert.equal(parsedOverResp.ok, false);
    assert.equal(parsedOverResp.error.code, 'limit_exceeded');
    assert.equal(parsedOverResp.request_id, JSON.parse(overRespReq.toString('utf8')).request_id);

    // HTTP server boundary checks
    const limits = parseRuntimeLimits(env);
    const serverHandle = createRuntimeHttpServer({
        token: 'test-token',
        limits,
        poolConfig: {maxWorkers: 1, maxQueue: 4, recycleEvery: 50, timeoutMs: 20_000, gzipMinBytes: 1_024},
    });
    await new Promise<void>(resolveListen => serverHandle.server.listen(0, '127.0.0.1', resolveListen));
    try {
        await serverHandle.readyPromise;
        assert.equal(serverHandle.ready(), true);
        const {port} = serverHandle.server.address() as AddressInfo;

        const readyRes = await fetch(`http://127.0.0.1:${port}/readyz`);
        assert.equal(readyRes.status, 200);
        assert.deepEqual(await readyRes.json(), cliCaps);

        const httpExactReq = await rawHttpPost(port, '/v1/operations', exactReq);
        assert.equal(httpExactReq.status, 200);
        assert.equal(JSON.parse(httpExactReq.body.toString('utf8')).ok, true);

        const httpOverReq = await rawHttpPost(port, '/v1/operations', overReq);
        assert.equal(httpOverReq.status, 413);
        assert.equal(JSON.parse(httpOverReq.body.toString('utf8')).error, 'limit_exceeded');

        const httpExactRespPlain = await rawHttpPost(port, '/v1/operations', exactRespReq);
        assert.equal(httpExactRespPlain.status, 200);
        assert.equal(httpExactRespPlain.body.length, limit);
        assert.equal(JSON.parse(httpExactRespPlain.body.toString('utf8')).ok, true);

        const httpExactRespGzip = await rawHttpPost(port, '/v1/operations', exactRespReq, {'Accept-Encoding': 'gzip'});
        assert.equal(httpExactRespGzip.status, 200);
        assert.equal(httpExactRespGzip.headers['content-encoding'], 'gzip');
        assert.ok(httpExactRespGzip.body.length < limit);
        assert.equal(gunzipSync(httpExactRespGzip.body).length, limit);

        const httpOverResp = await rawHttpPost(port, '/v1/operations', overRespReq, {'Accept-Encoding': 'gzip'});
        assert.equal(httpOverResp.status, 413);
        assert.equal(JSON.parse(httpOverResp.body.toString('utf8')).error, 'limit_exceeded');

        const httpNoLf = await rawHttpPost(port, '/v1/operations', exactReq.subarray(0, -1));
        assert.equal(httpNoLf.status, 200);
        assert.equal(JSON.parse(httpNoLf.body.toString('utf8')).error.code, 'invalid_message');

        const httpDoubleLf = await rawHttpPost(port, '/v1/operations', doubleLf);
        assert.equal(httpDoubleLf.status, 200);
        assert.equal(JSON.parse(httpDoubleLf.body.toString('utf8')).error.code, 'invalid_message');
    } finally {
        await serverHandle.close();
    }
});

test('enforces S (max_snapshot_bytes) on read and apply, supports sparse reads > 7 MiB at M=64 MiB, and enforces M in worker before IPC', async () => {
    const frame = (value: unknown): Buffer => Buffer.from(JSON.stringify(value) + '\n', 'utf8');

    // 1. S=500, M=16384 rejects a ~960B canonical workbook on read and CLI/HTTP, while capabilities/readyz remain healthy
    const smallReqObj = readWithPadding('x', 'A1:A1', 'small-s');
    const smallReqFrame = frame(smallReqObj);
    const overSnapDirect = await processFrame(smallReqFrame, 16_384, 500);
    assert.equal(overSnapDirect.ok ? null : overSnapDirect.error.code, 'limit_exceeded');

    const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/cli.ts');
    const smallSnapEnv = {
        ...process.env,
        SHEETS_MAX_MESSAGE_BYTES: '16384',
        SHEETS_MAX_SNAPSHOT_BYTES: '500',
        SHEETS_EXCHANGE_FORMATS: '',
    };
    const capsSmallS = spawnSync(process.execPath, [cliPath, '--capabilities'], {
        input: '',
        env: smallSnapEnv,
        timeout: 15_000,
    });
    assert.equal(capsSmallS.status, 0, capsSmallS.stderr.toString('utf8'));
    assert.equal(JSON.parse(capsSmallS.stdout.toString('utf8')).limits.snapshot_bytes, 500);

    const cliOverSnap = spawnSync(process.execPath, [cliPath], {
        input: smallReqFrame,
        env: smallSnapEnv,
        timeout: 15_000,
    });
    assert.equal(cliOverSnap.status, 0);
    assert.equal(JSON.parse(cliOverSnap.stdout.toString('utf8')).error.code, 'limit_exceeded');

    // Candidate snapshot exceeding S on apply is also rejected
    const applyReq = request('apply');
    const applyCanonicalLen = Buffer.byteLength(canonicalize(applyReq.workbook), 'utf8');
    applyReq.commands = [{kind: 'set_text', sheet_id: 'detail', row: 10, column: 1, expected: null, value: 'x'.repeat(500)}];
    const applyOverCandidate = await processFrame(frame(applyReq), 65_536, applyCanonicalLen + 100);
    assert.equal(applyOverCandidate.ok ? null : applyOverCandidate.error.code, 'limit_exceeded');

    // 2. Default M=64 MiB allows sparse read > 7 MiB (240 populated cells ~8.5 MiB)
    const bigSparseReq = readWithPadding('', 'A1:A240', 'sparse-big');
    const bigWb = bigSparseReq.workbook as JsonObject;
    const grid = ((bigWb.native as JsonObject).sheets as JsonObject).grid as JsonObject;
    grid.rowCount = 250;
    const cellPayload = 'v'.repeat(35_000);
    const cellData: Record<string, JsonObject> = {};
    for (let r = 0; r < 240; r++) {
        cellData[String(r)] = {'0': {v: cellPayload, t: 1}};
    }
    grid.cellData = cellData;
    (bigSparseReq.base as JsonObject).sha256 = sha256Canonical(bigWb);

    const regularBigRes = await processFrame(frame(bigSparseReq));
    assert.equal(regularBigRes.ok, true, JSON.stringify(regularBigRes));
    const regularBigBytes = frame(regularBigRes).length;
    assert.ok(regularBigBytes > 7 * 1024 * 1024, `expected > 7 MiB, got ${regularBigBytes}`);

    (bigSparseReq.selector as JsonObject).sparse = true;
    const sparseBigRes = await processFrame(frame(bigSparseReq));
    assert.equal(sparseBigRes.ok, true, sparseBigRes.ok ? '' : sparseBigRes.error.message);
    if (sparseBigRes.ok && sparseBigRes.operation === 'read') {
        assert.equal(sparseBigRes.data.ranges[0].cells.length, 240);
        assert.ok(frame(sparseBigRes).length > 7 * 1024 * 1024);
    }

    // Sparse read exceeding a smaller configured M returns limit_exceeded
    const sparseOverM = await processFrame(frame(bigSparseReq), 8_500_000);
    assert.equal(sparseOverM.ok ? null : sparseOverM.error.code, 'limit_exceeded');

    // 3. Worker checks full UTF-8 response frame + LF before IPC process.send
    const workerPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/worker.ts');
    const overRespReq = frame(readWithPadding('y'.repeat(9_000), 'B1:B1', 'ipc-over'));
    assert.ok(overRespReq.length < 16_384);
    const runWorkerIpc = async (payload: {frame: Buffer; maxBytes: number; maxSnapshotBytes: number}) => {
        const child = fork(workerPath, {serialization: 'advanced'});
        try {
            return await new Promise<{response?: unknown; limitExceeded?: boolean; requestId?: string | null}>((resolveMsg, rejectMsg) => {
                child.once('message', msg => resolveMsg(msg as {response?: unknown; limitExceeded?: boolean; requestId?: string | null}));
                child.once('error', rejectMsg);
                child.send(payload);
            });
        } finally {
            child.kill();
        }
    };
    const ipcMessage = await runWorkerIpc({frame: overRespReq, maxBytes: 16_384, maxSnapshotBytes: 32_768});
    assert.deepEqual(ipcMessage, {limitExceeded: true});

    // Also verify M=1024, S=1023 on CLI --capabilities, HTTP /readyz, and WireError with long request_id
    const minEnv = {
        ...process.env,
        SHEETS_MAX_MESSAGE_BYTES: '1024',
        SHEETS_MAX_SNAPSHOT_BYTES: '1023',
        SHEETS_EXCHANGE_FORMATS: '',
    };
    const capsMin = spawnSync(process.execPath, [cliPath, '--capabilities'], {
        input: '',
        env: minEnv,
        timeout: 15_000,
    });
    assert.equal(capsMin.status, 0, capsMin.stderr.toString('utf8'));
    assert.equal(JSON.parse(capsMin.stdout.toString('utf8')).limits.snapshot_bytes, 1023);

    const longIdPrefix = '{"version":2,"request_id":"';
    const longIdSuffix = '"}\n';
    const longId = 'r'.repeat(1024 - longIdPrefix.length - longIdSuffix.length);
    const longIdErrFrame = Buffer.from(longIdPrefix + longId + longIdSuffix, 'utf8');
    assert.equal(longIdErrFrame.length, 1024);

    const directLongIdErr = await processFrame(longIdErrFrame, 1024, 1023);
    assert.equal(directLongIdErr.ok, false);
    if (!directLongIdErr.ok) {
        assert.equal(directLongIdErr.error.code, 'limit_exceeded');
        assert.equal(directLongIdErr.request_id, null);
    }
    assert.ok(frame(directLongIdErr).length <= 1024);

    const ipcLongIdErr = await runWorkerIpc({frame: longIdErrFrame, maxBytes: 1024, maxSnapshotBytes: 1023});
    assert.deepEqual(ipcLongIdErr, {limitExceeded: true});
    assert.ok(Buffer.byteLength(JSON.stringify(ipcLongIdErr), 'utf8') <= 1024);

    const cliLongIdErr = spawnSync(process.execPath, [cliPath], {
        input: longIdErrFrame,
        env: minEnv,
        timeout: 15_000,
    });
    assert.equal(cliLongIdErr.status, 0, cliLongIdErr.stderr.toString('utf8'));
    assert.ok(cliLongIdErr.stdout.length <= 1024);
    const parsedCliLongIdErr = JSON.parse(cliLongIdErr.stdout.toString('utf8'));
    assert.equal(parsedCliLongIdErr.ok, false);
    assert.equal(parsedCliLongIdErr.error.code, 'limit_exceeded');
    assert.equal(parsedCliLongIdErr.request_id, null);

    const minServer = createRuntimeHttpServer({
        token: 'test-token',
        limits: parseRuntimeLimits(minEnv),
        poolConfig: {maxWorkers: 1, maxQueue: 4, recycleEvery: 50, timeoutMs: 20_000, gzipMinBytes: 1_024},
    });
    await new Promise<void>(resolveListen => minServer.server.listen(0, '127.0.0.1', resolveListen));
    try {
        await minServer.readyPromise;
        assert.equal(minServer.ready(), true);
        const {port} = minServer.server.address() as AddressInfo;
        const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
        assert.equal(ready.status, 200);
        assert.equal((await ready.json() as {limits: {snapshot_bytes: number}}).limits.snapshot_bytes, 1023);

        const httpLongIdErr = await rawHttpPost(port, '/v1/operations', longIdErrFrame);
        assert.equal(httpLongIdErr.status, 413);
        assert.ok(httpLongIdErr.body.length <= 1024);
        assert.equal(JSON.parse(httpLongIdErr.body.toString('utf8')).error, 'limit_exceeded');
    } finally {
        await minServer.close();
    }
});

test('returns HTTP 200 at M=13993 and HTTP 413 at M=13992 (while keeping CLI wire error) for one sparse read request', async () => {
    const frame = (value: unknown): Buffer => Buffer.from(JSON.stringify(value) + '\n', 'utf8');
    const sparseReq = readWithPadding('v'.repeat(4_498), 'A1:C1', 'sparse-rr');
    (sparseReq.selector as JsonObject).sparse = true;
    const sparseReqFrame = frame(sparseReq);
    assert.ok(sparseReqFrame.length < 13_992);

    const exactRes = await processFrame(sparseReqFrame, 13_993, 13_992);
    assert.equal(exactRes.ok, true);
    assert.equal(frame(exactRes).length, 13_993);

    const overRes = await processFrame(sparseReqFrame, 13_992, 13_991);
    assert.equal(overRes.ok, false);
    if (!overRes.ok) {
        assert.equal(overRes.error.code, 'limit_exceeded');
    }

    const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/cli.ts');
    const cliOver = spawnSync(process.execPath, [cliPath], {
        input: sparseReqFrame,
        env: {
            ...process.env,
            SHEETS_MAX_MESSAGE_BYTES: '13992',
            SHEETS_MAX_SNAPSHOT_BYTES: '13991',
            SHEETS_EXCHANGE_FORMATS: '',
        },
        timeout: 15_000,
    });
    assert.equal(cliOver.status, 0, cliOver.stderr.toString('utf8'));
    assert.ok(cliOver.stdout.length < 1024);
    const parsedCliOver = JSON.parse(cliOver.stdout.toString('utf8'));
    assert.equal(parsedCliOver.ok, false);
    assert.equal(parsedCliOver.error.code, 'limit_exceeded');
    assert.equal(parsedCliOver.request_id, 'sparse-rr');

    const workerPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/worker.ts');
    const child = fork(workerPath, {serialization: 'advanced'});
    try {
        const ipcMsg = await new Promise<{response?: unknown; limitExceeded?: boolean}>((resolveMsg, rejectMsg) => {
            child.once('message', msg => resolveMsg(msg as {response?: unknown; limitExceeded?: boolean}));
            child.once('error', rejectMsg);
            child.send({frame: sparseReqFrame, maxBytes: 13_992, maxSnapshotBytes: 13_991});
        });
        assert.deepEqual(ipcMsg, {limitExceeded: true});
    } finally {
        child.kill();
    }

    const startServer = async (messageBytes: number) => {
        const serverHandle = createRuntimeHttpServer({
            token: 'test-token',
            limits: parseRuntimeLimits({
                SHEETS_MAX_MESSAGE_BYTES: String(messageBytes),
                SHEETS_MAX_SNAPSHOT_BYTES: String(messageBytes - 1),
                SHEETS_EXCHANGE_FORMATS: '',
            }),
            poolConfig: {maxWorkers: 1, maxQueue: 4, recycleEvery: 50, timeoutMs: 20_000, gzipMinBytes: 65_536},
        });
        await new Promise<void>(resolveListen => serverHandle.server.listen(0, '127.0.0.1', resolveListen));
        await serverHandle.readyPromise;
        assert.equal(serverHandle.ready(), true);
        return serverHandle;
    };

    const okServer = await startServer(13_993);
    try {
        const {port} = okServer.server.address() as AddressInfo;
        const httpExact = await rawHttpPost(port, '/v1/operations', sparseReqFrame);
        assert.equal(httpExact.status, 200);
        assert.equal(httpExact.body.length, 13_993);
        assert.equal(JSON.parse(httpExact.body.toString('utf8')).ok, true);
    } finally {
        await okServer.close();
    }

    const overServer = await startServer(13_992);
    try {
        const {port} = overServer.server.address() as AddressInfo;
        const httpOver = await rawHttpPost(port, '/v1/operations', sparseReqFrame);
        assert.equal(httpOver.status, 413);
        assert.equal(JSON.parse(httpOver.body.toString('utf8')).error, 'limit_exceeded');
    } finally {
        await overServer.close();
    }
});

test('supports define_table, append_table_row, and sort_table while refusing unsafe cross-row formulas', async () => {
    const base = request('apply');
    const wb = base.workbook as JsonObject;
    wb.tables = [];
    const detail = ((wb.native as JsonObject).sheets as JsonObject).detail as JsonObject;
    detail.cellData = {
        '0': {'0': {v: 'Item', t: 1}, '1': {v: 'Qty', t: 1}, '2': {v: 'Price', t: 1}, '3': {v: 'Total', t: 1}},
        '1': {'0': {v: 'Beta', t: 1}, '1': {v: 2, t: 2}, '2': {v: 15, t: 2}, '3': {f: '=B2*C2'}},
    };
    (base.base as JsonObject).sha256 = sha256Canonical(wb);
    base.commands = [
        {
            kind: 'define_table',
            sheet_id: 'detail',
            table_id: 'orders',
            header_row: 1,
            columns: [
                {column_id: 'item', column: 1},
                {column_id: 'qty', column: 2},
                {column_id: 'price', column: 3},
                {column_id: 'total', column: 4},
            ],
            rows: [{row_id: 'r_beta', row: 2}],
        },
        {
            kind: 'append_table_row',
            sheet_id: 'detail',
            table_id: 'orders',
            values: [{item: {text: 'Alpha'}, qty: {number: 5}, price: {number: 2}}],
            new_row_ids: ['r_alpha'],
        },
        {
            kind: 'set_formula',
            sheet_id: 'detail',
            row: 3,
            column: 4,
            expected: null,
            formula: '=B3*C3',
        },
        {
            kind: 'sort_table',
            sheet_id: 'detail',
            table_id: 'orders',
            column_id: 'total',
            direction: 'asc',
        },
    ];
    const applied = await processFrame(Buffer.from(JSON.stringify(base) + '\n'));
    assert.equal(applied.ok, true, JSON.stringify(applied));
    if (!applied.ok || applied.operation !== 'apply') assert.fail('expected apply success');

    const sortedTable = applied.workbook.tables.find(t => t.table_id === 'orders');
    assert.ok(sortedTable);
    assert.deepEqual(sortedTable.rows, [{row_id: 'r_alpha', row: 2}, {row_id: 'r_beta', row: 3}]);

    // Readback confirms formulas moved and rewritten to their new rows: row 2 = Alpha (5*2=10), row 3 = Beta (2*15=30).
    const readReq = request('apply');
    readReq.operation = 'read';
    delete readReq.commands;
    readReq.workbook = JSON.parse(JSON.stringify(applied.workbook));
    (readReq.base as JsonObject).sha256 = applied.candidate_sha256;
    readReq.selector = {ranges: [{sheet_id: 'detail', range: 'A2:D3'}]};
    const readRes = await processFrame(Buffer.from(JSON.stringify(readReq) + '\n'));
    assert.equal(readRes.ok, true, JSON.stringify(readRes));
    if (!readRes.ok || readRes.operation !== 'read') assert.fail('expected read success');
    const cells = readRes.data.ranges[0].cells;
    assert.equal(cells.find(c => c.a1 === 'A2')?.value, 'Alpha');
    assert.equal(cells.find(c => c.a1 === 'D2')?.formula, '=B2*C2');
    assert.equal(cells.find(c => c.a1 === 'D2')?.value, 10);
    assert.equal(cells.find(c => c.a1 === 'A3')?.value, 'Beta');
    assert.equal(cells.find(c => c.a1 === 'D3')?.formula, '=B3*C3');
    assert.equal(cells.find(c => c.a1 === 'D3')?.value, 30);

    // Fail-closed when a table row holds a cross-row relative formula (=B2 on row 3).
    const unsafeReq = request('apply');
    unsafeReq.workbook = JSON.parse(JSON.stringify(applied.workbook));
    (unsafeReq.base as JsonObject).sha256 = applied.candidate_sha256;
    unsafeReq.commands = [
        {kind: 'set_formula', sheet_id: 'detail', row: 3, column: 4, expected: {formula: '=B3*C3'}, formula: '=D2+1'},
        {kind: 'sort_table', sheet_id: 'detail', table_id: 'orders', column_id: 'item', direction: 'desc'},
    ];
    const unsafeRes = await processFrame(Buffer.from(JSON.stringify(unsafeReq) + '\n'));
    assert.equal(unsafeRes.ok, false);
    if (!unsafeRes.ok) {
        assert.equal(unsafeRes.error.code, 'unsupported_content');
        assert.equal((unsafeRes.error.detail as {reason?: string})?.reason, 'unsafe_cross_row_formula');
    }
});

test('absolute sort references can span empty rows but cannot include another bound record', async () => {
    for (const end of [8, 9]) {
        const input = request('apply');
        const workbook = input.workbook as JsonObject;
        const detail = ((workbook.native as JsonObject).sheets as JsonObject).detail as JsonObject;
        detail.cellData = {
            '1': {'0': {t: 2, v: 2}, '1': {f: '=SUM($A$2:$A$' + end + ')'}},
            '8': {'0': {t: 2, v: 1}},
        };
        workbook.tables = [{
            sheet_id: 'detail', table_id: 'items', header_row: 1,
            columns: [{column_id: 'qty', column: 1}, {column_id: 'total', column: 2}],
            rows: [{row_id: 'first', row: 2}, {row_id: 'second', row: 9}],
        }];
        (input.base as JsonObject).sha256 = sha256Canonical(workbook);
        input.commands = [{kind: 'sort_table', sheet_id: 'detail', table_id: 'items', column_id: 'qty'}];
        const result = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
        if (end === 8) {
            if (!result.ok || result.operation !== 'apply') assert.fail(JSON.stringify(result));
            assert.deepEqual(result.workbook.tables[0].rows, [{row_id: 'second', row: 2}, {row_id: 'first', row: 9}]);
        } else {
            if (result.ok) assert.fail('an absolute range covering another member is unsafe');
            assert.equal((result.error.detail as {reason?: string})?.reason, 'unsafe_cross_row_formula');
        }
    }
});

test('sorting refuses shared table members and headers but permits side-by-side records', async () => {
    for (const [column, header, row, shared] of [[2, 1, 3, true], [2, 3, 4, true], [3, 1, 3, false]] as const) {
        const input = request('apply');
        const workbook = input.workbook as JsonObject;
        workbook.tables = [
            {
                sheet_id: 'detail', table_id: 'items', header_row: 1,
                columns: [{column_id: 'qty', column: 2}],
                rows: [{row_id: 'first', row: 2}, {row_id: 'second', row: 3}],
            },
            {
                sheet_id: 'detail', table_id: 'other', header_row: header,
                columns: [{column_id: 'other-qty', column}],
                rows: [{row_id: 'stationary', row}],
            },
        ];
        (input.base as JsonObject).sha256 = sha256Canonical(workbook);
        input.commands = [{kind: 'sort_table', sheet_id: 'detail', table_id: 'items', column_id: 'qty', direction: 'desc'}];
        const result = await processFrame(Buffer.from(JSON.stringify(input) + '\n'));
        if (shared) {
            if (result.ok) assert.fail('an overlapping sort must not return a candidate');
            assert.equal(result.error.code, 'unsupported_content');
            assert.equal((result.error.detail as {reason?: string})?.reason, 'overlapping_table_bindings');
        } else {
            if (!result.ok || result.operation !== 'apply') assert.fail(JSON.stringify(result));
            const bindings = result.workbook.tables;
            assert.equal(bindings.find(t => t.table_id === 'items')?.rows[0].row_id, 'second');
            assert.deepEqual(bindings.find(t => t.table_id === 'other')?.rows, [{row_id: 'stationary', row: 3}]);
        }
    }
});

test('sort_table preserves raw numeric values and numfmt display_text across styled cells', async () => {
    const base = request('apply');
    base.commands = [
        {
            kind: 'define_table',
            sheet_id: 'detail',
            table_id: 'styled_orders',
            header_row: 1,
            columns: [
                {column_id: 'item', column: 1},
                {column_id: 'amount', column: 2},
            ],
            rows: [{row_id: 'r_big', row: 2}],
        },
        {
            kind: 'set_number',
            sheet_id: 'detail',
            row: 2,
            column: 2,
            expected: {number: 2},
            value: 200,
        },
        {
            kind: 'append_table_row',
            sheet_id: 'detail',
            table_id: 'styled_orders',
            values: [{item: {text: 'Small'}, amount: {number: 50}}],
            new_row_ids: ['r_small'],
        },
        {
            kind: 'set_format',
            sheet_id: 'detail',
            start_row: 2,
            start_column: 2,
            end_row: 3,
            end_column: 2,
            format: {numFmt: '$#,##0.00'},
        },
        {
            kind: 'sort_table',
            sheet_id: 'detail',
            table_id: 'styled_orders',
            column_id: 'amount',
            direction: 'asc',
        },
    ];
    const applied = await processFrame(Buffer.from(JSON.stringify(base) + '\n'));
    assert.equal(applied.ok, true, JSON.stringify(applied));
    if (!applied.ok || applied.operation !== 'apply') assert.fail('expected apply success');

    const readReq = request('apply');
    readReq.operation = 'read';
    delete readReq.commands;
    readReq.workbook = JSON.parse(JSON.stringify(applied.workbook));
    (readReq.base as JsonObject).sha256 = applied.candidate_sha256;
    readReq.selector = {ranges: [{sheet_id: 'detail', range: 'B2:B3'}]};
    const readRes = await processFrame(Buffer.from(JSON.stringify(readReq) + '\n'));
    assert.equal(readRes.ok, true, JSON.stringify(readRes));
    if (!readRes.ok || readRes.operation !== 'read') assert.fail('expected read success');
    const cells = readRes.data.ranges[0].cells;
    assert.equal(cells[0]?.value, 50);
    assert.equal(cells[0]?.display_text, '$50.00');
    assert.equal(cells[1]?.value, 200);
    assert.equal(cells[1]?.display_text, '$200.00');
});

test('shiftRefRange shifts row and column intervals cleanly and drops fully deleted ranges', () => {
    const base = {startRow: 2, endRow: 5, startColumn: 1, endColumn: 4, rangeType: 0};
    assert.deepEqual(shiftRefRange(base, 'row', 1, 2, true), {startRow: 4, endRow: 7, startColumn: 1, endColumn: 4, rangeType: 0});
    assert.deepEqual(shiftRefRange(base, 'row', 3, 2, true), {startRow: 2, endRow: 7, startColumn: 1, endColumn: 4, rangeType: 0});
    assert.deepEqual(shiftRefRange(base, 'column', 2, 1, false), {startRow: 2, endRow: 5, startColumn: 1, endColumn: 3, rangeType: 0});
    assert.equal(shiftRefRange(base, 'row', 2, 4, false), null);
});
