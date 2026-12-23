import assert from 'node:assert/strict';
import test from 'node:test';
import {
    PivotCache,
    excelSerial1900ToIsoDate,
    isPivotStale,
    recomputePivotData,
} from '../src/analysis/pivot.ts';

test('numeric profile groups 4, "4", empty, and 0 with SUM=4, COUNT=2 and excluded text diagnostic', () => {
    const result = recomputePivotData(
        {
            table_id: 'tbl-sales',
            rowField: { id: 'group', label: 'Group' },
            valueField: { id: 'amount', label: 'Amount' },
            aggregation: 'SUM',
            marker: 'rev-1',
        },
        [
            { group: 'A', amount: 4 },
            { group: 'A', amount: '4' },
            { group: 'A', amount: null },
            { group: 'A', amount: 0 },
        ],
    );

    assert.equal(result.total.sum, 4);
    assert.equal(result.total.count, 2);
    assert.equal(result.total.value, 4);
    assert.equal(result.total.excludedTextCount, 1);
    assert.equal(result.total.excludedEmptyCount, 1);
    assert.equal(result.stale, false);

    const textDiags = result.diagnostics.filter((d) => d.code === 'EXCLUDED_TEXT_VALUE');
    assert.equal(textDiags.length, 1);
    assert.equal(textDiags[0].rawValue, '4');
});

test('marker change marks pivot stale and invalidates cache', () => {
    const cache = new PivotCache();
    const initial = recomputePivotData(
        {
            table_id: 'tbl-legacy',
            rowField: { id: 'region' },
            valueField: { id: 'total' },
            aggregation: 'SUM',
            marker: 'rev-1',
        },
        [{ region: 'North', total: 2966 }],
    );

    cache.set('legacy', initial);
    assert.equal(cache.get('legacy', 'rev-1')?.total.value, 2966);
    assert.equal(isPivotStale('rev-1', 'rev-2'), true);
    assert.equal(cache.get('legacy', 'rev-2'), null);

    const staleCheck = recomputePivotData(
        {
            table_id: 'tbl-legacy',
            rowField: { id: 'region' },
            valueField: { id: 'total' },
            aggregation: 'SUM',
            marker: 'rev-1',
        },
        [{ region: 'North', total: 2966 }],
        { currentMarker: 'rev-2' },
    );
    assert.equal(staleCheck.stale, true);
    assert.ok(staleCheck.diagnostics.some((d) => d.code === 'STALE_MARKER'));
});

test('excelSerial1900ToIsoDate converts 1900-system serial dates accurately', () => {
    assert.equal(excelSerial1900ToIsoDate(1), '1900-01-01');
    assert.equal(excelSerial1900ToIsoDate(44927), '2023-01-01');
});
