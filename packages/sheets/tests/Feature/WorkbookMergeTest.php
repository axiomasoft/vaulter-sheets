<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Tests\Feature;

use InvalidArgumentException;
use PHPUnit\Framework\TestCase;
use Vaulter\Sheets\Merge\WorkbookMergeOwner;
use Vaulter\Sheets\Merge\WorkbookMergePlan;

final class WorkbookMergeTest extends TestCase
{
    public function test_stale_remote_returns_412_conflict(): void
    {
        $owner = new WorkbookMergeOwner;
        $plan = $owner->evaluatePreconditions(
            ['generation' => 3, 'position' => 2, 'sha256' => 'aaa'],
            ['generation' => 3, 'position' => 3, 'sha256' => 'bbb'],
        );

        self::assertInstanceOf(WorkbookMergePlan::class, $plan);
        self::assertSame('conflict', $plan->decision);
        self::assertSame('remote_changed', $plan->conflicts[0]['code']);
        self::assertSame(412, $plan->httpStatus());
    }

    public function test_idempotent_replay_returns_previous_revision(): void
    {
        $owner = new WorkbookMergeOwner;
        $plan = $owner->evaluatePreconditions(
            ['operation_id' => 'op-1', 'digest' => 'd1'],
            ['generation' => 3, 'position' => 3, 'sha256' => 'bbb'],
            ['digest' => 'd1', 'revision' => 'R2'],
        );

        self::assertInstanceOf(WorkbookMergePlan::class, $plan);
        self::assertSame('noop', $plan->decision);
        self::assertSame('already_committed', $plan->reason);
        self::assertSame('R2', $plan->receiptRevision);
    }

    public function test_idempotency_conflict_blocks_with_409(): void
    {
        $owner = new WorkbookMergeOwner;
        $plan = $owner->evaluatePreconditions(
            ['operation_id' => 'op-1', 'digest' => 'd2'],
            ['generation' => 3, 'position' => 3, 'sha256' => 'bbb'],
            ['digest' => 'd1', 'revision' => 'R2'],
        );

        self::assertInstanceOf(WorkbookMergePlan::class, $plan);
        self::assertSame('blocked', $plan->decision);
        self::assertSame('idempotency_conflict', $plan->reason);
        self::assertSame(409, $plan->httpStatus());
    }

    public function test_journal_mode_blocks_direct_snapshot_replace(): void
    {
        $owner = new WorkbookMergeOwner;
        $plan = $owner->evaluatePreconditions(
            ['generation' => 3, 'position' => 2, 'sha256' => 'aaa'],
            ['generation' => 3, 'position' => 2, 'sha256' => 'aaa', 'write_mode' => 'journal'],
        );

        self::assertInstanceOf(WorkbookMergePlan::class, $plan);
        self::assertSame('blocked', $plan->decision);
        self::assertSame('owner_mode_changed', $plan->reason);
        self::assertSame(409, $plan->httpStatus());
    }

    public function test_round_trip_preserves_conflicts(): void
    {
        $input = ['decision' => 'conflict', 'conflicts' => [['code' => 'remote_changed', 'location' => 'workbook']], 'losses' => ['style']];
        $plan = WorkbookMergePlan::fromArray($input);
        self::assertSame($input, $plan->toArray());
        self::assertSame(412, $plan->httpStatus());
    }

    public function test_invalid_conflict_cannot_be_dropped_from_a_merge(): void
    {
        $this->expectException(InvalidArgumentException::class);
        WorkbookMergePlan::fromArray(['decision' => 'merge', 'candidate' => [], 'conflicts' => [[]]]);
    }

    public function test_missing_digest_cannot_authorize_replay(): void
    {
        $owner = new WorkbookMergeOwner;
        $plan = $owner->evaluatePreconditions([], [], ['digest' => '']);
        self::assertSame('idempotency_conflict', $plan?->reason);
    }
}
