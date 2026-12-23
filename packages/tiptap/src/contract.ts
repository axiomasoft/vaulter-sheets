/** Physical A1 range or semantic table reference stored in a Tiptap link mark. */
const RANGE = /^[A-Z]{1,3}[1-9][0-9]{0,6}(?::[A-Z]{1,3}[1-9][0-9]{0,6})?$/
const ID = /^[A-Za-z0-9_-]{1,255}$/
const MEMBER_ID = /^[^\x00-\x1f,]{1,255}$/

export interface WorkbookRangeTarget {
  kind?: 'range'
  nodeId: string
  sheetId: string
  range: string
  revisionId?: string
}

export interface WorkbookSemanticTarget {
  kind: 'semantic'
  sheetId?: string
  nodeId: string
  tableId: string
  rowIds: string[]
  columnIds: string[]
  revisionId?: string
}

export type WorkbookReferenceTarget = WorkbookRangeTarget | WorkbookSemanticTarget

export interface WorkbookReferenceLocation {
  origin: string
  pathPrefix?: string
}

export interface WorkbookCell {
  a1: string
  value: string | number | boolean | null
  displayText?: string
  numberFormat?: string | null
  format?: string | null
  formula?: string | null
  rowId?: string
  columnId?: string
}

export type WorkbookRangeRequest = WorkbookReferenceTarget & {
  purpose: 'preview' | 'export'
}

export type WorkbookStaleReason = 'sheet_changed' | 'table_deleted' | 'row_deleted' | 'column_deleted'

export type WorkbookRangeResult =
  | {status: 'ready'; cells: WorkbookCell[]; calculatedPosition?: number; calculationState?: 'calculated' | 'pending' | 'error'; title?: string; pinned?: boolean; revisionId?: string; revisionDate?: string}
  | {status: 'stale'; staleReason?: WorkbookStaleReason; missingRowIds?: string[]; missingColumnIds?: string[]; pinned?: boolean; revisionId?: string}
  | {status: 'unavailable'}

export type WorkbookRangeReader = (request: WorkbookRangeRequest) => Promise<WorkbookRangeResult>

export type ClassifiedWorkbookReference =
  | {kind: 'foreign'}
  | {kind: 'invalid'}
  | {kind: 'reference'; target: WorkbookReferenceTarget}

export interface ExportedWorkbookReference {
  href: string
  text: string
  status: 'ready' | 'stale' | 'unavailable'
  nodeId?: string
  sheetId?: string
  range?: string
  tableId?: string
  rowIds?: string[]
  columnIds?: string[]
  revisionId?: string
  staleReason?: WorkbookStaleReason
  missingRowIds?: string[]
  missingColumnIds?: string[]
  cells?: WorkbookCell[]
  title?: string
}

export interface JsonContent {
  type?: string
  text?: string
  marks?: {type?: string; attrs?: {href?: unknown}}[]
  content?: JsonContent[]
}

export function isSemanticTarget(target: WorkbookReferenceTarget): target is WorkbookSemanticTarget {
  return target.kind === 'semantic'
}

export function pathPrefixOf(location: WorkbookReferenceLocation): string {
  const prefix = location.pathPrefix ?? '/office/workbooks'
  return prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
}

function validateOrigin(location: WorkbookReferenceLocation): URL | null {
  let origin: URL
  try {
    origin = new URL(location.origin)
  } catch {
    return null
  }
  if (origin.protocol !== 'https:' || origin.username !== '' || origin.password !== '' || origin.hostname.endsWith('.') || origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') {
    return null
  }
  return origin
}

export function buildWorkbookReferenceUrl(location: WorkbookReferenceLocation, target: WorkbookReferenceTarget): string | null {
  if (!ID.test(target.nodeId)) return null
  if (target.revisionId !== undefined && !ID.test(target.revisionId)) return null
  const origin = validateOrigin(location)
  if (origin === null) return null

  if (isSemanticTarget(target)) {
    if (target.sheetId !== undefined && !ID.test(target.sheetId)) return null
    if (!ID.test(target.tableId) || target.rowIds.length === 0 || target.columnIds.length === 0) return null
    if (target.rowIds.some(id => !MEMBER_ID.test(id)) || target.columnIds.some(id => !MEMBER_ID.test(id))) return null
    const path = `${pathPrefixOf(location)}/${encodeURIComponent(target.nodeId)}/tables/${encodeURIComponent(target.tableId)}`
    const params = new URLSearchParams({
      rows: target.rowIds.join(','),
      cols: target.columnIds.join(','),
    })
    if (target.sheetId !== undefined) params.set('sheet', target.sheetId)
    if (target.revisionId !== undefined) params.set('rev', target.revisionId)
    return `${origin.origin}${path}?${params}`
  }

  if (!ID.test(target.sheetId) || !RANGE.test(target.range) || target.range.length > 32) return null
  const path = `${pathPrefixOf(location)}/${encodeURIComponent(target.nodeId)}/sheets/${encodeURIComponent(target.sheetId)}`
  const params = new URLSearchParams({range: target.range})
  if (target.revisionId !== undefined) params.set('rev', target.revisionId)
  return `${origin.origin}${path}?${params}`
}

