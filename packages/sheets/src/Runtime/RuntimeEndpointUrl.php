<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Runtime;

use Packman\Attributes\Internal;
use Uri\WhatWg\Url;

/**
 * Strict validator and hardened HTTP transport options for Vaulter Sheets runtime endpoints.
 */
#[Internal]
final class RuntimeEndpointUrl
{
    /**
     * Validate and normalize an HTTP(S) runtime base URL without trailing slash.
     *
     * Rejects non-HTTP(S) schemes (such as file://), whitespace/control bytes,
     * backslashes, URL credentials (user:pass@host), empty or malformed hosts,
     * out-of-range ports, query strings, and fragments.
     */
    public static function normalize(mixed $raw): ?string
    {
        if (!is_string($raw) || $raw === '') {
            return null;
        }

        if (preg_match('/[\x00-\x20\x7f\\\\]/', $raw) === 1) {
            return null;
        }

        if (preg_match('~\A(https?)://(\[[a-f0-9:.]+\]|[^:/?#@%\[\]]+)(?::([0-9]{1,5}))?(/[^?#]*)?\z~i', $raw, $parts) !== 1) {
            return null;
        }

        $portRaw = $parts[3] ?? '';
        if ($portRaw !== '') {
            $port = (int) $portRaw;
            if (str_starts_with($portRaw, '0') || $port < 1 || $port > 65_535) {
                return null;
            }
        }

        $rawHost = $parts[2];
        if (!self::isValidHost($rawHost)) {
            return null;
        }

        $parsed = Url::parse($raw);
        if (!$parsed instanceof Url) {
            return null;
        }

        $scheme = $parsed->getScheme();
        $asciiHost = $parsed->getAsciiHost();
        if (!in_array($scheme, ['http', 'https'], true)
            || $asciiHost === null
            || $asciiHost === ''
            || $parsed->getUsername() !== null
            || $parsed->getPassword() !== null
            || $parsed->getQuery() !== null
            || $parsed->getFragment() !== null) {
            return null;
        }

        return rtrim($raw, '/');
    }

    /**
     * Normalize a realtime server URL (`ws://`, `wss://`, `http://`, or `https://`) to its HTTP(S) probe base.
     */
    public static function normalizeRealtime(mixed $raw): ?string
    {
        if (!is_string($raw) || $raw === '') {
            return null;
        }

        $candidate = match (true) {
            stripos($raw, 'ws://') === 0 => 'http://'.substr($raw, 5),
            stripos($raw, 'wss://') === 0 => 'https://'.substr($raw, 6),
            default => $raw,
        };

        return self::normalize($candidate);
    }

    /**
     * Hardened Guzzle transport options for streaming outbound runtime calls.
     *
     * Guzzle's StreamHandler (`stream => true`, used by BoundedHttpStream) rejects the `curl`
     * option because PHP streams ignore cURL handles; `Connection: close` disables connection
     * reuse across requests while remaining compatible with StreamHandler.
     *
     * @return array<string, mixed>
     */
    public static function transportOptions(): array
    {
        return [
            'allow_redirects' => false,
            'decode_content' => false,
            'protocols' => ['http', 'https'],
            'stream' => true,
            'headers' => [
                'Connection' => 'close',
            ],
        ];
    }

    private static function isValidHost(string $rawHost): bool
    {
        if (str_starts_with($rawHost, '[')) {
            $ipv6 = substr($rawHost, 1, -1);

            return filter_var($ipv6, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false;
        }

        if (str_ends_with($rawHost, '.')) {
            return false;
        }

        if (filter_var($rawHost, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false) {
            return true;
        }

        if (preg_match('/(?:^|\.)(?:[0-9]+|0x[a-f0-9]+)$/iD', $rawHost) === 1) {
            return false;
        }

        return filter_var($rawHost, FILTER_VALIDATE_DOMAIN, FILTER_FLAG_HOSTNAME) !== false;
    }
}
