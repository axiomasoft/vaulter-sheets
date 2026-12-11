<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Contracts;

use Packman\Attributes\Api;
use Vaulter\Drive\Operations\DriveContext;

#[Api(since: '1.0')]
interface WorkbookProvisioner
{
    /**
     * Create a new workbook in $target drive (under $parentId or drive root) from an existing Drive CSV/XLSX file.
     *
     * @param  array<string, mixed> $options
     * @return array<string, mixed>
     */
    public function createFromImport(
        DriveContext $target,
        string $requestKey,
        string $name,
        string|int|null $parentId,
        string $format,
        string $sourceNodeId,
        ?string $sourceRevisionId = null,
        array $options = [],
        ?DriveContext $sourceContext = null,
    ): array;

    /**
     * Create a new workbook in $target drive (under $parentId or drive root) from an existing spreadsheet template node.
     *
     * @return array<string, mixed>
     */
    public function createFromTemplate(
        DriveContext $target,
        string $requestKey,
        string $name,
        string|int|null $parentId,
        string $templateNodeId,
        ?string $templateRevisionId = null,
        ?DriveContext $sourceContext = null,
    ): array;
}
