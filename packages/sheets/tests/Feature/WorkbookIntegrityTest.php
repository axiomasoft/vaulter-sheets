<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Tests\Feature;

use Closure;
use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\TestWith;
use stdClass;
use Symfony\Component\HttpFoundation\Response;
use Vaulter\Documents\DocumentsManager;
use Vaulter\Documents\Events\Documents\DocumentContentUpdated;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Http\Support\NodeRequestContext;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Sheets\Contracts\WorkbookRecoveryContext;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Jobs\RunWorkbookCommand;
use Vaulter\Sheets\Projections\PublishCellProjection;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Support\HostKeyIdentity;
use Vaulter\Sheets\Support\WorkbookClock;
use Vaulter\Sheets\Tests\TestCase;
use Vaulter\Testing\Fixtures\TestUser;

final class WorkbookIntegrityTest extends TestCase
{
    /** @param list<int> $extraRows */
    private function createWorkbook(array $extraRows = []): string
    {
        self::assertSame(0, Artisan::call('migrate:fresh'));
        $this->actingAs((new TestUser)->forceFill(['id' => 1]));
        $drive = Vaulter::drive(DriveTestHelpers::host())->model()->id;
        $runtime = dirname(__DIR__, 3).'/runtime';
        config(['vaulter-sheets.runtime_command' => ['node', $runtime.'/src/cli.ts']]);
        /** @var array{tables: list<array{rows: list<mixed>}>, native: array{sheets: array{budget: array{cellData: array<int, mixed>}}}} $content */
        $content = json_decode((string) file_get_contents($runtime.'/tests/fixtures/budget-v2.json'), true, flags: JSON_THROW_ON_ERROR);
        foreach ($extraRows as $row) {
            $content['tables'][0]['rows'][] = ['row_id' => 'r'.$row, 'row' => $row];
            $content['native']['sheets']['budget']['cellData'][$row - 1] = [1 => ['t' => 2, 'v' => $row]];
        }
        $node = $this->postJson(V1::url('drives/'.$drive.'/documents'), [
            'name' => 'Budget', 'type' => 'vaulter/spreadsheet', 'content' => $content,
        ])->assertCreated()->json('data.id');
        self::assertIsString($node);

        return '/api/vaulter-sheets/v1/workbooks/'.$node;
    }

    public function test_stale_merge_cannot_discard_an_intervening_edit_to_b1(): void
    {
        $url = $this->createWorkbook();
        $base = $this->getJson($url)->assertOk();
        $headers = ['If-Match' => $base->headers->get('ETag')];
        $generation = $base->json('data.marker.generation');
        $edit = $this->postJson($url.'/commands', [
            'command_id' => 'edit-b1', 'policy' => 'rebase_cells', 'expected_generation' => $generation,
            'commands' => [[
                'kind' => 'set_number', 'sheet_id' => 'grid', 'row' => 1, 'column' => 2,
                'expected' => ['number' => 45659], 'value' => 42,
            ]],
        ], $headers)->assertOk();

        $merge = [
            'expected_generation' => $generation,
            'commands' => [[
                'kind' => 'merge_cells', 'sheet_id' => 'grid',
                'start_row' => 1, 'start_column' => 1, 'end_row' => 1, 'end_column' => 2,
            ]],
        ];
        $this->postJson($url.'/commands', $merge + ['command_id' => 'rebase', 'policy' => 'rebase_cells'], $headers)
            ->assertUnprocessable()->assertJsonPath('code', 'invalid_command');
        $this->getJson($url.'/commands/rebase')->assertNotFound();
        $this->postJson($url.'/commands', $merge + ['command_id' => 'stale', 'policy' => 'exact_base'], $headers)
            ->assertConflict()->assertJsonPath('data.error.code', 'version_conflict');
        $this->getJson($url)->assertOk()->assertHeader('ETag', $edit->headers->get('ETag'))
            ->assertJsonPath('data.workbook.native.sheets.grid.cellData.0.1.v', 42);
    }

    #[TestWith(['ranges?sheet_id=budget&range=B2', 'data.0.cells.0'])]
    #[TestWith(['references?table_id=monthly&rows=jan&columns=income', 'data.cells.0'])]
    public function test_pinned_read_survives_projection_gc_between_dimensions_and_cells(string $query, string $cell): void
    {
        [$result, $position] = $this->readDuringProjectionGc($this->createWorkbook(), $query, 'sheets_projection_sheets');
        $result->assertJsonPath($cell.'.calculated_position', $position)->assertJsonPath($cell.'.value', 1000);
    }

