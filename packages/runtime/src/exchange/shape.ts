import type {WorkbookV2} from '../protocol.ts';
import {ExchangeError} from './types.ts';

// Keep in step with Sheets ExchangeShape. Count physical cells, including styles and blanks.
export const MAX_SHEETS = 100;
export const MAX_CELLS = 250_000;

export function assertExchangeShape(workbook: WorkbookV2): void {
    const {sheetOrder, sheets} = workbook.native;
    if (!Array.isArray(sheetOrder) || !sheets || Array.isArray(sheets) || typeof sheets !== 'object') {
        throw new ExchangeError('unsupported_content', 'Missing workbook sheets');
    }
    if (sheetOrder.length > MAX_SHEETS || Object.keys(sheets).length > MAX_SHEETS) {
        throw new ExchangeError('limit_exceeded', 'Workbook sheet limit exceeded');
    }
    let cells = 0;
    for (const sheet of Object.values(sheets)) {
        if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet)) {
            throw new ExchangeError('unsupported_content', 'Invalid sheet');
        }
        const rows = sheet.cellData ?? {};
        if (typeof rows !== 'object' || Array.isArray(rows)) {
            throw new ExchangeError('unsupported_content', 'Invalid cell data');
        }
        for (const row of Object.values(rows)) {
            if (!row || typeof row !== 'object' || Array.isArray(row)) {
                throw new ExchangeError('unsupported_content', 'Invalid cell row');
            }
            cells += Object.keys(row).length;
            if (cells > MAX_CELLS) throw new ExchangeError('limit_exceeded', 'Workbook cell limit exceeded');
        }
    }
}
