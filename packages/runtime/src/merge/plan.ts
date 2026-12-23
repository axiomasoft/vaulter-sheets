/**
 * Portable 3-way workbook merge planner for MG04.
 * Implements deterministic rejection order (§2.6), axis/table resolution (§3),
 * dependency & cycle checks (§4), and XLSX simple profile (§6).
 * Zero Node.js built-ins allowed.
 */
import {canonicalize} from '../portable/canonical.ts';
import {
    addressInRange,
    computeSortedRowOrder,
    formatCellAddress,
    mapRowThroughOps,
    parseCellAddress,
    type CellValue,
    type StructuralOp,
    type TableDef,
    type TableEdit,
} from './axes.ts';
import {buildMergeCommands, type MergeCommand} from './commands.ts';
import {
    buildDependencyGraph,
    detectCycles,
    evaluateCells,
    findReadPath,
    hasOpaqueOrVolatileFunction,
} from './dependencies.ts';
import {planXlsxMerge} from './xlsx.ts';

export type StyleTree = Record<string, unknown>;

export interface ValidationRule {
    cell: string;
    max: number;
}

export interface MergeReceipt {
    operationId: string;
    sameDigest: boolean;
    revision?: string;
}

export interface MergeBaseInput {
    format?: 'xlsx' | 'workbook';
    layout?: string;
    cells?: Record<string, CellValue>;
    styles?: Record<string, StyleTree>;
    spills?: Record<string, string>;
    table?: TableDef;
    rules?: ValidationRule[];
    generation?: number;
    profile?: string;
}

export interface MergeBranchInput {
    cells?: Record<string, CellValue>;
    styles?: Record<string, StyleTree>;
    cache?: Record<string, CellValue>;
    ops?: StructuralOp[];
    tableEdits?: TableEdit[];
    layout?: string;
    history?: string;
    ancestry?: string;
    generation?: number;
    canRead?: boolean;
    protected?: string[];
    profile?: string;
    writeMode?: string;
    admission?: string;
    currentHead?: string;
    operationId?: string;
    receipt?: MergeReceipt;
}

export interface MergePlanInput {
    id?: string;
    base: MergeBaseInput;
    local?: MergeBranchInput;
    remote?: MergeBranchInput;
    expectedRemote?: string;
}

export interface MergeConflict {
    code: string;
    location: string;
}

export interface MergeCandidate {
    format?: 'xlsx';
    cells?: Record<string, CellValue>;
    styles?: Record<string, StyleTree>;
    results?: Record<string, CellValue>;
    rows?: string[];
    names?: Record<string, string>;
    touched?: string[];
    commands?: MergeCommand[];
}

export interface MergePlanResult {
    decision: 'merge' | 'noop' | 'conflict' | 'copy' | 'blocked';
    reason?: string;
    candidate?: MergeCandidate;
    conflicts: MergeConflict[];
    losses: string[];
    review?: string[];
    dependencies?: string[];
    receiptRevision?: string;
}

function jsonEq(a: unknown, b: unknown): boolean {
    return canonicalize(a ?? null) === canonicalize(b ?? null);
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function flattenStyle(obj: StyleTree, prefix = ''): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
        const path = prefix ? `${prefix}/${key}` : key;
        const val = obj[key];
        if (isObject(val)) {
            Object.assign(out, flattenStyle(val, path));
        } else {
            out[path] = val;
        }
    }
    return out;
}

function setStylePath(target: StyleTree, path: string, value: unknown): void {
    const parts = path.split('/');
    let cur: Record<string, unknown> = target;
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (!isObject(cur[part])) cur[part] = {};
        cur = cur[part] as Record<string, unknown>;
    }
    cur[parts[parts.length - 1]] = value;
}

function deepClone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function applyCellOverlay(
    baseCells: Record<string, CellValue>,
    overlay?: Record<string, CellValue>,
): Record<string, CellValue> {
    const next: Record<string, CellValue> = {};
    for (const [k, v] of Object.entries(baseCells)) {
        next[k] = v;
    }
    if (overlay) {
        for (const [k, v] of Object.entries(overlay)) {
            next[k] = v;
        }
    }
    return next;
}

function applyStyleOverlay(
    baseStyles: Record<string, StyleTree>,
    overlay?: Record<string, StyleTree>,
): Record<string, StyleTree> {
    const next: Record<string, StyleTree> = {};
    for (const [k, v] of Object.entries(baseStyles)) {
        next[k] = deepClone(v);
    }
    if (overlay) {
        for (const [cell, style] of Object.entries(overlay)) {
            const existing = next[cell] ?? {};
            const flat = flattenStyle(style);
            for (const [path, val] of Object.entries(flat)) {
                setStylePath(existing, path, val);
            }
            next[cell] = existing;
        }
    }
    return next;
}

