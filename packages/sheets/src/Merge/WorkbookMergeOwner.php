<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Merge;

/**
 * Owner-side guard for MG04 workbook merge commits.
 * Enforces deterministic preconditions before invoking LockedDocumentMutation::replace():
 * - Access & write-mode checks (blocks direct snapshot replace in active journal/room mode)
 * - Idempotency receipt replay vs conflict
 * - Expected generation, position, and SHA-256 head checks (412 stale_remote on mismatch)
 */
final class WorkbookMergeOwner
{
    /**
     * @param array{generation?: int, position?: int, sha256?: string, operation_id?: string, digest?: string, write_mode?: string} $expected
     * @param array{generation?: int, position?: int, sha256?: string, write_mode?: string, can_read?: bool}                        $current
     * @param array{digest: string, revision?: string}|null                                                                         $receipt
     */
    public function evaluatePreconditions(array $expected, array $current, ?array $receipt = null): ?WorkbookMergePlan
    {
        if (($current['can_read'] ?? true) === false) {
            return new WorkbookMergePlan(decision: 'blocked', reason: 'access_revoked');
        }

        if (($current['write_mode'] ?? 'snapshot') === 'journal') {
            return new WorkbookMergePlan(decision: 'blocked', reason: 'owner_mode_changed');
        }

        if ($receipt !== null) {
            $sameDigest = isset($expected['digest']) && $expected['digest'] !== '' && $receipt['digest'] === $expected['digest'];
            if (!$sameDigest) {
                return new WorkbookMergePlan(decision: 'blocked', reason: 'idempotency_conflict');
            }

            return new WorkbookMergePlan(
                decision: 'noop',
                reason: 'already_committed',
                receiptRevision: $receipt['revision'] ?? null,
            );
        }

        if (isset($expected['generation'], $current['generation']) && $expected['generation'] !== $current['generation']) {
            return new WorkbookMergePlan(
                decision: 'conflict',
                conflicts: [['code' => 'generation_changed', 'location' => 'workbook']],
            );
        }

        if (isset($expected['sha256'], $current['sha256']) && $expected['sha256'] !== $current['sha256']) {
            return new WorkbookMergePlan(
                decision: 'conflict',
                conflicts: [['code' => 'remote_changed', 'location' => 'workbook']],
            );
        }

        if (isset($expected['position'], $current['position']) && $expected['position'] !== $current['position']) {
            return new WorkbookMergePlan(
                decision: 'conflict',
                conflicts: [['code' => 'remote_changed', 'location' => 'workbook']],
            );
        }

        return null;
    }
}
