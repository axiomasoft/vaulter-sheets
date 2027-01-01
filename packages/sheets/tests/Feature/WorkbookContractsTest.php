<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Tests\Feature;

use Illuminate\Database\Connection;
use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Str;
use LogicException;
use Override;
use PDO;
use PHPUnit\Framework\Attributes\TestWith;
use RuntimeException;
use stdClass;
use Vaulter\Documents\DocumentsManager;
use Vaulter\Documents\Events\Documents\DocumentContentUpdated;
use Vaulter\Drive\Access\Roles\RoleRegistry;
use Vaulter\Drive\Access\ValueObjects\Subject;
use Vaulter\Drive\Contracts\DriveHandle;
use Vaulter\Drive\Data\Access\GrantInput;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Http\Support\NodeRequestContext;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Sheets\Contracts\GuardedWorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookCatalogReader;
use Vaulter\Sheets\Contracts\WorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookRecoveryContext;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Jobs\RunWorkbookCommand;
use Vaulter\Sheets\Projections\PublishCellProjection;
use Vaulter\Sheets\Tests\TestCase;

final class WorkbookContractsTest extends TestCase
{
    private DriveHandle $drive;

    private SchemaHelpers $schema;

    private Connection $db;

    #[Override]
    protected function setUp(): void
    {
        parent::setUp();
        self::assertSame(0, Artisan::call('migrate:fresh'));
        $this->actingAs(V1::user());
        $this->drive = DriveTestHelpers::drive();
        $this->schema = app(SchemaHelpers::class);
        $this->db = $this->schema->dbConnection();
        config(['vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts']]);
    }

    /** @return array{string, DriveContext, WorkbookMarker} */
    private function workbook(DriveHandle $drive, bool $publish = false): array
    {
        $fixture = dirname(__DIR__, 3).'/runtime/tests/fixtures/budget-v2.json';
        $node = $this->postJson(V1::url('drives/'.$drive->snapshot()->id.'/documents'), [
            'name' => 'Budget '.Str::uuid(), 'type' => 'vaulter/spreadsheet',
            'content' => json_decode((string) file_get_contents($fixture), true, flags: JSON_THROW_ON_ERROR),
        ])->assertCreated()->json('data.id');
        self::assertIsString($node);
        $context = app(NodeRequestContext::class)->resolve(request(), $node);
        $base = app(DocumentsManager::class)->forContext($context)->content($node);
        if ($publish) {
            self::assertTrue(app(PublishCellProjection::class)->publish($node, $base->epoch, $base->stateVersion));
        }

        return [$node, $context, new WorkbookMarker($base->epoch, $base->stateVersion, $base->content->contentHash())];
    }

    private static function command(string $node, WorkbookMarker $base, int $value = 42): WorkbookCommand
    {
        return new WorkbookCommand('proposal', 'exact_base', $base->generation, $base->etag($node), [(object) [
            'kind' => 'set_number', 'sheet_id' => 'budget', 'row' => 2, 'column' => 2,
            'expected' => (object) ['number' => 1000], 'value' => $value,
        ]]);
    }

    private function snapshotReplica(): PDO
    {
        if ($this->db->getDriverName() !== 'sqlite') {
            self::markTestSkipped('The replica fixture uses a SQLite snapshot.');
        }
        $path = tempnam(sys_get_temp_dir(), 'sheets-replica-');
        self::assertIsString($path);
        $this->beforeApplicationDestroyed(function () use ($path): void {
            $this->db->setReadPdo(null);
            unlink($path);
        });
        $this->db->statement('VACUUM INTO ?', [$path]);

        return new PDO('sqlite:'.$path);
    }

    #[TestWith([false, 'guard_rejected'])]
    #[TestWith([true, 'proposal_expired'])]
    public function test_guard_veto_persists_without_replacing_and_never_reruns_on_replay(bool $throws, string $code): void
    {
        [$node, $context, $base] = $this->workbook($this->drive);
        $command = self::command($node, $base);
        $operations = app(GuardedWorkbookOperations::class);
        $result = $operations->commitGuarded($context, $node, $command, $this->db, static function () use ($throws): bool {
            if ($throws) {
                throw new WorkbookProblem('proposal_expired', 409, ['reason' => 'expired']);
            }

            return false;
        });
        self::assertSame([
            'state' => 'rejected', 'command_id' => $command->id,
            'error' => ['code' => $code, 'status' => 409, 'detail' => $throws ? ['reason' => 'expired'] : []],
        ], $result);
        self::assertEquals($result, $operations->commitGuarded($context, $node, $command, $this->db,
            static fn (): never => self::fail('A terminal rejection cannot be reauthorized.')));
        self::assertEquals($result, $operations->guardedStatus($context, $node, $command->id, $command->fingerprint()));
        self::assertEquals($result, app(WorkbookOperations::class)->status($context, $node, $command->id));
        $state = app(DocumentsManager::class)->forContext($context)->content($node);
        self::assertSame($base->position, $state->stateVersion);
        self::assertSame($base->sha256, $state->content->contentHash());
    }

    public function test_guard_does_not_run_on_a_candidate_that_lost_the_compare_and_swap(): void
    {
        [$node, $context, $base] = $this->workbook($this->drive);
        $command = self::command($node, $base);
        $plain = app(WorkbookOperations::class);
        $intervening = new WorkbookCommand('other', $command->policy, $command->generation, $command->ifMatch, $command->commands);
        $runtime = app(WorkbookRuntime::class);
        $racing = $this->createMock(WorkbookRuntime::class);
        $racing->expects(self::once())->method('exchange')->willReturnCallback(
            static function (stdClass $request) use ($runtime, $plain, $context, $node, $intervening): stdClass {
                $candidate = $runtime->exchange($request);
                Event::fakeFor(static fn (): array => $plain->commit($context, $node, $intervening), [DocumentContentUpdated::class]);

                return $candidate;
            },
        );
        app()->instance(WorkbookRuntime::class, $racing);
        $operations = app(GuardedWorkbookOperations::class);
        $result = $operations->commitGuarded($context, $node, $command, $this->db,
            static fn (): never => self::fail('A stale candidate reached the guard.'));
        self::assertSame('rejected', $result['state']);
        self::assertIsArray($result['error']);
        self::assertSame('version_conflict', $result['error']['code']);

        // Even identical command bytes cannot attribute an ordinary receipt to a guarded caller.
        $this->expectException(WorkbookProblem::class);
        $this->expectExceptionMessage('idempotency_conflict');
        $operations->guardedStatus($context, $node, $intervening->id, $command->fingerprint());
    }

    public function test_guard_observes_locked_base_and_only_a_matching_fingerprint_can_claim_the_receipt(): void
    {
        [$node, $context, $base] = $this->workbook($this->drive);
        $command = self::command($node, $base);
        $operations = app(GuardedWorkbookOperations::class);
        $result = $operations->commitGuarded($context, $node, $command, $this->db, function (Connection $locked, WorkbookMarker $marker) use ($node, $base): bool {
            self::assertSame($this->db, $locked);
            self::assertGreaterThan(0, $locked->transactionLevel());
            self::assertEquals($base, $marker);
            self::assertSame($base->position, $locked->table($this->schema->table('documents'))->where('node_id', $node)->value('state_version'));
            self::assertSame('running', $locked->table($this->schema->table('sheets_commands'))->value('state'));

            return true;
        });

        self::assertSame('committed', $result['state']);
        self::assertSame($base->position + 1, app(DocumentsManager::class)->forContext($context)->content($node)->stateVersion);
        self::assertSame($result['receipt_id'], $operations->guardedStatus($context, $node, $command->id, $command->fingerprint())['receipt_id']);
        $this->expectException(WorkbookProblem::class);
        $this->expectExceptionMessage('idempotency_conflict');
        $operations->guardedStatus($context, $node, $command->id, self::command($node, $base, 43)->fingerprint());
    }

    public function test_guarded_status_rejects_an_ordinary_fingerprint_even_if_the_guard_marker_survived(): void
    {
        [$node, $context, $base] = $this->workbook($this->drive);
        $command = self::command($node, $base);
        $result = app(WorkbookOperations::class)->commit($context, $node, $command);
        self::assertSame('committed', $result['state']);
        // A legacy worker completing a reclaimed command leaves the original intent intact.
        $row = $this->db->table($this->schema->table('sheets_commands'))->where('command_id', $command->id);
        self::assertSame($command->fingerprint(), $row->value('fingerprint'));
        $row->update(['intent' => '{"guarded":true}']);

        $this->expectException(WorkbookProblem::class);
        $this->expectExceptionMessage('idempotency_conflict');
        app(GuardedWorkbookOperations::class)->guardedStatus($context, $node, $command->id, $command->fingerprint());
    }

    #[TestWith([true])]
    #[TestWith([false])]
    public function test_guarded_status_checks_current_view_and_edit_access_despite_replica_lag(bool $committed): void
    {
        [$node, , $base] = $this->workbook($this->drive);
        $writer = V1::user(2);
        config(['vaulter-drive.access.permission_driver' => 'database']);
        $subject = Subject::ofModel($writer);
        $grant = $this->drive->access()->grant($node, new GrantInput(subject: $subject, role: RoleRegistry::WRITER));
        $this->actingAs($writer);
        $context = app(NodeRequestContext::class)->resolve(request(), $node);
        $command = self::command($node, $base);
        $operations = app(GuardedWorkbookOperations::class);
        $replica = $this->snapshotReplica();
        $operations->commitGuarded($context, $node, $command, $this->db, static fn (): bool => $committed);
        $this->db->setReadPdo($replica);
        $status = $operations->guardedStatus($context, $node, $command->id, $command->fingerprint());
        self::assertSame($committed ? 'committed' : 'rejected', $status['state']);
        self::assertSame($replica, $this->db->getReadPdo());

        $this->drive->access()->revoke($node, $grant);
        if ($committed) {
            $this->expectException(NodeNotFoundException::class);
        } else {
            // A reader may still view the document, but only editors can see a rejection.
            $this->drive->access()->grant($node, new GrantInput(subject: $subject, role: RoleRegistry::READER));
            $this->expectException(WorkbookProblem::class);
            $this->expectExceptionMessage('resource_unavailable');
        }
        $operations->guardedStatus($context, $node, $command->id, $command->fingerprint());
    }

    public function test_a_different_connection_is_refused_before_claiming_the_command(): void
    {
        [$node, $context, $base] = $this->workbook($this->drive);
        try {
            app(GuardedWorkbookOperations::class)->commitGuarded($context, $node, self::command($node, $base), clone $this->db,
                static fn (): never => self::fail('Wrong connection reached the guard.'));
            self::fail('Expected a connection mismatch.');
        } catch (LogicException $exception) {
            self::assertStringContainsString('same active transaction connection', $exception->getMessage());
        }
        self::assertFalse($this->db->table($this->schema->table('sheets_commands'))->exists());
    }

    public function test_failed_finalization_rolls_back_and_neither_recovery_nor_plain_commit_can_bypass_reauthorization(): void
    {
        [$node, $context, $base] = $this->workbook($this->drive);
        $command = self::command($node, $base);
        $operations = app(GuardedWorkbookOperations::class);
        $table = $this->schema->table('sheets_commands');
        $this->db->listen(static function (QueryExecuted $query) use ($table): void {
            if (str_starts_with($query->sql, 'update') && str_contains($query->sql, $table) && in_array('committed', $query->bindings, true)) {
                throw new RuntimeException('receipt failure');
            }
        });
        try {
            $operations->commitGuarded($context, $node, $command, $this->db, static fn (): bool => true);
            self::fail('Expected a failed receipt write.');
        } catch (RuntimeException $exception) {
            self::assertSame('receipt failure', $exception->getMessage());
        }
        $row = $this->db->table($table)->sole();
        self::assertIsString($row->id);
        self::assertSame('running', $row->state);
        self::assertNull($row->lease_until);
        self::assertNull($row->receipt_id);
        // Older workers compare only the fingerprint before reclaiming an abandoned lease.
        self::assertNotSame($command->fingerprint(), $row->fingerprint);
        self::assertSame('running', $operations->guardedStatus($context, $node, $command->id, $command->fingerprint())['state']);
        Queue::fake();
        self::assertSame(0, Artisan::call('vaulter-sheets:recover'));
        Queue::assertNotPushed(RunWorkbookCommand::class);
        $resolver = $this->createMock(WorkbookRecoveryContext::class);
        $resolver->expects(self::never())->method('run');
        app()->instance(WorkbookRecoveryContext::class, $resolver);
        app()->call(new RunWorkbookCommand($row->id)->handle(...));
        try {
            app(WorkbookOperations::class)->commit($context, $node, $command);
            self::fail('An unguarded caller reclaimed the command.');
        } catch (WorkbookProblem $problem) {
            self::assertSame('idempotency_conflict', $problem->problem);
        }
        self::assertSame($base->sha256, app(DocumentsManager::class)->forContext($context)->content($node)->content->contentHash());
        $result = $operations->commitGuarded($context, $node, $command, $this->db, static fn (): bool => false);
        self::assertSame('rejected', $result['state']);
    }

    public function test_bulk_metadata_filters_by_actor_and_drive_before_reading_only_projected_headers(): void
    {
        $other = DriveTestHelpers::drive();
        [$first, , $marker] = $this->workbook($this->drive, true);
        [$second] = $this->workbook($other, true);
        [$denied] = $this->workbook($this->drive, true);
        $reader = V1::user(2);
        config(['vaulter-drive.access.permission_driver' => 'database']);
        $grant = new GrantInput(subject: Subject::ofModel($reader), role: RoleRegistry::READER);
        $this->drive->access()->grant($first, $grant);
        $other->access()->grant($second, $grant);
        $catalogs = app(WorkbookCatalogReader::class);
        $firstDrive = $this->drive->snapshot()->id;
        $secondDrive = $other->snapshot()->id;
        /** @var Collection<int, QueryExecuted> $queries */
        $queries = new Collection;
        $this->db->listen(static function (QueryExecuted $query) use ($queries): void {
            if (str_contains($query->sql, 'sheets_projection_') || str_contains($query->sql, 'document_payloads')) {
                $queries->push($query);
            }
        });

        self::assertSame([], $catalogs->catalogMany($reader, [$firstDrive => [$denied, $second]]));
        self::assertCount(0, $queries);
        $result = $catalogs->catalogMany($reader, [$firstDrive => [$first, $denied], $secondDrive => [$second]]);
        self::assertCount(2, $result);
        self::assertArrayNotHasKey($denied, $result);
        self::assertEquals($marker, $result[$first]['marker']);
        self::assertSame(['budget' => 'Budget', 'grid' => 'Grid'], $result[$first]['sheets']);
        self::assertSame('budget', $result[$second]['tables']['monthly']['sheet_id']);
        self::assertSame('Доход', $result[$first]['tables']['monthly']['columns']['income']);
        self::assertSame(['marker', 'sheets', 'tables'], array_keys($result[$first]));
        $query = $queries->sole();
        self::assertNotContainsEquals($denied, $query->bindings);
        $select = explode(' from ', $query->sql)[0];
        foreach (['*', 'snapshot', 'content', 'literal', 'formula', 'calculated', 'spill_value'] as $field) {
            self::assertStringNotContainsString($field, $select);
        }
    }

    public function test_new_workbooks_enter_the_catalog_via_the_outbox_and_a_stale_head_is_omitted(): void
    {
        [$node, $context, $base] = $this->workbook($this->drive);
        $actor = V1::user();
        $batch = [$this->drive->snapshot()->id => [$node]];
        $catalogs = app(WorkbookCatalogReader::class);
        $beforePublication = $catalogs->catalogMany($actor, $batch);
        self::assertSame([], $beforePublication);
        self::assertSame(0, Artisan::call('vaulter:relay', ['--once' => true, '--consumer' => PublishCellProjection::ID]));
        self::assertEquals($base, $catalogs->catalogMany($actor, $batch)[$node]['marker']);

        Event::fakeFor(static fn (): array => app(WorkbookOperations::class)->commit($context, $node, self::command($node, $base)),
            [DocumentContentUpdated::class]);
        self::assertSame([], $catalogs->catalogMany($actor, $batch));
    }

    #[TestWith([false])]
    #[TestWith([true])]
    public function test_bulk_authorization_honors_revocation_before_and_during_the_query(bool $replicaLag): void
    {
        [$node] = $this->workbook($this->drive, true);
        $reader = V1::user(2);
        config(['vaulter-drive.access.permission_driver' => 'database']);
        $grant = $this->drive->access()->grant($node, new GrantInput(subject: Subject::ofModel($reader), role: RoleRegistry::READER));
        if ($replicaLag) {
            $this->db->setReadPdo($this->snapshotReplica());
        }
        $readPdo = $this->db->getReadPdo();
        $reads = 0;
        $this->db->listen(function (QueryExecuted $query) use ($grant, $node, &$reads): void {
            if (str_contains($query->sql, 'sheets_projection_columns') && ++$reads === 1) {
                $this->drive->access()->revoke($node, $grant);
            }
        });
        $batch = [$this->drive->snapshot()->id => [$node]];
        $catalogs = app(WorkbookCatalogReader::class);
        self::assertSame([], $catalogs->catalogMany($reader, $batch));
        self::assertSame(1, $reads);
        self::assertSame($readPdo, $this->db->getReadPdo());
        self::assertSame([], $catalogs->catalogMany($reader, $batch));
        self::assertSame(1, $reads, 'A revoked reader must be filtered before querying projections.');
    }

    public function test_trashing_a_directly_shared_workbook_during_projection_omits_only_its_catalog(): void
    {
        [$node] = $this->workbook($this->drive, true);
        [$other] = $this->workbook($this->drive, true);
        $reader = V1::user(2);
        config(['vaulter-drive.access.permission_driver' => 'database']);
        $grant = new GrantInput(subject: Subject::ofModel($reader), role: RoleRegistry::READER);
        $this->drive->access()->grant($node, $grant);
        $this->drive->access()->grant($other, $grant);
        $trashed = false;
        $this->db->listen(function (QueryExecuted $query) use ($node, &$trashed): void {
            if (!$trashed && str_contains($query->sql, 'sheets_projection_columns')) {
                $trashed = true;
                $this->drive->nodes()->trash($node);
            }
        });

        $batch = [$this->drive->snapshot()->id => [$node, $other]];
        $catalogs = app(WorkbookCatalogReader::class)->catalogMany($reader, $batch);
        self::assertTrue($trashed);
        self::assertArrayNotHasKey($node, $catalogs);
        self::assertArrayHasKey($other, $catalogs);
    }

    public function test_catalog_cap_counts_all_drives_before_querying(): void
    {
        $reader = app(WorkbookCatalogReader::class);
        $actor = V1::user();
        $ids = array_map(strval(...), range(1, 25));
        self::assertSame([], $reader->catalogMany($actor, [1 => $ids, 2 => $ids]));
        $this->db->enableQueryLog();
        try {
            $reader->catalogMany($actor, [1 => $ids, 2 => $ids, 3 => ['51']]);
            self::fail('Expected the bulk limit to be enforced.');
        } catch (WorkbookProblem $problem) {
            self::assertSame('limit_exceeded', $problem->problem);
            self::assertSame(413, $problem->status);
        }
        self::assertSame([], $this->db->getQueryLog());
    }
}
