/**
 * Stable logical IDs of named tables, rows and columns -> current one-based coordinates.
 * Target: packages/runtime/src/table-bindings.ts. The bindings travel inside the
 * authoritative wrapper (`tables`), so reopen/restore does not need a projection.
 */
import {WireError, type TableBinding} from './protocol.ts';

export class TableBindings {
    readonly #tables: TableBinding[];

    constructor(tables: TableBinding[]) {
        this.#tables = structuredClone(tables);
        const tableIds = new Set<string>();
        for (const table of this.#tables) {
            if (tableIds.has(table.table_id)) throw new WireError('invalid_message', `duplicate table ${table.table_id}`);
            tableIds.add(table.table_id);
            const rowIds = new Set<string>();
            const rows = new Set<number>();
            for (const binding of table.rows) {
                if (rowIds.has(binding.row_id) || rows.has(binding.row) || binding.row <= table.header_row) {
                    throw new WireError('invalid_message', `inconsistent row binding ${binding.row_id} in ${table.table_id}`);
                }
                rowIds.add(binding.row_id);
                rows.add(binding.row);
            }
            const columnIds = new Set<string>();
            const columns = new Set<number>();
            for (const binding of table.columns) {
                if (columnIds.has(binding.column_id) || columns.has(binding.column)) {
                    throw new WireError('invalid_message', `inconsistent column binding ${binding.column_id} in ${table.table_id}`);
                }
                columnIds.add(binding.column_id);
                columns.add(binding.column);
            }
        }
    }

    table(sheetId: string, tableId: string): TableBinding {
        const table = this.#tables.find(candidate => candidate.table_id === tableId);
        if (table === undefined || table.sheet_id !== sheetId) {
            throw new WireError('unknown_target', `table ${tableId} is not bound on sheet ${sheetId}`, {table_id: tableId});
        }
        return table;
    }

    /** Active members in current sheet order. */
    members(table: TableBinding): string[] {
        return [...table.rows].sort((a, b) => a.row - b.row).map(binding => binding.row_id);
    }

