import {createHash} from 'node:crypto';
import {
    sha256Canonical,
    type JsonObject,
    type TableBinding,
    type TableColumnBinding,
    type TableRowBinding,
    type WorkbookV2,
} from '../protocol.ts';
import {
    ExchangeError,
    type ImportResult,
    type ReconcileOptions,
    type ReconciliationAddedRow,
    type ReconciliationMatchedRow,
    type ReconciliationMissingRow,
    type ReconciliationReport,
} from './types.ts';

function isPlainObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseReconcileOptions(raw: unknown): ReconcileOptions {
    if (!isPlainObject(raw)) {
        throw new ExchangeError('invalid_message', 'reconcile options must be an object');
    }
    const allowed = ['table_id', 'sheet_id', 'header_row', 'key_column', 'mode', 'column_mapping', 'missing_row_policy'];
    const unknown = Object.keys(raw).filter(k => !allowed.includes(k));
    if (unknown.length > 0) {
        throw new ExchangeError('invalid_message', `unknown reconcile options: ${unknown.join(', ')}`);
    }
    if (typeof raw.table_id !== 'string' || raw.table_id === '' || raw.table_id.length > 255) {
        throw new ExchangeError('invalid_message', 'reconcile.table_id must be a non-empty string');
    }
    if (typeof raw.key_column !== 'string' || raw.key_column === '' || raw.key_column.length > 255) {
        throw new ExchangeError('invalid_message', 'reconcile.key_column must be a non-empty string');
    }
    if (raw.mode !== 'preview' && raw.mode !== 'apply') {
        throw new ExchangeError('invalid_message', 'reconcile.mode must be preview or apply');
    }
    if (raw.sheet_id !== undefined && (typeof raw.sheet_id !== 'string' || raw.sheet_id === '' || raw.sheet_id.length > 255)) {
        throw new ExchangeError('invalid_message', 'reconcile.sheet_id must be a non-empty string');
    }
    if (raw.header_row !== undefined && (typeof raw.header_row !== 'number' || !Number.isSafeInteger(raw.header_row) || raw.header_row < 1)) {
        throw new ExchangeError('invalid_message', 'reconcile.header_row must be a positive integer');
    }
    let columnMapping: Record<string, string> | undefined;
    if (raw.column_mapping !== undefined) {
        if (!isPlainObject(raw.column_mapping)) {
            throw new ExchangeError('invalid_message', 'reconcile.column_mapping must be an object');
        }
        columnMapping = {};
        for (const [k, v] of Object.entries(raw.column_mapping)) {
            if (k === '' || typeof v !== 'string' || v === '') {
                throw new ExchangeError('invalid_message', 'reconcile.column_mapping must map non-empty strings');
            }
            columnMapping[k] = v;
        }
    }
    if (raw.missing_row_policy !== undefined && raw.missing_row_policy !== 'keep_missing' && raw.missing_row_policy !== 'drop_missing') {
        throw new ExchangeError('invalid_message', 'reconcile.missing_row_policy must be keep_missing or drop_missing');
    }

    return {
        table_id: raw.table_id,
        ...(typeof raw.sheet_id === 'string' ? {sheet_id: raw.sheet_id} : {}),
        ...(typeof raw.header_row === 'number' ? {header_row: raw.header_row} : {}),
        key_column: raw.key_column,
        mode: raw.mode,
        ...(columnMapping !== undefined ? {column_mapping: columnMapping} : {}),
        ...(raw.missing_row_policy !== undefined ? {missing_row_policy: raw.missing_row_policy} : {}),
    };
}

