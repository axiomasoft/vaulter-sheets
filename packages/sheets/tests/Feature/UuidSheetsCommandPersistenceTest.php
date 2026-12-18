<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Foundation\Auth\User as Authenticatable;
use Illuminate\Support\Facades\Context;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Str;
use Packman\Context\Contracts\ContextResolverInterface;
use Packman\Context\Data\ScopeRef;
use Vaulter\Configuration\DatabaseOptions;
use Vaulter\Configuration\IdsOptions;
use Vaulter\Configuration\TenancyOptions;
use Vaulter\Contracts\Tenancy\TenantResolver;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Models\Drive;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Schema\IdStrategyResolver;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Schema\ValueObjects\KeyColumnExpectation;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Contracts\WorkbookRecoveryContext;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Events\CellProjectionReady;
use Vaulter\Sheets\Jobs\RunWorkbookCommand;
use Vaulter\Sheets\Jobs\RunWorkbookExchange;
use Vaulter\Sheets\Jobs\WorkbookRecoveryScope;
use Vaulter\Sheets\Projections\PublishCellProjection;
use Vaulter\Sheets\Schema\SheetsSchema;
use Vaulter\Sheets\Support\HostKeyIdentity;
use Vaulter\Sheets\Support\WorkbookClock;
use Vaulter\Sheets\Tests\TestCase;
use Vaulter\Support\Identity;
use Vaulter\Tenancy\PackmanTenantResolver;
use Vaulter\Tenancy\RestoreTenantContext;
use Vaulter\Tenancy\Tenancy;
use Vaulter\Testing\Fixtures\TestUser;
use Vaulter\Testing\Tenancy\MutableTenantResolver;
use Vaulter\ValueObjects\Access\Actor;

uses(TestCase::class);

afterEach(fn () => MutableTenantResolver::clearFixtureStamps());