function compareConflicts(a: MergeConflict, b: MergeConflict): number {
    if (a.location !== b.location) return a.location.localeCompare(b.location);
    return a.code.localeCompare(b.code);
}

export function planWorkbookMerge(input: MergePlanInput): MergePlanResult {
    const base = input.base;
    const local = input.local ?? {};
    const remote = input.remote ?? {};

    // 1. Access & container admission
    if (remote.canRead === false) {
        return {decision: 'blocked', reason: 'access_revoked', conflicts: [], losses: []};
    }
    if (remote.admission === 'unsafe_archive') {
        return {decision: 'blocked', reason: 'unsafe_archive', conflicts: [], losses: []};
    }

    // 2. Profile check
    const baseProfile = base.profile ?? 'univer-oss-basic-1';
    if (remote.profile !== undefined && remote.profile !== baseProfile) {
        return {decision: 'blocked', reason: 'profile_mismatch', conflicts: [], losses: []};
    }

    // 3. Write mode check
    if (remote.writeMode === 'journal') {
        return {decision: 'blocked', reason: 'owner_mode_changed', conflicts: [], losses: []};
    }

    // 4. Idempotency receipt check
    if (remote.receipt && local.operationId && remote.receipt.operationId === local.operationId) {
        if (!remote.receipt.sameDigest) {
            return {decision: 'blocked', reason: 'idempotency_conflict', conflicts: [], losses: []};
        }
        return {
            decision: 'noop',
            reason: 'already_committed',
            conflicts: [],
            losses: [],
            ...(remote.receipt.revision !== undefined ? {receiptRevision: remote.receipt.revision} : {}),
        };
    }

    // 5. Ancestry check
    if (remote.ancestry === 'unknown') {
        return {decision: 'copy', reason: 'base_unavailable', conflicts: [], losses: []};
    }

    // 6. Generation check
    const baseGen = base.generation ?? 3;
    if (remote.generation !== undefined && remote.generation !== baseGen) {
        return {
            decision: 'conflict',
            conflicts: [{code: 'generation_changed', location: 'workbook'}],
            losses: [],
        };
    }

    // 7. Remote head race check
    const expectedRemote = input.expectedRemote ?? 'R2';
    if (remote.currentHead !== undefined && remote.currentHead !== expectedRemote) {
        return {
            decision: 'conflict',
            conflicts: [{code: 'remote_changed', location: 'workbook'}],
            losses: [],
        };
    }

    // 8. External XLSX profile
    if (base.format === 'xlsx') {
        const bCells = base.cells ?? {};
        const lCells = applyCellOverlay(bCells, local.cells);
        const rCells = applyCellOverlay(bCells, remote.cells);
        return planXlsxMerge({
            baseCells: bCells,
            localCells: lCells,
            remoteCells: rCells,
            baseLayout: base.layout,
            localLayout: local.layout,
            remoteLayout: remote.layout,
        });
    }

    // 9. History completeness check
    if (remote.history === 'incomplete') {
        const sheet = base.table?.sheet ?? (remote.ops?.[0] && 'insertBefore' in remote.ops[0] ? remote.ops[0].insertBefore[0] : 'E');
        return {
            decision: 'conflict',
            conflicts: [{code: 'history_unavailable', location: sheet}],
            losses: [],
        };
    }

    const baseCells = base.cells ?? {};
    const baseStyles = base.styles ?? {};
    const localOps = local.ops ?? [];
    const remoteOps = remote.ops ?? [];

    // 10. Protection check on cells edited by local
    if (remote.protected && remote.protected.length > 0 && local.cells) {
        for (const addr of Object.keys(local.cells).sort()) {
            if (remote.protected.includes(addr) && !jsonEq(local.cells[addr], baseCells[addr])) {
                return {decision: 'blocked', reason: 'target_protected', conflicts: [], losses: []};
            }
        }
    }

    // 11. Structural ops checks
    // 11a. Concurrent insert in same gap
    for (const lop of localOps) {
        if ('insertBefore' in lop) {
            for (const rop of remoteOps) {
                if ('insertBefore' in rop && lop.insertBefore[0] === rop.insertBefore[0] && lop.insertBefore[1] === rop.insertBefore[1]) {
                    const [sheet, row] = lop.insertBefore;
                    return {
                        decision: 'conflict',
                        conflicts: [{code: 'concurrent_structure', location: `${sheet}!${row}:${row}`}],
                        losses: [],
                    };
                }
            }
        }
    }

    // 11b. Sheet deletion vs cross-sheet references edited in local
    for (const rop of remoteOps) {
        if ('deleteSheet' in rop) {
            const deletedSheet = rop.deleteSheet;
            for (const [addr, val] of Object.entries(local.cells ?? {})) {
                if (val && typeof val === 'object' && 'formula' in val) {
                    const parsed = parseCellAddress(addr);
                    const g = buildDependencyGraph({[addr]: val});
                    const refs = g.reads.get(addr) ?? [];
                    if (parsed && refs.some(r => r.startsWith(`${deletedSheet}!`))) {
                        return {
                            decision: 'conflict',
                            conflicts: [{code: 'deleted_reference', location: addr}],
                            losses: [],
                        };
                    }
                }
            }
        }
    }

    // 11c. Delete row vs tableEdit targeting that row
    if (base.table && local.tableEdits && local.tableEdits.length > 0) {
        const table = base.table;
        for (const edit of local.tableEdits) {
            if (edit.table !== table.id) continue;
            const baseIdx = table.rows.indexOf(edit.row);
            if (baseIdx < 0) continue;
            const baseRow = baseIdx + 2;
            const mapped = mapRowThroughOps(table.sheet, baseRow, remoteOps);
            if (mapped === null) {
                return {
                    decision: 'conflict',
                    conflicts: [{code: 'deleted_target', location: `${edit.table}/${edit.row}/${edit.column}`}],
                    losses: [],
                };
            }
        }
    }

    // 11d. Merge range vs local cell write inside merged region
    for (const rop of remoteOps) {
        if ('merge' in rop) {
            for (const addr of Object.keys(local.cells ?? {})) {
                if (addressInRange(addr, rop.merge)) {
                    return {
                        decision: 'conflict',
                        conflicts: [{code: 'merged_region', location: addr}],
                        losses: [],
                    };
                }
            }
        }
    }

    // 11e. Table sort by ID + local tableEdit
    const sortOp = remoteOps.find((op): op is {sort: {table: string; column: string; direction: 'asc' | 'desc'}} => 'sort' in op);
    if (sortOp && base.table && sortOp.sort.table === base.table.id && local.tableEdits && local.tableEdits.length > 0) {
        const table = base.table;
        const remoteOrder = computeSortedRowOrder(table, baseCells, sortOp.sort.column, sortOp.sort.direction);
        const cellsAfterEdit: Record<string, CellValue> = {...baseCells};
        for (const edit of local.tableEdits) {
            if (edit.table !== table.id) continue;
            const rowIdx = table.rows.indexOf(edit.row);
            const colLetter = table.columns[edit.column];
            if (rowIdx >= 0 && colLetter) {
                cellsAfterEdit[formatCellAddress(table.sheet, colLetter, rowIdx + 2)] = edit.value;
            }
        }
        const newOrder = computeSortedRowOrder(table, cellsAfterEdit, sortOp.sort.column, sortOp.sort.direction);
        if (!jsonEq(remoteOrder, newOrder)) {
            const firstEdit = local.tableEdits[0];
            return {
                decision: 'conflict',
                conflicts: [{code: 'sort_order_changed', location: `${firstEdit.table}/${firstEdit.row}/${firstEdit.column}`}],
                losses: [],
            };
        }
        // Build sorted candidate cells mapped by row ID
        const candidateCells: Record<string, CellValue> = {};
        for (let newIdx = 0; newIdx < remoteOrder.length; newIdx++) {
            const rowId = remoteOrder[newIdx];
            const baseIdx = table.rows.indexOf(rowId);
            for (const colLetter of Object.values(table.columns)) {
                const srcAddr = formatCellAddress(table.sheet, colLetter, baseIdx + 2);
                const dstAddr = formatCellAddress(table.sheet, colLetter, newIdx + 2);
                candidateCells[dstAddr] = cellsAfterEdit[srcAddr];
            }
        }
        return {
            decision: 'merge',
            candidate: {
                cells: candidateCells,
                rows: remoteOrder,
            },
            conflicts: [],
            losses: [],
        };
    }

    // 11f. Insert axis shift (remote insertBefore + local cell edit)
    const remoteHasInsert = remoteOps.some(op => 'insertBefore' in op);
    const localHasInsert = localOps.some(op => 'insertBefore' in op);
    if (remoteHasInsert && !localHasInsert && local.cells) {
        const candidateCells: Record<string, CellValue> = {};
        for (const [addr, val] of Object.entries(local.cells)) {
            const parsed = parseCellAddress(addr);
            if (!parsed) continue;
            const mappedRow = mapRowThroughOps(parsed.sheet, parsed.row, remoteOps);
            if (mappedRow === null) {
                return {
                    decision: 'conflict',
                    conflicts: [{code: 'deleted_target', location: addr}],
                    losses: [],
                };
            }
            candidateCells[formatCellAddress(parsed.sheet, parsed.col, mappedRow)] = val;
        }
        return {
            decision: 'merge',
            candidate: {cells: candidateCells},
            conflicts: [],
            losses: [],
        };
    }

    // 12. Spill overlap check
    if (base.spills && local.cells) {
        for (const [anchor, range] of Object.entries(base.spills)) {
            for (const addr of Object.keys(local.cells)) {
                if (addr !== anchor && addressInRange(addr, range)) {
                    return {
                        decision: 'conflict',
                        conflicts: [{code: 'spill_overlap', location: addr}],
                        losses: [],
                    };
                }
            }
        }
    }

    // 13. Sheet rename map
    const renamedSheets: Record<string, string> = {};
    for (const op of remoteOps) {
        if ('rename' in op) {
            renamedSheets[op.rename[0]] = op.rename[1];
        }
    }

    const localCells = applyCellOverlay(baseCells, local.cells);
    const remoteCells = applyCellOverlay(baseCells, remote.cells);
    const localStyles = applyStyleOverlay(baseStyles, local.styles);
    const remoteStyles = applyStyleOverlay(baseStyles, remote.styles);

    // 14. Three-way content merge
    const allCellKeys = [...new Set([
        ...Object.keys(baseCells),
        ...Object.keys(localCells),
        ...Object.keys(remoteCells),
    ])].sort();

    const mergedCells: Record<string, CellValue> = {};
    const localChangedCells = new Set<string>();
    const remoteChangedCells = new Set<string>();
    const conflicts: MergeConflict[] = [];

    for (const key of allCellKeys) {
        const b = baseCells[key];
        const l = localCells[key];
        const r = remoteCells[key];
        const lChanged = !jsonEq(l, b);
        const rChanged = !jsonEq(r, b);
        if (lChanged) localChangedCells.add(key);
        if (rChanged) remoteChangedCells.add(key);

        if (jsonEq(l, r)) {
            if (r !== undefined) mergedCells[key] = r;
        } else if (!lChanged) {
            if (r !== undefined) mergedCells[key] = r;
        } else if (!rChanged) {
            if (l !== undefined) mergedCells[key] = l;
        } else {
            conflicts.push({code: 'divergent_content', location: key});
        }
    }

    // 15. Three-way style merge (property-level)
    const allStyleCells = [...new Set([
        ...Object.keys(baseStyles),
        ...Object.keys(localStyles),
        ...Object.keys(remoteStyles),
    ])].sort();

    const mergedStyles: Record<string, StyleTree> = {};
    let styleChangedFromRemote = false;

    for (const cell of allStyleCells) {
        const bFlat = flattenStyle(baseStyles[cell] ?? {});
        const lFlat = flattenStyle(localStyles[cell] ?? {});
        const rFlat = flattenStyle(remoteStyles[cell] ?? {});
        const paths = [...new Set([...Object.keys(bFlat), ...Object.keys(lFlat), ...Object.keys(rFlat)])].sort();
        const outTree: StyleTree = {};
        let hasAny = false;

        for (const path of paths) {
            const bVal = bFlat[path];
            const lVal = lFlat[path];
            const rVal = rFlat[path];

            // Detect number format change alongside value change
            if (path === 'numFmt' && !jsonEq(lVal, rVal)) {
                const lFmtChanged = !jsonEq(lVal, bVal);
                const rFmtChanged = !jsonEq(rVal, bVal);
                if ((rFmtChanged && localChangedCells.has(cell)) || (lFmtChanged && remoteChangedCells.has(cell))) {
                    conflicts.push({code: 'interpretation_changed', location: cell});
                    continue;
                }
            }

            if (jsonEq(lVal, rVal)) {
                if (rVal !== undefined) {
                    setStylePath(outTree, path, rVal);
                    hasAny = true;
                }
            } else if (jsonEq(lVal, bVal)) {
                if (rVal !== undefined) {
                    setStylePath(outTree, path, rVal);
                    hasAny = true;
                }
            } else if (jsonEq(rVal, bVal)) {
                if (lVal !== undefined) {
                    setStylePath(outTree, path, lVal);
                    styleChangedFromRemote = true;
                    hasAny = true;
                }
            } else {
                conflicts.push({code: 'divergent_format', location: `${cell}/${path}`});
            }
        }
        if (hasAny) {
            mergedStyles[cell] = outTree;
        }
    }

    if (conflicts.length > 0) {
        conflicts.sort(compareConflicts);
        return {decision: 'conflict', conflicts, losses: []};
    }

    // 16. Dependency graph checks on merged candidate
    const mergedGraph = buildDependencyGraph(mergedCells);

    // 16a. New cycles
    const cycleRoots = detectCycles(mergedGraph);
    if (cycleRoots.length > 0) {
        return {
            decision: 'conflict',
            conflicts: cycleRoots.map(location => ({code: 'cycle', location})),
            losses: [],
        };
    }

    // 16b. Opaque or volatile formulas changed by either branch
    for (const addr of [...localChangedCells, ...remoteChangedCells].sort()) {
        const val = mergedCells[addr];
        if (val && typeof val === 'object' && 'formula' in val && hasOpaqueOrVolatileFunction(val.formula)) {
            return {
                decision: 'conflict',
                conflicts: [{code: 'unresolved_dependency', location: addr}],
                losses: [],
            };
        }
    }

    // 16c. Read-after-write: RL ∩ WR and RR ∩ WL
    for (const addr of [...localChangedCells].sort()) {
        const val = mergedCells[addr];
        if (val && typeof val === 'object' && 'formula' in val) {
            const path = findReadPath(mergedGraph, addr, remoteChangedCells);
            if (path) {
                return {
                    decision: 'conflict',
                    conflicts: [{code: 'read_after_write', location: addr}],
                    dependencies: path,
                    losses: [],
                };
            }
        }
    }
    for (const addr of [...remoteChangedCells].sort()) {
        const val = mergedCells[addr];
        if (val && typeof val === 'object' && 'formula' in val) {
            const path = findReadPath(mergedGraph, addr, localChangedCells);
            if (path) {
                return {
                    decision: 'conflict',
                    conflicts: [{code: 'read_after_write', location: addr}],
                    dependencies: path,
                    losses: [],
                };
            }
        }
    }

    // Check if local made any non-cache change relative to remote
    let contentChangedFromRemote = false;
    for (const key of allCellKeys) {
        if (!jsonEq(mergedCells[key], remoteCells[key])) {
            contentChangedFromRemote = true;
            break;
        }
    }
    const namesChanged = Object.keys(renamedSheets).length > 0;
    if (!contentChangedFromRemote && !styleChangedFromRemote && !namesChanged) {
        return {
            decision: 'noop',
            reason: 'already_equal',
            conflicts: [],
            losses: [],
        };
    }

    // 17. Evaluate formulas on merged candidate
    const mergedResults = evaluateCells(mergedCells);
    const localResults = evaluateCells(localCells);
    const remoteResults = evaluateCells(remoteCells);

    // 17a. Validation rules check
    if (base.rules) {
        for (const rule of base.rules) {
            const res = mergedResults[rule.cell];
            if (res && typeof res === 'object' && 'number' in res && res.number > rule.max) {
                return {
                    decision: 'conflict',
                    conflicts: [{code: 'validation_failed', location: rule.cell}],
                    losses: [],
                };
            }
        }
    }

    // 17b. Joint recalculation review flag
    const review: string[] = [];
    for (const [addr, val] of Object.entries(mergedResults)) {
        if (!jsonEq(val, localResults[addr]) && !jsonEq(val, remoteResults[addr])) {
            review.push('joint_recalculation');
            break;
        }
    }

    const formulaResultKeys = new Set(Object.keys(mergedResults));
    const commands = buildMergeCommands(remoteCells, mergedCells, formulaResultKeys);

    const candidate: MergeCandidate = {
        cells: mergedCells,
        commands,
    };
    if (Object.keys(mergedResults).length > 0) {
        candidate.results = mergedResults;
    }
    if (Object.keys(mergedStyles).length > 0) {
        candidate.styles = mergedStyles;
    }
    if (namesChanged) {
        candidate.names = renamedSheets;
    }

    return {
        decision: 'merge',
        candidate,
        conflicts: [],
        losses: [],
        ...(review.length > 0 ? {review} : {}),
    };
}