    /** A sort only updates one binding. Do not move cells claimed by another table. */
    assertIndependentSort(table: TableBinding): void {
        if (table.rows.length < 2 || this.#tables.length < 2) return;
        const rows = new Set(table.rows.map(binding => binding.row));
        const columns = new Set(table.columns.map(binding => binding.column));
        for (const other of this.#tables) {
            if (other.sheet_id !== table.sheet_id || other.table_id === table.table_id) continue;
            if (!other.columns.some(binding => columns.has(binding.column))) continue;
            if (rows.has(other.header_row) || other.rows.some(binding => rows.has(binding.row))) {
                throw new WireError('unsupported_content', 'sorting would move cells belonging to another table', {
                    reason: 'overlapping_table_bindings', table_id: table.table_id, other_table_id: other.table_id,
                });
            }
        }
    }

    rowOf(table: TableBinding, rowId: string): number {
        const binding = table.rows.find(candidate => candidate.row_id === rowId);
        if (binding === undefined) throw new WireError('unknown_target', `row ${rowId} is not an active member of ${table.table_id}`, {row_id: rowId});
        return binding.row;
    }

    columnOf(table: TableBinding, columnId: string): number {
        const binding = table.columns.find(candidate => candidate.column_id === columnId);
        if (binding === undefined) throw new WireError('unknown_target', `column ${columnId} is not bound in ${table.table_id}`, {column_id: columnId});
        return binding.column;
    }

    /**
     * Effect of inserting `count` sheet rows before one-based `row`.
     * Rows at or below the insertion point move down and keep their IDs. An insertion
     * inside the data region (header < row <= last member row) creates new members whose
     * IDs must be supplied by the trusted owner; the runtime never invents identities.
     */
    insertRows(sheetId: string, row: number, count: number, newRowIds: {[tableId: string]: string[]} | undefined): void {
        const supplied = new Set(Object.keys(newRowIds ?? {}));
        for (const table of this.#tables.filter(candidate => candidate.sheet_id === sheetId)) {
            if (table.header_row >= row) {
                table.header_row += count;
                for (const binding of table.rows) binding.row += count;
                continue;
            }
            const lastRow = Math.max(-Infinity, ...table.rows.map(binding => binding.row));
            for (const binding of table.rows) if (binding.row >= row) binding.row += count;
            if (row > lastRow) continue;
            const ids = newRowIds?.[table.table_id];
            supplied.delete(table.table_id);
            if (ids === undefined || ids.length !== count) {
                throw new WireError('identity_required', `insertion inside ${table.table_id} needs ${count} new row IDs`, {table_id: table.table_id});
            }
            for (const [offset, rowId] of ids.entries()) {
                if (table.rows.some(binding => binding.row_id === rowId) || ids.indexOf(rowId) !== offset) {
                    throw new WireError('identity_required', `row ID ${rowId} is already used in ${table.table_id}`, {row_id: rowId});
                }
                table.rows.push({row_id: rowId, row: row + offset});
            }
        }
        if (supplied.size > 0) {
            throw new WireError('invalid_message', `new_row_ids given for tables without new members: ${[...supplied].join(', ')}`);
        }
    }

    /**
     * Effect of deleting `count` sheet rows starting at one-based `row`.
     * Deleted data rows leave active members; remaining rows below shift up.
     */
    deleteRows(sheetId: string, row: number, count: number): void {
        const delEnd = row + count - 1;
        for (const table of this.#tables.filter(candidate => candidate.sheet_id === sheetId)) {
            if (table.header_row >= row && table.header_row <= delEnd) {
                throw new WireError('unknown_target', `cannot delete header row of ${table.table_id}`, {table_id: table.table_id});
            }
            if (table.header_row > delEnd) table.header_row -= count;
            table.rows = table.rows
                .filter(binding => binding.row < row || binding.row > delEnd)
                .map(binding => (binding.row > delEnd ? {...binding, row: binding.row - count} : binding));
        }
    }

    /** Effect of inserting `count` sheet columns before one-based `column`. */
    insertColumns(sheetId: string, column: number, count: number): void {
        for (const table of this.#tables.filter(candidate => candidate.sheet_id === sheetId)) {
            for (const binding of table.columns) if (binding.column >= column) binding.column += count;
        }
    }

    /** Effect of deleting `count` sheet columns starting at one-based `column`. */
    deleteColumns(sheetId: string, column: number, count: number): void {
        const delEnd = column + count - 1;
        for (const table of this.#tables.filter(candidate => candidate.sheet_id === sheetId)) {
            table.columns = table.columns
                .filter(binding => binding.column < column || binding.column > delEnd)
                .map(binding => (binding.column > delEnd ? {...binding, column: binding.column - count} : binding));
        }
    }

    /** Removes all table bindings on a deleted sheet. */
    deleteSheet(sheetId: string): void {
        for (let i = this.#tables.length - 1; i >= 0; i--) {
            if (this.#tables[i].sheet_id === sheetId) this.#tables.splice(i, 1);
        }
    }

    /** Defines a new logical table binding on an existing sheet. */
    defineTable(binding: TableBinding): TableBinding {
        if (this.#tables.some(candidate => candidate.table_id === binding.table_id)) {
            throw new WireError('precondition_failed', `table ${binding.table_id} already exists`, {table_id: binding.table_id});
        }
        const columns = new Set<number>();
        const columnIds = new Set<string>();
        for (const col of binding.columns) {
            if (columnIds.has(col.column_id) || columns.has(col.column)) {
                throw new WireError('invalid_message', `inconsistent column binding ${col.column_id} in ${binding.table_id}`);
            }
            columnIds.add(col.column_id);
            columns.add(col.column);
        }
        const rows = new Set<number>();
        const rowIds = new Set<string>();
        for (const row of binding.rows) {
            if (rowIds.has(row.row_id) || rows.has(row.row) || row.row <= binding.header_row) {
                throw new WireError('invalid_message', `inconsistent row binding ${row.row_id} in ${binding.table_id}`);
            }
            rowIds.add(row.row_id);
            rows.add(row.row);
        }
        const copy: TableBinding = structuredClone(binding);
        this.#tables.push(copy);
        return copy;
    }

    /** Appends rows after the table's current last row with owner-assigned row IDs. */
    appendRows(sheetId: string, tableId: string, rowIds: string[], maxRows?: number): number[] {
        const table = this.table(sheetId, tableId);
        if (rowIds.length === 0) {
            throw new WireError('identity_required', `append_table_row on ${tableId} requires new_row_ids`, {table_id: tableId});
        }
        const startRow = Math.max(table.header_row, ...table.rows.map(binding => binding.row)) + 1;
        if (maxRows !== undefined && startRow + rowIds.length - 1 > maxRows) {
            throw new WireError('unknown_target', `rows ${startRow}:${startRow + rowIds.length - 1} are outside sheet ${sheetId}`);
        }
        const assignedRows: number[] = [];
        for (const [offset, rowId] of rowIds.entries()) {
            if (table.rows.some(binding => binding.row_id === rowId) || rowIds.indexOf(rowId) !== offset) {
                throw new WireError('identity_required', `row ID ${rowId} is already used in ${tableId}`, {row_id: rowId});
            }
            const targetRow = startRow + offset;
            table.rows.push({row_id: rowId, row: targetRow});
            assignedRows.push(targetRow);
        }
        return assignedRows;
    }

    /** Assigns reordered logical row IDs to the sorted sequence of slot row numbers. */
    reorderRows(sheetId: string, tableId: string, orderedPairs: {row_id: string; row: number}[]): void {
        const table = this.table(sheetId, tableId);
        table.rows = orderedPairs.map(pair => ({row_id: pair.row_id, row: pair.row}));
    }

    toJSON(): TableBinding[] {
        return [...this.#tables]
            .sort((a, b) => (a.table_id < b.table_id ? -1 : a.table_id > b.table_id ? 1 : 0))
            .map(table => ({
                ...table,
                columns: [...table.columns].sort((a, b) => a.column - b.column),
                rows: [...table.rows].sort((a, b) => a.row - b.row),
            }));
    }
}
