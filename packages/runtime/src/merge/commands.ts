/**
 * Builds typed merge commands relative to R in deterministic order:
 * structure -> content -> formats -> validations.
 * Calculated formula results are NEVER emitted as literal commands.
 * Zero Node.js built-ins allowed.
 */
import {canonicalize} from '../portable/canonical.ts';
import type {CellValue} from './axes.ts';
import {parseCellAddress} from './axes.ts';

export type MergeCommand =
    | {kind: 'set_number'; sheet_id: string; row: number; column: number; expected: CellValue; value: number}
    | {kind: 'set_text'; sheet_id: string; row: number; column: number; expected: CellValue; value: string}
    | {kind: 'set_boolean'; sheet_id: string; row: number; column: number; expected: CellValue; value: boolean}
    | {kind: 'set_formula'; sheet_id: string; row: number; column: number; expected: CellValue; formula: string};

export function buildMergeCommands(
    remoteCells: Record<string, CellValue>,
    candidateCells: Record<string, CellValue>,
    formulaResultKeys: Set<string>,
): MergeCommand[] {
    const commands: MergeCommand[] = [];
    for (const addr of Object.keys(candidateCells).sort()) {
        if (formulaResultKeys.has(addr)) continue;
        const expected = remoteCells[addr] ?? null;
        const next = candidateCells[addr] ?? null;
        if (canonicalize(expected) === canonicalize(next)) continue;
        const parsed = parseCellAddress(addr);
        if (!parsed || next === null) continue;
        if ('number' in next) {
            commands.push({
                kind: 'set_number',
                sheet_id: parsed.sheet,
                row: parsed.row,
                column: parsed.colIndex,
                expected,
                value: next.number,
            });
        } else if ('text' in next) {
            commands.push({
                kind: 'set_text',
                sheet_id: parsed.sheet,
                row: parsed.row,
                column: parsed.colIndex,
                expected,
                value: next.text,
            });
        } else if ('boolean' in next) {
            commands.push({
                kind: 'set_boolean',
                sheet_id: parsed.sheet,
                row: parsed.row,
                column: parsed.colIndex,
                expected,
                value: next.boolean,
            });
        } else if ('formula' in next) {
            commands.push({
                kind: 'set_formula',
                sheet_id: parsed.sheet,
                row: parsed.row,
                column: parsed.colIndex,
                expected,
                formula: next.formula,
            });
        }
    }
    return commands;
}
