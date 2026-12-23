/**
 * Public portable entry point (`@vaulter/sheets-runtime/portable`).
 * Must contain zero Node.js built-ins or globals (no process, Buffer, require, node:*).
 */
export {canonicalize, utf8ByteLength} from './portable/canonical.ts';
export {
    BANNED_PRODUCTION_PACKAGES,
    CONDITIONAL_FORMATTING_RESOURCE,
    DEFAULT_LIMITS,
    PROFILE,
    PROFILE_MANIFEST,
    PROFILE_RESOURCES,
    PROFILE_SCHEMA_VERSION,
    RUNTIME_PROCESS,
    SHEET_VISIBILITY_RESOURCE,
    SUPPORTED_COMMANDS,
    WIRE_PROFILE,
    assertCommandAllowed,
    assertProductionDependencies,
    assertProfileMatches,
    gateCommand,
    isBannedProductionPackage,
    type GateDecision,
    type GateReason,
    type ProfilePlugin,
    type ProfileRef,
    type SupportedCommand,
    type WireProfileRef,
} from './portable/profile.ts';
export {
    DEFAULT_PORTABLE_BYTE_LIMITS,
    SessionGuard,
    defaultScheduleDispose,
    defaultUtf8ByteLength,
    type PortableRuntimePorts,
    type RuntimeByteLimits,
} from './portable/ports.ts';
export {
    assertExchangeCapability,
    resolveExchangeCapabilities,
    type ExchangeBytePort,
    type ExchangeFormat,
    type ExchangeOperationKind,
    type PortableExchangeCapabilities,
    type ZipPartReader,
} from './portable/exchange.ts';
export {
    verifyPortableBase,
    verifyPortableCandidate,
    type PortableEnvelopeCheck,
    type VerifiedBaseResult,
} from './portable/run.ts';
export {engineIndex, toA1} from './coordinates.ts';
export {WireError} from './wire-error.ts';
export {
    planWorkbookMerge,
    type MergeBaseInput,
    type MergeBranchInput,
    type MergeCandidate,
    type MergeConflict,
    type MergePlanInput,
    type MergePlanResult,
    type MergeReceipt,
    type StyleTree,
    type ValidationRule,
} from './merge/plan.ts';
export {
    planXlsxMerge,
    type XlsxMergeConflict,
    type XlsxMergeInput,
    type XlsxMergeResult,
} from './merge/xlsx.ts';
export {
    buildMergeCommands,
    type MergeCommand,
} from './merge/commands.ts';
export {
    buildDependencyGraph,
    detectCycles,
    evaluateCells,
    extractReferences,
    findReadPath,
    hasOpaqueOrVolatileFunction,
} from './merge/dependencies.ts';
export {
    addressInRange,
    colIndexToLetters,
    colLettersToIndex,
    computeSortedRowOrder,
    formatCellAddress,
    mapRowThroughOps,
    parseCellAddress,
    parseRangeAddress,
    type CellValue,
    type ParsedAddress,
    type StructuralOp,
    type TableDef,
    type TableEdit,
} from './merge/axes.ts';
