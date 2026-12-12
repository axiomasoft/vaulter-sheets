import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {UniverWorkbookSession} from '../src/engine/univer.ts';
import {verifyWorkbookWithIronCalc} from '../src/engine/ironcalc.ts';
import {runOperation} from '../src/operation.ts';
import {WIRE_PROFILE} from '../src/profile.ts';
import {sha256Canonical, type JsonObject, type WorkbookV2} from '../src/protocol.ts';

function makeFormulaWorkbook(formula: string, settledValue: number): WorkbookV2 {
    return {
        format_version: 2,
        profile: WIRE_PROFILE,
        native: {
            id: 'wb_ic',
            name: 'IronCalcTest',
            appVersion: '1.5.2',
            locale: 'enUS',
            styles: {},
            resources: [],
            sheetOrder: ['sheet_1'],
            sheets: {
                sheet_1: {
                    id: 'sheet_1',
                    name: 'Sheet1',
                    rowCount: 20,
                    columnCount: 10,
                    cellData: {
                        '0': {
                            '0': {t: 2, v: 10},
                            '1': {t: 2, v: 20},
                            '2': {t: 2, v: settledValue, f: formula},
                        },
                    },
                },
            },
        },
        tables: [],
    };
}

test('verifyWorkbookWithIronCalc matches Univer arithmetic and detects mismatches', async () => {
    const okBook = makeFormulaWorkbook('=SUM(A1:B1)*2', 60);
    const okResult = await verifyWorkbookWithIronCalc(okBook);
    assert.equal(okResult.engine, '@ironcalc/nodejs');
    assert.equal(okResult.checked_formulas, 1);
    assert.equal(okResult.matched, 1);
    assert.equal(okResult.mismatched, 0);
    assert.deepEqual(okResult.discrepancies, []);

    const badBook = makeFormulaWorkbook('=SUM(A1:B1)*2', 999);
    const badResult = await verifyWorkbookWithIronCalc(badBook);
    assert.equal(badResult.mismatched, 1);
    assert.equal(badResult.discrepancies[0].a1, 'C1');
    assert.equal(badResult.discrepancies[0].univer_value, 999);
    assert.equal(badResult.discrepancies[0].ironcalc_value, '60');
});

test('runOperation attaches ironcalc_verification only when opt-in flag is set', async () => {
    const wb = makeFormulaWorkbook('=A1+B1', 30);
    const baseSha = sha256Canonical(wb);
    const resDefault = await runOperation({
        version: 1,
        request_id: 'ic_off',
        profile_id: WIRE_PROFILE.id,
        operation: 'read',
        base: {generation: 1, position: 0, sha256: baseSha},
        workbook: wb,
        selector: {ranges: [{sheet_id: 'sheet_1', range: 'A1:C1'}]},
    } as never);
    assert.equal(resDefault.ok, true);
    if (resDefault.ok) {
        assert.equal((resDefault as unknown as Record<string, unknown>).checks, undefined);
    }

    const resOptIn = await runOperation({
        version: 1,
        request_id: 'ic_on',
        profile_id: WIRE_PROFILE.id,
        operation: 'apply',
        base: {generation: 1, position: 0, sha256: baseSha},
        workbook: wb,
        commands: [{kind: 'set_number', sheet_id: 'sheet_1', row: 1, column: 1, expected: {number: 10}, value: 15}],
        ironcalc_verify: true,
    } as never);
    assert.equal(resOptIn.ok, true);
    if (resOptIn.ok && resOptIn.operation === 'apply') {
        const ic = (resOptIn.checks as Record<string, unknown>).ironcalc_verification as {matched: number; mismatched: number};
        assert.equal(ic.matched, 1);
        assert.equal(ic.mismatched, 0);
    }
});

test('profile candidates preserve value types and error codes in both engines', async () => {
    const vector = JSON.parse(readFileSync(new URL('../../../bench/engines/formula-cases.json', import.meta.url), 'utf8')) as {
        profile: string; inputs: number[][]; cases: [string, string, string, number | string][];
    };
    assert.equal(vector.profile, WIRE_PROFILE.id);
    const book = makeFormulaWorkbook('=1', 1);
    const rows: Record<string, JsonObject> = {};
    for (const [i, [a, b]] of vector.inputs.entries()) rows[i] = {0: {v: a, t: 2}, 1: {v: b, t: 2}};
    for (const [i, [, , f]] of vector.cases.entries()) (rows[i] ??= {})['2'] = {f};
    (book.native.sheets as Record<string, JsonObject>).sheet_1.cellData = rows;
    const session = UniverWorkbookSession.open(book.native);
    try {
        await session.settle(20_000);
        for (const [i, [name, variant, , expected]] of vector.cases.entries()) {
            const result = session.readback('sheet_1', {row: i + 1, column: 3});
            assert.equal(result.calc_error, typeof expected === 'string' ? expected : null, name + ' ' + variant);
            assert.equal(result.value, expected, name + ' ' + variant);
            assert.equal(result.literal, null);
        }
        const comparison = await verifyWorkbookWithIronCalc({...book, native: session.save()});
        assert.deepEqual(comparison.discrepancies, []);
        assert.equal(comparison.skipped_unsupported, 0);
        assert.equal(comparison.matched, vector.cases.length);
    } finally {
        session.dispose();
    }
});

