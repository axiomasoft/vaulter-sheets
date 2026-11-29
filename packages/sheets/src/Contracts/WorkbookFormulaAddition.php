<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Contracts;

use Packman\Attributes\Api;
use Vaulter\Drive\Operations\DriveContext;

#[Api]
interface WorkbookFormulaAddition
{
    /** @return array<string, mixed> */
    public function prepareAddition(
        DriveContext $context,
        string $node,
        string $table,
        string $destination,
        string $left,
        string $right,
    ): array;
}
