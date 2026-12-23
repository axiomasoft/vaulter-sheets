/**
 * Formula reference tokenizer, copy/structural shifters, and shared-formula registry.
 * Target: packages/runtime/src/formulas/references.ts
 */

export const EXCEL_MAX_ROWS = 1_048_576;
export const EXCEL_MAX_COLS = 16_384;

export interface GridBounds {
    maxRows?: number;
    maxCols?: number;
}

export type FormulaToken =
    | {type: 'cell'; raw: string; absCol: boolean; col: number; absRow: boolean; row: number}
    | {type: 'row'; raw: string; startAbs: boolean; start: number; endAbs: boolean; end: number}
    | {type: 'column'; raw: string; startAbs: boolean; start: number; endAbs: boolean; end: number}
    | {type: 'string'; raw: string}
    | {type: 'qualifier'; raw: string}
    | {type: 'opaque'; raw: string};

export type StructuralEdit =
    | {kind: 'insert_rows'; index: number; count: number}
    | {kind: 'delete_rows'; index: number; count: number}
    | {kind: 'insert_cols'; index: number; count: number}
    | {kind: 'delete_cols'; index: number; count: number};

export function parseColumnLetters(letters: string): number {
    let n = 0;
    const upper = letters.toUpperCase();
    for (let i = 0; i < upper.length; i++) {
        n = n * 26 + (upper.charCodeAt(i) - 64);
    }
    return n;
}

export function formatColumnLetters(column: number): string {
    let n = column;
    let out = '';
    while (n > 0) {
        const rest = (n - 1) % 26;
        out = String.fromCharCode(65 + rest) + out;
        n = Math.floor((n - 1) / 26);
    }
    return out;
}

function isIdentChar(ch: string | undefined): boolean {
    return ch !== undefined && /[A-Za-z0-9_.]/.test(ch);
}

/**
 * Tokenize an Excel formula preserving every character byte-for-byte.
 * Concatenating `tokens.map(t => t.raw).join('')` always equals `formula`.
 */
