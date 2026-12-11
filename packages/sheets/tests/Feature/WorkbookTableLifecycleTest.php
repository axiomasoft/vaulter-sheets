<?php

declare(strict_types=1);

use Illuminate\Support\Str;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Testing\Fixtures\TestUser;

beforeEach(function (): void {
    $this->artisan('migrate:fresh')->assertSuccessful();
    $this->actor = (new TestUser)->forceFill(['id' => 1]);
    $this->actingAs($this->actor);
    $this->driveHandle = Vaulter::drive(DriveTestHelpers::host());
    $this->drive = (string) $this->driveHandle->model()->getKey();

    if (config('vaulter-sheets.runtime_command') === ['vaulter-sheets-runtime']) {
        config(['vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts']]);
    }
});

it('commits define_table, append_table_row, and sort_table via HTTP API while preserving row_ids', function (): void {
    $blank = WorkbookCodec::blank()->toArray();
    $sheetId = $blank['native']['sheetOrder'][0];
    $blank['native']['sheets'][$sheetId]['cellData'] = [
        '0' => ['0' => ['v' => 'Name', 't' => 1], '1' => ['v' => 'Amount', 't' => 1]],
        '1' => ['0' => ['v' => 'Second', 't' => 1], '1' => ['v' => 200, 't' => 2]],
    ];
    $nodeId = (string) $this->postJson(V1::url('drives/'.$this->drive.'/documents'), [
        'name' => 'TableBook '.Str::uuid(),
        'type' => 'vaulter/spreadsheet',
        'content' => $blank,
    ])->assertCreated()->json('data.id');

    $url = '/api/vaulter-sheets/v1/workbooks/'.$nodeId;
    $head = $this->getJson($url)->assertOk();
    expect($head->json('data.commands'))->toContain('define_table', 'append_table_row', 'sort_table');

    // Client-supplied new_row_ids on append_table_row must be rejected (422 invalid_command).
    $this->postJson($url.'/commands', [
        'command_id' => 'client-row-ids-rejected',
        'expected_generation' => $head->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [[
            'kind' => 'append_table_row',
            'sheet_id' => $sheetId,
            'table_id' => 'items',
            'new_row_ids' => ['hack'],
        ]],
    ], ['If-Match' => $head->headers->get('ETag')])->assertStatus(422);

    // 1. Define table + append row
    $step1 = $this->postJson($url.'/commands', [
        'command_id' => 'define-and-append',
        'expected_generation' => $head->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [
            [
                'kind' => 'define_table',
                'sheet_id' => $sheetId,
                'table_id' => 'expenses',
                'header_row' => 1,
                'columns' => [
                    ['column_id' => 'name', 'column' => 1],
                    ['column_id' => 'amount', 'column' => 2],
                ],
                'rows' => [
                    ['row_id' => 'r_high', 'row' => 2],
                ],
            ],
            [
                'kind' => 'append_table_row',
                'sheet_id' => $sheetId,
                'table_id' => 'expenses',
                'values' => [
                    ['name' => ['text' => 'First'], 'amount' => ['number' => 50]],
                ],
            ],
        ],
    ], ['If-Match' => $head->headers->get('ETag')])->assertOk();

    $reopened = $this->getJson($url)->assertOk();
    $tables = $reopened->json('data.workbook.tables');
    expect($tables)->toHaveCount(1)
        ->and($tables[0]['table_id'])->toBe('expenses')
        ->and($tables[0]['rows'])->toHaveCount(2);
    $appendedRowId = $tables[0]['rows'][1]['row_id'];
    expect($appendedRowId)->toStartWith('row_');

    // 2. Sort ascending by amount -> appended row (50) moves to row 2, 'r_high' (200) moves to row 3!
    $sorted = $this->postJson($url.'/commands', [
        'command_id' => 'sort-asc',
        'expected_generation' => $reopened->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [[
            'kind' => 'sort_table',
            'sheet_id' => $sheetId,
            'table_id' => 'expenses',
            'column_id' => 'amount',
            'direction' => 'asc',
        ]],
    ], ['If-Match' => $reopened->headers->get('ETag')])
        ->assertOk()
        ->assertJsonPath('data.structural_sheets', [$sheetId]);

    $afterSort = $this->getJson($url)->assertOk();
    $sortedRows = $afterSort->json('data.workbook.tables.0.rows');
    expect($sortedRows)->toEqual([
        ['row_id' => $appendedRowId, 'row' => 2],
        ['row_id' => 'r_high', 'row' => 3],
    ]);

    $range = $this->getJson($url.'/ranges?sheet_id='.$sheetId.'&range=A2:B3')->assertOk();
    expect($range->json('data.0.cells.0.value'))->toBe('First')
        ->and((int) $range->json('data.0.cells.1.value'))->toBe(50)
        ->and($range->json('data.0.cells.2.value'))->toBe('Second')
        ->and((int) $range->json('data.0.cells.3.value'))->toBe(200);

    // Unsafe cross-row relative formula refuses sort_table cleanly without mutating the workbook.
    $beforeUnsafeEtag = $afterSort->headers->get('ETag');
    $setFormula = $this->postJson($url.'/commands', [
        'command_id' => 'add-cross-row-formula',
        'expected_generation' => $afterSort->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [[
            'kind' => 'set_formula',
            'sheet_id' => $sheetId,
            'row' => 3,
            'column' => 2,
            'expected' => ['number' => 200],
            'formula' => '=B2+10',
        ]],
    ], ['If-Match' => $beforeUnsafeEtag])->assertOk();

    $this->postJson($url.'/commands', [
        'command_id' => 'unsafe-sort',
        'expected_generation' => $setFormula->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [[
            'kind' => 'sort_table',
            'sheet_id' => $sheetId,
            'table_id' => 'expenses',
            'column_id' => 'amount',
            'direction' => 'desc',
        ]],
    ], ['If-Match' => $setFormula->headers->get('ETag')])->assertStatus(422);
});
