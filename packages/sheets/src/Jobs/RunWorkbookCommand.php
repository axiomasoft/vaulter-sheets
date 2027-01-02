<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Jobs;

use Illuminate\Contracts\Queue\ShouldBeUnique;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use stdClass;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Sheets\Actions\CommitWorkbookCommand;
use Vaulter\Sheets\Contracts\WorkbookRecoveryContext;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Runtime\StrictJson;

final class RunWorkbookCommand implements ShouldBeUnique, ShouldQueue
{
    use Queueable;

    public int $timeout = 45;

    public int $uniqueFor = 60;

    public function __construct(public readonly string $record)
    {
        $connection = config('vaulter-sheets.queue_connection', 'sheets-commands');
        $this->onConnection(is_string($connection) ? $connection : 'sheets-commands');
        $this->onQueue('sheets-commands');
    }

    public function uniqueId(): string
    {
        return $this->record;
    }

    public function handle(SchemaHelpers $schema, WorkbookRecoveryContext $resolver, CommitWorkbookCommand $commit): void
    {
        $row = $schema->dbConnection()->table($schema->table('sheets_commands'))->where('id', $this->record)->where('state', 'running')->first();
        if (!$row instanceof stdClass || !is_string($row->intent ?? null)) {
            return;
        }
        $intent = StrictJson::decode($row->intent);
        if (!$intent instanceof stdClass || property_exists($intent, 'guarded')) {
            return;
        }
        $nodeId = is_string($intent->node_id ?? null) ? $intent->node_id : '';
        $ifMatch = is_string($intent->if_match ?? null) ? $intent->if_match : null;
        if ($nodeId === '') {
            return;
        }
        WorkbookRecoveryScope::run($row, $nodeId, $resolver,
            static function (DriveContext $context) use ($nodeId, $ifMatch, $intent, $commit): void {
                $commit->execute($context, $nodeId, WorkbookCommand::fromWire($intent, $ifMatch));
            });
    }
}
