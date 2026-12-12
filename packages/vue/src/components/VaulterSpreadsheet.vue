<script setup lang="ts">
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { Node } from '@vaulter/vue'
import {
  createWorkbooksClient,
  type Command,
  type ExchangeJob,
  type ExchangeLossEntry,
  type Receipt,
  type Workbook,
  type WorkbookLocale,
  type WorkbookMarker,
  type WorkbookPresence,
  type WorkbookRoomSession,
  type WorkbooksClient,
  type WorkbookSelectionPayload,
} from '../api/workbooks'
import { pendingCellKeys, useWorkbook, type WorkbookSaveStatus } from '../composables/useWorkbook'
import { selectionTable, type LocalMatch } from '../editor/rangeActions'
import type { MountedWorkbook } from '../editor/mountWorkbook'

export interface WorkbookSemanticReferenceSelection {
  kind: 'semantic'
  sheetId?: string
  nodeId: string
  tableId: string
  rowIds: string[]
  columnIds: string[]
}

export interface VaulterRealtimeOptions {
  enabled?: boolean
  session?: () => Promise<WorkbookRoomSession>
  user?: WorkbookPresence['user']
  autoSwitchProfile?: boolean
}

const props = withDefaults(defineProps<{
  node: Node
  readonly?: boolean
  autoLoad?: boolean
  workbookClient?: WorkbooksClient
  showToolbar?: boolean
  showContextMenu?: boolean
  showHeader?: boolean
  locale?: WorkbookLocale
  realtime?: boolean | VaulterRealtimeOptions
  showExchange?: boolean
  exchangePollMs?: number
  uploadImportFile?: (file: File) => Promise<{ id: string }>
}>(), {
  readonly: false,
  autoLoad: true,
  showToolbar: true,
  showContextMenu: true,
  showHeader: false,
  locale: 'enUS',
  realtime: false,
  showExchange: false,
  exchangePollMs: 500,
})

const emit = defineEmits<{
  save: [receipt: Receipt]
  selectionChange: [payload: WorkbookSelectionPayload]
  awarenessChange: [peers: readonly WorkbookPresence[]]
  exchangeComplete: [job: ExchangeJob]
  realtimeStateChange: [state: 'connected' | 'reconnecting' | 'closed']
  draftConflict: []
}>()

const client = computed(() => props.workbookClient ?? createWorkbooksClient())
const { head, localAcknowledgement, pending, pendingCount: snapshotPendingCount, lastSavedMarker: snapshotMarker, loading, saving, error, conflict, load, save, submit, refresh, loadCurrent } = useWorkbook(props.node.id, client.value)

const realtimeConfig = computed<VaulterRealtimeOptions | null>(() => {
  if (!props.realtime) return null
  if (props.realtime === true) return { enabled: true }
  return props.realtime.enabled === false ? null : props.realtime
})
const realtimeEnabled = computed(() => realtimeConfig.value !== null)
const realtimeReadonly = ref(false)
const connectionState = ref<'connected' | 'reconnecting' | 'closed'>('closed')
const awarenessPeers = ref<readonly WorkbookPresence[]>([])
const realtimeWorkbook = shallowRef<Workbook>()
const realtimeMarker = shallowRef<WorkbookMarker>()
const realtimePendingCount = ref(0)
const realtimeConflict = ref(false)
const recoveryDrafts = ref<string[]>([])
const latestSelection = ref<WorkbookSelectionPayload>()

const lastSavedMarker = computed(() => (realtimeEnabled.value ? (realtimeMarker.value ?? snapshotMarker.value) : snapshotMarker.value))
const pendingCount = computed(() => (realtimeEnabled.value ? realtimePendingCount.value : snapshotPendingCount.value))
const saveStatus = computed<WorkbookSaveStatus>(() => {
  if (conflict.value || realtimeConflict.value) return 'conflict'
  if (realtimeEnabled.value && connectionState.value !== 'connected' && pendingCount.value > 0) return 'reconnecting_unsaved'
  if (saving.value) return 'saving'
  if (pendingCount.value > 0) return 'draft_local'
  if (error.value) return 'error'
  if (lastSavedMarker.value) return 'saved'
  return 'idle'
})

const isReadonly = computed(() => {
  if (props.readonly || !props.node.abilities.edit) return true
  if (realtimeEnabled.value) return realtimeReadonly.value
  return !head.value?.commands.length
})

const activeWorkbook = computed(() => realtimeWorkbook.value ?? head.value?.workbook)

