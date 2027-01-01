<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Operations;

use Closure;
use Illuminate\Contracts\Auth\Access\Authorizable;
use Illuminate\Database\Connection;
use Illuminate\Support\Str;
use stdClass;
use Vaulter\Documents\Data\Documents\DocumentMetadata;
use Vaulter\Documents\Data\Snapshots\DocumentSnapshot;
use Vaulter\Documents\DocumentsManager;
use Vaulter\Documents\Exceptions\DocumentRevisionNotFoundException;
use Vaulter\Documents\Exceptions\NotADocumentException;
use Vaulter\Drive\Enums\Access\Ability;
use Vaulter\Drive\Exceptions\Access\PermissionDeniedException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Exceptions\Nodes\StorageNotFoundException;
use Vaulter\Drive\Exceptions\Profiles\ProfileRestrictionException;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Operations\NodeEditAccess;
use Vaulter\Drive\Vaulter;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Sheets\Actions\CommitWorkbookCommand;
use Vaulter\Sheets\Actions\WorkbookCommitGuard;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Content\WorkbookContent;
use Vaulter\Sheets\Contracts\GuardedWorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookCatalogReader;
use Vaulter\Sheets\Contracts\WorkbookFormulaAddition;
use Vaulter\Sheets\Contracts\WorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookRangeReader;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Contracts\WorkbookSemanticReferenceReader;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Exchange\WorkbookExchange;
use Vaulter\Sheets\Projections\ReadCellProjection;
use Vaulter\Sheets\Queries\ReadWorkbookRange;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Types\SpreadsheetDocumentType;

/**
 * @phpstan-import-type ProjectionHead from ReadCellProjection
 * @phpstan-import-type Rectangle from ReadCellProjection
 */
