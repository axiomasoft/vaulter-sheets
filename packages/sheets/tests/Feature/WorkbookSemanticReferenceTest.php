<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Str;
use Vaulter\Drive\Access\Roles\RoleRegistry;
use Vaulter\Drive\Access\ValueObjects\Subject;
use Vaulter\Drive\Data\Access\GrantInput;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Http\Support\NodeRequestContext;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Contracts\WorkbookSemanticReferenceReader;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Operations\DriveWorkbookReviewSource;
use Vaulter\Sheets\Operations\WorkbookReviewSource;
use Vaulter\Sheets\Runtime\CanonicalJson;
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
    $this->reader = new TestUser;
    $this->reader->forceFill([
        'id' => 2,
        'name' => 'Reader User',
        'email' => 'reader@vaulter.test',
        'password' => 'secret',
    ])->save();
    $this->actingAs($this->actor);

    $this->driveHandle = Vaulter::drive(DriveTestHelpers::host())->actingAs($this->actor);
    $this->drive = (string) $this->driveHandle->model()->getKey();

    if (config('vaulter-sheets.runtime_command') === ['vaulter-sheets-runtime']) {
        config(['vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts']]);
    }
});

function createSemanticWorkbook($test): array
{
    $blank = WorkbookCodec::blank()->toArray();
    $sheetId = $blank['native']['sheetOrder'][0];
    $blank['native']['styles'] = [
        'curr' => ['n' => ['pattern' => '$#,##0.00']],
    ];
    $blank['native']['sheets'][$sheetId]['cellData'] = [
        '0' => ['0' => ['v' => 'Name', 't' => 1], '1' => ['v' => 'Amount', 't' => 1]],
        '1' => ['0' => ['v' => 'Alpha', 't' => 1], '1' => ['v' => 200, 't' => 2, 's' => 'curr']],
        '2' => ['0' => ['v' => 'Beta', 't' => 1], '1' => ['v' => 50, 't' => 2, 's' => 'curr']],
    ];
    $blank['tables'] = [[
        'table_id' => 'expenses',
        'sheet_id' => $sheetId,
        'header_row' => 1,
        'columns' => [
            ['column_id' => 'name', 'column' => 1],
            ['column_id' => 'amount', 'column' => 2],
        ],
        'rows' => [
            ['row_id' => 'r_alpha', 'row' => 2],
            ['row_id' => 'r_beta', 'row' => 3],
        ],
    ]];

    $nodeId = (string) $test->postJson(V1::url('drives/'.$test->drive.'/documents'), [
        'name' => 'SemanticBook '.Str::uuid(),
        'type' => 'vaulter/spreadsheet',
        'content' => $blank,
    ])->assertCreated()->json('data.id');

    return [$nodeId, $sheetId, '/api/vaulter-sheets/v1/workbooks/'.$nodeId];
}

