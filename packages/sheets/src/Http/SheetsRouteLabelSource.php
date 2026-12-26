<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Http;

use Packman\Attributes\Internal;
use Vaulter\Contracts\Routing\RouteLabelSource;

/**
 * Metric labels for Vaulter Sheets HTTP routes, consumed by core's RecordVaulterRequestMetrics middleware.
 */
#[Internal]
final readonly class SheetsRouteLabelSource implements RouteLabelSource
{
    /** @return array<string, string> */
    public function operations(): array
    {
        return [
            'vaulter.sheets.v1.workbooks.import' => 'sheets_provision',
            'vaulter.sheets.v1.workbooks.from_template' => 'sheets_provision',
            'vaulter.sheets.v1.show' => 'sheets_read',
            'vaulter.sheets.v1.commit' => 'sheets_write',
            'vaulter.sheets.v1.status' => 'sheets_read',
            'vaulter.sheets.v1.ranges' => 'sheets_read',
            'vaulter.sheets.v1.references' => 'sheets_read',
            'vaulter.sheets.v1.exchanges.register' => 'sheets_exchange',
            'vaulter.sheets.v1.exchanges.status' => 'sheets_exchange',
            'vaulter.sheets.v1.exchanges.download' => 'sheets_exchange',
            'vaulter.sheets.realtime.session' => 'sheets_realtime_session',
            'vaulter.sheets.realtime.profile' => 'sheets_realtime_profile',
            'vaulter.sheets.realtime.owner.ready' => 'sheets_realtime_owner',
            'vaulter.sheets.realtime.owner.call' => 'sheets_realtime_owner',
        ];
    }

    /** @return list<array{methods: list<string>, pattern: string, operation: string}> */
    public function operationPaths(): array
    {
        return [
            ['methods' => ['POST'], 'pattern' => 'drives/{id}/workbooks/import', 'operation' => 'sheets_provision'],
            ['methods' => ['POST'], 'pattern' => 'drives/{id}/workbooks/from-template', 'operation' => 'sheets_provision'],
            ['methods' => ['GET'], 'pattern' => 'workbooks/{id}', 'operation' => 'sheets_read'],
            ['methods' => ['POST'], 'pattern' => 'workbooks/{id}/commands', 'operation' => 'sheets_write'],
            ['methods' => ['GET'], 'pattern' => 'workbooks/{id}/commands/{id}', 'operation' => 'sheets_read'],
            ['methods' => ['GET'], 'pattern' => 'workbooks/{id}/ranges', 'operation' => 'sheets_read'],
            ['methods' => ['GET'], 'pattern' => 'workbooks/{id}/references', 'operation' => 'sheets_read'],
            ['methods' => ['POST'], 'pattern' => 'workbooks/{id}/exchanges', 'operation' => 'sheets_exchange'],
            ['methods' => ['GET'], 'pattern' => 'workbooks/{id}/exchanges/{id}', 'operation' => 'sheets_exchange'],
            ['methods' => ['GET'], 'pattern' => 'workbooks/{id}/exchanges/{id}/download', 'operation' => 'sheets_exchange'],
            ['methods' => ['POST'], 'pattern' => 'workbooks/{id}/realtime/session', 'operation' => 'sheets_realtime_session'],
            ['methods' => ['PUT'], 'pattern' => 'workbooks/{id}/realtime/profile', 'operation' => 'sheets_realtime_profile'],
            ['methods' => ['POST'], 'pattern' => 'realtime/owner/ready', 'operation' => 'sheets_realtime_owner'],
            ['methods' => ['POST'], 'pattern' => 'realtime/owner/{id}', 'operation' => 'sheets_realtime_owner'],
        ];
    }

    /** @return array<string, string> */
    public function throttled(): array
    {
        return [];
    }
}
