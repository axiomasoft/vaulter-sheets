<?php

declare(strict_types=1);

use Illuminate\Container\Container;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Schema\VaulterMigration;
use Vaulter\Sheets\Schema\SheetsSchema;

return new class extends VaulterMigration
{
    public function up(): void
    {
        $schema = Container::getInstance()->make(SchemaHelpers::class);
        if (!$schema->schemaConnection()->hasTable($schema->table('collaboration_updates'))) {
            return;
        }

        Container::getInstance()->make(SheetsSchema::class)->create('sheets_realtime_links');
    }

    public function down(): void
    {
        Container::getInstance()->make(SheetsSchema::class)->drop('sheets_realtime_links');
    }
};