it('resolves semantic references across row inserts and sorts, and returns stale after deletions', function (): void {
    [$nodeId, $sheetId, $url] = createSemanticWorkbook($this);
    $head = $this->getJson($url)->assertOk();
    $etag = (string) $head->headers->get('ETag');
    $gen = (int) $head->json('data.marker.generation');

    $rev1 = (string) $this->postJson(
        V1::url('documents/'.$nodeId.'/revisions'),
        ['label' => 'baseline'],
        ['Idempotency-Key' => (string) Str::uuid()],
    )->assertCreated()->json('data.id');

    // Insert a blank row above the table and sort ascending -> r_beta moves before r_alpha.
    $commit = $this->postJson($url.'/commands', [
        'command_id' => 'insert-and-sort',
        'expected_generation' => $gen,
        'policy' => 'exact_base',
        'commands' => [
            ['kind' => 'insert_row_before', 'sheet_id' => $sheetId, 'row' => 1, 'count' => 1],
            ['kind' => 'sort_table', 'sheet_id' => $sheetId, 'table_id' => 'expenses', 'column_id' => 'amount', 'direction' => 'asc'],
        ],
    ], ['If-Match' => $etag])->assertOk();

    $live = $this->getJson($url.'/references?table_id=expenses&rows=r_alpha,r_beta&columns=name,amount&fields=value,display_text,number_format')
        ->assertOk();
    expect($live->headers->hasCacheControlDirective('no-store'))->toBeTrue()
        ->and($live->headers->get('Vaulter-Workbook-Purpose'))->toBe('preview')
        ->and($live->json('data.status'))->toBe('resolved')
        ->and($live->json('data.pinned'))->toBeFalse()
        ->and($live->json('data.cells'))->toHaveCount(4)
        ->and($live->json('data.cells.0.row_id'))->toBe('r_alpha')
        ->and($live->json('data.cells.0.value'))->toBe('Alpha')
        ->and((float) $live->json('data.cells.1.value'))->toBe(200.0)
        ->and($live->json('data.cells.1.number_format'))->toBe('$#,##0.00')
        ->and($live->json('data.cells.2.row_id'))->toBe('r_beta')
        ->and($live->json('data.cells.2.value'))->toBe('Beta')
        ->and((float) $live->json('data.cells.3.value'))->toBe(50.0);

    $this->getJson($url.'/references?sheet_id=wrong&table_id=expenses&rows=r_alpha&columns=amount')
        ->assertOk()->assertJsonPath('data.stale_reason', 'sheet_changed')->assertJsonPath('data.cells', [])
        ->assertJsonPath('data.ranges', []);
    expect($live->json('data.calculation_state'))->toBe('calculated')
        ->and($live->json('data.calculated_position'))->toBe($live->json('data.marker.position'));

    // Delete Beta's row at row 3 (shifted down from header at row 2: Beta is row 3, Alpha is row 4).
    $after = $this->getJson($url)->assertOk();
    $delRow = $this->postJson($url.'/commands', [
        'command_id' => 'delete-beta-row',
        'expected_generation' => (int) $after->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [[
            'kind' => 'delete_row',
            'sheet_id' => $sheetId,
            'row' => 3,
            'count' => 1,
        ]],
    ], ['If-Match' => (string) $after->headers->get('ETag')])->assertOk();

    $staleRow = $this->getJson($url.'/references?table_id=expenses&rows=r_alpha,r_beta&columns=amount')
        ->assertOk();
    expect($staleRow->json('data.status'))->toBe('stale')
        ->and($staleRow->json('data.stale_reason'))->toBe('row_deleted')
        ->and($staleRow->json('data.missing_row_ids'))->toBe(['r_beta'])
        ->and($staleRow->json('data.missing_column_ids'))->toBe([]);

    // Pinned reference against baseline revision still resolves Beta=50 and Alpha=200!
    $pinnedRef = $this->getJson($url.'/references?table_id=expenses&rows=r_alpha,r_beta&columns=amount&revision_id='.$rev1)
        ->assertOk();
    expect($pinnedRef->json('data.status'))->toBe('resolved')
        ->and($pinnedRef->json('data.pinned'))->toBeTrue()
        ->and($pinnedRef->json('data.revision_id'))->toBe($rev1)
        ->and((float) $pinnedRef->json('data.cells.0.value'))->toBe(200.0)
        ->and((float) $pinnedRef->json('data.cells.1.value'))->toBe(50.0);

    // Pinned range against baseline revision also reads pre-mutation coordinates.
    $pinnedRange = $this->getJson($url.'/ranges?sheet_id='.$sheetId.'&range=B2:B3&revision_id='.$rev1)
        ->assertOk();
    expect((float) $pinnedRange->json('data.0.cells.0.value'))->toBe(200.0)
        ->and((float) $pinnedRange->json('data.0.cells.1.value'))->toBe(50.0);

    // Delete amount column -> live check reports column_deleted.
    $beforeDelCol = $this->getJson($url)->assertOk();
    $delCol = $this->postJson($url.'/commands', [
        'command_id' => 'delete-amount-col',
        'expected_generation' => (int) $beforeDelCol->json('data.marker.generation'),
        'policy' => 'exact_base',
        'commands' => [[
            'kind' => 'delete_column',
            'sheet_id' => $sheetId,
            'column' => 2,
            'count' => 1,
        ]],
    ], ['If-Match' => (string) $beforeDelCol->headers->get('ETag')])->assertOk();

    $staleCol = $this->getJson($url.'/references?table_id=expenses&rows=r_alpha&columns=amount')
        ->assertOk();
    expect($staleCol->json('data.status'))->toBe('stale')
        ->and($staleCol->json('data.stale_reason'))->toBe('column_deleted')
        ->and($staleCol->json('data.missing_column_ids'))->toBe(['amount']);

    // Unknown table_id reports table_deleted.
    $staleTable = $this->getJson($url.'/references?table_id=does_not_exist&rows=r_alpha&columns=name')
        ->assertOk();
    expect($staleTable->json('data.status'))->toBe('stale')
        ->and($staleTable->json('data.stale_reason'))->toBe('table_deleted');
});

