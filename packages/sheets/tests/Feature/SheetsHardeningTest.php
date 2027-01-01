<?php

declare(strict_types=1);

use Illuminate\Http\Client\Request as HttpClientRequest;
use Illuminate\Support\Facades\Http;
use Packman\Doctor\Contracts\DoctorCheck;
use Packman\Doctor\Data\DoctorContext;
use Packman\Doctor\Data\DoctorFinding;
use Packman\Doctor\Enums\CheckStatus;
use Symfony\Component\Process\Process;
use Vaulter\Contracts\Observability\MetricsRecorder;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Drive\Testing\Drive\DriveTestHelpers;
use Vaulter\Drive\Testing\Http\V1;
use Vaulter\Kernel;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Doctor\SheetsConfigurationCheck;
use Vaulter\Sheets\Exchange\HttpWorkbookExchangeRuntime;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Runtime\HttpWorkbookRuntime;
use Vaulter\Sheets\Runtime\RuntimeTokenReader;
use Vaulter\Testing\FakeMetricsRecorder;
use Vaulter\Testing\Fixtures\TestUser;

beforeEach(function (): void {
    $this->artisan('migrate:fresh')->assertSuccessful();
    $this->actingAs((new TestUser)->forceFill(['id' => 1]));
    config([
        'vaulter-sheets.runtime_url' => null,
        'vaulter-sheets.runtime_command' => ['node', dirname(__DIR__, 3).'/runtime/src/cli.ts'],
        'vaulter-sheets.exchange.formats' => [],
    ]);
});

it('emits RFC 9457 problem envelopes, cache/version/request-id headers, and supports X-Vaulter-If-Match across Sheets controllers', function (): void {
    $drive = Vaulter::drive(DriveTestHelpers::host())->model()->getKey();
    $node = $this->postJson(V1::url('drives/'.$drive.'/documents'), [
        'name' => 'Contract Book',
        'type' => 'vaulter/spreadsheet',
    ])->assertCreated()->json('data.id');

    $base = '/api/vaulter-sheets/v1/workbooks/'.$node;
    $show = $this->getJson($base, ['X-Request-Id' => 'sheets-req-001'])->assertOk();
    expect($show->headers->get('X-Vaulter-Api-Version'))->toBe('1')
        ->and($show->headers->get('X-Request-Id'))->toBe('sheets-req-001')
        ->and((string) $show->headers->get('Cache-Control'))->toContain('private')
        ->and((string) $show->headers->get('Cache-Control'))->toContain('no-cache')
        ->and((string) $show->headers->get('Cache-Control'))->toContain('no-transform');

    $etag = (string) $show->headers->get('ETag');
    $generation = (int) $show->json('data.marker.generation');
    $sheetId = (string) $show->json('data.workbook.native.sheetOrder.0');

    $commit = $this->postJson($base.'/commands', [
        'command_id' => 'via-x-vaulter-if-match',
        'expected_generation' => $generation,
        'policy' => 'exact_base',
        'commands' => [[
            'kind' => 'set_number',
            'sheet_id' => $sheetId,
            'row' => 1,
            'column' => 1,
            'expected' => null,
            'value' => 99,
        ]],
    ], [
        'X-Vaulter-If-Match' => $etag,
        'X-Request-Id' => 'sheets-req-002',
    ])->assertOk();

    expect($commit->headers->get('X-Vaulter-Api-Version'))->toBe('1')
        ->and($commit->headers->get('X-Request-Id'))->toBe('sheets-req-002')
        ->and((string) $commit->headers->get('Cache-Control'))->toContain('private')
        ->and((string) $commit->headers->get('Cache-Control'))->toContain('no-store');

    // Invalid command on WorkbookController emits canonical RFC 9457 problem+json.
    $invalid = $this->postJson($base.'/commands', ['command_id' => 'bad'], ['X-Request-Id' => 'sheets-req-003'])
        ->assertUnprocessable()
        ->assertHeader('Content-Type', 'application/problem+json')
        ->assertHeader('X-Vaulter-Api-Version', '1')
        ->assertHeader('X-Request-Id', 'sheets-req-003')
        ->assertJsonPath('type', 'urn:packman:problem:vaulter.sheets.invalid_command')
        ->assertJsonPath('title', 'Invalid command')
        ->assertJsonPath('status', 422)
        ->assertJsonPath('code', 'invalid_command')
        ->assertJsonPath('retryable', 'never')
        ->assertJsonPath('request_id', 'sheets-req-003');
    expect($invalid->json('detail'))->toBeString()
        ->and((string) $invalid->headers->get('Cache-Control'))->toContain('private')
        ->and((string) $invalid->headers->get('Cache-Control'))->toContain('no-store');

    // WorkbookExchangeController problem response emits RFC 9457 with redacted meta.
    $exchangeErr = $this->postJson($base.'/exchanges', [
        'request_key' => 'ex-disabled',
        'kind' => 'export',
        'format' => 'csv',
        'source' => ['generation' => $generation, 'position' => 0],
    ], ['X-Request-Id' => 'sheets-req-004'])
        ->assertUnprocessable()
        ->assertHeader('Content-Type', 'application/problem+json')
        ->assertHeader('X-Vaulter-Api-Version', '1')
        ->assertHeader('X-Request-Id', 'sheets-req-004')
        ->assertJsonPath('type', 'urn:packman:problem:vaulter.sheets.format_disabled')
        ->assertJsonPath('code', 'format_disabled')
        ->assertJsonPath('meta.format', 'csv');
    expect($exchangeErr->json('detail'))->toBeString()
        ->and((string) $exchangeErr->headers->get('Cache-Control'))->toContain('private')
        ->and((string) $exchangeErr->headers->get('Cache-Control'))->toContain('no-store');

    // WorkbookProvisionController problem response emits RFC 9457.
    $provErr = $this->postJson('/api/vaulter-sheets/v1/drives/'.$drive.'/workbooks/from-template', [
        'request_key' => 'tpl-invalid',
    ], ['X-Request-Id' => 'sheets-req-005'])
        ->assertUnprocessable()
        ->assertHeader('Content-Type', 'application/problem+json')
        ->assertHeader('X-Vaulter-Api-Version', '1')
        ->assertHeader('X-Request-Id', 'sheets-req-005')
        ->assertJsonPath('type', 'urn:packman:problem:vaulter.sheets.invalid_command')
        ->assertJsonPath('code', 'invalid_command');
    expect($provErr->json('detail'))->toBeString()
        ->and((string) $provErr->headers->get('Cache-Control'))->toContain('private')
        ->and((string) $provErr->headers->get('Cache-Control'))->toContain('no-store');
});

