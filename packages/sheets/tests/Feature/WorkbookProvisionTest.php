<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Str;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\DocumentsManager;
use Vaulter\Drive\Access\Roles\RoleRegistry;
use Vaulter\Drive\Access\ValueObjects\Subject;
use Vaulter\Drive\Data\Access\GrantInput;
use Vaulter\Drive\Data\UploadOptions;
use Vaulter\Drive\Data\UploadSource;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Media\Contracts\Cas\BlobPins;
use Vaulter\Media\Contracts\Cas\BlobStore;
use Vaulter\Media\Contracts\Cas\ContentStore;
use Vaulter\Media\ValueObjects\Cas\BlobScope;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Exchange\LaravelWorkbookProvisioner;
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

    $this->otherUser = new TestUser;
    $this->otherUser->forceFill([
        'id' => 2,
        'name' => 'Other User',
        'email' => 'other@vaulter.test',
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
});

it('creates a new workbook node in a folder from an XLSX import, keeps source intact, and replays idempotently', function (): void {
    $folder = $this->driveHandle->folders()->create('Budgets');
    $xlsxBytes = (string) file_get_contents(dirname(__DIR__, 4).'/tests/fixtures/exchange/budget-1900.xlsx');
    $sourceFile = $this->driveHandle->files()->upload(UploadSource::fromString($xlsxBytes, 'source-budget.xlsx'), new UploadOptions(parent: $folder));

    $payload = [
        'request_key' => 'prov-xlsx-1',
        'name' => 'Imported Q1 Budget',
        'parent_id' => $folder->id,
        'format' => 'xlsx',
        'source' => ['node_id' => $sourceFile->id],
    ];

    $created = $this->postJson('/api/vaulter-sheets/v1/drives/'.$this->drive.'/workbooks/import', $payload)
        ->assertCreated()
        ->assertJsonPath('data.kind', 'import')
        ->assertJsonPath('data.created', true)
        ->assertJsonPath('data.node.drive_id', $this->drive)
        ->assertJsonPath('data.node.parent_id', $folder->id)
        ->assertJsonPath('data.node.name', 'Imported Q1 Budget')
        ->assertJsonPath('data.node.document_type', 'vaulter/spreadsheet');

    $nodeId = (string) $created->json('data.node.id');
    expect($nodeId)->not->toBe($sourceFile->id)
        ->and($created->json('data.report.format'))->toBe('xlsx')
        ->and($this->driveHandle->nodes()->find($sourceFile->id)->name)->toBe('source-budget.xlsx');

    $this->getJson('/api/vaulter-sheets/v1/workbooks/'.$nodeId)
        ->assertOk()
        ->assertJsonPath('data.marker.generation', 0);

    // Idempotent replay with same key & payload returns 200 without duplicating node.
    $replayed = $this->postJson('/api/vaulter-sheets/v1/drives/'.$this->drive.'/workbooks/import', $payload)
        ->assertOk()
        ->assertJsonPath('data.created', false)
        ->assertJsonPath('data.node.id', $nodeId);
    expect($replayed->json('data.provision_id'))->toBe($created->json('data.provision_id'));

    // Different payload with the same request_key conflicts cleanly (409 idempotency_conflict).
    $this->postJson('/api/vaulter-sheets/v1/drives/'.$this->drive.'/workbooks/import', [
        'request_key' => 'prov-xlsx-1',
        'name' => 'Different Name',
        'parent_id' => $folder->id,
        'format' => 'xlsx',
        'source' => ['node_id' => $sourceFile->id],
    ])->assertStatus(409)->assertJsonPath('code', 'idempotency_conflict');

    expect($this->driveHandle->nodes()->children($folder)->items)->toHaveCount(2);
});

