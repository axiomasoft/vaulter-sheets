import {
  WorkbookApiError,
  type CommandOutcome,
  type ExchangeCapabilities,
  type ExchangeJob,
  type OpenedWorkbook,
  type Receipt,
  type RegisterExchangeRequest,
  type WorkbookIntent,
  type WorkbooksClient,
} from './workbooks.ts'

export interface HostWorkbookCapabilities {
  calculate: boolean
  importCsv?: boolean
  exportCsv?: boolean
  importXlsx?: boolean
  exportXlsx?: boolean
}

export interface HostWorkbookDescriptor {
  workspaceId: string
  resourceId: string
  baseRevision: string
  capabilities: HostWorkbookCapabilities
}

export interface HostWorkbookTransport {
  openWorkbook(descriptor: { workspaceId?: string; resourceId: string }): Promise<OpenedWorkbook>
  submitCommand(
    descriptor: { workspaceId?: string; resourceId: string },
    intent: WorkbookIntent,
    baseRevision: string,
  ): Promise<Receipt | CommandOutcome>
  commandStatus(
    descriptor: { workspaceId?: string; resourceId: string },
    commandId: string,
  ): Promise<Receipt | CommandOutcome>
  getCapabilities?(): HostWorkbookCapabilities
  registerExchange?(
    descriptor: { workspaceId?: string; resourceId: string },
    body: RegisterExchangeRequest,
  ): Promise<ExchangeJob>
  exchangeStatus?(
    descriptor: { workspaceId?: string; resourceId: string },
    exchangeId: string,
  ): Promise<ExchangeJob>
  downloadExchange?(
    descriptor: { workspaceId?: string; resourceId: string },
    exchangeId: string,
  ): Promise<Blob>
}

export interface HostWorkbooksClientOptions {
  workspaceId?: string
  capabilities?: HostWorkbookCapabilities
}

function toExchangeCapabilities(caps: HostWorkbookCapabilities): ExchangeCapabilities {
  const imp: ('csv' | 'xlsx')[] = []
  const exp: ('csv' | 'xlsx')[] = []
  if (caps.importCsv) imp.push('csv')
  if (caps.importXlsx) imp.push('xlsx')
  if (caps.exportCsv) exp.push('csv')
  if (caps.exportXlsx) exp.push('xlsx')
  const formats = Array.from(new Set<'csv' | 'xlsx'>([...imp, ...exp]))
  return { formats, import: imp, export: exp }
}

function assertExchangeAllowed(
  caps: HostWorkbookCapabilities,
  kind: RegisterExchangeRequest['kind'],
  format: RegisterExchangeRequest['format'],
): void {
  const isImport = kind === 'import' || kind === 'import_preview'
  const allowed = format === 'csv'
    ? (isImport ? Boolean(caps.importCsv) : Boolean(caps.exportCsv))
    : (isImport ? Boolean(caps.importXlsx) : Boolean(caps.exportXlsx))
  if (!allowed) {
    throw new WorkbookApiError(501, 'capability_unavailable')
  }
}

/**
 * VaulterHost v1 adapter implementing `WorkbooksClient` for local Desktop execution.
 * CRM continues to use `createWorkbooksClient` (HTTP).
 */
export function createHostWorkbooksClient(
  transport: HostWorkbookTransport,
  options: HostWorkbooksClientOptions = {},
): WorkbooksClient {
  const getCaps = (): HostWorkbookCapabilities =>
    options.capabilities ?? transport.getCapabilities?.() ?? {
      calculate: true,
      importCsv: false,
      exportCsv: false,
      importXlsx: false,
      exportXlsx: false,
    }

  const descriptor = (node: string) => ({
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    resourceId: node,
  })

  return {
    open: async (node: string): Promise<OpenedWorkbook> => {
      const opened = await transport.openWorkbook(descriptor(node))
      return {
        ...opened,
        exchange: opened.exchange ?? toExchangeCapabilities(getCaps()),
      }
    },
    submit: (node: string, intent: WorkbookIntent, etag: string): Promise<Receipt | CommandOutcome> =>
      transport.submitCommand(descriptor(node), intent, etag),
    status: (node: string, command: string): Promise<Receipt | CommandOutcome> =>
      transport.commandStatus(descriptor(node), command),
    registerExchange: async (node: string, body: RegisterExchangeRequest): Promise<ExchangeJob> => {
      assertExchangeAllowed(getCaps(), body.kind, body.format)
      if (!transport.registerExchange) {
        throw new WorkbookApiError(501, 'capability_unavailable')
      }
      return transport.registerExchange(descriptor(node), body)
    },
    exchangeStatus: async (node: string, exchange: string): Promise<ExchangeJob> => {
      if (!transport.exchangeStatus) {
        throw new WorkbookApiError(501, 'capability_unavailable')
      }
      return transport.exchangeStatus(descriptor(node), exchange)
    },
    downloadExchange: async (node: string, exchange: string): Promise<Blob> => {
      if (!transport.downloadExchange) {
        throw new WorkbookApiError(501, 'capability_unavailable')
      }
      return transport.downloadExchange(descriptor(node), exchange)
    },
  }
}
