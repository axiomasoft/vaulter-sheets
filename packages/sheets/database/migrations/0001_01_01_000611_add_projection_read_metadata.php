<?php

declare(strict_types=1);

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Vaulter\Schema\SchemaHelpers;

return new class extends Migration
{
    public function up(): void
    {
        $schema = app(SchemaHelpers::class);
        $db = $schema->schemaConnection();

        $builds = $schema->table('sheets_projection_builds');
        if (!$db->hasColumn($builds, 'snapshot')) {
            $db->table($builds, static function (Blueprint $table): void {
                $table->text('snapshot')->nullable();
            });
        }

        $sheets = $schema->table('sheets_projection_sheets');
        $missingSheetCols = array_values(array_filter(
            ['row_count', 'column_count', 'empty_formats'],
            static fn (string $col): bool => !$db->hasColumn($sheets, $col),
        ));
        if ($missingSheetCols !== []) {
            $db->table($sheets, static function (Blueprint $table) use ($missingSheetCols): void {
                if (in_array('row_count', $missingSheetCols, true)) {
                    $table->integer('row_count')->nullable();
                }
                if (in_array('column_count', $missingSheetCols, true)) {
                    $table->integer('column_count')->nullable();
                }
                if (in_array('empty_formats', $missingSheetCols, true)) {
                    $table->text('empty_formats')->nullable();
                }
            });
        }

        $tables = $schema->table('sheets_projection_tables');
        if (!$db->hasColumn($tables, 'header_row')) {
            $db->table($tables, static function (Blueprint $table): void {
                $table->integer('header_row')->nullable();
            });
        }

        foreach (['columns', 'rows'] as $axis) {
            $axisTable = $schema->table('sheets_projection_'.$axis);
            if (!$db->hasColumn($axisTable, 'ordinal')) {
                $db->table($axisTable, static function (Blueprint $table): void {
                    $table->integer('ordinal')->nullable();
                });
            }
        }
    }

    public function down(): void
    {
        $schema = app(SchemaHelpers::class);
        $db = $schema->schemaConnection();
        foreach ([
            'builds' => ['snapshot'], 'sheets' => ['row_count', 'column_count', 'empty_formats'],
            'tables' => ['header_row'], 'columns' => ['ordinal'], 'rows' => ['ordinal'],
        ] as $entity => $columns) {
            $tableName = $schema->table('sheets_projection_'.$entity);
            $present = array_values(array_filter($columns, static fn (string $col): bool => $db->hasColumn($tableName, $col)));
            if ($present !== []) {
                $db->table($tableName, static function (Blueprint $table) use ($present): void {
                    $table->dropColumn($present);
                });
            }
        }
    }
};
