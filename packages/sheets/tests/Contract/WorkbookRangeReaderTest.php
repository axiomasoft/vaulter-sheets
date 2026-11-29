<?php

declare(strict_types=1);

use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Support\Facades\Event;
use Vaulter\Documents\Data\Snapshots\DocumentSnapshot;
use Vaulter\Documents\DocumentsManager;
use Vaulter\Documents\Events\Documents\DocumentContentUpdated;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Contracts\WorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookRangeReader;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Projections\PublishCellProjection;
use Vaulter\Sheets\Projections\ReadCellProjection;
use Vaulter\Sheets\Runtime\RuntimeWire;
use Vaulter\Testing\Fixtures\TestUser;

beforeEach(function (): void {
    $this->artisan('migrate:fresh')->assertSuccessful();
    $this->actingAs((new TestUser)->forceFill(['id' => 1]));
    $drive = Vaulter::drive(DriveTestHelpers::host())->model();
    $this->context = DriveContext::system($drive, 'marked workbook range test');
    $this->documents = app(DocumentsManager::class)->forContext($this->context);

    if (config('vaulter-sheets.runtime_command') === ['vaulter-sheets-runtime']) {
        config(['vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts']]);
    }
    $fixture = json_decode(file_get_contents(dirname(__DIR__, 3).'/runtime/tests/fixtures/apply-request.json'), true, flags: JSON_THROW_ON_ERROR);
    $this->workbook = $fixture['workbook'];
    $this->workbook['profile'] = WorkbookCodec::profile();
    $this->node = $this->postJson(V1::url('drives/'.$drive->getKey().'/documents'), [
        'name' => 'Marked range',
        'type' => 'vaulter/spreadsheet',
        'content' => $this->workbook,
    ])->assertCreated()->json('data.id');
    $this->url = '/api/vaulter-sheets/v1/workbooks/'.$this->node;
});

function moveRangeTestHead(WorkbookOperations $owner, DriveContext $context, DocumentSnapshot $state, int $expected, int $value): void
{
    $marker = new WorkbookMarker($state->epoch, $state->stateVersion, $state->content->contentHash());
    $result = Event::fakeFor(fn (): array => $owner->commit($context, $state->nodeId, new WorkbookCommand(
        'marked-range-'.$value, 'rebase_cells', $marker->generation, $marker->etag($state->nodeId),
        [(object) [
            'kind' => 'set_number', 'sheet_id' => 'detail', 'row' => 3, 'column' => 3,
            'expected' => (object) ['number' => $expected], 'value' => $value,
        ]],
    )), [DocumentContentUpdated::class]);
    expect($result['state'])->toBe('committed');
}

it('loads a six-method owner and preserves the existing HTTP range payload and defaults', function (): void {
    $legacy = new class implements WorkbookOperations
    {
        public function catalog(DriveContext $context, string $node): array
        {
            return ['fixture' => 'legacy'];
        }

        public function readTable(DriveContext $context, string $node, string $table, ?array $columns = null, ?array $rowIds = null): array
        {
            return ['table' => $table];
        }

        public function prepareFormula(DriveContext $context, string $node, string $table, string $destination, string $left, string $right, string $scope): array
        {
            return ['op' => 'subtract'];
        }

        public function commit(DriveContext $context, string $node, WorkbookCommand $command): array
        {
            return [];
        }

        public function status(DriveContext $context, string $node, string $command): array
        {
            return [];
        }

        public function verify(DriveContext $context, string $node, string $command): array
        {
            return [];
        }
    };
    app()->instance(WorkbookOperations::class, $legacy);
    $owner = app(WorkbookOperations::class);
    expect($owner)->toBe($legacy)->not->toBeInstanceOf(WorkbookRangeReader::class)
        ->and($owner->readTable($this->context, $this->node, 'items'))->toBe(['table' => 'items'])
        ->and($owner->prepareFormula($this->context, $this->node, 'items', 'total', 'quantity', 'price', 'fixed_members'))
        ->toBe(['op' => 'subtract']);
    $this->getJson($this->url)->assertOk()->assertExactJson(['data' => ['fixture' => 'legacy']]);
    $this->getJson($this->url.'/ranges?sheet_id=detail&range=D2')->assertOk()->assertExactJson(['data' => [
        ['sheet_id' => 'detail', 'range' => 'D2', 'cells' => [
            ['sheet_id' => 'detail', 'a1' => 'D2', 'row' => 2, 'column' => 4, 'value' => 20, 'formula' => '=B2*C2'],
        ]],
    ]]);
});