it('enforces pre-flight folder and source permissions and leaves zero orphan nodes on conversion failure', function (): void {
    $folder = $this->driveHandle->folders()->create('Restricted');
    $sourceFile = $this->driveHandle->files()->upload(UploadSource::fromString("item,qty\nbolt,4\n", 'items.csv'));
    $corruptFile = $this->driveHandle->files()->upload(UploadSource::fromString('not a valid zip stream', 'broken.xlsx'), new UploadOptions(parent: $folder));

    config(['vaulter-drive.access.permission_driver' => 'database']);
    $system = $this->driveHandle->asSystem('provision auth setup');
    $system->access()->grant($folder->id, new GrantInput(subject: Subject::ofModel($this->actor), role: RoleRegistry::OWNER));
    $system->access()->grant($corruptFile->id, new GrantInput(subject: Subject::ofModel($this->actor), role: RoleRegistry::OWNER));
    // Give otherUser only Reader role on folder (no Create ability).
    $system->access()->grant($folder->id, new GrantInput(subject: Subject::ofModel($this->otherUser), role: RoleRegistry::READER));

    $this->actingAs($this->otherUser);
    $this->postJson('/api/vaulter-sheets/v1/drives/'.$this->drive.'/workbooks/import', [
        'request_key' => 'unauth-create',
        'name' => 'Forbidden Book',
        'parent_id' => $folder->id,
        'format' => 'csv',
        'source' => ['node_id' => $sourceFile->id],
    ])->assertStatus(403)->assertJsonPath('code', 'permission_denied');
    expect(DB::table('v_sheets_workbook_provisions')->count())->toBe(0);

    // Owner tries corrupt XLSX -> fails conversion BEFORE Drive create, leaving zero orphans.
    $this->actingAs($this->actor);
    $beforeCount = count($this->driveHandle->nodes()->children($folder)->items);
    $failed = $this->postJson('/api/vaulter-sheets/v1/drives/'.$this->drive.'/workbooks/import', [
        'request_key' => 'corrupt-xlsx',
        'name' => 'Broken',
        'parent_id' => $folder->id,
        'format' => 'xlsx',
        'source' => ['node_id' => $corruptFile->id],
    ]);
    expect($failed->status())->toBeGreaterThanOrEqual(400)
        ->and(count($this->driveHandle->nodes()->children($folder)->items))->toBe($beforeCount);
});

it('clones a workbook from a pinned template revision without mutating the template', function (): void {
    $blank = WorkbookCodec::blank()->toArray();
    $sheetId = $blank['native']['sheetOrder'][0];
    $blank['native']['sheets'][$sheetId]['cellData'] = ['0' => ['0' => ['v' => 'Template V1', 't' => 1]]];

    $templateId = (string) $this->postJson(V1::url('drives/'.$this->drive.'/documents'), [
        'name' => 'Template.xlsx',
        'type' => 'vaulter/spreadsheet',
        'content' => $blank,
    ])->assertCreated()->json('data.id');

    $docs = app(DocumentsManager::class)->in($this->driveHandle);
    $rev1 = $docs->snapshot($templateId, 'v1', keepForever: true)->id;

    // Advance live template to v2.
    $head = $this->getJson('/api/vaulter-sheets/v1/workbooks/'.$templateId)->assertOk();
    $this->postJson('/api/vaulter-sheets/v1/workbooks/'.$templateId.'/commands', [
        'command_id' => 'tpl-v2-edit',
        'expected_generation' => $head->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [
            ['kind' => 'set_text', 'sheet_id' => $sheetId, 'row' => 1, 'column' => 1, 'expected' => ['text' => 'Template V1'], 'value' => 'Template V2'],
        ],
    ], ['If-Match' => $head->headers->get('ETag')])->assertOk();

    // Clone from pinned v1 revision -> new workbook keeps "Template V1" while template head stays "Template V2".
    $folder = $this->driveHandle->folders()->create('Clones');
    $cloned = $this->postJson('/api/vaulter-sheets/v1/drives/'.$this->drive.'/workbooks/from-template', [
        'request_key' => 'clone-tpl-v1',
        'name' => 'April Budget',
        'parent_id' => $folder->id,
        'template_node_id' => $templateId,
        'template_revision_id' => $rev1,
    ])->assertCreated()
        ->assertJsonPath('data.kind', 'template')
        ->assertJsonPath('data.node.parent_id', $folder->id)
        ->assertJsonPath('data.node.name', 'April Budget');

    $clonedId = (string) $cloned->json('data.node.id');
    expect($clonedId)->not->toBe($templateId);

    $this->getJson('/api/vaulter-sheets/v1/workbooks/'.$clonedId.'/ranges?sheet_id='.$sheetId.'&range=A1:A1')
        ->assertOk()
        ->assertJsonPath('data.0.cells.0.value', 'Template V1');

    $this->getJson('/api/vaulter-sheets/v1/workbooks/'.$templateId.'/ranges?sheet_id='.$sheetId.'&range=A1:A1')
        ->assertOk()
        ->assertJsonPath('data.0.cells.0.value', 'Template V2');
});