export function tokenizeFormula(formula: string): FormulaToken[] {
    const tokens: FormulaToken[] = [];
    const len = formula.length;
    let i = 0;
    let opaqueStart = -1;

    const flushOpaque = (end: number) => {
        if (opaqueStart !== -1 && end > opaqueStart) {
            tokens.push({type: 'opaque', raw: formula.slice(opaqueStart, end)});
        }
        opaqueStart = -1;
    };

    const markOpaque = (start: number) => {
        if (opaqueStart === -1) opaqueStart = start;
    };

    while (i < len) {
        const ch = formula[i];

        // 1. Double-quoted string literal ("..." with "" escape).
        if (ch === '"') {
            flushOpaque(i);
            let j = i + 1;
            while (j < len) {
                if (formula[j] === '"') {
                    if (formula[j + 1] === '"') {
                        j += 2;
                        continue;
                    }
                    j++;
                    break;
                }
                j++;
            }
            tokens.push({type: 'string', raw: formula.slice(i, j)});
            i = j;
            continue;
        }

        // 2. Single-quoted sheet qualifier ('My Sheet'! or 'Bob''s'!).
        if (ch === "'") {
            let j = i + 1;
            while (j < len) {
                if (formula[j] === "'") {
                    if (formula[j + 1] === "'") {
                        j += 2;
                        continue;
                    }
                    j++;
                    break;
                }
                j++;
            }
            if (j < len && formula[j] === '!') {
                flushOpaque(i);
                tokens.push({type: 'qualifier', raw: formula.slice(i, j + 1)});
                i = j + 1;
                continue;
            }
            markOpaque(i);
            i = j;
            continue;
        }

        // 3. Structured reference bracket block ([Column] or [[#All],[Q1]]).
        if (ch === '[') {
            let depth = 0;
            let j = i;
            while (j < len) {
                if (formula[j] === '[') depth++;
                else if (formula[j] === ']') {
                    depth--;
                    if (depth === 0) {
                        j++;
                        break;
                    }
                }
                j++;
            }
            markOpaque(i);
            i = j;
            continue;
        }

        // 4. Unquoted sheet qualifier (Sheet1! or Sheet1:Sheet3!) when not preceded by ident char.
        if ((i === 0 || !isIdentChar(formula[i - 1])) && /[A-Za-z_]/.test(ch)) {
            const rest = formula.slice(i);
            const qualMatch = /^[A-Za-z_][A-Za-z0-9_.]*(?::[A-Za-z_][A-Za-z0-9_.]*)?!/.exec(rest);
            if (qualMatch) {
                flushOpaque(i);
                tokens.push({type: 'qualifier', raw: qualMatch[0]});
                i += qualMatch[0].length;
                continue;
            }
        }

        // 5. References when not preceded by an identifier character.
        const prev = i > 0 ? formula[i - 1] : undefined;
        if (!isIdentChar(prev) && (ch === '$' || /[A-Za-z0-9]/.test(ch))) {
            const rest = formula.slice(i);

            // 5a. Cell reference: ($?)([A-Z]{1,3})($?)([1-9]\d{0,6})
            const cellMatch = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d{0,6})/.exec(rest);
            if (cellMatch) {
                const after = formula[i + cellMatch[0].length];
                const colNum = parseColumnLetters(cellMatch[2]);
                const rowNum = Number(cellMatch[4]);
                if (
                    colNum >= 1 && colNum <= EXCEL_MAX_COLS &&
                    rowNum >= 1 && rowNum <= EXCEL_MAX_ROWS &&
                    !isIdentChar(after) && after !== '(' && after !== '!'
                ) {
                    flushOpaque(i);
                    tokens.push({
                        type: 'cell',
                        raw: cellMatch[0],
                        absCol: cellMatch[1] === '$',
                        col: colNum,
                        absRow: cellMatch[3] === '$',
                        row: rowNum,
                    });
                    i += cellMatch[0].length;
                    continue;
                }
            }

            // 5b. Whole-column range reference: ($?)([A-Z]{1,3}):($?)([A-Z]{1,3})
            const colRangeMatch = /^(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})/.exec(rest);
            if (colRangeMatch) {
                const after = formula[i + colRangeMatch[0].length];
                const startCol = parseColumnLetters(colRangeMatch[2]);
                const endCol = parseColumnLetters(colRangeMatch[4]);
                if (
                    startCol >= 1 && startCol <= EXCEL_MAX_COLS &&
                    endCol >= 1 && endCol <= EXCEL_MAX_COLS &&
                    !isIdentChar(after) && after !== '(' && after !== '!' && after !== '$'
                ) {
                    flushOpaque(i);
                    tokens.push({
                        type: 'column',
                        raw: colRangeMatch[0],
                        startAbs: colRangeMatch[1] === '$',
                        start: startCol,
                        endAbs: colRangeMatch[3] === '$',
                        end: endCol,
                    });
                    i += colRangeMatch[0].length;
                    continue;
                }
            }

            // 5c. Whole-row range reference: ($?)([1-9]\d{0,6}):($?)([1-9]\d{0,6})
            const rowRangeMatch = /^(\$?)([1-9]\d{0,6}):(\$?)([1-9]\d{0,6})/.exec(rest);
            if (rowRangeMatch) {
                const after = formula[i + rowRangeMatch[0].length];
                const startRow = Number(rowRangeMatch[2]);
                const endRow = Number(rowRangeMatch[4]);
                if (
                    startRow >= 1 && startRow <= EXCEL_MAX_ROWS &&
                    endRow >= 1 && endRow <= EXCEL_MAX_ROWS &&
                    !isIdentChar(after) && after !== '(' && after !== '!' && after !== '$'
                ) {
                    flushOpaque(i);
                    tokens.push({
                        type: 'row',
                        raw: rowRangeMatch[0],
                        startAbs: rowRangeMatch[1] === '$',
                        start: startRow,
                        endAbs: rowRangeMatch[3] === '$',
                        end: endRow,
                    });
                    i += rowRangeMatch[0].length;
                    continue;
                }
            }
        }

        markOpaque(i);
        i++;
    }

    flushOpaque(len);
    return tokens;
}

