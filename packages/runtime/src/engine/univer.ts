/**
 * Univer 1.5.2 headless session. Target: packages/runtime/src/engine/univer.ts.
 * Method names are taken from the installed .d.ts files of the pinned packages
 * (FWorksheet.getRange/insertRowsBefore, FRange.setValue/setFormula/getFormula/getRawValue,
 * FFormula.executeCalculation/onCalculationResultApplied, FWorkbook.save) and from
 * bench/probes/sheets-headless/smoke.mjs, which calls them the same way.
 */
import {extractVisibilityResource, mergeVisibilityResource, type SheetVisibilityState} from '../exchange/sheet-visibility.ts';
import {BorderStyleTypes, CellValueType, HorizontalAlign, LocaleType, Univer, VerticalAlign, WrapStrategy, numfmt, type IStyleData, type IWorkbookData} from '@univerjs/core';
import {FUniver} from '@univerjs/core/facade';
import {UniverDocsPlugin} from '@univerjs/docs';
import {deserializeRangeWithSheet, ERROR_TYPE_SET, FormulaDataModel, IDefinedNamesService, sequenceNodeType, UniverFormulaEnginePlugin, type ErrorType} from '@univerjs/engine-formula';
import type {FFormula} from '@univerjs/engine-formula/facade';
import {UniverRenderEnginePlugin} from '@univerjs/engine-render';
import {UniverSheetsPlugin} from '@univerjs/sheets';
import type {FRange, FWorkbook, FWorksheet} from '@univerjs/sheets/facade';
import {CalculationMode, UniverSheetsFormulaPlugin} from '@univerjs/sheets-formula';
import {UniverSheetsNumfmtPlugin} from '@univerjs/sheets-numfmt';
import {UniverSheetsConditionalFormattingPlugin} from '@univerjs/sheets-conditional-formatting';
import {UniverSheetsDataValidationPlugin} from '@univerjs/sheets-data-validation';
import {UniverSheetsFilterPlugin} from '@univerjs/sheets-filter';
import {UniverSheetsHyperLinkPlugin} from '@univerjs/sheets-hyper-link';
import '@univerjs/engine-formula/facade';
import '@univerjs/sheets/facade';
import '@univerjs/sheets-formula/facade';
import '@univerjs/sheets-numfmt/facade';
import {engineIndex, toA1, type CellCoord} from '../coordinates.ts';
import {WireError, type BorderSideSpec, type BorderStyleName, type CellContent, type CellReadback, type FormatSpec, type JsonObject, type Literal, type PositionedReadback, sha256Canonical} from '../protocol.ts';

const PLUGINS = [
    UniverRenderEnginePlugin,
    UniverFormulaEnginePlugin,
    UniverDocsPlugin,
    UniverSheetsPlugin,
    UniverSheetsNumfmtPlugin,
    UniverSheetsConditionalFormattingPlugin,
    UniverSheetsDataValidationPlugin,
    UniverSheetsFilterPlugin,
    UniverSheetsHyperLinkPlugin,
] as const;

const VALID_LOCALES = new Set<string>(Object.values(LocaleType));

function replaceDeletedSheetRef(engine: FFormula, source: string, book: FWorkbook, deletedSheetId: string): string {
    let changed = false;
    const parts = engine.sequenceNodesBuilder(source).map(node => {
        if (typeof node === 'string') return node;
        if (node.nodeType === sequenceNodeType.STRING) {
            // Univer decodes doubled quotes when tokenizing a string literal.
            return '"' + node.token.slice(1, -1).replaceAll('"', '""') + '"';
        }
        if (node.nodeType === sequenceNodeType.REFERENCE) {
            const ref = deserializeRangeWithSheet(node.token);
            if (!ref.sheetName || (ref.unitId && ref.unitId !== book.getId())) return node.token;
            // The calculation engine prefers an exact sheet name, then the first case-insensitive match.
            const sheet = book.getSheetByName(ref.sheetName)
                ?? book.getSheets().find(sheet => sheet.getSheetName().toLocaleLowerCase() === ref.sheetName.toLocaleLowerCase());
            if (sheet?.getSheetId() === deletedSheetId) {
                changed = true;
                return '#REF!';
            }
        }
        return node.token;
    });
    return changed ? (source.startsWith('=') ? '=' : '') + parts.join('') : source;
}

function displayText(shown: string, pattern: string | null, value: CellReadback['value']): string {
    if (!pattern || typeof value !== 'number' || !Number.isFinite(value) || shown !== String(value)) {
        return shown;
    }
    try {
        const formatted = numfmt.format(pattern, value);
        return typeof formatted === 'string' ? formatted : shown;
    } catch {
        return shown;
    }
}

