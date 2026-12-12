<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Operations;

use Packman\Attributes\Api;
use Packman\Attributes\Internal;
use Vaulter\Drive\Contracts\DriveExtension;
use Vaulter\Drive\Operations\DriveContext;

/** Freeze a workbook checkpoint under the current Drive handle's actor. */
#[Api(since: '1.0')]
final readonly class DriveWorkbookReviewSource implements DriveExtension
{
    #[Internal]
    public function __construct(private DriveContext $context, private WorkbookReviewSource $source) {}

    /**
     * @param  list<string>                                                                                                                                                              $rowIds
     * @param  list<string>                                                                                                                                                              $columnIds
     * @return array{sourceKind: string, sourceNodeId: string, sourceRevisionId: string, sourceSelector: array<string, mixed>, resolvedValue: array<string, mixed>, valueSha256: string}
     */
    public function freeze(
        string $node,
        string $revisionId,
        string $sheetId,
        string $tableId,
        array $rowIds,
        array $columnIds,
    ): array {
        return $this->source->freeze($this->context, $node, $revisionId, $sheetId, $tableId, $rowIds, $columnIds);
    }
}
