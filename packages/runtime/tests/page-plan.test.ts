import assert from 'node:assert/strict';
import test from 'node:test';
import { PrintRevisionGuard, planPrintPages } from '../src/print/page-plan.ts';

test('header plus one data row fits on a single page in pt units', () => {
    const plan = planPrintPages({
        marker: 'rev-1',
        fontSetId: 'fontset-cyrillic-v1',
        pageWidthPt: 400,
        pageHeightPt: 100,
        rowHeightsPt: [30, 40],
        colWidthsPt: [100, 120],
        repeatHeaderRows: 1,
        order: 'down-then-across',
    });

    assert.equal(plan.ok, true);
    if (!plan.ok) {
        return;
    }
    assert.equal(plan.unit, 'pt');
    assert.equal(plan.fontSetId, 'fontset-cyrillic-v1');
    assert.equal(plan.pages.length, 1);
    assert.deepEqual(plan.pages[0].headerRows, [0]);
    assert.deepEqual(plan.pages[0].rowSlice, { start: 1, end: 1 });
});

test('header larger than usable page height fails with HEADER_EXCEEDS_PAGE', () => {
    const plan = planPrintPages({
        marker: 'rev-1',
        fontSetId: 'fontset-cyrillic-v1',
        pageWidthPt: 400,
        pageHeightPt: 80,
        marginTopPt: 10,
        marginBottomPt: 10,
        rowHeightsPt: [70, 20],
        colWidthsPt: [100],
        repeatHeaderRows: 1,
    });

    assert.equal(plan.ok, false);
    if (plan.ok) {
        return;
    }
    assert.equal(plan.error, 'HEADER_EXCEEDS_PAGE');
});

test('PrintRevisionGuard rejects mid-print marker change without mixing revisions', () => {
    const guard = new PrintRevisionGuard('rev-10');
    guard.assertMarker('rev-10');
    assert.throws(() => guard.assertMarker('rev-11'), /Print revision mismatch/);
    assert.equal(guard.isCancelled, true);
});
