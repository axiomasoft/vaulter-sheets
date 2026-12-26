<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Runtime;

use Packman\Attributes\Internal;

/**
 * Container-scoped runtime bearer token reader.
 *
 * Scoped per request/worker lifecycle via Laravel's `$app->scoped(...)` binding so
 * Octane workers never leak token cache state across requests or tenants.
 */
#[Internal]
final class RuntimeTokenReader
{
    private const int MAX_TOKEN_BYTES = 8_192;

    /** @var array<string, array{mtime: int, size: int, token: string}> */
    private array $cache = [];

    public function read(mixed $file): string
    {
        if (!is_string($file) || $file === '') {
            return '';
        }

        clearstatcache(false, $file);
        $mtime = @filemtime($file);
        $size = @filesize($file);
        if ($mtime === false || $size === false || $size > self::MAX_TOKEN_BYTES) {
            unset($this->cache[$file]);

            return '';
        }

        $cached = $this->cache[$file] ?? null;
        if ($cached !== null && $cached['mtime'] === $mtime && $cached['size'] === $size) {
            return $cached['token'];
        }

        $raw = is_readable($file) ? file_get_contents($file, length: self::MAX_TOKEN_BYTES + 1) : false;
        $token = is_string($raw) ? trim($raw) : '';
        if ($token === '' || strlen($token) > self::MAX_TOKEN_BYTES) {
            unset($this->cache[$file]);

            return '';
        }

        $this->cache[$file] = ['mtime' => $mtime, 'size' => $size, 'token' => $token];

        return $token;
    }
}
