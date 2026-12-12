<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Operations;

use Closure;
use Illuminate\Support\Facades\Context;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Operations\NodeJobContext;
use Vaulter\Sheets\Contracts\WorkbookRecoveryContext;
use Vaulter\Sheets\Support\HostKeyIdentity;
use Vaulter\Tenancy\RestoreTenantContext;
use Vaulter\ValueObjects\Access\ActorRef;

final readonly class LaravelWorkbookRecoveryContext implements WorkbookRecoveryContext
{
    public function __construct(private NodeJobContext $contexts) {}

    /** @param Closure(DriveContext): void $operation */
    public function run(string $tenant, string $scope, string $actorType, string $actorId, string $node, Closure $operation): void
    {
        if (!str_starts_with($scope, 'drive:') || $actorType === ActorRef::SYSTEM_TYPE) {
            return;
        }
        $normalizedTenant = HostKeyIdentity::recoveryTenant($tenant);
        Context::scope(
            fn () => $this->contexts->run(substr($scope, 6), $normalizedTenant, new ActorRef($actorType, $actorId), $node, $operation),
            [RestoreTenantContext::CONTEXT_KEY => $normalizedTenant, 'vaulter.scope.kind' => 'drive'],
        );
    }
}