export function classifyWorkbookReference(href: string, location: WorkbookReferenceLocation): ClassifiedWorkbookReference {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return {kind: 'foreign'}
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hostname.endsWith('.') || url.hash !== '') return {kind: 'foreign'}
  const origin = validateOrigin(location)
  if (origin === null || url.origin !== origin.origin) return {kind: 'foreign'}

  const prefix = pathPrefixOf(location).split('/').filter(part => part !== '')
  const parts = url.pathname.split('/').filter(part => part !== '')
  if (parts.length !== prefix.length + 3 || prefix.some((part, index) => parts[index] !== part)) return {kind: 'foreign'}

  const segmentKind = parts[prefix.length + 1]
  const nodeId = safeDecode(parts[prefix.length] ?? '')
  const targetId = safeDecode(parts[prefix.length + 2] ?? '')

  if (segmentKind === 'sheets') {
    if (!ID.test(nodeId) || !ID.test(targetId)) return {kind: 'invalid'}
    const keys = [...url.searchParams.keys()]
    const allowedKeys = new Set(['range', 'rev'])
    if (!keys.includes('range') || keys.some(k => !allowedKeys.has(k)) || new Set(keys).size !== keys.length) return {kind: 'invalid'}
    const range = url.searchParams.get('range') ?? ''
    if (!RANGE.test(range) || range.length > 32) return {kind: 'invalid'}
    const rev = url.searchParams.get('rev')
    if (url.searchParams.has('rev') && (rev === null || !ID.test(rev))) return {kind: 'invalid'}
    return {
      kind: 'reference',
      target: rev !== null ? {kind: 'range', nodeId, sheetId: targetId, range, revisionId: rev} : {nodeId, sheetId: targetId, range},
    }
  }

  if (segmentKind === 'tables') {
    if (!ID.test(nodeId) || !ID.test(targetId)) return {kind: 'invalid'}
    const keys = [...url.searchParams.keys()]
    const allowedKeys = new Set(['rows', 'cols', 'sheet', 'rev'])
    if (!keys.includes('rows') || !keys.includes('cols') || keys.some(k => !allowedKeys.has(k)) || new Set(keys).size !== keys.length) {
      return {kind: 'invalid'}
    }
    const sheetId = url.searchParams.get('sheet')
    if (sheetId !== null && !ID.test(sheetId)) return {kind: 'invalid'}
    const rowIds = (url.searchParams.get('rows') ?? '').split(',').filter(v => v !== '')
    const columnIds = (url.searchParams.get('cols') ?? '').split(',').filter(v => v !== '')
    if (rowIds.length === 0 || columnIds.length === 0 || rowIds.some(id => !MEMBER_ID.test(id)) || columnIds.some(id => !MEMBER_ID.test(id))) {
      return {kind: 'invalid'}
    }
    const rev = url.searchParams.get('rev')
    if (url.searchParams.has('rev') && (rev === null || !ID.test(rev))) return {kind: 'invalid'}
    return {
      kind: 'reference',
      target: {
        kind: 'semantic',
        nodeId,
        tableId: targetId,
        ...(sheetId === null ? {} : {sheetId}),
        rowIds,
        columnIds,
        ...(rev !== null ? {revisionId: rev} : {}),
      },
    }
  }

  return {kind: 'foreign'}
}

export function parseWorkbookReference(href: string, location: WorkbookReferenceLocation): WorkbookReferenceTarget | null {
  const parsed = classifyWorkbookReference(href, location)
  return parsed.kind === 'reference' ? parsed.target : null
}

