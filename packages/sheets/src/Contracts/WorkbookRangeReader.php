<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Contracts;

use Packman\Attributes\Api;
use stdClass;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Sheets\Data\WorkbookMarker;

#[Api]
interface WorkbookRangeReader
{
    /**
     * @param  list<string>                                          $fields
     * @return array{marker: WorkbookMarker, ranges: list<stdClass>}
     */
    public function readMarkedRange(
        DriveContext $context,
        string $node,
        string $sheet,
        string $range,
        int $maxCells,
        array $fields = [],
    ): array;
}
