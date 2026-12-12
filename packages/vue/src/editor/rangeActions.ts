import type { CellContent, Command, TableBinding, WorkbookSelectionRange } from '../api/workbooks'

/** One-based, inclusive coordinates. The caller verifies the current sheet bounds. */
export function parseAddress(address: string) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/.exec(address.trim().toUpperCase())
  if (!match) return
  const column = (letters: string) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
  const startRow = Number(match[2])
  const startColumn = column(match[1])
  const endRow = Number(match[4] ?? match[2])
  const endColumn = column(match[3] ?? match[1])
  if (endRow < startRow || endColumn < startColumn) return
  return {startRow, startColumn, endRow, endColumn}
}

export function selectionTable(tables: readonly TableBinding[], range: WorkbookSelectionRange) {
  const candidates = tables.filter(table => table.sheet_id === range.sheet_id
    && table.columns.some(c => c.column === range.start_column)
    && (table.header_row === range.start_row || table.rows.some(r => r.row === range.start_row)))
  return candidates.length === 1 ? candidates[0] : undefined
}

export function fillDownCommands(
  range: WorkbookSelectionRange,
  get: (row: number, column: number) => CellContent,
  shift: (formula: string, rows: number) => string,
): Command[] {
  const {sheet_id, start_column: column, start_row: top, end_row: end} = range
  if (range.end_column !== column || top >= end || end - top > 10_000) {
    throw new Error('Select one column with a source and up to 10,000 destination cells.')
  }
  const source = get(top, column)
  if (source === null) throw new Error('Select a nonempty first cell to fill down.')
  const count = end - top
  if ('formula' in source && count > 64) throw new Error('Fill at most 64 formulas in one edit.')
  const expected = Array.from({length: count}, (_, i) => get(top + i + 1, column))
  if ('formula' in source) {
    return expected.map((before, i) => {
      const formula = shift(source.formula, i + 1)
      if (!formula.startsWith('=') || formula.includes('#REF!')) throw new Error('The formula would refer outside the sheet.')
      return {kind: 'set_formula', sheet_id, row: top + i + 1, column, expected: before, formula}
    })
  }
  return [{
    kind: 'set_values', sheet_id, row: top + 1, column,
    expected: expected.map(value => [value]), values: expected.map(() => [source]),
  }]
}

/** Validate every target before the first optimistic engine write. */
export function checkRectangle(
  top: number, left: number, height: number, width: number, rowCount: number, columnCount: number,
  editable: (row: number, column: number) => boolean,
): void {
  if (height < 1 || width < 1 || top < 0 || left < 0 || height * width > 10_000
    || top + height > rowCount || left + width > columnCount) {
    throw new Error('The entire rectangle must fit the sheet and the 10,000 cell limit.')
  }
  for (let r = top; r < top + height; r++) {
    for (let c = left; c < left + width; c++) {
      if (!editable(r, c)) throw new Error(`Row ${r + 1}, column ${c + 1} cannot be edited. The range was left unchanged.`)
    }
  }
}

export interface LocalMatch {
  sheetId: string
  address: string
  display: string
}