/** Drop anything except ready/stale payload so a denied read cannot carry a title or cells. */
export function settleRange(result: WorkbookRangeResult): WorkbookRangeResult {
  if (result.status === 'stale') {
    return {
      status: 'stale',
      ...(result.staleReason !== undefined ? {staleReason: result.staleReason} : {}),
      ...(result.missingRowIds !== undefined ? {missingRowIds: [...result.missingRowIds]} : {}),
      ...(result.missingColumnIds !== undefined ? {missingColumnIds: [...result.missingColumnIds]} : {}),
      ...(result.pinned !== undefined ? {pinned: result.pinned} : {}),
      ...(result.revisionId !== undefined ? {revisionId: result.revisionId} : {}),
    }
  }
  if (result.status !== 'ready') return {status: 'unavailable'}
  return {
    status: 'ready',
    title: result.title,
    ...(result.calculatedPosition !== undefined ? {calculatedPosition: result.calculatedPosition} : {}),
    ...(result.calculationState !== undefined ? {calculationState: result.calculationState} : {}),
    ...(result.pinned !== undefined ? {pinned: result.pinned} : {}),
    ...(result.revisionId !== undefined ? {revisionId: result.revisionId} : {}),
    ...(result.revisionDate !== undefined ? {revisionDate: result.revisionDate} : {}),
    cells: result.cells.map(cell => ({
      a1: cell.a1,
      value: cell.value ?? null,
      ...(cell.displayText !== undefined ? {displayText: cell.displayText} : {}),
      ...(cell.numberFormat !== undefined ? {numberFormat: cell.numberFormat} : {}),
      ...(cell.format !== undefined ? {format: cell.format} : {}),
      ...(cell.rowId !== undefined ? {rowId: cell.rowId} : {}),
      ...(cell.columnId !== undefined ? {columnId: cell.columnId} : {}),
    })),
  }
}

export async function exportWorkbookReferences(doc: JsonContent, location: WorkbookReferenceLocation, readRange?: WorkbookRangeReader): Promise<ExportedWorkbookReference[]> {
  const found: {href: string; text: string}[] = []
  const walk = (node: JsonContent): void => {
    if (typeof node.text === 'string') {
      for (const mark of node.marks ?? []) {
        if (mark.type === 'link' && typeof mark.attrs?.href === 'string') found.push({href: mark.attrs.href, text: node.text})
      }
    }
    for (const child of node.content ?? []) walk(child)
  }
  walk(doc)
  const exported: ExportedWorkbookReference[] = []
  for (const item of found) {
    const parsed = classifyWorkbookReference(item.href, location)
    if (parsed.kind === 'foreign') continue
    if (parsed.kind === 'invalid' || readRange === undefined) {
      exported.push({href: item.href, text: item.text, status: 'unavailable'})
      continue
    }
    const baseMeta: Partial<ExportedWorkbookReference> = isSemanticTarget(parsed.target)
      ? {
          nodeId: parsed.target.nodeId,
          tableId: parsed.target.tableId,
          ...(parsed.target.sheetId === undefined ? {} : {sheetId: parsed.target.sheetId}),
          rowIds: [...parsed.target.rowIds],
          columnIds: [...parsed.target.columnIds],
          ...(parsed.target.revisionId !== undefined ? {revisionId: parsed.target.revisionId} : {}),
        }
      : {
          nodeId: parsed.target.nodeId,
          sheetId: parsed.target.sheetId,
          range: parsed.target.range,
          ...(parsed.target.revisionId !== undefined ? {revisionId: parsed.target.revisionId} : {}),
        }

    let settled: WorkbookRangeResult
    try {
      settled = settleRange(await readRange({...parsed.target, purpose: 'export'}))
    } catch {
      settled = {status: 'unavailable'}
    }
    if (settled.status === 'stale') {
      exported.push({
        href: item.href, text: item.text, status: 'stale', ...baseMeta,
        ...(settled.staleReason !== undefined ? {staleReason: settled.staleReason} : {}),
        ...(settled.missingRowIds !== undefined ? {missingRowIds: settled.missingRowIds} : {}),
        ...(settled.missingColumnIds !== undefined ? {missingColumnIds: settled.missingColumnIds} : {}),
      })
      continue
    }
    if (settled.status !== 'ready' || settled.calculationState === 'pending' || (isSemanticTarget(parsed.target) && parsed.target.sheetId && parsed.target.revisionId
      && (settled.pinned !== true || settled.revisionId !== parsed.target.revisionId))) {
      exported.push({href: item.href, text: item.text, status: 'unavailable', ...baseMeta})
      continue
    }
    exported.push({
      href: item.href, text: item.text, status: 'ready', ...baseMeta,
      cells: settled.cells, ...(settled.title === undefined ? {} : {title: settled.title}),
    })
  }
  return exported
}

