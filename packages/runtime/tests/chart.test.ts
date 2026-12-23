import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildAccessibleTable,
    buildChartLayout,
    shiftChartReferences,
} from '../src/analysis/chart.ts';

test('line chart preserves negative region, zero axis, and missing gap without synthesizing zero', () => {
    const def = {
        id: 'chart-1',
        type: 'line' as const,
        title: 'Delta by Quarter',
        categorySource: 'Sheet1!A1:A3',
        valueSource: 'Sheet1!B1:B3',
        categories: ['Q1', 'Q2', 'Q3'],
        values: [-5, null, 10],
        missingPolicy: 'gap' as const,
        unit: 'pt',
        anchor: { sheetId: 'Sheet1', row: 2, col: 4, widthPt: 320, heightPt: 180 },
        marker: 'rev-1',
    };

    const layout = buildChartLayout(def);
    assert.equal(layout.hasNegative, true);
    assert.equal(layout.zeroAxisVisible, true);
    assert.equal(layout.minValue, -5);
    assert.equal(layout.maxValue, 10);
    assert.ok(layout.zeroAxisRatio > 0 && layout.zeroAxisRatio < 1);
    assert.equal(layout.points[1].value, null);
    assert.equal(layout.points[1].isMissing, true);
    assert.equal(layout.writable, false);

    const table = buildAccessibleTable(def);
    assert.equal(table.rows.length, 3);
    assert.equal(table.rows[0].value, -5);
    assert.equal(table.rows[1].value, null);
    assert.equal(table.rows[1].displayValue, 'missing');
    assert.equal(table.rows[2].value, 10);
});

test('shiftChartReferences shifts anchor row and column safely', () => {
    const shifted = shiftChartReferences(
        { sheetId: 'Sheet1', row: 2, col: 1, widthPt: 200, heightPt: 120 },
        3,
        -2,
    );
    assert.equal(shifted.row, 5);
    assert.equal(shifted.col, 0);
});
