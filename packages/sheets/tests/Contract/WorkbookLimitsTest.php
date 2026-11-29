<?php

declare(strict_types=1);

use Illuminate\Support\Facades\Http;
use Packman\Config\Exceptions\InvalidConfiguration;
use Vaulter\Sheets\Configuration\WorkbookLimits;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Exchange\ExchangeWire;
use Vaulter\Sheets\Exchange\NodeWorkbookExchangeRuntime;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Runtime\HttpWorkbookRuntime;
use Vaulter\Sheets\Runtime\NodeWorkbookRuntime;
use Vaulter\Sheets\Runtime\RuntimeWire;

function limitsReadWorkbook(string $padding): stdClass
{
    $fixture = json_decode((string) file_get_contents(dirname(__DIR__, 3).'/runtime/tests/fixtures/budget-v2.json'), false, flags: JSON_THROW_ON_ERROR);
    assert($fixture instanceof stdClass);
    $fixture->tables = [];
    $fixture->profile = WorkbookCodec::profile();
    $fixture->native->sheetOrder = ['grid'];
    $grid = $fixture->native->sheets->grid;
    $fixture->native->sheets = (object) ['grid' => $grid];
    $grid->cellData = (object) ['0' => (object) ['1' => (object) ['v' => $padding, 't' => 1]]];

    return $fixture;
}

function limitsReadRequest(string $padding, string $range, string $id = 'p'): stdClass
{
    $workbook = limitsReadWorkbook($padding);

    return (object) [
        'version' => 1,
        'request_id' => $id,
        'operation' => 'read',
        'profile_id' => WorkbookCodec::PROFILE,
        'base' => (object) [
            'generation' => 0,
            'position' => 0,
            'sha256' => CanonicalJson::sha256($workbook),
        ],
        'workbook' => $workbook,
        'selector' => (object) [
            'ranges' => [(object) ['sheet_id' => 'grid', 'range' => $range]],
        ],
    ];
}

function writeTempNodeScript(string $code): string
{
    $path = tempnam(sys_get_temp_dir(), 'sheets-doctor-');
    expect($path)->toBeString();
    file_put_contents($path, $code);

    return $path;
}