const BORDER_STYLE_MAP: Record<BorderStyleName, BorderStyleTypes> = {
    none: BorderStyleTypes.NONE,
    thin: BorderStyleTypes.THIN,
    medium: BorderStyleTypes.MEDIUM,
    thick: BorderStyleTypes.THICK,
    dashed: BorderStyleTypes.DASHED,
    dotted: BorderStyleTypes.DOTTED,
    double: BorderStyleTypes.DOUBLE,
};

function mergeCellStyle(existing: IStyleData | null | undefined, format: FormatSpec): IStyleData {
    const next: IStyleData = existing ? structuredClone(existing) : {};
    if (format.font) {
        if (format.font.bold !== undefined) {
            if (format.font.bold) next.bl = 1;
            else delete next.bl;
        }
        if (format.font.italic !== undefined) {
            if (format.font.italic) next.it = 1;
            else delete next.it;
        }
        if (format.font.size !== undefined) next.fs = format.font.size;
        if (format.font.color !== undefined) {
            if (format.font.color === null) delete next.cl;
            else next.cl = {rgb: format.font.color};
        }
    }
    if (format.fill !== undefined) {
        if (format.fill === null) delete next.bg;
        else next.bg = {rgb: format.fill};
    }
    if (format.borders) {
        const bd: NonNullable<IStyleData['bd']> = next.bd ? {...next.bd} : {};
        const applySide = (key: 't' | 'r' | 'b' | 'l', spec: BorderSideSpec | undefined): void => {
            if (spec === undefined) return;
            if (spec === null || spec.style === 'none') delete bd[key];
            else bd[key] = {s: BORDER_STYLE_MAP[spec.style], cl: {rgb: spec.color ?? '#000000'}};
        };
        if (format.borders.all !== undefined) {
            for (const side of ['t', 'r', 'b', 'l'] as const) applySide(side, format.borders.all);
        }
        applySide('t', format.borders.top);
        applySide('r', format.borders.right);
        applySide('b', format.borders.bottom);
        applySide('l', format.borders.left);
        if (Object.keys(bd).length === 0) delete next.bd;
        else next.bd = bd;
    }
    if (format.alignment) {
        if (format.alignment.horizontal !== undefined) {
            if (format.alignment.horizontal === null) delete next.ht;
            else next.ht = format.alignment.horizontal === 'left' ? HorizontalAlign.LEFT : format.alignment.horizontal === 'center' ? HorizontalAlign.CENTER : HorizontalAlign.RIGHT;
        }
        if (format.alignment.vertical !== undefined) {
            if (format.alignment.vertical === null) delete next.vt;
            else next.vt = format.alignment.vertical === 'top' ? VerticalAlign.TOP : format.alignment.vertical === 'middle' ? VerticalAlign.MIDDLE : VerticalAlign.BOTTOM;
        }
        if (format.alignment.wrap !== undefined) {
            if (format.alignment.wrap) next.tb = WrapStrategy.WRAP;
            else delete next.tb;
        }
    }
    if (format.numFmt !== undefined) {
        if (format.numFmt === null) delete next.n;
        else next.n = {pattern: format.numFmt};
    }
    return next;
}

export class UniverWorkbookSession {
    readonly #univer: Univer;
    readonly #formula: FFormula;
    readonly #book: FWorkbook;

    readonly #visibility: Record<string, SheetVisibilityState>;

    private constructor(univer: Univer, formula: FFormula, book: FWorkbook, native: JsonObject) {
        this.#visibility = extractVisibilityResource(native.resources as JsonObject[] | undefined);
        this.#univer = univer;
        this.#formula = formula;
        this.#book = book;
    }

    /** Opens a private copy of the serialized native snapshot; nothing else is shared with the caller. */
    static open(native: JsonObject): UniverWorkbookSession {
        let locale = LocaleType.EN_US;
        if (native.locale !== undefined) {
            if (typeof native.locale !== 'string' || !VALID_LOCALES.has(native.locale)) {
                throw new WireError('unsupported_content', `unsupported workbook locale ${String(native.locale)}`);
            }
            locale = native.locale as LocaleType;
        }
        const univer = new Univer({locale, locales: {}});
        for (const plugin of PLUGINS) univer.registerPlugin(plugin);
        univer.registerPlugin(UniverSheetsFormulaPlugin, {initialFormulaComputing: CalculationMode.FORCED});
        try {
            const api = FUniver.newAPI(univer);
            const book = api.createWorkbook(structuredClone(native) as unknown as Partial<IWorkbookData>);
            return new UniverWorkbookSession(univer, api.getFormula(), book, native);
        } catch (error) {
            setImmediate(() => univer.dispose());
            throw error;
        }
    }