it('persists UUID tenant_id and subject_id across commands, exchange jobs, and exchange admissions and emits projection_ready', function (): void {
    if (!Schema::hasTable('test_users')) {
        Schema::create('test_users', static function (Blueprint $table): void {
            $table->string('id')->primary();
            $table->string('name')->nullable();
            $table->string('email')->nullable();
            $table->string('password')->nullable();
        });
    }

    $tenantUuid = '01950000-0000-7000-8000-000000000001';
    $subjectUuid = '01950000-0000-7000-8000-000000000099';

    config()->set('vaulter.tenancy.enabled', true);
    config()->set('vaulter.tenancy.resolver', MutableTenantResolver::class);
    app()->forgetInstance(TenancyOptions::class);
    app()->forgetInstance(Tenancy::class);
    $tenantResolver = new MutableTenantResolver;
    $tenantResolver->tenant = $tenantUuid;
    app()->instance(TenantResolver::class, $tenantResolver);

    $actor = (new class extends Authenticatable
    {
        protected $table = 'test_users';

        protected $keyType = 'string';

        public $incrementing = false;

        public function getMorphClass(): string
        {
            return (new TestUser)->getMorphClass();
        }
    })->forceFill([
        'id' => $subjectUuid,
        'name' => 'UUID Sheet Actor',
        'email' => 'uuid-actor@vaulter.test',
    ]);
    $actor->exists = true;
    DB::table('test_users')->updateOrInsert(['id' => $subjectUuid], [
        'name' => 'UUID Sheet Actor',
        'email' => 'uuid-actor@vaulter.test',
    ]);
    config()->set('auth.providers.users.model', $actor::class);
    $this->actingAs($actor);

    $drive = Vaulter::drive(DriveTestHelpers::host())->actingAs($actor);
    $driveId = (string) $drive->model()->getKey();

    $fixture = json_decode((string) file_get_contents(dirname(__DIR__, 3).'/runtime/tests/fixtures/apply-request.json'), true);
    $fixture['workbook']['profile'] = WorkbookCodec::profile();
    $fixture['workbook']['tables'] = [[
        'table_id' => 'items',
        'sheet_id' => 'detail',
        'header_row' => 1,
        'columns' => [['column_id' => 'price', 'column' => 3]],
        'rows' => [['row_id' => 'apples', 'row' => 2]],
    ]];
    if (config('vaulter-sheets.runtime_command') === ['vaulter-sheets-runtime']) {
        config(['vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts']]);
    }
    if (config('vaulter-sheets.exchange.command') === ['vaulter-sheets-exchange']) {
        config(['vaulter-sheets.exchange.command' => ['node', dirname(__DIR__, 3).'/runtime/src/exchange/cli.ts']]);
    }
    config(['vaulter-sheets.exchange.formats' => ['csv', 'xlsx']]);

    $docRes = $this->postJson(V1::url('drives/'.$driveId.'/documents'), [
        'name' => 'UUID Workbook '.Str::uuid(),
        'type' => 'vaulter/spreadsheet',
        'content' => $fixture['workbook'],
    ])->assertCreated();

    $nodeId = (string) $docRes->json('data.id');
    $baseGen = (int) $docRes->json('data.state.epoch');
    $basePos = (int) $docRes->json('data.state.state_version');
    $url = '/api/vaulter-sheets/v1/workbooks/'.$nodeId;

    // Emit projection ready event (both class-based and string-named vaulter.sheets.projection_ready)
    $readyEvents = [];
    $typedEvents = [];
    Event::listen('vaulter.sheets.projection_ready', static function (CellProjectionReady $event) use (&$readyEvents): void {
        $readyEvents[] = $event;
    });
    Event::listen(CellProjectionReady::class, static function (CellProjectionReady $event) use (&$typedEvents): void {
        $typedEvents[] = $event;
    });

    $head = $this->getJson($url)->assertOk();
    $this->postJson($url.'/commands', [
        'command_id' => 'uuid-cmd-1',
        'expected_generation' => $head->json('data.marker.generation'),
        'policy' => 'rebase_cells',
        'commands' => [
            ['kind' => 'set_number', 'sheet_id' => 'detail', 'row' => 6, 'column' => 1, 'expected' => null, 'value' => 123],
        ],
    ], ['If-Match' => $head->headers->get('ETag')])->assertOk();

    $schema = app(SchemaHelpers::class);
    $cmdRow = DB::table($schema->table('sheets_commands'))->where('command_id', 'uuid-cmd-1')->first();
    expect($cmdRow)->not->toBeNull()
        ->and($cmdRow->tenant_id)->toBe($tenantUuid)
        ->and($cmdRow->subject_id)->toBe($subjectUuid);

    $freshHead = $this->getJson($url)->assertOk();
    expect(app(PublishCellProjection::class)->publish(
        $nodeId,
        (int) $freshHead->json('data.marker.generation'),
        (int) $freshHead->json('data.marker.position'),
    ))->toBeTrue();

    expect($readyEvents)->toHaveCount(1)
        ->and($readyEvents[0]->nodeId)->toBe($nodeId)
        ->and($readyEvents[0]->generation)->toBe((int) $freshHead->json('data.marker.generation'))
        ->and($typedEvents)->toHaveCount(1);

    // Exchange registration persists UUID tenant_id + subject_id in both jobs and admissions tables
    Queue::fake();
    $exchangeRes = $this->postJson($url.'/exchanges', [
        'request_key' => 'uuid-export-1',
        'kind' => 'export',
        'format' => 'csv',
        'source' => [
            'generation' => (int) $freshHead->json('data.marker.generation'),
            'position' => (int) $freshHead->json('data.marker.position'),
        ],
    ])->assertStatus(202);

    $jobId = (string) $exchangeRes->json('data.exchange_id');
    $jobRow = DB::table($schema->table('sheets_exchange_jobs'))->where('id', $jobId)->first();
    $admissionRow = DB::table($schema->table('sheets_exchange_admissions'))->where('job_id', $jobId)->first();

    expect($jobRow)->not->toBeNull()
        ->and($jobRow->tenant_id)->toBe($tenantUuid)
        ->and($jobRow->subject_id)->toBe($subjectUuid)
        ->and($admissionRow)->not->toBeNull()
        ->and($admissionRow->tenant_id)->toBe($tenantUuid)
        ->and($admissionRow->subject_id)->toBe($subjectUuid);

    // RunWorkbookExchange & LaravelWorkbookRecoveryContext execute under UUID tenant_id + subject_id
    app()->call([new RunWorkbookExchange($jobId), 'handle']);
    $doneJob = DB::table($schema->table('sheets_exchange_jobs'))->where('id', $jobId)->first();
    expect($doneJob->state)->toBe('succeeded');

    // RunWorkbookCommand re-dispatch recovery preserves UUID context cleanly
    $cmdUuidRowId = (string) Str::uuid7();
    $cmdObj = WorkbookCommand::fromWire((object) [
        'node_id' => $nodeId,
        'command_id' => 'uuid-cmd-recovered',
        'policy' => 'rebase_cells',
        'expected_generation' => (int) $freshHead->json('data.marker.generation'),
        'commands' => [
            (object) ['kind' => 'set_number', 'sheet_id' => 'detail', 'row' => 7, 'column' => 1, 'expected' => null, 'value' => 456],
        ],
    ], (string) $freshHead->headers->get('ETag'));
    DB::table($schema->table('sheets_commands'))->insert([
        'id' => $cmdUuidRowId,
        'document_id' => $cmdRow->document_id,
        'tenant_id' => $tenantUuid,
        'project_scope' => 'drive:'.$driveId,
        'subject_type' => $actor->getMorphClass(),
        'subject_id' => $subjectUuid,
        'command_id' => 'uuid-cmd-recovered',
        'fingerprint' => $cmdObj->fingerprint(),
        'generation' => (int) $freshHead->json('data.marker.generation'),
        'base_position' => (int) $freshHead->json('data.marker.position'),
        'state' => 'running',
        'intent' => json_encode([
            'node_id' => $nodeId,
            'command_id' => 'uuid-cmd-recovered',
            'policy' => 'rebase_cells',
            'expected_generation' => (int) $freshHead->json('data.marker.generation'),
            'if_match' => (string) $freshHead->headers->get('ETag'),
            'commands' => [
                ['kind' => 'set_number', 'sheet_id' => 'detail', 'row' => 7, 'column' => 1, 'expected' => null, 'value' => 456],
            ],
        ], JSON_THROW_ON_ERROR),
        'replay_until' => WorkbookClock::futureTimestamp($schema->dbConnection(), 3600),
    ]);

    app()->call([new RunWorkbookCommand($cmdUuidRowId), 'handle']);
    $recoveredRow = DB::table($schema->table('sheets_commands'))->where('id', $cmdUuidRowId)->first();
    expect($recoveredRow->state)->toBe('committed')
        ->and($recoveredRow->tenant_id)->toBe($tenantUuid);

    // HostKeyIdentity nil-UUID sentinel & case-insensitive matching
    config()->set('vaulter.ids.host_keys', 'uuid');
    app()->forgetInstance(IdsOptions::class);
    expect(HostKeyIdentity::column(null))->toBe(HostKeyIdentity::NIL_UUID)
        ->and(HostKeyIdentity::toNullableTenant(HostKeyIdentity::NIL_UUID))->toBeNull()
        ->and(HostKeyIdentity::toNullableTenant($tenantUuid))->toBe($tenantUuid)
        ->and(HostKeyIdentity::matches($tenantUuid, strtoupper($tenantUuid)))->toBeTrue();

    $expectations = array_map(
        static fn (KeyColumnExpectation $item): string => $item->table.'.'.$item->column.':'.$item->kind,
        app(SheetsSchema::class)->keyColumns(),
    );
    expect($expectations)->toContain(
        'sheets_commands.tenant_id:HK',
        'sheets_commands.subject_id:HK',
        'sheets_exchange_jobs.tenant_id:HK',
        'sheets_exchange_jobs.subject_id:HK',
        'sheets_exchange_admissions.tenant_id:HK',
        'sheets_exchange_admissions.subject_id:HK',
        'sheets_workbook_provisions.tenant_id:HK',
        'sheets_workbook_provisions.subject_id:HK',
    );
});

