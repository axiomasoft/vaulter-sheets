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
        $order = $book->native->sheetOrder ?? null;
        $sheets = $book->native->sheets ?? null;
        if (!is_array($order) || !$sheets instanceof stdClass) {
            throw new WorkbookProblem('unsupported_content', 422);
        }
        if (count($order) > self::MAX_SHEETS || count(get_object_vars($sheets)) > self::MAX_SHEETS) {
            throw new WorkbookProblem('limit_exceeded', 413, ['reason' => 'sheet_count']);
        }
        $cells = 0;
        foreach ($sheets as $sheet) {
            if (!$sheet instanceof stdClass || (isset($sheet->cellData) && !$sheet->cellData instanceof stdClass)) {
                throw new WorkbookProblem('unsupported_content', 422);
            }
            foreach ($sheet->cellData ?? [] as $row) {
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