it('isolates foreign revisions and enforces double-auth ACL and snapshot digests', function (): void {
    [$node1, $sheet1, $url1] = createSemanticWorkbook($this);
    [$node2, , $url2] = createSemanticWorkbook($this);

    $revNode1 = (string) $this->postJson(
        V1::url('documents/'.$node1.'/revisions'),
        ['label' => 'node1-rev'],
        ['Idempotency-Key' => (string) Str::uuid()],
    )->assertCreated()->json('data.id');
    $revNode2 = (string) $this->postJson(
        V1::url('documents/'.$node2.'/revisions'),
        ['label' => 'node2-rev'],
        ['Idempotency-Key' => (string) Str::uuid()],
    )->assertCreated()->json('data.id');

    // Passing node2's revision_id when reading node1 returns neutral 404 with no-store.
    $foreignRef = $this->getJson($url1.'/references?table_id=expenses&rows=r_alpha&columns=amount&revision_id='.$revNode2)
        ->assertNotFound()
        ->assertJsonPath('code', 'resource_unavailable');
    expect($foreignRef->headers->hasCacheControlDirective('no-store'))->toBeTrue();

    $this->getJson($url1.'/ranges?sheet_id='.$sheet1.'&range=B2:B2&revision_id='.$revNode2)
        ->assertNotFound()
        ->assertJsonPath('code', 'resource_unavailable');

    $this->getJson($url1.'/references?table_id=expenses&rows=r_alpha&columns=amount&revision_id=missing-rev')
        ->assertNotFound()
        ->assertJsonPath('code', 'resource_unavailable');

    // Enable database ACL to verify preview (View) vs export / snapshotReference (View + Download).
    config(['vaulter-drive.access.permission_driver' => 'database']);
    $access = $this->driveHandle->asSystem('semantic ref acl')->access();
    $subject = Subject::ofModel($this->reader);

    $readerGrant = $access->grant($node1, new GrantInput(subject: $subject, role: RoleRegistry::READER));
    $this->actingAs($this->reader);

    $previewOk = $this->getJson($url1.'/references?table_id=expenses&rows=r_alpha&columns=amount&purpose=preview')
        ->assertOk()
        ->assertJsonPath('data.status', 'resolved');
    expect($previewOk->headers->get('Vaulter-Workbook-Purpose'))->toBe('preview')
        ->and($previewOk->headers->hasCacheControlDirective('no-store'))->toBeTrue();

    $exportOk = $this->getJson($url1.'/references?table_id=expenses&rows=r_alpha&columns=amount&purpose=export')
        ->assertOk()
        ->assertJsonPath('data.status', 'resolved');
    expect($exportOk->headers->get('Vaulter-Workbook-Purpose'))->toBe('export');

    // Direct service contract snapshotReference() returns canonical digest for READER.
    $req = Request::create('/');
    $req->setUserResolver(fn (): TestUser => $this->reader);
    $ctx = app(NodeRequestContext::class)->resolve($req, $node1);
    $readerService = app(WorkbookSemanticReferenceReader::class);
    $snap = $readerService->snapshotReference($ctx, $node1, 'expenses', ['r_alpha'], ['amount'], $revNode1);
    expect($snap['status'])->toBe('resolved')
        ->and($snap['pinned'])->toBeTrue()
        ->and($snap['revision_id'])->toBe($revNode1)
        ->and($snap['digest'])->toBeString()->toHaveLength(64);

    $source = app(WorkbookReviewSource::class);
    $frozen = $source->freeze($ctx, $node1, $revNode1, $sheet1, 'expenses', ['r_alpha'], ['amount']);
    $driveSource = $this->driveHandle->actingAs($this->reader)->extension(DriveWorkbookReviewSource::class);
    expect($driveSource->freeze($node1, $revNode1, $sheet1, 'expenses', ['r_alpha'], ['amount']))->toEqual($frozen);
    $selector = ['sheet_id' => $sheet1, 'table_id' => 'expenses', 'row_ids' => ['r_alpha'], 'column_ids' => ['amount']];
    expect($frozen['sourceKind'])->toBe('sheets.workbook_revision')
        ->and($frozen['sourceSelector'])->toBe($selector)
        ->and($frozen['sourceRevisionId'])->toBe($revNode1)
        ->and($frozen['resolvedValue']['calculated_position'])->toBe($snap['marker']->position)
        ->and($frozen['resolvedValue']['cells'][0]['number_format'])->toBe('$#,##0.00')
        ->and($frozen['valueSha256'])->toBe(CanonicalJson::sha256((object) [
            'selector' => (object) $selector, 'cells' => [(object) $frozen['resolvedValue']['cells'][0]],
        ]))->toBe($snap['value_digest']);
    expect(static fn () => $source->freeze($ctx, $node1, $revNode1, 'different', 'expenses', ['r_alpha'], ['amount']))
        ->toThrow(WorkbookProblem::class, 'unknown_target');

    // Downgrade to PREVIEWER (View without Download): preview works, export & snapshotReference fail closed (404).
    $access->revoke($node1, $readerGrant);
    $access->grant($node1, new GrantInput(subject: $subject, role: RoleRegistry::PREVIEWER));

    $this->getJson($url1.'/references?table_id=expenses&rows=r_alpha&columns=amount&purpose=preview')
        ->assertOk();
    $deniedExport = $this->getJson($url1.'/references?table_id=expenses&rows=r_alpha&columns=amount&purpose=export')
        ->assertNotFound()
        ->assertJsonPath('code', 'resource_unavailable')
        ->assertJsonMissingPath('data');
    expect($deniedExport->headers->hasCacheControlDirective('no-store'))->toBeTrue();

    expect(static fn () => $driveSource->freeze($node1, $revNode1, $sheet1, 'expenses', ['r_alpha'], ['amount']))
        ->toThrow(WorkbookProblem::class, 'resource_unavailable');
    $deniedCtx = app(NodeRequestContext::class)->resolve($req, $node1);
    expect(static fn () => $readerService->snapshotReference($deniedCtx, $node1, 'expenses', ['r_alpha'], ['amount'], $revNode1))
        ->toThrow(WorkbookProblem::class, 'resource_unavailable');
});