const element = ref<HTMLElement>()
const addressField = ref<HTMLInputElement>()
const address = ref('')
const filter = ref('')
const matches = shallowRef<LocalMatch[]>()
const filterOrigin = ref<{sheetId: string; address: string}>()
const actionError = ref('')
const matchPage = ref(0)
const selectionLabel = computed(() => {
  const range = latestSelection.value?.range
  return range ? `${range.sheet_id}!${range.a1}` : ''
})
const canChangeRange = computed(() => !isReadonly.value && !realtimeEnabled.value && !pendingCount.value && !saving.value)
const selectedSortTable = computed(() => {
  const range = latestSelection.value?.range
  return range ? selectionTable(activeWorkbook.value?.tables ?? [], range) : undefined
})

function clearFilter() {
  filter.value = ''
  matches.value = undefined
  filterOrigin.value = undefined
  matchPage.value = 0
}

watch(activeWorkbook, clearFilter)

function viewKey() {
  return JSON.stringify(['vaulter-sheet-view', props.node.drive_id, props.node.id, head.value?.workbook.native.id, head.value?.marker.generation])
}

function previousView(): {sheetId: string; address: string; focused: boolean} | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(viewKey()) ?? 'null')
    if (typeof saved?.sheetId === 'string' && typeof saved.address === 'string') {
      return {sheetId: saved.sheetId, address: saved.address, focused: saved.focused === true}
    }
  } catch {
    // Storage may be disabled in an embedded viewer.
  }
  return undefined
}

function rememberView(focused: boolean) {
  const range = latestSelection.value?.range
  if (!range) return
  try {
    sessionStorage.setItem(viewKey(), JSON.stringify({sheetId: range.sheet_id, address: range.a1, focused}))
  } catch {
    // The current selection still works without persistence.
  }
}

function navigate(sheetId?: string, target = address.value, focus = true) {
  actionError.value = ''
  if (!renderer.value?.navigate?.(sheetId, target, focus)) {
    actionError.value = 'Enter a cell or range on this sheet, such as C3 or B2:C5.'
    return false
  }
  return true
}

function filterRows() {
  actionError.value = ''
  const range = getSelection()?.range
  if (!range || !renderer.value?.filterRows) return
  try {
    matches.value = renderer.value.filterRows(filter.value)
    filterOrigin.value = {sheetId: range.sheet_id, address: range.a1}
    matchPage.value = 0
  } catch (reason) {
    matches.value = undefined
    actionError.value = reason instanceof Error ? reason.message : 'Select a column to filter.'
  }
}

async function changeRange(action: 'fill' | 'asc' | 'desc') {
  if (!canChangeRange.value || !head.value) return
  actionError.value = ''
  const selected = getSelection()?.range
  const table = selected && selectionTable(head.value.workbook.tables, selected)
  const row = table?.rows.find(item => item.row === selected?.start_row)
  try {
    const editor = renderer.value
    if (!editor) return
    const commands = action === 'fill' ? editor.fillDown?.() : (editor.sortTable ? [editor.sortTable(action)] : undefined)
    if (!commands?.length) return
    if (commands.some(command => !head.value?.commands.includes(command.kind))) {
      throw new Error('This action is unavailable for the current workbook.')
    }
    // A filled value depends on the source cell as well as all destinations.
    await reportSave(submit(commands, false, true))
    await nextTick()
    while (activeMount) {
      const pendingMount = activeMount
      await pendingMount
      if (activeMount === pendingMount) break
    }
    if (unmounted || error.value || pendingCount.value || !selected || getSelection()?.range?.a1 !== selected.a1
      || getSelection()?.range?.sheet_id !== selected.sheet_id) return
    if (action !== 'fill' && row && table) {
      const current = head.value.workbook.tables.find(t => t.sheet_id === table.sheet_id && t.table_id === table.table_id)
      const target = current?.rows.find(r => r.row_id === row.row_id)
      if (target) navigate(selected.sheet_id, selected.a1.replace(/\d+.*/, String(target.row)))
    } else {
      navigate(selected.sheet_id, selected.a1)
    }
  } catch (reason) {
    actionError.value = reason instanceof Error ? reason.message : 'The range was left unchanged.'
  }
}