it('refuses incomplete or conflicting recovery keys before invoking the host', function (): void {
    $host = Mockery::mock(WorkbookRecoveryContext::class);
    $host->shouldNotReceive('run');
    $row = ['tenant_id' => '0', 'project_scope' => 'drive:1', 'subject_type' => 'user', 'subject_id' => 42];
    $unexpected = static fn (): never => throw new LogicException('Unexpected operation');
    foreach (array_keys($row) as $key) {
        WorkbookRecoveryScope::run((object) ([$key => ''] + $row), 'node', $host, $unexpected);
        WorkbookRecoveryScope::run((object) ([$key => '   '] + $row), 'node', $host, $unexpected);
    }
    Context::scope(
        fn () => WorkbookRecoveryScope::run((object) $row, 'node', $host, $unexpected),
        [RestoreTenantContext::CONTEXT_KEY => 'another'],
    );

    $central = Mockery::mock(WorkbookRecoveryContext::class);
    $central->shouldReceive('run')->once()->with('0', 'drive:1', 'user', '42', 'node', Mockery::type(Closure::class));
    WorkbookRecoveryScope::run((object) $row, 'node', $central, $unexpected);
});

it('treats standalone placeholders as real host keys in strict recovery', function (string $key): void {
    app()->instance(TenancyOptions::class, new TenancyOptions(true, MutableTenantResolver::class));
    expect(HostKeyIdentity::recoveryTenant($key))->toBe($key)
        ->and(HostKeyIdentity::matchesTenant(null, $key))->toBeFalse()
        ->and(HostKeyIdentity::matchesTenant($key, $key))->toBeTrue()
        ->and(HostKeyIdentity::matchesTenant('007', '7'))->toBeFalse();

    app()->instance(TenancyOptions::class, new TenancyOptions(false));
    expect(HostKeyIdentity::recoveryTenant($key))->toBeNull()
        ->and(HostKeyIdentity::matchesTenant(null, $key))->toBeTrue();
})->with(['0', HostKeyIdentity::NIL_UUID, HostKeyIdentity::NIL_ULID]);