it('reads the indexed marker and row-major cells without using Node', function (): void {
    $state = $this->documents->content($this->node);
    expect(app(PublishCellProjection::class)->publish($this->node, $state->epoch, $state->stateVersion))->toBeTrue();
    $schema = app(SchemaHelpers::class);
    $db = $schema->dbConnection();
    $head = $db->table($schema->table('sheets_projection_heads'))->where('document_id', $state->documentId);
    expect($head->count())->toBe(1);
    $build = $head->value('build_id');
    app()->instance(WorkbookRuntime::class, Mockery::mock(WorkbookRuntime::class)->shouldNotReceive('exchange')->getMock());
    $owner = app(WorkbookOperations::class);
    expect($owner)->toBeInstanceOf(WorkbookRangeReader::class);

    $result = $owner->readMarkedRange($this->context, $this->node, 'detail', 'C2:D3', 4);
    expect($result['marker'])->toEqual(new WorkbookMarker($state->epoch, $state->stateVersion, $state->content->contentHash()));
    $part = $result['ranges'][0];
    expect($part->sheet_id)->toBe('detail')
        ->and($part->range)->toBe('C2:D3')
        ->and(array_column($part->cells, 'a1'))->toBe(['C2', 'D2', 'C3', 'D3'])
        ->and(array_column($part->cells, 'value'))->toBe([10, 20, 5, 15])
        ->and(array_column($part->cells, 'calculated_position'))->toBe(array_fill(0, 4, $result['marker']->position))
        ->and($owner->readRange($this->context, $this->node, 'detail', 'C2:D3', 4))->toEqual($result['ranges']);
    $filtered = app(WorkbookRangeReader::class)->readMarkedRange($this->context, $this->node, 'detail', 'D2', 1, ['display_text']);
    expect($filtered['ranges'][0]->cells)->toBe([
        ['sheet_id' => 'detail', 'a1' => 'D2', 'row' => 2, 'column' => 4, 'display_text' => $part->cells[1]->display_text],
    ])->and($head->value('build_id'))->toBe($build);
});

it('refuses a pending generation, a stale calculated position, and a malformed replacement', function (): void {
    $state = $this->documents->content($this->node);
    $projector = app(PublishCellProjection::class);
    $projection = app(ReadCellProjection::class);
    expect($projector->publish($this->node, $state->epoch, $state->stateVersion))->toBeTrue();
    $head = $projection->ready($state->documentId);
    $schema = app(SchemaHelpers::class);
    $db = $schema->dbConnection();
    $sync = $db->table($schema->table('document_sync_states'));
    $sync->insert([
        'document_id' => $state->documentId, 'pending_generation' => $state->epoch,
        'pending_through_seq' => 1, 'pending_protocol' => 'test-journal', 'pending_state_format' => 'test-workbook',
        'pending_schema_version' => 2,
    ]);
    expect($projection->ready($state->documentId))->toBeNull()
        ->and($projector->publish($this->node, $state->epoch, $state->stateVersion))->toBeFalse();
    $sync->where('document_id', $state->documentId)->delete();
    expect($projection->ready($state->documentId)['id'])->toBe($head['id']);

    $builds = $projection->table($db, 'builds')->where('document_id', $state->documentId);
    $builds->update(['calculated_position' => null]);
    expect($projection->ready($state->documentId))->toBeNull();

    $runtime = app(WorkbookRuntime::class);
    $broken = Mockery::mock(WorkbookRuntime::class);
    $broken->shouldReceive('exchange')->once()->andReturnUsing(static function (stdClass $request) use ($runtime): stdClass {
        $reply = $runtime->exchange($request);
        $reply->data->ranges[0]->cells[0]->calculated_position++;

        return $reply;
    });
    app()->instance(WorkbookRuntime::class, $broken);
    expect(fn () => app(PublishCellProjection::class)->publish($this->node, $state->epoch, $state->stateVersion))
        ->toThrow(WorkbookProblem::class, 'runtime_failed');
    expect($builds->pluck('id')->all())->toBe([$head['id']])
        ->and($projection->ready($state->documentId))->toBeNull();
    expect($projector->publish($this->node, $state->epoch, $state->stateVersion))->toBeTrue()
        ->and($projection->ready($state->documentId)['id'])->not->toBe($head['id']);
});