function rangeShortcut(event: KeyboardEvent) {
  const target = event.target
  if (!(event.metaKey || event.ctrlKey) || event.altKey || !props.showToolbar
    || (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select')))) return
  const key = event.key.toLowerCase()
  if (key === 'g') {
    event.preventDefault()
    addressField.value?.select()
  } else if (key === 'd' && canChangeRange.value) {
    event.preventDefault()
    void changeRange('fill')
  }
}

const renderer = shallowRef<MountedWorkbook>()
let version = 0
let activeMount: Promise<void> | undefined
let exchangeTimer: ReturnType<typeof setTimeout> | undefined
let unmounted = false

const exchangeJob = ref<ExchangeJob | null>(null)
const exchangeBusy = ref(false)
const exchangeError = ref<string>()
const importSourceNodeId = ref('')
const tableId = ref('')
const keyColumn = ref('')
const missingPolicy = ref<'' | 'keep_missing' | 'drop_missing'>('')
const csvDelimiter = ref(',')
const selectedTable = computed(() => head.value?.workbook.tables.find(t => t.table_id === tableId.value))
const reviewed = ref<{ id: string; source: string; format: 'xlsx' | 'csv' }>()
watch(tableId, () => { keyColumn.value = '' })
watch([tableId, keyColumn, importSourceNodeId, csvDelimiter], () => {
  reviewed.value = undefined
  missingPolicy.value = ''
  if (exchangeJob.value?.kind === 'import_preview') exchangeJob.value = null
}, { flush: 'sync' })
const exchangeLosses = computed<ExchangeLossEntry[]>(() => exchangeJob.value?.report?.losses ?? [])
const exchangeReconciliation = computed(() => exchangeJob.value?.report?.reconciliation ?? null)
const canConfirm = computed(() => {
  const report = exchangeReconciliation.value
  return !exchangeBusy.value && !saving.value && !pendingCount.value && !conflict.value
    && !isReadonly.value && reviewed.value?.id === exchangeJob.value?.exchange_id
    && !!report && report.disputed?.length === 0 && report.ambiguous_columns?.length === 0
    && (report.can_apply || (report.requires_missing_policy && !!missingPolicy.value))
})
const exportFormats = computed(() => head.value?.exchange?.export ?? (props.node.abilities.download ? (['xlsx', 'csv'] as const) : []))
const importFormats = computed(() => head.value?.exchange?.import ?? (!isReadonly.value ? (['xlsx', 'csv'] as const) : []))
const downloadHref = computed(() => {
  const job = exchangeJob.value
  if (!job || job.kind !== 'export' || job.state !== 'succeeded') return undefined
  return client.value.exchangeDownloadUrl?.(props.node.id, job.exchange_id)
})

function notifyWorkbookChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('vaulter-sheets:workbook-changed', { detail: { nodeId: props.node.id } }))
  }
}

onMounted(() => {
  if (props.autoLoad) void load()
})

async function resolveRealtimeSession(): Promise<WorkbookRoomSession> {
  const cfg = realtimeConfig.value
  if (cfg?.session) {
    const sess = await cfg.session()
    realtimeReadonly.value = sess.mode === 'read'
    return sess
  }
  const c = client.value
  if (!c.realtimeSession) throw new Error('Realtime session client is unavailable.')
  try {
    const sess = await c.realtimeSession(props.node.id)
    realtimeReadonly.value = sess.mode === 'read'
    return sess
  } catch (err) {
    if (cfg?.autoSwitchProfile && head.value?.etag && c.switchRealtimeProfile) {
      await c.switchRealtimeProfile(props.node.id, 'journal', head.value.etag)
      const sess = await c.realtimeSession(props.node.id)
      realtimeReadonly.value = sess.mode === 'read'
      return sess
    }
    throw err
  }
}

