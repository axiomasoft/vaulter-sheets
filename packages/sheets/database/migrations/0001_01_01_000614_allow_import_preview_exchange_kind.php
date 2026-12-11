<?php

declare(strict_types=1);

use Illuminate\Container\Container;
use Illuminate\Database\Connection;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Schema\VaulterMigration;

return new class extends VaulterMigration
{
    public function up(): void
    {
        Container::getInstance()->make(VaulterDatabase::class)->transaction(function (Connection $db): void {
            if ($db->getDriverName() !== 'pgsql') {
                return;
            }
            $table = $this->table('sheets_exchange_jobs');
            $wrapped = $db->getQueryGrammar()->wrapTable($table);
            $constraint = $db->getQueryGrammar()->wrap($table.'_kind_check');
            $db->statement("ALTER TABLE {$wrapped} DROP CONSTRAINT IF EXISTS {$constraint}");
            $db->statement("ALTER TABLE {$wrapped} ADD CONSTRAINT {$constraint} CHECK (kind IN ('import','import_preview','export'))");
        });
    }

    public function down(): void
    {
        Container::getInstance()->make(VaulterDatabase::class)->transaction(function (Connection $db): void {
            if ($db->getDriverName() !== 'pgsql') {
                return;
            }
            $table = $this->table('sheets_exchange_jobs');
            $wrapped = $db->getQueryGrammar()->wrapTable($table);
            $constraint = $db->getQueryGrammar()->wrap($table.'_kind_check');
            $db->statement("ALTER TABLE {$wrapped} DROP CONSTRAINT IF EXISTS {$constraint}");
            $db->statement("ALTER TABLE {$wrapped} ADD CONSTRAINT {$constraint} CHECK (kind IN ('import','export'))");
        });
    }
};
