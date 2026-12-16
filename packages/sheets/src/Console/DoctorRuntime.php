<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Console;

use Illuminate\Console\Command;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Str;
use Override;
use Packman\Config\Exceptions\InvalidConfiguration;
use RuntimeException;
use stdClass;
use Symfony\Component\Process\Exception\ProcessTimedOutException;
use Symfony\Component\Process\Exception\RuntimeException as ProcessRuntimeException;
use Symfony\Component\Process\Process;
use Vaulter\Sheets\Configuration\WorkbookLimits;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Contracts\WorkbookExchangeRuntime;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Exchange\ExchangeWire;
use Vaulter\Sheets\Runtime\BoundedHttpStream;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Runtime\RuntimeWire;
use Vaulter\Sheets\Runtime\StrictJson;
use Vaulter\Sheets\Runtime\WireException;

final class DoctorRuntime extends Command
{
    private const int MAX_CAPABILITIES_BYTES = 4_096;

    private const float PROBE_TIMEOUT_SECONDS = 5.0;

    #[Override]
    protected $signature = 'vaulter-sheets:doctor-runtime';

    #[Override]
    protected $description = 'Verify runtime availability, capabilities, and limit parity with PHP configuration';

    public function handle(WorkbookExchangeRuntime $exchangeRuntime): int
    {
        try {
            $limits = WorkbookLimits::fromConfig();
        } catch (InvalidConfiguration $error) {
            $this->error($error->getMessage());

            return self::FAILURE;
        }

        $urlRaw = config('vaulter-sheets.runtime_url');
        $url = is_string($urlRaw) ? rtrim($urlRaw, '/') : '';

        $status = $url !== ''
            ? $this->checkHttp($url, $limits, $exchangeRuntime)
            : $this->checkCli($limits, $exchangeRuntime);
        if ($status !== self::SUCCESS) {
            return $status;
        }

        return $this->checkRealtime();
    }

    private function checkHttp(string $url, WorkbookLimits $limits, WorkbookExchangeRuntime $exchangeRuntime): int
    {
        try {
            $response = Http::withHeaders(['Accept-Encoding' => 'gzip'])
                ->withOptions([
                    'allow_redirects' => false,
                    'decode_content' => false,
                    'stream' => true,
                ])
                ->timeout(self::PROBE_TIMEOUT_SECONDS)
                ->get($url.'/readyz');
            if ($response->status() !== 200) {
                $this->error('runtime_unavailable');

                return self::FAILURE;
            }
            $body = BoundedHttpStream::read($response, self::MAX_CAPABILITIES_BYTES);
        } catch (ConnectionException|RuntimeException) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        $decoded = $this->decodeSingleJson(trim($body));
        if (!$decoded instanceof stdClass) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        if ($this->isLegacyHttp($decoded)) {
            return $this->verifyLegacy($limits, isCli: false, exchangeRuntime: $exchangeRuntime);
        }

        if (!$this->isValidCapabilities($decoded)) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        return $this->compareCapabilities($limits, $decoded);
    }

    private function checkCli(WorkbookLimits $limits, WorkbookExchangeRuntime $exchangeRuntime): int
    {
        $command = $this->runtimeCommand();
        if ($command === null) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        $process = new Process([...$command, '--capabilities'], env: $limits->childEnvironment());
        $process->setInput('');
        $process->setTimeout(self::PROBE_TIMEOUT_SECONDS);
        $process->disableOutput();
        $stdout = '';
        $overflowed = false;

        try {
            $exit = $process->run(static function (string $channel, string $chunk) use (&$stdout, &$overflowed, $process): void {
                if ($channel === Process::OUT) {
                    $stdout .= $chunk;
                    if (strlen($stdout) > self::MAX_CAPABILITIES_BYTES) {
                        $overflowed = true;
                        $process->stop(0);
                    }
                }
            });
        } catch (ProcessTimedOutException|ProcessRuntimeException) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        } finally {
            if ($process->isRunning()) {
                $process->stop(0);
            }
        }