    public function test_fragmented_pinned_reference_preserves_order_and_marker_when_gc_follows_the_cells_query(): void
    {
        $rows = range(6, 132, 2);
        $url = $this->createWorkbook($rows);
        $ids = [...array_map(static fn (int $row): string => 'r'.$row, array_reverse($rows)), 'jan'];
        $query = 'references?table_id=monthly&columns=income&rows='.implode(',', $ids);
        [$result, $position] = $this->readDuringProjectionGc($url, $query, 'sheets_projection_cells');

        $result->assertJsonPath('data.status', 'resolved')->assertJsonPath('data.pinned', true)
            ->assertJsonPath('data.calculated_position', $position);
        $ranges = $result->json('data.ranges');
        self::assertIsArray($ranges);
        self::assertSame(array_map(static fn (int $row): string => 'B'.$row, [2, ...$rows]), array_column($ranges, 'range'));
        $cells = $result->json('data.cells');
        self::assertIsArray($cells);
        self::assertSame($ids, array_column($cells, 'row_id'));
        self::assertSame([...array_reverse($rows), 1000], array_column($cells, 'value'));
        self::assertSame(array_fill(0, 65, $position), array_column($cells, 'calculated_position'));
    }

    /** @return array{TestResponse<Response>, int} */
    private function readDuringProjectionGc(string $url, string $query, string $afterTable): array
    {
        $node = basename($url);
        $revision = $this->getJson(V1::url('documents/'.$node.'/content'))->assertOk()->json('data.revision_id');
        self::assertIsString($revision);
        $base = $this->getJson($url)->assertOk();
        $generation = $base->json('data.marker.generation');
        $position = $base->json('data.marker.position');
        self::assertIsInt($generation);
        self::assertIsInt($position);
        self::assertTrue(app(PublishCellProjection::class)->publish($node, $generation, $position));

        $schema = app(SchemaHelpers::class);
        $db = $schema->dbConnection();
        $build = $db->table($schema->table('sheets_projection_heads'))->value('build_id');
        self::assertIsString($build);
        // Publish the new live value during the pinned read so GC removes the old build.
        Event::fakeFor(fn () => $this->postJson($url.'/commands', [
            'command_id' => 'edit-income', 'policy' => 'rebase_cells', 'expected_generation' => $generation,
            'commands' => [[
                'kind' => 'set_number', 'sheet_id' => 'budget', 'row' => 2, 'column' => 2,
                'expected' => ['number' => 1000], 'value' => 2000,
            ]],
        ], ['If-Match' => $base->headers->get('ETag')])->assertOk(), [DocumentContentUpdated::class]);
        $published = false;
        $db->listen(static function (QueryExecuted $event) use ($node, $generation, $position, $schema, $afterTable, &$published): void {
            if (!$published && str_contains($event->sql, $schema->table($afterTable))) {
                $published = true;
                self::assertTrue(app(PublishCellProjection::class)->publish($node, $generation, $position + 1));
            }
        });

        $result = $this->getJson($url.'/'.$query.'&fields=value,calculated_position&revision_id='.$revision)->assertOk();
        self::assertTrue($published);
        self::assertFalse($db->table($schema->table('sheets_projection_builds'))->where('id', $build)->exists());
        if (str_starts_with($query, 'references?')) {
            $result->assertJsonPath('data.marker', $base->json('data.marker'))->assertJsonPath('data.revision_id', $revision);
        }

        return [$result, $position];
    }

    public function test_formula_fill_cannot_exceed_the_runtime_profile_cell_limit(): void
    {
        $url = $this->createWorkbook();
        $this->postJson($url.'/commands', [
            'command_id' => 'over-budget', 'policy' => 'revalidate_by_id',
            'expected_generation' => $this->getJson($url)->assertOk()->json('data.marker.generation'),
            'commands' => [self::oversizedFill()],
        ])->assertStatus(413)->assertJsonPath('code', 'limit_exceeded');
        $this->getJson($url.'/commands/over-budget')->assertNotFound();
    }

    private static function oversizedFill(): stdClass
    {
        return (object) [
            'kind' => 'fill_formula', 'sheet_id' => 'budget', 'table_id' => 'monthly', 'scope' => 'fixed_members',
            'row_ids' => array_map(strval(...), range(1, 10_001)), 'destination_column_id' => 'expenses',
            'expression' => (object) ['op' => 'add', 'left_column_id' => 'rent', 'right_column_id' => 'utilities'],
            'expected_destination' => array_fill(0, 10_001, null),
        ];
    }

    #[TestWith(['rebase_cells'])]
    #[TestWith(['revalidate_by_id'])]
    public function test_matching_pre_upgrade_intent_replays_its_receipt(string $policy): void
    {
        $receiptId = (string) Str::uuid7();
        [$url, $body, $headers] = $this->seedLegacyCommand($policy, $receiptId);
        $this->postJson($url.'/commands', $body, $headers)->assertOk()
            ->assertJsonPath('data.state', 'committed')->assertJsonPath('data.receipt_id', $receiptId);
        $this->postJson($url.'/commands', ['expected_generation' => 999] + $body, $headers)
            ->assertConflict()->assertJsonPath('code', 'idempotency_conflict');
    }

