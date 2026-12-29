<?php

declare(strict_types=1);

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Str;
use Vaulter\Documents\Events\Documents\DocumentContentUpdated;
use Vaulter\Drive\Access\Roles\RoleRegistry;
use Vaulter\Drive\Access\ValueObjects\Subject;
use Vaulter\Drive\Data\Access\GrantInput;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Contracts\WorkbookRangeReader;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Projections\PublishCellProjection;
use Vaulter\Sheets\Tests\RealtimeTestCase;
use Vaulter\Testing\Fixtures\TestUser;

it('fences old owners and returns the original receipt after a lost response', function (): void {
    $this->artisan('migrate:fresh')->assertSuccessful();
    $user = $this->user;
    $this->actingAs($user);
    $drive = Vaulter::drive(DriveTestHelpers::host())->model()->getKey();
    $fixture = json_decode(file_get_contents(dirname(__DIR__, 3).'/runtime/tests/fixtures/apply-request.json'), true, flags: JSON_THROW_ON_ERROR);
    $fixture['workbook']['profile'] = WorkbookCodec::profile();
    $node = $this->postJson(V1::url('drives/'.$drive.'/documents'), [
        'name' => 'Live workbook', 'type' => 'vaulter/spreadsheet', 'content' => $fixture['workbook'],
    ])->assertCreated()->json('data.id');
    $url = '/api/vaulter-sheets/v1/workbooks/'.$node;
    $snapshot = $this->getJson($url)->assertOk();
    $tag = $snapshot->headers->get('ETag');
    $snapshotIntent = [
        'command_id' => 'prepared-in-snapshot', 'expected_generation' => $snapshot->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [['kind' => 'set_number', 'sheet_id' => 'summary', 'row' => 1, 'column' => 1, 'expected' => null, 'value' => 42]],
    ];
    $this->postJson($url.'/realtime/session')->assertConflict();
    $this->putJson($url.'/realtime/profile', ['mode' => 'journal'], ['If-Match' => $tag])->assertOk();
    $journalHead = $this->getJson($url)->assertOk()->json('data.marker');
    $journalCount = DB::table('v_collaboration_updates')->count();
    $this->postJson($url.'/commands', $snapshotIntent, ['If-Match' => $tag])
        ->assertUnprocessable()->assertJsonPath('code', 'unsupported_content');
    expect(DB::table('v_sheets_commands')->where('command_id', 'prepared-in-snapshot')->count())->toBe(0)
        ->and(DB::table('v_collaboration_updates')->count())->toBe($journalCount);
    $this->getJson($url)->assertOk()->assertJsonPath('data.marker', $journalHead);
    $session = $this->postJson($url.'/realtime/session')->assertOk()->json('data');
    $otherSession = $this->postJson($url.'/realtime/session')->assertOk()->json('data');
    $headers = ['X-Vaulter-Sheets-Owner' => RealtimeTestCase::OWNER_KEY, 'Authorization' => 'Bearer '.$session['token']];
    $otherHeaders = ['X-Vaulter-Sheets-Owner' => RealtimeTestCase::OWNER_KEY, 'Authorization' => 'Bearer '.$otherSession['token']];
    $identity = ['room' => $session['options']['room']];
    $owner = $identity + ['owner_id' => (string) Str::uuid()];
    $other = $identity + ['owner_id' => (string) Str::uuid()];
    $port = '/api/vaulter-sheets/v1/realtime/owner/';
    $this->postJson($port.'acquire', $owner)->assertUnauthorized();
    $load = $this->postJson($port.'acquire', $owner, $headers)->assertOk()->json();
    $this->postJson($port.'acquire', $other, $headers)->assertConflict();
    $lease = $owner + ['owner_fence' => $load['owner_fence']];
    $intent = ['if_match' => $load['etag'], 'base_seq' => 0, 'intent' => [
        'command_id' => 'insert', 'expected_generation' => $session['generation'], 'policy' => 'exact_base',
        'commands' => [['kind' => 'insert_row_before', 'sheet_id' => 'detail', 'row' => 3, 'count' => 1]],
    ]];
    $this->postJson($url.'/commands', $intent['intent'], ['If-Match' => $load['etag']])->assertUnprocessable();
    $result = $this->postJson($port.'append', $lease + $intent, $headers)->assertOk()->json();
    $this->postJson($port.'release', $lease, $headers)->assertOk();
    $handoff = $this->postJson($port.'acquire', $other, $otherHeaders)->assertOk()->json();
    expect($handoff['head_seq'])->toBe(1)->and($handoff['owner_fence'])->toBeGreaterThan($load['owner_fence']);
    $this->postJson($port.'append', $lease + $intent, $headers)->assertConflict();
    $replayed = $this->postJson($port.'append', $other + ['owner_fence' => $handoff['owner_fence']] + $intent, $headers)->assertOk()->json();
    expect($replayed['receipt_id'])->toBe($result['receipt_id']);
    expect(DB::table('v_sheets_realtime_links')->count())->toBe(1);
    expect(DB::table('v_collaboration_updates')->count())->toBe(1);
    $unsafe = ['if_match' => $load['etag'], 'base_seq' => 1, 'intent' => [
        'command_id' => 'unsafe-formula', 'expected_generation' => $session['generation'], 'policy' => 'rebase_cells',
        'commands' => [['kind' => 'set_formula', 'sheet_id' => 'detail', 'row' => 3, 'column' => 3, 'expected' => ['number' => 5], 'formula' => '=B3']],
    ]];
    $newLease = $other + ['owner_fence' => $handoff['owner_fence']];
    $this->postJson($port.'append', $newLease + $unsafe, $headers)->assertConflict()->assertHeader('Content-Type', 'application/problem+json')->assertJsonPath('meta.reason', 'formula_rebase');
    expect(DB::table('v_collaboration_updates')->count())->toBe(1);

    $price = ['if_match' => $load['etag'], 'base_seq' => 1, 'intent' => [
        'command_id' => 'price', 'expected_generation' => $session['generation'], 'policy' => 'rebase_cells',
        'commands' => [['kind' => 'set_number', 'sheet_id' => 'detail', 'row' => 3, 'column' => 3, 'expected' => ['number' => 5], 'value' => 8]],
    ]];
    config(['vaulter-sheets.inline_snapshot_bytes' => 64]);
    $this->postJson($port.'append', $newLease + $price, $headers)->assertOk()->assertJsonPath('seq', 2);
    $this->postJson($port.'append', $newLease + $unsafe, $headers)->assertConflict()->assertHeader('Content-Type', 'application/problem+json')->assertJsonPath('meta.reason', 'formula_rebase');
    $runtime = app(WorkbookRuntime::class);
    $calls = 0;
    $counted = Mockery::mock(WorkbookRuntime::class);
    $counted->shouldReceive('exchange')->andReturnUsing(static function (stdClass $request) use ($runtime, &$calls): stdClass {
        $calls++;

        return $runtime->exchange($request);
    });
    app()->instance(WorkbookRuntime::class, $counted);
    app()->forgetInstance(WorkbookRangeReader::class);
    $this->getJson($url.'/ranges?sheet_id=detail&range=C4:D4')->assertOk()
        ->assertJsonPath('data.0.cells.0.value', 8)->assertJsonPath('data.0.cells.1.value', 24);
    $setA1 = static fn (string $id, int $seq, ?array $expected, int $value): array => [
        'if_match' => $load['etag'], 'base_seq' => $seq,
        'intent' => [
            'command_id' => $id, 'expected_generation' => $session['generation'], 'policy' => 'rebase_cells',
            'commands' => [['kind' => 'set_number', 'sheet_id' => 'summary', 'row' => 1, 'column' => 1, 'expected' => $expected, 'value' => $value]],
        ],
    ];
    $edit = $this->postJson($port.'append', $newLease + $setA1('first-a1', 2, null, 42), $otherHeaders)->assertOk();
    $a1 = $url.'/ranges?sheet_id=summary&range=A1&fields=value,calculated_position';
    $runtimeCommand = config('vaulter-sheets.runtime_command');
    $beforeRead = $calls;
    config(['vaulter-sheets.runtime_command' => ['no-sheets-runtime-test-fixture']]);
    $this->getJson($a1)->assertOk()->assertJsonPath('data.0.cells.0.value', 42)
        ->assertJsonPath('data.0.cells.0.calculated_position', $edit->json('marker.position'));
    expect($calls - $beforeRead)->toBe(0);

    config(['vaulter-sheets.runtime_command' => $runtimeCommand]);
    $next = Event::fakeFor(
        fn () => $this->postJson($port.'append', $newLease + $setA1('second-a1', 3, ['number' => 42], 43), $otherHeaders)->assertOk(),
        [DocumentContentUpdated::class],
    );
    $beforeRead = $calls;
    config(['vaulter-sheets.runtime_command' => ['no-sheets-runtime-test-fixture']]);
    $this->getJson($a1)->assertStatus(503)->assertJsonPath('code', 'runtime_failed')->assertJsonMissingPath('data');
    expect($calls - $beforeRead)->toBe(1);
    config(['vaulter-sheets.runtime_command' => $runtimeCommand]);
    $this->artisan('vaulter:relay', ['--once' => true, '--consumer' => PublishCellProjection::ID])->assertSuccessful();
    $beforeRead = $calls;
    $this->getJson($a1)->assertOk()->assertJsonPath('data.0.cells.0.value', 43)
        ->assertJsonPath('data.0.cells.0.calculated_position', $next->json('marker.position'));
    expect($calls - $beforeRead)->toBe(0);

    $head = $this->getJson($url)->assertOk();
    $this->putJson($url.'/realtime/profile', ['mode' => 'snapshot'], ['If-Match' => $head->headers->get('ETag')])->assertOk()
        ->assertJsonPath('data.generation', $session['generation'] + 1);
    $this->postJson($port.'read', $other, $headers)->assertConflict();
    $this->postJson($url.'/realtime/session')->assertConflict();
    $this->getJson($url)->assertOk()->assertJsonPath('data.workbook.native.sheets.detail.cellData.3.2.v', 8);
});

