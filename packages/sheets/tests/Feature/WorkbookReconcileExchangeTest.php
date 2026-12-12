<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Str;
use Vaulter\Documents\Contracts\AtomicDocumentMutation;
use Vaulter\Drive\Data\UploadSource;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Testing\Fixtures\TestUser;

beforeEach(function (): void {
    $this->artisan('migrate:fresh')->assertSuccessful();
    $this->artisan('migrate', [
        '--realpath' => true,
        '--path' => dirname(__DIR__, 4).'/vendor/orchestra/testbench-core/laravel/migrations',
    ])->assertSuccessful();

    if (!Schema::hasTable('test_users')) {
        Schema::create('test_users', static function (Blueprint $table): void {
            $table->id();
            $table->string('name');
            $table->string('email')->nullable();
            $table->string('password')->nullable();
        });
    }

    config(['auth.providers.users.model' => TestUser::class]);
    $this->actor = new TestUser;
    $this->actor->forceFill([
        'id' => 1,
        'name' => 'Owner User',
        'email' => 'owner@vaulter.test',
        'password' => 'secret',
    ])->save();
    $this->actingAs($this->actor);

    $this->driveHandle = Vaulter::drive(DriveTestHelpers::host())->actingAs($this->actor);
    $this->drive = (string) $this->driveHandle->model()->getKey();

    if (config('vaulter-sheets.runtime_command') === ['vaulter-sheets-runtime']) {
        config(['vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts']]);
    }
    if (config('vaulter-sheets.exchange.command') === ['vaulter-sheets-exchange']) {
        config(['vaulter-sheets.exchange.command' => ['node', dirname(__DIR__, 3).'/runtime/src/exchange/cli.ts']]);
    }
    config(['vaulter-sheets.exchange.formats' => ['csv', 'xlsx']]);
    config(['vaulter-sheets.exchange.queue_connection' => 'sheets-exchange']);
});