export function serializeFormula(tokens: readonly FormulaToken[]): string {
    let out = '';
    for (const token of tokens) out += token.raw;
    return out;
}

function inRange(value: number, min: number, max: number): boolean {
    return value >= min && value <= max;
}

/**
 * Shift a formula for copy/fill operations.
 * Only relative axes move. Out-of-bounds references become `#REF!`.
 */
export function shiftFormulaCopy(
    formula: string,
    rowDelta: number,
    colDelta: number,
    bounds: GridBounds = {},
): string {
    if (rowDelta === 0 && colDelta === 0) return formula;
    const maxRows = bounds.maxRows ?? EXCEL_MAX_ROWS;
    const maxCols = bounds.maxCols ?? EXCEL_MAX_COLS;
    const tokens = tokenizeFormula(formula);
    return tokens.map(token => {
        if (token.type === 'cell') {
            const nextCol = token.absCol ? token.col : token.col + colDelta;
            const nextRow = token.absRow ? token.row : token.row + rowDelta;
            if (!inRange(nextCol, 1, maxCols) || !inRange(nextRow, 1, maxRows)) {
                return '#REF!';
            }
            return `${token.absCol ? '$' : ''}${formatColumnLetters(nextCol)}${token.absRow ? '$' : ''}${nextRow}`;
        }
        if (token.type === 'row') {
            if (rowDelta === 0) return token.raw;
            const nextStart = token.startAbs ? token.start : token.start + rowDelta;
            const nextEnd = token.endAbs ? token.end : token.end + rowDelta;
            if (!inRange(nextStart, 1, maxRows) || !inRange(nextEnd, 1, maxRows)) {
                return '#REF!';
            }
            return `${token.startAbs ? '$' : ''}${nextStart}:${token.endAbs ? '$' : ''}${nextEnd}`;
        }
        if (token.type === 'column') {
            if (colDelta === 0) return token.raw;
            const nextStart = token.startAbs ? token.start : token.start + colDelta;
            const nextEnd = token.endAbs ? token.end : token.end + colDelta;
            if (!inRange(nextStart, 1, maxCols) || !inRange(nextEnd, 1, maxCols)) {
                return '#REF!';
            }
            return `${token.startAbs ? '$' : ''}${formatColumnLetters(nextStart)}:${token.endAbs ? '$' : ''}${formatColumnLetters(nextEnd)}`;
        }
        return token.raw;
    }).join('');
}

function shiftAxisStructural(value: number, opKind: 'insert' | 'delete', index: number, count: number, max: number): number | null {
    if (opKind === 'insert') {
        const next = value >= index ? value + count : value;
        return inRange(next, 1, max) ? next : null;
    }
    if (value >= index && value < index + count) return null;
    const next = value >= index + count ? value - count : value;
    return inRange(next, 1, max) ? next : null;
}

/**
 * Shift a formula for structural edits (insert/delete rows or columns).
 * Both relative and absolute references to moved cells are updated.
 * References to deleted rows/columns or pushed out of bounds become `#REF!`.
 */