it('resolves defaults, incomplete published config, inheritance, sorting and strict inequalities', function (): void {
    $defaults = WorkbookLimits::fromArray([]);
    expect($defaults->snapshotBytes)->toBe(33_554_432)
        ->and($defaults->messageBytes)->toBe(67_108_864)
        ->and($defaults->importBytes)->toBe(33_554_432)
        ->and($defaults->exportBytes)->toBe(33_554_432)
        ->and($defaults->formats)->toBe([])
        ->and($defaults->childEnvironment())->toBe([
            'SHEETS_MAX_SNAPSHOT_BYTES' => '33554432',
            'SHEETS_MAX_MESSAGE_BYTES' => '67108864',
            'SHEETS_EXCHANGE_MAX_IMPORT_BYTES' => '33554432',
            'SHEETS_EXCHANGE_MAX_EXPORT_BYTES' => '33554432',
            'SHEETS_EXCHANGE_FORMATS' => '',
        ]);

    // Incomplete published config gets the same defaults as a clean install across all consumers.
    config(['vaulter-sheets' => ['prefix' => 'api/vaulter-sheets/v1']]);
    expect(app(WorkbookCodec::class)->maxSizeBytes())->toBe(33_554_432)
        ->and(RuntimeWire::limit())->toBe(67_108_864)
        ->and(ExchangeWire::limit())->toBe(67_108_864);

    // Legacy SHEETS_EXCHANGE_MAX_BYTES inheritance and format normalization/sorting.
    $inherited = WorkbookLimits::fromArray([
        'exchange' => [
            'formats' => ' xlsx , CSV , xlsx ',
            'max_bytes' => '1048576',
            'max_export_bytes' => '2097152',
        ],
    ]);
    expect($inherited->importBytes)->toBe(1_048_576)
        ->and($inherited->exportBytes)->toBe(2_097_152)
        ->and($inherited->formats)->toBe(['csv', 'xlsx']);

    // Exchange disabled allows S = M - 1 while storing I/O for diagnostics.
    $disabled = WorkbookLimits::fromArray([
        'max_message_bytes' => 16_384,
        'max_snapshot_bytes' => 16_383,
        'exchange' => ['formats' => ''],
    ]);
    expect($disabled->snapshotBytes)->toBe(16_383)
        ->and($disabled->importBytes)->toBe(33_554_432);

    // Exchange enabled with M = 1048576, H = 65536 -> max I/O/S is 983032.
    $edge = WorkbookLimits::fromArray([
        'max_message_bytes' => 1_048_576,
        'max_snapshot_bytes' => 983_032,
        'exchange' => [
            'formats' => ['csv'],
            'max_import_bytes' => 983_032,
            'max_export_bytes' => 983_032,
        ],
    ]);
    expect($edge->metadataReserveBytes())->toBe(65_536)
        ->and($edge->maxExchangePayloadBytes())->toBe(983_032);

    $invalidCases = [
        ['max_snapshot_bytes' => 0],
        ['max_snapshot_bytes' => '0'],
        ['max_snapshot_bytes' => '12.5'],
        ['max_snapshot_bytes' => 'abc'],
        ['max_message_bytes' => 1023],
        ['max_message_bytes' => 134_217_729],
        ['max_message_bytes' => 16_384, 'max_snapshot_bytes' => 16_384],
        ['exchange' => ['max_import_bytes' => 0]],
        ['exchange' => ['max_export_bytes' => 0]],
        ['exchange' => ['max_bytes' => 0]],
        ['exchange' => ['formats' => 'csv,ods']],
        ['exchange' => ['formats' => ['ods']]],
        ['max_message_bytes' => 1_048_576, 'max_snapshot_bytes' => 983_033, 'exchange' => ['formats' => ['csv'], 'max_import_bytes' => 983_032, 'max_export_bytes' => 983_032]],
        ['max_message_bytes' => 1_048_576, 'max_snapshot_bytes' => 983_032, 'exchange' => ['formats' => ['csv'], 'max_import_bytes' => 983_033, 'max_export_bytes' => 983_032]],
        ['max_message_bytes' => 1_048_576, 'max_snapshot_bytes' => 983_032, 'exchange' => ['formats' => ['csv'], 'max_import_bytes' => 1_048_575, 'max_export_bytes' => 983_032]],
        ['max_message_bytes' => 1_048_576, 'max_snapshot_bytes' => 983_032, 'exchange' => ['formats' => ['csv'], 'max_import_bytes' => 983_032, 'max_export_bytes' => 983_033]],
    ];
    foreach ($invalidCases as $case) {
        expect(static fn (): WorkbookLimits => WorkbookLimits::fromArray($case))->toThrow(InvalidConfiguration::class);
    }
});