    sheet(sheetId: string): FWorksheet {
        const sheet = this.#book.getSheetBySheetId(sheetId);
        if (sheet === null) throw new WireError('unknown_target', `sheet ${sheetId} does not exist`, {sheet_id: sheetId});
        return sheet;
    }

    /** Engine range for one cell. Coordinates are converted only through engineIndex(). */
    cell(sheetId: string, coord: CellCoord): FRange {
        const sheet = this.sheet(sheetId);
        if (coord.row > sheet.getMaxRows() || coord.column > sheet.getMaxColumns()) {
            throw new WireError('unknown_target', `${sheetId}!${toA1(coord)} is outside the sheet`, {sheet_id: sheetId, a1: toA1(coord)});
        }
        return sheet.getRange(engineIndex(coord.row), engineIndex(coord.column));
    }

    checkRowInsertion(sheetId: string, row: number, count: number, maxCells: number): void {
        const sheet = this.sheet(sheetId);
        const rows = sheet.getMaxRows();
        if (row > rows) throw new WireError('unknown_target', `row ${row} is outside sheet ${sheetId}`);
        // Univer copies styles across every column in each inserted row.
        if (count * sheet.getMaxColumns() > maxCells || !Number.isSafeInteger(rows + count)) {
            throw new WireError('limit_exceeded', `row insertion exceeds the sheet or ${maxCells}-cell limit`);
        }
    }

    insertRowsBefore(sheetId: string, row: number, count: number): void {
        this.sheet(sheetId).insertRowsBefore(engineIndex(row), count);
    }

    checkRowDeletion(sheetId: string, row: number, count: number): void {
        const sheet = this.sheet(sheetId);
        const rows = sheet.getMaxRows();
        if (row > rows || row + count - 1 > rows) throw new WireError('unknown_target', `rows ${row}:${row + count - 1} are outside sheet ${sheetId}`);
        if (rows - count < 1) throw new WireError('limit_exceeded', `cannot delete all rows from sheet ${sheetId}`);
    }

    deleteRows(sheetId: string, row: number, count: number): void {
        this.sheet(sheetId).deleteRows(engineIndex(row), count);
    }

    checkColumnInsertion(sheetId: string, column: number, count: number, maxCells: number): void {
        const sheet = this.sheet(sheetId);
        const cols = sheet.getMaxColumns();
        if (column > cols) throw new WireError('unknown_target', `column ${column} is outside sheet ${sheetId}`);
        if (count * sheet.getMaxRows() > maxCells || !Number.isSafeInteger(cols + count)) {
            throw new WireError('limit_exceeded', `column insertion exceeds the sheet or ${maxCells}-cell limit`);
        }
    }

    insertColumnsBefore(sheetId: string, column: number, count: number): void {
        this.sheet(sheetId).insertColumnsBefore(engineIndex(column), count);
    }

    checkColumnDeletion(sheetId: string, column: number, count: number): void {
        const sheet = this.sheet(sheetId);
        const cols = sheet.getMaxColumns();
        if (column > cols || column + count - 1 > cols) throw new WireError('unknown_target', `columns ${column}:${column + count - 1} are outside sheet ${sheetId}`);
        if (cols - count < 1) throw new WireError('limit_exceeded', `cannot delete all columns from sheet ${sheetId}`);
    }

    deleteColumns(sheetId: string, column: number, count: number): void {
        this.sheet(sheetId).deleteColumns(engineIndex(column), count);
    }

    addSheet(sheetId: string, name: string, index?: number, rowCount = 1000, columnCount = 26): void {
        if (this.#book.getSheetBySheetId(sheetId) !== null) {
            throw new WireError('precondition_failed', `sheet ${sheetId} already exists`, {sheet_id: sheetId});
        }
        const sheets = this.#book.getSheets();
        if (sheets.some(s => s.getSheetName() === name)) {
            throw new WireError('precondition_failed', `sheet name ${name} already exists`, {name});
        }
        const targetIndex = index ?? sheets.length;
        if (targetIndex < 0 || targetIndex > sheets.length) {
            throw new WireError('unknown_target', `sheet index ${targetIndex} is out of bounds`);
        }
        if (rowCount > 1_000_000 || columnCount > 18_278) {
            throw new WireError('limit_exceeded', 'sheet dimensions exceed limits');
        }
        this.#book.insertSheet(name, {index: targetIndex, sheet: {id: sheetId, name, rowCount, columnCount, cellData: {}}});
    }

