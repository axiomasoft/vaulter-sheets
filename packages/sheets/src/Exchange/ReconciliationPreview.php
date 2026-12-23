<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Exchange;

use stdClass;
use Vaulter\Documents\Data\Snapshots\DocumentSnapshot;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Runtime\StrictJson;

/** The owner binds a comparison to its inputs. An apply may change only the missing-row decision. */
final class ReconciliationPreview
{
    public static function parametersFingerprint(stdClass $options): string
    {
        $inputs = clone $options;
        $reconcile = $options->reconcile ?? null;
        if ($reconcile instanceof stdClass) {
            $inputs->reconcile = clone $reconcile;
            unset($inputs->reconcile->mode, $inputs->reconcile->missing_row_policy);
        }
        unset($inputs->preview_id);

        return CanonicalJson::sha256($inputs);
    }

    public static function basis(DocumentSnapshot $destination, stdClass $source, string $format, stdClass $options): string
    {
        $reconcile = $options->reconcile ?? null;
        if (!$reconcile instanceof stdClass) {
            throw new WorkbookProblem('reconciliation_blocked', 422, ['reason' => 'preview_required']);
        }

        return CanonicalJson::sha256((object) [
            'document' => $destination->documentId,
            'generation' => $destination->epoch,
            'position' => $destination->stateVersion,
            'sha256' => $destination->content->contentHash(),
            'file' => $source,
            'format' => $format,
            'options_fingerprint' => self::parametersFingerprint($options),
        ]);
    }

    public static function confirm(?stdClass $job, string $basis, stdClass $options): string
    {
        $stored = $job instanceof stdClass && is_string($job->options ?? null) ? StrictJson::decode($job->options) : null;
        $report = $job instanceof stdClass && is_string($job->report ?? null) ? StrictJson::decode($job->report) : null;
        $file = $stored instanceof stdClass ? ($stored->_file ?? null) : null;
        $comparison = $report instanceof stdClass ? ($report->reconciliation ?? null) : null;
        if (!$stored instanceof stdClass || !$file instanceof stdClass || ($stored->_review_basis ?? null) !== $basis
            || !$report instanceof stdClass || ($report->source_sha256 ?? null) !== ($file->sha256 ?? null)
            || ($report->editable_published ?? null) !== false || !$comparison instanceof stdClass
            || ($comparison->mode ?? null) !== 'preview') {
            throw new WorkbookProblem('version_conflict', 409, ['reason' => 'preview_stale']);
        }

        if (($comparison->disputed ?? null) !== [] || ($comparison->ambiguous_columns ?? null) !== []) {
            throw new WorkbookProblem('reconciliation_blocked', 422, ['reason' => 'unresolved_rows']);
        }
        $reconcileOptions = $options->reconcile ?? null;
        if (($comparison->missing ?? []) !== []
            && !in_array($reconcileOptions instanceof stdClass ? ($reconcileOptions->missing_row_policy ?? null) : null, ['keep_missing', 'drop_missing'], true)) {
            throw new WorkbookProblem('reconciliation_blocked', 422, ['reason' => 'missing_row_policy_required']);
        }

        return self::digest($report);
    }

    public static function digest(stdClass $report): string
    {
        if (!($report->reconciliation ?? null) instanceof stdClass) {
            throw new WorkbookProblem('reconciliation_blocked', 422);
        }
        $comparison = clone $report->reconciliation;
        foreach (['changed', 'unchanged', 'matched', 'added', 'missing', 'disputed', 'ambiguous_columns'] as $field) {
            if (!is_array($comparison->{$field} ?? null)) {
                throw new WorkbookProblem('reconciliation_blocked', 422, ['reason' => 'preview_required']);
            }
        }
        unset($comparison->mode, $comparison->can_apply, $comparison->requires_missing_policy);

        return CanonicalJson::sha256((object) [
            'source' => $report->source_sha256,
            'rows' => $comparison,
            'losses' => $report->losses,
            'diagnostics' => $report->diagnostics,
        ]);
    }
}