it('passes all five normalized limit env vars to child runtime and exchange processes', function (): void {
    $probeScript = writeTempNodeScript(<<<'JS_WRAP'
    const fs = require('node:fs');
    const stdin = fs.readFileSync(0);
    const env = {
        SHEETS_MAX_SNAPSHOT_BYTES: process.env.SHEETS_MAX_SNAPSHOT_BYTES,
        SHEETS_MAX_MESSAGE_BYTES: process.env.SHEETS_MAX_MESSAGE_BYTES,
        SHEETS_EXCHANGE_MAX_IMPORT_BYTES: process.env.SHEETS_EXCHANGE_MAX_IMPORT_BYTES,
        SHEETS_EXCHANGE_MAX_EXPORT_BYTES: process.env.SHEETS_EXCHANGE_MAX_EXPORT_BYTES,
        SHEETS_EXCHANGE_FORMATS: process.env.SHEETS_EXCHANGE_FORMATS,
    };
    if (stdin.subarray(0, 4).toString('ascii') === 'VX01') {
        const metaLen = stdin.readUInt32BE(4);
        const meta = JSON.parse(stdin.subarray(8, 8 + metaLen).toString('utf8'));
        process.stdout.write(JSON.stringify({
            version: 1,
            request_id: meta.request_id,
            ok: false,
            error: {code: 'unsupported_content', message: 'env probe', detail: env},
        }) + '\n');
    } else {
        const req = JSON.parse(stdin.toString('utf8'));
        process.stdout.write(JSON.stringify({
            version: 1,
            request_id: req.request_id,
            ok: false,
            error: {code: 'unknown_target', message: 'env probe', detail: env},
        }) + '\n');
    }
    JS_WRAP);

    try {
        config([
            'vaulter-sheets.runtime_url' => null,
            'vaulter-sheets.runtime_command' => ['node', $probeScript],
            'vaulter-sheets.exchange.command' => ['node', $probeScript],
            'vaulter-sheets.max_message_bytes' => 1_048_576,
            'vaulter-sheets.max_snapshot_bytes' => 524_288,
            'vaulter-sheets.exchange.max_import_bytes' => 262_144,
            'vaulter-sheets.exchange.max_export_bytes' => 131_072,
            'vaulter-sheets.exchange.formats' => 'xlsx,csv',
        ]);
        $expectedEnv = [
            'SHEETS_MAX_SNAPSHOT_BYTES' => '524288',
            'SHEETS_MAX_MESSAGE_BYTES' => '1048576',
            'SHEETS_EXCHANGE_MAX_IMPORT_BYTES' => '262144',
            'SHEETS_EXCHANGE_MAX_EXPORT_BYTES' => '131072',
            'SHEETS_EXCHANGE_FORMATS' => 'csv,xlsx',
        ];
        try {
            app(NodeWorkbookRuntime::class)->exchange(limitsReadRequest('', 'A1:A1'));
            test()->fail('Expected WorkbookProblem');
        } catch (WorkbookProblem $problem) {
            expect($problem->problem)->toBe('unknown_target')
                ->and($problem->detail)->toBe($expectedEnv);
        }
        try {
            app(NodeWorkbookExchangeRuntime::class)->exchange((object) [
                'version' => 1, 'request_id' => 'ex-env', 'operation' => 'import', 'format' => 'csv',
                'profile_id' => WorkbookCodec::PROFILE, 'input_b64' => base64_encode("a\n1\n"),
                'input_sha256' => hash('sha256', "a\n1\n"), 'options' => new stdClass,
            ]);
            test()->fail('Expected WorkbookProblem');
        } catch (WorkbookProblem $problem) {
            expect($problem->problem)->toBe('unsupported_content')
                ->and($problem->detail)->toBe($expectedEnv);
        }

        // Real CLI --capabilities receives all five normalized variables and echoes the exact values back.
        config(['vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts']]);
        $this->artisan('vaulter-sheets:doctor-runtime')
            ->expectsOutputToContain('runtime ok')
            ->assertExitCode(0);
    } finally {
        @unlink($probeScript);
    }
});