it('rebuilds an old projection and reads spill, literal, and formula cells without using Node', function (): void {
    $workbook = $this->workbook;
    $workbook['native']['sheets']['detail']['cellData'][3][1] = ['f' => '=SEQUENCE(3)'];
    $workbook['native']['sheets']['detail']['cellData'][5] = [
        2 => ['t' => 2, 'v' => 3],
        3 => ['f' => '=1+2'],
    ];
    $node = $this->documents->create('Range with spill', 'vaulter/spreadsheet', $workbook)->id;
    $state = $this->documents->content($node);
    $publisher = app(PublishCellProjection::class);
    $projection = app(ReadCellProjection::class);
    expect($publisher->publish($node, $state->epoch, $state->stateVersion))->toBeTrue();
    $old = $projection->ready($state->documentId);
    expect($old)->not->toBeNull();

    $db = app(SchemaHelpers::class)->dbConnection();
    $projection->table($db, 'builds')->where('id', $old['id'])->update(['projector_version' => 1]);
    $projection->table($db, 'cells')->where('build_id', $old['id'])->where('sheet_id', 'detail')
        ->where('row_no', 6)->where('column_no', 2)->update(['kind' => 'literal', 'literal' => '3', 'spill_value' => null]);
    expect($projection->ready($state->documentId))->toBeNull()
        ->and($publisher->publish($node, $state->epoch, $state->stateVersion))->toBeTrue();
    $ready = $projection->ready($state->documentId);
    expect($ready)->not->toBeNull()->and($ready['id'])->not->toBe($old['id']);

    app()->instance(WorkbookRuntime::class, Mockery::mock(WorkbookRuntime::class)->shouldNotReceive('exchange')->getMock());
    $cells = app(WorkbookRangeReader::class)->readMarkedRange($this->context, $node, 'detail', 'B6:D6', 3)['ranges'][0]->cells;
    expect(array_column($cells, 'value'))->toBe([3, 3, 3])
        ->and(array_column($cells, 'literal'))->toBe([null, 3, null])
        ->and(array_column($cells, 'formula'))->toBe([null, null, '=1+2']);
});

it('refuses invalid selectors, limit and physical bounds in the marked port', function (string $sheet, string $range, int $limit, int $status, string $code): void {
    expect(fn () => app(WorkbookRangeReader::class)->readMarkedRange($this->context, $this->node, $sheet, $range, $limit))
        ->toThrow(static function (WorkbookProblem $problem) use ($code, $status): void {
            expect($problem->problem)->toBe($code)->and($problem->status)->toBe($status);
        });
})->with([
    'zero maxCells' => ['detail', 'A1', 0, 422, 'invalid_command'],
    'maxCells above ceiling' => ['detail', 'A1', 10_001, 422, 'invalid_command'],
    'malformed A1' => ['detail', 'A0', 1, 422, 'invalid_command'],
    'reversed A1' => ['detail', 'B3:A1', 6, 422, 'invalid_command'],
    'cell count over budget' => ['detail', 'A1:B1', 1, 413, 'limit_exceeded'],
    'unknown sheet' => ['missing', 'A1', 1, 422, 'unknown_target'],
    'row beyond sheet' => ['detail', 'A101', 1, 422, 'unknown_target'],
    'column beyond sheet' => ['detail', 'U1', 1, 422, 'unknown_target'],
]);

