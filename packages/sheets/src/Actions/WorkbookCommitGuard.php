<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Actions;

use Closure;
use Illuminate\Database\Connection;
use LogicException;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;

final readonly class WorkbookCommitGuard
{
    /** @param Closure(Connection, WorkbookMarker): bool $authorize */
    public function __construct(private Connection $expected, private Closure $authorize) {}

    public function assertConnection(Connection $locked): void
    {
        if ($locked !== $this->expected || $locked->transactionLevel() === 0) {
            throw new LogicException('Workbook guard requires the same active transaction connection as the document mutation.');
        }
    }

    public function check(Connection $locked, WorkbookMarker $base): ?WorkbookProblem
    {
        $this->assertConnection($locked);
        try {
            return ($this->authorize)($locked, $base) === true ? null : new WorkbookProblem('guard_rejected', 409);
        } catch (WorkbookProblem $problem) {
            if ($problem->status < 400 || $problem->status >= 500) {
                throw $problem;
            }

            return $problem;
        }
    }
}
