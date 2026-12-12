<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Support;

use Illuminate\Support\Str;
use Packman\Attributes\Internal;
use Vaulter\Configuration\IdsOptions;
use Vaulter\Configuration\TenancyOptions;
use Vaulter\Support\Identity;

/**
 * Shared normalization and comparison for polymorphic host-key columns (`tenant_id`, `subject_id`)
 * across UUID, ULID, bigint, and opaque string host key modes.
 */
#[Internal]
final class HostKeyIdentity
{
    public const string NIL_UUID = '00000000-0000-0000-0000-000000000000';

    public const string NIL_ULID = '00000000000000000000000000';

    public static function column(mixed $value): int|string
    {
        $normalized = Identity::stringify($value);
        if ($normalized !== '') {
            if (self::mode() === 'bigint' && ctype_digit($normalized)) {
                return (int) $normalized;
            }

            return $normalized;
        }

        return match (self::mode()) {
            'uuid' => self::NIL_UUID,
            'ulid' => self::NIL_ULID,
            'bigint' => 0,
            default => '0',
        };
    }

    /** Only standalone storage uses a placeholder for a missing tenant. */
    public static function recoveryTenant(string $stored): ?string
    {
        return app(TenancyOptions::class)->enabled ? $stored : self::toNullableTenant($stored);
    }

    public static function matchesTenant(int|string|null $current, string $stored): bool
    {
        return app(TenancyOptions::class)->enabled
            ? $current !== null && (string) $current === $stored
            : self::matches($current, $stored);
    }

    public static function toNullableTenant(mixed $stored): ?string
    {
        $value = Identity::stringify($stored);
        if ($value === '' || self::isSentinel($value)) {
            return null;
        }

        return $value;
    }

    public static function matches(mixed $contextValue, mixed $storedValue): bool
    {
        $stored = Identity::stringify($storedValue);
        $context = Identity::stringify($contextValue);

        if ($context === '') {
            return $stored === '' || self::isSentinel($stored);
        }

        if ($context === $stored) {
            return true;
        }

        return Str::isUuid($context) && Str::isUuid($stored) && strcasecmp($context, $stored) === 0;
    }

    public static function isSentinel(string $value): bool
    {
        return $value === '0'
            || $value === self::NIL_ULID
            || strcasecmp($value, self::NIL_UUID) === 0;
    }

    private static function mode(): string
    {
        if (function_exists('app') && app()->bound(IdsOptions::class)) {
            return app(IdsOptions::class)->hostKeys;
        }

        $configured = function_exists('config') ? config('vaulter.ids.host_keys', 'string') : 'string';

        return is_string($configured) ? $configured : 'string';
    }
}