it('diagnoses mixed versions, legacy limits, format parity, timeouts and field mismatches via vaulter-sheets:doctor-runtime', function (): void {
    $readyzBody = '{"ready":true}'."\n";
    $readyzStatus = 200;
    Http::fake(['runtime.test/readyz' => static function () use (&$readyzBody, &$readyzStatus) {
        return Http::response($readyzBody, $readyzStatus);
    }]);

    // 1. 32/64 defaults + legacy HTTP {"ready":true} -> exit 1 legacy_runtime_limit_mismatch
    config([
        'vaulter-sheets.runtime_url' => 'http://runtime.test',
        'vaulter-sheets.max_snapshot_bytes' => 33_554_432,
        'vaulter-sheets.max_message_bytes' => 67_108_864,
        'vaulter-sheets.exchange.formats' => [],
    ]);
    $this->artisan('vaulter-sheets:doctor-runtime')
        ->expectsOutputToContain('legacy_runtime_limit_mismatch')
        ->assertExitCode(1);

    // 2. 7/8 + legacy HTTP {"ready":true} with empty formats -> exit 0
    config([
        'vaulter-sheets.max_snapshot_bytes' => 7 * 1024 * 1024,
        'vaulter-sheets.max_message_bytes' => 8 * 1024 * 1024,
        'vaulter-sheets.exchange.formats' => [],
    ]);
    $this->artisan('vaulter-sheets:doctor-runtime')
        ->expectsOutputToContain('legacy runtime ok')
        ->assertExitCode(0);

    // 2b. HTTP 503 -> exit 1 runtime_unavailable
    $readyzStatus = 503;
    $readyzBody = '{"ready":false}'."\n";
    $this->artisan('vaulter-sheets:doctor-runtime')
        ->expectsOutputToContain('runtime_unavailable')
        ->assertExitCode(1);

    // 3. New pair with PHP "xlsx,csv" and Node ["csv","xlsx"] (HTTP + CLI) -> exit 0
    $readyzStatus = 200;
    $readyzBody = json_encode([
        'ready' => true,
        'limits' => [
            'snapshot_bytes' => 33_554_432,
            'message_bytes' => 67_108_864,
            'import_bytes' => 33_554_432,
            'export_bytes' => 33_554_432,
        ],
        'formats' => ['csv', 'xlsx'],
    ], JSON_THROW_ON_ERROR)."\n";
    config([
        'vaulter-sheets.max_snapshot_bytes' => 33_554_432,
        'vaulter-sheets.max_message_bytes' => 67_108_864,
        'vaulter-sheets.exchange.max_import_bytes' => 33_554_432,
        'vaulter-sheets.exchange.max_export_bytes' => 33_554_432,
        'vaulter-sheets.exchange.formats' => 'xlsx,csv',
    ]);
    $this->artisan('vaulter-sheets:doctor-runtime')
        ->expectsOutputToContain('runtime ok')
        ->assertExitCode(0);

    // 4. Mismatch only on message_bytes -> exit 1 naming message_bytes
    $readyzBody = json_encode([
        'ready' => true,
        'limits' => [
            'snapshot_bytes' => 33_554_432,
            'message_bytes' => 8_388_608,
            'import_bytes' => 33_554_432,
            'export_bytes' => 33_554_432,
        ],
        'formats' => ['csv', 'xlsx'],
    ], JSON_THROW_ON_ERROR)."\n";
    $this->artisan('vaulter-sheets:doctor-runtime')
        ->expectsOutputToContain('message_bytes')
        ->assertExitCode(1);
});