export interface WorkbookRangeClientOptions {
  baseUrl?: string
  fetch?: typeof fetch
  headers?: () => HeadersInit
  /** Re-read on every export. A false result is neutral and does not return cells. */
  canExport?: () => boolean | Promise<boolean>
  /** Optional title lookup under the same subject and purpose. Throw if access is denied. */
  readTitle?: (nodeId: string, request: WorkbookRangeRequest) => Promise<string | undefined>
}

function parseCellRecord(cell: unknown): WorkbookCell | null {
  if (!cell || typeof cell !== 'object' || !('a1' in cell) || typeof cell.a1 !== 'string') return null
  const c = cell as Record<string, unknown>
  const value = 'value' in c ? c.value : null
  const entry: WorkbookCell = {
    a1: c.a1 as string,
    value: typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : null,
  }
  if (typeof c.display_text === 'string') entry.displayText = c.display_text
  if (c.number_format === null || typeof c.number_format === 'string') {
    entry.numberFormat = c.number_format as string | null
    if (typeof c.number_format === 'string') entry.format = c.number_format
  } else if (typeof c.format === 'string') {
    entry.format = c.format
    entry.numberFormat = c.format
  }
  if (typeof c.row_id === 'string') entry.rowId = c.row_id
  if (typeof c.column_id === 'string') entry.columnId = c.column_id
  return entry
}

