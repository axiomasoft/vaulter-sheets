<?php

declare(strict_types=1);

use Vaulter\Documents\DocumentsManager;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Sheets\Contracts\WorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Tests\CalculationFixture;
use Vaulter\Testing\Fixtures\TestUser;

beforeEach(function (): void {
    $this->artisan('migrate:fresh')->assertSuccessful();
    $this->actingAs((new TestUser)->forceFill(['id' => 1]));
    $handle = Vaulter::drive(DriveTestHelpers::host());
    $drive = $handle->model();
    $this->context = DriveContext::system($drive, 'calculation contract');
    if (config('vaulter-sheets.runtime_command') === ['vaulter-sheets-runtime']) {
        config(['vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts']]);
    }
    $this->fixture = CalculationFixture::load();
    $actor = DriveTestHelpers::actor($handle, 1);
    $this->node = (string) app(DocumentsManager::class)->in($handle->actingAs($actor))
        ->create('Budget', 'vaulter/spreadsheet', $this->fixture['book'])->id;
    $this->url = '/api/vaulter-sheets/v1/workbooks/'.$this->node;
});

it('refuses incomplete or stale results before returning table cells and semantic totals', function (string $fault): void {
    $runtime = app(WorkbookRuntime::class);
    $mock = Mockery::mock(WorkbookRuntime::class);
    $mock->shouldReceive('exchange')->once()->andReturnUsing(static function (stdClass $request) use ($runtime, $fault): stdClass {
        $response = $runtime->exchange($request);
        $ranges = $response->data->ranges;
        match ($fault) {
            'position' => $ranges[0]->cells[0]->calculated_position++,
            'range' => array_pop($response->data->ranges),
            'cell' => array_pop($ranges[1]->cells),
            'missing position' => data_forget($ranges[1]->cells[0], 'calculated_position'),
            'missing value' => data_forget($ranges[0]->cells[0], 'value'),
            'invalid value' => $ranges[0]->cells[0]->value = [],
            'missing formula' => data_forget($ranges[1]->cells[0], 'formula'),
        };

        return $response;
    });
    app()->instance(WorkbookRuntime::class, $mock);
    if ($fault === 'position') {
        $owner = app(WorkbookOperations::class);
        expect(fn () => $owner->readTable($this->context, $this->node, 'items'))->toThrow(WorkbookProblem::class, 'runtime_failed');

        return;
    }
    $this->getJson($this->url.'/references?table_id=items&rows=pears&columns=quantity,total')
        ->assertStatus(503)->assertJsonPath('code', 'runtime_failed')->assertJsonMissingPath('data');
})->with(['position', 'range', 'cell', 'missing position', 'missing value', 'invalid value', 'missing formula']);

