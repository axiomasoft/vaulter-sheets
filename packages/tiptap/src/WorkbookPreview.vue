<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, ref, watch} from 'vue'
import {settleRange, type WorkbookCell, type WorkbookRangeReader, type WorkbookRangeResult, type WorkbookReferenceTarget, type WorkbookStaleReason} from './contract'

const props = defineProps({
  target: {type: Object as () => WorkbookReferenceTarget | null, default: null},
  invalid: {type: Boolean, default: false},
  readRange: {type: Function as unknown as () => WorkbookRangeReader | undefined, default: undefined},
  navigate: {type: Function as unknown as () => ((current: () => boolean) => Promise<boolean>) | undefined, default: undefined},
  refreshIntervalMs: {type: Number, default: 0},
  refreshTrigger: {type: [Number, String] as unknown as () => number | string | undefined, default: undefined},
  accessRevision: {type: [Number, String] as unknown as () => number | string | undefined, default: undefined},
})

const emit = defineEmits<{
  refresh: [detail: {target: WorkbookReferenceTarget | null; result: WorkbookRangeResult; trigger: 'mount' | 'props' | 'manual' | 'auto'}]
}>()

const state = ref<'loading' | 'ready' | 'stale' | 'unavailable'>('loading')
const title = ref('')
const cells = ref<WorkbookCell[]>([])
const staleReason = ref<WorkbookStaleReason>()
const resultPinned = ref(false)
const calculatedPosition = ref<number>()
const calculationError = ref(false)
const calculationPending = ref(false)
const resultRevisionId = ref<string>()
const resultRevisionDate = ref<string>()
let requestVersion = 0
let pollTimer: ReturnType<typeof setInterval> | undefined

const isPinned = computed(() => Boolean(props.target?.revisionId) || resultPinned.value)
const revisionId = computed(() => props.target?.revisionId ?? resultRevisionId.value)
const summaryValues = computed(() => cells.value.map(cell => cell.value === null ? '' : String(cell.value)).join('|'))

function colToNumber(col: string): number {
  let n = 0
  for (let i = 0; i < col.length; i++) n = n * 26 + (col.charCodeAt(i) - 64)
  return n
}

const grid = computed(() => {
  const colSet = new Set<string>()
  const rowSet = new Set<number>()
  const byCoord = new Map<string, WorkbookCell>()
  for (const cell of cells.value) {
    const match = /^([A-Z]{1,3})([1-9][0-9]*)$/.exec(cell.a1)
    if (!match) continue
    const col = match[1]
    const row = Number(match[2])
    colSet.add(col)
    rowSet.add(row)
    byCoord.set(`${col}${row}`, cell)
  }
  const cols = [...colSet].sort((a, b) => colToNumber(a) - colToNumber(b))
  const rows = [...rowSet].sort((a, b) => a - b)
  return {cols, rows, byCoord}
})

function formatCell(cell: WorkbookCell | undefined): string {
  if (!cell) return ''
  if (typeof cell.displayText === 'string' && (cell.displayText !== '' || cell.numberFormat === ';;;' || cell.format === ';;;')) {
    return cell.displayText
  }
  if (cell.value === null || cell.value === undefined) return ''
  if (typeof cell.value === 'boolean') return cell.value ? 'TRUE' : 'FALSE'
  if (typeof cell.value === 'number') {
    const fmt = cell.numberFormat ?? cell.format
    if (fmt && fmt.includes('%')) {
      return `${(cell.value * 100).toFixed(0)}%`
    }
    return String(cell.value)
  }
  return String(cell.value)
}

function clearPreview(nextState: 'loading' | 'stale' | 'unavailable') {
  title.value = ''
  cells.value = []
  calculatedPosition.value = undefined
  calculationError.value = false
  calculationPending.value = false
  if (nextState !== 'stale') staleReason.value = undefined
  resultPinned.value = false
  resultRevisionId.value = undefined
  resultRevisionDate.value = undefined
  state.value = nextState
}

async function refresh(trigger: 'mount' | 'props' | 'manual' | 'auto' = 'manual', reset = false): Promise<void> {
  const current = ++requestVersion
  const target = props.target
  if (props.invalid || target === null || props.readRange === undefined) {
    clearPreview('unavailable')
    return
  }
  if (reset) clearPreview('loading')
  try {
    const read = await props.readRange({...target, purpose: 'preview'})
    if (current !== requestVersion) return
    const result = settleRange(read)
    if (result.status === 'stale') {
      staleReason.value = result.staleReason
      clearPreview('stale')
      resultPinned.value = result.pinned ?? Boolean(target.revisionId)
      resultRevisionId.value = result.revisionId ?? target.revisionId
      emit('refresh', {target, result, trigger})
      return
    }
    if (result.status !== 'ready') {
      clearPreview('unavailable')
      emit('refresh', {target, result, trigger})
      return
    }
    if (target.kind === 'semantic' && target.sheetId && target.revisionId
      && (result.pinned !== true || result.revisionId !== target.revisionId)) {
      clearPreview('unavailable')
      return
    }
    calculatedPosition.value = result.calculatedPosition
    calculationError.value = result.calculationState === 'error'
    calculationPending.value = result.calculationState === 'pending'
    staleReason.value = undefined
    title.value = result.title ?? ''
    cells.value = result.cells
    resultPinned.value = result.pinned ?? Boolean(target.revisionId)
    resultRevisionId.value = result.revisionId ?? target.revisionId
    resultRevisionDate.value = result.revisionDate
    state.value = 'ready'
    emit('refresh', {target, result, trigger})
  } catch {
    if (current !== requestVersion) return
    clearPreview('unavailable')
  }
}