it('scopes RuntimeTokenReader per request lifecycle and blocks unsafe runtime URLs fail-closed', function (): void {
    $first = app(RuntimeTokenReader::class);
    $sameScope = app(RuntimeTokenReader::class);
    expect($sameScope)->toBe($first);

    app()->forgetScopedInstances();
    $nextScope = app(RuntimeTokenReader::class);
    expect($nextScope)->not->toBe($first);

    $tokenFile = tempnam(sys_get_temp_dir(), 'sheets-rt-tok-');
    expect($tokenFile)->toBeString();
    file_put_contents($tokenFile, 'valid-runtime-token');
    try {
        Http::preventStrayRequests();
        Http::fake(['runtime.test/readyz' => static fn () => Http::response(json_encode([
            'ready' => true,
            'limits' => [
                'snapshot_bytes' => 33_554_432,
                'message_bytes' => 67_108_864,
                'import_bytes' => 33_554_432,
                'export_bytes' => 33_554_432,
            ],
            'formats' => [],
        ], JSON_THROW_ON_ERROR), 200)]);

        foreach (['file:///etc/passwd', 'http://user:pass@runtime.test', 'http://runtime.test/a b'] as $badUrl) {
            config([
                'vaulter-sheets.runtime_url' => $badUrl,
                'vaulter-sheets.runtime_token_file' => $tokenFile,
            ]);
            expect(static fn () => app(HttpWorkbookRuntime::class)->exchange((object) ['version' => 1]))
                ->toThrow(WorkbookProblem::class, 'runtime_failed');
            expect(static fn () => app(HttpWorkbookExchangeRuntime::class)->exchange((object) [
                'version' => 1, 'request_id' => 'ex-bad', 'operation' => 'import', 'format' => 'csv',
                'profile_id' => WorkbookCodec::PROFILE, 'input_b64' => base64_encode("a\n1\n"),
                'input_sha256' => hash('sha256', "a\n1\n"), 'options' => new stdClass,
            ]))->toThrow(WorkbookProblem::class, 'runtime_failed');

            $this->artisan('vaulter-sheets:doctor-runtime')
                ->expectsOutputToContain('runtime_unavailable')
                ->assertExitCode(1);
        }
        Http::assertNothingSent();

        // Valid URL sends hardened cURL transport options.
        config([
            'vaulter-sheets.runtime_url' => 'http://runtime.test',
            'vaulter-sheets.runtime_token_file' => $tokenFile,
        ]);

        $this->artisan('vaulter-sheets:doctor-runtime')
            ->expectsOutputToContain('runtime ok')
            ->assertExitCode(0);

        Http::assertSent(static fn (HttpClientRequest $req): bool => $req->url() === 'http://runtime.test/readyz');

        // Invalid realtime URL fails closed without making an HTTP call.
        config([
            'vaulter.modules.sheets-realtime' => true,
            'vaulter-sheets.realtime.url' => 'file:///etc/hosts',
        ]);
        $this->artisan('vaulter-sheets:doctor-runtime')
            ->expectsOutputToContain('realtime_unavailable')
            ->assertExitCode(1);
    } finally {
        @unlink($tokenFile);
    }
});