it('calculates typed inputs and distinguishes the receipt from the current head', function (): void {
    $fixture = $this->fixture;
    $head = $this->getJson($this->url)->assertOk()
        ->assertJsonPath('data.marker.sha256', $fixture['base_sha256'])
        ->assertJsonPath('data.workbook.native.sheets.summary.cellData.1.1.v', $fixture['stale_summary']);
    $this->getJson($this->url.'/ranges?sheet_id=summary&range=B2')->assertOk()->assertJsonPath('data.0.cells.0.value', 35);
    $this->getJson($this->url.'/references?table_id=items&rows=pears&columns=quantity,total')
        ->assertOk()->assertJsonPath('data.cells.0.value', 3)->assertJsonPath('data.cells.1.value', 15);
    $range = $this->url.'/ranges?sheet_id=detail&range=A5:F5';
    $typed = $this->getJson($range)->assertOk()->json('data.0.cells');
    expect(array_column($typed, 'value'))->toBe($fixture['calculated'])
        ->and($typed[2]['formula'])->toBe($fixture['typed_edit']['expected'][0][2]['formula']);
    $headers = ['If-Match' => $head->headers->get('ETag')];
    $plan = ['expected_generation' => $head->json('data.marker.generation'), 'policy' => 'exact_base'];
    foreach ($fixture['mismatches'] as $index => $wrong) {
        $typedEdit = $fixture['typed_edit'];
        $typedEdit['expected'][0][$index] = $wrong;
        $this->postJson($this->url.'/commands', [
            ...$plan, 'command_id' => 'typed-conflict-'.$index, 'commands' => [$fixture['price'], $typedEdit],
        ], $headers)->assertStatus(409)->assertJsonPath('data.error.code', 'version_conflict');
        $this->getJson($this->url)->assertOk()->assertHeader('ETag', $headers['If-Match'])
            ->assertJsonPath('data.marker', $head->json('data.marker'))
            ->assertJsonPath('data.workbook', $head->json('data.workbook'));
    }

    $body = [...$plan, 'command_id' => 'price', 'commands' => [$fixture['price']]];
    $position = $head->json('data.marker.position') + 1;
    $saved = $this->postJson($this->url.'/commands', $body, $headers)->assertOk()
        ->assertJsonPath('data.command_id', 'price')
        ->assertJsonPath('data.marker.position', $position)
        ->assertJsonPath('data.marker.sha256', $fixture['candidate_sha256']);
    expect($saved->json('data.receipt_id'))->toBeString()->not->toBeEmpty();
    $this->getJson($this->url)->assertOk()->assertHeader('ETag', $saved->headers->get('ETag'))
        ->assertJsonPath('data.marker', $saved->json('data.marker'));
    foreach (['detail' => 'D3', 'summary' => 'B2'] as $sheet => $cell) {
        $this->getJson($this->url.'/ranges?sheet_id='.$sheet.'&range='.$cell.'&fields=value,number_format,calculated_position')->assertOk()
            ->assertJsonPath('data.0.cells.0.value', $fixture['expected'][$sheet])
            ->assertJsonPath('data.0.cells.0.number_format', $fixture['expected']['format'])
            ->assertJsonPath('data.0.cells.0.calculated_position', $position);
    }

    $next = [...$fixture['price'], 'expected' => ['number' => 7], 'value' => 8];
    $this->postJson($this->url.'/commands', [
        ...$plan, 'command_id' => 'next', 'commands' => [$next, $fixture['typed_edit']],
    ], ['If-Match' => $saved->headers->get('ETag')])->assertOk()->assertJsonPath('data.marker.position', $position + 1);
    $this->postJson($this->url.'/commands', $body, $headers)->assertOk()
        ->assertJsonPath('data.receipt_id', $saved->json('data.receipt_id'))
        ->assertJsonPath('data.marker.generation', $saved->json('data.marker.generation'))
        ->assertJsonPath('data.marker.position', $position)
        ->assertJsonPath('data.marker.sha256', $fixture['candidate_sha256']);
    $this->getJson($this->url)->assertOk()->assertJsonPath('data.marker.position', $position + 1)
        ->assertJsonPath('data.workbook.native.sheets.summary.cellData.1.1.v', 44);
    expect(array_column($this->getJson($range)->assertOk()->json('data.0.cells'), 'value'))
        ->toBe(['5', 5, '', 'added', null, true]);
});

it('refuses publication when the calculation proof differs from the submitted workbook', function (string $field): void {
    $runtime = app(WorkbookRuntime::class);
    $mock = Mockery::mock(WorkbookRuntime::class);
    $mock->shouldReceive('exchange')->once()->andReturnUsing(static function (stdClass $request) use ($runtime, $field): stdClass {
        $response = $runtime->exchange($request);
        if ($field === 'engine') {
            $response->workbook->profile->engine = '@univerjs/core@0.0.0';
            $response->calculation->source_sha256 = $response->candidate_sha256 = CanonicalJson::sha256($response->workbook);
        } else {
            data_set($response, $field, $field === 'calculation.state' ? 'pending' : str_repeat('0', 64));
        }

        return $response;
    });
    app()->instance(WorkbookRuntime::class, $mock);
    $head = $this->getJson($this->url)->assertOk();
    $tag = $head->headers->get('ETag');
    $this->postJson($this->url.'/commands', [
        'command_id' => 'unverified', 'expected_generation' => $head->json('data.marker.generation'),
        'policy' => 'exact_base', 'commands' => [$this->fixture['price']],
    ], ['If-Match' => $tag])->assertStatus(503)->assertJsonPath('code', 'runtime_failed');
    $this->getJson($this->url)->assertOk()->assertHeader('ETag', $tag)
        ->assertJsonPath('data.marker', $head->json('data.marker'))
        ->assertJsonPath('data.workbook', $head->json('data.workbook'));
})->with(['base_sha256', 'candidate_sha256', 'calculation.source_sha256', 'calculation.state', 'engine']);