        if ($overflowed || $exit !== 0 || preg_match('/^[^\r\n]+\n$/D', $stdout) !== 1) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        $decoded = $this->decodeSingleJson(substr($stdout, 0, -1));
        if (!$decoded instanceof stdClass) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        if ($this->isLegacyCli($decoded)) {
            return $this->verifyLegacy($limits, isCli: true, exchangeRuntime: $exchangeRuntime);
        }

        if (!$this->isValidCapabilities($decoded)) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        return $this->compareCapabilities($limits, $decoded);
    }

    private function compareCapabilities(WorkbookLimits $limits, stdClass $capabilities): int
    {
        $declared = $capabilities->limits ?? null;
        $formats = $capabilities->formats ?? null;
        if (!$declared instanceof stdClass || !is_array($formats)) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        $mismatches = [];
        if (($declared->snapshot_bytes ?? null) !== $limits->snapshotBytes) {
            $mismatches[] = 'snapshot_bytes';
        }
        if (($declared->message_bytes ?? null) !== $limits->messageBytes) {
            $mismatches[] = 'message_bytes';
        }
        if (($declared->import_bytes ?? null) !== $limits->importBytes) {
            $mismatches[] = 'import_bytes';
        }
        if (($declared->export_bytes ?? null) !== $limits->exportBytes) {
            $mismatches[] = 'export_bytes';
        }
        if ($formats !== $limits->formats) {
            $mismatches[] = 'formats';
        }

        if ($mismatches !== []) {
            $this->error('runtime_limit_mismatch: '.implode(', ', $mismatches));

            return self::FAILURE;
        }

        $this->info('runtime ok');

        return self::SUCCESS;
    }

    private function checkRealtime(): int
    {
        $enabled = config()->boolean('vaulter.modules.sheets-realtime', false);
        $urlRaw = config('vaulter-sheets.realtime.url');
        $url = is_string($urlRaw) ? rtrim($urlRaw, '/') : '';
        if (!$enabled && $url === '') {
            return self::SUCCESS;
        }
        if ($url === '') {
            $this->error('realtime_unavailable');

            return self::FAILURE;
        }

        $httpUrl = match (true) {
            str_starts_with($url, 'ws://') => 'http://'.substr($url, 5),
            str_starts_with($url, 'wss://') => 'https://'.substr($url, 6),
            default => $url,
        };

        try {
            $response = Http::withOptions(['allow_redirects' => false, 'decode_content' => false, 'stream' => true])
                ->timeout(self::PROBE_TIMEOUT_SECONDS)
                ->get($httpUrl.'/readyz');
            if ($response->status() !== 200) {
                $this->error('realtime_unavailable');

                return self::FAILURE;
            }
            $body = BoundedHttpStream::read($response, self::MAX_CAPABILITIES_BYTES);
        } catch (ConnectionException|RuntimeException) {
            $this->error('realtime_unavailable');

            return self::FAILURE;
        }

        $decoded = $this->decodeSingleJson(trim($body));
        if (!$decoded instanceof stdClass || ($decoded->ready ?? null) !== true) {
            $this->error('realtime_unavailable');

            return self::FAILURE;
        }

        return self::SUCCESS;
    }

    private function verifyLegacy(WorkbookLimits $limits, bool $isCli, WorkbookExchangeRuntime $exchangeRuntime): int
    {
        $mismatches = [];
        if ($limits->snapshotBytes > WorkbookLimits::LEGACY_MAX_SNAPSHOT_BYTES) {
            $mismatches[] = 'snapshot_bytes';
        }
        if ($limits->messageBytes > WorkbookLimits::LEGACY_MAX_MESSAGE_BYTES) {
            $mismatches[] = 'message_bytes';
        }
        if ($mismatches !== []) {
            $this->error('legacy_runtime_limit_mismatch: '.implode(', ', $mismatches));

            return self::FAILURE;
        }

        if ($isCli && !$this->runLegacyCliReadProbe($limits)) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        if ($limits->formats === []) {
            $this->info('legacy runtime ok');

            return self::SUCCESS;
        }

        if ($limits->importBytes > WorkbookLimits::LEGACY_MAX_EXCHANGE_BYTES) {
            $mismatches[] = 'import_bytes';
        }
        if ($limits->exportBytes > WorkbookLimits::LEGACY_MAX_EXCHANGE_BYTES) {
            $mismatches[] = 'export_bytes';
        }
        if ($mismatches !== []) {
            $this->error('legacy_runtime_limit_mismatch: '.implode(', ', $mismatches));

            return self::FAILURE;
        }

        if (!$this->runLegacyExchangeProbes($limits->formats, $exchangeRuntime)) {
            $this->error('runtime_unavailable');

            return self::FAILURE;
        }

        $this->info('legacy runtime ok');

        return self::SUCCESS;
    }

    private function runLegacyCliReadProbe(WorkbookLimits $limits): bool
    {
        $command = $this->runtimeCommand();
        if ($command === null) {
            return false;
        }

        $workbook = $this->probeWorkbook(['f' => '=1+1']);
        $request = (object) [
            'version' => 1,
            'request_id' => 'doctor-read-probe',
            'operation' => 'read',
            'profile_id' => WorkbookCodec::PROFILE,
            'base' => (object) [
                'generation' => 0,
                'position' => 0,
                'sha256' => CanonicalJson::sha256($workbook),
            ],
            'workbook' => $workbook,
            'selector' => (object) [
                'ranges' => [(object) ['sheet_id' => 'health', 'range' => 'A1:A1']],
            ],
        ];

        $process = new Process($command, env: $limits->childEnvironment());
        $process->setTimeout(self::PROBE_TIMEOUT_SECONDS);
        $process->disableOutput();
        $stdout = '';
        $maxStdoutBytes = min($limits->messageBytes, self::MAX_CAPABILITIES_BYTES);
        $overflowed = false;

        try {
            $process->setInput(RuntimeWire::request($request));
            $exit = $process->run(static function (string $channel, string $chunk) use (&$stdout, &$overflowed, $maxStdoutBytes, $process): void {
                if ($channel === Process::OUT) {
                    $stdout .= $chunk;
                    if (strlen($stdout) > $maxStdoutBytes && !$overflowed) {
                        $overflowed = true;
                        $process->stop(0);
                    }
                }
            });
            if ($overflowed || $exit !== 0) {
                return false;
            }
            $response = RuntimeWire::response($stdout, $request);
        } catch (ProcessTimedOutException|ProcessRuntimeException|WorkbookProblem) {
            return false;
        } finally {
            if ($process->isRunning()) {
                $process->stop(0);
            }
        }

        $data = $response->data ?? null;
        $ranges = $data instanceof stdClass ? ($data->ranges ?? null) : null;
        if (!is_array($ranges) || !($ranges[0] ?? null) instanceof stdClass) {
            return false;
        }
        $cells = $ranges[0]->cells ?? null;
        if (!is_array($cells) || !($cells[0] ?? null) instanceof stdClass) {
            return false;
        }

        return ($cells[0]->value ?? null) === 2;
    }

    /**
     * @param list<'csv'|'xlsx'> $formats
     */
    private function runLegacyExchangeProbes(array $formats, WorkbookExchangeRuntime $exchangeRuntime): bool
    {
        $prevTimeout = config('vaulter-sheets.runtime_timeout_seconds', 25);
        $prevProbeMax = config('vaulter-sheets.runtime_probe_max_bytes');
        config([
            'vaulter-sheets.runtime_timeout_seconds' => self::PROBE_TIMEOUT_SECONDS,
            'vaulter-sheets.runtime_probe_max_bytes' => self::MAX_CAPABILITIES_BYTES,
        ]);

        try {
            foreach ($formats as $format) {
                try {
                    if ($format === 'csv') {
                        $csvIn = "a,b\n1,42\n";
                        $imp = $exchangeRuntime->exchange((object) [
                            'version' => 1,
                            'request_id' => (string) Str::uuid(),
                            'operation' => 'import',
                            'format' => 'csv',
                            'profile_id' => WorkbookCodec::PROFILE,
                            'input_b64' => base64_encode($csvIn),
                            'input_sha256' => hash('sha256', $csvIn),
                            'options' => new stdClass,
                        ]);
                        $wbJson = ExchangeWire::decodeOutput($imp);
                        $wbObj = StrictJson::decode($wbJson);
                        if (!$wbObj instanceof stdClass || $this->cellValue($wbObj, 'sheet_1', '1', '1') !== 42) {
                            return false;
                        }
                        $exp = $exchangeRuntime->exchange((object) [
                            'version' => 1,
                            'request_id' => (string) Str::uuid(),
                            'operation' => 'export',
                            'format' => 'csv',
                            'profile_id' => WorkbookCodec::PROFILE,
                            'input_b64' => base64_encode($wbJson),
                            'input_sha256' => hash('sha256', $wbJson),
                            'options' => new stdClass,
                        ]);
                        $csvOut = ExchangeWire::decodeOutput($exp);
                        if (!str_contains($csvOut, '42')) {
                            return false;
                        }
                    } else {
                        $wb = $this->probeWorkbook(['t' => 2, 'v' => 42]);
                        $wbJson = CanonicalJson::encode($wb);
                        $exp = $exchangeRuntime->exchange((object) [
                            'version' => 1,
                            'request_id' => (string) Str::uuid(),
                            'operation' => 'export',
                            'format' => 'xlsx',
                            'profile_id' => WorkbookCodec::PROFILE,
                            'input_b64' => base64_encode($wbJson),
                            'input_sha256' => hash('sha256', $wbJson),
                            'options' => new stdClass,
                        ]);
                        $xlsxBytes = ExchangeWire::decodeOutput($exp);
                        if (!str_starts_with($xlsxBytes, 'PK')) {
                            return false;
                        }
                        $imp = $exchangeRuntime->exchange((object) [
                            'version' => 1,
                            'request_id' => (string) Str::uuid(),
                            'operation' => 'import',
                            'format' => 'xlsx',
                            'profile_id' => WorkbookCodec::PROFILE,
                            'input_b64' => base64_encode($xlsxBytes),
                            'input_sha256' => hash('sha256', $xlsxBytes),
                            'options' => new stdClass,
                        ]);
                        $importedObj = StrictJson::decode(ExchangeWire::decodeOutput($imp));
                        if (!$importedObj instanceof stdClass || $this->cellValue($importedObj, 'sheet_1', '0', '0') !== 42) {
                            return false;
                        }
                    }
                } catch (WorkbookProblem|WireException) {
                    return false;
                }
            }
        } finally {
            config([
                'vaulter-sheets.runtime_timeout_seconds' => $prevTimeout,
                'vaulter-sheets.runtime_probe_max_bytes' => $prevProbeMax,
            ]);
        }

        return true;
    }

    private function cellValue(stdClass $workbook, string $sheetId, string $row, string $col): mixed
    {
        $native = $workbook->native ?? null;
        if (!$native instanceof stdClass) {
            return null;
        }
        $sheets = $native->sheets ?? null;
        if (!$sheets instanceof stdClass || !($sheets->{$sheetId} ?? null) instanceof stdClass) {
            return null;
        }
        $cellData = $sheets->{$sheetId}->cellData ?? null;
        if (!$cellData instanceof stdClass || !($cellData->{$row} ?? null) instanceof stdClass) {
            return null;
        }
        $cell = $cellData->{$row}->{$col} ?? null;

        return $cell instanceof stdClass ? ($cell->v ?? null) : null;
    }

    /**
     * @param array<string, mixed> $cell
     */
    private function probeWorkbook(array $cell): stdClass
    {
        return (object) [
            'format_version' => 2,
            'profile' => WorkbookCodec::profile(),
            'tables' => [],
            'native' => (object) [
                'id' => 'health',
                'name' => 'Health',
                'appVersion' => '1.5.2',
                'locale' => 'enUS',
                'styles' => new stdClass,
                'resources' => [],
                'sheetOrder' => ['health'],
                'sheets' => (object) [
                    'health' => (object) [
                        'id' => 'health',
                        'name' => 'Health',
                        'rowCount' => 5,
                        'columnCount' => 5,
                        'cellData' => (object) ['0' => (object) ['0' => (object) $cell]],
                    ],
                ],
            ],
        ];
    }

    /**
     * @return list<string>|null
     */
    private function runtimeCommand(): ?array
    {
        $commandRaw = config('vaulter-sheets.runtime_command', ['vaulter-sheets-runtime']);
        if (!is_array($commandRaw) || $commandRaw === []) {
            return null;
        }
        $command = [];
        foreach ($commandRaw as $part) {
            if (!is_string($part) || $part === '') {
                return null;
            }
            $command[] = $part;
        }

        return $command;
    }

    private function decodeSingleJson(string $raw): ?stdClass
    {
        if ($raw === '') {
            return null;
        }
        try {
            $decoded = StrictJson::decode($raw);
        } catch (WireException) {
            return null;
        }

        return $decoded instanceof stdClass ? $decoded : null;
    }

    private function isLegacyHttp(stdClass $obj): bool
    {
        return get_object_vars($obj) === ['ready' => true];
    }

    private function isLegacyCli(stdClass $obj): bool
    {
        if (!self::onlyExact($obj, ['version', 'request_id', 'ok', 'error'])) {
            return false;
        }
        if (($obj->version ?? null) !== 1 || $obj->request_id !== null || ($obj->ok ?? null) !== false) {
            return false;
        }
        $error = $obj->error ?? null;
        if (!$error instanceof stdClass) {
            return false;
        }
        $errorVars = get_object_vars($error);
        if (!array_key_exists('code', $errorVars) || !array_key_exists('message', $errorVars)
            || array_diff(array_keys($errorVars), ['code', 'message', 'detail']) !== []) {
            return false;
        }

        return ($error->code ?? null) === 'invalid_message' && is_string($error->message ?? null);
    }

    private function isValidCapabilities(stdClass $obj): bool
    {
        if (!self::onlyExact($obj, ['ready', 'limits', 'formats']) || $obj->ready !== true) {
            return false;
        }
        $limits = $obj->limits ?? null;
        if (!$limits instanceof stdClass
            || !self::onlyExact($limits, ['snapshot_bytes', 'message_bytes', 'import_bytes', 'export_bytes'])) {
            return false;
        }
        $snapshot = $limits->snapshot_bytes ?? null;
        $message = $limits->message_bytes ?? null;
        $import = $limits->import_bytes ?? null;
        $export = $limits->export_bytes ?? null;
        if (!is_int($snapshot) || $snapshot < WorkbookLimits::MIN_SNAPSHOT_BYTES || $snapshot > WorkbookLimits::MAX_MESSAGE_BYTES
            || !is_int($message) || $message < WorkbookLimits::MIN_MESSAGE_BYTES || $message > WorkbookLimits::MAX_MESSAGE_BYTES
            || !is_int($import) || $import < WorkbookLimits::MIN_EXCHANGE_BYTES || $import > WorkbookLimits::MAX_EXCHANGE_BYTES
            || !is_int($export) || $export < WorkbookLimits::MIN_EXCHANGE_BYTES || $export > WorkbookLimits::MAX_EXCHANGE_BYTES) {
            return false;
        }

        return in_array($obj->formats ?? null, [[], ['csv'], ['xlsx'], ['csv', 'xlsx']], true);
    }

    /**
     * @param list<string> $keys
     */
    private static function onlyExact(stdClass $obj, array $keys): bool
    {
        $actual = array_map(static fn (int|string $k): string => (string) $k, array_keys(get_object_vars($obj)));
        sort($actual, SORT_STRING);
        $expected = $keys;
        sort($expected, SORT_STRING);

        return $actual === $expected;
    }
}
