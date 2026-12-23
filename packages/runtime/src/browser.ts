export type {CellContent, Command, JsonObject, WorkbookV2} from './protocol.ts';
export {engineIndex, toA1} from './coordinates.ts';
export {
    WIRE_PROFILE,
    canonicalize,
    utf8ByteLength,
    assertProfileMatches,
    assertExchangeCapability,
    resolveExchangeCapabilities,
    SessionGuard,
} from './portable.ts';
export {
    DEFAULT_BLOCK_SIZE,
    SUPPORTED_BLOCK_SIZES,
    RangeBlockIndex,
    ViewportEpochGuard,
    assertBlockSize,
    assertCompleteForAggregate,
    assertProjectionHashMatches,
    blockRowBounds,
    countRectCells,
    formatCacheKey,
    planViewportWindow,
    rowBlockIndex,
} from './viewport/range-index.ts';
export type {
    CellRangeRect,
    ViewportBlockSize,
    ViewportCacheKey,
    ViewportCell,
    ViewportPage,
    ViewportReadResult,
    ViewportScope,
    ViewportStats,
    ViewportWindowPlan,
    ViewportWindowRequest,
} from './viewport/range-index.ts';
