<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Http;

use Closure;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use stdClass;
use Symfony\Component\HttpFoundation\HeaderUtils;
use Vaulter\Documents\Exceptions\DocumentRevisionNotFoundException;
use Vaulter\Drive\Enums\Access\Ability;
use Vaulter\Drive\Exceptions\Access\PermissionDeniedException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Exceptions\Nodes\StorageNotFoundException;
use Vaulter\Drive\Exceptions\Profiles\ProfileRestrictionException;
use Vaulter\Drive\Http\Support\NodeRequestContext;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Operations\NodeEditAccess;
use Vaulter\Drive\Vaulter;
use Vaulter\Sheets\Contracts\WorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookSemanticReferenceReader;
use Vaulter\Sheets\Data\WorkbookCommand;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Queries\ReadWorkbookRange;
use Vaulter\Sheets\Runtime\StrictJson;
use Vaulter\Sheets\Runtime\WireException;

final readonly class WorkbookController
{
    public function __construct(
        private NodeRequestContext $contexts,
        private WorkbookOperations $workbooks,
        private ReadWorkbookRange $ranges,
        private WorkbookSemanticReferenceReader $semanticReferences,
        private NodeEditAccess $access,
        private Vaulter $vaulter,
    ) {}

    public function show(Request $request, string $node): JsonResponse
    {
        return $this->respond(function () use ($request, $node): JsonResponse {
            $data = $this->workbooks->catalog($this->contexts->resolve($request, $node), $node);
            $etag = is_string($data['etag'] ?? null) ? $data['etag'] : null;

            return response()->json(['data' => $data])->setEtag($etag);
        });
    }

    public function commit(Request $request, string $node): JsonResponse
    {
        return $this->respond(function () use ($request, $node): JsonResponse {
            $context = $this->contexts->resolve($request, $node);
            if (!$this->access->canEdit($context, $node)) {
                throw new WorkbookProblem('resource_unavailable', 404);
            }
            $bytes = $request->getContent();
            if (strlen($bytes) > 1024 * 1024) {
                throw new WorkbookProblem('limit_exceeded', 413);
            }
            try {
                $body = StrictJson::decode($bytes);
            } catch (WireException) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            if (!$body instanceof stdClass) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            $command = WorkbookCommand::fromWire($body, $request->header('If-Match'));

            return $this->outcome($this->workbooks->commit($context, $node, $command));
        });
    }

    public function status(Request $request, string $node, string $command): JsonResponse
    {
        return $this->respond(fn (): JsonResponse => $this->outcome(
            $this->workbooks->status($this->contexts->resolve($request, $node), $node, $command),
        ));
    }

    public function ranges(Request $request, string $node): JsonResponse
    {
        $response = $this->respond(function () use ($request, $node): JsonResponse {
            $sheet = $request->query('sheet_id');
            $range = $request->query('range');
            $fields = $request->query('fields');
            $revisionId = $request->query('revision_id');
            $limit = $request->query('limit', '10000');
            // Laravel trims query strings and maps empty strings to null. Validate the supplied enum as sent.
            $purpose = $request->query->has('purpose')
                ? (HeaderUtils::parseQuery($request->server->getString('QUERY_STRING'))['purpose'] ?? $request->query('purpose'))
                : 'preview';
            if (!is_string($sheet) || $sheet === '' || !is_string($range) || strlen($range) > 32 || strlen($sheet) > 255
                || ($request->query->has('revision_id') && (!is_string($revisionId) || $revisionId === '' || strlen($revisionId) > 255))
                || !is_string($limit) || !ctype_digit($limit) || (int) $limit < 1 || (int) $limit > 10_000
                || ($fields !== null && !is_string($fields))
                || ($purpose !== 'preview' && $purpose !== 'export')) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            $fields = $fields === null ? ['value', 'formula'] : explode(',', $fields);
            if (array_diff($fields, ['value', 'formula', 'literal', 'display_text', 'number_format', 'calc_error', 'calculated_position']) !== []) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            $exporting = $purpose === 'export';
            try {
                $context = $this->contexts->resolve($request, $node);
                $this->authorizeRange($context, $node, $exporting);
                $data = is_string($revisionId)
                    ? $this->semanticReferences->readRangeAtRevision($context, $node, $sheet, $range, (int) $limit, $fields, $revisionId)['ranges']
                    : $this->ranges->execute($context, $node, $sheet, $range, (int) $limit, $fields);
                $this->authorizeRange($this->contexts->resolve($request, $node), $node, $exporting);
            } catch (PermissionDeniedException|ProfileRestrictionException|StorageNotFoundException|DocumentRevisionNotFoundException) {
                throw new WorkbookProblem('resource_unavailable', 404);
            }

            return response()->json(['data' => $data], headers: ['Vaulter-Workbook-Purpose' => $purpose]);
        });
        $response->headers->set('Cache-Control', 'private, no-store');

        return $response;
    }

    public function references(Request $request, string $node): JsonResponse
    {
        $response = $this->respond(function () use ($request, $node): JsonResponse {
            $tableId = $request->query('table_id');
            $requiredSheet = $request->query('sheet_id');
            $rowsRaw = $request->query('rows');
            $columnsRaw = $request->query('columns');
            $fieldsRaw = $request->query('fields');
            $revisionId = $request->query('revision_id');
            $purpose = $request->query->has('purpose')
                ? (HeaderUtils::parseQuery($request->server->getString('QUERY_STRING'))['purpose'] ?? $request->query('purpose'))
                : 'preview';
            if (!is_string($tableId) || $tableId === '' || strlen($tableId) > 255
                || ($request->query->has('sheet_id') && (!is_string($requiredSheet) || $requiredSheet === '' || strlen($requiredSheet) > 255))
                || !is_string($rowsRaw) || $rowsRaw === ''
                || !is_string($columnsRaw) || $columnsRaw === ''
                || ($request->query->has('revision_id') && (!is_string($revisionId) || $revisionId === '' || strlen($revisionId) > 255))
                || ($fieldsRaw !== null && !is_string($fieldsRaw))
                || ($purpose !== 'preview' && $purpose !== 'export')) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            $rowIds = array_values(array_filter(explode(',', $rowsRaw), static fn (string $v): bool => $v !== ''));
            $columnIds = array_values(array_filter(explode(',', $columnsRaw), static fn (string $v): bool => $v !== ''));
            if ($rowIds === [] || $columnIds === [] || count($rowIds) > 255 || count($columnIds) > 255) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            $fields = $fieldsRaw === null ? ['value', 'display_text', 'number_format', 'formula'] : explode(',', $fieldsRaw);
            if (array_diff($fields, ['value', 'formula', 'literal', 'display_text', 'number_format', 'calc_error', 'calculated_position']) !== []) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            $exporting = $purpose === 'export';
            try {
                $context = $this->contexts->resolve($request, $node);
                $this->authorizeRange($context, $node, $exporting);
                $data = $this->semanticReferences->resolveReference(
                    context: $context,
                    node: $node,
                    tableId: $tableId,
                    rowIds: $rowIds,
                    columnIds: $columnIds,
                    revisionId: is_string($revisionId) ? $revisionId : null,
                    fields: $fields,
                );
                $this->authorizeRange($this->contexts->resolve($request, $node), $node, $exporting);
            } catch (PermissionDeniedException|ProfileRestrictionException|StorageNotFoundException|DocumentRevisionNotFoundException) {
                throw new WorkbookProblem('resource_unavailable', 404);
            }

            if (($data['status'] ?? null) === 'resolved' && is_string($requiredSheet) && ($data['sheet_id'] ?? null) !== $requiredSheet) {
                $data = [
                    'status' => 'stale', 'stale_reason' => 'sheet_changed',
                    'pinned' => $revisionId !== null, 'revision_id' => $revisionId,
                    'cells' => [], 'ranges' => [],
                ];
            }

            return response()->json(['data' => $data], headers: ['Vaulter-Workbook-Purpose' => $purpose]);
        });
        $response->headers->set('Cache-Control', 'private, no-store');

        return $response;
    }

    private function authorizeRange(DriveContext $context, string $node, bool $exporting): void
    {
        $actor = $context->actor->authorizable();
        if ($actor === null) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }

        $nodes = $this->vaulter->drive($context->drive)->actingAs($actor)->nodes();
        if (!$exporting) {
            $nodes->find($node);

            return;
        }

        $flags = $nodes->abilities($node)->flags;
        if (($flags[Ability::Download->value] ?? false) !== true) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }
    }

    /**
     * @param array<string, mixed> $outcome
     */
    private function outcome(array $outcome): JsonResponse
    {
        $error = is_array($outcome['error'] ?? null) ? $outcome['error'] : [];
        $errorStatus = is_int($error['status'] ?? null) ? $error['status'] : 500;
        $status = match ($outcome['state'] ?? null) {
            'rejected' => $errorStatus,
            'running' => 202,
            default => 200,
        };
        $response = response()->json(['data' => $outcome], $status);
        $etag = $outcome['etag'] ?? null;
        if (is_string($etag) && $etag !== '') {
            $response->setEtag($etag);
        }

        return $response;
    }

    /**
     * @param Closure(): JsonResponse $call
     */
    private function respond(Closure $call): JsonResponse
    {
        try {
            return $call();
        } catch (NodeNotFoundException) {
            return $this->problem(new WorkbookProblem('resource_unavailable', 404));
        } catch (WorkbookProblem $problem) {
            return $this->problem($problem);
        }
    }

    private function problem(WorkbookProblem $problem): JsonResponse
    {
        return response()->json([
            'type' => 'about:blank', 'title' => $problem->problem, 'code' => $problem->problem, 'status' => $problem->status,
            'detail' => $problem->detail,
        ], $problem->status, ['Content-Type' => 'application/problem+json']);
    }
}