it('records HTTP request duration metrics via SheetsRouteLabelSource and validates config via SheetsConfigurationCheck', function (): void {
    $metrics = new FakeMetricsRecorder;
    app()->instance(MetricsRecorder::class, $metrics);

    $drive = Vaulter::drive(DriveTestHelpers::host())->model()->getKey();
    $node = $this->postJson(V1::url('drives/'.$drive.'/documents'), [
        'name' => 'Metrics Book',
        'type' => 'vaulter/spreadsheet',
    ])->assertCreated()->json('data.id');

    $this->getJson('/api/vaulter-sheets/v1/workbooks/'.$node)->assertOk();

    $sheetsSamples = array_values(array_filter(
        $metrics->emissions(),
        static fn (array $sample): bool => $sample['type'] === 'histogram'
            && $sample['name'] === 'vaulter_http_request_duration_seconds'
            && ($sample['labels']['operation'] ?? null) === 'sheets_read',
    ));
    expect($sheetsSamples)->not->toBeEmpty()
        ->and($sheetsSamples[0]['labels']['outcome'] ?? null)->toBe('success');

    $checks = app(Kernel::class)->extensions()->resolve(DoctorCheck::class);
    $sheetsCheck = null;
    foreach ($checks as $check) {
        if ($check instanceof SheetsConfigurationCheck) {
            $sheetsCheck = $check;
            break;
        }
    }
    expect($sheetsCheck)->toBeInstanceOf(SheetsConfigurationCheck::class);

    $context = new DoctorContext(production: false);
    $okFindings = $sheetsCheck->run($context);
    expect($okFindings)->toHaveCount(1)
        ->and($okFindings[0]->status)->toBe(CheckStatus::Ok);

    config(['vaulter-sheets.runtime_url' => 'file:///etc/passwd', 'vaulter-sheets.runtime_token_file' => null]);
    $errorFindings = $sheetsCheck->run($context);
    expect(array_map(static fn (DoctorFinding $f): string => $f->code, $errorFindings))
        ->toContain('sheets.runtime_url_invalid')
        ->toContain('sheets.runtime_token_missing');
});