    renameSheet(sheetId: string, name: string, expectedName?: string): boolean {
        const sheet = this.sheet(sheetId);
        const current = sheet.getSheetName();
        if (expectedName !== undefined && current !== expectedName) {
            throw new WireError('precondition_failed', `sheet ${sheetId} name changed`, {expected: expectedName, actual: current});
        }
        if (current === name) return false;
        if (this.#book.getSheets().some(s => s.getSheetId() !== sheetId && s.getSheetName() === name)) {
            throw new WireError('precondition_failed', `sheet name ${name} already exists`, {name});
        }
        sheet.setName(name);
        return true;
    }

    deleteSheet(sheetId: string): void {
        const sheet = this.sheet(sheetId);
        if (this.#book.getSheets().length <= 1) {
            throw new WireError('precondition_failed', 'cannot delete the last remaining sheet', {sheet_id: sheetId});
        }
        this.detachDefinedNames(sheetId);
        this.#book.deleteSheet(sheet);
        delete this.#visibility[sheetId];
    }

    /** `=`-formulas in defined names survive Univer's own delete. Point them at #REF!. */
    private detachDefinedNames(sheetId: string): void {
        const names = this.#univer.__getInjector().get(IDefinedNamesService);
        const map = names.getDefinedNameMap(this.#book.getId());
        if (!map) return;
        const unitId = this.#book.getId();
        for (const item of Object.values(map)) {
            if (item.localSheetId === sheetId) {
                names.removeDefinedName(unitId, item.id);
                continue;
            }
            const next = replaceDeletedSheetRef(this.#formula, item.formulaOrRefString, this.#book, sheetId);
            if (next === item.formulaOrRefString) continue;
            names.registerDefinedName(unitId, {
                ...item,
                formulaOrRefString: next,
                ...(item.formulaOrRefStringWithPrefix === undefined ? {} : {formulaOrRefStringWithPrefix: replaceDeletedSheetRef(this.#formula, item.formulaOrRefStringWithPrefix, this.#book, sheetId)}),
            });
        }
    }

    private rangeRect(sheetId: string, startRow: number, startColumn: number, endRow: number, endColumn: number, maxCells?: number): FRange {
        const sheet = this.sheet(sheetId);
        if (endRow < startRow || endColumn < startColumn) {
            throw new WireError('invalid_message', 'range end must be >= start');
        }
        if (endRow > sheet.getMaxRows() || endColumn > sheet.getMaxColumns()) {
            throw new WireError('unknown_target', `${sheetId}!${toA1({row: startRow, column: startColumn})}:${toA1({row: endRow, column: endColumn})} is outside the sheet`);
        }
        if (maxCells !== undefined && (endRow - startRow + 1) * (endColumn - startColumn + 1) > maxCells) {
            throw new WireError('limit_exceeded', `range exceeds ${maxCells}-cell limit`);
        }
        return sheet.getRange(engineIndex(startRow), engineIndex(startColumn), endRow - startRow + 1, endColumn - startColumn + 1);
    }

    applyFormat(sheetId: string, startRow: number, startColumn: number, endRow: number, endColumn: number, format: FormatSpec, maxCells: number): boolean {
        this.rangeRect(sheetId, startRow, startColumn, endRow, endColumn, maxCells);
        const sheet = this.sheet(sheetId);
        let changed = false;
        for (let r = startRow; r <= endRow; r++) {
            for (let c = startColumn; c <= endColumn; c++) {
                const cellRange = sheet.getRange(engineIndex(r), engineIndex(c));
                const existing = cellRange.getCellStyleData() as IStyleData | null | undefined;
                const next = mergeCellStyle(existing, format);
                if (sha256Canonical(existing ?? {}) !== sha256Canonical(next)) {
                    cellRange.setValues([[{s: next}]]);
                    changed = true;
                }
            }
        }
        return changed;
    }

    mergeCells(sheetId: string, startRow: number, startColumn: number, endRow: number, endColumn: number, strategy: 'default' | 'across' | 'vertically' = 'default', maxCells?: number): boolean {
        const range = this.rangeRect(sheetId, startRow, startColumn, endRow, endColumn, maxCells);
        if (startRow === endRow && startColumn === endColumn) return false;
        const r0 = engineIndex(startRow);
        const c0 = engineIndex(startColumn);
        const r1 = engineIndex(endRow);
        const c1 = engineIndex(endColumn);
        const existing = this.sheet(sheetId).getMergeData().map(m => m.getRange());
        if (strategy === 'default' && existing.some(m => m.startRow === r0 && m.startColumn === c0 && m.endRow === r1 && m.endColumn === c1)) {
            return false;
        }
        if (strategy === 'across') {
            if (startColumn === endColumn) return false;
            range.mergeAcross({defaultMerge: true, isForceMerge: true});
        } else if (strategy === 'vertically') {
            if (startRow === endRow) return false;
            range.mergeVertically({defaultMerge: true, isForceMerge: true});
        } else {
            range.merge({defaultMerge: true, isForceMerge: true});
        }
        return true;
    }

    unmergeCells(sheetId: string, startRow: number, startColumn: number, endRow: number, endColumn: number, maxCells?: number): boolean {
        const range = this.rangeRect(sheetId, startRow, startColumn, endRow, endColumn, maxCells);
        const r0 = engineIndex(startRow);
        const c0 = engineIndex(startColumn);
        const r1 = engineIndex(endRow);
        const c1 = engineIndex(endColumn);
        const intersects = this.sheet(sheetId).getMergeData().some(m => {
            const mr = m.getRange();
            return mr.startRow <= r1 && mr.endRow >= r0 && mr.startColumn <= c1 && mr.endColumn >= c0;
        });
        if (!intersects) return false;
        range.breakApart();
        return true;
    }

    setFreeze(sheetId: string, rowCount: number, columnCount: number): boolean {
        const sheet = this.sheet(sheetId);
        if (rowCount < 0 || columnCount < 0 || rowCount > sheet.getMaxRows() || columnCount > sheet.getMaxColumns()) {
            throw new WireError('unknown_target', `freeze (${rowCount}, ${columnCount}) is outside sheet ${sheetId}`);
        }
        const cur = sheet.getFreeze();
        const curRow = cur && cur.ySplit > 0 ? cur.ySplit : 0;
        const curCol = cur && cur.xSplit > 0 ? cur.xSplit : 0;
        if (curRow === rowCount && curCol === columnCount) return false;
        if (rowCount === 0 && columnCount === 0) sheet.cancelFreeze();
        else sheet.setFreeze({startRow: rowCount, startColumn: columnCount, ySplit: rowCount, xSplit: columnCount});
        return true;
    }

    content(sheetId: string, coord: CellCoord): CellContent {
        const range = this.cell(sheetId, coord);
        const formula = range.getFormula();
        if (formula !== '') return {formula};
        const raw = range.getRawValue();
        if (raw === null || raw === undefined) return null;
        if (range.getCellData()?.t === CellValueType.BOOLEAN) return {boolean: Boolean(raw)};
        if (typeof raw === 'number') return {number: raw};
        if (typeof raw === 'boolean') return {boolean: raw};
        return {text: String(raw)};
    }

    writeBoolean(sheetId: string, coord: CellCoord, value: boolean): void {
        this.cell(sheetId, coord).setValue({v: value ? 1 : 0, t: CellValueType.BOOLEAN, f: null, si: null, p: null});
    }

    writeLiteral(sheetId: string, coord: CellCoord, literal: Literal): void {
        const range = this.cell(sheetId, coord);
        if (literal === null) range.setValue({v: null, f: null, si: null, p: null});
        else if ('number' in literal) range.setValue({v: literal.number, t: CellValueType.NUMBER, f: null, si: null, p: null});
        else if ('boolean' in literal) range.setValue({v: literal.boolean ? 1 : 0, t: CellValueType.BOOLEAN, f: null, si: null, p: null});
        else range.setValue({v: literal.text, t: CellValueType.STRING, f: null, si: null, p: null});
    }

    writeFormula(sheetId: string, coord: CellCoord, formula: string): void {
        if (!formula.startsWith('=')) throw new WireError('invalid_message', 'formula must start with =');
        this.cell(sheetId, coord).setFormula(formula);
    }

    /**
     * Reorders logical table rows by evaluated column values while keeping styles, formulas, and row bindings consistent.
     * Refuses any formula referencing another row via relative row references or intersecting merged regions.
     */
    async sortTableRows(
        sheetId: string,
        table: {header_row: number; columns: {column_id: string; column: number}[]; rows: {row_id: string; row: number}[]},
        keyColumn: number,
        direction: 'asc' | 'desc',
        timeoutMs: number,
    ): Promise<{ordered: {row_id: string; row: number}[]; startRow: number; endRow: number; startColumn: number; endColumn: number} | null> {
        const sheet = this.sheet(sheetId);
        if (table.rows.length <= 1) return null;
        await this.settle(timeoutMs);

        const sortedBindings = [...table.rows].sort((a, b) => a.row - b.row);
        const slotRows = sortedBindings.map(r => r.row);
        const cols = [...table.columns].sort((a, b) => a.column - b.column).map(c => c.column);
        if (cols.length === 0) return null;

        const minRow0 = engineIndex(slotRows[0]);
        const maxRow0 = engineIndex(slotRows[slotRows.length - 1]);
        const minCol0 = engineIndex(cols[0]);
        const maxCol0 = engineIndex(cols[cols.length - 1]);
        for (const merge of sheet.getMergeData()) {
            const mr = merge.getRange();
            if (mr.startRow <= maxRow0 && mr.endRow >= minRow0 && mr.startColumn <= maxCol0 && mr.endColumn >= minCol0) {
                throw new WireError('unsupported_content', 'cannot sort table containing merged cells', {reason: 'merged_cells_in_table'});
            }
        }

        // Sorting only a child or the anchor of a dynamic array would split its result.
        const arrays = this.#univer.__getInjector().get(FormulaDataModel).getArrayFormulaCellData()[this.#book.getId()]?.[sheetId];
        const currentSheetName = sheet.getSheetName();
        const snapshots = new Map<string, {cellData: Record<string, unknown> | null; formula: string | null}>();
        const sortKeys = new Map<string, CellReadback['value']>();

        for (const binding of sortedBindings) {
            const keyRead = this.readback(sheetId, {row: binding.row, column: keyColumn});
            sortKeys.set(binding.row_id, keyRead.calc_error !== null ? null : keyRead.value);
            for (const col of cols) {
                const coord = {row: binding.row, column: col};
                if (arrays?.[engineIndex(binding.row)]?.[engineIndex(col)] != null) {
                    throw new WireError('unsupported_content', 'cannot sort through an array formula', {
                        reason: 'array_formula_in_table', sheet_id: sheetId, a1: toA1(coord),
                    });
                }
                const range = this.cell(sheetId, coord);
                const formula = range.getFormula();
                if (formula !== '') {
                    this.assertSortSafeFormula(formula, binding.row, slotRows, currentSheetName, sheetId, coord);
                }
                const rawCell = sheet.getSheet().getCellRaw(engineIndex(binding.row), engineIndex(col));
                snapshots.set(`${binding.row_id}:${col}`, {
                    cellData: rawCell == null ? null : (structuredClone(rawCell) as Record<string, unknown>),
                    formula: formula === '' ? null : formula,
                });
            }
        }

        const cmpVal = (leftVal: CellReadback['value'], rightVal: CellReadback['value']): number => {
            if (leftVal === null && rightVal === null) return 0;
            if (leftVal === null) return 1;
            if (rightVal === null) return -1;
            const rank = (v: number | string | boolean): number => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2);
            const rLeft = rank(leftVal);
            const rRight = rank(rightVal);
            let order = 0;
            if (rLeft !== rRight) {
                order = rLeft - rRight;
            } else if (typeof leftVal === 'number' && typeof rightVal === 'number') {
                order = leftVal - rightVal;
            } else if (typeof leftVal === 'boolean' && typeof rightVal === 'boolean') {
                order = Number(leftVal) - Number(rightVal);
            } else {
                const a = String(leftVal);
                const b = String(rightVal);
                order = a < b ? -1 : a > b ? 1 : 0;
            }
            return direction === 'desc' ? -order : order;
        };

        const ranked = [...sortedBindings].sort((a, b) => {
            const d = cmpVal(sortKeys.get(a.row_id) ?? null, sortKeys.get(b.row_id) ?? null);
            return d !== 0 ? d : a.row - b.row;
        });

        const ordered = ranked.map((binding, idx) => ({row_id: binding.row_id, row: slotRows[idx]}));
        const anyMoved = ordered.some((pair, idx) => pair.row_id !== sortedBindings[idx].row_id);
        if (!anyMoved) return null;

        for (const [index, pair] of ordered.entries()) {
            const oldRow = ranked[index].row;
            const newRow = pair.row;
            for (const col of cols) {
                const snap = snapshots.get(`${pair.row_id}:${col}`)!;
                const target = this.cell(sheetId, {row: newRow, column: col});
                if (snap.formula !== null) {
                    const nextFormula = oldRow === newRow ? snap.formula : this.rewriteFormulaRow(snap.formula, oldRow, newRow, currentSheetName);
                    const nextCell = snap.cellData ? {...snap.cellData, f: nextFormula, v: null, si: null} : {f: nextFormula, v: null};
                    target.setValue(nextCell as never);
                } else if (snap.cellData !== null) {
                    target.setValue(snap.cellData as never);
                } else {
                    target.setValue({v: null, f: null, si: null, p: null, s: null});
                }
            }
        }

        return {
            ordered,
            startRow: slotRows[0],
            endRow: slotRows[slotRows.length - 1],
            startColumn: cols[0],
            endColumn: cols[cols.length - 1],
        };
    }

    private assertSortSafeFormula(
        source: string,
        sourceRow: number,
        tableRows: readonly number[],
        currentSheetName: string,
        sheetId: string,
        coord: CellCoord,
    ): void {
        for (const node of this.#formula.sequenceNodesBuilder(source)) {
            if (typeof node === 'string' || node.nodeType !== sequenceNodeType.REFERENCE) continue;
            const ref = deserializeRangeWithSheet(node.token);
            if (ref.unitId && ref.unitId !== this.#book.getId()) continue;
            if (ref.sheetName && ref.sheetName.toLocaleLowerCase() !== currentSheetName.toLocaleLowerCase()) continue;

            const bangIdx = node.token.lastIndexOf('!');
            const a1Part = (bangIdx >= 0 ? node.token.slice(bangIdx + 1) : node.token).trim();
            const match = /^(\$?)([A-Za-z]+)(\$?)(\d+)(?::(\$?)([A-Za-z]+)(\$?)(\d+))?$/.exec(a1Part);
            if (!match) {
                throw new WireError('unsupported_content', `sort_table refuses complex formula reference in ${toA1(coord)}`, {
                    reason: 'unsafe_cross_row_formula', sheet_id: sheetId, a1: toA1(coord),
                });
            }
            const r1Abs = match[3] === '$';
            const r1 = Number(match[4]);
            const r2Abs = match[7] === '$';
            const r2 = match[8] !== undefined ? Number(match[8]) : r1;
            const minR = Math.min(r1, r2);
            const maxR = Math.max(r1, r2);

            if (r1Abs && (match[8] === undefined || r2Abs)) {
                // Find the first other bound row in the interval, even for sparse ranges.
                let low = 0;
                let high = tableRows.length;
                while (low < high) {
                    const mid = Math.floor((low + high) / 2);
                    if (tableRows[mid] < minR) low = mid + 1;
                    else high = mid;
                }
                if (tableRows[low] === sourceRow) low++;
                if (low < tableRows.length && tableRows[low] <= maxR) {
                    throw new WireError('unsupported_content', `sort_table refuses formula referencing sorted row ${tableRows[low]}`, {
                        reason: 'unsafe_cross_row_formula', sheet_id: sheetId, a1: toA1(coord),
                    });
                }
                continue;
            }
            if (minR !== sourceRow || maxR !== sourceRow) {
                throw new WireError('unsupported_content', `sort_table refuses cross-row relative formula in ${toA1(coord)}`, {
                    reason: 'unsafe_cross_row_formula', sheet_id: sheetId, a1: toA1(coord),
                });
            }
        }
    }

    private rewriteFormulaRow(source: string, oldRow: number, newRow: number, currentSheetName: string): string {
        const parts = this.#formula.sequenceNodesBuilder(source).map(node => {
            if (typeof node === 'string') return node;
            if (node.nodeType === sequenceNodeType.STRING) {
                return '"' + node.token.slice(1, -1).replaceAll('"', '""') + '"';
            }
            if (node.nodeType === sequenceNodeType.REFERENCE) {
                const ref = deserializeRangeWithSheet(node.token);
                if (ref.unitId && ref.unitId !== this.#book.getId()) return node.token;
                if (ref.sheetName && ref.sheetName.toLocaleLowerCase() !== currentSheetName.toLocaleLowerCase()) return node.token;
                const bangIdx = node.token.lastIndexOf('!');
                const prefix = bangIdx >= 0 ? node.token.slice(0, bangIdx + 1) : '';
                const body = (bangIdx >= 0 ? node.token.slice(bangIdx + 1) : node.token).trim();
                const rewritten = body.replace(/(\$?[A-Za-z]+)(\$?)(\d+)/g, (full, colPart: string, rowAbs: string, rowDigits: string) =>
                    rowAbs === '' && Number(rowDigits) === oldRow ? `${colPart}${newRow}` : full,
                );
                return prefix + rewritten;
            }
            return node.token;
        });
        return (source.startsWith('=') ? '=' : '') + parts.join('');
    }

    setNumberFormat(sheetId: string, coord: CellCoord, pattern: string): void {
        this.cell(sheetId, coord).setNumberFormat(pattern);
    }

    /**
     * Calculation barrier: subscribe first, then force a full recalculation, then wait.
     * A snapshot may carry stale cached values (999 in the corpus); they are never read
     * as results before this promise resolves.
     */
    async settle(timeoutMs: number): Promise<void> {
        const applied = this.#formula.onCalculationResultApplied(timeoutMs);
        this.#formula.executeCalculation();
        try {
            await applied;
        } catch (error) {
            throw new WireError('calculation_timeout', `calculation did not finish in ${timeoutMs} ms: ${String(error)}`);
        }
    }

    populatedCells(sheetId: string, start: CellCoord, end: CellCoord, limit: number): CellCoord[] {
        const sheet = this.sheet(sheetId).getSheet();
        const coords = new Map<string, CellCoord>();
        const add = (row: number, column: number): void => {
            if (row < start.row || row > end.row || column < start.column || column > end.column) return;
            coords.set(`${row}:${column}`, {row, column});
            if (coords.size > limit) throw new WireError('limit_exceeded', 'projection read exceeds the cell budget');
        };
        sheet.getCellMatrix().forValue((row, column, cell) => {
            if (cell != null) add(row + 1, column + 1);
        });
        const spills = this.#univer.__getInjector().get(FormulaDataModel).getArrayFormulaCellData()[this.#book.getId()]?.[sheetId];
        for (const [row, columns] of Object.entries(spills ?? {})) {
            for (const [column, cell] of Object.entries(columns ?? {})) {
                if (cell != null) add(Number(row) + 1, Number(column) + 1);
            }
        }
        return [...coords.values()];
    }

    readback(sheetId: string, coord: CellCoord, calculatedPosition: number): PositionedReadback;
    readback(sheetId: string, coord: CellCoord, calculatedPosition?: number): CellReadback;
    readback(sheetId: string, coord: CellCoord, calculatedPosition?: number): CellReadback {
        const range = this.cell(sheetId, coord);
        const formula = range.getFormula();
        const data = range.getCellData();
        const type = data?.t;
        // Spills are not stored on the anchor and getRawValue() stays empty; the calculated value is on the cell.
        const direct = range.getRawValue();
        const spill = direct == null ? data?.v : undefined;
        const raw = direct ?? (typeof spill === 'number' || typeof spill === 'string' || typeof spill === 'boolean' ? spill : null);
        const isBool = type === CellValueType.BOOLEAN || typeof raw === 'boolean';
        const value = raw == null ? null : isBool ? Boolean(raw) : raw;
        return {
            sheet_id: sheetId,
            a1: toA1(coord),
            row: coord.row,
            column: coord.column,
            formula: formula === '' ? null : formula,
            value,
            literal: formula === '' && direct != null ? value : null,
            display_text: displayText(range.getDisplayValue(), range.getNumberFormat() || null, value),
            number_format: range.getNumberFormat() || null,
            calc_error: (formula !== '' || spill != null) && type !== CellValueType.FORCE_STRING
                && typeof value === 'string' && ERROR_TYPE_SET.has(value as ErrorType) ? value : null,
            ...(calculatedPosition === undefined ? {} : {calculated_position: calculatedPosition}),
        };
    }

    /** Full native snapshot through the engine's own save(), normalized to plain JSON. */
    save(): JsonObject {
        const native = JSON.parse(JSON.stringify(this.#book.save())) as JsonObject;
        const styles = native.styles;
        if (styles && typeof styles === 'object' && !Array.isArray(styles)) {
            const ids = new Map(Object.entries(styles).map(([id, style]) => [id, `st_${sha256Canonical(style).slice(0, 12)}`]));
            native.styles = Object.fromEntries(Object.entries(styles).map(([id, style]) => [ids.get(id)!, style]));
            const rewrite = (value: unknown): void => {
                if (!value || typeof value !== 'object') return;
                for (const [key, item] of Object.entries(value)) {
                    if ((key === 's' || key === 'defaultStyle') && typeof item === 'string' && ids.has(item)) {
                        (value as Record<string, unknown>)[key] = ids.get(item);
                    } else {
                        rewrite(item);
                    }
                }
            };
            rewrite(native.sheets);
        }
        // Univer does not persist custom resources without a registered plugin.
        if (Object.keys(this.#visibility).length > 0) {
            native.resources = mergeVisibilityResource(native.resources as JsonObject[] | undefined, this.#visibility);
        }
        // xlsx/csv call save() directly, so the canonical (name, id) order lives here.
        if (Array.isArray(native.resources)) {
            const key = (value: unknown): string => {
                if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
                const record = value as Record<string, unknown>;
                const name = typeof record.name === 'string' ? record.name : '';
                const id = record.id == null ? '' : String(record.id);
                return `${name}\u0000${id}`;
            };
            native.resources.sort((left, right) => {
                const a = key(left);
                const b = key(right);
                return a < b ? -1 : a > b ? 1 : 0;
            });
        }
        return native;
    }

    dispose(): void {
        setImmediate(() => this.#univer.dispose());
    }
}