async function openSource() {
  const request = ++requestVersion
  const current = () => request === requestVersion
  try {
    const allowed = await props.navigate?.(current)
    if (!allowed && current()) clearPreview('unavailable')
  } catch {
    if (current()) clearPreview('unavailable')
  }
}

function setupPolling() {
  clearInterval(pollTimer)
  pollTimer = undefined
  if (props.refreshIntervalMs > 0 && !props.target?.revisionId) {
    pollTimer = setInterval(() => {
      void refresh('auto')
    }, props.refreshIntervalMs)
  }
}

function affectsTarget(event: Event): boolean {
  const detail = (event as CustomEvent<{nodeId?: string}>).detail
  return !detail?.nodeId || detail.nodeId === props.target?.nodeId
}

function onWorkbookChanged(event: Event) {
  if (props.target?.revisionId) return
  if (affectsTarget(event)) void refresh('auto')
}

function onReferenceAccessChanged(event: Event) {
  if (affectsTarget(event)) void refresh('auto', true)
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('vaulter-sheets:workbook-changed', onWorkbookChanged)
    window.addEventListener('vaulter-sheets:reference-access-changed', onReferenceAccessChanged)
  }
  void refresh('mount')
  setupPolling()
})

watch(
  [
    () => props.target, () => props.target?.nodeId, () => props.target?.revisionId,
    () => props.invalid, () => props.readRange, () => props.accessRevision,
  ],
  () => {
    setupPolling()
    void refresh('props', true)
  },
  {flush: 'sync'},
)

watch(() => props.refreshTrigger, () => { void refresh('props') })

watch(() => props.refreshIntervalMs, setupPolling)

onBeforeUnmount(() => {
  requestVersion++
  clearPreview('unavailable')
  clearInterval(pollTimer)
  if (typeof window !== 'undefined') {
    window.removeEventListener('vaulter-sheets:workbook-changed', onWorkbookChanged)
    window.removeEventListener('vaulter-sheets:reference-access-changed', onReferenceAccessChanged)
  }
})

defineExpose({refresh, state})
</script>

<template>
  <span
    class="workbook-reference-preview"
    data-workbook-preview
    :data-state="state"
    :data-workbook-stale="state === 'stale' ? 'true' : undefined"
    :data-stale-reason="staleReason ?? undefined"
    :data-workbook-pinned="isPinned ? 'true' : undefined"
    :data-revision-id="revisionId ?? undefined"
  >
    <template v-if="state === 'ready'">
      <span class="workbook-reference-preview__header">
        <span v-if="target?.kind === 'semantic'" data-workbook-mode :data-calculated-position="calculatedPosition">
          {{ isPinned ? 'Pinned revision' : 'Current workbook' }}
          <span v-if="isPinned">{{ revisionId }}</span>
          <span v-if="resultRevisionDate" data-workbook-revision-date>{{ resultRevisionDate }}</span>
          <span v-if="calculationPending" data-workbook-calculation-pending role="status">Пересчёт не завершён</span>
          <span v-if="calculationError" role="alert">Calculation error</span>
        </span>
        <span v-if="title" class="workbook-reference-preview__title" data-workbook-title>{{ title }}</span>
        <button v-if="navigate" type="button" data-workbook-open @click="openSource">Open source</button>
        <button type="button" class="workbook-reference-preview__refresh" data-workbook-refresh aria-label="Refresh" @click="refresh('manual')">↻</button>
      </span>
      <span class="workbook-reference-preview__sr" data-workbook-values>{{ summaryValues }}</span>
      <table v-if="grid.cols.length > 0 && grid.rows.length > 0" class="workbook-reference-preview__table" data-workbook-table>
        <thead>
          <tr>
            <th scope="col" class="workbook-reference-preview__corner"></th>
            <th v-for="col in grid.cols" :key="col" scope="col">{{ col }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in grid.rows" :key="row">
            <th scope="row">{{ row }}</th>
            <td
              v-for="col in grid.cols"
              :key="`${col}${row}`"
              :data-cell="`${col}${row}`"
            >{{ formatCell(grid.byCoord.get(`${col}${row}`)) }}</td>
          </tr>
        </tbody>
      </table>
    </template>
    <span v-else-if="state === 'stale'" data-workbook-stale-notice>Reference stale ({{ staleReason ?? 'unknown' }})</span>
    <span v-else-if="state === 'unavailable'" data-workbook-unavailable>Unavailable</span>
  </span>
</template>

<style scoped>
.workbook-reference-preview { display: inline-flex; flex-direction: column; gap: 0.25rem; vertical-align: middle; }
.workbook-reference-preview__header { display: inline-flex; align-items: center; gap: 0.375rem; font-size: 0.85em; font-weight: 600; }
.workbook-reference-preview__refresh { border: 1px solid currentColor; border-radius: 0.25rem; background: transparent; cursor: pointer; font-size: 0.75em; padding: 0 0.25rem; line-height: 1.2; }
.workbook-reference-preview__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.workbook-reference-preview__table { border-collapse: collapse; font-size: 0.85em; }
.workbook-reference-preview__table th, .workbook-reference-preview__table td { border: 1px solid #d1d5db; padding: 0.125rem 0.375rem; text-align: left; }
.workbook-reference-preview__table th { background: #f3f4f6; font-weight: 600; }
</style>
