<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Realtime;

use Illuminate\Database\Connection;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Str;
use Packman\Attributes\Internal;
use Packman\Attributes\Spi;
use Packman\Attributes\SpiKind;
use stdClass;
use Vaulter\Collaboration\CollaborationCall;
use Vaulter\Collaboration\Persistence\NativeJournal;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Collaboration\Persistence\UpdateEnvelope;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CheckpointPublication;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Documents\State\LockedDocumentState;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Operations\NodeEditAccess;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Sheets\Actions\WorkbookCommandCandidate;
use Vaulter\Sheets\Content\WorkbookCodec;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Data\WorkbookMarker;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Runtime\CanonicalJson;
use Vaulter\Sheets\Runtime\StrictJson;
use Vaulter\Sheets\Runtime\WireException;
use Vaulter\Sheets\Support\HostKeyIdentity;
use Vaulter\Sheets\Support\StrongEtag;
use Vaulter\Sheets\Support\WorkbookClock;
use Vaulter\Support\Identity;

/** Owner port for a typed Sheets intent, shared by browser writes and in-process callers. */
#[Spi(SpiKind::Call)]
final readonly class AppendWorkbookMutation
{
    #[Internal]
    public function __construct(
        private VaulterDatabase $database,
        private CollaborativeState $state,
        private NativeJournal $journal,
        private WorkbookRoomSession $rooms,
        private WorkbookCodec $codec,
        private WorkbookCommandCandidate $candidate,
        private SchemaHelpers $schema,
        private NodeEditAccess $access,
    ) {}

    /** @return array<string, mixed> */
    public function execute(DriveContext $context, string $node, string $owner, int $fence, int $base, WorkbookCommand $command, ?CollaborationCall $call = null): array
    {
        if (!config()->boolean('vaulter-sheets.commands', true)) {
            throw new WorkbookProblem('room_unavailable', 503);
        }
        $id = (string) Str::uuid7();
        $prepared = $this->database->transaction(function (Connection $db) use ($context, $node, $owner, $fence, $base, $command, $call, $id): array {
            $document = $this->lockWritable($context, $node, $call);
            $this->assertGeneration($document, $command);
            $head = $this->journal->assertOwner($document, $owner, $fence);
            $scope = $this->scope($context, $document, $command);
            $replay = $this->receipt($db, $scope, $command);
            if ($replay !== null) {
                return ['replay' => $replay];
            }
            $command->assertExecutable();
            if ($base !== $head) {
                throw new RoomWriteConflict('base_moved');
            }
            $content = $this->codec->decodeStored($document->content, $document->schemaVersion);
            $marker = new WorkbookMarker($document->generation, $document->stateVersion, $content->contentHash());
            try {
                $effective = $this->rebase($db, $document, $command, $marker, $head);
            } catch (WorkbookProblem $problem) {
                $this->reject($db, $scope, $id, $command, $marker, $problem);

                return ['rejection' => $problem];
            }

            return ['content' => $content, 'marker' => $marker, 'command' => $effective];
        });
        if (isset($prepared['replay'])) {
            return $prepared['replay'];
        }
        if (isset($prepared['rejection'])) {
            throw $prepared['rejection'];
        }
        $marker = $prepared['marker'];
        $effective = $prepared['command'];
        $receiptId = (string) Str::uuid7();
        $workbook = $this->codec->snapshot($prepared['content']);
        try {
            [$projection, $native, $runtime] = $this->candidate->apply($context, $prepared['content'], $workbook, $marker, $effective, $id);
        } catch (WorkbookProblem $problem) {
            if ($problem->status >= 500) {
                throw $problem;
            }
            $replay = $this->database->transaction(function (Connection $db) use ($context, $node, $owner, $fence, $base, $command, $call, $id, $marker, $problem): ?array {
                $document = $this->lockWritable($context, $node, $call);
                $this->assertGeneration($document, $command);
                $head = $this->journal->assertOwner($document, $owner, $fence);
                $scope = $this->scope($context, $document, $command);
                $replay = $this->receipt($db, $scope, $command);
                if ($replay !== null) {
                    return $replay;
                }
                if ($head !== $base || $document->stateVersion !== $marker->position) {
                    throw new RoomWriteConflict('base_moved');
                }
                $this->reject($db, $scope, $id, $command, $marker, $problem);

                return null;
            });

            return $replay ?? throw $problem;
        }
        $snapshot = $native->value();
        $seq = $base + 1;
        $delta = self::delta($workbook, $snapshot, $effective->commands);
        $checkpointIntervalRaw = config('vaulter-sheets.realtime.checkpoint_interval', 20);
        $checkpointInterval = is_int($checkpointIntervalRaw) && $checkpointIntervalRaw > 0 ? $checkpointIntervalRaw : 20;
        $checkpoint = ($seq % $checkpointInterval === 0)
            ? CanonicalJson::encode((object) ['workbook' => $snapshot, 'update_id' => $id, 'seq' => $seq])
            : CanonicalJson::encode((object) ['kind' => 'snapshot_ref', 'seq' => $seq, 'update_id' => $id, 'sha256' => $native->contentHash()]);
        $payload = CanonicalJson::encode((object) [
            'v' => 1, 'update_id' => $id, 'seq' => $seq, 'commands' => $effective->commands, 'delta' => $delta,
        ]);
        $update = new UpdateEnvelope($command->generation, $id, $payload, hash('sha256', $payload));
        $axisChanges = self::axisChanges($effective->commands);
        $insertions = array_values(array_filter($effective->commands, static fn (stdClass $item): bool => $item->kind === 'insert_row_before'));
        $structuralSheets = self::structuralSheets($effective->commands);

        $result = $this->database->transaction(function (Connection $db) use ($context, $node, $owner, $fence, $base, $command, $call, $id, $receiptId, $marker, $runtime, $native, $projection, $checkpoint, $update, $insertions, $axisChanges, $structuralSheets): array {
            $document = $this->lockWritable($context, $node, $call);
            $this->assertGeneration($document, $command);
            $head = $this->journal->assertOwner($document, $owner, $fence);
            $scope = $this->scope($context, $document, $command);
            $replay = $this->receipt($db, $scope, $command);
            if ($replay !== null) {
                return $replay;
            }
            if ($head !== $base || $document->stateVersion !== $marker->position) {
                throw new RoomWriteConflict('base_moved');
            }
            $seq = $base + 1;
            $position = $this->journal->append($document, $owner, $fence, $base, $update, new CheckpointPublication(
                $document->binding ?? throw new WorkbookProblem('room_unavailable', 503), $marker->position, $seq,
                $checkpoint, [], $context->actor->ref(), preparedContent: $projection,
            ));
            $next = new WorkbookMarker($document->generation, $position, $native->contentHash());
            $evidence = [
                'state' => 'committed', 'command_id' => $command->id, 'receipt_id' => $receiptId,
                'marker' => $next, 'etag' => $next->etag($node), 'seq' => $seq, 'insertions' => $insertions,
                'axis_changes' => $axisChanges,
                'structural_sheets' => $structuralSheets,
                'changed_ranges' => $runtime->changed_ranges ?? [], 'checks' => $runtime->checks ?? new stdClass,
            ];
            // Use the DB clock for the receipt windows, including after a lock wait.
            $now = WorkbookClock::nowLiteral($db);
            $this->commands($db)->insert($scope + [
                'id' => $id, 'generation' => $command->generation, 'fingerprint' => $command->fingerprint(),
                'base_position' => $marker->position, 'committed_position' => $position, 'state' => 'committed',
                'receipt_id' => $receiptId, 'finished_at' => $db->raw($now),
                'replay_until' => WorkbookClock::deadlineTimestamp($db, 'replay_seconds'),
                'evidence_until' => WorkbookClock::deadlineTimestamp($db, 'evidence_seconds'),
                'evidence' => json_encode($evidence, JSON_THROW_ON_ERROR),
            ]);
            $db->table($this->schema->table('sheets_realtime_links'))->insert([
                'document_id' => $document->documentId, 'generation' => $document->generation,
                'seq' => $seq, 'source_position' => $position, 'receipt_id' => $receiptId, 'fence' => $fence,
            ]);

            return $evidence;
        });

        return $result + ['update' => (object) ['seq' => $seq, 'update_id' => $id, 'commands' => $effective->commands, 'delta' => $delta]];
    }

    private function lockWritable(DriveContext $context, string $node, ?CollaborationCall $call): LockedDocumentState
    {
        $document = $this->state->lock($node);
        if ($call !== null) {
            $this->rooms->check($context, $document, $call, write: true);
        } else {
            $this->rooms->assertJournal($document);
        }
        if (!$this->access->canEdit($context, $node)) {
            throw new WorkbookProblem('room_read_only', 403);
        }

        return $document;
    }

    private function assertGeneration(LockedDocumentState $document, WorkbookCommand $command): void
    {
        if ($document->generation !== $command->generation) {
            throw new WorkbookProblem('generation_changed', 409);
        }
    }

    private function rebase(Connection $db, LockedDocumentState $document, WorkbookCommand $command, WorkbookMarker $marker, int $head): WorkbookCommand
    {
        if ($command->policy === 'revalidate_by_id' || $command->ifMatch === $marker->etag($document->nodeId)) {
            return $command;
        }
        if ($command->policy !== 'rebase_cells') {
            throw new WorkbookProblem('version_conflict', 409);
        }
        $cursor = StrongEtag::parsePosition($command->ifMatch, $document->nodeId, $marker->generation);
        if ($cursor === null || $cursor >= $marker->position) {
            throw new WorkbookProblem('version_conflict', 409);
        }
        $items = array_map(static fn (stdClass $item): stdClass => clone $item, $command->commands);
        // A position is a Documents version, not a journal sequence. Join via
        // the committed receipt and verify both orders before shifting a cell.
        $distance = $marker->position - $cursor;
        if ($distance > 64 || $distance > $head) {
            throw new WorkbookProblem('version_conflict', 409, ['reason' => 'history_unavailable']);
        }
        $seq = $head - $distance;
        $history = $db->table($this->schema->table('sheets_commands').' as cmd')
            ->join($this->schema->table('sheets_realtime_links').' as link', 'link.receipt_id', '=', 'cmd.receipt_id')
            ->join($this->schema->table('collaboration_updates').' as journal', 'journal.seq', '=', 'link.seq')
            ->where('cmd.document_id', $document->documentId)->where('cmd.generation', $document->generation)
            ->where('link.document_id', $document->documentId)->where('link.generation', $document->generation)
            ->where('journal.document_id', Identity::key($document->documentId))->where('journal.generation', $document->generation)
            ->whereColumn('link.source_position', 'cmd.committed_position')
            ->where('cmd.state', 'committed')->whereBetween('cmd.committed_position', [$cursor + 1, $marker->position])
            ->orderBy('cmd.committed_position')->select([
                'cmd.id', 'cmd.receipt_id', 'cmd.evidence', 'cmd.base_position', 'cmd.committed_position',
                'journal.seq', 'journal.update_id', 'journal.payload', 'journal.payload_raw', 'journal.sha256',
            ])->cursor();
        foreach ($history as $row) {
            try {
                $ordered = self::orderedHistory($row, $cursor, ++$seq, $marker->generation);
            } catch (WireException) {
                throw new WorkbookProblem('version_conflict', 409, ['reason' => 'history_unavailable']);
            }
            foreach ($ordered as $change) {
                if (in_array($change->kind, ['delete_sheet', 'add_sheet', 'sort_table'], true)) {
                    foreach ($items as $item) {
                        if ($item->sheet_id === $change->sheet_id || $item->kind === 'set_formula') {
                            throw new WorkbookProblem('version_conflict', 409, ['reason' => 'target_changed']);
                        }
                    }
                }
            }
            foreach (self::axisChanges($ordered) as $change) {
                $this->shiftAxis($items, $change);
            }
            $cursor++;
        }
        if ($cursor !== $marker->position) {
            throw new WorkbookProblem('version_conflict', 409);
        }

        return new WorkbookCommand($command->id, $command->policy, $command->generation, $marker->etag($document->nodeId), $items);
    }

    /**
     * Collect sheet ids touched by any structural mutation (axis shifts, sheet ops, table sorts).
     *
     * @param  array<mixed> $commands
     * @return list<string>
     */
    private static function structuralSheets(array $commands): array
    {
        $sheets = [];
        foreach ($commands as $command) {
            if ($command instanceof stdClass
                && in_array($command->kind ?? null, [
                    'insert_row_before', 'delete_row', 'insert_column_before', 'delete_column',
                    'add_sheet', 'rename_sheet', 'delete_sheet', 'sort_table',
                ], true)
                && is_string($command->sheet_id ?? null)) {
                $sheets[] = $command->sheet_id;
            }
        }

        return array_values(array_unique($sheets));
    }

    /** @param array<mixed> $commands
     * @return list<stdClass>
     */
    private static function axisChanges(array $commands): array
    {
        return array_values(array_filter($commands, static fn (mixed $command): bool => $command instanceof stdClass
            && in_array($command->kind ?? null, ['insert_row_before', 'delete_row', 'insert_column_before', 'delete_column'], true)));
    }

    /** @return list<stdClass> */
    private static function orderedHistory(stdClass $row, int $base, int $seq, int $generation): array
    {
        $evidence = is_string($row->evidence ?? null) ? StrictJson::decode($row->evidence) : null;
        $marker = $evidence instanceof stdClass ? ($evidence->marker ?? null) : null;
        if (!$evidence instanceof stdClass || $row->update_id !== $row->id || ($evidence->receipt_id ?? null) !== $row->receipt_id
            || !$marker instanceof stdClass || ($marker->position ?? null) !== $base + 1 || ($marker->generation ?? null) !== $generation
            || ($evidence->seq ?? null) !== $seq || self::string($row->seq) !== (string) $seq
            || self::string($row->base_position) !== (string) $base || self::string($row->committed_position) !== (string) ($base + 1)) {
            throw new WorkbookProblem('version_conflict', 409, ['reason' => 'history_unavailable']);
        }
        $bytes = is_resource($row->payload) ? stream_get_contents($row->payload) : $row->payload;
        if (is_string($bytes) && !in_array($row->payload_raw ?? false, [true, 1, '1', 't'], true)) {
            $bytes = base64_decode($bytes, true);
        }
        if (!is_string($bytes) || hash('sha256', $bytes) !== $row->sha256) {
            throw new WorkbookProblem('version_conflict', 409, ['reason' => 'history_unavailable']);
        }
        $payload = StrictJson::decode($bytes);
        if (!$payload instanceof stdClass || ($payload->update_id ?? null) !== $row->id || ($payload->seq ?? null) !== $seq
            || !is_array($payload->commands ?? null) || !array_is_list($payload->commands) || $payload->commands === []) {
            throw new WorkbookProblem('version_conflict', 409, ['reason' => 'history_unavailable']);
        }
        foreach ($payload->commands as $item) {
            if (!$item instanceof stdClass || !is_string($item->kind ?? null) || !is_string($item->sheet_id ?? null)) {
                throw new WorkbookProblem('version_conflict', 409, ['reason' => 'history_unavailable']);
            }
        }
        $changes = self::axisChanges($payload->commands);
        $insertions = array_values(array_filter($changes, static fn (stdClass $item): bool => $item->kind === 'insert_row_before'));
        // Legacy receipts prove only row insertions. The journal supplies the other operations.
        if (CanonicalJson::encode($evidence->insertions ?? null) !== CanonicalJson::encode($insertions)
            || (property_exists($evidence, 'axis_changes') && CanonicalJson::encode($evidence->axis_changes) !== CanonicalJson::encode($changes))) {
            throw new WorkbookProblem('version_conflict', 409, ['reason' => 'history_mismatch']);
        }

        return $payload->commands;
    }

    /** @param list<stdClass> $items */
    private function shiftAxis(array $items, mixed $change): void
    {
        $kind = $change instanceof stdClass ? ($change->kind ?? null) : null;
        $axis = match ($kind) {
            'insert_row_before', 'delete_row' => 'row',
            'insert_column_before', 'delete_column' => 'column',
            default => throw new WorkbookProblem('version_conflict', 409),
        };
        $at = $change->{$axis} ?? null;
        $count = $change->count ?? null;
        if (!is_int($at) || $at < 1 || !is_int($count) || $count < 1 || !is_string($change->sheet_id ?? null)) {
            throw new WorkbookProblem('version_conflict', 409);
        }
        $delete = $kind === 'delete_row' || $kind === 'delete_column';
        foreach ($items as $item) {
            // A formula can reference the affected sheet even when the destination is elsewhere.
            if ($item->kind === 'set_formula') {
                throw new WorkbookProblem('version_conflict', 409, ['reason' => 'formula_rebase']);
            }
            if ($item->sheet_id !== $change->sheet_id) {
                continue;
            }
            if ($item->kind === 'set_freeze') {
                if ($item->{$axis.'_count'} >= $at) {
                    throw new WorkbookProblem('version_conflict', 409);
                }

                continue;
            }
            $range = in_array($item->kind, ['set_format', 'merge_cells', 'unmerge_cells'], true);
            $startKey = $range ? 'start_'.$axis : $axis;
            $start = $item->{$startKey};
            $end = $range ? $item->{'end_'.$axis} : $start;
            if (!is_int($start) || !is_int($end)) {
                throw new WorkbookProblem('version_conflict', 409);
            }
            if ($item->kind === 'set_values' && is_array($item->values) && is_array($item->values[0] ?? null)) {
                $end += count($axis === 'row' ? $item->values : $item->values[0]) - 1;
            }
            if ($at > $end) {
                continue;
            }
            if ($at > $start || ($delete && $start < $at + $count)) {
                throw new WorkbookProblem('version_conflict', 409, ['reason' => 'split_range']);
            }
            $offset = $delete ? -$count : $count;
            $item->{$startKey} = $start + $offset;
            if ($range) {
                $item->{'end_'.$axis} = $end + $offset;
            }
        }
    }

    /** @return array{tenant_id: int|string, project_scope: string, subject_type: string, subject_id: int|string, document_id: string, command_id: string} */
    private function scope(DriveContext $context, LockedDocumentState $document, WorkbookCommand $command): array
    {
        $actor = $context->actor->ref();

        return [
            'tenant_id' => HostKeyIdentity::column($context->operation->tenant->id),
            'project_scope' => $context->operation->scope->kind.':'.$context->operation->scope->id,
            'subject_type' => $actor->type ?? 'user', 'subject_id' => HostKeyIdentity::column($actor->id),
            'document_id' => $document->documentId, 'command_id' => $command->id,
        ];
    }

    /** @param array<string,int|string> $scope */
    private function reject(Connection $db, array $scope, string $id, WorkbookCommand $command, WorkbookMarker $marker, WorkbookProblem $problem): void
    {
        $this->commands($db)->insert($scope + [
            'id' => $id, 'generation' => $command->generation, 'fingerprint' => $command->fingerprint(),
            'base_position' => $marker->position, 'state' => 'rejected', 'error_code' => $problem->problem,
            'intent' => json_encode(['rejection' => ['code' => $problem->problem, 'status' => $problem->status, 'detail' => $problem->detail]], JSON_THROW_ON_ERROR),
            'finished_at' => $db->raw(WorkbookClock::nowLiteral($db)), 'replay_until' => WorkbookClock::deadlineTimestamp($db, 'replay_seconds'),
        ]);
    }

    /** @param array<string,int|string> $scope
     * @return array<string, mixed>|null
     */
    private function receipt(Connection $db, array $scope, WorkbookCommand $command): ?array
    {
        $row = $this->commands($db)->where($scope)->first();
        if (!$row instanceof stdClass) {
            return null;
        }
        if (!hash_equals(self::string($row->fingerprint ?? null), $command->fingerprint())) {
            throw new WorkbookProblem('idempotency_conflict', 409);
        }
        $now = WorkbookClock::nowLiteral($db);
        if (($row->state ?? null) === 'expired' || !$this->commands($db)->where($scope)->where('replay_until', '>', $db->raw($now))->exists()) {
            throw new WorkbookProblem('idempotency_window_expired', 410);
        }
        if (($row->state ?? null) === 'rejected' && is_string($row->intent ?? null)) {
            $stored = StrictJson::decode($row->intent);
            $rejection = $stored instanceof stdClass ? ($stored->rejection ?? null) : null;
            if ($rejection instanceof stdClass && is_string($rejection->code ?? null) && is_int($rejection->status ?? null)) {
                $detail = [];
                foreach ((array) ($rejection->detail ?? []) as $key => $value) {
                    $detail[(string) $key] = $value;
                }
                throw new WorkbookProblem($rejection->code, $rejection->status, $detail);
            }
        }
        if (($row->state ?? null) !== 'committed' || !is_string($row->evidence ?? null)) {
            throw new WorkbookProblem('version_conflict', 409);
        }
        $receipt = json_decode($row->evidence, true, 256, JSON_THROW_ON_ERROR);
        if (!is_array($receipt)) {
            throw new WorkbookProblem('room_unavailable', 503);
        }
        if (!$this->commands($db)->where($scope)->where('evidence_until', '>', $db->raw($now))->exists()) {
            unset($receipt['checks']);
        }

        /** @var array<string,mixed> $receipt */
        return $receipt;
    }

    private function commands(Connection $db): Builder
    {
        return $db->table($this->schema->table('sheets_commands'));
    }

    private static function string(mixed $value): string
    {
        return is_string($value) || is_int($value) ? (string) $value : '';
    }

    /**
     * @param list<stdClass> $commands
     */
    private static function delta(stdClass $before, stdClass $after, array $commands): stdClass
    {
        $delta = new stdClass;
        if (CanonicalJson::encode($before->tables ?? []) !== CanonicalJson::encode($after->tables ?? [])) {
            $delta->tables = $after->tables ?? [];
        }
        $beforeNative = ($before->native ?? null) instanceof stdClass ? $before->native : new stdClass;
        $afterNative = ($after->native ?? null) instanceof stdClass ? $after->native : new stdClass;
        if (CanonicalJson::encode($beforeNative->sheetOrder ?? []) !== CanonicalJson::encode($afterNative->sheetOrder ?? [])) {
            $delta->sheet_order = $afterNative->sheetOrder ?? [];
        }
        if (CanonicalJson::encode($beforeNative->resources ?? []) !== CanonicalJson::encode($afterNative->resources ?? [])) {
            $delta->resources = $afterNative->resources ?? [];
        }
        $beforeStyles = ($beforeNative->styles ?? null) instanceof stdClass ? get_object_vars($beforeNative->styles) : [];
        $afterStyles = ($afterNative->styles ?? null) instanceof stdClass ? get_object_vars($afterNative->styles) : [];
        $changedStyles = new stdClass;
        foreach ($afterStyles as $key => $style) {
            $k = (string) $key;
            if (!array_key_exists($k, $beforeStyles) || CanonicalJson::encode($beforeStyles[$k]) !== CanonicalJson::encode($style)) {
                $changedStyles->{$k} = $style;
            }
        }
        if (get_object_vars($changedStyles) !== []) {
            $delta->styles = $changedStyles;
        }
        $removedStyles = array_values(array_map(strval(...), array_diff(array_keys($beforeStyles), array_keys($afterStyles))));
        if ($removedStyles !== []) {
            $delta->removed_styles = $removedStyles;
        }

        $beforeSheets = ($beforeNative->sheets ?? null) instanceof stdClass ? get_object_vars($beforeNative->sheets) : [];
        $afterSheets = ($afterNative->sheets ?? null) instanceof stdClass ? get_object_vars($afterNative->sheets) : [];
        $sheetsDelta = new stdClass;
        foreach ($afterSheets as $sheetId => $afterSheet) {
            if (!$afterSheet instanceof stdClass) {
                continue;
            }
            $sid = (string) $sheetId;
            $beforeSheet = ($beforeSheets[$sid] ?? null) instanceof stdClass ? $beforeSheets[$sid] : null;
            if ($beforeSheet === null) {
                $sheetsDelta->{$sid} = (object) ['full_sheet' => $afterSheet];

                continue;
            }
            $sDelta = new stdClass;
            foreach (['name' => 'name', 'rowCount' => 'row_count', 'columnCount' => 'column_count', 'rowData' => 'row_data', 'columnData' => 'column_data', 'mergeData' => 'merge_data'] as $prop => $wireKey) {
                $bVal = $beforeSheet->{$prop} ?? null;
                $aVal = $afterSheet->{$prop} ?? null;
                if (CanonicalJson::encode($bVal) !== CanonicalJson::encode($aVal)) {
                    $sDelta->{$wireKey} = $aVal;
                }
            }
            $beforeCells = self::shiftCells(($beforeSheet->cellData ?? null) instanceof stdClass ? $beforeSheet->cellData : new stdClass, $sid, $commands);
            $afterCells = ($afterSheet->cellData ?? null) instanceof stdClass ? get_object_vars($afterSheet->cellData) : [];
            $cellsPatch = new stdClass;
            foreach ($afterCells as $rKey => $afterRow) {
                if (!$afterRow instanceof stdClass) {
                    continue;
                }
                $rk = (string) $rKey;
                $beforeRow = $beforeCells[$rk] ?? [];
                $rowPatch = new stdClass;
                foreach (get_object_vars($afterRow) as $cKey => $afterCell) {
                    $ck = (string) $cKey;
                    if (!array_key_exists($ck, $beforeRow) || CanonicalJson::encode($beforeRow[$ck]) !== CanonicalJson::encode($afterCell)) {
                        $rowPatch->{$ck} = $afterCell;
                    }
                }
                foreach ($beforeRow as $ck => $_) {
                    $ckStr = (string) $ck;
                    if (!property_exists($afterRow, $ckStr)) {
                        $rowPatch->{$ckStr} = null;
                    }
                }
                if (get_object_vars($rowPatch) !== []) {
                    $cellsPatch->{$rk} = $rowPatch;
                }
            }
            foreach ($beforeCells as $rk => $beforeRow) {
                if (!array_key_exists($rk, $afterCells) && $beforeRow !== []) {
                    $rowPatch = new stdClass;
                    foreach ($beforeRow as $ck => $_) {
                        $rowPatch->{$ck} = null;
                    }
                    $cellsPatch->{$rk} = $rowPatch;
                }
            }
            if (get_object_vars($cellsPatch) !== []) {
                $sDelta->cells = $cellsPatch;
            }
            if (get_object_vars($sDelta) !== []) {
                $sheetsDelta->{$sid} = $sDelta;
            }
        }
        if (get_object_vars($sheetsDelta) !== []) {
            $delta->sheets = $sheetsDelta;
        }

        return $delta;
    }

    /**
     * @param  list<stdClass>                              $commands
     * @return array<int|string, array<int|string, mixed>>
     */
    private static function shiftCells(stdClass $cellData, string $sheetId, array $commands): array
    {
        // PHP stores numeric string keys ("0", "12") as integers.
        /** @var array<int|string, array<int|string, mixed>> $rows */
        $rows = [];
        foreach (get_object_vars($cellData) as $rKey => $rowObj) {
            if ($rowObj instanceof stdClass) {
                $cols = [];
                foreach (get_object_vars($rowObj) as $cKey => $cell) {
                    $cols[(string) $cKey] = $cell;
                }
                $rows[(string) $rKey] = $cols;
            }
        }
        foreach ($commands as $cmd) {
            if (($cmd->kind ?? null) !== 'insert_row_before' || ($cmd->sheet_id ?? null) !== $sheetId
                || !is_int($cmd->row ?? null) || !is_int($cmd->count ?? null)) {
                continue;
            }
            $start = $cmd->row - 1;
            $count = $cmd->count;
            $shifted = [];
            foreach ($rows as $rk => $cols) {
                $idx = (int) $rk;
                $shifted[(string) ($idx >= $start ? $idx + $count : $idx)] = $cols;
            }
            $rows = $shifted;
        }

        return $rows;
    }
}
