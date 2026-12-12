<?php

declare(strict_types=1);

use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Database\Events\TransactionBeginning;
use Illuminate\Database\Events\TransactionCommitted;
use Illuminate\Http\Request;
use Vaulter\Database\VaulterDatabase;

/** Extend the same two-sheet budget used by the browser and realtime tests. */
function officeBenchmarkBook(array $fixture, Request $request): array
{
    $size = $request->integer('bench_cells');
    $percent = $request->integer('bench_percent');
    abort_unless(in_array($size, [1000, 10000, 100000], true) && in_array($percent, [1, 10], true), 422);
    $stride = $request->boolean('bench_sparse') ? 4 : 1;
    $detail = &$fixture['native']['sheets']['detail'];
    $detail['columnCount'] = 100 * $stride;
    $detail['rowCount'] = max(100, 4 + intdiv($size, 100) * $stride);
    // Four header cells, two detail rows and two summary cells are already present.
    // D3 and Summary!B2 are the two existing direct/transitive dependants of C3.
    $dependent = intdiv($size * $percent, 100) - 2;
    for ($index = 0; $index < $size - 14; $index++) {
        $row = 3 + intdiv($index, 100) * $stride;
        $column = ($index % 100) * $stride;
        $detail['cellData'][$row][$column] = $index < $dependent
            ? ['t' => 2, 'v' => 5 + $index, 'f' => '=C3+'.$index]
            : ['t' => 2, 'v' => $index];
    }

    return $fixture;
}

// Only the private CLI-server fixture uses this wrapper and log. Keep actual owner writes intact.
$officeProbe = (string) getenv('SHEETS_BENCH_DIR');
config([
    'vaulter-sheets.runtime_command' => ['node', __DIR__.'/runtime.mjs', $officeProbe.'/runtime.jsonl'],
]);
// The CLI server passes an origin-form REQUEST_URI: the path is everything before the query.
$officePath = strtok((string) ($_SERVER['REQUEST_URI'] ?? ''), '?');
if (!is_string($officePath) || !str_ends_with($officePath, '/owner/append')) {
    return;
}

$started = hrtime(true);
$stats = (object) [
    'transactionMs' => [], 'receiptTransaction' => null, 'lockingQueryMs' => 0.0, 'writeQueryMs' => 0.0, 'queries' => 0,
];
$db = app(VaulterDatabase::class)->connection();
$db->listen(static function (QueryExecuted $event) use ($stats): void {
    $stats->queries++;
    if (preg_match('/^\s*insert into "v_sheets_commands"/i', $event->sql)) {
        $stats->receiptTransaction = count($stats->transactionMs);
    }
    if (preg_match('/\bfor\s+(?:no\s+key\s+)?update\b/i', $event->sql)) {
        $stats->lockingQueryMs += $event->time;
    }
    if (preg_match('/^\s*(insert|update|delete)\b/i', $event->sql)) {
        $stats->writeQueryMs += $event->time;
    }
});
$events = $db->getEventDispatcher();
$begin = null;
$events->listen(TransactionBeginning::class, static function ($event) use ($db, &$begin): void {
    if ($event->connection === $db && $db->transactionLevel() === 1) {
        $begin = hrtime(true);
    }
});
$events->listen(TransactionCommitted::class, static function ($event) use ($db, &$begin, $stats): void {
    if ($event->connection === $db && $db->transactionLevel() === 0 && $begin !== null) {
        $stats->transactionMs[] = (hrtime(true) - $begin) / 1e6;
        $begin = null;
    }
});
register_shutdown_function(static function () use ($officeProbe, $stats, $started): void {
    $stats->ownerMs = (hrtime(true) - $started) / 1e6;
    $stats->ownerPeakBytes = memory_get_peak_usage(true);
    $stats->status = http_response_code();
    file_put_contents($officeProbe.'/owner.jsonl', json_encode($stats, JSON_THROW_ON_ERROR)."\n", FILE_APPEND | LOCK_EX);
});