it('diagnoses legacy and new CLI runtime capabilities, probes and timeouts via vaulter-sheets:doctor-runtime', function (): void {
    // Legacy CLI (7/8, empty formats) -> runs read=2 probe -> exit 0; then legacy CLI with exchange probe -> exit 0 / 1
    $legacyCliScript = writeTempNodeScript(<<<'JS_WRAP'
    const fs = require('node:fs');
    const input = fs.readFileSync(0, 'utf8');
    if (input === '') {
        process.stdout.write(JSON.stringify({
            version: 1,
            request_id: null,
            ok: false,
            error: {code: 'invalid_message', message: 'message must end with LF'},
        }) + '\n');
        process.exit(0);
    }
    const req = JSON.parse(input);
    process.stdout.write(JSON.stringify({
        version: 1,
        request_id: req.request_id,
        ok: true,
        operation: 'read',
        base_sha256: req.base.sha256,
        calculation: {state: 'ready', source_sha256: req.base.sha256},
        data: {ranges: [{sheet_id: 'health', range: 'A1:A1', cells: [{a1: 'A1', value: 2, formula: '=1+1', literal: null, display_text: '2', number_format: null, calc_error: null, calculated_position: 0}]}]},
    }) + '\n');
    JS_WRAP);
    $hangingScript = writeTempNodeScript('setTimeout(() => {}, 15000);');

    try {
        config([
            'vaulter-sheets.runtime_url' => null,
            'vaulter-sheets.runtime_command' => ['node', $legacyCliScript],
            'vaulter-sheets.max_snapshot_bytes' => 7 * 1024 * 1024,
            'vaulter-sheets.max_message_bytes' => 8 * 1024 * 1024,
            'vaulter-sheets.exchange.formats' => [],
        ]);
        $this->artisan('vaulter-sheets:doctor-runtime')
            ->expectsOutputToContain('legacy runtime ok')
            ->assertExitCode(0);

        // Legacy CLI with enabled csv exchange: I,O <= 1 MiB passes with real exchange cli probe, I > 1 MiB fails.
        config([
            'vaulter-sheets.exchange.command' => ['node', dirname(__DIR__, 3).'/runtime/src/exchange/cli.ts'],
            'vaulter-sheets.exchange.formats' => ['csv'],
            'vaulter-sheets.exchange.max_import_bytes' => 1_048_576,
            'vaulter-sheets.exchange.max_export_bytes' => 1_048_576,
        ]);
        $this->artisan('vaulter-sheets:doctor-runtime')
            ->expectsOutputToContain('legacy runtime ok')
            ->assertExitCode(0);

        config(['vaulter-sheets.exchange.max_import_bytes' => 1_048_577]);
        $this->artisan('vaulter-sheets:doctor-runtime')
            ->expectsOutputToContain('legacy_runtime_limit_mismatch')
            ->assertExitCode(1);

        // Negative legacy CLI read probe (!== 2) -> exit 1 runtime_unavailable
        $badProbeScript = writeTempNodeScript(<<<'JS_WRAP'
        const fs = require('node:fs');
        const input = fs.readFileSync(0, 'utf8');
        if (input === '') {
            process.stdout.write(JSON.stringify({version: 1, request_id: null, ok: false, error: {code: 'invalid_message', message: 'lf'}}) + '\n');
            process.exit(0);
        }
        const req = JSON.parse(input);
        process.stdout.write(JSON.stringify({
            version: 1, request_id: req.request_id, ok: true, operation: 'read', base_sha256: req.base.sha256,
            calculation: {state: 'ready', source_sha256: req.base.sha256},
            data: {ranges: [{sheet_id: 'health', range: 'A1:A1', cells: [{a1: 'A1', value: 3}]}]},
        }) + '\n');
        JS_WRAP);
        try {
            config([
                'vaulter-sheets.runtime_command' => ['node', $badProbeScript],
                'vaulter-sheets.exchange.formats' => [],
            ]);
            $this->artisan('vaulter-sheets:doctor-runtime')
                ->expectsOutputToContain('runtime_unavailable')
                ->assertExitCode(1);
        } finally {
            @unlink($badProbeScript);
        }

        // New CLI with PHP xlsx,csv -> Node ["csv","xlsx"] -> exit 0
        config([
            'vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts'],
            'vaulter-sheets.max_snapshot_bytes' => 33_554_432,
            'vaulter-sheets.max_message_bytes' => 67_108_864,
            'vaulter-sheets.exchange.max_import_bytes' => 33_554_432,
            'vaulter-sheets.exchange.max_export_bytes' => 33_554_432,
            'vaulter-sheets.exchange.formats' => 'xlsx,csv',
        ]);
        $this->artisan('vaulter-sheets:doctor-runtime')
            ->expectsOutputToContain('runtime ok')
            ->assertExitCode(0);

        // Unresponsive CLI -> timeout 5s -> exit 1 runtime_unavailable
        config(['vaulter-sheets.runtime_command' => ['node', $hangingScript]]);
        $this->artisan('vaulter-sheets:doctor-runtime')
            ->expectsOutputToContain('runtime_unavailable')
            ->assertExitCode(1);
    } finally {
        @unlink($legacyCliScript);
        @unlink($hangingScript);
    }
});

