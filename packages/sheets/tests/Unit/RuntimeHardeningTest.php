<?php

declare(strict_types=1);

use Illuminate\Http\Request;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Exchange\HttpWorkbookExchangeRuntime;
use Vaulter\Sheets\Http\SheetsProblemResponder;
use Vaulter\Sheets\Realtime\SheetsRealtimeModule;
use Vaulter\Sheets\Realtime\SheetsRealtimeSchema;
use Vaulter\Sheets\Runtime\HttpWorkbookRuntime;
use Vaulter\Sheets\Runtime\RuntimeEndpointUrl;
use Vaulter\Sheets\Runtime\RuntimeTokenReader;

it('validates runtime HTTP endpoints strictly and rejects unsafe URLs', function (): void {
    expect(RuntimeEndpointUrl::normalize('http://127.0.0.1:3100'))->toBe('http://127.0.0.1:3100')
        ->and(RuntimeEndpointUrl::normalize('http://localhost:3100/'))->toBe('http://localhost:3100')
        ->and(RuntimeEndpointUrl::normalize('https://sheets-runtime.internal:8443/prefix/'))->toBe('https://sheets-runtime.internal:8443/prefix')
        ->and(RuntimeEndpointUrl::normalize('http://[::1]:3100'))->toBe('http://[::1]:3100')
        ->and(RuntimeEndpointUrl::normalize('http://sheets.test'))->toBe('http://sheets.test');

    foreach ([
        null,
        '',
        123,
        'file:///etc/passwd',
        'ftp://sheets.test',
        'gopher://127.0.0.1:70',
        'ws://realtime.test:3101',
        'http://user:pass@sheets.test',
        'http://user@sheets.test',
        'http://@sheets.test',
        'http://sheets.test/path?query=1',
        'http://sheets.test#fragment',
        'http://sheets.test:0',
        'http://sheets.test:65536',
        'http://sheets.test:080',
        'http://sheets test',
        "http://sheets.test\n",
        'http://sheets.test\\evil',
        'http:///v1',
        'http://',
        'http://127.0.0.1.',
        'http://2130706433',
    ] as $invalid) {
        expect(RuntimeEndpointUrl::normalize($invalid))->toBeNull();
    }

    expect(RuntimeEndpointUrl::normalizeRealtime('ws://realtime.test:3101/'))->toBe('http://realtime.test:3101')
        ->and(RuntimeEndpointUrl::normalizeRealtime('wss://realtime.test'))->toBe('https://realtime.test')
        ->and(RuntimeEndpointUrl::normalizeRealtime('https://realtime.test/base/'))->toBe('https://realtime.test/base')
        ->and(RuntimeEndpointUrl::normalizeRealtime('file:///etc/passwd'))->toBeNull()
        ->and(RuntimeEndpointUrl::normalizeRealtime('ws://user:pass@realtime.test'))->toBeNull()
        ->and(RuntimeEndpointUrl::normalizeRealtime('ws://realtime.test?x=1'))->toBeNull();

    $options = RuntimeEndpointUrl::transportOptions();
    expect($options['allow_redirects'])->toBeFalse()
        ->and($options['decode_content'])->toBeFalse()
        ->and($options['protocols'])->toBe(['http', 'https'])
        ->and($options['stream'])->toBeTrue()
        ->and($options['curl'][CURLOPT_FORBID_REUSE])->toBeTrue()
        ->and($options['curl'][CURLOPT_FRESH_CONNECT])->toBeTrue();
});

it('keeps HTTP runtimes free of static mutable state and isolates RuntimeTokenReader instances', function (): void {
    expect(new ReflectionClass(HttpWorkbookRuntime::class)->getStaticProperties())->toBe([])
        ->and(new ReflectionClass(HttpWorkbookExchangeRuntime::class)->getStaticProperties())->toBe([]);

    $file = tempnam(sys_get_temp_dir(), 'sheets-token-');
    expect($file)->toBeString();
    try {
        file_put_contents($file, "first-token\n");
        $firstScope = new RuntimeTokenReader;
        $secondScope = new RuntimeTokenReader;

        expect($firstScope->read($file))->toBe('first-token')
            ->and($secondScope->read($file))->toBe('first-token');

        file_put_contents($file, "second-token-longer\n");
        touch($file, time() + 10);
        expect($firstScope->read($file))->toBe('second-token-longer')
            ->and($secondScope->read($file))->toBe('second-token-longer');

        file_put_contents($file, str_repeat('x', 8_193));
        expect($firstScope->read($file))->toBe('');
    } finally {
        @unlink($file);
    }
    expect($firstScope->read($file))->toBe('')
        ->and($firstScope->read(null))->toBe('');
});

it('emits canonical RFC 9457 problems with redacted meta, request correlation, and X-Vaulter-If-Match fallback', function (): void {
    $responder = new SheetsProblemResponder;

    $request = Request::create('/api/vaulter-sheets/v1/workbooks/1/commands', 'POST');
    $request->headers->set('X-Request-Id', 'req_trace-123');
    $request->headers->set('X-Vaulter-If-Match', '"1.1.0"');

    expect($responder->ifMatch($request))->toBe('"1.1.0"');
    $request->headers->set('If-Match', '"1.1.2"');
    expect($responder->ifMatch($request))->toBe('"1.1.2"');

    $response = $responder->respond($request, new WorkbookProblem('version_conflict', 409, [
        'reason' => 'formula_rebase',
        'token' => 'secret-token',
        'tenant_id' => 'tenant-42',
        'nested' => ['path' => '/var/secret', 'safe' => 'keep-me', 'sql' => 'SELECT 1'],
    ]));

    expect($response->getStatusCode())->toBe(409)
        ->and($response->headers->get('Content-Type'))->toBe('application/problem+json')
        ->and($response->headers->get('X-Vaulter-Api-Version'))->toBe('1')
        ->and($response->headers->get('X-Request-Id'))->toBe('req_trace-123')
        ->and((string) $response->headers->get('Cache-Control'))->toContain('private')
        ->and((string) $response->headers->get('Cache-Control'))->toContain('no-store');

    /** @var array<string, mixed> $body */
    $body = $response->getData(true);
    expect($body['type'])->toBe('urn:packman:problem:vaulter.sheets.version_conflict')
        ->and($body['title'])->toBe('Version conflict')
        ->and($body['status'])->toBe(409)
        ->and($body['code'])->toBe('version_conflict')
        ->and($body['detail'])->toBeString()
        ->and($body['retryable'])->toBe('after_refetch')
        ->and($body['request_id'])->toBe('req_trace-123')
        ->and($body['errors'])->toBeNull()
        ->and($body['meta'])->toBe([
            'reason' => 'formula_rebase',
            'nested' => ['safe' => 'keep-me'],
        ]);

    $badHeaderRequest = Request::create('/api/vaulter-sheets/v1/workbooks/1', 'GET');
    $badHeaderRequest->headers->set('X-Request-Id', "bad\r\nid with spaces");
    $generated = $responder->requestId($badHeaderRequest);
    expect($generated)->not->toBe("bad\r\nid with spaces")
        ->and(preg_match('/^[A-Za-z0-9._:-]{1,64}$/D', $generated))->toBe(1);
});

it('declares SheetsRealtimeModule migrationPath and schemaSetProviders purely without reading config', function (): void {
    $module = new SheetsRealtimeModule;
    $expectedPath = dirname(__DIR__, 2).'/database/realtime-migrations';

    expect($module->migrationPath())->toBe($expectedPath)
        ->and($module->schemaSetProviders())->toBe([SheetsRealtimeSchema::class]);
});
