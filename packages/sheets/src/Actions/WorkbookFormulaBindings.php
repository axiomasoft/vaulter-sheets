<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Actions;

use stdClass;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Projections\ReadCellProjection;

final class WorkbookFormulaBindings
{
    public static function capture(stdClass $command, stdClass $candidate, stdClass $response): stdClass
    {
        $sheetId = $command->sheet_id ?? null;
        $tableId = $command->table_id ?? null;
        $expression = $command->expression ?? null;
        $leftId = $expression instanceof stdClass ? ($expression->left_column_id ?? null) : null;
        $rightId = $expression instanceof stdClass ? ($expression->right_column_id ?? null) : null;
        $destinationId = $command->destination_column_id ?? null;
        $rowIds = $command->row_ids ?? null;
        $checks = $response->checks ?? null;
        $cells = $checks instanceof stdClass ? ($checks->cells ?? null) : null;
        if (!is_string($leftId) || !is_string($rightId) || !is_string($destinationId)
            || !is_array($rowIds) || !is_array($cells) || !array_is_list($cells) || count($cells) !== count($rowIds)) {
            throw new WorkbookProblem('runtime_failed', 503);
        }

        foreach (is_array($candidate->tables ?? null) ? $candidate->tables : [] as $table) {
            if (!$table instanceof stdClass || ($table->table_id ?? null) !== $tableId || ($table->sheet_id ?? null) !== $sheetId) {
                continue;
            }
            $rows = self::positions($table->rows ?? null, 'row_id', 'row');
            $columns = self::positions($table->columns ?? null, 'column_id', 'column');
            if (!isset($columns[$leftId], $columns[$rightId], $columns[$destinationId])) {
                break;
            }
            $boundRows = [];
            foreach ($rowIds as $index => $id) {
                $cell = $cells[$index] ?? null;
                $row = is_string($id) ? ($rows[$id] ?? null) : null;
                $column = $columns[$destinationId];
                if ($row === null || !$cell instanceof stdClass || ($cell->sheet_id ?? null) !== $sheetId
                    || ($cell->row ?? null) !== $row || ($cell->column ?? null) !== $column
                    || ($cell->a1 ?? null) !== ReadCellProjection::address($column, $row)) {
                    throw new WorkbookProblem('runtime_failed', 503);
                }
                $boundRows[] = (object) [
                    'row_id' => $id, 'row' => $row, 'left_column' => $columns[$leftId],
                    'right_column' => $columns[$rightId], 'destination_column' => $column,
                ];
            }

            return (object) [
                'sheet_id' => $sheetId, 'table_id' => $tableId, 'left_column_id' => $leftId,
                'right_column_id' => $rightId, 'destination_column_id' => $destinationId, 'rows' => $boundRows,
            ];
        }

        throw new WorkbookProblem('runtime_failed', 503);
    }

    /** @return array<string, int> */
    private static function positions(mixed $items, string $idKey, string $positionKey): array
    {
        $positions = [];
        foreach (is_array($items) ? $items : [] as $item) {
            if ($item instanceof stdClass && is_string($item->{$idKey} ?? null)
                && is_int($item->{$positionKey} ?? null) && $item->{$positionKey} > 0) {
                $positions[$item->{$idKey}] = $item->{$positionKey};
            }
        }

        return $positions;
    }
}