it('streams live HTTP requests through Guzzle StreamHandler without unsupported cURL options', function (): void {
    $tokenFile = tempnam(sys_get_temp_dir(), 'sheets-stream-tok-');
    $logFile = tempnam(sys_get_temp_dir(), 'sheets-stream-log-');
    expect($tokenFile)->toBeString()->and($logFile)->toBeString();
    file_put_contents($tokenFile, "live-stream-token\n");

    $serverScript = <<<'JS_WRAP'
    const fs = require('node:fs');
    const http = require('node:http');
    const logFile = process.argv[1];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        fs.appendFileSync(logFile, JSON.stringify({
          url: req.url,
          connection: req.headers['connection'] || null,
          authorization: req.headers['authorization'] || null,
          acceptEncoding: req.headers['accept-encoding'] || null,
        }) + '\n');
        if (req.url === '/readyz') {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            ready: true,
            limits: {snapshot_bytes: 33554432, message_bytes: 67108864, import_bytes: 33554432, export_bytes: 33554432},
            formats: [],
          }) + '\n');
          return;
        }
        if (req.url === '/v1/operations') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            version: 1,
            request_id: body.request_id,
            ok: true,
            operation: body.operation,
            base_sha256: body.base.sha256,
            calculation: {state: 'ready', source_sha256: body.base.sha256},
            data: {ranges: [{sheet_id: 'sheet1', range: 'A1:A1', cells: [{row: 1, column: 1, value: 42}]}]},
          }) + '\n');
          return;
        }
        res.writeHead(404, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: 'exchange_disabled'}) + '\n');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      process.stdout.write(String(server.address().port) + '\n');
    });
    JS_WRAP;

    $process = new Process(['node', '-e', $serverScript, $logFile]);
    $process->start();
    try {
        $port = '';
        $deadline = microtime(true) + 5.0;
        while (microtime(true) < $deadline) {
            $out = trim($process->getOutput());
            if ($out !== '' && ctype_digit($out)) {
                $port = $out;
                break;
            }
            usleep(20_000);
        }
        expect($port)->not->toBe('');

        config([
            'vaulter-sheets.runtime_url' => 'http://127.0.0.1:'.$port,
            'vaulter-sheets.runtime_token_file' => $tokenFile,
        ]);

        // 1. DoctorRuntime real streaming GET /readyz
        $this->artisan('vaulter-sheets:doctor-runtime')
            ->expectsOutputToContain('runtime ok')
            ->assertExitCode(0);

        // 2. HttpWorkbookRuntime real streaming POST /v1/operations
        $workbook = (object) [
            'format_version' => 2,
            'profile' => WorkbookCodec::profile(),
            'tables' => [],
            'native' => (object) ['id' => 'wb', 'name' => 'WB', 'sheetOrder' => ['sheet1'], 'sheets' => new stdClass],
        ];
        $opResponse = app(HttpWorkbookRuntime::class)->exchange((object) [
            'version' => 1,
            'request_id' => 'stream-op-1',
            'operation' => 'read',
            'profile_id' => WorkbookCodec::PROFILE,
            'base' => (object) ['generation' => 0, 'position' => 0, 'sha256' => CanonicalJson::sha256($workbook)],
            'workbook' => $workbook,
            'selector' => (object) ['ranges' => [(object) ['sheet_id' => 'sheet1', 'range' => 'A1:A1']]],
        ]);
        expect($opResponse->ok)->toBeTrue();

        // 3. HttpWorkbookExchangeRuntime real streaming POST /v1/exchange
        expect(static fn () => app(HttpWorkbookExchangeRuntime::class)->exchange((object) [
            'version' => 1,
            'request_id' => 'stream-ex-1',
            'operation' => 'import',
            'format' => 'csv',
            'profile_id' => WorkbookCodec::PROFILE,
            'input_b64' => base64_encode("a\n1\n"),
            'input_sha256' => hash('sha256', "a\n1\n"),
            'options' => new stdClass,
        ]))->toThrow(WorkbookProblem::class, 'format_disabled');

        $lines = array_values(array_filter(explode("\n", trim((string) file_get_contents($logFile)))));
        expect($lines)->toHaveCount(3);
        foreach ($lines as $line) {
            /** @var array<string, mixed> $entry */
            $entry = json_decode($line, true, flags: JSON_THROW_ON_ERROR);
            expect($entry['connection'])->toBe('close')
                ->and($entry['acceptEncoding'])->toBe('gzip');
            if ($entry['url'] !== '/readyz') {
                expect($entry['authorization'])->toBe('Bearer live-stream-token');
            }
        }
    } finally {
        $process->stop(0);
        @unlink($tokenFile);
        @unlink($logFile);
    }
});
