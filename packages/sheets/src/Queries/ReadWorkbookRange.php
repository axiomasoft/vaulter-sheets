<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Queries;

use stdClass;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Sheets\Contracts\WorkbookRangeReader;
use Vaulter\Sheets\Data\WorkbookMarker;

final readonly class ReadWorkbookRange
{
    public function __construct(private WorkbookRangeReader $workbooks) {}

    /**
     * @param  list<string>   $fields
     * @return list<stdClass>
     */
    public function execute(DriveContext $context, string $node, string $sheet, string $range, int $limit, array $fields): array
    {
        return $this->workbooks->readMarkedRange($context, $node, $sheet, $range, $limit, $fields)['ranges'];
    }

    /**
     * Return both the confirmed workbook marker and the projected range cells.
     *
     * @param  list<string>                                          $fields
     * @return array{marker: WorkbookMarker, ranges: list<stdClass>}
     */
    public function executeMarked(DriveContext $context, string $node, string $sheet, string $range, int $limit, array $fields): array
    {
        return $this->workbooks->readMarkedRange($context, $node, $sheet, $range, $limit, $fields);
    }

    /**
     * @param  list<stdClass> $ranges
     * @param  list<string>   $fields
     * @return list<stdClass>
     */
    public static function selectFields(array $ranges, array $fields): array
    {
        if ($fields === []) {
            return $ranges;
        }
        $selected = array_fill_keys(['sheet_id', 'a1', 'row', 'column', ...$fields], true);

        return array_map(static function (stdClass $part) use ($selected): stdClass {
            $cells = is_array($part->cells ?? null) ? $part->cells : [];
            $filtered = [];
            foreach ($cells as $cell) {
                if ($cell instanceof stdClass) {
                    $filtered[] = array_intersect_key(get_object_vars($cell), $selected);
                }
            }
            $part = clone $part;
            $part->cells = $filtered;

            return $part;
        }, $ranges);
    }
}