it('discards indexed cells if the head moves during the projection query', function (): void {
    $schema = app(SchemaHelpers::class);
    $db = $schema->dbConnection();
    $before = $this->documents->content($this->node);
    expect(app(PublishCellProjection::class)->publish($this->node, $before->epoch, $before->stateVersion))->toBeTrue();
    $owner = app(WorkbookOperations::class);
    $after = null;
    $moving = false;
    $db->listen(function (QueryExecuted $query) use ($schema, $owner, $before, &$after, &$moving): void {
        if (!$moving && str_contains($query->sql, $schema->table('sheets_projection_cells'))) {
            $moving = true;
            moveRangeTestHead($owner, $this->context, $before, 5, 9);
            $after = $this->documents->content($this->node);
        }
    });

    $result = app(WorkbookRangeReader::class)->readMarkedRange($this->context, $this->node, 'detail', 'C3', 1);
    expect($after->stateVersion)->toBeGreaterThan($before->stateVersion)
        ->and($result['marker'])->toEqual(new WorkbookMarker($after->epoch, $after->stateVersion, $after->content->contentHash()))
        ->and($result['ranges'][0]->cells[0]->value)->toBe(9)
        ->and($result['ranges'][0]->cells[0]->calculated_position)->toBe($after->stateVersion);
});

it('shares the retry budget between projection and runtime reads', function (): void {
    $before = $this->documents->content($this->node);
    expect(app(PublishCellProjection::class)->publish($this->node, $before->epoch, $before->stateVersion))->toBeTrue();
    $schema = app(SchemaHelpers::class);
    $db = $schema->dbConnection();
    $owner = app(WorkbookOperations::class);
    $moving = false;
    $db->listen(function (QueryExecuted $query) use ($schema, $owner, $before, &$moving): void {
        if (!$moving && str_contains($query->sql, $schema->table('sheets_projection_cells'))) {
            $moving = true;
            moveRangeTestHead($owner, $this->context, $before, 5, 6);
        }
    });

    $runtime = app(WorkbookRuntime::class);
    $reads = [];
    $mock = Mockery::mock(WorkbookRuntime::class);
    $mock->shouldReceive('exchange')->andReturnUsing(function (stdClass $request) use ($runtime, $owner, &$reads): stdClass {
        $response = $runtime->exchange($request);
        $reads[] = $request->base->position;
        if (count($reads) === 1) {
            $state = $this->documents->content($this->node);
            moveRangeTestHead($owner, $this->context, $state, 6, 7);
        }

        return $response;
    });
    app()->instance(WorkbookRuntime::class, $mock);
    $reader = app(WorkbookRangeReader::class);

    expect(fn () => $reader->readMarkedRange($this->context, $this->node, 'detail', 'C3', 1))
        ->toThrow(static function (WorkbookProblem $problem): void {
            expect($problem->problem)->toBe('contention')->and($problem->status)->toBe(503);
        });
    expect($reads)->toBe([$before->stateVersion + 1]);

    $current = $this->documents->content($this->node);
    $result = $reader->readMarkedRange($this->context, $this->node, 'detail', 'C3', 1);
    expect($reads)->toBe([$before->stateVersion + 1, $before->stateVersion + 2])
        ->and($result['marker'])->toEqual(new WorkbookMarker($current->epoch, $current->stateVersion, $current->content->contentHash()))
        ->and($result['ranges'][0]->cells[0]->value)->toBe(7)
        ->and($result['ranges'][0]->cells[0]->calculated_position)->toBe($current->stateVersion);
});

it('retries on a restore during runtime read and returns the restored marker and cells', function (): void {
    $initial = $this->documents->content($this->node);
    moveRangeTestHead(app(WorkbookOperations::class), $this->context, $initial, 5, 9);
    $before = $this->documents->content($this->node);
    $revision = $initial->headRevisionId;
    $runtime = app(WorkbookRuntime::class);
    $reads = [];
    $restored = null;
    $mock = Mockery::mock(WorkbookRuntime::class);
    $mock->shouldReceive('exchange')->andReturnUsing(function (stdClass $request) use ($runtime, $revision, &$reads, &$restored): stdClass {
        $response = $runtime->exchange($request);
        if ($request->operation === 'read' && !($request->selector->sparse ?? false)) {
            $reads[] = [$request->base, $response->data->ranges[0]->cells[0]->value];
            if (count($reads) === 1) {
                $restored = $this->documents->restore($this->node, $revision);
            }
        }

        return $response;
    });
    app()->instance(WorkbookRuntime::class, $mock);

    $result = app(WorkbookRangeReader::class)->readMarkedRange($this->context, $this->node, 'detail', 'C3', 1, ['value', 'calculated_position']);
    expect($reads)->toHaveCount(2)
        ->and($reads[0][0]->position)->toBe($before->stateVersion)
        ->and($reads[0][1])->toBe(9)
        ->and($reads[1][1])->toBe(5)
        ->and($restored->epoch)->toBeGreaterThan($before->epoch)
        ->and($result['marker'])->toEqual(new WorkbookMarker($restored->epoch, $restored->stateVersion, $restored->content->contentHash()))
        ->and($result['ranges'][0]->cells)->toBe([
            ['sheet_id' => 'detail', 'a1' => 'C3', 'row' => 3, 'column' => 3, 'value' => 5, 'calculated_position' => $restored->stateVersion],
        ]);
});