it('recovers stale provision leases and unpins expired provision records via vaulter-sheets:recover', function (): void {
    $stream = fopen('php://temp', 'w+b');
    fwrite($stream, 'a,b');
    rewind($stream);
    $staged = app(ContentStore::class)->stage($stream);
    fclose($stream);
    $blobId = app(BlobStore::class)->commitStaged($staged, BlobScope::forUpload('tenant', '1', $this->drive))->id;
    $staged->discard();

    $expiredId = (string) Str::uuid7();
    $staleId = (string) Str::uuid7();
    DB::table('v_sheets_workbook_provisions')->insert([
        [
            'id' => $expiredId,
            'tenant_id' => 1,
            'project_scope' => 'drive:'.$this->drive,
            'subject_type' => 'user',
            'subject_id' => 1,
            'request_key' => 'expired-prov',
            'fingerprint' => str_repeat('a', 64),
            'kind' => 'import',
            'target_drive_id' => $this->drive,
            'parent_node_id' => null,
            'name' => 'Old.xlsx',
            'source_node_id' => 'src-1',
            'template_revision_id' => null,
            'source_blob_id' => $blobId,
            'state' => 'succeeded',
            'created_node_id' => 'node-1',
            'created_document_id' => null,
            'report' => null,
            'error_code' => null,
            'lease_until' => null,
            'created_at' => '2020-01-01 00:00:00',
            'finished_at' => '2020-01-01 00:01:00',
            'keep_until' => '2020-01-02 00:00:00',
        ],
        [
            'id' => $staleId,
            'tenant_id' => 1,
            'project_scope' => 'drive:'.$this->drive,
            'subject_type' => 'user',
            'subject_id' => 1,
            'request_key' => 'stale-prov',
            'fingerprint' => str_repeat('b', 64),
            'kind' => 'template',
            'target_drive_id' => $this->drive,
            'parent_node_id' => null,
            'name' => 'Stuck.xlsx',
            'source_node_id' => 'tpl-1',
            'template_revision_id' => null,
            'source_blob_id' => null,
            'state' => 'processing',
            'created_node_id' => null,
            'created_document_id' => null,
            'report' => null,
            'error_code' => null,
            'lease_until' => '2020-01-01 00:00:00',
            'created_at' => '2020-01-01 00:00:00',
            'finished_at' => null,
            'keep_until' => '2030-01-01 00:00:00',
        ],
    ]);
    app(VaulterDatabase::class)->transaction(static function () use ($blobId, $expiredId): void {
        app(BlobPins::class)->pin($blobId, LaravelWorkbookProvisioner::SOURCE_PIN_OWNER, $expiredId);
    });
    expect(app(BlobPins::class)->countByOwner()[LaravelWorkbookProvisioner::SOURCE_PIN_OWNER] ?? 0)->toBe(1);

    $this->artisan('vaulter-sheets:recover')->assertSuccessful();

    expect(DB::table('v_sheets_workbook_provisions')->where('id', $expiredId)->exists())->toBeFalse()
        ->and(app(BlobPins::class)->countByOwner()[LaravelWorkbookProvisioner::SOURCE_PIN_OWNER] ?? 0)->toBe(0);

    $staleRow = DB::table('v_sheets_workbook_provisions')->where('id', $staleId)->first();
    expect($staleRow)->not->toBeNull()
        ->and($staleRow->state)->toBe('failed')
        ->and($staleRow->error_code)->toBe('lease_expired');
});
