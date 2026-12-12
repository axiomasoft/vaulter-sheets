<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Operations;

use Packman\Attributes\Api;
use stdClass;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Sheets\Contracts\WorkbookSemanticReferenceReader;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;

/** Resolve under the caller's current identity. The caller retains the referenced Documents checkpoint. */
#[Api(since: '1.0')]
final readonly class WorkbookReviewSource
{
    public function __construct(private WorkbookSemanticReferenceReader $references) {}

    /**
     * @param  list<string>                                                                                                                                                              $rowIds
     * @param  list<string>                                                                                                                                                              $columnIds
     * @return array{sourceKind: string, sourceNodeId: string, sourceRevisionId: string, sourceSelector: array<string, mixed>, resolvedValue: array<string, mixed>, valueSha256: string}
     */
    public function freeze(
        DriveContext $context,
        string $node,
        string $revisionId,
        string $sheetId,
        string $tableId,
        array $rowIds,
        array $columnIds,
    ): array {
        $snapshot = $this->references->snapshotReference($context, $node, $tableId, $rowIds, $columnIds, $revisionId);
        $marker = $snapshot['marker'] ?? null;
        $selector = $snapshot['selector'] ?? null;
        $cells = $snapshot['cells'] ?? null;
        $digest = $snapshot['value_digest'] ?? null;
        if (($snapshot['kind'] ?? null) !== 'sheets.workbook_revision' || ($snapshot['pinned'] ?? null) !== true
            || ($snapshot['node_id'] ?? null) !== $node || ($snapshot['revision_id'] ?? null) !== $revisionId
            || !is_array($selector) || ($selector['sheet_id'] ?? null) !== $sheetId || ($selector['table_id'] ?? null) !== $tableId
            || ($selector['row_ids'] ?? null) !== $rowIds || ($selector['column_ids'] ?? null) !== $columnIds
            || !$marker instanceof WorkbookMarker || ($snapshot['calculated_position'] ?? null) !== $marker->position
            || ($snapshot['calculation_state'] ?? null) !== 'calculated'
            || !is_string($digest) || preg_match('/^[a-f0-9]{64}$/D', $digest) !== 1
            || !is_array($cells) || count($cells) !== count($rowIds) * count($columnIds)) {
            throw new WorkbookProblem('unknown_target', 422);
        }
        $values = array_map(static fn (stdClass $value): array => get_object_vars($value), self::values($cells));

        return [
            'sourceKind' => 'sheets.workbook_revision', 'sourceNodeId' => $node, 'sourceRevisionId' => $revisionId,
            'sourceSelector' => self::selectorPayload($selector),
            'resolvedValue' => [
                'cells' => $values, 'calculated_position' => $marker->position, 'calculation_state' => 'calculated',
            ],
            'valueSha256' => $digest,
        ];
    }

    /**
     * @param  array<mixed>         $selector
     * @return array<string, mixed>
     */
    private static function selectorPayload(array $selector): array
    {
        $normalized = [];
        foreach ($selector as $key => $value) {
            if (!is_string($key)) {
                throw new WorkbookProblem('unknown_target', 422);
            }
            $normalized[$key] = $value;
        }

        return $normalized;
    }

    /**
     * @param  array<mixed>   $cells
     * @return list<stdClass>
     */
    public static function values(array $cells): array
    {
        $values = [];
        foreach ($cells as $cell) {
            if (!$cell instanceof stdClass) {
                throw new WorkbookProblem('runtime_failed', 503);
            }
            $values[] = (object) [
                'row_id' => $cell->row_id, 'column_id' => $cell->column_id, 'value' => $cell->value ?? null,
                'display_text' => $cell->display_text ?? null, 'number_format' => $cell->number_format ?? null,
                'calc_error' => $cell->calc_error ?? null,
            ];
        }

        return $values;
    }
}