it('returns contention after two moving runtime reads and succeeds when the head settles', function (): void {
    $schema = app(SchemaHelpers::class);
    $schema->dbConnection()->table($schema->table('sheets_projection_heads'))->delete();
    $runtime = app(WorkbookRuntime::class);
    $owner = app(WorkbookOperations::class);
    $reads = 0;
    $mock = Mockery::mock(WorkbookRuntime::class);
    $mock->shouldReceive('exchange')->andReturnUsing(function (stdClass $request) use ($runtime, $owner, &$reads): stdClass {
        $response = $runtime->exchange($request);
        if (++$reads <= 2) {
            $state = $this->documents->content($this->node);
            moveRangeTestHead($owner, $this->context, $state, 4 + $reads, 5 + $reads);
        }

        return $response;
    });
    app()->instance(WorkbookRuntime::class, $mock);
    $reader = app(WorkbookRangeReader::class);

    expect(fn () => $reader->readMarkedRange($this->context, $this->node, 'detail', 'C3', 1))
        ->toThrow(static function (WorkbookProblem $problem): void {
            expect($problem->problem)->toBe('contention')->and($problem->status)->toBe(503);
        });
    expect($reads)->toBe(2);
    $result = $reader->readMarkedRange($this->context, $this->node, 'detail', 'C3', 1);
    $current = $this->documents->content($this->node);
    expect($reads)->toBe(3)
        ->and($result['marker'])->toEqual(new WorkbookMarker($current->epoch, $current->stateVersion, $current->content->contentHash()))
        ->and($result['ranges'][0]->cells[0]->value)->toBe(7)
        ->and($result['ranges'][0]->cells[0]->calculated_position)->toBe($current->stateVersion);
});

it('rejects a bad runtime frame without returning a marker or cells', function (Closure $corrupt): void {
    $schema = app(SchemaHelpers::class);
    $schema->dbConnection()->table($schema->table('sheets_projection_heads'))->delete();
    $runtime = app(WorkbookRuntime::class);
    $mock = Mockery::mock(WorkbookRuntime::class);
    $mock->shouldReceive('exchange')->once()->andReturnUsing(static function (stdClass $request) use ($runtime, $corrupt): stdClass {
        $response = $runtime->exchange($request);
        $corrupt($response);

        return RuntimeWire::response(json_encode($response, JSON_THROW_ON_ERROR)."\n", $request);
    });
    app()->instance(WorkbookRuntime::class, $mock);

    $this->getJson($this->url.'/ranges?sheet_id=detail&range=C2:D2')
        ->assertStatus(503)->assertJsonPath('code', 'runtime_failed')->assertJsonMissingPath('data');
})->with([
    'wrong request ID' => [static function (stdClass $response): void {
        $response->request_id = 'other-request';
    }],
    'wrong source digest' => [static function (stdClass $response): void {
        $response->calculation->source_sha256 = str_repeat('a', 64);
    }],
    'incomplete range' => [static function (stdClass $response): void {
        array_pop($response->data->ranges[0]->cells);
    }],
    'extra malformed range' => [static function (stdClass $response): void {
        $response->data->ranges[] = null;
    }],
    'reversed row-major order' => [static function (stdClass $response): void {
        $response->data->ranges[0]->cells = array_reverse($response->data->ranges[0]->cells);
    }],
    'duplicate coordinates' => [static function (stdClass $response): void {
        $response->data->ranges[0]->cells[1] = $response->data->ranges[0]->cells[0];
    }],
    'wrong calculated position' => [static function (stdClass $response): void {
        $response->data->ranges[0]->cells[0]->calculated_position++;
    }],
]);