it('supports import_preview without mutating the workbook, preserves row_ids on reconciled apply, and blocks invalid keys atomically', function (): void {
    $blank = WorkbookCodec::blank()->toArray();
    $sheetId = $blank['native']['sheetOrder'][0];
    $blank['native']['sheets'][$sheetId]['cellData'] = [
        '0' => ['0' => ['v' => 'req_id', 't' => 1], '1' => ['v' => 'amount', 't' => 1]],
        '1' => ['0' => ['v' => 'REQ-A', 't' => 1], '1' => ['v' => 100, 't' => 2]],
        '2' => ['0' => ['v' => 'REQ-B', 't' => 1], '1' => ['v' => 200, 't' => 2]],
        '3' => ['0' => ['v' => 'REQ-OLD', 't' => 1], '1' => ['v' => 50, 't' => 2]],
    ];
    $blank['tables'] = [[
        'table_id' => 'items',
        'sheet_id' => $sheetId,
        'header_row' => 1,
        'columns' => [
            ['column_id' => 'req_id', 'column' => 1],
            ['column_id' => 'amount', 'column' => 2],
        ],
        'rows' => [
            ['row_id' => 'r_req_a', 'row' => 2],
            ['row_id' => 'r_req_b', 'row' => 3],
            ['row_id' => 'r_req_old', 'row' => 4],
        ],
    ]];

    $nodeId = (string) $this->postJson(V1::url('drives/'.$this->drive.'/documents'), [
        'name' => 'ReconcileBook '.Str::uuid(),
        'type' => 'vaulter/spreadsheet',
        'content' => $blank,
    ])->assertCreated()->json('data.id');
    $url = '/api/vaulter-sheets/v1/workbooks/'.$nodeId;

    $headBefore = $this->getJson($url)->assertOk();
    $posBefore = $headBefore->json('data.marker.position');
    $shaBefore = $headBefore->json('data.marker.sha256');

    $csvGood = "req_id,amount\nREQ-B,222\nREQ-A,111\nREQ-C,333\n";
    $fileGood = $this->driveHandle->files()->upload(UploadSource::fromString($csvGood, 'reconcile-good.csv'));

    // Reject client-supplied existing_workbook or preview mode inside kind=import.
    $this->postJson($url.'/exchanges', [
        'request_key' => 'reject-existing-wb',
        'kind' => 'import',
        'format' => 'csv',
        'source' => ['node_id' => $fileGood->id],
        'options' => ['existing_workbook' => $blank],
    ])->assertStatus(422)->assertJsonPath('code', 'invalid_command');

    $this->postJson($url.'/exchanges', [
        'request_key' => 'reject-preview-in-import',
        'kind' => 'import',
        'format' => 'csv',
        'source' => ['node_id' => $fileGood->id],
        'options' => ['reconcile' => ['table_id' => 'items', 'key_column' => 'req_id', 'mode' => 'preview']],
    ])->assertStatus(422)->assertJsonPath('code', 'invalid_command');

    // 1. import_preview succeeds with full reconciliation report and 0 workbook mutations.
    $previewReg = $this->postJson($url.'/exchanges', [
        'request_key' => 'reconcile-preview-1',
        'kind' => 'import_preview',
        'format' => 'csv',
        'source' => ['node_id' => $fileGood->id],
        'options' => ['reconcile' => ['table_id' => 'items', 'key_column' => 'req_id', 'mode' => 'preview']],
    ])->assertStatus(202);
    $previewJobId = (string) $previewReg->json('data.exchange_id');

    $this->artisan('queue:work', ['connection' => 'sheets-exchange', '--once' => true])->assertSuccessful();

    $previewStatus = $this->getJson($url.'/exchanges/'.$previewJobId)->assertOk();
    expect($previewStatus->json('data.kind'))->toBe('import_preview')
        ->and($previewStatus->json('data.state'))->toBe('succeeded')
        ->and($previewStatus->json('data.result_receipt_id'))->toBeNull()
        ->and($previewStatus->json('data.report.editable_published'))->toBeFalse()
        ->and($previewStatus->json('data.report.reconciliation.can_apply'))->toBeFalse()
        ->and($previewStatus->json('data.report.reconciliation.requires_missing_policy'))->toBeTrue()
        ->and($previewStatus->json('data.report.reconciliation.changed'))->toHaveCount(2)
        ->and($previewStatus->json('data.report.reconciliation.matched'))->toEqual([
            ['key' => 'REQ-B', 'row_id' => 'r_req_b', 'old_row' => 3, 'new_row' => 2],
            ['key' => 'REQ-A', 'row_id' => 'r_req_a', 'old_row' => 2, 'new_row' => 3],
        ])
        ->and($previewStatus->json('data.report.reconciliation.missing'))->toEqual([
            ['key' => 'REQ-OLD', 'row_id' => 'r_req_old', 'old_row' => 4],
        ]);
    expect($previewStatus->json('data.report.reconciliation.added'))->toHaveCount(1);

    $headAfterPreview = $this->getJson($url)->assertOk();
    expect($headAfterPreview->json('data.marker.position'))->toBe($posBefore)
        ->and($headAfterPreview->json('data.marker.sha256'))->toBe($shaBefore);

    // 2. import with mode=apply commits and preserves semantic row_ids across swapped rows.
    $apply = [
        'request_key' => 'reconcile-apply-1',
        'kind' => 'import',
        'format' => 'csv',
        'source' => ['node_id' => $fileGood->id],
        'options' => ['preview_id' => $previewJobId, 'reconcile' => ['table_id' => 'items', 'key_column' => 'req_id', 'mode' => 'apply']],
    ];
    $this->postJson($url.'/exchanges', $apply)->assertStatus(422)->assertJsonPath('code', 'reconciliation_blocked');
    $apply['options']['reconcile']['missing_row_policy'] = 'drop_missing';
    $other = $this->driveHandle->files()->upload(UploadSource::fromString($csvGood, 'other.csv'));
    $this->postJson($url.'/exchanges', ['source' => ['node_id' => $other->id]] + $apply)
        ->assertStatus(409)->assertJsonPath('code', 'version_conflict');
    $applyReg = $this->postJson($url.'/exchanges', $apply)->assertStatus(202);
    $applyJobId = (string) $applyReg->json('data.exchange_id');

    $this->artisan('queue:work', ['connection' => 'sheets-exchange', '--once' => true])->assertSuccessful();

    $applyStatus = $this->getJson($url.'/exchanges/'.$applyJobId)->assertOk();
    expect($applyStatus->json('data.state'))->toBe('succeeded')
        ->and($applyStatus->json('data.result_receipt_id'))->not->toBeNull()
        ->and($applyStatus->json('data.report.editable_published'))->toBeTrue()
        ->and($applyStatus->json('data.report.reconciliation.can_apply'))->toBeTrue();

    $semantic = $this->getJson($url.'/references?table_id=items&rows=r_req_a,r_req_b&columns=amount')
        ->assertOk();
    expect($semantic->json('data.status'))->toBe('resolved')
        ->and((int) $semantic->json('data.cells.0.value'))->toBe(111)
        ->and($semantic->json('data.cells.0.row_id'))->toBe('r_req_a')
        ->and((int) $semantic->json('data.cells.1.value'))->toBe(222)
        ->and($semantic->json('data.cells.1.row_id'))->toBe('r_req_b');

    $headAfterApply = $this->getJson($url)->assertOk();
    $posAfterApply = $headAfterApply->json('data.marker.position');
    $shaAfterApply = $headAfterApply->json('data.marker.sha256');
    expect($posAfterApply)->toBeGreaterThan($posBefore);

    $this->postJson($url.'/exchanges', ['request_key' => 'old-destination'] + $apply)
        ->assertStatus(409)->assertJsonPath('code', 'version_conflict');
    $new = $this->postJson($url.'/exchanges', [
        'request_key' => 'fresh-preview', 'kind' => 'import_preview',
        'options' => ['reconcile' => ['table_id' => 'items', 'key_column' => 'req_id', 'mode' => 'preview']],
    ] + $apply)->assertStatus(202)->json('data.exchange_id');
    $this->artisan('queue:work', ['connection' => 'sheets-exchange', '--once' => true])->assertSuccessful();
    expect($this->getJson($url.'/exchanges/'.$new)->assertOk()->json('data.report.reconciliation.unchanged'))->toHaveCount(3);
    $apply['options']['preview_id'] = $new;
    $queued = $this->postJson($url.'/exchanges', ['request_key' => 'moved-while-preparing'] + $apply)
        ->assertStatus(202)->json('data.exchange_id');
    $mutations = app(AtomicDocumentMutation::class);
    $replaceSource = fn () => $this->driveHandle->files()->addRevision($fileGood, UploadSource::fromString($csvGood."REQ-X,444\n", 'reconcile-good.csv'));
    app()->instance(AtomicDocumentMutation::class, new class($mutations, $replaceSource) implements AtomicDocumentMutation
    {
        public function __construct(private AtomicDocumentMutation $mutations, private Closure $replaceSource) {}

        public function run(DriveContext $context, int|string $nodeId, Closure $operation): mixed
        {
            ($this->replaceSource)();

            return $this->mutations->run($context, $nodeId, $operation);
        }
    });
    try {
        $this->artisan('queue:work', ['connection' => 'sheets-exchange', '--once' => true])->assertSuccessful();
    } finally {
        app()->instance(AtomicDocumentMutation::class, $mutations);
    }
    $this->getJson($url.'/exchanges/'.$queued)->assertOk()->assertJsonPath('data.error_code', 'version_conflict');
    $this->getJson($url)->assertOk()->assertJsonPath('data.marker.sha256', $shaAfterApply);
    $this->postJson($url.'/exchanges', ['request_key' => 'old-file'] + $apply)
        ->assertStatus(409)->assertJsonPath('code', 'version_conflict');

    // 3. Duplicate or missing keys fail closed with error_code=reconciliation_blocked and 0 mutations.
    $csvBad = "req_id,amount\nREQ-A,10\nREQ-A,20\n,30\n";
    $fileBad = $this->driveHandle->files()->upload(UploadSource::fromString($csvBad, 'reconcile-bad.csv'));
    $blockedReg = $this->postJson($url.'/exchanges', [
        'request_key' => 'reconcile-blocked-1',
        'kind' => 'import_preview',
        'format' => 'csv',
        'source' => ['node_id' => $fileBad->id],
        'options' => ['reconcile' => ['table_id' => 'items', 'key_column' => 'req_id', 'mode' => 'preview']],
    ])->assertStatus(202);
    $blockedJobId = (string) $blockedReg->json('data.exchange_id');

    $this->artisan('queue:work', ['connection' => 'sheets-exchange', '--once' => true])->assertSuccessful();

    $blockedStatus = $this->getJson($url.'/exchanges/'.$blockedJobId)->assertOk();
    expect($blockedStatus->json('data.state'))->toBe('succeeded')
        ->and($blockedStatus->json('data.report.reconciliation.disputed'))->toHaveCount(3)
        ->and($blockedStatus->json('data.report.reconciliation.can_apply'))->toBeFalse()
        ->and($blockedStatus->json('data.report.reconciliation.duplicate_keys'))->toBe(['REQ-A'])
        ->and($blockedStatus->json('data.report.reconciliation.missing_keys'))->toBe([4]);

    $apply['options']['preview_id'] = $blockedJobId;
    $this->postJson($url.'/exchanges', ['request_key' => 'bad-keys', 'source' => ['node_id' => $fileBad->id]] + $apply)
        ->assertStatus(422)->assertJsonPath('code', 'reconciliation_blocked');

    $headAfterBlocked = $this->getJson($url)->assertOk();
    expect($headAfterBlocked->json('data.marker.position'))->toBe($posAfterApply)
        ->and($headAfterBlocked->json('data.marker.sha256'))->toBe($shaAfterApply);
});
