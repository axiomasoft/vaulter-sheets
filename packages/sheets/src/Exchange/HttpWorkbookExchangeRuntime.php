<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Exchange;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Support\Facades\Http;
use RuntimeException;
use stdClass;
use Vaulter\Sheets\Configuration\WorkbookLimits;
use Vaulter\Sheets\Contracts\WorkbookExchangeRuntime;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Runtime\BoundedHttpStream;
use Vaulter\Sheets\Runtime\RuntimeEndpointUrl;
use Vaulter\Sheets\Runtime\RuntimeTokenReader;
use Vaulter\Sheets\Runtime\StrictJson;
use Vaulter\Sheets\Runtime\WireException;

final readonly class HttpWorkbookExchangeRuntime implements WorkbookExchangeRuntime
{
    public function __construct(private RuntimeTokenReader $tokens) {}

    public function exchange(stdClass $request): stdClass
    {
        $token = $this->tokens->read(config('vaulter-sheets.runtime_token_file'));
        $url = RuntimeEndpointUrl::normalize(config('vaulter-sheets.runtime_url'));
        if ($token === '' || $url === null) {
            throw new WorkbookProblem('runtime_failed', 503);
        }
        $limits = WorkbookLimits::fromConfig();
        $payload = ExchangeWire::streamRequest($request);
        $timeoutRaw = config('vaulter-sheets.runtime_timeout_seconds', 25);
        $timeout = is_int($timeoutRaw) || is_float($timeoutRaw) ? (float) $timeoutRaw : 25.0;
        $probeMax = config('vaulter-sheets.runtime_probe_max_bytes');
        $maxResponseBytes = is_int($probeMax) && $probeMax > 0 ? min($limits->messageBytes, $probeMax) : $limits->messageBytes;

        try {
            $response = Http::withToken($token)
                ->withHeaders([
                    'Accept' => 'application/vnd.vaulter.exchange-stream',
                    'Accept-Encoding' => 'gzip',
                ])
                ->withOptions(RuntimeEndpointUrl::transportOptions())
                ->timeout($timeout)
                ->withBody($payload, 'application/vnd.vaulter.exchange-stream')
                ->post($url.'/v1/exchange');

            return match ($response->status()) {
                200 => ExchangeWire::response(BoundedHttpStream::read($response, $maxResponseBytes), $request),
                404 => self::handleNotFound(BoundedHttpStream::read($response, $maxResponseBytes)),
                413 => throw new WorkbookProblem('limit_exceeded', 413),
                504 => throw new WorkbookProblem('calculation_pending', 503),
                default => throw new WorkbookProblem('runtime_failed', 503),
            };
        } catch (ConnectionException|RuntimeException $error) {
            throw $error instanceof WorkbookProblem ? $error : new WorkbookProblem('runtime_failed', 503);
        }
    }

    private static function handleNotFound(string $body): never
    {
        try {
            $decoded = StrictJson::decode(trim($body));
            if ($decoded instanceof stdClass && ($decoded->error ?? null) === 'exchange_disabled') {
                throw new WorkbookProblem('format_disabled', 422);
            }
        } catch (WireException) {
            // Fall through to generic runtime failure below.
        }

        throw new WorkbookProblem('runtime_failed', 503);
    }
}