async function mount() {
  const prior = previousView()
  const focused = renderer.value ? element.value?.contains(document.activeElement) : prior?.focused && document.activeElement === document.body
  const current = ++version
  renderer.value?.dispose()
  renderer.value = undefined
  if (!head.value || !element.value) return
  const task = (async () => {
    try {
      const { mountWorkbook } = await import('../editor/mountWorkbook')
      if (current !== version || !head.value || !element.value) return
      const rt = realtimeConfig.value
      renderer.value = markRaw(mountWorkbook(
        element.value,
        head.value.workbook,
        () => !isReadonly.value && (realtimeEnabled.value || !pending.value),
        commands => { if (!realtimeEnabled.value) void reportSave(submit(commands, true)) },
        () => { void mount().then(() => { error.value = 'This edit is outside the workbook profile.' }) },
        {
          showToolbar: props.showToolbar,
          showContextMenu: props.showContextMenu,
          showHeader: props.showHeader,
          locale: props.locale,
          allowedCommands: () => realtimeEnabled.value ? [] : (head.value?.commands ?? []),
          pendingCellKeys: () => pending.value ? pendingCellKeys(pending.value.intent.commands) : new Set<string>(),
          onEditFeedback: reason => { actionError.value = reason },
          onSelectionChange: payload => {
            if (current !== version) return
            latestSelection.value = payload
            address.value = payload.range?.a1 ?? ''
            rememberView(Boolean(element.value?.contains(document.activeElement)))
            emit('selectionChange', payload)
          },
          ...(rt ? {
            realtime: {
              session: resolveRealtimeSession,
              user: rt.user,
              onState: (wb, meta) => {
                if (current !== version) return
                realtimeWorkbook.value = wb
                if (meta) {
                  realtimeMarker.value = meta.marker
                  realtimePendingCount.value = meta.pendingCount
                }
                notifyWorkbookChanged()
              },
              onProgress: (wb, meta) => {
                if (current !== version) return
                realtimeWorkbook.value = wb
                if (meta) {
                  realtimeMarker.value = meta.marker
                  realtimePendingCount.value = meta.pendingCount
                }
              },
              onConnection: st => {
                if (current !== version) return
                connectionState.value = st
                emit('realtimeStateChange', st)
              },
              onAwareness: peers => {
                if (current !== version) return
                awarenessPeers.value = peers
                renderer.value?.setPeerSelections?.(peers)
                emit('awarenessChange', peers)
              },
              onDraftConflict: text => {
                if (current !== version) return
                if (text) recoveryDrafts.value.push(text)
                realtimeConflict.value = true
                error.value = 'Realtime draft conflict.'
                emit('draftConflict')
              },
              onConflict: (code, draft) => {
                if (current !== version) return
                if (draft) recoveryDrafts.value.push(draft)
                realtimeConflict.value = true
                error.value = `Realtime conflict: ${code}`
              },
            },
          } : {}),
        },
      ))
      if (prior && !renderer.value.navigate?.(prior.sheetId, prior.address, Boolean(focused))) {
        latestSelection.value = renderer.value.getSelection?.()
        address.value = latestSelection.value?.range?.a1 ?? ''
      }
    } catch {
      if (current === version) error.value = 'Could not start the spreadsheet editor.'
    }
  })()
  activeMount = task
  try {
    await task
  } finally {
    if (activeMount === task) activeMount = undefined
  }
}

watch(
  [head, element, isReadonly, () => props.showToolbar, () => props.showContextMenu, () => props.showHeader, () => props.locale, realtimeEnabled],
  ([opened, target, readonly, toolbar, contextMenu, header, loc, rt], [previous, oldTarget, wasReadonly, oldToolbar, oldContextMenu, oldHeader, oldLoc, oldRt]) => {
    const uiUnchanged = toolbar === oldToolbar && contextMenu === oldContextMenu && header === oldHeader && loc === oldLoc && rt === oldRt
    if (opened && target === oldTarget && uiUnchanged && renderer.value) {
      if (opened !== previous && opened === localAcknowledgement.value && readonly === wasReadonly) {
        renderer.value.accept(opened.workbook)
        return
      }
      if (renderer.value.sync?.(opened.workbook, !readonly && (rt || !pending.value))) {
        return
      }
    }
    void mount()
  },
  { flush: 'post' },
)

onBeforeUnmount(() => {
  unmounted = true
  clearTimeout(exchangeTimer)
  version++
  renderer.value?.dispose()
  renderer.value = undefined
})

async function persist(commands?: Command[]) {
  if (isReadonly.value || realtimeEnabled.value) return
  await reportSave(commands ? submit(commands) : save())
}

async function reportSave(operation: Promise<Receipt | undefined>) {
  const receipt = await operation
  if (receipt) {
    emit('save', receipt)
    notifyWorkbookChanged()
  }
}

async function insertRow() {
  const target = renderer.value?.selectedRow()
  if (target) await persist([{ ...target, kind: 'insert_row_before', count: 1 }])
}

async function reload() {
  if (realtimeEnabled.value && pendingCount.value) return
  await loadCurrent()
  await nextTick()
  if (realtimeEnabled.value && !error.value && !pendingCount.value) {
    await mount()
    realtimeConflict.value = false
  }
}

function getSelection(): WorkbookSelectionPayload | undefined {
  return renderer.value?.getSelection?.() ?? latestSelection.value
}

function getSemanticReference(): WorkbookSemanticReferenceSelection | undefined {
  const sel = getSelection()
  const table = sel?.table ?? sel?.sheet_table
  if (!table || table.row_ids.length === 0 || table.column_ids.length === 0) return undefined
  return {
    kind: 'semantic',
    sheetId: sel?.sheet_id,
    nodeId: props.node.id,
    tableId: table.table_id,
    rowIds: [...table.row_ids],
    columnIds: [...table.column_ids],
  }
}

