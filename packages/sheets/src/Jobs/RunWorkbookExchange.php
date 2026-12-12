<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Jobs;

use Illuminate\Contracts\Queue\ShouldBeUnique;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use stdClass;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Sheets\Contracts\WorkbookRecoveryContext;
use Vaulter\Sheets\Exchange\WorkbookExchange;
use Vaulter\Sheets\Runtime\StrictJson;
use Vaulter\Sheets\Runtime\WireException;

final class RunWorkbookExchange implements ShouldBeUnique, ShouldQueue
{
    use Queueable;

    public int $timeout = 60;

    public int $uniqueFor = 60;

    public function __construct(public readonly string $record)
    {
        $connection = config('vaulter-sheets.exchange.queue_connection', 'sheets-exchange');
        $this->onConnection(is_string($connection) && $connection !== '' ? $connection : 'sheets-exchange');
        $this->onQueue('sheets-exchange');
    }

    public function uniqueId(): string
    {
        return $this->record;
    }

    public function handle(SchemaHelpers $schema, WorkbookRecoveryContext $resolver, WorkbookExchange $exchange): void
    {
        if (preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iD', $this->record) !== 1) {
            return;
        }
        $row = $schema->dbConnection()
            ->table($schema->table('sheets_exchange_jobs'))
            ->where('id', $this->record)
            ->whereIn('state', ['queued', 'running'])
            ->first();
        if (!$row instanceof stdClass || !is_string($row->options ?? null)) {
            return;
        }
        try {
            $options = StrictJson::decode($row->options);
        } catch (WireException) {
            return;
        }
        $node = $options instanceof stdClass ? ($options->_node_id ?? null) : null;
        if (!is_string($node) || $node === '') {
            return;
        }

        $jobId = $row->id ?? null;
        if (!is_string($jobId) || $jobId === '') {
            return;
        }

        WorkbookRecoveryScope::run($row, $node, $resolver,
            static function (DriveContext $context) use ($jobId, $exchange): void {
                $exchange->process($jobId, $context);
            });
    }
}
