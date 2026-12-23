/**
 * Data validation rule index keyed by sheet_id and row/column intervals.
 * Whole-column sqref entries (e.g. "B:B" or "A:C") are stored as compact intervals
 * without expanding into per-row arrays.
 */

export const DATA_VALIDATION_RESOURCE = 'SHEET_DATA_VALIDATION_PLUGIN';

export const EXCEL_MAX_ROW = 1_048_576;
export const EXCEL_MAX_COL = 16_384;

export interface ValidationInterval {
    sheetId: string;
    /** 1-based inclusive start row. */
    startRow: number;
    /** 1-based inclusive end row (EXCEL_MAX_ROW for whole-column intervals). */
    endRow: number;
    /** 1-based inclusive start column. */
    startColumn: number;
    /** 1-based inclusive end column (EXCEL_MAX_COL for whole-row intervals). */
    endColumn: number;
    /** True when interval covers the entire column (never expanded to row arrays). */
    wholeColumn?: boolean;
}

export type ValidationOperator =
    | 'between'
    | 'notBetween'
    | 'equal'
    | 'notEqual'
    | 'greaterThan'
    | 'lessThan'
    | 'greaterThanOrEqual'
    | 'lessThanOrEqual';

export interface ValidationRule {
    uid: string;
    sheetId: string;
    sqref: string;
    intervals: ValidationInterval[];
    type: string;
    operator?: ValidationOperator;
    formula1?: string;
    formula2?: string;
    allowBlank: boolean;
    showDropDown?: boolean;
    /** False when the rule uses an expression or type not supported by the strict evaluator. */
    supported: boolean;
    unsupportedReason?: string;
}

const VALID_OPERATORS = new Set<ValidationOperator>([
    'between',
    'notBetween',
    'equal',
    'notEqual',
    'greaterThan',
    'lessThan',
    'greaterThanOrEqual',
    'lessThanOrEqual',
]);

function colToNumber(letters: string): number {
    let n = 0;
    for (let i = 0; i < letters.length; i++) {
        n = n * 26 + (letters.charCodeAt(i) - 64);
    }
    return n;
}

/**
 * Parse an OOXML sqref string into 1-based inclusive intervals without expanding whole columns.
 * Supports: "A1", "A1:B10", "B:B", "A:C", "1:3", and space-separated lists like "A1:A5 A8:A10".
 */
export function parseSqrefIntervals(sqref: string, sheetId: string): ValidationInterval[] {
    const tokens = sqref.trim().split(/\s+/).filter(Boolean);
    const intervals: ValidationInterval[] = [];
    for (const token of tokens) {
        const clean = token.replaceAll('$', '').toUpperCase();
        // Whole column: "B:B" or "A:C"
        const wholeCol = /^([A-Z]{1,3}):([A-Z]{1,3})$/.exec(clean);
        if (wholeCol) {
            const c1 = colToNumber(wholeCol[1]);
            const c2 = colToNumber(wholeCol[2]);
            intervals.push({
                sheetId,
                startRow: 1,
                endRow: EXCEL_MAX_ROW,
                startColumn: Math.min(c1, c2),
                endColumn: Math.max(c1, c2),
                wholeColumn: true,
            });
            continue;
        }
        // Whole row: "1:3"
        const wholeRow = /^([1-9]\d{0,6}):([1-9]\d{0,6})$/.exec(clean);
        if (wholeRow) {
            const r1 = Number(wholeRow[1]);
            const r2 = Number(wholeRow[2]);
            intervals.push({
                sheetId,
                startRow: Math.min(r1, r2),
                endRow: Math.max(r1, r2),
                startColumn: 1,
                endColumn: EXCEL_MAX_COL,
            });
            continue;
        }
        // Single cell or rectangle: "A1" or "A1:B10"
        const rect = /^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/.exec(clean);
        if (rect) {
            const c1 = colToNumber(rect[1]);
            const r1 = Number(rect[2]);
            const c2 = rect[3] ? colToNumber(rect[3]) : c1;
            const r2 = rect[4] ? Number(rect[4]) : r1;
            intervals.push({
                sheetId,
                startRow: Math.min(r1, r2),
                endRow: Math.max(r1, r2),
                startColumn: Math.min(c1, c2),
                endColumn: Math.max(c1, c2),
            });
        }
    }
    return intervals;
}

function classifyRuleSupport(type: string, formula1?: string): {supported: boolean; unsupportedReason?: string} {
    if (type === 'whole' || type === 'decimal' || type === 'date') {
        return {supported: true};
    }
    if (type === 'list') {
        if (formula1 === undefined || formula1.trim() === '') {
            return {supported: false, unsupportedReason: 'empty_list_formula'};
        }
        const f1 = formula1.trim();
        // JSON array produced by xlsx.ts or quoted literal list "a,b,c"
        if (f1.startsWith('[') || /^"(?:[^"]|"")*"$/.test(f1)) {
            return {supported: true};
        }
        // Formula / range reference list (e.g. "=Sheet2!$A$1:$A$5") is not yet evaluated in strict mode
        return {supported: false, unsupportedReason: 'formula_list_unsupported'};
    }
    return {supported: false, unsupportedReason: `unsupported_validation_type:${type}`};
}