it('verifies a live HostTenantResolver inside WorkbookRecoveryScope even for custom recovery resolvers', function (): void {
    $host = new class implements ContextResolverInterface
    {
        public ?ScopeRef $scope = null;

        public function current(): ?ScopeRef
        {
            return $this->scope;
        }
    };
    app()->instance(TenantResolver::class, new PackmanTenantResolver($host));
    app()->instance(TenancyOptions::class, new TenancyOptions(true, PackmanTenantResolver::class));
    $drive = new Drive;
    $drive->setRawAttributes(['id' => '1', 'tenant_id' => '0'], sync: true);
    $drive->exists = true;
    $user = new TestUser;
    $user->id = 42;
    $context = DriveContext::for($drive, Actor::user($user), 'corr-1');
    $custom = new class($context) implements WorkbookRecoveryContext
    {
        public function __construct(private readonly DriveContext $context) {}

        public function run(string $tenant, string $scope, string $actorType, string $actorId, string $node, Closure $operation): void
        {
            $operation($this->context);
        }
    };
    $row = (object) ['tenant_id' => '0', 'project_scope' => 'drive:1', 'subject_type' => $context->actor->ref()->type, 'subject_id' => '42'];
    $runs = 0;

    foreach ([null, new ScopeRef('global'), new ScopeRef('other')] as $scope) {
        $host->scope = $scope;
        WorkbookRecoveryScope::run($row, 'node', $custom, static function () use (&$runs): void {
            $runs++;
        });
    }
    expect($runs)->toBe(0);

    $host->scope = new ScopeRef('0');
    WorkbookRecoveryScope::run($row, 'node', $custom, static function () use (&$runs): void {
        $runs++;
    });
    expect($runs)->toBe(1);
});

it('creates configured host-key columns for each workbook ledger', function (string $mode, string $postgresType): void {
    $originalIds = app(IdsOptions::class);
    /** @var 'uuid'|'bigint'|'string'|'ulid' $mode */
    app()->instance(IdsOptions::class, new IdsOptions(hostKeys: $mode));
    $schema = new SchemaHelpers(new DatabaseOptions(tablePrefix: 'uuid_test_'), app(IdStrategyResolver::class));
    $db = $schema->dbConnection();
    $expectedType = $db->getDriverName() === 'pgsql' ? $postgresType : 'varchar';
    $db->beginTransaction();

    try {
        foreach (['documents', 'blobs'] as $owner) {
            $schema->schemaConnection()->create($schema->table($owner), static fn (Blueprint $table) => $table->uuid('id')->primary());
        }
        $sheets = new SheetsSchema($schema);
        foreach (['sheets_commands', 'sheets_exchange_jobs', 'sheets_exchange_admissions', 'sheets_workbook_provisions'] as $entity) {
            $sheets->create($entity);
            $columns = collect($schema->schemaConnection()->getColumns($schema->table($entity)))->keyBy('name');
            expect($columns['tenant_id']['type_name'] ?? null)->toBe($expectedType)
                ->and($columns['subject_id']['type_name'] ?? null)->toBe($expectedType);
        }

        [$tenant, $subject] = match ($mode) {
            'uuid' => [(string) Str::uuid7(), (string) Str::uuid7()],
            'ulid' => [(string) Str::ulid(), (string) Str::ulid()],
            'bigint' => ['9007199254740993', '9007199254740995'],
            'string' => ['tenant-a', 'actor-b'],
        };
        $ledger = $db->table($schema->table('sheets_workbook_provisions'));
        $ledger->insert([
            'id' => (string) Str::uuid7(), 'tenant_id' => $tenant, 'subject_id' => $subject,
            'project_scope' => 'drive:1', 'subject_type' => 'user', 'request_key' => 'create',
            'fingerprint' => str_repeat('a', 64), 'kind' => 'template', 'target_drive_id' => '1',
            'name' => 'Plan', 'source_node_id' => '2', 'state' => 'processing', 'keep_until' => now()->addDay(),
        ]);
        $record = $ledger->sole();
        expect(Identity::stringify($record->tenant_id))->toBe($tenant)
            ->and(Identity::stringify($record->subject_id))->toBe($subject);
    } finally {
        $db->rollBack();
        app()->instance(IdsOptions::class, $originalIds);
    }
})->with([
    ['uuid', 'uuid'],
    ['bigint', 'int8'],
    ['string', 'varchar'],
    ['ulid', 'bpchar'],
]);