it('checks current rights for every room token and refuses writes using a reader grant', function (): void {
    $this->artisan('migrate:fresh')->assertSuccessful();
    $this->actingAs($this->user);
    $handle = Vaulter::drive(DriveTestHelpers::host());
    $system = $handle->asSystem('realtime revocation fixture');
    $drive = $handle->model()->getKey();
    $node = $this->postJson(V1::url('drives/'.$drive.'/documents'), [
        'name' => 'Workbook access', 'type' => 'vaulter/spreadsheet',
    ])->assertCreated()->json('data.id');
    $url = '/api/vaulter-sheets/v1/workbooks/'.$node;
    $tag = $this->getJson($url)->assertOk()->headers->get('ETag');
    $this->putJson($url.'/realtime/profile', ['mode' => 'journal'], ['If-Match' => $tag])->assertOk();

    config(['vaulter-drive.access.permission_driver' => 'database']);
    $reader = (new TestUser)->forceFill(['id' => 2]);
    $grant = $system->access()->grant($node, new GrantInput(subject: Subject::ofModel($reader), role: RoleRegistry::READER));
    $this->actingAs($reader);
    $session = $this->postJson($url.'/realtime/session')->assertOk()->assertJsonPath('data.mode', 'read')->json('data');
    $headers = ['X-Vaulter-Sheets-Owner' => RealtimeTestCase::OWNER_KEY, 'Authorization' => 'Bearer '.$session['token']];
    $owner = ['room' => $session['options']['room'], 'owner_id' => (string) Str::uuid()];
    $port = '/api/vaulter-sheets/v1/realtime/owner/';
    $state = $this->postJson($port.'acquire', $owner, $headers)->assertOk()->json();
    $this->postJson($port.'append', $owner + ['owner_fence' => $state['owner_fence'], 'base_seq' => 0, 'if_match' => $state['etag'], 'intent' => [
        'command_id' => 'blocked', 'expected_generation' => $session['generation'], 'policy' => 'exact_base',
        'commands' => [['kind' => 'set_number', 'sheet_id' => 'sheet-1', 'row' => 1, 'column' => 1, 'expected' => null, 'value' => 1]],
    ]], $headers)->assertForbidden();
    $system->access()->revoke($node, $grant);
    $revoked = $this->postJson($port.'read', $owner, $headers);
    expect($revoked->status())->toBeIn([401, 404]);
    $this->postJson($url.'/realtime/session')->assertNotFound();
    expect(DB::table('v_collaboration_updates')->count())->toBe(0);
});

