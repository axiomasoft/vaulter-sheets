<?php

declare(strict_types=1);

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Vaulter\Database\VaulterDatabase;

return new class extends Migration
{
    public function up(): void
    {
        app(VaulterDatabase::class)->connection()->getSchemaBuilder()->create('equipment_acts', static function (Blueprint $table): void {
            $table->string('drive', 64);
            $table->string('request_hash', 64);
            $table->primary(['drive', 'request_hash']);
            $table->string('intent', 64);
            $table->string('template', 64);
            $table->string('workbook', 64);
            $table->string('checkpoint', 64);
            $table->string('sheet', 255);
            $table->string('row_id', 255);
            $table->string('digest', 64);
            $table->bigInteger('calculated_position');
            $table->string('node', 64)->unique()->nullable();
            $table->string('revision', 64)->nullable();
            $table->string('publisher')->nullable();
            $table->string('release_id', 64)->nullable()->unique();
            $table->string('artifact_sha256', 64)->nullable();
        });
    }

    public function down(): void
    {
        $db = app(VaulterDatabase::class)->connection();
        if ($db->table('equipment_acts')->exists()) {
            throw new LogicException('Archive and reconcile the acts before removing the mapping.');
        }
        $db->getSchemaBuilder()->drop('equipment_acts');
    }
};
