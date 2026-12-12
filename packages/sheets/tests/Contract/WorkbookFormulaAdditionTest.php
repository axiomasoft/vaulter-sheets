<?php

declare(strict_types=1);

use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Sheets\Contracts\WorkbookFormulaAddition;
use Vaulter\Sheets\Contracts\WorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookRangeReader;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Testing\Fixtures\TestUser;

beforeEach(function (): void {
    $this->artisan('migrate:fresh')->assertSuccessful();
    $this->actingAs((new TestUser)->forceFill(['id' => 1]));
    $drive = Vaulter::drive(DriveTestHelpers::host())->model();
    $this->context = DriveContext::system($drive, 'formula-addition-test');
    $runtime = dirname(__DIR__, 3).'/runtime';
    config(['vaulter-sheets.runtime_command' => ['node', $runtime.'/src/cli.ts']]);
    $this->fixture = $runtime.'/tests/fixtures/';
    $this->node = $this->postJson(V1::url('drives/'.$drive->getKey().'/documents'), [
        'name' => 'Budget', 'type' => 'vaulter/spreadsheet',
        'content' => json_decode(file_get_contents($this->fixture.'budget-v2.json'), true, flags: JSON_THROW_ON_ERROR),
    ])->assertCreated()->json('data.id');
});

it('adds selected budget rows and persists the applied bindings in the owner receipt', function (): void {
    $owner = app(WorkbookOperations::class);
    expect($owner)->toBeInstanceOf(WorkbookFormulaAddition::class)->toBeInstanceOf(WorkbookRangeReader::class);
    $prepared = $owner->prepareAddition($this->context, $this->node, 'monthly', 'expenses', 'rent', 'utilities');
    expect($prepared['command']->expression->op)->toBe('add')
        ->and($prepared['command']->scope)->toBe('fixed_members');
    $command = new WorkbookCommand('budget-add', 'revalidate_by_id', $prepared['marker']->generation, null, [
        json_decode(file_get_contents($this->fixture.'owner-add.json'), flags: JSON_THROW_ON_ERROR),
    ]);
    $receipt = $owner->commit($this->context, $this->node, $command);
    expect($receipt['state'])->toBe('committed')
        ->and($receipt['checks']->formula_bindings->rows[0])->toEqual((object) [
            'row_id' => 'jan', 'row' => 2, 'left_column' => 3, 'right_column' => 4, 'destination_column' => 5,
        ])
        ->and(array_column($receipt['checks']->cells, 'formula'))->toBe(['=C2+D2', '=C3+D3'])
        ->and(array_column($receipt['checks']->cells, 'value'))->toBe([450, 390]);
    expect($owner->commit($this->context, $this->node, $command)['receipt_id'])->toBe($receipt['receipt_id'])
        ->and($owner->verify($this->context, $this->node, $command->id)['marker']['position'])->toBe($receipt['marker']->position);

    $old = $owner->prepareFormula($this->context, $this->node, 'monthly', 'balance', 'income', 'rent', 'fixed_members');
    $old['command']->row_ids = ['jan', 'feb'];
    $old['command']->expected_destination = [null, null];
    $legacy = $owner->commit($this->context, $this->node, new WorkbookCommand(
        'budget-subtract', 'revalidate_by_id', $old['marker']->generation, null, [$old['command']],
    ));
    expect(array_column($legacy['checks']->cells, 'value'))->toBe([600, 550])
        ->and(isset($legacy['checks']->formula_bindings))->toBeFalse()
        ->and(array_column($owner->readMarkedRange($this->context, $this->node, 'budget', 'E2:F4', 6)['ranges'][0]->cells, 'value'))
        ->toBe([450, 600, 390, 550, 77, 88]);
});

it('preserves boolean destination preconditions when filling over native 0 and 1 values', function (): void {
    $owner = app(WorkbookOperations::class);
    $catalog = $owner->catalog($this->context, $this->node);
    $result = $owner->commit($this->context, $this->node, new WorkbookCommand(
        'boolean-destinations', 'rebase_cells', $catalog['marker']->generation, $catalog['etag'],
        [
            (object) ['kind' => 'set_boolean', 'sheet_id' => 'budget', 'row' => 2, 'column' => 5, 'expected' => null, 'value' => false],
            (object) ['kind' => 'set_boolean', 'sheet_id' => 'budget', 'row' => 3, 'column' => 5, 'expected' => null, 'value' => true],
        ],
    ));
    expect($result['state'])->toBe('committed');

    $prepared = $owner->prepareFormula($this->context, $this->node, 'monthly', 'expenses', 'rent', 'utilities', 'fixed_members');
    $command = $prepared['command'];
    expect(array_slice($command->expected_destination, 0, 2))->toEqual([(object) ['boolean' => false], (object) ['boolean' => true]]);
    $command->row_ids = array_slice($command->row_ids, 0, 2);
    $command->expected_destination = array_slice($command->expected_destination, 0, 2);
    $receipt = $owner->commit($this->context, $this->node, new WorkbookCommand(
        'fill-over-boolean', 'revalidate_by_id', $prepared['marker']->generation, null, [$command],
    ));
    expect($receipt['state'])->toBe('committed')
        ->and(array_column($receipt['checks']->cells, 'value'))->toBe([350, 310]);
});

it('rejects a permuted runtime receipt atomically and can retry the same ID', function (): void {
    $runtime = app(WorkbookRuntime::class);
    $state = (object) ['permute' => true];
    app()->instance(WorkbookRuntime::class, Mockery::mock(WorkbookRuntime::class)->shouldReceive('exchange')
        ->andReturnUsing(static function (stdClass $request) use ($runtime, $state): stdClass {
            $response = $runtime->exchange($request);
            if ($state->permute && $request->operation === 'apply') {
                $response->checks->cells = array_reverse($response->checks->cells);
            }

            return $response;
        })->getMock());

    $owner = app(WorkbookOperations::class);
    $marker = $owner->catalog($this->context, $this->node)['marker'];
    $command = new WorkbookCommand('permuted-proof', 'revalidate_by_id', $marker->generation, null, [
        json_decode(file_get_contents($this->fixture.'owner-add.json'), flags: JSON_THROW_ON_ERROR),
    ]);
    expect(fn () => $owner->commit($this->context, $this->node, $command))
        ->toThrow(static function (WorkbookProblem $problem): void {
            expect($problem->problem)->toBe('runtime_failed');
        });
    expect($owner->catalog($this->context, $this->node)['marker'])->toEqual($marker)
        ->and($owner->status($this->context, $this->node, $command->id)['state'])->toBe('running');
    $state->permute = false;
    $outcome = $owner->commit($this->context, $this->node, $command);
    expect($outcome['state'])->toBe('committed')
        ->and($outcome['marker']->position)->toBe($marker->position + 1)
        ->and(array_column($outcome['checks']->cells, 'value'))->toBe([450, 390]);
});