it('rebases a journal cell through an ordered row and column history', function (bool $legacy): void {
    $this->artisan('migrate:fresh')->assertSuccessful();
    $this->actingAs($this->user);
    $drive = Vaulter::drive(DriveTestHelpers::host())->model()->getKey();
    $fixture = json_decode(file_get_contents(dirname(__DIR__, 3).'/runtime/tests/fixtures/apply-request.json'), true, flags: JSON_THROW_ON_ERROR);
    $fixture['workbook']['profile'] = WorkbookCodec::profile();
    $fixture['workbook']['tables'] = [];
    $node = $this->postJson(V1::url('drives/'.$drive.'/documents'), [
        'name' => 'Structural history', 'type' => 'vaulter/spreadsheet', 'content' => $fixture['workbook'],
    ])->assertCreated()->json('data.id');
    $url = '/api/vaulter-sheets/v1/workbooks/'.$node;
    $etag = $this->getJson($url)->assertOk()->headers->get('ETag');
    $this->putJson($url.'/realtime/profile', ['mode' => 'journal'], ['If-Match' => $etag])->assertOk();
    $session = $this->postJson($url.'/realtime/session')->assertOk()->json('data');
    $headers = ['X-Vaulter-Sheets-Owner' => RealtimeTestCase::OWNER_KEY, 'Authorization' => 'Bearer '.$session['token']];
    $port = '/api/vaulter-sheets/v1/realtime/owner/';
    $owner = ['room' => $session['options']['room'], 'owner_id' => (string) Str::uuid()];
    $load = $this->postJson($port.'acquire', $owner, $headers)->assertOk()->json();
    $append = fn (string $id, int $seq, string $policy, array $commands) => $this->postJson($port.'append', $owner + [
        'owner_fence' => $load['owner_fence'], 'base_seq' => $seq, 'if_match' => $load['etag'],
        'intent' => ['command_id' => $id, 'expected_generation' => $session['generation'], 'policy' => $policy, 'commands' => $commands],
    ], $headers);
    $insert = ['kind' => 'insert_row_before', 'sheet_id' => 'summary', 'row' => 7, 'count' => 2];
    $changes = [
        $insert,
        ['kind' => 'delete_row', 'sheet_id' => 'summary', 'row' => 6, 'count' => 3],
        ['kind' => 'insert_column_before', 'sheet_id' => 'summary', 'column' => 7, 'count' => 4],
        ['kind' => 'delete_column', 'sheet_id' => 'summary', 'column' => 5, 'count' => 1],
    ];
    $receipt = $append('axes', 0, 'exact_base', $changes)->assertOk()->json();
    expect($receipt['insertions'])->toEqual([$insert]);
    if ($legacy) {
        unset($receipt['axis_changes'], $receipt['update']);
        DB::table('v_sheets_commands')->where('command_id', 'axes')->update(['evidence' => json_encode($receipt, JSON_THROW_ON_ERROR)]);
    }

    expect($session['version'])->toBe('univer-sheets/1');
    $point = ['kind' => 'set_number', 'sheet_id' => 'summary', 'row' => 8, 'column' => 8, 'expected' => null, 'value' => 42];
    $original = $point;
    $accepted = $append('point', 1, 'rebase_cells', [$point])->assertOk()
        ->assertJsonPath('update.commands.0.row', 7)->assertJsonPath('update.commands.0.column', 11);
    $append('split', 2, 'rebase_cells', [[
        'kind' => 'set_values', 'sheet_id' => 'summary', 'row' => 10, 'column' => 6,
        'expected' => [[null, null]], 'values' => [[['number' => 2], ['number' => 3]]],
    ]])->assertConflict()->assertHeader('Content-Type', 'application/problem+json')->assertJsonPath('meta.reason', 'split_range');
    $point['column'] = 5;
    $append('deleted', 2, 'rebase_cells', [$point])->assertConflict()->assertJsonPath('code', 'version_conflict');

    if (!$legacy) {
        $scrambled = $receipt;
        $scrambled['axis_changes'] = array_reverse($scrambled['axis_changes']);
        DB::table('v_sheets_commands')->where('command_id', 'axes')->update(['evidence' => json_encode($scrambled, JSON_THROW_ON_ERROR)]);
        $append('inconsistent', 2, 'rebase_cells', [$original])->assertConflict()->assertHeader('Content-Type', 'application/problem+json')->assertJsonPath('meta.reason', 'history_mismatch');
        DB::table('v_sheets_commands')->where('command_id', 'axes')->update(['evidence' => json_encode($receipt, JSON_THROW_ON_ERROR)]);
    }
    $this->postJson($port.'append', $owner + [
        'owner_fence' => $load['owner_fence'], 'base_seq' => 2, 'if_match' => $accepted->json('etag'),
        'intent' => [
            'command_id' => 'remove-target', 'expected_generation' => $session['generation'], 'policy' => 'exact_base',
            'commands' => [['kind' => 'delete_column', 'sheet_id' => 'summary', 'column' => 11, 'count' => 1]],
        ],
    ], $headers)->assertOk();
    DB::table('v_collaboration_updates')->where('seq', 1)->delete();
    $append('compacted', 3, 'rebase_cells', [$original])->assertConflict()->assertJsonPath('code', 'version_conflict');
    $append('point', 1, 'rebase_cells', [$original])->assertOk()->assertJsonPath('receipt_id', $accepted->json('receipt_id'));
    $this->getJson($url.'/commands/point')->assertOk()->assertJsonPath('data.receipt_id', $accepted->json('receipt_id'));
    $this->getJson($url.'/ranges?sheet_id=summary&range=K7')->assertOk()->assertJsonPath('data.0.cells.0.value', null);
    // seq=1 was deleted from v_collaboration_updates (cascading its realtime link), while point replay keeps 3 committed command receipts.
    expect(DB::table('v_sheets_realtime_links')->count())->toBe(2)
        ->and(DB::table('v_sheets_commands')->where('state', 'committed')->count())->toBe(3);
})->with([false, true]);
