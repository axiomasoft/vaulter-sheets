<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Configuration;

use Illuminate\Contracts\Config\Repository;
use Packman\Config\Exceptions\InvalidConfiguration;

final readonly class WorkbookLimits
{
    public const int DEFAULT_SNAPSHOT_BYTES = 33_554_432;

    public const int DEFAULT_MESSAGE_BYTES = 67_108_864;

    public const int DEFAULT_EXCHANGE_BYTES = 33_554_432;

    public const int MIN_SNAPSHOT_BYTES = 1;

    public const int MIN_MESSAGE_BYTES = 1_024;

    public const int MAX_MESSAGE_BYTES = 134_217_728;

    public const int MIN_EXCHANGE_BYTES = 1;

    public const int MAX_EXCHANGE_BYTES = 134_217_728;

    public const int VX01_HEADER_BYTES = 8;

    public const int MAX_METADATA_RESERVE_BYTES = 65_536;

    public const int LEGACY_MAX_SNAPSHOT_BYTES = 7_340_032;

    public const int LEGACY_MAX_MESSAGE_BYTES = 8_388_608;

    public const int LEGACY_MAX_EXCHANGE_BYTES = 1_048_576;

    /**
     * @param list<'csv'|'xlsx'> $formats
     */
    public function __construct(
        public int $snapshotBytes = self::DEFAULT_SNAPSHOT_BYTES,
        public int $messageBytes = self::DEFAULT_MESSAGE_BYTES,
        public int $importBytes = self::DEFAULT_EXCHANGE_BYTES,
        public int $exportBytes = self::DEFAULT_EXCHANGE_BYTES,
        public array $formats = [],
    ) {}

    public static function fromConfig(?Repository $repository = null): self
    {
        $raw = $repository !== null ? $repository->get('vaulter-sheets', []) : config('vaulter-sheets', []);
        $raw ??= [];
        if (!is_array($raw)) {
            throw InvalidConfiguration::forMessage('vaulter-sheets configuration must be an array');
        }

        return self::fromArray($raw);
    }

    /**
     * @param array<array-key, mixed> $config
     */
    public static function fromArray(array $config): self
    {
        $problems = [];

        $messageBytes = self::parseIntLimit(
            $config['max_message_bytes'] ?? null,
            'vaulter-sheets.max_message_bytes',
            self::DEFAULT_MESSAGE_BYTES,
            self::MIN_MESSAGE_BYTES,
            self::MAX_MESSAGE_BYTES,
            $problems,
        );

        $snapshotBytes = self::parseIntLimit(
            $config['max_snapshot_bytes'] ?? null,
            'vaulter-sheets.max_snapshot_bytes',
            self::DEFAULT_SNAPSHOT_BYTES,
            self::MIN_SNAPSHOT_BYTES,
            self::MAX_MESSAGE_BYTES - 1,
            $problems,
        );

        $exchangeRaw = array_key_exists('exchange', $config) ? $config['exchange'] : [];
        $exchangeRaw ??= [];
        $exchange = [];
        if (!is_array($exchangeRaw)) {
            $problems[] = 'vaulter-sheets.exchange must be an array';
        } else {
            $exchange = $exchangeRaw;
        }

        $legacyExchangeRaw = $exchange['max_bytes'] ?? null;
        $importRaw = $exchange['max_import_bytes'] ?? null;
        if (self::isUnset($importRaw)) {
            $importRaw = $legacyExchangeRaw;
            $importPath = self::isUnset($legacyExchangeRaw)
                ? 'vaulter-sheets.exchange.max_import_bytes'
                : 'vaulter-sheets.exchange.max_bytes';
        } else {
            $importPath = 'vaulter-sheets.exchange.max_import_bytes';
        }

        $importBytes = self::parseIntLimit(
            $importRaw,
            $importPath,
            self::DEFAULT_EXCHANGE_BYTES,
            self::MIN_EXCHANGE_BYTES,
            self::MAX_EXCHANGE_BYTES,
            $problems,
        );

        $exportRaw = $exchange['max_export_bytes'] ?? null;
        if (self::isUnset($exportRaw)) {
            $exportRaw = $legacyExchangeRaw;
            $exportPath = self::isUnset($legacyExchangeRaw)
                ? 'vaulter-sheets.exchange.max_export_bytes'
                : 'vaulter-sheets.exchange.max_bytes';
        } else {
            $exportPath = 'vaulter-sheets.exchange.max_export_bytes';
        }

        $exportBytes = self::parseIntLimit(
            $exportRaw,
            $exportPath,
            self::DEFAULT_EXCHANGE_BYTES,
            self::MIN_EXCHANGE_BYTES,
            self::MAX_EXCHANGE_BYTES,
            $problems,
        );

        $formats = self::parseFormats($exchange['formats'] ?? null, $problems);

        if ($snapshotBytes !== null && $messageBytes !== null && $snapshotBytes >= $messageBytes) {
            $problems[] = sprintf(
                'vaulter-sheets.max_snapshot_bytes (%d) must be strictly less than max_message_bytes (%d)',
                $snapshotBytes,
                $messageBytes,
            );
        }

        if ($formats !== [] && $messageBytes !== null) {
            $reserve = min(self::MAX_METADATA_RESERVE_BYTES, intdiv($messageBytes, 4));
            $maxPayload = $messageBytes - self::VX01_HEADER_BYTES - $reserve;
            if ($snapshotBytes !== null && $snapshotBytes > $maxPayload) {
                $problems[] = sprintf(
                    'vaulter-sheets.max_snapshot_bytes (%d) exceeds exchange budget %d (M - 8 - H)',
                    $snapshotBytes,
                    $maxPayload,
                );
            }
            if ($importBytes !== null && $importBytes > $maxPayload) {
                $problems[] = sprintf(
                    'vaulter-sheets.exchange.max_import_bytes (%d) exceeds exchange budget %d (M - 8 - H)',
                    $importBytes,
                    $maxPayload,
                );
            }
            if ($exportBytes !== null && $exportBytes > $maxPayload) {
                $problems[] = sprintf(
                    'vaulter-sheets.exchange.max_export_bytes (%d) exceeds exchange budget %d (M - 8 - H)',
                    $exportBytes,
                    $maxPayload,
                );
            }
        }

        if ($problems !== []) {
            throw InvalidConfiguration::fromProblems($problems);
        }

        assert($snapshotBytes !== null && $messageBytes !== null && $importBytes !== null && $exportBytes !== null);

        return new self(
            snapshotBytes: $snapshotBytes,
            messageBytes: $messageBytes,
            importBytes: $importBytes,
            exportBytes: $exportBytes,
            formats: $formats,
        );
    }

    public function metadataReserveBytes(): int
    {
        return min(self::MAX_METADATA_RESERVE_BYTES, intdiv($this->messageBytes, 4));
    }

    public function maxExchangePayloadBytes(): int
    {
        return $this->messageBytes - self::VX01_HEADER_BYTES - $this->metadataReserveBytes();
    }

    public function exchangeEnabled(): bool
    {
        return $this->formats !== [];
    }

    /**
     * @return array{
     *     SHEETS_MAX_SNAPSHOT_BYTES: string,
     *     SHEETS_MAX_MESSAGE_BYTES: string,
     *     SHEETS_EXCHANGE_MAX_IMPORT_BYTES: string,
     *     SHEETS_EXCHANGE_MAX_EXPORT_BYTES: string,
     *     SHEETS_EXCHANGE_FORMATS: string,
     * }
     */
    public function childEnvironment(): array
    {
        return [
            'SHEETS_MAX_SNAPSHOT_BYTES' => (string) $this->snapshotBytes,
            'SHEETS_MAX_MESSAGE_BYTES' => (string) $this->messageBytes,
            'SHEETS_EXCHANGE_MAX_IMPORT_BYTES' => (string) $this->importBytes,
            'SHEETS_EXCHANGE_MAX_EXPORT_BYTES' => (string) $this->exportBytes,
            'SHEETS_EXCHANGE_FORMATS' => implode(',', $this->formats),
        ];
    }

    private static function isUnset(mixed $value): bool
    {
        return $value === null || $value === '';
    }

    /**
     * @param list<string> $problems
     */
    private static function parseIntLimit(
        mixed $raw,
        string $path,
        int $default,
        int $min,
        int $max,
        array &$problems,
    ): ?int {
        if (self::isUnset($raw)) {
            return $default;
        }
        $parsed = null;
        if (is_int($raw)) {
            $parsed = $raw;
        } elseif (is_string($raw)) {
            $trimmed = trim($raw);
            if ($trimmed !== '' && preg_match('/^(?:0|-?[1-9]\d*)$/D', $trimmed) === 1) {
                $filtered = filter_var($trimmed, FILTER_VALIDATE_INT);
                if (is_int($filtered)) {
                    $parsed = $filtered;
                }
            }
        }
        if ($parsed === null || $parsed < $min || $parsed > $max) {
            $problems[] = sprintf('%s must be an integer between %d and %d', $path, $min, $max);

            return null;
        }

        return $parsed;
    }

    /**
     * @param  list<string>       $problems
     * @return list<'csv'|'xlsx'>
     */
    private static function parseFormats(mixed $raw, array &$problems): array
    {
        if (in_array($raw, [null, '', []], true)) {
            return [];
        }
        $items = [];
        if (is_string($raw)) {
            $items = explode(',', $raw);
        } elseif (is_array($raw)) {
            foreach ($raw as $entry) {
                if (!is_string($entry)) {
                    $problems[] = 'vaulter-sheets.exchange.formats entries must be strings';

                    return [];
                }
                $items[] = $entry;
            }
        } else {
            $problems[] = 'vaulter-sheets.exchange.formats must be a comma-separated string or string list';

            return [];
        }

        $seen = [];
        foreach ($items as $item) {
            $normalized = strtolower(trim($item));
            if ($normalized === '') {
                continue;
            }
            if ($normalized !== 'csv' && $normalized !== 'xlsx') {
                $problems[] = sprintf('vaulter-sheets.exchange.formats contains unknown format "%s"', $normalized);

                continue;
            }
            $seen[$normalized] = true;
        }

        /** @var list<'csv'|'xlsx'> $formats */
        $formats = array_keys($seen);
        sort($formats, SORT_STRING);

        return $formats;
    }
}
