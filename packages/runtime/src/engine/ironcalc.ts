import {createRequire} from 'node:module';
import {ERROR_TYPE_SET, type ErrorType} from '@univerjs/engine-formula';
import {toA1} from '../coordinates.ts';
import {WireError, type JsonObject, type WorkbookV2} from '../protocol.ts';

export interface IronCalcDiscrepancy {
    sheet_id: string;
    a1: string;
    formula: string;
    univer_value: number | string | boolean | null;
    ironcalc_value: string;
    reason: 'value_mismatch' | 'error_mismatch';
}

export interface IronCalcVerificationResult {
    engine: '@ironcalc/nodejs';
    checked_formulas: number;
    matched: number;
    mismatched: number;
    skipped_unsupported: number;
    discrepancies: IronCalcDiscrepancy[];
}

type Scalar = number | string | boolean | null;

// IronCalc stays optional. The model API and ErrorValue enum are from @ironcalc/nodejs 0.9.1.
const ERROR_VALUE = 16;

interface IronCalcModel {
    renameSheet(sheet: number, name: string): void;
    newDefinedName(name: string, scope: number | null, formula: string): void;
    addSheet(name: string): void;
    updateCellWithFormula(sheet: number, row: number, column: number, value: string): void;
    updateCellWithText(sheet: number, row: number, column: number, value: string): void;
    updateCellWithBool(sheet: number, row: number, column: number, value: boolean): void;
    updateCellWithNumber(sheet: number, row: number, column: number, value: number): void;
    getCellValue(sheet: number, row: number, column: number): Scalar;
    getCellType(sheet: number, row: number, column: number): number;
    evaluate(): void;
    getFormattedCellValue(sheet: number, row: number, column: number): string;
}

interface IronCalcModule {
    Model: new (name: string, locale: string, tz: string) => IronCalcModel;
}

function loadIronCalc(): IronCalcModule {
    const require = createRequire(import.meta.url);
    return require('@ironcalc/nodejs') as IronCalcModule;
}

function valuesMatch(left: Scalar, right: Scalar, tolerance: number): boolean {
    if (typeof left !== 'number' || typeof right !== 'number') return left === right;
    return Math.abs(left - right) <= tolerance * Math.max(1, Math.abs(left), Math.abs(right));
}

function defineNames(model: IronCalcModel, workbook: WorkbookV2, sheetOrder: string[]): void {
    const resources = workbook.native.resources;
    if (!Array.isArray(resources)) return;
    for (const resource of resources) {
        if (!resource || typeof resource !== 'object' || Array.isArray(resource)
            || resource.name !== 'SHEET_DEFINED_NAME_PLUGIN' || typeof resource.data !== 'string') continue;
        if (resource.data.trim() === '') continue;
        let names: unknown;
        try {
            names = JSON.parse(resource.data);
        } catch {
            throw new WireError('unsupported_content', 'Malformed defined names in the workbook');
        }
        if (!names || typeof names !== 'object') continue;
        for (const entry of Object.values(names) as JsonObject[]) {
            if (!entry || typeof entry.name !== 'string' || typeof entry.formulaOrRefString !== 'string') continue;
            const scope = typeof entry.localSheetId === 'string' && entry.localSheetId !== 'AllDefaultWorkbook'
                ? sheetOrder.indexOf(entry.localSheetId) : null;
            if (scope === -1) continue;
            // Keep the initial profile to absolute A1 names. Other definitions remain
            // unresolved so a reference to them is reported as unsupported.
            const reference = entry.formulaOrRefString.replace(/^=/, '');
            if (!/^(?:'(?:[^']|'')+'|[^'!\[\]():,\s]+)!\$[A-Z]+\$[1-9]\d*(?::\$[A-Z]+\$[1-9]\d*)?$/i.test(reference)) continue;
            try {
                model.newDefinedName(entry.name, scope, reference);
            } catch {
                // A legal Univer name may be reserved in IronCalc. Do not invent a value.
                continue;
            }
        }
    }
}