export function intervalContains(interval: ValidationInterval, row: number, column: number): boolean {
    return row >= interval.startRow
        && row <= interval.endRow
        && column >= interval.startColumn
        && column <= interval.endColumn;
}

export class ValidationIndex {
    readonly #rules: ValidationRule[];
    readonly #bySheet = new Map<string, ValidationRule[]>();

    constructor(rules: ValidationRule[] = []) {
        this.#rules = rules.map(rule => ({
            ...rule,
            intervals: rule.intervals.map(interval => ({...interval})),
        }));
        this.#rebuildIndex();
    }

    #rebuildIndex(): void {
        this.#bySheet.clear();
        for (const rule of this.#rules) {
            let list = this.#bySheet.get(rule.sheetId);
            if (!list) {
                list = [];
                this.#bySheet.set(rule.sheetId, list);
            }
            list.push(rule);
        }
    }

    get rules(): readonly ValidationRule[] {
        return this.#rules;
    }

    rulesForSheet(sheetId: string): readonly ValidationRule[] {
        return this.#bySheet.get(sheetId) ?? [];
    }

    /** Return all rules covering the given 1-based cell coordinate. Disjoint gaps return []. */
    rulesAt(sheetId: string, row: number, column: number): ValidationRule[] {
        const sheetRules = this.#bySheet.get(sheetId);
        if (!sheetRules || sheetRules.length === 0) return [];
        const matched: ValidationRule[] = [];
        for (const rule of sheetRules) {
            for (const interval of rule.intervals) {
                if (intervalContains(interval, row, column)) {
                    matched.push(rule);
                    break;
                }
            }
        }
        return matched;
    }

    /**
     * Shift intervals when inserting `count` rows before 1-based `atRow`.
     * Whole-column intervals remain whole-column without expansion.
     */
    insertRows(sheetId: string, atRow: number, count: number): void {
        if (count <= 0) return;
        const sheetRules = this.#bySheet.get(sheetId);
        if (!sheetRules) return;
        for (const rule of sheetRules) {
            for (const iv of rule.intervals) {
                if (iv.wholeColumn) continue;
                if (iv.startRow >= atRow) {
                    iv.startRow = Math.min(EXCEL_MAX_ROW, iv.startRow + count);
                    iv.endRow = Math.min(EXCEL_MAX_ROW, iv.endRow + count);
                } else if (iv.endRow >= atRow) {
                    iv.endRow = Math.min(EXCEL_MAX_ROW, iv.endRow + count);
                }
            }
        }
    }

    /**
     * Shift intervals when deleting `count` rows starting at 1-based `atRow`.
     * Whole-column intervals remain whole-column without expansion.
     */
    deleteRows(sheetId: string, atRow: number, count: number): void {
        if (count <= 0) return;
        const delEnd = atRow + count - 1;
        const sheetRules = this.#bySheet.get(sheetId);
        if (!sheetRules) return;
        for (const rule of sheetRules) {
            const next: ValidationInterval[] = [];
            for (const iv of rule.intervals) {
                if (iv.wholeColumn) {
                    next.push(iv);
                    continue;
                }
                if (iv.endRow < atRow) {
                    next.push(iv);
                } else if (iv.startRow > delEnd) {
                    next.push({...iv, startRow: iv.startRow - count, endRow: iv.endRow - count});
                } else {
                    const overlapStart = Math.max(iv.startRow, atRow);
                    const overlapEnd = Math.min(iv.endRow, delEnd);
                    const removed = overlapEnd - overlapStart + 1;
                    const newStart = iv.startRow >= atRow ? atRow : iv.startRow;
                    const newEnd = iv.endRow - removed;
                    if (newEnd >= newStart) {
                        next.push({...iv, startRow: newStart, endRow: newEnd});
                    }
                }
            }
            rule.intervals = next;
        }
    }

    /** Shift intervals when inserting `count` columns before 1-based `atColumn`. */
    insertColumns(sheetId: string, atColumn: number, count: number): void {
        if (count <= 0) return;
        const sheetRules = this.#bySheet.get(sheetId);
        if (!sheetRules) return;
        for (const rule of sheetRules) {
            for (const iv of rule.intervals) {
                if (iv.startColumn >= atColumn) {
                    iv.startColumn = Math.min(EXCEL_MAX_COL, iv.startColumn + count);
                    iv.endColumn = Math.min(EXCEL_MAX_COL, iv.endColumn + count);
                } else if (iv.endColumn >= atColumn) {
                    iv.endColumn = Math.min(EXCEL_MAX_COL, iv.endColumn + count);
                }
            }
        }
    }

    /** Shift intervals when deleting `count` columns starting at 1-based `atColumn`. */
    deleteColumns(sheetId: string, atColumn: number, count: number): void {
        if (count <= 0) return;
        const delEnd = atColumn + count - 1;
        const sheetRules = this.#bySheet.get(sheetId);
        if (!sheetRules) return;
        for (const rule of sheetRules) {
            const next: ValidationInterval[] = [];
            for (const iv of rule.intervals) {
                if (iv.endColumn < atColumn) {
                    next.push(iv);
                } else if (iv.startColumn > delEnd) {
                    next.push({...iv, startColumn: iv.startColumn - count, endColumn: iv.endColumn - count});
                } else {
                    const overlapStart = Math.max(iv.startColumn, atColumn);
                    const overlapEnd = Math.min(iv.endColumn, delEnd);
                    const removed = overlapEnd - overlapStart + 1;
                    const newStart = iv.startColumn >= atColumn ? atColumn : iv.startColumn;
                    const newEnd = iv.endColumn - removed;
                    if (newEnd >= newStart) {
                        next.push({...iv, startColumn: newStart, endColumn: newEnd});
                    }
                }
            }
            rule.intervals = next;
        }
    }

    deleteSheet(sheetId: string): void {
        for (let i = this.#rules.length - 1; i >= 0; i--) {
            if (this.#rules[i].sheetId === sheetId) this.#rules.splice(i, 1);
        }
        this.#bySheet.delete(sheetId);
    }

    /**
     * Build a ValidationIndex from a Univer workbook native snapshot.
     * Reads `SHEET_DATA_VALIDATION_PLUGIN` entries (0-based Univer ranges converted to 1-based intervals).
     */
    static fromNative(native: Record<string, unknown>): ValidationIndex {
        const resources = native.resources;
        if (!Array.isArray(resources)) return new ValidationIndex();
        const entry = resources.find(
            (r): r is {name?: string; data?: unknown} =>
                r !== null && typeof r === 'object' && (r as {name?: unknown}).name === DATA_VALIDATION_RESOURCE,
        );
        if (!entry || entry.data === undefined) return new ValidationIndex();
        const parsed = typeof entry.data === 'string' ? safeJsonParse(entry.data) : entry.data;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new ValidationIndex();

        const rules: ValidationRule[] = [];
        for (const [sheetId, rawList] of Object.entries(parsed as Record<string, unknown>)) {
            if (!Array.isArray(rawList)) continue;
            for (const raw of rawList) {
                if (!raw || typeof raw !== 'object') continue;
                const obj = raw as Record<string, unknown>;
                const uid = typeof obj.uid === 'string' ? obj.uid : '';
                const type = typeof obj.type === 'string' ? obj.type : 'custom';
                const formula1 = typeof obj.formula1 === 'string' ? obj.formula1 : undefined;
                const formula2 = typeof obj.formula2 === 'string' ? obj.formula2 : undefined;
                const operator = typeof obj.operator === 'string' && VALID_OPERATORS.has(obj.operator as ValidationOperator)
                    ? (obj.operator as ValidationOperator)
                    : undefined;
                const allowBlank = obj.allowBlank !== false;
                const showDropDown = typeof obj.showDropDown === 'boolean' ? obj.showDropDown : undefined;

                const intervals: ValidationInterval[] = [];
                if (Array.isArray(obj.ranges)) {
                    for (const r of obj.ranges) {
                        if (!r || typeof r !== 'object') continue;
                        const rr = r as Record<string, unknown>;
                        const sr = typeof rr.startRow === 'number' ? rr.startRow + 1 : 1;
                        const er = typeof rr.endRow === 'number' ? rr.endRow + 1 : sr;
                        const sc = typeof rr.startColumn === 'number' ? rr.startColumn + 1 : 1;
                        const ec = typeof rr.endColumn === 'number' ? rr.endColumn + 1 : sc;
                        const wholeColumn = sr === 1 && er >= EXCEL_MAX_ROW;
                        intervals.push({
                            sheetId,
                            startRow: sr,
                            endRow: er,
                            startColumn: sc,
                            endColumn: ec,
                            ...(wholeColumn ? {wholeColumn: true} : {}),
                        });
                    }
                }
                if (intervals.length === 0) continue;
                const support = classifyRuleSupport(type, formula1);
                rules.push({
                    uid,
                    sheetId,
                    sqref: typeof obj.sqref === 'string' ? obj.sqref : '',
                    intervals,
                    type,
                    ...(operator ? {operator} : {}),
                    ...(formula1 !== undefined ? {formula1} : {}),
                    ...(formula2 !== undefined ? {formula2} : {}),
                    allowBlank,
                    ...(showDropDown !== undefined ? {showDropDown} : {}),
                    supported: support.supported,
                    ...(support.unsupportedReason ? {unsupportedReason: support.unsupportedReason} : {}),
                });
            }
        }
        return new ValidationIndex(rules);
    }
}

function safeJsonParse(raw: string): unknown {
    try {
        return JSON.parse(raw);
    } catch {
        return undefined;
    }
}
