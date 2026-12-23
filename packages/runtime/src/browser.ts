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
export {
    PivotCache,
    classifyPivotValue,
    excelSerial1900ToIsoDate,
    formatPivotRowKey,
    isPivotStale,
    recomputePivotData,
} from './analysis/pivot.ts';
export type {
    PivotAggregation,
    PivotBucket,
    PivotCellValue,
    PivotDefinition,
    PivotDiagnostic,
    PivotDiagnosticCode,
    PivotFieldSpec,
    PivotFilterSpec,
    PivotResult,
    PivotRowRecord,
} from './analysis/pivot.ts';
export {
    buildAccessibleTable,
    buildChartLayout,
    shiftChartReferences,
} from './analysis/chart.ts';
export type {
    AccessibleChartTable,
    ChartAnchor,
    ChartDefinition,
    ChartLayout,
    ChartPoint,
    ChartType,
    MissingValuePolicy,
} from './analysis/chart.ts';
export {
    PrintRevisionGuard,
    planPrintPages,
} from './print/page-plan.ts';
export type {
    MergedCellSpan,
    PlannedPage,
    PrintArea,
    PrintOrder,
    PrintPlanInput,
    PrintPlanResult,
} from './print/page-plan.ts';
