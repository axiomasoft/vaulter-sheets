/**
 * Portable exchange capability and byte-container ports.
 * Calculation portability, XLSX import, and XLSX export are three separate capabilities.
 * Zero Node.js imports.
 */
import {WireError} from '../wire-error.ts';

export type ExchangeFormat = 'csv' | 'xlsx';

export interface PortableExchangeCapabilities {
    calculate: boolean;
    importCsv: boolean;
    exportCsv: boolean;
    importXlsx: boolean;
    exportXlsx: boolean;
}

export interface ZipPartReader {
    listParts(): Promise<string[]>;
    readPart(name: string, maxBytes: number): Promise<Uint8Array>;
}

export interface ExchangeBytePort {
    decodeCsv?(bytes: Uint8Array): Promise<unknown>;
    encodeCsv?(workbook: unknown): Promise<Uint8Array>;
    importXlsx?(reader: ZipPartReader): Promise<unknown>;
    exportXlsx?(workbook: unknown): Promise<Uint8Array>;
}

export type ExchangeOperationKind = 'import_csv' | 'export_csv' | 'import_xlsx' | 'export_xlsx';

export function resolveExchangeCapabilities(port?: ExchangeBytePort): PortableExchangeCapabilities {
    return {
        calculate: true,
        importCsv: typeof port?.decodeCsv === 'function',
        exportCsv: typeof port?.encodeCsv === 'function',
        importXlsx: typeof port?.importXlsx === 'function',
        exportXlsx: typeof port?.exportXlsx === 'function',
    };
}

/**
 * Throws `WireError('unsupported_content', ...)` before touching any file
 * when the requested exchange operation is not available in the current host profile.
 */
export function assertExchangeCapability(
    capabilities: PortableExchangeCapabilities,
    operation: ExchangeOperationKind,
): void {
    const allowed =
        (operation === 'import_csv' && capabilities.importCsv) ||
        (operation === 'export_csv' && capabilities.exportCsv) ||
        (operation === 'import_xlsx' && capabilities.importXlsx) ||
        (operation === 'export_xlsx' && capabilities.exportXlsx);
    if (!allowed) {
        throw new WireError(
            'unsupported_content',
            `exchange operation ${operation} is unavailable in this host profile`,
            {reason: 'capability_unavailable', operation},
        );
    }
}
