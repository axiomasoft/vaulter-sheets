<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Exchange;

use stdClass;
use Vaulter\Sheets\Data\WorkbookProblem;

/** @internal Shared with runtime exchange/shape.ts. */
final class ExchangeShape
{
    public const int MAX_SHEETS = 100;

    public const int MAX_CELLS = 250_000;

    public static function assertWorkbook(stdClass $book): void
    {
        $native = $book->native ?? null;
        $order = $native instanceof stdClass ? ($native->sheetOrder ?? null) : null;
        $sheets = $native instanceof stdClass ? ($native->sheets ?? null) : null;
        if (!is_array($order) || !$sheets instanceof stdClass) {
            throw new WorkbookProblem('unsupported_content', 422);
        }
        if (count($order) > self::MAX_SHEETS || count(get_object_vars($sheets)) > self::MAX_SHEETS) {
            throw new WorkbookProblem('limit_exceeded', 413, ['reason' => 'sheet_count']);
        }
        $cells = 0;
        foreach (get_object_vars($sheets) as $sheet) {
            if (!$sheet instanceof stdClass || (isset($sheet->cellData) && !$sheet->cellData instanceof stdClass)) {
                throw new WorkbookProblem('unsupported_content', 422);
            }
            $cellData = $sheet->cellData ?? null;
            if (!$cellData instanceof stdClass) {
                continue;
            }
            foreach (get_object_vars($cellData) as $row) {
                if (!$row instanceof stdClass) {
                    throw new WorkbookProblem('unsupported_content', 422);
                }
                $cells += count(get_object_vars($row));
                if ($cells > self::MAX_CELLS) {
                    throw new WorkbookProblem('limit_exceeded', 413, ['reason' => 'cell_count']);
                }
            }
        }
    }
}
