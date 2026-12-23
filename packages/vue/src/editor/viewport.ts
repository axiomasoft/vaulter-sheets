import {
    DEFAULT_BLOCK_SIZE,
    RangeBlockIndex,
    assertCompleteForAggregate,
    planViewportWindow,
    type CellRangeRect,
    type ViewportBlockSize,
    type ViewportPage,
    type ViewportReadResult,
    type ViewportScope,
    type ViewportWindowRequest,
} from '@vaulter/sheets-runtime/browser';

export interface ViewportControllerOptions {
    blockSize?: ViewportBlockSize;
}

export class ViewportController {
    private readonly index = new RangeBlockIndex();
    private readonly blockSize: ViewportBlockSize;
    private activeAbort: AbortController | null = null;

    constructor(options: ViewportControllerOptions = {}) {
        this.blockSize = options.blockSize ?? DEFAULT_BLOCK_SIZE;
    }

    beginRequest(revision: string): {epoch: number; signal: AbortSignal} {
        this.activeAbort?.abort();
        this.activeAbort = new AbortController();
        const epoch = this.index.epochs.nextEpoch(revision);
        return {epoch, signal: this.activeAbort.signal};
    }

    storePage(scope: ViewportScope, blockIndex: number, page: Omit<ViewportPage, 'key'>): ViewportPage {
        return this.index.put({...scope, blockIndex, blockSize: this.blockSize}, page);
    }

    readWindow(
        scope: ViewportScope,
        request: Omit<ViewportWindowRequest, 'blockSize'>,
        epoch: number,
        revision: string,
    ): ViewportReadResult {
        return this.index.readWindow(scope, {...request, blockSize: this.blockSize}, epoch, revision);
    }

    plan(request: Omit<ViewportWindowRequest, 'blockSize'>) {
        return planViewportWindow({...request, blockSize: this.blockSize});
    }

    assertAggregateReady(pages: readonly ViewportPage[], bounds: CellRangeRect): void {
        assertCompleteForAggregate(pages, bounds, this.blockSize);
    }

    livePages(): number {
        return this.index.size();
    }

    revokeAccess(accountId: string, workspaceId: string): number {
        this.activeAbort?.abort();
        this.activeAbort = null;
        return this.index.clearByAccess(accountId, workspaceId);
    }

    dispose(): void {
        this.activeAbort?.abort();
        this.activeAbort = null;
        this.index.clear();
    }
}