    #[TestWith(['rebase_cells', 'invalid_command', 422])]
    #[TestWith(['revalidate_by_id', 'limit_exceeded', 413])]
    public function test_recovery_rejects_incompatible_pre_upgrade_intent_once(string $policy, string $code, int $status): void
    {
        [$url, $body, $headers] = $this->seedLegacyCommand($policy, null);
        $marker = $this->getJson($url)->assertOk()->json('data.marker');
        $runtime = $this->createMock(WorkbookRuntime::class);
        $runtime->expects(self::never())->method('exchange');
        app()->instance(WorkbookRuntime::class, $runtime);
        Queue::fake();
        self::assertSame(0, Artisan::call('vaulter-sheets:recover'));
        $job = Queue::pushed(RunWorkbookCommand::class)->sole();
        self::assertInstanceOf(RunWorkbookCommand::class, $job);
        app()->call($job->handle(...));

        $this->getJson($url.'/commands/legacy')->assertStatus($status)
            ->assertJsonPath('data.state', 'rejected')->assertJsonPath('data.error.code', $code);
        $this->postJson($url.'/commands', $body, $headers)->assertStatus($status)
            ->assertJsonPath('data.state', 'rejected')->assertJsonPath('data.error.code', $code);
        $this->getJson($url)->assertOk()->assertJsonPath('data.marker', $marker);
        self::assertSame(0, Artisan::call('vaulter-sheets:recover'));
        Queue::assertPushedOnce(RunWorkbookCommand::class);
    }

    /** @return array{string, array<string, mixed>, array<string, string>} */
    private function seedLegacyCommand(string $policy, ?string $receiptId): array
    {
        $url = $this->createWorkbook();
        $node = basename($url);
        $context = app(NodeRequestContext::class)->resolve(request(), $node);
        $actor = $context->actor->ref();
        $base = app(DocumentsManager::class)->forContext($context)->content($node);
        $resolver = self::createStub(WorkbookRecoveryContext::class);
        $resolver->method('run')->willReturnCallback(
            static fn (string $tenant, string $scope, string $type, string $id, string $nodeId, Closure $operation) => $operation($context),
        );
        app()->instance(WorkbookRecoveryContext::class, $resolver);

        $merge = $policy === 'rebase_cells';
        $tag = $merge ? $this->getJson($url)->assertOk()->headers->get('ETag') : null;
        $body = [
            'policy' => $policy, 'expected_generation' => $base->epoch,
            'commands' => [$merge ? (object) [
                'kind' => 'merge_cells', 'sheet_id' => 'grid',
                'start_row' => 1, 'start_column' => 1, 'end_row' => 1, 'end_column' => 2,
            ] : self::oversizedFill()],
        ];
        // Build the old fingerprint independently of the current admission rules.
        $payload = $body + ['if_match' => $tag];
        $schema = app(SchemaHelpers::class);
        $db = $schema->dbConnection();
        $deadline = WorkbookClock::futureTimestamp($db, 3600);
        $db->table($schema->table('sheets_commands'))->insert([
            'id' => (string) Str::uuid7(), 'document_id' => $base->documentId,
            'tenant_id' => HostKeyIdentity::column($context->operation->tenant->id),
            'project_scope' => $context->operation->scope->kind.':'.$context->operation->scope->id,
            'subject_type' => $actor->type, 'subject_id' => HostKeyIdentity::column($actor->id),
            'command_id' => 'legacy', 'generation' => $base->epoch, 'base_position' => $base->stateVersion,
            'fingerprint' => CanonicalJson::sha256((object) $payload), 'replay_until' => $deadline,
            'intent' => CanonicalJson::encode((object) ($payload + ['command_id' => 'legacy', 'node_id' => $node])),
        ] + ($receiptId === null ? [
            'state' => 'running', 'worker_token' => (string) Str::uuid(), 'lease_until' => WorkbookClock::futureTimestamp($db, -1),
        ] : [
            'state' => 'committed', 'receipt_id' => $receiptId, 'committed_position' => $base->stateVersion,
            'finished_at' => WorkbookClock::nowExpr($db), 'evidence_until' => $deadline,
            'evidence' => json_encode(['state' => 'committed', 'command_id' => 'legacy', 'receipt_id' => $receiptId], JSON_THROW_ON_ERROR),
        ]));

        return [$url, $body + ['command_id' => 'legacy'], $tag === null ? [] : ['If-Match' => $tag]];
    }
}