it('checks realtime /readyz via vaulter-sheets:doctor-runtime when realtime is configured', function (): void {
    config([
        'vaulter-sheets.runtime_url' => null,
        'vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts'],
        'vaulter-sheets.max_snapshot_bytes' => 1_023,
        'vaulter-sheets.max_message_bytes' => 1_024,
        'vaulter-sheets.exchange.formats' => [],
        'vaulter.modules.sheets-realtime' => true,
        'vaulter-sheets.realtime.url' => 'http://realtime.test',
    ]);

    Http::fake([
        'realtime.test/readyz' => Http::sequence()
            ->push(['ready' => true], 200)
            ->push(['ready' => false], 503),
    ]);

    $this->artisan('vaulter-sheets:doctor-runtime')
        ->expectsOutputToContain('runtime ok')
        ->assertExitCode(0);

    $this->artisan('vaulter-sheets:doctor-runtime')
        ->expectsOutputToContain('realtime_unavailable')
        ->assertExitCode(1);
});

it('keeps the marker, calculated position and frozen value of each checkpoint after another edit', function (): void {
    [$node, $sheet, $url] = createSemanticWorkbook($this);
    $request = Request::create('/');
    $request->setUserResolver(fn (): TestUser => $this->actor);
    $context = app(NodeRequestContext::class)->resolve($request, $node);
    $reader = app(WorkbookSemanticReferenceReader::class);
    $source = app(WorkbookReviewSource::class);
    $snapshots = [];
    foreach ([200, 201] as $value) {
        $head = $this->getJson($url)->assertOk();
        $revision = (string) $this->postJson(V1::url('documents/'.$node.'/revisions'), [
            'label' => 'Amount '.$value,
        ], ['Idempotency-Key' => (string) Str::uuid()])->assertCreated()->json('data.id');
        $snapshots[] = [$revision, $head->json('data.marker'), $source->freeze(
            $context, $node, $revision, $sheet, 'expenses', ['r_alpha'], ['amount'],
        )];
        $this->postJson($url.'/commands', [
            'command_id' => 'advance-'.$value,
            'expected_generation' => $head->json('data.marker.generation'),
            'policy' => 'exact_base',
            'commands' => [[
                'kind' => 'set_number', 'sheet_id' => $sheet, 'row' => 2, 'column' => 2,
                'expected' => ['number' => $value], 'value' => $value + 1,
            ]],
        ], ['If-Match' => $head->headers->get('ETag')])->assertOk();
    }
    expect($snapshots[0][1]['position'])->toBeLessThan($snapshots[1][1]['position']);
    foreach ($snapshots as [$revision, $marker, $expected]) {
        $semantic = $reader->snapshotReference($context, $node, 'expenses', ['r_alpha'], ['amount'], $revision);
        $range = $reader->readRangeAtRevision($context, $node, $sheet, 'B2', 1, ['value'], $revision);
        foreach ([$semantic, $range] as $result) {
            expect($result['marker']->position)->toBe($marker['position'])
                ->and($result['marker']->generation)->toBe($marker['generation'])
                ->and($result['marker']->sha256)->toBe($marker['sha256']);
        }
        expect($semantic['calculated_position'])->toBe($marker['position'])
            ->and($source->freeze($context, $node, $revision, $sheet, 'expenses', ['r_alpha'], ['amount']))->toEqual($expected);
    }
});
