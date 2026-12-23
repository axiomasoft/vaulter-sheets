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
     * @param array<string, mixed> $expected  Keys: generation, position, sha256, operation_id, digest, write_mode
     * @param array<string, mixed> $current   Keys: generation, position, sha256, write_mode, can_read
     * @param array<string, mixed>|null $receipt Existing receipt for operation_id, if any (keys: digest, revision)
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
            $sameDigest = ($receipt['digest'] ?? null) === ($expected['digest'] ?? null);
            if (!$sameDigest) {
                return new WorkbookMergePlan(decision: 'blocked', reason: 'idempotency_conflict');
            }

            return new WorkbookMergePlan(
                decision: 'noop',
                reason: 'already_committed',
                receiptRevision: isset($receipt['revision']) ? (string) $receipt['revision'] : null,
            );
        }

        if (isset($expected['generation'], $current['generation']) && (int) $expected['generation'] !== (int) $current['generation']) {
            return new WorkbookMergePlan(
                decision: 'conflict',
                conflicts: [['code' => 'generation_changed', 'location' => 'workbook']],
            );
        }

        if (isset($expected['sha256'], $current['sha256']) && (string) $expected['sha256'] !== (string) $current['sha256']) {
            return new WorkbookMergePlan(
                decision: 'conflict',
                conflicts: [['code' => 'remote_changed', 'location' => 'workbook']],
            );
        }

        if (isset($expected['position'], $current['position']) && (int) $expected['position'] !== (int) $current['position']) {
            return new WorkbookMergePlan(
                decision: 'conflict',
                conflicts: [['code' => 'remote_changed', 'location' => 'workbook']],
            );
        }

        return null;
    }
}