async function pollExchange(exchangeId: string): Promise<ExchangeJob | undefined> {
  const c = client.value
  if (!c.exchangeStatus || unmounted) return undefined
  const job = await c.exchangeStatus(props.node.id, exchangeId)
  exchangeJob.value = job
  if (job.state === 'queued' || job.state === 'running') {
    await new Promise<void>(resolve => {
      exchangeTimer = setTimeout(resolve, props.exchangePollMs)
    })
    return pollExchange(exchangeId)
  }
  exchangeBusy.value = false
  emit('exchangeComplete', job)
  if (job.state === 'failed') {
    exchangeError.value = job.error_code ?? 'exchange_failed'
  } else if (job.kind === 'import') {
    await loadCurrent()
    notifyWorkbookChanged()
  }
  return job
}

async function exportWorkbook(format: 'xlsx' | 'csv', options?: Record<string, unknown>): Promise<ExchangeJob | undefined> {
  const c = client.value
  if (!c.registerExchange || !head.value) return undefined
  exchangeBusy.value = true
  exchangeError.value = undefined
  try {
    const job = await c.registerExchange(props.node.id, {
      request_key: `export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'export',
      format,
      source: {
        generation: head.value.marker.generation,
        position: head.value.marker.position,
        sha256: head.value.marker.sha256,
      },
      ...(options ? { options } : {}),
    })
    exchangeJob.value = job
    if (job.state === 'queued' || job.state === 'running') {
      return await pollExchange(job.exchange_id)
    }
    exchangeBusy.value = false
    emit('exchangeComplete', job)
    return job
  } catch (err) {
    exchangeBusy.value = false
    exchangeError.value = err instanceof Error ? err.message : 'export_failed'
    return undefined
  }
}

async function runExchangeImport(
  kind: 'import' | 'import_preview',
  params: { format: 'xlsx' | 'csv'; sourceNodeId?: string; file?: File; options?: Record<string, unknown> },
): Promise<ExchangeJob | undefined> {
  const c = client.value
  if (!c.registerExchange || !head.value || isReadonly.value) return undefined
  exchangeBusy.value = true
  exchangeError.value = undefined
  try {
    let nodeId = params.sourceNodeId?.trim() || importSourceNodeId.value.trim()
    if (!nodeId && params.file && props.uploadImportFile) {
      const uploaded = await props.uploadImportFile(params.file)
      nodeId = uploaded.id
    }
    if (!nodeId) {
      exchangeBusy.value = false
      exchangeError.value = 'source_node_required'
      return undefined
    }
    const job = await c.registerExchange(props.node.id, {
      request_key: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind,
      format: params.format,
      source: { node_id: nodeId, expected_generation: head.value.marker.generation },
      ...(params.options ? { options: params.options } : {}),
    })
    exchangeJob.value = job
    if (job.state === 'queued' || job.state === 'running') {
      return await pollExchange(job.exchange_id)
    }
    exchangeBusy.value = false
    emit('exchangeComplete', job)
    if (job.state === 'succeeded' && kind === 'import') {
      await loadCurrent()
      notifyWorkbookChanged()
    }
    return job
  } catch (err) {
    exchangeBusy.value = false
    exchangeError.value = err instanceof Error ? err.message : 'import_failed'
    return undefined
  }
}

async function importWorkbook(params: { format: 'xlsx' | 'csv'; sourceNodeId?: string; file?: File; options?: Record<string, unknown> }): Promise<ExchangeJob | undefined> {
  return runExchangeImport('import', params)
}

async function previewImportWorkbook(params: { format: 'xlsx' | 'csv'; sourceNodeId?: string; file?: File; options?: Record<string, unknown> }): Promise<ExchangeJob | undefined> {
  return runExchangeImport('import_preview', params)
}

async function reviewTable(format: 'xlsx' | 'csv') {
  if (!tableId.value || !keyColumn.value || !importSourceNodeId.value.trim()) return
  const source = importSourceNodeId.value.trim()
  reviewed.value = undefined
  missingPolicy.value = ''
  const job = await previewImportWorkbook({
    format, sourceNodeId: source,
    options: {
      ...(format === 'csv' ? { delimiter: csvDelimiter.value } : {}),
      reconcile: { table_id: tableId.value, key_column: keyColumn.value, mode: 'preview' },
    },
  })
  if (job?.state === 'succeeded' && job.kind === 'import_preview') {
    reviewed.value = { id: job.exchange_id, source, format }
  }
}

async function confirmTable() {
  const review = reviewed.value
  if (!canConfirm.value || !review) return
  reviewed.value = undefined
  const result = await importWorkbook({
    format: review.format, sourceNodeId: review.source,
    options: {
      ...(review.format === 'csv' ? { delimiter: csvDelimiter.value } : {}),
      preview_id: review.id,
      reconcile: {
        table_id: tableId.value, key_column: keyColumn.value, mode: 'apply',
        ...(missingPolicy.value ? { missing_row_policy: missingPolicy.value } : {}),
      },
    },
  })
  if (['version_conflict', 'generation_changed'].includes(result?.error_code ?? exchangeError.value ?? '')) {
    if (!pendingCount.value && !saving.value && !conflict.value) {
      await loadCurrent()
      await reviewTable(review.format)
      exchangeError.value = 'The source or workbook changed. Review the new comparison before confirming.'
    }
  }
}

async function onImportFileSelected(event: Event) {
  const input = event.target as HTMLInputElement | null
  const file = input?.files?.[0]
  if (!file) return
  const format = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'xlsx'
  await importWorkbook({ format, file })
  if (input) input.value = ''
}

function formatPeerSelection(peer: WorkbookPresence): string {
  const sel = peer.selection
  if (!sel) return ''
  const col = (n: number) => {
    let c = n
    let s = ''
    while (c > 0) {
      c -= 1
      s = String.fromCharCode(65 + (c % 26)) + s
      c = Math.floor(c / 26)
    }
    return s
  }
  const start = `${col(sel.start_column)}${sel.start_row}`
  const end = `${col(sel.end_column)}${sel.end_row}`
  return start === end ? `${sel.sheet_id}!${start}` : `${sel.sheet_id}!${start}:${end}`
}

defineExpose({
  load,
  save: persist,
  submit: persist,
  refresh,
  workbook: head,
  saving,
  conflict,
  saveStatus,
  lastSavedMarker,
  pendingCount,
  getSelection,
  navigate,
  getSemanticReference,
  exportWorkbook,
  importWorkbook,
  previewImportWorkbook,
  exchangeJob,
  exchangeLosses,
  exchangeReconciliation,
  awarenessPeers,
  connectionState,
})
</script>

<template>
  <div class="vaulter-spreadsheet" :data-readonly="isReadonly">
    <div v-if="realtimeEnabled" class="vaulter-spreadsheet__bar" data-realtime-bar>
      <slot name="awareness" :peers="awarenessPeers" :connection="connectionState">
        <span class="vaulter-spreadsheet__status" data-realtime-status>{{ connectionState }}</span>
        <div v-if="awarenessPeers.length > 0" class="vaulter-spreadsheet__awareness" data-awareness-badges>
          <span
            v-for="peer in awarenessPeers"
            :key="peer.client_id"
            class="vaulter-spreadsheet__badge"
            data-awareness-peer
            :style="{ borderColor: peer.user?.color ?? '#2563eb' }"
          >
            <span class="vaulter-spreadsheet__dot" :style="{ backgroundColor: peer.user?.color ?? '#2563eb' }" />
            <span>{{ peer.user?.name ?? peer.client_id }}</span>
            <span v-if="peer.selection" class="vaulter-spreadsheet__peer-range">{{ formatPeerSelection(peer) }}</span>
          </span>
        </div>
      </slot>
    </div>

    <div v-if="loading && !head" role="status"><slot name="loading">Loading workbook…</slot></div>
    <p v-if="error" role="alert"><slot name="error" :error="error">{{ error }}</slot></p>

    <slot
      v-if="head"
      :node="node"
      :workbook="activeWorkbook ?? head.workbook"
      :readonly="isReadonly"
      :submit="persist"
      :saving="saving"
      :conflict="conflict"
      :save-status="saveStatus"
      :last-saved-marker="lastSavedMarker"
      :pending-count="pendingCount"
      :get-selection="getSelection"
      :get-semantic-reference="getSemanticReference"
      :export-workbook="exportWorkbook"
      :import-workbook="importWorkbook"
      :exchange-job="exchangeJob"
      :exchange-losses="exchangeLosses"
      :awareness-peers="awarenessPeers"
      :connection-state="connectionState"
    >
      <div v-if="showToolbar" class="vaulter-spreadsheet__range" role="group" aria-label="Range actions">
        <label>Go to range <input ref="addressField" v-model="address" data-range-address size="12" aria-keyshortcuts="Control+g Meta+g" @keydown.enter.prevent="navigate()" /></label>
        <button type="button" @click="navigate()">Go</button>
        <button v-if="canChangeRange && (head.commands.includes('set_values') || head.commands.includes('set_formula'))"
          type="button" data-fill-down aria-keyshortcuts="Control+d Meta+d" @click="changeRange('fill')">Fill down</button>
        <template v-if="canChangeRange && selectedSortTable && head.commands.includes('sort_table')">
          <button type="button" @click="changeRange('asc')">Sort table ascending</button>
          <button type="button" @click="changeRange('desc')">Sort table descending</button>
        </template>
        <label>Filter selected column locally <input v-model="filter" data-range-filter size="15" @keydown.enter.prevent="filterRows" /></label>
        <button type="button" @click="filterRows">Filter</button>
        <span role="status" aria-live="polite" data-range-status>{{ selectionLabel }} · {{ saveStatus }}</span>
      </div>
      <div v-if="showToolbar && matches" class="vaulter-spreadsheet__range" data-filter-results>
        <span role="status">{{ matches.length }} matches in this view</span>
        <button v-for="match in matches.slice(matchPage * 20, (matchPage + 1) * 20)" :key="match.address"
          type="button" @click="navigate(match.sheetId, match.address)">{{ match.address }} · {{ match.display }}</button>
        <button v-if="matchPage > 0" type="button" @click="matchPage--">Previous matches</button>
        <button v-if="matches.length > (matchPage + 1) * 20" type="button" @click="matchPage++">More matches</button>
        <button v-if="filterOrigin" type="button" @click="navigate(filterOrigin.sheetId, filterOrigin.address)">Back to selection</button>
        <button type="button" @click="clearFilter">Clear filter</button>
      </div>
      <p v-if="actionError" role="alert" data-range-error>{{ actionError }}</p>
      <div ref="element" class="vaulter-spreadsheet__editor" aria-label="Spreadsheet" tabindex="0"
        @focusin="rememberView(true)" @keydown.capture="rangeShortcut"></div>
      <button v-if="!realtimeEnabled && !isReadonly && head.commands.includes('insert_row_before')" type="button" :disabled="!!pending" @click="insertRow">Insert row above</button>
    </slot>

    <div v-if="showExchange && head" class="vaulter-spreadsheet__exchange" data-exchange-panel>
      <slot
        name="exchange"
        :export-workbook="exportWorkbook"
        :import-workbook="importWorkbook"
        :preview-import="previewImportWorkbook"
        :job="exchangeJob"
        :losses="exchangeLosses"
        :reconciliation="exchangeReconciliation"
        :busy="exchangeBusy"
        :error="exchangeError"
        :download-url="downloadHref"
      >
        <div class="vaulter-spreadsheet__exchange-actions">
          <button
            v-for="fmt in exportFormats"
            :key="`exp-${fmt}`"
            type="button"
            :data-exchange-export="fmt"
            :disabled="exchangeBusy"
            @click="exportWorkbook(fmt)"
          >
            Export {{ fmt.toUpperCase() }}
          </button>
          <a
            v-if="downloadHref"
            :href="downloadHref"
            download
            data-exchange-download
          >Download {{ exchangeJob?.format?.toUpperCase() }}</a>
          <template v-if="!isReadonly && importFormats.length > 0">
            <input
              v-model="importSourceNodeId"
              type="text"
              placeholder="Source file node ID"
              aria-label="Source file node ID"
              :disabled="exchangeBusy"
              data-exchange-source-node
            />
            <label v-if="head.workbook.tables.length">
              Import target
              <select v-model="tableId" :disabled="exchangeBusy" data-reconcile-table>
                <option value="">Replace workbook</option>
                <option v-for="table in head.workbook.tables" :key="table.table_id" :value="table.table_id">{{ table.table_id }}</option>
              </select>
            </label>
            <template v-if="selectedTable">
              <label>Business key
                <select v-model="keyColumn" :disabled="exchangeBusy" data-reconcile-key>
                  <option value="">Choose a column</option>
                  <option v-for="column in selectedTable.columns" :key="column.column_id" :value="column.column_id">{{ column.column_id }}</option>
                </select>
              </label>
              <label v-if="importFormats.includes('csv')">CSV separator
                <select v-model="csvDelimiter" :disabled="exchangeBusy"><option value=",">Comma</option><option value=";">Semicolon</option></select>
              </label>
            </template>
            <button
              v-for="fmt in importFormats"
              :key="`imp-${fmt}`"
              type="button"
              :data-exchange-import="fmt"
              :disabled="exchangeBusy || !importSourceNodeId.trim() || (!!tableId && (!selectedTable || !keyColumn))"
              @click="tableId ? reviewTable(fmt) : importWorkbook({ format: fmt })"
            >
              {{ tableId ? 'Preview' : 'Import' }} {{ fmt.toUpperCase() }}
            </button>
            <input
              v-if="uploadImportFile && !tableId"
              type="file"
              accept=".xlsx,.csv"
              data-exchange-file
              :disabled="exchangeBusy"
              @change="onImportFileSelected"
            />
          </template>
        </div>
        <p v-if="exchangeError" role="alert" data-exchange-error>{{ exchangeError }}</p>
        <ul v-if="exchangeLosses.length > 0" class="vaulter-spreadsheet__losses" data-exchange-losses>
          <li v-for="(loss, idx) in exchangeLosses" :key="idx">
            {{ loss.scope }} {{ loss.target }} ({{ loss.property }}): {{ loss.status }} — {{ loss.reason }}
          </li>
        </ul>
        <slot
          v-if="exchangeReconciliation"
          name="exchange-preview"
          :reconciliation="exchangeReconciliation"
          :job="exchangeJob"
        >
          <div class="vaulter-spreadsheet__reconciliation" data-exchange-reconciliation :data-can-apply="String(exchangeReconciliation.can_apply)">
            <p v-if="reviewed">Confirmation replaces the whole workbook. Only the reviewed table keeps its existing row identities.</p>
            <p role="status">Matched {{ exchangeReconciliation.matched.length }} · Added {{ exchangeReconciliation.added.length }} · Missing {{ exchangeReconciliation.missing.length }}</p>
            <details v-if="exchangeReconciliation.changed">
              <summary>Changed {{ exchangeReconciliation.changed.length }}</summary>
              <p v-for="row in exchangeReconciliation.changed" :key="row.key">{{ row.key }} — {{ row.columns.join(', ') }}</p>
            </details>
            <details v-if="exchangeReconciliation.unchanged">
              <summary>Unchanged {{ exchangeReconciliation.unchanged.length }}</summary>
              {{ exchangeReconciliation.unchanged.join(', ') }}
            </details>
            <p v-if="exchangeReconciliation.added.length">Added {{ exchangeReconciliation.added.map(r => r.key).join(', ') }}</p>
            <p v-if="exchangeReconciliation.missing.length">Missing {{ exchangeReconciliation.missing.map(r => r.key).join(', ') }}</p>
            <p v-for="issue in exchangeReconciliation.disputed" :key="issue.source + issue.row">{{ issue.source }} row {{ issue.row }} — {{ issue.reason }} {{ issue.key }}</p>
            <p v-if="exchangeReconciliation.ambiguous_columns?.length">Check columns {{ exchangeReconciliation.ambiguous_columns.join(', ') }}</p>
            <template v-if="reviewed && reviewed.id === exchangeJob?.exchange_id">
              <label v-if="exchangeReconciliation.requires_missing_policy">Missing records
                <select v-model="missingPolicy" data-reconcile-missing>
                  <option value="">Choose an action</option>
                  <option value="keep_missing">Keep after imported records</option>
                  <option value="drop_missing">Remove from this workbook</option>
                </select>
              </label>
              <button type="button" :disabled="!canConfirm" data-reconcile-confirm @click="confirmTable">Confirm replacement</button>
            </template>
            <span v-if="exchangeReconciliation.duplicate_keys.length > 0" data-reconciliation-duplicates>
              Duplicates: {{ exchangeReconciliation.duplicate_keys.join(', ') }}
            </span>
          </div>
        </slot>
      </slot>
    </div>

    <span v-if="saving" role="status">Saving…</span>
    <button v-else-if="pending && !conflict" type="button" @click="persist()">Retry save</button>
    <p v-if="realtimeConflict" role="alert">The original target could not be confirmed. Reload and select the intended cell before editing.</p>
    <div v-for="(draft, index) in recoveryDrafts" :key="index" data-recovery-draft>
      <label>Unsent change <textarea readonly :value="draft" /></label>
      <button type="button" @click="recoveryDrafts.splice(index, 1)">Dismiss copy</button>
    </div>
    <button v-if="conflict || realtimeConflict" :disabled="realtimeEnabled && pendingCount > 0" type="button" @click="reload">Load current workbook</button>
  </div>
</template>

<style scoped>
.vaulter-spreadsheet__range { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; padding-block: .35rem; }
.vaulter-spreadsheet__range button { max-width: 24rem; overflow-wrap: anywhere; }
.vaulter-spreadsheet__editor:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.vaulter-spreadsheet__editor { min-height: 32rem; height: min(70vh, 55rem); }
.vaulter-spreadsheet__bar { display: flex; align-items: center; gap: 0.75rem; padding: 0.25rem 0; font-size: 0.875rem; }
.vaulter-spreadsheet__awareness { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.vaulter-spreadsheet__badge { display: inline-flex; align-items: center; gap: 0.35rem; padding: 0.125rem 0.5rem; border: 1px solid; border-radius: 9999px; }
.vaulter-spreadsheet__dot { width: 0.5rem; height: 0.5rem; border-radius: 9999px; }
.vaulter-spreadsheet__peer-range { opacity: 0.75; font-family: monospace; }
.vaulter-spreadsheet__exchange { margin-top: 0.5rem; }
.vaulter-spreadsheet__exchange-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.vaulter-spreadsheet__losses { margin: 0.5rem 0 0; padding-left: 1.25rem; font-size: 0.875rem; }
</style>
