/**
 * Portable axis, row, table, and sheet-rename resolution for MG04 workbook merge.
 * Zero Node.js built-ins allowed.
 */

export type CellValue =
    | null
    | {number: number}
    | {text: string}
    | {boolean: boolean}
    | {formula: string};

export interface TableDef {
    sheet: string;
    id: string;
    rows: string[];
    columns: Record<string, string>;
}

export interface TableEdit {
    table: string;
    row: string;
    column: string;
    expected: CellValue;
    value: CellValue;
}

export type StructuralOp =
    | {insertBefore: [string, number]}
    | {deleteRow: [string, number]}
    | {deleteSheet: string}
    | {merge: string}
    | {rename: [string, string]}
    | {sort: {table: string; column: string; direction: 'asc' | 'desc'}};

export interface ParsedAddress {
    sheet: string;
    col: string;
    colIndex: number;
    row: number;
}

export function colLettersToIndex(letters: string): number {
    let idx = 0;
    for (let i = 0; i < letters.length; i++) {
        idx = idx * 26 + (letters.charCodeAt(i) - 64);
    }
    return idx;
}

export function colIndexToLetters(index: number): string {
    let n = index;
    let out = '';
    while (n > 0) {
        const rem = (n - 1) % 26;
        out = String.fromCharCode(65 + rem) + out;
        n = Math.floor((n - 1) / 26);
    }
    return out;
}

export function parseCellAddress(address: string, defaultSheet?: string): ParsedAddress | null {
    const bang = address.indexOf('!');
    const sheet = bang >= 0 ? address.slice(0, bang) : (defaultSheet ?? '');
    const ref = bang >= 0 ? address.slice(bang + 1) : address;
    const match = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(ref);
    if (!match || !sheet) return null;
    const col = match[1].toUpperCase();
    return {
        sheet,
        col,
        colIndex: colLettersToIndex(col),
        row: Number(match[2]),
    };
}

export function formatCellAddress(sheet: string, col: string, row: number): string {
    return `${sheet}!${col}${row}`;
}

export function parseRangeAddress(range: string, defaultSheet?: string): {
    sheet: string;
    startCol: number;
    startRow: number;
    endCol: number;
    endRow: number;
} | null {
    const bang = range.indexOf('!');
    const sheet = bang >= 0 ? range.slice(0, bang) : (defaultSheet ?? '');
    const part = bang >= 0 ? range.slice(bang + 1) : range;
    const [a, b] = part.split(':');
    const start = parseCellAddress(a, sheet);
    const end = parseCellAddress(b ?? a, sheet);
    if (!start || !end) return null;
    return {
        sheet,
        startCol: Math.min(start.colIndex, end.colIndex),
        startRow: Math.min(start.row, end.row),
        endCol: Math.max(start.colIndex, end.colIndex),
        endRow: Math.max(start.row, end.row),
    };
}

export function addressInRange(address: string, range: string): boolean {
    const cell = parseCellAddress(address);
    const parsed = parseRangeAddress(range);
    if (!cell || !parsed) return false;
    return cell.sheet === parsed.sheet
        && cell.row >= parsed.startRow
        && cell.row <= parsed.endRow
        && cell.colIndex >= parsed.startCol
        && cell.colIndex <= parsed.endCol;
}

/**
 * Computes shifted row index after a list of insertBefore / deleteRow ops on a sheet.
 * Returns null if the row was deleted.
 */
export function mapRowThroughOps(sheet: string, baseRow: number, ops: StructuralOp[]): number | null {
    let row = baseRow;
    for (const op of ops) {
        if ('insertBefore' in op && op.insertBefore[0] === sheet) {
            if (row >= op.insertBefore[1]) {
                row += 1;
            }
        } else if ('deleteRow' in op && op.deleteRow[0] === sheet) {
            const target = op.deleteRow[1];
            if (row === target) return null;
            if (row > target) row -= 1;
        }
    }
    return row;
}

/**
 * Finds numeric value of a cell for sorting.
 */
function numericValue(value: CellValue | undefined): number {
    if (value && typeof value === 'object' && 'number' in value) {
        return value.number;
    }
    return 0;
}

/**
 * Sorts table rows by the given column values in `cells`.
 * Header row is row 1; table members start at row 2.
 */
export function computeSortedRowOrder(
    table: TableDef,
    cells: Record<string, CellValue>,
    column: string,
    direction: 'asc' | 'desc',
): string[] {
    const colLetter = table.columns[column];
    const entries = table.rows.map((rowId, index) => {
        const addr = formatCellAddress(table.sheet, colLetter, index + 2);
        return {rowId, index, value: numericValue(cells[addr])};
    });
    entries.sort((a, b) => {
        const diff = direction === 'desc' ? b.value - a.value : a.value - b.value;
        return diff !== 0 ? diff : a.index - b.index;
    });
    return entries.map(e => e.rowId);
}