/** Same-origin reader for `GET /workbooks/{node}/ranges` and `/workbooks/{node}/references`. The href itself is never fetched. */
export function createWorkbookRangeReader(options: WorkbookRangeClientOptions = {}): WorkbookRangeReader {
  const baseUrl = (options.baseUrl ?? '/api/vaulter-sheets/v1').replace(/\/$/, '')
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  return async request => {
    const exporting = request.purpose === 'export'
    const semantic = isSemanticTarget(request)
    const params = semantic
      ? new URLSearchParams({
          table_id: request.tableId,
          rows: request.rowIds.join(','),
          columns: request.columnIds.join(','),
          fields: 'value,display_text,number_format',
          purpose: request.purpose,
        })
      : new URLSearchParams({
          sheet_id: request.sheetId,
          range: request.range,
          fields: 'value,display_text,number_format',
          purpose: request.purpose,
        })
    if (semantic && request.sheetId !== undefined) params.set('sheet_id', request.sheetId)
    if (request.revisionId !== undefined) params.set('revision_id', request.revisionId)

    const endpoint = semantic ? 'references' : 'ranges'
    const url = `${baseUrl}/workbooks/${encodeURIComponent(request.nodeId)}/${endpoint}?${params}`
    const fetchEndpoint = async () => {
      try {
        if (exporting && options.canExport !== undefined && !await options.canExport()) return undefined
        const response = await fetchImpl(url, {
          method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: new Headers(options.headers?.()),
        })
        if (!response.ok || (exporting && response.headers.get('Vaulter-Workbook-Purpose') !== 'export')) return undefined
        const payload: unknown = await response.json()
        const obj = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null
        if (obj === null || !('data' in obj)) return undefined
        const validDataShape = semantic
          ? obj.data !== null && typeof obj.data === 'object' && !Array.isArray(obj.data)
          : Array.isArray(obj.data)
        if (!validDataShape) return undefined
        return {obj, data: obj.data}
      } catch {
        return undefined
      }
    }

    const res = await fetchEndpoint()
    if (!res) return {status: 'unavailable'}
    const {obj, data} = res

    if (semantic) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return {status: 'unavailable'}
      const d = data as Record<string, unknown>
      const pinned = typeof d.pinned === 'boolean' ? d.pinned : request.revisionId !== undefined
      const revisionId = typeof d.revision_id === 'string' ? d.revision_id : request.revisionId
      if (d.status === 'stale') {
        return {
          status: 'stale',
          ...(typeof d.stale_reason === 'string' ? {staleReason: d.stale_reason as WorkbookStaleReason} : {}),
          ...(Array.isArray(d.missing_row_ids) ? {missingRowIds: d.missing_row_ids.filter((v): v is string => typeof v === 'string')} : {}),
          ...(Array.isArray(d.missing_column_ids) ? {missingColumnIds: d.missing_column_ids.filter((v): v is string => typeof v === 'string')} : {}),
          ...(pinned ? {pinned: true} : {}),
          ...(revisionId !== undefined ? {revisionId} : {}),
        }
      }
      if (d.status !== 'resolved' || !Array.isArray(d.cells)) return {status: 'unavailable'}
      if (request.revisionId !== undefined && (d.revision_id !== request.revisionId || d.pinned !== true)) return {status: 'unavailable'}
      if (request.revisionId === undefined && (d.pinned === true || d.revision_id != null)) return {status: 'unavailable'}
      if (request.sheetId !== undefined && (d.sheet_id !== request.sheetId || d.table_id !== request.tableId || String(d.node_id) !== request.nodeId)) {
        return {status: 'unavailable'}
      }
      const cells: WorkbookCell[] = []
      for (const rawCell of d.cells) {
        const entry = parseCellRecord(rawCell)
        if (entry) cells.push(entry)
      }
      if (request.sheetId !== undefined && (cells.length !== request.rowIds.length * request.columnIds.length
        || cells.some((cell, index) => cell.rowId !== request.rowIds[Math.floor(index / request.columnIds.length)]
          || cell.columnId !== request.columnIds[index % request.columnIds.length]))) return {status: 'unavailable'}
      let title: string | undefined = typeof d.title === 'string' && d.title !== '' ? d.title : undefined
      if (title === undefined && options.readTitle) {
        try {
          const resolved = await options.readTitle(request.nodeId, request)
          const checked = await fetchEndpoint()
          if (!checked || JSON.stringify(checked.data) !== JSON.stringify(data)) return {status: 'unavailable'}
          if (typeof resolved === 'string' && resolved !== '') title = resolved
        } catch {
          return {status: 'unavailable'}
        }
      }
      return {
        status: 'ready',
        ...(typeof d.calculated_position === 'number' ? {calculatedPosition: d.calculated_position} : {}),
        ...(d.calculation_state === 'calculated' || d.calculation_state === 'pending' || d.calculation_state === 'error' ? {calculationState: d.calculation_state} : {}),
        cells,
        ...(title !== undefined ? {title} : {}),
        ...(pinned ? {pinned: true} : {}),
        ...(revisionId !== undefined ? {revisionId} : {}),
        ...(typeof d.revision_date === 'string' && d.revision_date !== '' ? {revisionDate: d.revision_date} : {}),
      }
    }

    if (!Array.isArray(data)) return {status: 'unavailable'}
    let title: string | undefined = typeof obj.title === 'string' && obj.title !== '' ? obj.title : undefined
    if (title === undefined && obj.meta && typeof obj.meta === 'object' && 'title' in obj.meta && typeof (obj.meta as {title?: unknown}).title === 'string') {
      const metaTitle = (obj.meta as {title: string}).title
      if (metaTitle !== '') title = metaTitle
    }
    const cells: WorkbookCell[] = []
    for (const part of data) {
      if (title === undefined && part && typeof part === 'object' && 'title' in part && typeof (part as {title?: unknown}).title === 'string') {
        const partTitle = (part as {title: string}).title
        if (partTitle !== '') title = partTitle
      }
      const rows = part && typeof part === 'object' && 'cells' in part ? part.cells : null
      if (!Array.isArray(rows)) continue
      for (const rawCell of rows) {
        const entry = parseCellRecord(rawCell)
        if (entry) cells.push(entry)
      }
    }
    if (title === undefined && options.readTitle) {
      try {
        const resolved = await options.readTitle(request.nodeId, request)
        if (!await fetchEndpoint()) return {status: 'unavailable'}
        if (typeof resolved === 'string' && resolved !== '') title = resolved
      } catch {
        return {status: 'unavailable'}
      }
    }
    return {
      status: 'ready',
      cells,
      ...(title !== undefined ? {title} : {}),
      ...(request.revisionId !== undefined ? {pinned: true, revisionId: request.revisionId} : {}),
    }
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return ''
  }
}

/** Resolve again on navigation so neither a stale coordinate nor a previous preview grants access. */
export async function resolveWorkbookNavigation(href: string, location: WorkbookReferenceLocation, read: WorkbookRangeReader) {
  const target = parseWorkbookReference(href, location)
  if (!target) return null
  try {
    const current = await read({...target, purpose: 'preview'})
    if (current.status !== 'ready' || !current.cells.length) return null
    if (target.revisionId && (!current.pinned || current.revisionId !== target.revisionId)) return null
    if (isSemanticTarget(target) && (!target.sheetId || current.cells[0].rowId !== target.rowIds[0]
      || current.cells[0].columnId !== target.columnIds[0])) return null
    return {target, focus: current.cells[0].a1}
  } catch {
    return null
  }
}
