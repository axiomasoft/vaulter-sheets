import type { CommandOutcome, Receipt, WorkbookIntent, WorkbookMarker, WorkbooksClient } from './workbooks'

export const DEFAULT_REPLAY_SECONDS = 86_400
export const WORKBOOK_COMMAND_RECORD_KIND = 'workbook-command' as const

export interface WorkbookDraftScope {
  source: string
  workspace: string
  user: string
  node: string
  generation: number
  branchId: string
}

export type WorkbookDraftRecordState =
  | 'local'
  | 'queued'
  | 'unknown'
  | 'committed'
  | 'rejected'
  | 'reconcile_required'

export interface WorkbookDraftRecord {
  kind: typeof WORKBOOK_COMMAND_RECORD_KIND
  branchKey: string
  scope: WorkbookDraftScope
  seq: number
  commandId: string
  previousCommandId: string | null
  baseMarker: WorkbookMarker
  baseEtag: string
  intent: WorkbookIntent
  state: WorkbookDraftRecordState
  createdAt: number
  updatedAt: number
  receipt?: Receipt
  error?: { code: string; status: number }
}

export interface WorkbookDraftStore {
  readBranch(branchKey: string): Promise<WorkbookDraftRecord[]>
  listBranches(prefix?: string): Promise<WorkbookDraftRecord[][]>
  writeBranch(branchKey: string, records: WorkbookDraftRecord[]): Promise<void>
  deleteBranch(branchKey: string): Promise<void>
}

export function draftBranchKey(scope: WorkbookDraftScope): string {
  const parts = [
    scope.source,
    scope.workspace,
    scope.user,
    scope.node,
    String(scope.generation),
    scope.branchId,
  ]
  return parts.map(part => encodeURIComponent(part)).join(':')
}

export function draftNodePrefix(source: string, workspace: string, user: string, node: string): string {
  return [source, workspace, user, node].map(part => encodeURIComponent(part)).join(':') + ':'
}

export function createDraftRecord(params: {
  scope: WorkbookDraftScope
  seq: number
  previousCommandId: string | null
  baseMarker: WorkbookMarker
  baseEtag: string
  intent: WorkbookIntent
  state?: WorkbookDraftRecordState
  now?: number
}): WorkbookDraftRecord {
  const timestamp = params.now ?? Date.now()
  return {
    kind: WORKBOOK_COMMAND_RECORD_KIND,
    branchKey: draftBranchKey(params.scope),
    scope: { ...params.scope },
    seq: params.seq,
    commandId: params.intent.command_id,
    previousCommandId: params.previousCommandId,
    baseMarker: { ...params.baseMarker },
    baseEtag: params.baseEtag,
    intent: structuredClone(params.intent),
    state: params.state ?? 'local',
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

export function acknowledgeDraft(
  records: readonly WorkbookDraftRecord[],
  commandId: string,
  receipt: Receipt,
): { remaining: WorkbookDraftRecord[]; acknowledged: boolean; marker: WorkbookMarker | null } {
  const index = records.findIndex(item => item.commandId === commandId)
  if (index === -1) {
    return { remaining: [...records], acknowledged: false, marker: null }
  }
  const remaining = records.filter((_, i) => i !== index)
  return {
    remaining,
    acknowledged: true,
    marker: receipt.marker,
  }
}

export function preserveBranchOnGenerationChange(
  oldScope: WorkbookDraftScope,
  newGeneration: number,
  newBranchId: string,
): { preservedBranchKey: string; nextScope: WorkbookDraftScope } {
  return {
    preservedBranchKey: draftBranchKey(oldScope),
    nextScope: {
      ...oldScope,
      generation: newGeneration,
      branchId: newBranchId,
    },
  }
}

export interface ResolveStatusOptions {
  maxAttempts?: number
  delayMs?: number
  signal?: AbortSignal
}

export type ResolveStatusResult =
  | { state: 'committed'; receipt: Receipt }
  | { state: 'rejected'; outcome: CommandOutcome }
  | { state: 'reconcile_required'; lastOutcome: CommandOutcome }

export async function resolveUnknownDraftStatus(
  client: Pick<WorkbooksClient, 'status'>,
  node: string,
  commandId: string,
  options: ResolveStatusOptions = {},
): Promise<ResolveStatusResult> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const delayMs = options.delayMs ?? 0
  let lastOutcome: CommandOutcome = { state: 'running', command_id: commandId }
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      return { state: 'reconcile_required', lastOutcome }
    }
    const outcome = await client.status(node, commandId)
    if (outcome.state === 'committed') {
      return { state: 'committed', receipt: outcome }
    }
    if (outcome.state === 'rejected') {
      return { state: 'rejected', outcome }
    }
    lastOutcome = outcome
    if (delayMs > 0 && attempt + 1 < maxAttempts) {
      await new Promise<void>(resolve => setTimeout(resolve, delayMs))
    }
  }
  return { state: 'reconcile_required', lastOutcome }
}

export function createMemoryDraftStore(): WorkbookDraftStore {
  const branches = new Map<string, WorkbookDraftRecord[]>()
  return {
    async readBranch(branchKey) {
      return structuredClone(branches.get(branchKey) ?? [])
    },
    async listBranches(prefix) {
      const result: WorkbookDraftRecord[][] = []
      for (const [key, records] of branches.entries()) {
        if (!prefix || key.startsWith(prefix)) {
          result.push(structuredClone(records))
        }
      }
      return result
    },
    async writeBranch(branchKey, records) {
      branches.set(branchKey, structuredClone(records))
    },
    async deleteBranch(branchKey) {
      branches.delete(branchKey)
    },
  }
}
