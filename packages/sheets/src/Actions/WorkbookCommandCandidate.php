<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Actions;

use Illuminate\Support\Str;
use stdClass;
use Vaulter\Documents\Contracts\DocumentContent;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Content\WorkbookContent;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Runtime\StrictJson;

final readonly class WorkbookCommandCandidate
{
    public function __construct(private WorkbookRuntime $runtime, private WorkbookCodec $codec) {}

    /** @return array{DocumentContent, WorkbookContent, stdClass} */
    public function apply(DriveContext $context, DocumentContent $base, stdClass $workbook, WorkbookMarker $marker, WorkbookCommand $command, string $id): array
    {
        [$commands, $bindings, $expectedSheetOrder, $sortedTables] = $this->prepareCandidateInputs($workbook, $command, $id);
        $response = $this->runtime->exchange((object) [
            'version' => 1, 'request_id' => (string) Str::uuid(), 'operation' => 'apply',
            'base' => (object) get_object_vars($marker), 'profile_id' => WorkbookCodec::PROFILE,
            'workbook' => $workbook, 'commands' => $commands,
        ]);
        $candidate = $this->verifyCandidate($response, $workbook, $marker, $bindings, $expectedSheetOrder, $sortedTables);
        $changed = is_array($response->changed_ranges ?? null) && $response->changed_ranges !== [];

        return [$changed ? $this->codec->prepare($candidate, $context) : $base, $changed ? $candidate : new WorkbookContent($workbook), $response];
    }

    /**
     * @param list<stdClass>      $bindings
     * @param list<string>        $expectedSheetOrder
     * @param array<string, bool> $sortedTables
     */
    private function verifyCandidate(stdClass $response, stdClass $base, WorkbookMarker $marker, array $bindings, array $expectedSheetOrder, array $sortedTables): WorkbookContent
    {
        $candidate = $response->workbook ?? null;
        $baseNative = ($base->native ?? null) instanceof stdClass ? $base->native : new stdClass;
        $calculation = $response->calculation ?? null;
        if (!$candidate instanceof stdClass || !($candidate->native ?? null) instanceof stdClass
            || !is_array($candidate->native->resources ?? null)
            || !is_array($baseNative->resources ?? null)
            || ($response->base_sha256 ?? null) !== $marker->sha256
            || !$calculation instanceof stdClass
            || ($calculation->state ?? null) !== 'ready'
            || CanonicalJson::encode($candidate->profile ?? null) !== CanonicalJson::encode($base->profile ?? null)
            || ($candidate->native->id ?? null) !== ($baseNative->id ?? null)
            || ($candidate->native->sheetOrder ?? null) !== $expectedSheetOrder
            || !self::tablesMatch($candidate->tables ?? null, $bindings, $sortedTables)) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        $currentResources = self::resourceNames($baseNative->resources);
        $candidateResources = self::resourceNames($candidate->native->resources);
        if (array_diff($currentResources, $candidateResources) !== []) {
            throw new WorkbookProblem('unsupported_content', 422, ['reason' => 'resource_lost']);
        }
        $digest = CanonicalJson::sha256($candidate);
        if (($response->candidate_sha256 ?? null) !== $digest || ($calculation->source_sha256 ?? null) !== $digest) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        $rawCandidate = [];
        foreach (get_object_vars($candidate) as $key => $val) {
            $rawCandidate[(string) $key] = $val;
        }
        $content = $this->codec->decode($rawCandidate, 2);
        if ($content->sizeInBytes() > $this->codec->maxSizeBytes()) {
            throw new WorkbookProblem('limit_exceeded', 413);
        }
        if ($content->contentHash() !== $digest) {
            throw new WorkbookProblem('runtime_failed', 503);
        }

        return $content;
    }

    /**
     * @return array{0: list<stdClass>, 1: list<stdClass>, 2: list<string>, 3: array<string, bool>}
     */
    private function prepareCandidateInputs(stdClass $workbook, WorkbookCommand $command, string $id): array
    {
        $commands = [];
        $sortedTables = [];
        $tablesRaw = StrictJson::decode(CanonicalJson::encode($workbook->tables ?? []));
        /** @var list<stdClass> $tables */
        $tables = [];
        if (is_array($tablesRaw)) {
            foreach ($tablesRaw as $t) {
                if ($t instanceof stdClass) {
                    $tables[] = $t;
                }
            }
        }
        /** @var list<string> $sheetOrder */
        $sheetOrder = [];
        $rawOrder = ($workbook->native ?? null) instanceof stdClass ? ($workbook->native->sheetOrder ?? []) : [];
        if (is_array($rawOrder)) {
            foreach ($rawOrder as $sid) {
                if (is_string($sid)) {
                    $sheetOrder[] = $sid;
                }
            }
        }

        foreach ($command->commands as $index => $source) {
            $item = clone $source;
            $kind = $item->kind ?? null;
            if ($kind === 'insert_row_before' && is_int($item->row ?? null) && is_int($item->count ?? null)
                && $item->count > 0 && $item->count <= 10_000) {
                $rowNum = $item->row;
                $count = $item->count;
                $assigned = new stdClass;
                foreach ($tables as $table) {
                    if (($table->sheet_id ?? null) !== ($item->sheet_id ?? null)) {
                        continue;
                    }
                    $tableId = is_string($table->table_id ?? null) ? $table->table_id : '';
                    $headerRow = is_int($table->header_row ?? null) ? $table->header_row : 0;
                    $tableRows = is_array($table->rows ?? null) ? $table->rows : [];
                    $rowNums = [$headerRow];
                    foreach ($tableRows as $binding) {
                        if ($binding instanceof stdClass && is_int($binding->row ?? null)) {
                            $rowNums[] = $binding->row;
                        }
                    }
                    $maxRow = max($rowNums);
                    if ($rowNum > $headerRow && $rowNum <= $maxRow) {
                        $newIds = [];
                        for ($offset = 0; $offset < $count; $offset++) {
                            $newIds[] = 'row_'.hash('sha256', $id.':'.$index.':'.$tableId.':'.$offset);
                        }
                        $assigned->{$tableId} = $newIds;
                    }
                    if ($headerRow >= $rowNum) {
                        $table->header_row = $headerRow + $count;
                    }
                    foreach ($tableRows as $binding) {
                        if ($binding instanceof stdClass && is_int($binding->row ?? null) && $binding->row >= $rowNum) {
                            $binding->row += $count;
                        }
                    }
                    $addedForTable = is_array($assigned->{$tableId} ?? null) ? $assigned->{$tableId} : [];
                    foreach ($addedForTable as $offset => $rowId) {
                        $tableRows[] = (object) ['row_id' => $rowId, 'row' => $rowNum + (int) $offset];
                    }
                    $table->rows = $tableRows;
                }
                $item->new_row_ids = $assigned;
            } elseif ($kind === 'delete_row' && is_int($item->row ?? null) && is_int($item->count ?? null)) {
                $delStart = $item->row;
                $count = $item->count;
                $delEnd = $delStart + $count - 1;
                foreach ($tables as $table) {
                    if (($table->sheet_id ?? null) !== ($item->sheet_id ?? null)) {
                        continue;
                    }
                    if (is_int($table->header_row ?? null) && $table->header_row > $delEnd) {
                        $table->header_row -= $count;
                    }
                    $nextRows = [];
                    foreach (is_array($table->rows ?? null) ? $table->rows : [] as $binding) {
                        if (!$binding instanceof stdClass || !is_int($binding->row ?? null)) {
                            continue;
                        }
                        if ($binding->row < $delStart) {
                            $nextRows[] = $binding;
                        } elseif ($binding->row > $delEnd) {
                            $binding->row -= $count;
                            $nextRows[] = $binding;
                        }
                    }
                    $table->rows = $nextRows;
                }
            } elseif ($kind === 'insert_column_before' && is_int($item->column ?? null) && is_int($item->count ?? null)) {
                $colNum = $item->column;
                $count = $item->count;
                foreach ($tables as $table) {
                    if (($table->sheet_id ?? null) !== ($item->sheet_id ?? null)) {
                        continue;
                    }
                    foreach (is_array($table->columns ?? null) ? $table->columns : [] as $binding) {
                        if ($binding instanceof stdClass && is_int($binding->column ?? null) && $binding->column >= $colNum) {
                            $binding->column += $count;
                        }
                    }
                }
            } elseif ($kind === 'delete_column' && is_int($item->column ?? null) && is_int($item->count ?? null)) {
                $delStart = $item->column;
                $count = $item->count;
                $delEnd = $delStart + $count - 1;
                foreach ($tables as $table) {
                    if (($table->sheet_id ?? null) !== ($item->sheet_id ?? null)) {
                        continue;
                    }
                    $nextCols = [];
                    foreach (is_array($table->columns ?? null) ? $table->columns : [] as $binding) {
                        if (!$binding instanceof stdClass || !is_int($binding->column ?? null)) {
                            continue;
                        }
                        if ($binding->column < $delStart) {
                            $nextCols[] = $binding;
                        } elseif ($binding->column > $delEnd) {
                            $binding->column -= $count;
                            $nextCols[] = $binding;
                        }
                    }
                    $table->columns = $nextCols;
                }
            } elseif ($kind === 'add_sheet' && is_string($item->sheet_id ?? null)) {
                $targetIdx = is_int($item->index ?? null) ? $item->index : count($sheetOrder);
                if ($targetIdx >= 0 && $targetIdx <= count($sheetOrder) && !in_array($item->sheet_id, $sheetOrder, true)) {
                    array_splice($sheetOrder, $targetIdx, 0, [$item->sheet_id]);
                }
            } elseif ($kind === 'delete_sheet' && is_string($item->sheet_id ?? null)) {
                $sheetOrder = array_values(array_filter($sheetOrder, static fn (string $sid): bool => $sid !== $item->sheet_id));
                $tables = array_values(array_filter($tables, static fn (stdClass $t): bool => ($t->sheet_id ?? null) !== $item->sheet_id));
            } elseif ($kind === 'define_table' && is_string($item->table_id ?? null) && is_string($item->sheet_id ?? null)) {
                $cols = [];
                foreach (is_array($item->columns ?? null) ? $item->columns : [] as $c) {
                    if ($c instanceof stdClass) {
                        $cols[] = clone $c;
                    }
                }
                $rows = [];
                foreach (is_array($item->rows ?? null) ? $item->rows : [] as $r) {
                    if ($r instanceof stdClass) {
                        $rows[] = clone $r;
                    }
                }
                $tables[] = (object) [
                    'table_id' => $item->table_id,
                    'sheet_id' => $item->sheet_id,
                    'header_row' => $item->header_row,
                    'columns' => $cols,
                    'rows' => $rows,
                ];
            } elseif ($kind === 'append_table_row' && is_string($item->table_id ?? null) && is_string($item->sheet_id ?? null)) {
                $count = is_array($item->values ?? null) ? count($item->values) : (is_int($item->count ?? null) ? $item->count : 1);
                $newIds = [];
                foreach ($tables as $table) {
                    if (($table->sheet_id ?? null) !== $item->sheet_id || ($table->table_id ?? null) !== $item->table_id) {
                        continue;
                    }
                    $headerRow = is_int($table->header_row ?? null) ? $table->header_row : 0;
                    $tableRows = is_array($table->rows ?? null) ? $table->rows : [];
                    $rowNums = [$headerRow];
                    foreach ($tableRows as $binding) {
                        if ($binding instanceof stdClass && is_int($binding->row ?? null)) {
                            $rowNums[] = $binding->row;
                        }
                    }
                    $startRow = max($rowNums) + 1;
                    for ($offset = 0; $offset < $count; $offset++) {
                        $rowId = 'row_'.hash('sha256', $id.':'.$index.':'.$item->table_id.':'.$offset);
                        $newIds[] = $rowId;
                        $tableRows[] = (object) ['row_id' => $rowId, 'row' => $startRow + $offset];
                    }
                    $table->rows = $tableRows;
                }
                if ($newIds !== []) {
                    $item->new_row_ids = $newIds;
                }
            } elseif ($kind === 'sort_table' && is_string($item->table_id ?? null)) {
                $sortedTables[$item->table_id] = true;
            }
            $commands[] = $item;
        }
        usort($tables, static fn (stdClass $left, stdClass $right): int => strcmp(
            mb_convert_encoding(self::str($left->table_id ?? ''), 'UTF-16BE', 'UTF-8'),
            mb_convert_encoding(self::str($right->table_id ?? ''), 'UTF-16BE', 'UTF-8'),
        ));
        foreach ($tables as $table) {
            $cols = is_array($table->columns ?? null) ? array_values(array_filter($table->columns, static fn (mixed $c): bool => $c instanceof stdClass)) : [];
            usort($cols, static fn (stdClass $left, stdClass $right): int => ($left->column ?? 0) <=> ($right->column ?? 0));
            $table->columns = $cols;

            $rows = is_array($table->rows ?? null) ? array_values(array_filter($table->rows, static fn (mixed $r): bool => $r instanceof stdClass)) : [];
            usort($rows, static fn (stdClass $left, stdClass $right): int => ($left->row ?? 0) <=> ($right->row ?? 0));
            $table->rows = $rows;
        }

        return [$commands, $tables, $sheetOrder, $sortedTables];
    }

    /**
     * @param list<stdClass>      $expected
     * @param array<string, bool> $sortedTables
     */
    private static function tablesMatch(mixed $actualRaw, array $expected, array $sortedTables): bool
    {
        if ($sortedTables === []) {
            return CanonicalJson::encode($actualRaw) === CanonicalJson::encode($expected);
        }
        if (!is_array($actualRaw) || count($actualRaw) !== count($expected)) {
            return false;
        }
        foreach ($expected as $index => $expTable) {
            $actTable = $actualRaw[$index] ?? null;
            if (!$actTable instanceof stdClass) {
                return false;
            }
            $tableId = self::str($expTable->table_id ?? '');
            if (!isset($sortedTables[$tableId])) {
                if (CanonicalJson::encode($actTable) !== CanonicalJson::encode($expTable)) {
                    return false;
                }

                continue;
            }
            if (self::str($actTable->table_id ?? '') !== $tableId
                || self::str($actTable->sheet_id ?? '') !== self::str($expTable->sheet_id ?? '')
                || ($actTable->header_row ?? null) !== ($expTable->header_row ?? null)
                || CanonicalJson::encode($actTable->columns ?? null) !== CanonicalJson::encode($expTable->columns ?? null)) {
                return false;
            }
            $expRows = is_array($expTable->rows ?? null) ? $expTable->rows : [];
            $actRows = is_array($actTable->rows ?? null) ? $actTable->rows : [];
            if (count($expRows) !== count($actRows)) {
                return false;
            }
            $expIds = [];
            $expNums = [];
            foreach ($expRows as $r) {
                if (!$r instanceof stdClass || !is_string($r->row_id ?? null) || !is_int($r->row ?? null)) {
                    return false;
                }
                $expIds[] = $r->row_id;
                $expNums[] = $r->row;
            }
            $actIds = [];
            $actNums = [];
            foreach ($actRows as $r) {
                if (!$r instanceof stdClass || !is_string($r->row_id ?? null) || !is_int($r->row ?? null)) {
                    return false;
                }
                $actIds[] = $r->row_id;
                $actNums[] = $r->row;
            }
            sort($expIds);
            sort($actIds);
            sort($expNums);
            sort($actNums);
            if ($expIds !== $actIds || $expNums !== $actNums) {
                return false;
            }
        }

        return true;
    }

    /**
     * @param  array<int|string, mixed> $resources
     * @return list<string>
     */
    private static function resourceNames(array $resources): array
    {
        $names = [];
        foreach ($resources as $resource) {
            if ($resource instanceof stdClass && is_string($resource->name ?? null)) {
                $names[] = $resource->name;
            }
        }

        return $names;
    }

    private static function str(mixed $value): string
    {
        return is_string($value) || is_int($value) ? (string) $value : '';
    }
}
