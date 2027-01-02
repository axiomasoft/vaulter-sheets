<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Contracts;

use Closure;
use Illuminate\Database\Connection;
use Packman\Attributes\Api;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;

#[Api]
interface GuardedWorkbookOperations
{
    /**
     * Supply the caller's own connection. It must be the exact locked document connection.
     * The guard runs after the base marker matches, immediately before replacement. It may
     * be retried by the transaction, so perform only local checks and locks. Return true
     * to authorize. False or a thrown 4xx WorkbookProblem records a terminal rejection.
     * Other exceptions abort the transaction and require a fresh guarded attempt.
     *
     * @param  Closure(Connection, WorkbookMarker): bool $guard
     * @return array<string, mixed>
     */
    public function commitGuarded(
        DriveContext $context,
        string $node,
        WorkbookCommand $command,
        Connection $connection,
        Closure $guard,
    ): array;

    /**
     * Look up only guarded commands for this actor. Pass WorkbookCommand::fingerprint()
     * for receipt attribution. A different fingerprint or command mode is a conflict.
     *
     * @throws WorkbookProblem
     *
     * @return array<string, mixed>
     */
    public function guardedStatus(DriveContext $context, string $node, string $command, ?string $fingerprint = null): array;
}
