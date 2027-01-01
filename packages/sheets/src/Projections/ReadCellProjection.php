<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Projections;

use Illuminate\Database\Connection;
use Illuminate\Database\Query\Builder;
use Illuminate\Database\Query\JoinClause;
use stdClass;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Drive\Enums\DriveStatus;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Contracts\WorkbookCatalogReader;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Runtime\StrictJson;
use Vaulter\Sheets\Types\SpreadsheetDocumentType;

/**
 * @phpstan-type ProjectionHead array{id: string, marker: WorkbookMarker, protocol: ?string}
 * @phpstan-type Rectangle array{int, int, int, int}
 *
 * @phpstan-import-type CatalogMetadata from WorkbookCatalogReader
 */
final readonly class ReadCellProjection
{
    public const int VERSION = 2;

    public function __construct(private VaulterDatabase $database, private SchemaHelpers $schema) {}

    private function readyHeads(): Builder
    {
        $db = $this->database->connection();

        return $db->table($this->schema->table('sheets_projection_heads').' as head')->useWritePdo()
            ->join($this->schema->table('sheets_projection_builds').' as build', 'build.id', '=', 'head.build_id')
            ->join($this->schema->table('documents').' as document', 'document.id', '=', 'head.document_id')
            ->join($this->schema->table('document_payloads').' as payload', 'payload.document_id', '=', 'document.id')
            ->leftJoin($this->schema->table('document_sync_states').' as sync_state', 'sync_state.document_id', '=', 'document.id')
            ->where('build.state', 'ready')
            ->where('build.projector_version', self::VERSION)->where('build.profile_id', WorkbookCodec::PROFILE)
            ->where('document.type', SpreadsheetDocumentType::KEY)->where('document.schema_version', 2)
            ->whereColumn('build.generation', 'document.collab_epoch')
            ->whereColumn('build.source_position', 'document.state_version')
            ->whereColumn('build.source_sha256', 'payload.content_hash')
            ->whereColumn('build.calculated_position', 'build.source_position')
            ->whereNull('sync_state.pending_generation');
    }

    /** @return ProjectionHead|null */
    public function ready(string $document): ?array
    {
        $head = $this->readyHeads()->where('head.document_id', $document)->whereNotNull('build.snapshot')
            ->first(['build.id', 'build.generation', 'build.source_position', 'build.source_sha256', 'sync_state.collab_protocol']);
        if ($head === null || !is_string($head->id) || !is_numeric($head->generation)
            || !is_numeric($head->source_position) || !is_string($head->source_sha256)) {
            return null;
        }

        return [
            'id' => $head->id,
            'marker' => new WorkbookMarker((int) $head->generation, (int) $head->source_position, $head->source_sha256),
            'protocol' => is_string($head->collab_protocol) ? $head->collab_protocol : null,
        ];
    }

    /**
     * Read marker and metadata in one statement so a concurrent head swap cannot
     * mix builds. Only the displayed text at each bound header coordinate is needed.
     *
     * @param  non-empty-list<array-key>         $nodes Authorized node IDs
     * @return array<array-key, CatalogMetadata>
     */
    public function catalogs(array $nodes): array
    {
        $rows = $this->readyHeads()->whereIn('document.node_id', $nodes)
            ->join($this->schema->table('nodes').' as node', 'node.id', '=', 'document.node_id')
            ->join($this->schema->table('drives').' as drive', 'drive.id', '=', 'node.drive_id')
            ->whereNull('node.trashed_at')->whereIn('drive.status', [DriveStatus::Active->value, DriveStatus::Archived->value])
            ->join($this->schema->table('sheets_projection_sheets').' as sheet', 'sheet.build_id', '=', 'build.id')
            ->leftJoin($this->schema->table('sheets_projection_tables').' as tbl', static function (JoinClause $join): void {
                $join->on('tbl.build_id', '=', 'sheet.build_id')->on('tbl.sheet_id', '=', 'sheet.sheet_id');
            })
            ->leftJoin($this->schema->table('sheets_projection_columns').' as col', static function (JoinClause $join): void {
                $join->on('col.build_id', '=', 'tbl.build_id')->on('col.table_id', '=', 'tbl.table_id');
            })
            ->leftJoin($this->schema->table('sheets_projection_cells').' as header', static function (JoinClause $join): void {
                $join->on('header.build_id', '=', 'tbl.build_id')->on('header.sheet_id', '=', 'tbl.sheet_id')
                    ->on('header.row_no', '=', 'tbl.header_row')->on('header.column_no', '=', 'col.column_no');
            })
            ->select(['document.node_id', 'build.generation', 'build.source_position', 'build.source_sha256',
                'sheet.sheet_id', 'tbl.table_id', 'col.column_id'])
            ->selectRaw('substr(sheet.title, 1, 255) as title, substr(header.display_text, 1, 255) as header_text')
            ->orderBy('document.node_id')->orderBy('sheet.ordinal')->orderBy('tbl.table_id')->orderBy('col.column_no')
            ->limit(10_001)->get();
        if ($rows->count() > 10_000) {
            throw new WorkbookProblem('limit_exceeded', 413);
        }

        $catalogs = [];
        foreach ($rows as $row) {
            if ((!is_string($row->node_id) && !is_int($row->node_id)) || !is_string($row->sheet_id) || !is_string($row->title)
                || !is_numeric($row->generation) || !is_numeric($row->source_position) || !is_string($row->source_sha256)) {
                continue;
            }
            $node = $row->node_id;
            $catalogs[$node] ??= [
                'marker' => new WorkbookMarker((int) $row->generation, (int) $row->source_position, $row->source_sha256),
                'sheets' => [], 'tables' => [],
            ];
            $catalogs[$node]['sheets'][$row->sheet_id] = $row->title;
            if (is_string($row->table_id)) {
                $catalogs[$node]['tables'][$row->table_id] ??= ['sheet_id' => $row->sheet_id, 'columns' => []];
                if (is_string($row->column_id)) {
                    $catalogs[$node]['tables'][$row->table_id]['columns'][$row->column_id] =
                        is_string($row->header_text) && $row->header_text !== '' ? $row->header_text : $row->column_id;
                }
            }
        }

        return $catalogs;
    }

    /**
     * Find any ready projection build matching an immutable workbook snapshot (used for pinned revision reads).
     *
     * @return ProjectionHead|null
     */
    public function findBySnapshot(string $document, int $generation, int $position, string $sha256): ?array
    {
        $db = $this->database->connection();
        $build = $db->table($this->schema->table('sheets_projection_builds').' as build')->useWritePdo()
            ->where('build.document_id', $document)
            ->where('build.generation', $generation)
            ->where('build.source_position', $position)
            ->where('build.source_sha256', $sha256)
            ->where('build.state', 'ready')
            ->where('build.projector_version', self::VERSION)
            ->where('build.profile_id', WorkbookCodec::PROFILE)
            ->whereColumn('build.calculated_position', 'build.source_position')
            ->whereNotNull('build.snapshot')
            ->orderByDesc('build.created_at')
            ->first(['build.id', 'build.generation', 'build.source_position', 'build.source_sha256']);

        if ($build === null || !is_string($build->id) || !is_numeric($build->generation)
            || !is_numeric($build->source_position) || !is_string($build->source_sha256)) {
            return null;
        }

        return [
            'id' => $build->id,
            'marker' => new WorkbookMarker((int) $build->generation, (int) $build->source_position, $build->source_sha256),
            'protocol' => null,
        ];
    }

    public function snapshot(string $build): ?stdClass
    {
        $bytes = $this->query('builds')->where('id', $build)->value('snapshot');
        $snapshot = is_string($bytes) ? StrictJson::decode($bytes) : null;

        return $snapshot instanceof stdClass ? $snapshot : null;
    }

    public function binding(string $build, string $id): stdClass
    {
        $table = $this->query('tables')->where('build_id', $build)->where('table_id', $id)
            ->first(['sheet_id', 'header_row']);
        if ($table === null || !is_string($table->sheet_id) || !is_numeric($table->header_row)) {
            throw new WorkbookProblem('unknown_target', 422);
        }
        $binding = (object) ['table_id' => $id, 'sheet_id' => $table->sheet_id, 'header_row' => (int) $table->header_row];
        foreach (['column', 'row'] as $axis) {
            $records = $this->query($axis.'s')->where('build_id', $build)->where('table_id', $id)
                ->orderBy('ordinal')->get([$axis.'_id', $axis.'_no']);
            $binding->{$axis.'s'} = $records->map(static fn (stdClass $record): stdClass => (object) [
                $axis.'_id' => $record->{$axis.'_id'}, $axis => self::int($record->{$axis.'_no'}),
            ])->all();
        }

        return $binding;
    }

    /**
     * @param  ProjectionHead           $head
     * @param  array<string, Rectangle> $ranges
     * @param  list<int>                $rows
     * @param  list<int>                $columns
     * @return list<stdClass>
     */
    public function ranges(array $head, string $sheet, array $ranges, int $limit, array $rows = [], array $columns = []): array
    {
        if ($ranges === []) {
            return [];
        }
        $build = $head['id'];
        $dimensions = $this->query('sheets')->where('build_id', $build)->where('sheet_id', $sheet)
            ->first(['row_count', 'column_count', 'empty_formats']);
        $maxRow = self::int($dimensions->row_count ?? null);
        $maxColumn = self::int($dimensions->column_count ?? null);
        $rawFormats = $dimensions->empty_formats ?? null;
        $formats = is_string($rawFormats) ? json_decode($rawFormats, flags: JSON_THROW_ON_ERROR) : null;
        $rowFormats = $formats instanceof stdClass && ($formats->row ?? null) instanceof stdClass ? $formats->row : new stdClass;
        $columnFormats = $formats instanceof stdClass && ($formats->column ?? null) instanceof stdClass ? $formats->column : new stdClass;
        $defaultFormat = $formats instanceof stdClass ? ($formats->default ?? null) : null;
        foreach ($ranges as [$firstRow, $firstColumn, $lastRow, $lastColumn]) {
            if (($lastRow - $firstRow + 1) * ($lastColumn - $firstColumn + 1) > $limit) {
                throw new WorkbookProblem('limit_exceeded', 413);
            }
            if ($lastRow > $maxRow || $lastColumn > $maxColumn) {
                throw new WorkbookProblem('unknown_target', 422);
            }
        }

        $query = $this->query('cells')->where('build_id', $build)->where('sheet_id', $sheet);
        if (count($ranges) === 1) {
            [$firstRow, $firstColumn, $lastRow, $lastColumn] = reset($ranges);
            $query->whereBetween('row_no', [$firstRow, $lastRow])->whereBetween('column_no', [$firstColumn, $lastColumn]);
        } else {
            $query->whereIntegerInRaw('row_no', $rows)->whereIntegerInRaw('column_no', $columns);
        }
        $cells = [];
        foreach ($query->get() as $cell) {
            $cells[self::int($cell->row_no)][self::int($cell->column_no)] = $cell;
        }

        $result = [];
        foreach ($ranges as $range => [$firstRow, $firstColumn, $lastRow, $lastColumn]) {
            $readback = [];
            for ($row = $firstRow; $row <= $lastRow; $row++) {
                for ($column = $firstColumn; $column <= $lastColumn; $column++) {
                    $cell = $cells[$row][$column] ?? null;
                    $literal = self::scalar($cell->literal ?? null);
                    $format = $cell === null ? ($rowFormats->{(string) $row} ?? $columnFormats->{(string) $column} ?? $defaultFormat)
                        : ($cell->number_format ?? null);
                    $readback[] = (object) [
                        'sheet_id' => $sheet, 'a1' => self::address($column, $row), 'row' => $row, 'column' => $column,
                        'formula' => $cell->formula ?? null,
                        'value' => $cell->calc_error ?? self::scalar($cell->calculated ?? $cell->spill_value ?? null) ?? $literal,
                        'literal' => $literal, 'calc_error' => $cell->calc_error ?? null,
                        'number_format' => is_string($format) ? $format : null, 'display_text' => $cell->display_text ?? '',
                        'calculated_position' => $head['marker']->position,
                    ];
                }
            }
            $result[] = (object) ['sheet_id' => $sheet, 'range' => $range, 'cells' => $readback];
        }

        return $result;
    }

    /** @return Rectangle|null */
    public static function bounds(string $range): ?array
    {
        if (preg_match('/^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/D', $range, $parts) !== 1) {
            return null;
        }
        $firstRow = (int) $parts[2];
        $firstColumn = self::columnNumber($parts[1]);
        $lastRow = (int) ($parts[4] ?? $parts[2]);
        $lastColumn = self::columnNumber($parts[3] ?? $parts[1]);

        return $lastRow >= $firstRow && $lastColumn >= $firstColumn
            ? [$firstRow, $firstColumn, $lastRow, $lastColumn] : null;
    }

    public static function address(int $column, int $row): string
    {
        $letters = '';
        while ($column > 0) {
            $column--;
            $letters = chr(65 + $column % 26).$letters;
            $column = intdiv($column, 26);
        }

        return $letters.$row;
    }

    private static function columnNumber(string $letters): int
    {
        $column = 0;
        foreach (str_split($letters) as $letter) {
            $column = $column * 26 + ord($letter[0]) - 64;
        }

        return $column;
    }

    private function query(string $entity): Builder
    {
        return $this->table($this->database->connection(), $entity)->useWritePdo();
    }

    public function table(Connection $db, string $entity): Builder
    {
        return $db->table($this->schema->table('sheets_projection_'.$entity));
    }

    private static function int(mixed $value): int
    {
        return is_numeric($value) ? (int) $value : 0;
    }

    private static function scalar(mixed $value): bool|float|int|string|null
    {
        $decoded = is_string($value) ? json_decode($value, flags: JSON_THROW_ON_ERROR) : $value;

        return is_scalar($decoded) ? $decoded : null;
    }
}