export function shiftFormulaStructural(
    formula: string,
    op: StructuralEdit,
    bounds: GridBounds = {},
): string {
    if (op.count === 0) return formula;
    const maxRows = bounds.maxRows ?? EXCEL_MAX_ROWS;
    const maxCols = bounds.maxCols ?? EXCEL_MAX_COLS;
    const isRowOp = op.kind === 'insert_rows' || op.kind === 'delete_rows';
    const opKind: 'insert' | 'delete' = op.kind.startsWith('insert') ? 'insert' : 'delete';
    const tokens = tokenizeFormula(formula);

    return tokens.map(token => {
        if (token.type === 'cell') {
            const nextRow = isRowOp ? shiftAxisStructural(token.row, opKind, op.index, op.count, maxRows) : token.row;
            const nextCol = !isRowOp ? shiftAxisStructural(token.col, opKind, op.index, op.count, maxCols) : token.col;
            if (nextRow === null || nextCol === null) return '#REF!';
            return `${token.absCol ? '$' : ''}${formatColumnLetters(nextCol)}${token.absRow ? '$' : ''}${nextRow}`;
        }
        if (token.type === 'row' && isRowOp) {
            const nextStart = shiftAxisStructural(token.start, opKind, op.index, op.count, maxRows);
            const nextEnd = shiftAxisStructural(token.end, opKind, op.index, op.count, maxRows);
            if (nextStart === null || nextEnd === null) return '#REF!';
            return `${token.startAbs ? '$' : ''}${nextStart}:${token.endAbs ? '$' : ''}${nextEnd}`;
        }
        if (token.type === 'column' && !isRowOp) {
            const nextStart = shiftAxisStructural(token.start, opKind, op.index, op.count, maxCols);
            const nextEnd = shiftAxisStructural(token.end, opKind, op.index, op.count, maxCols);
            if (nextStart === null || nextEnd === null) return '#REF!';
            return `${token.startAbs ? '$' : ''}${formatColumnLetters(nextStart)}:${token.endAbs ? '$' : ''}${formatColumnLetters(nextEnd)}`;
        }
        return token.raw;
    }).join('');
}

export interface SharedFormulaRange {
    startRow: number;
    startCol: number;
    endRow: number;
    endCol: number;
}

export interface SharedFormulaMaster {
    sheetId: string;
    si: string;
    baseRow: number;
    baseCol: number;
    formula: string;
    ref?: SharedFormulaRange;
}

export type SharedFormulaResolveResult =
    | {status: 'resolved'; formula: string}
    | {status: 'deferred'}
    | {status: 'error'; code: 'out_of_shared_ref' | 'unknown_shared_formula'};

function parseA1Range(ref: string): SharedFormulaRange | undefined {
    const match = /^([A-Za-z]{1,3})([1-9]\d{0,6})(?::([A-Za-z]{1,3})([1-9]\d{0,6}))?$/.exec(ref.trim());
    if (!match) return undefined;
    const startCol = parseColumnLetters(match[1]);
    const startRow = Number(match[2]);
    const endCol = match[3] ? parseColumnLetters(match[3]) : startCol;
    const endRow = match[4] ? Number(match[4]) : startRow;
    if (endRow < startRow || endCol < startCol) return undefined;
    return {startRow, startCol, endRow, endCol};
}

/**
 * Per-(sheetId, si) shared formula registry with duplicate-master rejection
 * and range membership verification.
 */
export class SharedFormulaRegistry {
    private readonly masters = new Map<string, SharedFormulaMaster>();

    private key(sheetId: string, si: string): string {
        return `${sheetId}\0${si}`;
    }

    registerMaster(
        sheetId: string,
        si: string,
        baseRow: number,
        baseCol: number,
        formula: string,
        refText?: string,
    ): {ok: true; master: SharedFormulaMaster} | {ok: false; code: 'duplicate_shared_formula_master' | 'invalid_shared_formula_ref'} {
        const k = this.key(sheetId, si);
        if (this.masters.has(k)) {
            return {ok: false, code: 'duplicate_shared_formula_master'};
        }
        let ref: SharedFormulaRange | undefined;
        if (refText !== undefined && refText !== '') {
            ref = parseA1Range(refText);
            if (!ref) return {ok: false, code: 'invalid_shared_formula_ref'};
        }
        const master: SharedFormulaMaster = {sheetId, si, baseRow, baseCol, formula, ref};
        this.masters.set(k, master);
        return {ok: true, master};
    }

    resolveDependent(sheetId: string, si: string, row: number, col: number, bounds?: GridBounds): SharedFormulaResolveResult {
        const master = this.masters.get(this.key(sheetId, si));
        if (!master) return {status: 'deferred'};
        if (master.ref) {
            const {startRow, endRow, startCol, endCol} = master.ref;
            if (row < startRow || row > endRow || col < startCol || col > endCol) {
                return {status: 'error', code: 'out_of_shared_ref'};
            }
        }
        const formula = shiftFormulaCopy(master.formula, row - master.baseRow, col - master.baseCol, bounds);
        return {status: 'resolved', formula};
    }
}
