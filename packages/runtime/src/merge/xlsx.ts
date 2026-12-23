/**
 * Portable XLSX 3-way merge planner for MG04 (§6).
 * Only supports `layout: 'simple'` with numeric literals; never invents structure IDs.
 * Zero Node.js built-ins allowed.
 */
import {canonicalize} from '../portable/canonical.ts';
import type {CellValue} from './axes.ts';

export interface XlsxMergeInput {
    baseCells: Record<string, CellValue>;
    localCells: Record<string, CellValue>;
    remoteCells: Record<string, CellValue>;
    baseLayout?: string;
    localLayout?: string;
    remoteLayout?: string;
    touchedParts?: string[];
}

export interface XlsxMergeConflict {
    code: string;
    location: string;
}

export interface XlsxMergeResult {
    decision: 'merge' | 'noop' | 'conflict' | 'copy' | 'blocked';
    reason?: string;
    candidate?: {
        format: 'xlsx';
        cells: Record<string, CellValue>;
        touched: string[];
    };
    conflicts: XlsxMergeConflict[];
    losses: string[];
    review?: string[];
}

function valuesEqual(a: CellValue | undefined, b: CellValue | undefined): boolean {
    return canonicalize(a ?? null) === canonicalize(b ?? null);
}

export function planXlsxMerge(input: XlsxMergeInput): XlsxMergeResult {
    const layout = input.remoteLayout ?? input.localLayout ?? input.baseLayout ?? 'simple';
    if (layout === 'row-moved') {
        return {
            decision: 'copy',
            reason: 'xlsx_structure_unknown',
            conflicts: [],
            losses: [],
        };
    }
    if (layout !== 'simple') {
        return {
            decision: 'copy',
            reason: 'xlsx_unsupported',
            conflicts: [],
            losses: [],
        };
    }

    const keys = new Set([
        ...Object.keys(input.baseCells),
        ...Object.keys(input.localCells),
        ...Object.keys(input.remoteCells),
    ]);

    const merged: Record<string, CellValue> = {};
    const conflicts: XlsxMergeConflict[] = [];
    let changedFromRemote = false;

    for (const key of [...keys].sort()) {
        const b = input.baseCells[key];
        const l = input.localCells[key];
        const r = input.remoteCells[key];

        if (valuesEqual(l, r)) {
            if (r !== undefined) merged[key] = r;
        } else if (valuesEqual(l, b)) {
            if (r !== undefined) merged[key] = r;
        } else if (valuesEqual(r, b)) {
            if (l !== undefined) {
                merged[key] = l;
                changedFromRemote = true;
            }
        } else {
            conflicts.push({code: 'divergent_content', location: key});
        }
    }

    if (conflicts.length > 0) {
        return {
            decision: 'conflict',
            conflicts,
            losses: [],
        };
    }

    if (!changedFromRemote) {
        return {
            decision: 'noop',
            reason: 'already_equal',
            conflicts: [],
            losses: [],
        };
    }

    return {
        decision: 'merge',
        candidate: {
            format: 'xlsx',
            cells: merged,
            touched: input.touchedParts ?? ['xl/worksheets/sheet1.xml'],
        },
        conflicts: [],
        losses: [],
        review: ['external_coordinates'],
    };
}