final readonly class LaravelWorkbookOperations implements GuardedWorkbookOperations, WorkbookCatalogReader, WorkbookFormulaAddition, WorkbookOperations, WorkbookRangeReader, WorkbookSemanticReferenceReader
{
    private const int MAX_RANGES_PER_READ = 64;

    public function __construct(
        private DocumentsManager $documents,
        private WorkbookCodec $codec,
        private WorkbookRuntime $runtime,
        private CommitWorkbookCommand $commitCommand,
        private NodeEditAccess $access,
        private WorkbookExchange $exchange,
        private ReadCellProjection $projections,
        private Vaulter $vaulter,
        private SchemaHelpers $schema,
    ) {}

    public function catalogMany(Authorizable $actor, array $nodesByDrive): array
    {
        $count = 0;
        foreach ($nodesByDrive as $nodes) {
            $count += count($nodes);
            if ($count > 50) {
                throw new WorkbookProblem('limit_exceeded', 413);
            }
        }

        // Keep both Drive authorization passes on the same primary as the projection read.
        return $this->schema->dbConnection()->usingWritePdo(function (Connection $db) use ($actor, $nodesByDrive): array {
            $visible = $this->visibleNodes($actor, $nodesByDrive);
            if ($visible === []) {
                return [];
            }
            $catalogs = $this->projections->catalogs(array_keys($visible));
            if ($catalogs === []) {
                return [];
            }

            // Direct grants can still authorize a node trashed during the projection query.
            $visible = $this->visibleNodes($actor, $nodesByDrive);
            $active = $db->table($this->schema->table('nodes'))->whereIn('id', array_keys($catalogs))
                ->whereNull('trashed_at')->pluck('id', 'id')->all();

            return array_intersect_key($catalogs, $visible, $active);
        });
    }

    /**
     * @param  array<array-key, list<string>> $nodesByDrive
     * @return array<array-key, true>
     */
    private function visibleNodes(Authorizable $actor, array $nodesByDrive): array
    {
        $visible = [];
        foreach ($nodesByDrive as $drive => $nodes) {
            if ($nodes === []) {
                continue;
            }
            try {
                $handle = $this->vaulter->findDriveById($drive);
                if ($handle === null) {
                    continue;
                }
                $abilities = $handle->actingAs($actor)->nodes()->abilitiesMany($nodes);
            } catch (NodeNotFoundException|StorageNotFoundException|PermissionDeniedException|ProfileRestrictionException) {
                continue;
            }
            foreach ($abilities as $node => $access) {
                if ($access->flags[Ability::View->value] ?? false) {
                    $visible[$node] = true;
                }
            }
        }

        return $visible;
    }

    /**
     * @return array<string, mixed>
     */
    public function catalog(DriveContext $context, string $node): array
    {
        ['result' => $catalog] = $this->projected($context, $node, function (array $head) use ($context, $node): ?array {
            $snapshot = $this->projections->snapshot($head['id']);

            return $snapshot === null ? null : $this->catalogData($context, $node, $head['marker'], $snapshot, true, $head['protocol']);
        });
        if ($catalog !== null) {
            return $catalog;
        }
        $state = $this->loadWorkbook($context, $node);
        $catalog = $this->catalogData($context, $node, self::marker($state), $this->codec->snapshot($state->content), $state->editable, $state->collabProtocol);
        $this->authorizeDelivery($context, $node);

        return $catalog;
    }

    /**
     * @return array{
     *     marker: WorkbookMarker,
     *     etag: string,
     *     profile: stdClass,
     *     workbook: stdClass,
     *     commands: list<string>,
     *     exchange: array{formats: list<'csv'|'xlsx'>, import: list<'csv'|'xlsx'>, export: list<'csv'|'xlsx'>}
     * }
     */
    private function catalogData(DriveContext $context, string $node, WorkbookMarker $marker, stdClass $snapshot, bool $editable, ?string $protocol): array
    {
        return [
            'marker' => $marker, 'etag' => $marker->etag($node), 'profile' => WorkbookCodec::profile(),
            'workbook' => $snapshot,
            'commands' => config()->boolean('vaulter-sheets.commands', true) && $this->access->canEdit($context, $node) && $editable && $protocol === null
                ? [
                    'set_number', 'set_text', 'set_boolean', 'set_formula', 'set_values',
                    'insert_row_before', 'delete_row', 'insert_column_before', 'delete_column',
                    'add_sheet', 'rename_sheet', 'delete_sheet',
                    'set_format', 'merge_cells', 'unmerge_cells', 'set_freeze', 'fill_formula',
                    'define_table', 'append_table_row', 'sort_table',
                ] : [],
            'exchange' => $this->exchange->capabilitiesForAccess($context, $node, $editable, $protocol),
        ];
    }

    /**
     * @return list<stdClass>
     */
    public function readRange(DriveContext $context, string $node, string $sheet, string $range, int $limit): array
    {
        return $this->readMarkedRange($context, $node, $sheet, $range, $limit)['ranges'];
    }

    public function readMarkedRange(
        DriveContext $context,
        string $node,
        string $sheet,
        string $range,
        int $maxCells,
        array $fields = [],
    ): array {
        $bounds = ReadCellProjection::bounds($range);
        if ($sheet === '' || strlen($sheet) > 255 || $bounds === null || $maxCells < 1 || $maxCells > 10_000) {
            throw new WorkbookProblem('invalid_command', 422);
        }
        ['result' => $indexed, 'headChanged' => $headChanged] = $this->projected($context, $node, function (array $head) use ($sheet, $range, $bounds, $maxCells): array {
            $ranges = $this->projections->ranges($head, $sheet, [$range => $bounds], $maxCells);
            self::validateRangeReadback($ranges, $sheet, $range, $bounds, $head['marker']->position);

            return ['marker' => $head['marker'], 'ranges' => $ranges];
        });
        if ($indexed !== null) {
            $indexed['ranges'] = ReadWorkbookRange::selectFields($indexed['ranges'], $fields);

            return $indexed;
        }
        [$firstRow, $firstColumn, $lastRow, $lastColumn] = $bounds;
        if (($lastRow - $firstRow + 1) * ($lastColumn - $firstColumn + 1) > $maxCells) {
            throw new WorkbookProblem('limit_exceeded', 413);
        }

        for ($attempt = $headChanged ? 1 : 0; $attempt < 2; $attempt++) {
            try {
                $state = $this->loadWorkbook($context, $node);
            } catch (NodeNotFoundException|NotADocumentException|PermissionDeniedException|ProfileRestrictionException) {
                throw new WorkbookProblem('resource_unavailable', 404);
            }
            $marker = self::marker($state);
            $snapshot = $this->codec->snapshot($state->content);
            $failure = null;
            try {
                $ranges = $this->read($marker, $snapshot, $sheet, [$range => $bounds], $maxCells);
            } catch (WorkbookProblem $failure) {
                $ranges = [];
            }
            $current = $this->authorizeDelivery($context, $node);
            if ($current->documentId !== $state->documentId || $current->generation !== $marker->generation
                || $current->stateVersion !== $marker->position) {
                continue;
            }
            if ($failure !== null) {
                throw $failure;
            }

            return ['marker' => $marker, 'ranges' => ReadWorkbookRange::selectFields($ranges, $fields)];
        }

        throw new WorkbookProblem('contention', 503);
    }

    /**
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
    ): array {
        $bounds = ReadCellProjection::bounds($range);
        if ($sheet === '' || strlen($sheet) > 255 || $bounds === null || $maxCells < 1 || $maxCells > 10_000 || $revisionId === '') {
            throw new WorkbookProblem('invalid_command', 422);
        }
        [$firstRow, $firstColumn, $lastRow, $lastColumn] = $bounds;
        if (($lastRow - $firstRow + 1) * ($lastColumn - $firstColumn + 1) > $maxCells) {
            throw new WorkbookProblem('limit_exceeded', 413);
        }

        try {
            $state = $this->loadWorkbook($context, $node, $revisionId);
        } catch (NodeNotFoundException|NotADocumentException|DocumentRevisionNotFoundException|PermissionDeniedException|ProfileRestrictionException) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }

        $marker = self::revisionMarker($state, $revisionId);
        $ranges = $this->readPinned($state->documentId, $marker, function (?array $head) use ($state, $marker, $sheet, $range, $bounds, $maxCells): array {
            if ($head === null) {
                return $this->read($marker, $this->codec->snapshot($state->content), $sheet, [$range => $bounds], $maxCells);
            }
            $ranges = $this->projections->ranges($head, $sheet, [$range => $bounds], $maxCells);
            self::validateRangeReadback($ranges, $sheet, $range, $bounds, $marker->position);

            return $ranges;
        });
        $this->authorizeDelivery($context, $node);

        return ['marker' => $marker, 'ranges' => ReadWorkbookRange::selectFields($ranges, $fields)];
    }

    /**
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
    ): array {
        if ($tableId === '' || strlen($tableId) > 255 || $rowIds === [] || $columnIds === []) {
            throw new WorkbookProblem('invalid_command', 422);
        }
        foreach ($rowIds as $rowId) {
            if ($rowId === '' || strlen($rowId) > 255) {
                throw new WorkbookProblem('invalid_command', 422);
            }
        }
        foreach ($columnIds as $columnId) {
            if ($columnId === '' || strlen($columnId) > 255) {
                throw new WorkbookProblem('invalid_command', 422);
            }
        }
        if (count($rowIds) * count($columnIds) > 10_000) {
            throw new WorkbookProblem('limit_exceeded', 413);
        }

        $effectiveFields = $fields === [] ? ['value', 'display_text', 'number_format', 'formula'] : $fields;

        if ($revisionId !== null) {
            if ($revisionId === '') {
                throw new WorkbookProblem('invalid_command', 422);
            }
            try {
                $state = $this->loadWorkbook($context, $node, $revisionId);
            } catch (NodeNotFoundException|NotADocumentException|DocumentRevisionNotFoundException|PermissionDeniedException|ProfileRestrictionException) {
                throw new WorkbookProblem('resource_unavailable', 404);
            }
            $marker = self::revisionMarker($state, $revisionId);
            $snapshot = $this->codec->snapshot($state->content);
            $resolved = $this->readPinned($state->documentId, $marker, fn (?array $head): array => $this->resolveAgainstSnapshot(
                $node, $tableId, $rowIds, $columnIds, $effectiveFields, $marker, $snapshot, $head, $revisionId,
            ));
            $this->authorizeDelivery($context, $node);

            return $resolved;
        }

        ['result' => $indexed, 'headChanged' => $headChanged] = $this->projected($context, $node, function (array $head) use ($node, $tableId, $rowIds, $columnIds, $effectiveFields): array {
            $snapshot = $this->projections->snapshot($head['id']);
            if ($snapshot === null) {
                throw new WorkbookProblem('runtime_failed', 503);
            }

            return $this->resolveAgainstSnapshot($node, $tableId, $rowIds, $columnIds, $effectiveFields, $head['marker'], $snapshot, $head, null);
        });
        if ($indexed !== null) {
            return $indexed;
        }

        for ($attempt = $headChanged ? 1 : 0; $attempt < 2; $attempt++) {
            try {
                $state = $this->loadWorkbook($context, $node);
            } catch (NodeNotFoundException|NotADocumentException|PermissionDeniedException|ProfileRestrictionException) {
                throw new WorkbookProblem('resource_unavailable', 404);
            }
            $marker = self::marker($state);
            $snapshot = $this->codec->snapshot($state->content);
            $failure = null;
            try {
                $resolved = $this->resolveAgainstSnapshot($node, $tableId, $rowIds, $columnIds, $effectiveFields, $marker, $snapshot, null, null);
            } catch (WorkbookProblem $failure) {
                $resolved = [];
            }
            $current = $this->authorizeDelivery($context, $node);
            if ($current->documentId !== $state->documentId || $current->generation !== $marker->generation
                || $current->stateVersion !== $marker->position) {
                continue;
            }
            if ($failure !== null) {
                throw $failure;
            }

            return $resolved;
        }

        throw new WorkbookProblem('contention', 503);
    }

    /**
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
    ): array {
        if ($revisionId === '') {
            throw new WorkbookProblem('invalid_command', 422);
        }
        $this->authorizeDownload($context, $node);
        $resolved = $this->resolveReference(
            context: $context,
            node: $node,
            tableId: $tableId,
            rowIds: $rowIds,
            columnIds: $columnIds,
            revisionId: $revisionId,
            fields: ['value', 'display_text', 'number_format', 'formula', 'literal', 'calc_error'],
        );
        $this->authorizeDownload($context, $node);

        if (($resolved['status'] ?? null) !== 'resolved') {
            throw new WorkbookProblem('unknown_target', 422, [
                'stale_reason' => $resolved['stale_reason'] ?? null,
            ]);
        }

        $digest = CanonicalJson::sha256((object) [
            'node_id' => $node,
            'revision_id' => $revisionId,
            'table_id' => $tableId,
            'row_ids' => $rowIds,
            'column_ids' => $columnIds,
            'cells' => $resolved['cells'] ?? [],
        ]);

        $selector = [
            'sheet_id' => $resolved['sheet_id'], 'table_id' => $tableId,
            'row_ids' => $rowIds, 'column_ids' => $columnIds,
        ];
        $cells = $resolved['cells'] ?? null;
        if (!is_array($cells) || !array_is_list($cells) || count($cells) !== count($rowIds) * count($columnIds)) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        $values = WorkbookReviewSource::values($cells);

        return $resolved + [
            'kind' => 'sheets.workbook_revision',
            'selector' => $selector,
            'digest' => $digest,
            'value_digest' => CanonicalJson::sha256((object) ['selector' => (object) $selector, 'cells' => $values]),
        ];
    }

    /**
     * @param  list<string>         $rowIds
     * @param  list<string>         $columnIds
     * @param  list<string>         $fields
     * @param  ProjectionHead|null  $cachedHead
     * @return array<string, mixed>
     */
    private function resolveAgainstSnapshot(
        string $node,
        string $tableId,
        array $rowIds,
        array $columnIds,
        array $fields,
        WorkbookMarker $marker,
        stdClass $snapshot,
        ?array $cachedHead,
        ?string $revisionId,
    ): array {
        $pinned = $revisionId !== null;
        $binding = array_find(self::objectList($snapshot->tables ?? null), fn (stdClass $candidate): bool => ($candidate->table_id ?? null) === $tableId);
        if ($binding === null) {
            return [
                'status' => 'stale',
                'stale_reason' => 'table_deleted',
                'pinned' => $pinned,
                'revision_id' => $revisionId,
                'node_id' => $node,
                'table_id' => $tableId,
                'sheet_id' => null,
                'marker' => $marker,
                'missing_row_ids' => $rowIds,
                'missing_column_ids' => $columnIds,
                'cells' => [],
                'ranges' => [],
            ];
        }

        $rowPositions = [];
        foreach (self::objectList($binding->rows ?? null) as $rowObj) {
            if (is_string($rowObj->row_id ?? null) && is_int($rowObj->row ?? null)) {
                $rowPositions[$rowObj->row_id] = $rowObj->row;
            }
        }
        $colPositions = [];
        foreach (self::objectList($binding->columns ?? null) as $colObj) {
            if (is_string($colObj->column_id ?? null) && is_int($colObj->column ?? null)) {
                $colPositions[$colObj->column_id] = $colObj->column;
            }
        }

        $missingRows = array_values(array_filter($rowIds, static fn (string $id): bool => !array_key_exists($id, $rowPositions)));
        $missingCols = array_values(array_filter($columnIds, static fn (string $id): bool => !array_key_exists($id, $colPositions)));
        $sheetId = is_string($binding->sheet_id ?? null) ? $binding->sheet_id : '';

        if ($missingRows !== [] || $missingCols !== []) {
            $reason = $missingCols !== [] ? 'column_deleted' : 'row_deleted';

            return [
                'status' => 'stale',
                'stale_reason' => $reason,
                'pinned' => $pinned,
                'revision_id' => $revisionId,
                'node_id' => $node,
                'table_id' => $tableId,
                'sheet_id' => $sheetId,
                'marker' => $marker,
                'missing_row_ids' => $missingRows,
                'missing_column_ids' => $missingCols,
                'cells' => [],
                'ranges' => [],
            ];
        }

        $uniqueRows = array_values(array_unique(array_map(static fn (string $id): int => $rowPositions[$id], $rowIds)));
        $uniqueCols = array_values(array_unique(array_map(static fn (string $id): int => $colPositions[$id], $columnIds)));
        sort($uniqueRows);
        sort($uniqueCols);

        $ranges = [];
        $columnRuns = self::runs($uniqueCols);
        foreach (self::runs($uniqueRows) as [$firstRow, $lastRow]) {
            foreach ($columnRuns as [$firstCol, $lastCol]) {
                $first = ReadCellProjection::address($firstCol, $firstRow);
                $last = ReadCellProjection::address($lastCol, $lastRow);
                $ranges[$first === $last ? $first : $first.':'.$last] = [$firstRow, $firstCol, $lastRow, $lastCol];
            }
        }

        if ($cachedHead !== null) {
            $rawRanges = $this->projections->ranges($cachedHead, $sheetId, $ranges, 10_000, $uniqueRows, $uniqueCols);
        } else {
            // The selection fits the cell budget, but disjoint rows and columns can exceed one runtime selector.
            $rawRanges = [];
            foreach (array_chunk($ranges, self::MAX_RANGES_PER_READ, true) as $batch) {
                array_push($rawRanges, ...$this->read($marker, $snapshot, $sheetId, $batch));
            }
        }

        /** @var array<string, stdClass> $cellLookup */
        $cellLookup = [];
        $selectedFields = array_fill_keys(['sheet_id', 'a1', 'row', 'column', ...$fields], true);
        foreach ($rawRanges as $part) {
            foreach (is_array($part->cells ?? null) ? $part->cells : [] as $cell) {
                if ($cell instanceof stdClass && is_int($cell->row ?? null) && is_int($cell->column ?? null)) {
                    if (($cell->calculated_position ?? null) !== $marker->position || ($cell->sheet_id ?? null) !== $sheetId) {
                        throw new WorkbookProblem('runtime_failed', 503);
                    }
                    $cellLookup[$cell->row.':'.$cell->column] = $cell;
                }
            }
        }

        $orderedCells = [];
        $hasError = false;
        foreach ($rowIds as $rowId) {
            $r = $rowPositions[$rowId];
            foreach ($columnIds as $colId) {
                $c = $colPositions[$colId];
                $cell = $cellLookup[$r.':'.$c] ?? throw new WorkbookProblem('runtime_failed', 503);
                $hasError = $hasError || ($cell->calc_error ?? null) !== null;
                $cellVars = array_intersect_key(get_object_vars($cell), $selectedFields);
                $cellVars['row_id'] = $rowId;
                $cellVars['column_id'] = $colId;
                $orderedCells[] = (object) $cellVars;
            }
        }

        return [
            'status' => 'resolved',
            'calculated_position' => $marker->position,
            'calculation_state' => $hasError ? 'error' : 'calculated',
            'pinned' => $pinned,
            'revision_id' => $revisionId,
            'node_id' => $node,
            'table_id' => $tableId,
            'sheet_id' => $sheetId,
            'marker' => $marker,
            'missing_row_ids' => [],
            'missing_column_ids' => [],
            'cells' => $orderedCells,
            'ranges' => ReadWorkbookRange::selectFields($rawRanges, $fields),
        ];
    }

    private function authorizeDownload(DriveContext $context, string $node): void
    {
        $actor = $context->actor->authorizable();
        if ($actor === null) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }
        $handle = $this->vaulter->findDriveById($context->operation->scope->id);
        if ($handle === null) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }
        try {
            $flags = $handle->actingAs($actor)->nodes()->abilities($node)->flags;
        } catch (NodeNotFoundException|PermissionDeniedException|ProfileRestrictionException) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }
        if (($flags[Ability::View->value] ?? false) !== true || ($flags[Ability::Download->value] ?? false) !== true) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }
    }

    /**
     * @param list<stdClass> $ranges
     * @param Rectangle      $bounds
     */
    private static function validateRangeReadback(array $ranges, string $sheet, string $range, array $bounds, int $position): void
    {
        [$firstRow, $firstColumn, $lastRow, $lastColumn] = $bounds;
        $width = $lastColumn - $firstColumn + 1;
        $part = $ranges[0] ?? null;
        $cells = $part->cells ?? null;
        if (count($ranges) !== 1 || ($part->sheet_id ?? null) !== $sheet || ($part->range ?? null) !== $range
            || !is_array($cells) || !array_is_list($cells) || count($cells) !== ($lastRow - $firstRow + 1) * $width) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        foreach ($cells as $index => $cell) {
            $row = $firstRow + intdiv($index, $width);
            $column = $firstColumn + $index % $width;
            if (!$cell instanceof stdClass || ($cell->sheet_id ?? null) !== $sheet || ($cell->row ?? null) !== $row
                || ($cell->column ?? null) !== $column || ($cell->a1 ?? null) !== ReadCellProjection::address($column, $row)
                || ($cell->calculated_position ?? null) !== $position
                || !property_exists($cell, 'formula') || ($cell->formula !== null && !is_string($cell->formula))
                || !property_exists($cell, 'value') || ($cell->value !== null && !is_scalar($cell->value))) {
                throw new WorkbookProblem('runtime_failed', 503);
            }
        }
    }

    /**
     * @param  list<string>|null    $columns
     * @param  list<string>|null    $rowIds
     * @return array<string, mixed>
     */
    public function readTable(DriveContext $context, string $node, string $table, ?array $columns = null, ?array $rowIds = null): array
    {
        ['result' => $indexed] = $this->projected($context, $node, function (array $head) use ($table, $columns, $rowIds): array {
            $binding = $this->projections->binding($head['id'], $table);
            $sheet = is_string($binding->sheet_id ?? null) ? $binding->sheet_id : '';
            [$rows, $selectedColumns, $ranges] = self::tableRanges($binding, $columns, $rowIds);

            return ['marker' => $head['marker'], 'table' => $binding,
                'ranges' => $this->projections->ranges($head, $sheet, $ranges, 10_000, $rows, $selectedColumns)];
        });
        if ($indexed !== null) {
            return $indexed;
        }

        $state = $this->loadWorkbook($context, $node);
        $marker = self::marker($state);
        $snapshot = $this->codec->snapshot($state->content);
        $binding = self::table($snapshot, $table);
        $sheet = is_string($binding->sheet_id ?? null) ? $binding->sheet_id : '';
        [, , $ranges] = self::tableRanges($binding, $columns, $rowIds);

        $result = $this->read($marker, $snapshot, $sheet, $ranges);
        $this->authorizeDelivery($context, $node);

        return ['marker' => $marker, 'table' => $binding, 'ranges' => $result];
    }

    /**
     * @param  list<string>|null                                     $columns
     * @param  list<string>|null                                     $rowIds
     * @return array{list<int>, list<int>, array<string, Rectangle>}
     */
    private static function tableRanges(stdClass $binding, ?array $columns, ?array $rowIds): array
    {
        $rows = self::positions(self::objectList($binding->rows ?? null), 'row', $rowIds);
        $columns = self::positions(self::objectList($binding->columns ?? null), 'column', $columns);
        if (count($rows) * count($columns) > 10_000) {
            throw new WorkbookProblem('limit_exceeded', 413);
        }
        $ranges = [];
        $columnRuns = self::runs($columns);
        foreach (self::runs($rows) as [$firstRow, $lastRow]) {
            foreach ($columnRuns as [$firstColumn, $lastColumn]) {
                $first = ReadCellProjection::address($firstColumn, $firstRow);
                $last = ReadCellProjection::address($lastColumn, $lastRow);
                $ranges[$first === $last ? $first : $first.':'.$last] = [$firstRow, $firstColumn, $lastRow, $lastColumn];
            }
        }

        return [$rows, $columns, $ranges];
    }

    /**
     * @param  list<stdClass>    $bindings
     * @param  list<string>|null $ids
     * @return list<int>
     */
    private static function positions(array $bindings, string $axis, ?array $ids): array
    {
        $positions = [];
        foreach ($bindings as $binding) {
            $id = $binding->{$axis.'_id'} ?? null;
            $position = $binding->{$axis} ?? null;
            if (is_string($id) && is_int($position)) {
                $positions[$id] = $position;
            }
        }
        if ($ids !== null) {
            $selected = array_fill_keys($ids, true);
            if (array_diff_key($selected, $positions) !== []) {
                throw new WorkbookProblem('unknown_target', 422);
            }
            $positions = array_intersect_key($positions, $selected);
        }

        return array_values($positions);
    }

    /**
     * @param  list<int>             $positions
     * @return list<array{int, int}>
     */
    private static function runs(array $positions): array
    {
        $runs = [];
        foreach ($positions as $position) {
            $last = array_key_last($runs);
            if ($last !== null && $runs[$last][1] + 1 === $position) {
                $runs[$last][1] = $position;
            } else {
                $runs[] = [$position, $position];
            }
        }

        return $runs;
    }

    public function prepareAddition(
        DriveContext $context,
        string $node,
        string $table,
        string $destination,
        string $left,
        string $right,
    ): array {
        return $this->prepareFormula($context, $node, $table, $destination, $left, $right, 'fixed_members', 'add');
    }

    /**
     * @return array<string, mixed>
     */
    public function prepareFormula(
        DriveContext $context,
        string $node,
        string $table,
        string $destination,
        string $left,
        string $right,
        string $scope,
        string $op = 'subtract',
        ?stdClass $expression = null,
    ): array {
        $state = $this->loadWorkbook($context, $node);
        $workbook = $this->codec->snapshot($state->content);
        $binding = self::table($workbook, $table);
        /** @var array<string, int> $columns */
        $columns = [];
        foreach (self::objectList($binding->columns ?? null) as $colObj) {
            if (is_string($colObj->column_id ?? null) && is_int($colObj->column ?? null)) {
                $columns[$colObj->column_id] = $colObj->column;
            }
        }
        if (!isset($columns[$destination]) || !in_array($scope, ['fixed_members', 'current_rows'], true)) {
            throw new WorkbookProblem('unknown_target', 422);
        }
        if ($expression === null) {
            if (!isset($columns[$left], $columns[$right])) {
                throw new WorkbookProblem('unknown_target', 422);
            }
            $expression = match ($op) {
                'subtract', 'add', 'multiply', 'divide' => (object) ['op' => $op, 'left_column_id' => $left, 'right_column_id' => $right],
                'sum', 'average' => (object) ['op' => $op, 'column_ids' => array_values(array_unique([$left, $right]))],
                default => throw new WorkbookProblem('invalid_command', 422),
            };
        }
        $sheetId = is_string($binding->sheet_id ?? null) ? $binding->sheet_id : '';
        $native = ($workbook->native ?? null) instanceof stdClass ? $workbook->native : new stdClass;
        $sheets = ($native->sheets ?? null) instanceof stdClass ? $native->sheets : new stdClass;
        $sheet = ($sheets->{$sheetId} ?? null) instanceof stdClass ? $sheets->{$sheetId} : new stdClass;
        $cells = ($sheet->cellData ?? null) instanceof stdClass ? $sheet->cellData : new stdClass;

        $expected = [];
        $rowIds = [];
        foreach (self::objectList($binding->rows ?? null) as $row) {
            if (!is_int($row->row ?? null) || !is_string($row->row_id ?? null)) {
                continue;
            }
            $rowIds[] = $row->row_id;
            $rowObj = $cells->{(string) ($row->row - 1)} ?? null;
            $cell = $rowObj instanceof stdClass ? ($rowObj->{(string) ($columns[$destination] - 1)} ?? null) : null;
            $formula = $cell instanceof stdClass ? ($cell->f ?? null) : null;
            $value = $cell instanceof stdClass ? ($cell->v ?? null) : null;
            $expected[] = match (true) {
                is_string($formula) && $formula !== '' => (object) ['formula' => $formula],
                // Univer persists booleans as 0/1 with CellValueType.BOOLEAN.
                ($cell instanceof stdClass ? ($cell->t ?? null) : null) === 3 && (is_int($value) || is_float($value)) => (object) ['boolean' => (bool) $value],
                is_int($value), is_float($value) => (object) ['number' => $value],
                is_bool($value) => (object) ['boolean' => $value],
                is_string($value) => (object) ['text' => $value],
                default => null,
            };
        }
        $this->authorizeDelivery($context, $node);

        return ['marker' => self::marker($state), 'command' => (object) [
            'kind' => 'fill_formula', 'sheet_id' => $sheetId, 'table_id' => $table, 'scope' => $scope,
            'row_ids' => $rowIds, 'destination_column_id' => $destination,
            'expression' => $expression,
            'expected_destination' => $expected,
        ]];
    }

    /**
     * @return array<string, mixed>
     */
    public function commit(DriveContext $context, string $node, WorkbookCommand $command): array
    {
        return $this->commitCommand->execute($context, $node, $command);
    }

    public function commitGuarded(DriveContext $context, string $node, WorkbookCommand $command, Connection $connection, Closure $guard): array
    {
        return $this->commitCommand->execute($context, $node, $command, new WorkbookCommitGuard($connection, $guard));
    }

    public function guardedStatus(DriveContext $context, string $node, string $command, ?string $fingerprint = null): array
    {
        return $this->commitCommand->status($context, $node, $command, guarded: true, fingerprint: $fingerprint);
    }

    /**
     * @return array<string, mixed>
     */
    public function status(DriveContext $context, string $node, string $command): array
    {
        return $this->commitCommand->status($context, $node, $command);
    }

    /**
     * @return array<string, mixed>
     */
    public function verify(DriveContext $context, string $node, string $command): array
    {
        $outcome = $this->status($context, $node, $command);
        if (($outcome['state'] ?? null) !== 'committed' || !isset($outcome['checks'])) {
            throw new WorkbookProblem('evidence_unavailable', 410);
        }

        return $outcome;
    }

    /**
     * @param  array<string, Rectangle> $ranges
     * @return list<stdClass>
     */
    private function read(WorkbookMarker $marker, stdClass $snapshot, string $sheet, array $ranges, int $limit = 10_000): array
    {
        if (count($ranges) > self::MAX_RANGES_PER_READ) {
            throw new WorkbookProblem('limit_exceeded', 413);
        }
        if ($ranges === []) {
            return [];
        }

        $exchange = $this->runtime->exchange((object) [
            'version' => 1, 'request_id' => (string) Str::uuid(), 'operation' => 'read',
            'base' => (object) get_object_vars($marker), 'profile_id' => WorkbookCodec::PROFILE,
            'workbook' => $snapshot, 'selector' => (object) ['ranges' => array_map(
                static fn (string $range): stdClass => (object) ['sheet_id' => $sheet, 'range' => $range],
                array_keys($ranges),
            )],
            'limits' => (object) ['max_cells_per_command' => $limit],
        ]);
        $data = $exchange->data ?? null;
        $rawRanges = $data instanceof stdClass ? ($data->ranges ?? null) : null;
        if (!is_array($rawRanges) || !array_is_list($rawRanges) || count($rawRanges) !== count($ranges)) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        $result = [];
        foreach ($ranges as $range => $bounds) {
            $part = $rawRanges[count($result)];
            if (!$part instanceof stdClass) {
                throw new WorkbookProblem('runtime_failed', 503);
            }
            self::validateRangeReadback([$part], $sheet, $range, $bounds, $marker->position);
            $result[] = $part;
        }

        return $result;
    }

    private function loadWorkbook(DriveContext $context, string $node, ?string $revisionId = null): DocumentSnapshot
    {
        $state = $this->documents->forContext($context)->content($node, $revisionId);
        if (!$state->content instanceof WorkbookContent) {
            throw $state->type === SpreadsheetDocumentType::KEY
                ? new WorkbookProblem('unsupported_content', 422)
                : new WorkbookProblem('resource_unavailable', 404);
        }

        return $state;
    }

    private static function revisionMarker(DocumentSnapshot $state, string $revisionId): WorkbookMarker
    {
        // Documents exposes the live epoch and position on the outer snapshot even for historical reads.
        $revision = $state->revision;
        if ($revision === null || $revision->id !== $revisionId || $revision->nodeId !== $state->nodeId
            || $revision->documentId !== $state->documentId || $revision->type !== SpreadsheetDocumentType::KEY
            || $revision->epoch < 0 || $revision->stateVersion < 0) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }

        return new WorkbookMarker($revision->epoch, $revision->stateVersion, $state->content->contentHash());
    }

    private static function marker(DocumentSnapshot $state): WorkbookMarker
    {
        return new WorkbookMarker($state->epoch, $state->stateVersion, $state->content->contentHash());
    }

    /**
     * @template T of array<array-key, mixed>
     *
     * @param  Closure(ProjectionHead|null): T $read
     * @return T
     */
    private function readPinned(string $document, WorkbookMarker $marker, Closure $read): array
    {
        $lookup = fn (): ?array => $this->projections->findBySnapshot($document, $marker->generation, $marker->position, $marker->sha256);
        $head = $lookup();
        if ($head === null) {
            return $read(null);
        }
        try {
            $result = $read($head);
        } catch (WorkbookProblem $problem) {
            $result = $problem;
        }
        // GC can remove dimensions or cells mid-read. Only trust results from the same ready build.
        if (($lookup()['id'] ?? null) !== $head['id']) {
            return $read(null);
        }
        if ($result instanceof WorkbookProblem) {
            throw $result;
        }

        return $result;
    }

    /**
     * @template T
     *
     * @param  Closure(ProjectionHead): T               $read
     * @return array{result: T|null, headChanged: bool}
     */
    private function projected(DriveContext $context, string $node, Closure $read): array
    {
        $document = $this->authorizeDelivery($context, $node);
        $head = $this->projections->ready($document->documentId);
        if ($head === null) {
            return ['result' => null, 'headChanged' => false];
        }
        $failure = null;
        try {
            $result = $read($head);
        } catch (WorkbookProblem $failure) {
            $result = null;
        }
        $current = $this->authorizeDelivery($context, $node);
        // GC can remove the old build during a multi-query read. Validate the same head again before delivery.
        if ($current->documentId !== $document->documentId || ($this->projections->ready($current->documentId)['id'] ?? null) !== $head['id']) {
            return ['result' => null, 'headChanged' => true];
        }
        if ($failure !== null) {
            throw $failure;
        }

        return ['result' => $result, 'headChanged' => false];
    }

    private function authorizeDelivery(DriveContext $context, string $node): DocumentMetadata
    {
        // Documents metadata applies the same View, tenant, drive lifecycle and profile checks for document nodes.
        try {
            $document = $this->documents->forContext($context)->metadata($node);
        } catch (NodeNotFoundException|NotADocumentException|PermissionDeniedException|ProfileRestrictionException) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }
        if ($document->type !== SpreadsheetDocumentType::KEY) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }

        return $document;
    }

    private static function table(stdClass $snapshot, string $id): stdClass
    {
        foreach (self::objectList($snapshot->tables ?? null) as $table) {
            if (($table->table_id ?? null) === $id) {
                return $table;
            }
        }
        throw new WorkbookProblem('unknown_target', 422);
    }

    /**
     * @return list<stdClass>
     */
    private static function objectList(mixed $value): array
    {
        if (!is_array($value)) {
            return [];
        }
        $out = [];
        foreach ($value as $item) {
            if ($item instanceof stdClass) {
                $out[] = $item;
            }
        }

        return $out;
    }
}
