<?php

declare(strict_types=1);

use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Tests\TestCase;
use Vaulter\Testing\Fixtures\TestUser;

// Commands open their own outermost transaction. This process uses a fresh in-memory SQLite database.
uses(TestCase::class);

it('commits set_formula through the built CLI runtime in a clean consumer', function (): void {
    config(['vaulter-sheets.runtime_command' => ['node', getenv('SHEETS_TEST_RUNTIME')]]);
    $this->actingAs((new TestUser)->forceFill(['id' => 1]));
    $drive = Vaulter::drive(DriveTestHelpers::host())->model()->getKey();
    $workbook = WorkbookCodec::blank()->toArray();
    $sheetId = $workbook['native']['sheetOrder'][0];
    $nodeId = (string) $this->postJson(V1::url('drives/'.$drive.'/documents'), [
        'name' => 'Smoke.xlsx',
        'type' => 'vaulter/spreadsheet',
        'content' => $workbook,
    ])->assertCreated()->json('data.id');

    $head = $this->getJson('/api/vaulter-sheets/v1/workbooks/'.$nodeId)->assertOk();
    $this->postJson('/api/vaulter-sheets/v1/workbooks/'.$nodeId.'/commands', [
        'command_id' => 'consumer-formula-smoke',
        'expected_generation' => $head->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [
            ['kind' => 'set_number', 'sheet_id' => $sheetId, 'row' => 1, 'column' => 1, 'expected' => null, 'value' => 21],
            ['kind' => 'set_formula', 'sheet_id' => $sheetId, 'row' => 1, 'column' => 2, 'expected' => null, 'formula' => '=A1*2'],
        ],
    ], ['If-Match' => $head->headers->get('ETag')])->assertOk();

    $range = $this->getJson('/api/vaulter-sheets/v1/workbooks/'.$nodeId.'/ranges?sheet_id='.$sheetId.'&range=B1:B1')->assertOk();
    expect((float) $range->json('data.0.cells.0.value'))->toBe(42.0);
});
