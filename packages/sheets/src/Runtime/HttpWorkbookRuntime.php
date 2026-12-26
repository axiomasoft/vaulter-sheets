<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Runtime;

use Error;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Support\Facades\Http;
use RuntimeException;
use stdClass;
use Vaulter\Sheets\Configuration\WorkbookLimits;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Data\WorkbookProblem;

final readonly class HttpWorkbookRuntime implements WorkbookRuntime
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
        $payload = RuntimeWire::request($request);
        $timeoutRaw = config('vaulter-sheets.runtime_timeout_seconds', 25);
        $timeout = is_int($timeoutRaw) || is_float($timeoutRaw) ? (float) $timeoutRaw : 25.0;
        try {
            $response = Http::withToken($token)
                ->withHeaders(['Accept-Encoding' => 'gzip'])
                ->withOptions(RuntimeEndpointUrl::transportOptions())
                ->timeout($timeout)
                ->withBody($payload, 'application/json')
                ->post($url.'/v1/operations');

            return match ($response->status()) {
                200 => RuntimeWire::response(BoundedHttpStream::read($response, $limits->messageBytes), $request),
                413 => throw new WorkbookProblem('limit_exceeded', 413),
                504 => throw new WorkbookProblem(
                    self::isCalculationTimeout(BoundedHttpStream::read($response, $limits->messageBytes)) ? 'calculation_pending' : 'runtime_failed',
                    503,
                ),
                default => throw new WorkbookProblem('runtime_failed', 503),
            };
        } catch (ConnectionException|RuntimeException $error) {
            throw $error instanceof WorkbookProblem ? $error : new WorkbookProblem('runtime_failed', 503);
        }
    }

    private static function isCalculationTimeout(string $body): bool
    {
        try {
            $response = StrictJson::decode($body);
        } catch (Error|WireException) {
            return false;
        }

        return $response instanceof stdClass && get_object_vars($response) === ['error' => 'calculation_timeout'];
    }
}