function normalizeHeader(value: string): string {
    return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function cellTextValue(cell: unknown): string {
    if (!isPlainObject(cell)) return '';
    const v = cell.v;
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    return '';
}

// Business keys deliberately keep case, inner whitespace and leading zeros.
// A number already rounded by an application cannot recover the original identifier.
function businessKey(cell: unknown): string | null {
    if (!isPlainObject(cell)) return '';
    if (cell.f || cell.t === 3) return null;
    if (typeof cell.v === 'string') return cell.v.trim();
    if (typeof cell.v === 'number' && Number.isSafeInteger(cell.v) && Math.abs(cell.v) < 1e15) return String(cell.v);
    return cell.v == null ? '' : null;
}

function sameInput(left: unknown, right: unknown): boolean {
    const a: JsonObject = isPlainObject(left) ? left : {};
    const b: JsonObject = isPlainObject(right) ? right : {};
    return a.t === b.t && a.f === b.f && a.v === b.v;
}

function sheetCellData(workbook: WorkbookV2, sheetId: string): Record<string, Record<string, unknown>> {
    const sheets = isPlainObject(workbook.native.sheets) ? (workbook.native.sheets as Record<string, unknown>) : {};
    const sheet = sheets[sheetId];
    if (!isPlainObject(sheet)) {
        throw new ExchangeError('unknown_target', `Sheet ${sheetId} not found`);
    }
    return isPlainObject(sheet.cellData) ? (sheet.cellData as Record<string, Record<string, unknown>>) : {};
}

function deterministicAddedRowId(tableId: string, key: string, taken: Set<string>): string {
    let suffix = 0;
    while (true) {
        const seed = suffix === 0 ? `${tableId}\0${key}` : `${tableId}\0${key}\0${suffix}`;
        const candidate = `row_${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;
        if (!taken.has(candidate)) {
            taken.add(candidate);
            return candidate;
        }
        suffix++;
    }
}

function ensureColumnId(base: string, taken: Set<string>): string {
    const cleaned = base !== '' ? base : 'col';
    let candidate = cleaned;
    let i = 2;
    while (taken.has(candidate)) {
        candidate = `${cleaned}_${i++}`;
    }
    taken.add(candidate);
    return candidate;
}

export function reconcileImportedWorkbook(
    imported: ImportResult,
    options: JsonObject,
    csvRows?: {raw: string; quoted: boolean}[][],
): ImportResult {
    const reconcile = parseReconcileOptions(options.reconcile);
    const rawExisting = options.existing_workbook;
    if (!isPlainObject(rawExisting) || rawExisting.format_version !== 2 || !isPlainObject(rawExisting.native) || !Array.isArray(rawExisting.tables)) {
        throw new ExchangeError('unknown_target', 'Valid existing_workbook snapshot is required for reconciliation');
    }
    const existingWorkbook = rawExisting as unknown as WorkbookV2;
    const existingTable = existingWorkbook.tables.find(t => t.table_id === reconcile.table_id);
    if (!existingTable) {
        throw new ExchangeError('unknown_target', `Table ${reconcile.table_id} does not exist in target workbook`, {
            table_id: reconcile.table_id,
        });
    }

    const importedWorkbook: WorkbookV2 = structuredClone(imported.workbook);
    const importedOrder = Array.isArray(importedWorkbook.native.sheetOrder)
        ? importedWorkbook.native.sheetOrder.filter((id): id is string => typeof id === 'string')
        : [];
    const importedSheets = isPlainObject(importedWorkbook.native.sheets)
        ? (importedWorkbook.native.sheets as Record<string, JsonObject>)
        : {};

    let targetSheetId: string;
    if (reconcile.sheet_id !== undefined) {
        if (!importedSheets[reconcile.sheet_id]) {
            throw new ExchangeError('unknown_target', `Imported workbook does not contain sheet ${reconcile.sheet_id}`, {
                sheet_id: reconcile.sheet_id,
            });
        }
        targetSheetId = reconcile.sheet_id;
    } else if (importedSheets[existingTable.sheet_id]) {
        targetSheetId = existingTable.sheet_id;
    } else if (importedOrder.length === 1) {
        const sourceId = importedOrder[0];
        targetSheetId = existingTable.sheet_id;
        if (sourceId !== targetSheetId) {
            const movedSheet = importedSheets[sourceId];
            delete importedSheets[sourceId];
            movedSheet.id = targetSheetId;
            importedSheets[targetSheetId] = movedSheet;
            importedWorkbook.native.sheetOrder = [targetSheetId];
            for (const summary of imported.report.sheets) {
                if (summary.sheet_id === sourceId) {
                    summary.sheet_id = targetSheetId;
                }
            }
            for (const t of importedWorkbook.tables) {
                if (t.sheet_id === sourceId) {
                    t.sheet_id = targetSheetId;
                }
            }
        }
    } else {
        throw new ExchangeError('unknown_target', `Imported workbook does not contain sheet ${existingTable.sheet_id}`, {
            sheet_id: existingTable.sheet_id,
        });
    }

    const headerRow = reconcile.header_row ?? existingTable.header_row;
    const existingCells = sheetCellData(existingWorkbook, existingTable.sheet_id);
    const existingHeaderCells = existingCells[String(existingTable.header_row - 1)] ?? {};

    // Locate the key column in existingTable.
    let existingKeyCol: TableColumnBinding | undefined = existingTable.columns.find(c => c.column_id === reconcile.key_column);
    if (!existingKeyCol) {
        const keyNorm = normalizeHeader(reconcile.key_column);
        existingKeyCol = existingTable.columns.find(c => {
            const hText = cellTextValue(existingHeaderCells[String(c.column - 1)]);
            return c.column_id.toLowerCase() === reconcile.key_column.toLowerCase()
                || (hText !== '' && (hText === reconcile.key_column || (keyNorm !== '' && normalizeHeader(hText) === keyNorm)));
        });
    }
    if (!existingKeyCol) {
        throw new ExchangeError('unknown_target', `Key column ${reconcile.key_column} not found in existing table ${existingTable.table_id}`, {
            table_id: existingTable.table_id,
            key_column: reconcile.key_column,
        });
    }

    // Index existing business keys -> {row_id, row}.
    const existingByKey = new Map<string, {row_id: string; row: number}>();
    const existingDuplicateKeys = new Set<string>();
    const disputed: ReconciliationReport['disputed'] = [];
    const takenRowIds = new Set<string>(existingTable.rows.map(r => r.row_id));
    for (const rowEntry of existingTable.rows) {
        const rowCells = existingCells[String(rowEntry.row - 1)] ?? {};
        const keyVal = businessKey(rowCells[String(existingKeyCol.column - 1)]);
        if (!keyVal) {
            disputed.push({source: 'existing', row: rowEntry.row, reason: keyVal === null ? 'ambiguous_key' : 'missing_key'});
            continue;
        }
        const previous = existingByKey.get(keyVal);
        if (previous) {
            if (!existingDuplicateKeys.has(keyVal)) disputed.push({source: 'existing', row: previous.row, reason: 'duplicate_key', key: keyVal});
            existingDuplicateKeys.add(keyVal);
            disputed.push({source: 'existing', row: rowEntry.row, reason: 'duplicate_key', key: keyVal});
        } else {
            existingByKey.set(keyVal, {row_id: rowEntry.row_id, row: rowEntry.row});
        }
    }

    // Read headers from imported target sheet.
    const targetCells = sheetCellData(importedWorkbook, targetSheetId);
    const importedHeaderMap = targetCells[String(headerRow - 1)] ?? {};
    const headerCols = Object.keys(importedHeaderMap).map(k => Number(k) + 1).filter(n => Number.isSafeInteger(n) && n >= 1).sort((a, b) => a - b);
    const headerByExact = new Map<string, number>();
    const headerByNorm = new Map<string, number>();
    const colHeaderText = new Map<number, string>();
    const ambiguousColumns = new Set<string>();
    for (const col of headerCols) {
        const text = cellTextValue(importedHeaderMap[String(col - 1)]);
        if (text === '') continue;
        colHeaderText.set(col, text);
        const norm = normalizeHeader(text);
        if (headerByExact.has(text) || (norm !== '' && headerByNorm.has(norm))) ambiguousColumns.add(text);
        headerByExact.set(text, col);
        if (norm !== '') headerByNorm.set(norm, col);
    }

    // Map existing columns -> imported column index (1-based).
    const mappedExistingCols = new Map<string, number>();
    const mapping = reconcile.column_mapping ?? {};
    for (const exCol of existingTable.columns) {
        let matchedCol: number | undefined;
        // 1. column_mapping can specify { importedHeader: existingColumnId } or { existingColumnId: importedHeader }
        for (const [k, v] of Object.entries(mapping)) {
            if (v === exCol.column_id) {
                matchedCol = headerByExact.get(k) ?? headerByNorm.get(normalizeHeader(k));
                if (matchedCol !== undefined) break;
            }
        }
        if (matchedCol === undefined && typeof mapping[exCol.column_id] === 'string') {
            const targetName = mapping[exCol.column_id];
            matchedCol = headerByExact.get(targetName) ?? headerByNorm.get(normalizeHeader(targetName));
        }
        // 2. Direct header match against column_id or existing workbook's header cell text
        if (matchedCol === undefined) {
            const exHeader = cellTextValue(existingHeaderCells[String(exCol.column - 1)]);
            matchedCol = headerByExact.get(exCol.column_id)
                ?? (exHeader !== '' ? headerByExact.get(exHeader) : undefined)
                ?? headerByNorm.get(normalizeHeader(exCol.column_id))
                ?? (exHeader !== '' ? headerByNorm.get(normalizeHeader(exHeader)) : undefined);
        }
        if (matchedCol !== undefined) {
            mappedExistingCols.set(exCol.column_id, matchedCol);
        }
    }

    const importedKeyCol = mappedExistingCols.get(existingKeyCol.column_id)
        ?? headerByExact.get(reconcile.key_column)
        ?? headerByNorm.get(normalizeHeader(reconcile.key_column));
    if (importedKeyCol === undefined) {
        throw new ExchangeError('unknown_target', `Key column ${reconcile.key_column} not found in imported header row ${headerRow}`, {
            table_id: reconcile.table_id,
            key_column: reconcile.key_column,
            header_row: headerRow,
        });
    }
    if (!mappedExistingCols.has(existingKeyCol.column_id)) {
        mappedExistingCols.set(existingKeyCol.column_id, importedKeyCol);
    }

    const usedDestinations = new Set<number>();
    for (const column of existingTable.columns) {
        const destination = mappedExistingCols.get(column.column_id);
        if (destination === undefined || usedDestinations.has(destination)) ambiguousColumns.add(column.column_id);
        else usedDestinations.add(destination);
    }

    // Scan imported data rows strictly after header_row.
    const rowNumbers = Object.keys(targetCells)
        .map(k => Number(k) + 1)
        .filter(rowNo => {
            if (!Number.isSafeInteger(rowNo) || rowNo <= headerRow) return false;
            const cells = targetCells[String(rowNo - 1)];
            if (!isPlainObject(cells)) return false;
            return Object.values(cells).some(cell => isPlainObject(cell) && (cell.v != null || cell.f));
        })
        .sort((a, b) => a - b);

    function incomingKey(rowNo: number): string | null {
        const cell = targetCells[String(rowNo - 1)]?.[String(importedKeyCol! - 1)];
        const source = csvRows?.[rowNo - 1]?.[importedKeyCol! - 1];
        // Inspect the CSV token before relying on its (possibly rounded) Number.
        if (source && !source.quoted && isPlainObject(cell) && typeof cell.v === 'number'
            && !/^-?(?:0|[1-9]\d{0,14})$/.test(source.raw)) return null;
        return businessKey(cell);
    }

    const matched: ReconciliationMatchedRow[] = [];
    const added: ReconciliationAddedRow[] = [];
    const missing: ReconciliationMissingRow[] = [];
    const duplicateKeys = new Set<string>(existingDuplicateKeys);
    const missingKeys: number[] = [];
    const seenImportKeys = new Set<string>();
    const changed: ReconciliationReport['changed'] = [];
    const unchanged: string[] = [];
    const matchedKeys = new Set<string>();
    const reconciledRows: TableRowBinding[] = [];

    for (const rowNo of rowNumbers) {
        const keyVal = incomingKey(rowNo);
        if (!keyVal) {
            if (keyVal === '') missingKeys.push(rowNo);
            disputed.push({source: 'import', row: rowNo, reason: keyVal === null ? 'ambiguous_key' : 'missing_key'});
            continue;
        }
        if (seenImportKeys.has(keyVal)) duplicateKeys.add(keyVal);
        seenImportKeys.add(keyVal);
    }

    const extraCols = headerCols.filter(col => !usedDestinations.has(col));
    for (const rowNo of rowNumbers) {
        const rowCells = targetCells[String(rowNo - 1)] ?? {};
        const keyVal = incomingKey(rowNo);
        if (!keyVal) continue;
        if (duplicateKeys.has(keyVal)) {
            disputed.push({source: 'import', row: rowNo, reason: 'duplicate_key', key: keyVal});
            continue;
        }
        const existing = existingByKey.get(keyVal);
        if (existing) {
            matchedKeys.add(keyVal);
            const before = existingCells[String(existing.row - 1)] ?? {};
            const columns = existingTable.columns.filter(col => {
                const dest = mappedExistingCols.get(col.column_id);
                return dest === undefined || !sameInput(before[String(col.column - 1)], rowCells[String(dest - 1)]);
            }).map(col => col.column_id);
            for (const col of extraCols) {
                if (rowCells[String(col - 1)] !== undefined) columns.push(colHeaderText.get(col) ?? String(col));
            }
            if (columns.length) changed.push({key: keyVal, columns});
            else unchanged.push(keyVal);
            matched.push({key: keyVal, row_id: existing.row_id, old_row: existing.row, new_row: rowNo});
            reconciledRows.push({row_id: existing.row_id, row: rowNo});
        } else {
            const newRowId = deterministicAddedRowId(reconcile.table_id, keyVal, takenRowIds);
            added.push({key: keyVal, row_id: newRowId, new_row: rowNo});
            reconciledRows.push({row_id: newRowId, row: rowNo});
        }
    }

    let nextAppendRow = Object.keys(targetCells).reduce((max, row) => Math.max(max, Number(row) + 1), headerRow) + 1;
    for (const rowEntry of existingTable.rows) {
        const rowCells = existingCells[String(rowEntry.row - 1)] ?? {};
        const keyVal = businessKey(rowCells[String(existingKeyCol.column - 1)]);
        if (!keyVal || matchedKeys.has(keyVal) || duplicateKeys.has(keyVal)) continue;
        missing.push({key: keyVal, row_id: rowEntry.row_id, old_row: rowEntry.row});
        if (reconcile.missing_row_policy === 'keep_missing') {
            const newRowNo = nextAppendRow++;
            const targetSheet = importedSheets[targetSheetId];
            const currentRowCount = typeof targetSheet.rowCount === 'number' ? targetSheet.rowCount : 100;
            if (newRowNo > currentRowCount) targetSheet.rowCount = newRowNo + 10;
            const copiedRow: Record<string, unknown> = {};
            for (const exCol of existingTable.columns) {
                const destCol = mappedExistingCols.get(exCol.column_id);
                const origCell = rowCells[String(exCol.column - 1)];
                if (destCol !== undefined && origCell !== undefined) {
                    if (isPlainObject(origCell) && origCell.f) {
                        disputed.push({source: 'existing', row: rowEntry.row, reason: 'cannot_move_formula', key: keyVal});
                        break;
                    }
                    const copied = structuredClone(origCell);
                    if (isPlainObject(copied) && typeof copied.s === 'string' && isPlainObject(existingWorkbook.native.styles)) {
                        const style = existingWorkbook.native.styles[copied.s];
                        if (isPlainObject(style)) {
                            const styles: JsonObject[string] = importedWorkbook.native.styles ??= {};
                            if (isPlainObject(styles)) {
                                copied.s = `st_${sha256Canonical(style).slice(0, 12)}`;
                                styles[String(copied.s)] = structuredClone(style);
                            }
                        }
                    }
                    copiedRow[String(destCol - 1)] = copied;
                }
            }
            if (Object.keys(copiedRow).length > 0) {
                targetCells[String(newRowNo - 1)] = copiedRow;
            }
            reconciledRows.push({row_id: rowEntry.row_id, row: newRowNo});
        }
    }

    const sortedDuplicates = [...duplicateKeys].sort();
    const requiresMissingPolicy = missing.length > 0 && reconcile.missing_row_policy === undefined;
    const canApply = disputed.length === 0 && ambiguousColumns.size === 0 && !requiresMissingPolicy;

    // Build reconciled column bindings.
    const reconciledColumns: TableColumnBinding[] = [];
    const usedColNums = new Set<number>();
    const usedColIds = new Set<string>();
    for (const exCol of existingTable.columns) {
        const impCol = mappedExistingCols.get(exCol.column_id);
        if (impCol !== undefined && !usedColNums.has(impCol)) {
            reconciledColumns.push({column_id: exCol.column_id, column: impCol});
            usedColNums.add(impCol);
            usedColIds.add(exCol.column_id);
        }
    }
    for (const impCol of headerCols) {
        if (usedColNums.has(impCol)) continue;
        const header = colHeaderText.get(impCol) ?? '';
        const colId = ensureColumnId(normalizeHeader(header) || `col_${impCol}`, usedColIds);
        reconciledColumns.push({column_id: colId, column: impCol});
        usedColNums.add(impCol);
    }
    reconciledColumns.sort((a, b) => a.column - b.column);

    const updatedTable: TableBinding = {
        table_id: existingTable.table_id,
        sheet_id: targetSheetId,
        header_row: headerRow,
        columns: reconciledColumns,
        rows: reconciledRows,
    };

    // Only the reviewed table has a proven identity mapping. A coincident A1
    // address in the replacement file cannot preserve other semantic links.
    const mergedTables = [
        ...importedWorkbook.tables.filter(t => t.table_id !== existingTable.table_id),
        updatedTable,
    ].sort((a, b) => a.table_id.localeCompare(b.table_id));
    importedWorkbook.tables = mergedTables;

    const reconciliation: ReconciliationReport = {
        table_id: existingTable.table_id,
        sheet_id: targetSheetId,
        key_column: reconcile.key_column,
        mode: reconcile.mode,
        matched,
        changed,
        unchanged,
        disputed,
        ambiguous_columns: [...ambiguousColumns].sort(),
        requires_missing_policy: requiresMissingPolicy,
        added,
        missing,
        duplicate_keys: sortedDuplicates,
        missing_keys: missingKeys,
        can_apply: canApply,
    };

    const outputSha = sha256Canonical(importedWorkbook);
    const report = {
        ...imported.report,
        output_sha256: outputSha,
        reconciliation,
        editable_published: reconcile.mode === 'apply' && canApply,
    };

    if (reconcile.mode === 'apply' && !canApply) {
        throw new ExchangeError('reconciliation_blocked', 'Review ambiguous keys, column mapping and missing-row policy before importing', {
            reason: 'reconciliation_blocked',
            report: report as unknown as JsonObject,
        });
    }

    return {
        workbook: importedWorkbook,
        report,
    };
}
