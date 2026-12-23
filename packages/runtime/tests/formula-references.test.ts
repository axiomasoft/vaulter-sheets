import assert from 'node:assert/strict';
import test from 'node:test';
import {
    SharedFormulaRegistry,
    serializeFormula,
    shiftFormulaCopy,
    shiftFormulaStructural,
    tokenizeFormula,
} from '../src/formulas/references.ts';

test('tokenizeFormula round-trips byte-for-byte without shift', () => {
    const formulas = [
        '=A1+$B2+C$3+$D$4',
        '=SUM(2:2)+SUM(B:B)+SUM($2:$5)+SUM($A:$C)',
        '="A1"&"he""llo"&A1',
        "='My Sheet'!A1+'Bob''s Sheet'!$B2+Sheet3!C3",
        '=Table1[Q1]+Table1[[#All],[Total]]+LOG10(A1)',
        '=IF(A1>0,#REF!,A1*2)',
        '=Sheet1:Sheet3!A1',
    ];
    for (const formula of formulas) {
        const tokens = tokenizeFormula(formula);
        assert.equal(serializeFormula(tokens), formula, `round-trip failed for ${formula}`);
    }
});

test('shiftFormulaCopy handles required vectors and preserves literals/qualifiers/tables', () => {
    assert.equal(shiftFormulaCopy('=SUM(2:2)', 1, 0), '=SUM(3:3)');
    assert.equal(shiftFormulaCopy('=SUM(B:B)', 0, 1), '=SUM(C:C)');
    assert.equal(shiftFormulaCopy('=$A1+B$2', 1, 1), '=$A2+C$2');
    assert.equal(shiftFormulaCopy('="A1"&A1', 1, 0), '="A1"&A2');
    assert.equal(shiftFormulaCopy('=Table1[Q1]', 3, 2), '=Table1[Q1]');
    assert.equal(shiftFormulaCopy('=LOG10(A1)', 1, 0), '=LOG10(A2)');
    assert.equal(
        shiftFormulaCopy("='My Sheet'!A1+'Bob''s Sheet'!$B2", 1, 0),
        "='My Sheet'!A2+'Bob''s Sheet'!$B3",
    );
});

test('shiftFormulaCopy is reversible within grid bounds and emits #REF! out of bounds', () => {
    const formula = '=A5+$B6+C$7+$D$8+SUM(4:4)+SUM(D:D)';
    const shifted = shiftFormulaCopy(formula, 3, 2);
    const back = shiftFormulaCopy(shifted, -3, -2);
    assert.equal(back, formula);

    assert.equal(shiftFormulaCopy('=A1', -1, 0), '=#REF!');
    assert.equal(shiftFormulaCopy('=A1', 0, -1), '=#REF!');
    assert.equal(shiftFormulaCopy('=A1', 10, 0, {maxRows: 5}), '=#REF!');
});

test('shiftFormulaStructural shifts absolute refs on insert/delete unlike copy', () => {
    const formula = '=$A$5+B$5+$C2+SUM(5:5)';
    assert.equal(shiftFormulaCopy(formula, 2, 0), '=$A$5+B$5+$C4+SUM(7:7)');
    assert.equal(
        shiftFormulaStructural(formula, {kind: 'insert_rows', index: 3, count: 2}),
        '=$A$7+B$7+$C2+SUM(7:7)',
    );
    assert.equal(
        shiftFormulaStructural('=$A$5+B3', {kind: 'delete_rows', index: 3, count: 1}),
        '=$A$4+#REF!',
    );
    assert.equal(
        shiftFormulaStructural('=$B$1+SUM(B:B)', {kind: 'insert_cols', index: 2, count: 1}),
        '=$C$1+SUM(C:C)',
    );
});

test('SharedFormulaRegistry isolates sheets, rejects duplicates, checks ref, and defers early dependents', () => {
    const registry = new SharedFormulaRegistry();

    // Same si on two different sheets must be independent.
    assert.equal(registry.registerMaster('sheet-1', '0', 1, 2, '=A1+1', 'B1:B3').ok, true);
    assert.equal(registry.registerMaster('sheet-2', '0', 1, 4, '=C1*2', 'D1:D3').ok, true);

    assert.deepEqual(registry.resolveDependent('sheet-1', '0', 2, 2), {status: 'resolved', formula: '=A2+1'});
    assert.deepEqual(registry.resolveDependent('sheet-2', '0', 2, 4), {status: 'resolved', formula: '=C2*2'});

    // Duplicate master on the same sheet+si must fail.
    const dup = registry.registerMaster('sheet-1', '0', 2, 1, '=A2+1');
    assert.deepEqual(dup, {ok: false, code: 'duplicate_shared_formula_master'});

    // Dependent outside ref must fail.
    assert.deepEqual(registry.resolveDependent('sheet-1', '0', 5, 2), {status: 'error', code: 'out_of_shared_ref'});

    // Early dependent before master is deferred, then resolved.
    assert.deepEqual(registry.resolveDependent('sheet-1', '1', 3, 2), {status: 'deferred'});
    assert.equal(registry.registerMaster('sheet-1', '1', 1, 2, '=A1*10', 'B1:B4').ok, true);
    assert.deepEqual(registry.resolveDependent('sheet-1', '1', 3, 2), {status: 'resolved', formula: '=A3*10'});
});
