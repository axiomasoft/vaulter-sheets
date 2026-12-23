import assert from 'node:assert/strict';
import test from 'node:test';
import {
    DATA_VALIDATION_RESOURCE,
    EXCEL_MAX_ROW,
    ValidationIndex,
    parseSqrefIntervals,
} from '../src/validation/index.ts';
import {
    evaluateRule,
    isBlankValue,
    parseDateSerial,
    validateTargets,
} from '../src/validation/evaluate.ts';

test('parseSqrefIntervals keeps disjoint gaps free and does not expand whole columns', () => {
    const disjoint = parseSqrefIntervals('A1:A5 A8:A10', 's1');
    assert.equal(disjoint.length, 2);
    const index = new ValidationIndex([
        {
            uid: 'dv_gap',
            sheetId: 's1',
            sqref: 'A1:A5 A8:A10',
            intervals: disjoint,
            type: 'whole',
            operator: 'between',
            formula1: '-50',
            formula2: '50',
            allowBlank: true,
            supported: true,
        },
    ]);
    assert.equal(index.rulesAt('s1', 3, 1).length, 1);
    assert.equal(index.rulesAt('s1', 6, 1).length, 0, 'gap row 6 must remain free');
    assert.equal(index.rulesAt('s1', 7, 1).length, 0, 'gap row 7 must remain free');
    assert.equal(index.rulesAt('s1', 9, 1).length, 1);

    const wholeCol = parseSqrefIntervals('B:B', 's1');
    assert.equal(wholeCol.length, 1);
    assert.equal(wholeCol[0].wholeColumn, true);
    assert.equal(wholeCol[0].startRow, 1);
    assert.equal(wholeCol[0].endRow, EXCEL_MAX_ROW);
    assert.equal(wholeCol[0].startColumn, 2);
    assert.equal(wholeCol[0].endColumn, 2);
});

test('whole between -50..50 accepts boundaries and rejects mixed batch atomically without leaking values', () => {
    const index = new ValidationIndex([
        {
            uid: 'dv_range',
            sheetId: 's1',
            sqref: 'A1:A3',
            intervals: parseSqrefIntervals('A1:A3', 's1'),
            type: 'whole',
            operator: 'between',
            formula1: '-50',
            formula2: '50',
            allowBlank: true,
            supported: true,
        },
    ]);

    const okResult = validateTargets(index, [
        {sheetId: 's1', row: 1, column: 1, address: 'A1', value: {number: -50}},
        {sheetId: 's1', row: 2, column: 1, address: 'A2', value: {number: 0}},
        {sheetId: 's1', row: 3, column: 1, address: 'A3', value: {number: 50}},
    ]);
    assert.deepEqual(okResult, {ok: true});

    // Mixed batch: 49 is valid, 51 violates -> entire batch rejected with minimal metadata
    const failResult = validateTargets(index, [
        {sheetId: 's1', row: 1, column: 1, address: 'A1', value: {number: 49}},
        {sheetId: 's1', row: 2, column: 1, address: 'A2', value: {number: 51}},
    ]);
    assert.deepEqual(failResult, {
        ok: false,
        code: 'precondition_failed',
        reason: 'validation_failed',
        ruleId: 'dv_range',
        address: 'A2',
    });
    assert.deepEqual(Object.keys(failResult).sort(), ['address', 'code', 'ok', 'reason', 'ruleId']);
});

test('list validation preserves type difference between "01" and 1', () => {
    const rule = {
        uid: 'dv_list',
        sheetId: 's1',
        sqref: 'A1:A2',
        intervals: parseSqrefIntervals('A1:A2', 's1'),
        type: 'list',
        formula1: '["01","02"]',
        allowBlank: false,
        supported: true,
    };
    assert.deepEqual(evaluateRule(rule, {text: '01'}, 'A1'), {ok: true});
    assert.deepEqual(evaluateRule(rule, {number: 1}, 'A2'), {
        ok: false,
        reason: 'validation_failed',
        ruleId: 'dv_list',
        address: 'A2',
    });
});

