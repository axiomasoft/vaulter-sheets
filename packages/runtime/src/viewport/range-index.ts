/** Derived row-block viewport index with epoch guards and completeness checks. */
import {toA1} from '../coordinates.ts';

export const SUPPORTED_BLOCK_SIZES = [128, 256, 512] as const;
export type ViewportBlockSize = (typeof SUPPORTED_BLOCK_SIZES)[number];
export const DEFAULT_BLOCK_SIZE: ViewportBlockSize = 256;

export interface CellRangeRect {
    startRow: number;
    startColumn: number;
    endRow: number;
    endColumn: number;
}

export interface ViewportCacheKey {
    accountId: string;
    workspaceId: string;
    workbookId: string;
    revision: string;
    profile: string;
    sheetId: string;
    blockIndex: number;
    blockSize: ViewportBlockSize;
}

export interface ViewportCell {
    row: number;
    column: number;
    a1: string;
    value: unknown;
    formula?: string | null;
    displayText?: string;
    calcError?: string | null;
}

export interface ViewportPage {
    key: string;
    marker: string;
    buildHash: string;
    snapshotHash: string;
    blockIndex: number;
    blockSize: ViewportBlockSize;
    bounds: CellRangeRect;
    cells: ViewportCell[];
    complete: boolean;
}

export interface ViewportWindowRequest {
    frozenRows: number;
    visible: CellRangeRect;
    blockSize?: ViewportBlockSize;
}

export interface ViewportWindowPlan {
    frozen: CellRangeRect[];
    visible: CellRangeRect[];
    blocks: number[];
    requestedCells: number;
    deduplicatedCells: number;
}

export interface ViewportStats {
    requestedCells: number;
    readCells: number;
    missingBlocks: number;
    livePages: number;
}

export type ViewportScope = Omit<ViewportCacheKey, 'blockIndex' | 'blockSize'>;

export interface ViewportReadResult {
    status: 'stale' | 'pending' | 'ready';
    epoch: number;
    revision: string;
    plan: ViewportWindowPlan;
    cells: ViewportCell[];
    missingBlocks: number[];
    stats: ViewportStats;
}

export function assertBlockSize(blockSize: number): ViewportBlockSize {
    if (blockSize === 128 || blockSize === 256 || blockSize === 512) {
        return blockSize;
    }
    throw new Error(`Unsupported viewport block size: ${blockSize}`);
}

export function rowBlockIndex(row: number, blockSize: ViewportBlockSize = DEFAULT_BLOCK_SIZE): number {
    return Math.floor((row - 1) / blockSize);
}

export function blockRowBounds(blockIndex: number, blockSize: ViewportBlockSize = DEFAULT_BLOCK_SIZE): {startRow: number; endRow: number} {
    const startRow = blockIndex * blockSize + 1;
    return {startRow, endRow: startRow + blockSize - 1};
}

export function formatCacheKey(key: ViewportCacheKey): string {
    return [
        key.accountId,
        key.workspaceId,
        key.workbookId,
        key.revision,
        key.profile,
        key.sheetId,
        String(key.blockSize),
        String(key.blockIndex),
    ].join('\x00');
}

export function countRectCells(rect: CellRangeRect): number {
    if (rect.endRow < rect.startRow || rect.endColumn < rect.startColumn) {
        return 0;
    }
    return (rect.endRow - rect.startRow + 1) * (rect.endColumn - rect.startColumn + 1);
}

/**
 * Split frozen rows and visible window so no cell address is requested twice.
 */
export function planViewportWindow(request: ViewportWindowRequest): ViewportWindowPlan {
    const blockSize = assertBlockSize(request.blockSize ?? DEFAULT_BLOCK_SIZE);
    const {visible} = request;
    const frozenCount = Math.max(0, Math.floor(request.frozenRows));

    const frozen: CellRangeRect[] = [];
    const clippedVisible: CellRangeRect[] = [];

    if (frozenCount > 0) {
        frozen.push({
            startRow: 1,
            startColumn: visible.startColumn,
            endRow: frozenCount,
            endColumn: visible.endColumn,
        });
    }

    if (visible.endRow > frozenCount) {
        clippedVisible.push({
            startRow: Math.max(visible.startRow, frozenCount + 1),
            startColumn: visible.startColumn,
            endRow: visible.endRow,
            endColumn: visible.endColumn,
        });
    }

    const blockSet = new Set<number>();
    for (const rect of [...frozen, ...clippedVisible]) {
        const first = rowBlockIndex(rect.startRow, blockSize);
        const last = rowBlockIndex(rect.endRow, blockSize);
        for (let b = first; b <= last; b++) {
            blockSet.add(b);
        }
    }

    const requestedCells = frozen.reduce((sum, r) => sum + countRectCells(r), 0)
        + countRectCells(visible);
    const deduplicatedCells = frozen.reduce((sum, r) => sum + countRectCells(r), 0)
        + clippedVisible.reduce((sum, r) => sum + countRectCells(r), 0);

    return {
        frozen,
        visible: clippedVisible,
        blocks: [...blockSet].sort((a, b) => a - b),
        requestedCells,
        deduplicatedCells,
    };
}

