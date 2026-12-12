<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Jobs;

use Closure;
use Packman\Attributes\Internal;
use Packman\Context\Exceptions\ScopeUnavailableException;
use stdClass;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Sheets\Contracts\WorkbookRecoveryContext;
use Vaulter\Sheets\Support\HostKeyIdentity;
use Vaulter\Tenancy\RestoreTenantContext;

/** Commands and exchanges must restore the same tenant, project and actor that submitted the work. */
#[Internal]
final class WorkbookRecoveryScope
{
    /** @param Closure(DriveContext): void $operation */
    public static function run(stdClass $row, string $node, WorkbookRecoveryContext $resolver, Closure $operation): void
    {
        $tenant = self::key($row->tenant_id ?? null);
        $project = $row->project_scope ?? null;
        $type = $row->subject_type ?? null;
        $subject = self::key($row->subject_id ?? null);
        if ($tenant === '' || !is_string($project) || $project === '' || !is_string($type) || $type === '' || $subject === '') {
            return;
        }

        $active = RestoreTenantContext::current();
        if ($active !== null && !HostKeyIdentity::matchesTenant($active, $tenant)) {
            return;
        }

        $resolver->run($tenant, $project, $type, $subject, $node,
            static function (DriveContext $context) use ($tenant, $project, $type, $subject, $operation): void {
                $restore = app(RestoreTenantContext::class);
                $host = method_exists($restore, 'hostResolver') ? $restore->hostResolver() : null;
                if ($host !== null) {
                    try {
                        if (!HostKeyIdentity::matchesTenant($host->current(), $tenant)) {
                            return;
                        }
                    } catch (ScopeUnavailableException) {
                        return;
                    }
                }
                $actor = $context->actor->ref();
                if (!HostKeyIdentity::matchesTenant($context->operation->tenant->id, $tenant)
                    || $context->operation->scope->kind.':'.$context->operation->scope->id !== $project
                    || $actor->type !== $type
                    || !HostKeyIdentity::matches($actor->id, $subject)) {
                    return;
                }
                $operation($context);
            });
    }

    private static function key(mixed $value): string
    {
        return is_string($value) || is_int($value) ? (string) $value : '';
    }
}