test('IronCalc keeps input text as text, reads absolute names on the first sheet and flags unknown names', async () => {
    const book = makeFormulaWorkbook('=SUM(Amounts)', 30);
    const sheet = (book.native.sheets as Record<string, JsonObject>).sheet_1;
    sheet.name = 'Budget';
    book.native.resources = [{name: 'SHEET_DEFINED_NAME_PLUGIN', data: JSON.stringify({
        n1: {name: 'Amounts', id: 'n1', localSheetId: 'AllDefaultWorkbook', formulaOrRefString: '=Budget!$A$1:$B$1'},
    })}];
    const rows = sheet.cellData as Record<string, JsonObject>;
    rows['1'] = {
        0: {t: 1, v: '001'}, 1: {t: 1, v: '=1+2'}, 2: {f: '=LEN(A2)+LEN(B2)', t: 2, v: 7},
        3: {f: '=Budget!$B$1', t: 2, v: 20}, 4: {f: '=MISSING_PILOT_FUNCTION(3)', t: 1, v: '#NAME?'},
    };
    const check = await verifyWorkbookWithIronCalc(book);
    assert.deepEqual(check.discrepancies, []);
    assert.equal(check.matched, 3);
    assert.equal(check.skipped_unsupported, 1);
    rows['0']['0'] = {v: 15, t: 2};
    rows['0']['2'] = {f: '=SUM(Amounts)', t: 2, v: 35};
    assert.equal((await verifyWorkbookWithIronCalc(book)).matched, 3);
    // A cached text value that looks like a number must disagree with a computed number.
    rows['1']['3'] = {f: '=Budget!$B$1', t: 1, v: '20'};
    assert.equal((await verifyWorkbookWithIronCalc(book)).mismatched, 1);
});

test('absolute inputs stay fixed when sorting and arrays cannot be split into literals', async () => {
    const book = makeFormulaWorkbook('=1', 1);
    const sheet = (book.native.sheets as Record<string, JsonObject>).sheet_1;
    sheet.cellData = {
        0: {0: {v: 'Qty', t: 1}, 1: {v: 'Cost', t: 1}, 2: {v: 5, t: 2}},
        1: {0: {v: 3, t: 2}, 1: {f: '=A2*$C$1'}},
        2: {0: {v: 2, t: 2}, 1: {f: '=A3*$C$1'}},
    };
    const table = {
        header_row: 1, columns: [{column_id: 'qty', column: 1}, {column_id: 'cost', column: 2}],
        rows: [{row_id: 'r1', row: 2}, {row_id: 'r2', row: 3}],
    };
    const session = UniverWorkbookSession.open(book.native);
    try {
        const sorted = await session.sortTableRows('sheet_1', table, 1, 'asc', 20_000);
        assert.equal(sorted?.ordered[0].row_id, 'r2');
        await session.settle(20_000);
        const first = session.readback('sheet_1', {row: 2, column: 2});
        assert.equal(first.formula, '=A2*$C$1');
        assert.equal(first.value, 10);
        session.writeLiteral('sheet_1', {row: 3, column: 2}, null);
        session.writeFormula('sheet_1', {row: 2, column: 2}, '=SEQUENCE(2)');
        await session.settle(20_000);
        const spill = session.readback('sheet_1', {row: 3, column: 2});
        assert.equal(spill.value, 2);
        assert.equal(spill.literal, null);
        await assert.rejects(() => session.sortTableRows('sheet_1', table, 1, 'desc', 20_000), {code: 'unsupported_content'});
        assert.equal(session.readback('sheet_1', {row: 3, column: 2}).literal, null);
    } finally {
        session.dispose();
    }
});

test('changing one input refreshes a name, an absolute reference and a dependent IF', async () => {
    const book = makeFormulaWorkbook('=SUM(Amounts)', 30);
    const sheet = (book.native.sheets as Record<string, JsonObject>).sheet_1;
    const rows = sheet.cellData as Record<string, JsonObject>;
    rows['0']['3'] = {f: '=IF(C1>30,$A$1,0)'};
    book.native.resources = [{name: 'SHEET_DEFINED_NAME_PLUGIN', data: JSON.stringify({
        n1: {name: 'Amounts', id: 'n1', localSheetId: 'AllDefaultWorkbook', formulaOrRefString: '=Sheet1!$A$1:$B$1'},
    })}];
    const session = UniverWorkbookSession.open(book.native);
    try {
        const values = () => [3, 4].map(column => session.readback('sheet_1', {row: 1, column}).value);
        await session.settle(20_000);
        assert.deepEqual(values(), [30, 0]);
        session.writeLiteral('sheet_1', {row: 1, column: 1}, {number: 15});
        await session.settle(20_000);
        assert.deepEqual(values(), [35, 15]);
        const verification = await verifyWorkbookWithIronCalc({...book, native: session.save()});
        assert.equal(verification.matched, 2);
    } finally {
        session.dispose();
    }
});

test('empty defined-name resources are valid while malformed ones give a workbook refusal', async () => {
    const book = makeFormulaWorkbook('=A1+B1', 30);
    book.native.resources = [{name: 'SHEET_DEFINED_NAME_PLUGIN', data: ''}];
    assert.equal((await verifyWorkbookWithIronCalc(book)).matched, 1);
    book.native.resources = [{name: 'SHEET_DEFINED_NAME_PLUGIN', data: '{'}];
    await assert.rejects(() => verifyWorkbookWithIronCalc(book), {code: 'unsupported_content'});
});