test('allowBlank distinguishes empty from 0 and false in both states', () => {
    assert.equal(isBlankValue(null), true);
    assert.equal(isBlankValue({text: ''}), true);
    assert.equal(isBlankValue({number: 0}), false);
    assert.equal(isBlankValue({boolean: false}), false);

    const base = {
        uid: 'dv_blank',
        sheetId: 's1',
        sqref: 'A1:A4',
        intervals: parseSqrefIntervals('A1:A4', 's1'),
        type: 'whole',
        operator: 'equal' as const,
        formula1: '0',
        supported: true,
    };

    const allow = {...base, allowBlank: true};
    assert.deepEqual(evaluateRule(allow, null, 'A1'), {ok: true});
    assert.deepEqual(evaluateRule(allow, {text: ''}, 'A1'), {ok: true});
    assert.deepEqual(evaluateRule(allow, {number: 0}, 'A1'), {ok: true});
    assert.equal(evaluateRule(allow, {boolean: false}, 'A1').ok, false);

    const disallow = {...base, allowBlank: false};
    assert.equal(evaluateRule(disallow, null, 'A1').ok, false);
    assert.equal(evaluateRule(disallow, {text: ''}, 'A1').ok, false);
    assert.deepEqual(evaluateRule(disallow, {number: 0}, 'A1'), {ok: true});
    assert.equal(evaluateRule(disallow, {boolean: false}, 'A1').ok, false);
});

test('date validation handles 1900, 1904, and serial 60', () => {
    assert.equal(parseDateSerial('1900-02-29', false), 60);
    const s1900 = parseDateSerial('2026-01-15', false)!;
    const s1904 = parseDateSerial('2026-01-15', true)!;
    assert.ok(s1900 > s1904);

    const rule = {
        uid: 'dv_date',
        sheetId: 's1',
        sqref: 'A1',
        intervals: parseSqrefIntervals('A1', 's1'),
        type: 'date',
        operator: 'between' as const,
        formula1: '1900-02-28',
        formula2: '1900-03-01',
        allowBlank: true,
        supported: true,
    };
    assert.deepEqual(evaluateRule(rule, {number: 60}, 'A1', {date1904: false}), {ok: true});
    assert.equal(evaluateRule(rule, {number: 62}, 'A1', {date1904: false}).ok, false);
});

test('insertRows shifts finite intervals and keeps whole-column intervals intact', () => {
    const index = new ValidationIndex([
        {
            uid: 'dv_shift',
            sheetId: 's1',
            sqref: 'A3:A5',
            intervals: parseSqrefIntervals('A3:A5', 's1'),
            type: 'whole',
            operator: 'between',
            formula1: '0',
            formula2: '10',
            allowBlank: true,
            supported: true,
        },
        {
            uid: 'dv_col',
            sheetId: 's1',
            sqref: 'B:B',
            intervals: parseSqrefIntervals('B:B', 's1'),
            type: 'decimal',
            operator: 'greaterThanOrEqual',
            formula1: '0',
            allowBlank: true,
            supported: true,
        },
    ]);

    index.insertRows('s1', 2, 2);
    assert.equal(index.rulesAt('s1', 3, 1).length, 0);
    assert.equal(index.rulesAt('s1', 5, 1).length, 1);
    assert.equal(index.rulesAt('s1', 7, 1).length, 1);
    assert.equal(index.rulesAt('s1', 1, 2).length, 1);
    assert.equal(index.rulesAt('s1', EXCEL_MAX_ROW, 2).length, 1);
});

test('ValidationIndex.fromNative parses SHEET_DATA_VALIDATION_PLUGIN and marks unsupported rules', () => {
    const native = {
        resources: [
            {
                name: DATA_VALIDATION_RESOURCE,
                data: JSON.stringify({
                    s1: [
                        {
                            uid: 'dv_num',
                            type: 'whole',
                            operator: 'between',
                            formula1: '-50',
                            formula2: '50',
                            allowBlank: true,
                            ranges: [{startRow: 0, endRow: 2, startColumn: 0, endColumn: 0}],
                        },
                        {
                            uid: 'dv_custom',
                            type: 'custom',
                            formula1: '=A1>0',
                            ranges: [{startRow: 0, endRow: 0, startColumn: 1, endColumn: 1}],
                        },
                    ],
                }),
            },
        ],
    };

    const index = ValidationIndex.fromNative(native);
    assert.equal(index.rulesForSheet('s1').length, 2);
    const fail = validateTargets(
        index,
        [{sheetId: 's1', row: 1, column: 2, address: 'B1', value: {number: 1}}],
        {strict: true},
    );
    assert.deepEqual(fail, {
        ok: false,
        code: 'precondition_failed',
        reason: 'validation_unsupported',
        ruleId: 'dv_custom',
        address: 'B1',
    });
});
