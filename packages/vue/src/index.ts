export { default as VaulterSpreadsheet } from './components/VaulterSpreadsheet.vue'
export { default as WorkbookAnalysis } from './components/WorkbookAnalysis.vue'
export type { VaulterRealtimeOptions, WorkbookSemanticReferenceSelection } from './components/VaulterSpreadsheet.vue'
export type { WorkbookSaveStatus } from './composables/useWorkbook'

export const SPREADSHEET_VIEWER_KEY = 'vaulter/univer' as const

export { createWorkbooksClient, WorkbookApiError } from './api/workbooks'
export {
  DEFAULT_REPLAY_SECONDS,
  WORKBOOK_COMMAND_RECORD_KIND,
  acknowledgeDraft,
  createDraftRecord,
  createMemoryDraftStore,
  draftBranchKey,
  draftNodePrefix,
  preserveBranchOnGenerationChange,
  resolveUnknownDraftStatus,
} from './api/workbookDrafts'
export type {
  ResolveStatusOptions,
  ResolveStatusResult,
  WorkbookDraftRecord,
  WorkbookDraftRecordState,
  WorkbookDraftScope,
  WorkbookDraftStore,
} from './api/workbookDrafts'
export { createHostWorkbooksClient } from './api/hostWorkbooks'
export type {
  HostWorkbookCapabilities,
  HostWorkbookDescriptor,
  HostWorkbooksClientOptions,
  HostWorkbookTransport,
} from './api/hostWorkbooks'
export { normalizeExchangeLosses } from './api/exchangeLosses'
export type { NormalizedExchangeLoss, NormalizedLossAction, NormalizedLossSeverity } from './api/exchangeLosses'
export type {
  BorderSideSpec,
  BorderStyleName,
  CellContent,
  Command,
  CommandOutcome,
  CreateWorkbookFromImportRequest,
  CreateWorkbookFromTemplateRequest,
  ExchangeCapabilities,
  ExchangeDiagnostic,
  ExchangeJob,
  ExchangeLossEntry,
  ExchangeReport,
  FormatSpec,
  FormulaExpression,
  Literal,
  OpenedWorkbook,
  ProvisionedWorkbookResult,
  Receipt,
  ReconcileImportOptions,
  ReconciliationReport,
  RegisterExchangeRequest,
  TableBinding,
  TableColumnBinding,
  TableRowBinding,
  Workbook,
  WorkbookIntent,
  WorkbookLocale,
  WorkbookMarker,
  WorkbookPresence,
  WorkbookPresenceSelection,
  WorkbookRoomSession,
  WorkbooksClient,
  WorkbookSelectionPayload,
  WorkbookSelectionRange,
  WorkbookTableSelection,
} from './api/workbooks'