it('enforces M=16384 transport boundaries in PHP CLI, HTTP gzip, and VX01 wire', function (): void {
    $limit = 16_384;
    config([
        'vaulter-sheets.runtime_url' => null,
        'vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts'],
        'vaulter-sheets.max_message_bytes' => $limit,
        'vaulter-sheets.max_snapshot_bytes' => $limit - 1,
        'vaulter-sheets.exchange.formats' => [],
    ]);

    $emptyBytes = strlen(RuntimeWire::request(limitsReadRequest('', 'A1:A1')));
    expect(strlen(RuntimeWire::request(limitsReadRequest('я', 'A1:A1'))) - $emptyBytes)->toBe(2);

    $exactReq = limitsReadRequest(str_repeat('x', $limit - $emptyBytes), 'A1:A1');
    expect(strlen(RuntimeWire::request($exactReq)))->toBe($limit);
    $exactRes = app(NodeWorkbookRuntime::class)->exchange($exactReq);
    expect($exactRes->ok)->toBeTrue();

    $overReq = limitsReadRequest(str_repeat('x', $limit + 1 - $emptyBytes), 'A1:A1');
    expect(static fn (): string => RuntimeWire::request($overReq))->toThrow(WorkbookProblem::class, 'limit_exceeded');

    // Short request whose CLI response is exact M vs M+1
    $measure = static function (string $padding, string $id): int {
        $res = app(NodeWorkbookRuntime::class)->exchange(limitsReadRequest($padding, 'B1:B1', $id));

        return strlen(CanonicalJson::encode($res)."\n");
    };
    $baseline = $measure('x', 'p');
    $step = $measure('xx', 'p') - $baseline;
    expect($step)->toBeGreaterThan(0);

    $diffExact = $limit - $baseline;
    $exactRespReq = limitsReadRequest(str_repeat('x', 1 + intdiv($diffExact, $step)), 'B1:B1', str_repeat('p', 1 + ($diffExact % $step)));
    $exactResp = app(NodeWorkbookRuntime::class)->exchange($exactRespReq);
    expect(strlen(CanonicalJson::encode($exactResp)."\n"))->toBe($limit);

    $diffOver = $limit + 1 - $baseline;
    $overRespReq = limitsReadRequest(str_repeat('x', 1 + intdiv($diffOver, $step)), 'B1:B1', str_repeat('r', 1 + ($diffOver % $step)));
    expect(static fn () => app(NodeWorkbookRuntime::class)->exchange($overRespReq))
        ->toThrow(WorkbookProblem::class, 'limit_exceeded');

    // Uncooperative/alien process returning raw M+1 bytes -> runtime_failed 503
    $rogueScript = writeTempNodeScript('process.stdout.write("x".repeat(16385));');
    try {
        config(['vaulter-sheets.runtime_command' => ['node', $rogueScript]]);
        expect(static fn () => app(NodeWorkbookRuntime::class)->exchange(limitsReadRequest('a', 'A1:A1')))
            ->toThrow(WorkbookProblem::class, 'runtime_failed');
    } finally {
        @unlink($rogueScript);
    }

    // HTTP transport: 413, gzip valid <= M, gzip decompressed M+1 -> runtime_failed, missing LF, double LF
    $tokenFile = tempnam(sys_get_temp_dir(), 'sheets-http-limit-');
    expect($tokenFile)->toBeString();
    file_put_contents($tokenFile, 'test-token');
    try {
        config([
            'vaulter-sheets.runtime_url' => 'http://limits.test',
            'vaulter-sheets.runtime_token_file' => $tokenFile,
        ]);
        $shortReq = limitsReadRequest('ok', 'B1:B1', 'http-1');
        $validLine = CanonicalJson::encode((object) [
            'version' => 1,
            'request_id' => 'http-1',
            'ok' => true,
            'operation' => 'read',
            'base_sha256' => $shortReq->base->sha256,
            'calculation' => (object) ['state' => 'ready', 'source_sha256' => $shortReq->base->sha256],
            'data' => (object) ['ranges' => [(object) ['sheet_id' => 'grid', 'range' => 'B1:B1', 'cells' => [(object) ['a1' => 'B1', 'value' => str_repeat('z', 4000)]]]]],
        ])."\n";
        $gzValid = gzencode($validLine);
        expect(is_string($gzValid))->toBeTrue();

        $overDecompressed = str_repeat(' ', $limit - strlen($validLine) + 1).$validLine;
        $gzOver = gzencode($overDecompressed);
        expect(is_string($gzOver))->toBeTrue()
            ->and(strlen($gzOver))->toBeLessThan($limit)
            ->and(strlen($overDecompressed))->toBe($limit + 1);

        $mode = 'gzip_ok';
        Http::fake([
            'limits.test/v1/operations' => static function () use (&$mode, $gzValid, $gzOver, $validLine) {
                return match ($mode) {
                    'gzip_ok' => Http::response((string) $gzValid, 200, ['Content-Encoding' => 'gzip']),
                    'gzip_over' => Http::response((string) $gzOver, 200, ['Content-Encoding' => 'gzip']),
                    '413' => Http::response('{"error":"limit_exceeded"}'."\n", 413),
                    'no_lf' => Http::response(substr($validLine, 0, -1), 200),
                    'double_lf' => Http::response($validLine."\n", 200),
                };
            },
        ]);

        expect(app(HttpWorkbookRuntime::class)->exchange($shortReq)->ok)->toBeTrue();
        $mode = 'gzip_over';
        expect(static fn () => app(HttpWorkbookRuntime::class)->exchange($shortReq))->toThrow(WorkbookProblem::class, 'runtime_failed');
        $mode = '413';
        expect(static fn () => app(HttpWorkbookRuntime::class)->exchange($shortReq))->toThrow(WorkbookProblem::class, 'limit_exceeded');
        $mode = 'no_lf';
        expect(static fn () => app(HttpWorkbookRuntime::class)->exchange($shortReq))->toThrow(WorkbookProblem::class, 'runtime_failed');
        $mode = 'double_lf';
        expect(static fn () => app(HttpWorkbookRuntime::class)->exchange($shortReq))->toThrow(WorkbookProblem::class, 'runtime_failed');
    } finally {
        @unlink($tokenFile);
    }

    // VX01 frame boundary: 8 + 65536 + 983032 = 1048576 passes; +1 byte metadata or payload -> limit_exceeded
    config([
        'vaulter-sheets.runtime_url' => null,
        'vaulter-sheets.max_message_bytes' => 1_048_576,
        'vaulter-sheets.max_snapshot_bytes' => 983_032,
        'vaulter-sheets.exchange.max_import_bytes' => 983_032,
        'vaulter-sheets.exchange.max_export_bytes' => 983_032,
        'vaulter-sheets.exchange.formats' => ['csv'],
    ]);
    $baseMeta = (object) ['request_id' => 'vx', 'input_b64' => '', 'pad' => ''];
    $baseMetaLen = strlen(CanonicalJson::encode($baseMeta));
    $exactMeta = clone $baseMeta;
    $exactMeta->pad = str_repeat('a', 65_536 - $baseMetaLen);
    $exactVx = ExchangeWire::streamRequest((object) [
        'request_id' => 'vx',
        'input_b64' => base64_encode(str_repeat('b', 983_032)),
        'pad' => $exactMeta->pad,
    ]);
    expect(strlen($exactVx))->toBe(1_048_576);

    expect(static fn (): string => ExchangeWire::streamRequest((object) [
        'request_id' => 'vx',
        'input_b64' => base64_encode(str_repeat('b', 983_032)),
        'pad' => $exactMeta->pad.'c',
    ]))->toThrow(WorkbookProblem::class, 'limit_exceeded');

    expect(static fn (): string => ExchangeWire::streamRequest((object) [
        'request_id' => 'vx',
        'input_b64' => base64_encode(str_repeat('b', 983_033)),
        'pad' => $exactMeta->pad,
    ]))->toThrow(WorkbookProblem::class, 'limit_exceeded');

    $overMetaResp = 'VX01'.pack('N', 65_537).str_repeat(' ', 65_537);
    expect(static fn (): stdClass => ExchangeWire::response($overMetaResp, (object) ['request_id' => 'vx', 'operation' => 'export', 'format' => 'csv']))
        ->toThrow(WorkbookProblem::class, 'limit_exceeded');
});
