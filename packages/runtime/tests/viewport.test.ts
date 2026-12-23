import assert from 'node:assert/strict';
import test from 'node:test';
import {
    RangeBlockIndex,
    SUPPORTED_BLOCK_SIZES,
    assertCompleteForAggregate,
    assertProjectionHashMatches,
    blockRowBounds,
    planViewportWindow,
    rowBlockIndex,
    type ViewportPage,
    type ViewportScope,
} from '../src/viewport/range-index.ts';

function scope(overrides: Partial<ViewportScope> = {}): ViewportScope {
    return {
        accountId: 'acc-1',
        workspaceId: 'ws-1',
        workbookId: 'wb-1',
        revision: 'rev-1',
        profile: 'sheets-v2',
        sheetId: 'sheet-1',
        ...overrides,
    };
}

function makePage(
    blockIndex: number,
    blockSize: 128 | 256 | 512,
    cells: ViewportPage['cells'],
    complete = true,
    hash = 'sha256:abc',
): Omit<ViewportPage, 'key'> {
    const {startRow, endRow} = blockRowBounds(blockIndex, blockSize);
    return {
        marker: 'm1',
        buildHash: hash,
        snapshotHash: hash,
        blockIndex,
        blockSize,
        bounds: {startRow, startColumn: 1, endRow, endColumn: 4},
        cells,
        complete,
    };
}

test('compares block sizes 128, 256 and 512 on an equal grid', () => {
    const counts = SUPPORTED_BLOCK_SIZES.map((blockSize) => {
        const plan = planViewportWindow({
            frozenRows: 2,
            visible: {startRow: 1, startColumn: 1, endRow: 1024, endColumn: 4},
            blockSize,
        });
        return plan.blocks.length;
    });
    assert.deepEqual(counts, [8, 4, 2]);
});

test('splits frozen and visible ranges without address overlap and reports separate stats', () => {
    const index = new RangeBlockIndex();
    const s = scope();
    const epoch = index.epochs.nextEpoch(s.revision);

    const plan = planViewportWindow({
        frozenRows: 2,
        visible: {startRow: 1, startColumn: 1, endRow: 4, endColumn: 2},
        blockSize: 256,
    });
    assert.equal(plan.frozen.length, 1);
    assert.equal(plan.visible.length, 1);
    assert.equal(plan.visible[0].startRow, 3);
    // requestedCells includes overlap (frozen 2x2=4 + raw visible 4x2=8 = 12), deduplicatedCells is 8
    assert.equal(plan.requestedCells, 12);
    assert.equal(plan.deduplicatedCells, 8);

    index.put(
        {...s, blockIndex: 0, blockSize: 256},
        makePage(0, 256, [
            {row: 1, column: 1, a1: 'A1', value: 'h1'},
            {row: 3, column: 1, a1: 'A3', value: 42},
        ]),
    );

    const res = index.readWindow(
        s,
        {frozenRows: 2, visible: {startRow: 1, startColumn: 1, endRow: 4, endColumn: 2}, blockSize: 256},
        epoch,
        s.revision,
    );
    assert.equal(res.status, 'ready');
    assert.equal(res.cells.length, 2);
    assert.equal(res.stats.requestedCells, 8);
    assert.equal(res.stats.readCells, 2);
    assert.equal(res.stats.missingBlocks, 0);
});

test('drops out-of-order stale epoch responses (page 5 vs page 9)', () => {
    const index = new RangeBlockIndex();
    const s5 = scope({revision: 'rev-5'});
    const s9 = scope({revision: 'rev-9'});

    const epoch5 = index.epochs.nextEpoch(s5.revision);
    const epoch9 = index.epochs.nextEpoch(s9.revision);

    index.put({...s5, blockIndex: 4, blockSize: 256}, makePage(4, 256, [{row: 1025, column: 1, a1: 'A1025', value: 'old'}]));
    index.put({...s9, blockIndex: 8, blockSize: 256}, makePage(8, 256, [{row: 2049, column: 1, a1: 'A2049', value: 'new'}]));

    const res9 = index.readWindow(s9, {frozenRows: 0, visible: {startRow: 2049, startColumn: 1, endRow: 2050, endColumn: 1}}, epoch9, s9.revision);
    const res5 = index.readWindow(s5, {frozenRows: 0, visible: {startRow: 1025, startColumn: 1, endRow: 1026, endColumn: 1}}, epoch5, s5.revision);

    assert.equal(res9.status, 'ready');
    assert.equal(res9.cells[0]?.value, 'new');
    assert.equal(res5.status, 'stale');
    assert.equal(res5.cells.length, 0);
});

test('rejects projection/snapshot hash mismatch and missing B256:B257 boundary block', () => {
    assert.throws(() => assertProjectionHashMatches('sha256:a', 'sha256:b'), /does not match/);

    const index = new RangeBlockIndex();
    const s = scope();
    const epoch = index.epochs.nextEpoch(s.revision);

    // Block 0 covers rows 1..256; Block 1 covers rows 257..512
    assert.equal(rowBlockIndex(256, 256), 0);
    assert.equal(rowBlockIndex(257, 256), 1);

    const p0 = index.put({...s, blockIndex: 0, blockSize: 256}, makePage(0, 256, [{row: 256, column: 2, a1: 'B256', value: 10}]));
    // Block 1 intentionally missing
    const res = index.readWindow(
        s,
        {frozenRows: 0, visible: {startRow: 256, startColumn: 2, endRow: 257, endColumn: 2}, blockSize: 256},
        epoch,
        s.revision,
    );
    assert.equal(res.status, 'pending');
    assert.deepEqual(res.missingBlocks, [1]);
    assert.throws(
        () => assertCompleteForAggregate([p0], {startRow: 256, startColumn: 2, endRow: 257, endColumn: 2}, 256),
        /Incomplete viewport block 1/,
    );
});

test('handles 100 switches on dense vs sparse workbooks and clears cache on access revoke', () => {
    const index = new RangeBlockIndex();
    const dense = scope({workbookId: 'dense'});
    const sparse = scope({workbookId: 'sparse'});

    for (let i = 0; i < 100; i++) {
        const active = i % 2 === 0 ? dense : sparse;
        const epoch = index.epochs.nextEpoch(active.revision);
        const cells = active.workbookId === 'dense'
            ? [{row: 1, column: 1, a1: 'A1', value: i}]
            : [];
        index.put({...active, blockIndex: 0, blockSize: 256}, makePage(0, 256, cells));
        const res = index.readWindow(active, {frozenRows: 0, visible: {startRow: 1, startColumn: 1, endRow: 1, endColumn: 1}}, epoch, active.revision);
        assert.equal(res.status, 'ready');
    }

    assert.equal(index.size(), 2);
    assert.equal(index.clearByAccess('acc-1', 'ws-1'), 2);
    assert.equal(index.size(), 0);
});