export async function verifyWorkbookWithIronCalc(
    workbook: WorkbookV2,
    options: {tolerance?: number} = {},
): Promise<IronCalcVerificationResult> {
    const tolerance = options.tolerance ?? 1e-9;
    const {Model} = loadIronCalc();
    const sheetOrder = Array.isArray(workbook.native.sheetOrder) ? workbook.native.sheetOrder as string[] : [];
    const sheets = (workbook.native.sheets && typeof workbook.native.sheets === 'object' && !Array.isArray(workbook.native.sheets))
        ? workbook.native.sheets as Record<string, JsonObject>
        : {};

    const firstSheetId = sheetOrder[0];
    const firstSheetName = firstSheetId && typeof sheets[firstSheetId]?.name === 'string'
        ? String(sheets[firstSheetId].name)
        : 'Sheet1';
    const model = new Model('Vaulter', 'en', 'UTC');
    if (firstSheetName !== 'Sheet1') model.renameSheet(0, firstSheetName);

    for (let i = 1; i < sheetOrder.length; i++) {
        const sid = sheetOrder[i];
        const sname = typeof sheets[sid]?.name === 'string' ? String(sheets[sid].name) : `Sheet${i + 1}`;
        model.addSheet(sname);
    }

    defineNames(model, workbook, sheetOrder);
    const formulaCells: {sheetIdx: number; sheetId: string; row: number; col: number; formula: string; univerVal: Scalar; error: boolean}[] = [];

    for (let sheetIdx = 0; sheetIdx < sheetOrder.length; sheetIdx++) {
        const sheetId = sheetOrder[sheetIdx];
        const sheet = sheets[sheetId];
        if (!sheet || typeof sheet.cellData !== 'object' || sheet.cellData === null || Array.isArray(sheet.cellData)) continue;
        const cellData = sheet.cellData as Record<string, Record<string, JsonObject>>;
        for (const [rKey, rowObj] of Object.entries(cellData)) {
            const row = Number(rKey);
            if (!Number.isSafeInteger(row) || row < 0 || !rowObj || typeof rowObj !== 'object') continue;
            for (const [cKey, cell] of Object.entries(rowObj)) {
                const col = Number(cKey);
                if (!Number.isSafeInteger(col) || col < 0 || !cell || typeof cell !== 'object') continue;
                const formula = typeof cell.f === 'string' && cell.f.startsWith('=') ? cell.f : null;
                if (formula) {
                    model.updateCellWithFormula(sheetIdx, row + 1, col + 1, formula);
                    const rawV = cell.v;
                    const univerVal = rawV === undefined || rawV === null
                        ? null
                        : cell.t === 3
                            ? Boolean(rawV)
                            : (rawV as number | string | boolean);
                    const error = cell.t !== 4 && typeof univerVal === 'string' && ERROR_TYPE_SET.has(univerVal as ErrorType);
                    formulaCells.push({sheetIdx, sheetId, row, col, formula, univerVal, error});
                } else if (cell.v !== undefined && cell.v !== null) {
                    if (cell.t === 3 || typeof cell.v === 'boolean') {
                        model.updateCellWithBool(sheetIdx, row + 1, col + 1, cell.v === 1 || cell.v === true);
                    } else if (typeof cell.v === 'number' && cell.t !== 1 && cell.t !== 4) {
                        model.updateCellWithNumber(sheetIdx, row + 1, col + 1, cell.v);
                    } else {
                        model.updateCellWithText(sheetIdx, row + 1, col + 1, String(cell.v));
                    }
                }
            }
        }
    }

    model.evaluate();

    let matched = 0;
    let mismatched = 0;
    let skippedUnsupported = 0;
    const discrepancies: IronCalcDiscrepancy[] = [];

    for (const item of formulaCells) {
        const coords = [item.sheetIdx, item.row + 1, item.col + 1] as const;
        const isError = model.getCellType(...coords) === ERROR_VALUE;
        const icVal = isError ? model.getFormattedCellValue(...coords) : model.getCellValue(...coords);
        if (isError && icVal === '#NAME?' && item.error && item.univerVal === '#NAME?') {
            skippedUnsupported++;
            continue;
        }
        if (item.error === isError && valuesMatch(item.univerVal, icVal, tolerance)) {
            matched++;
        } else {
            mismatched++;
            discrepancies.push({
                sheet_id: item.sheetId,
                a1: toA1({row: item.row + 1, column: item.col + 1}),
                formula: item.formula,
                univer_value: item.univerVal,
                ironcalc_value: String(icVal ?? ''),
                reason: isError || item.error ? 'error_mismatch' : 'value_mismatch',
            });
        }
    }

    return {
        engine: '@ironcalc/nodejs',
        checked_formulas: formulaCells.length,
        matched,
        mismatched,
        skipped_unsupported: skippedUnsupported,
        discrepancies,
    };
}
