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
        $cells = $schema->table('sheets_projection_cells');
        if (!$db->hasColumn($cells, 'spill_value')) {
            $db->table($cells, static function (Blueprint $table): void {
                $table->jsonb('spill_value')->nullable();
            });
        }
    }

    public function down(): void
    {
        $schema = app(SchemaHelpers::class);
        $db = $schema->schemaConnection();
        $cells = $schema->table('sheets_projection_cells');
        // A later upgrade must rebuild projections whose spill values were dropped.
        $spillAwareBuilds = $schema->dbConnection()->table($schema->table('sheets_projection_builds'))
            ->where('projector_version', '>=', 2)->select('id');
        $schema->dbConnection()->table($schema->table('sheets_projection_heads'))->whereIn('build_id', $spillAwareBuilds)->delete();
        if ($db->hasColumn($cells, 'spill_value')) {
            $db->table($cells, static function (Blueprint $table): void {
                $table->dropColumn('spill_value');
            });
        }
    }
};
