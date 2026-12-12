<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Contracts;

use Packman\Attributes\Api;
use stdClass;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Sheets\Data\WorkbookMarker;

#[Api(since: '1.0')]
interface WorkbookSemanticReferenceReader
{
    /**
     * Resolve a stable semantic reference `(table_id, row_ids, column_ids)` against either live head
     * or a pinned Documents revision, returning calculated cell data or `status = "stale"`.
     *
     * @param  list<string>         $rowIds
     * @param  list<string>         $columnIds
     * @param  list<string>         $fields
     * @return array<string, mixed>
     */
    public function resolveReference(
        DriveContext $context,
        string $node,
        string $tableId,
        array $rowIds,
        array $columnIds,
        ?string $revisionId = null,
        array $fields = [],
    ): array;

    /**
     * Snapshot a Documents checkpoint with View + Download authorization.
     * The built-in reader returns kind, selector (sheet_id, table_id, row_ids, column_ids),
     * calculated_position, calculation_state, cells and value_digest alongside the legacy digest.
     * Match the expected sheet and require a calculated result before approving a source.
     *
     * @param  list<string>         $rowIds
     * @param  list<string>         $columnIds
     * @return array<string, mixed>
     */
    public function snapshotReference(
        DriveContext $context,
        string $node,
        string $tableId,
        array $rowIds,
        array $columnIds,
        string $revisionId,
    ): array;

    /**
     * Read a physical range against an immutable pinned Documents revision.
     *
     * @param  list<string>                                          $fields
     * @return array{marker: WorkbookMarker, ranges: list<stdClass>}
     */
    public function readRangeAtRevision(
        DriveContext $context,
        string $node,
        string $sheet,
        string $range,
        int $maxCells,
        array $fields,
        string $revisionId,
    ): array;
}