export function assertProjectionHashMatches(buildHash: string, snapshotHash: string): void {
    if (buildHash === '' || snapshotHash === '' || buildHash !== snapshotHash) {
        throw new Error(`Projection build hash (${buildHash}) does not match snapshot hash (${snapshotHash})`);
    }
}

/**
 * Guard against computing a false zero total when a block is missing or incomplete
 * (e.g. a gap on the B256:B257 boundary).
 */
export function assertCompleteForAggregate(
    pages: readonly ViewportPage[],
    bounds: CellRangeRect,
    blockSize: ViewportBlockSize = DEFAULT_BLOCK_SIZE,
): void {
    const byBlock = new Map<number, ViewportPage>();
    for (const page of pages) {
        if (page.blockSize === blockSize) {
            byBlock.set(page.blockIndex, page);
        }
    }
    const first = rowBlockIndex(bounds.startRow, blockSize);
    const last = rowBlockIndex(bounds.endRow, blockSize);
    for (let b = first; b <= last; b++) {
        const page = byBlock.get(b);
        if (!page || !page.complete) {
            const range = `${toA1({row: bounds.startRow, column: bounds.startColumn})}:${toA1({row: bounds.endRow, column: bounds.endColumn})}`;
            throw new Error(`Incomplete viewport block ${b} for aggregate range ${range}`);
        }
    }
}

export class ViewportEpochGuard {
    private epoch = 0;
    private revision = '';

    nextEpoch(revision: string): number {
        this.epoch += 1;
        this.revision = revision;
        return this.epoch;
    }

    currentEpoch(): number {
        return this.epoch;
    }

    currentRevision(): string {
        return this.revision;
    }

    isCurrent(epoch: number, revision: string): boolean {
        return epoch === this.epoch && revision === this.revision;
    }
}

export class RangeBlockIndex {
    private readonly pages = new Map<string, ViewportPage>();
    private readonly epochGuard = new ViewportEpochGuard();

    get epochs(): ViewportEpochGuard {
        return this.epochGuard;
    }

    size(): number {
        return this.pages.size;
    }

    put(key: ViewportCacheKey, page: Omit<ViewportPage, 'key'>): ViewportPage {
        assertProjectionHashMatches(page.buildHash, page.snapshotHash);
        const cacheKey = formatCacheKey(key);
        const stored: ViewportPage = {...page, key: cacheKey};
        this.pages.set(cacheKey, stored);
        return stored;
    }

    get(key: ViewportCacheKey): ViewportPage | undefined {
        return this.pages.get(formatCacheKey(key));
    }

    has(key: ViewportCacheKey): boolean {
        return this.pages.has(formatCacheKey(key));
    }

    readWindow(
        scope: ViewportScope,
        request: ViewportWindowRequest,
        epoch: number,
        revision: string,
    ): ViewportReadResult {
        const blockSize = assertBlockSize(request.blockSize ?? DEFAULT_BLOCK_SIZE);
        const plan = planViewportWindow({...request, blockSize});
        if (!this.epochGuard.isCurrent(epoch, revision)) {
            return {
                status: 'stale',
                epoch,
                revision,
                plan,
                cells: [],
                missingBlocks: [],
                stats: {
                    requestedCells: plan.deduplicatedCells,
                    readCells: 0,
                    missingBlocks: 0,
                    livePages: this.pages.size,
                },
            };
        }

        const missingBlocks: number[] = [];
        const loadedPages = new Map<number, ViewportPage>();
        for (const blockIndex of plan.blocks) {
            const page = this.get({...scope, blockIndex, blockSize});
            if (!page || !page.complete) {
                missingBlocks.push(blockIndex);
            } else {
                loadedPages.set(blockIndex, page);
            }
        }

        const rects = [...plan.frozen, ...plan.visible];
        const cells: ViewportCell[] = [];
        const seen = new Set<string>();
        for (const page of loadedPages.values()) {
            for (const cell of page.cells) {
                const inside = rects.some(
                    (r) => cell.row >= r.startRow && cell.row <= r.endRow
                        && cell.column >= r.startColumn && cell.column <= r.endColumn,
                );
                if (inside && !seen.has(cell.a1)) {
                    seen.add(cell.a1);
                    cells.push(cell);
                }
            }
        }

        return {
            status: missingBlocks.length > 0 ? 'pending' : 'ready',
            epoch,
            revision,
            plan,
            cells,
            missingBlocks,
            stats: {
                requestedCells: plan.deduplicatedCells,
                readCells: cells.length,
                missingBlocks: missingBlocks.length,
                livePages: this.pages.size,
            },
        };
    }

    clearByAccess(accountId: string, workspaceId: string): number {
        const prefix = `${accountId}\x00${workspaceId}\x00`;
        let removed = 0;
        for (const key of this.pages.keys()) {
            if (key.startsWith(prefix)) {
                this.pages.delete(key);
                removed += 1;
            }
        }
        return removed;
    }

    clear(): void {
        this.pages.clear();
    }
}
