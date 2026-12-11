<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Http;

use Closure;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use stdClass;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Http\Support\NodeRequestContext;
use Vaulter\Drive\Operations\DriveContext;
use Vaulter\Drive\Vaulter;
use Vaulter\Sheets\Contracts\WorkbookProvisioner;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Runtime\StrictJson;
use Vaulter\Sheets\Runtime\WireException;

final readonly class WorkbookProvisionController
{
    public function __construct(
        private NodeRequestContext $contexts,
        private Vaulter $vaulter,
        private WorkbookProvisioner $provisioner,
    ) {}

    public function fromImport(Request $request, string $drive): JsonResponse
    {
        return $this->respond(function () use ($request, $drive): JsonResponse {
            $target = $this->resolveDriveContext($request, $drive);
            $body = $this->decodeBody($request);

            $requestKey = $this->resolveRequestKey($request, $body);
            $name = $body->name ?? null;
            $parentRaw = property_exists($body, 'parent_id') ? $body->parent_id : null;
            $format = $body->format ?? null;
            $source = $body->source ?? null;
            $optionsRaw = property_exists($body, 'options') ? $body->options : new stdClass;

            if (!is_string($name)
                || !is_string($format)
                || !$source instanceof stdClass
                || !$optionsRaw instanceof stdClass) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            $parentId = $this->optionalScalarId($parentRaw);
            $sourceNodeId = $this->requiredScalarId($source->node_id ?? null);
            $sourceRevisionId = $this->optionalScalarId(property_exists($source, 'revision_id') ? $source->revision_id : null);

            /** @var array<string, mixed> $options */
            $options = json_decode(json_encode($optionsRaw, JSON_THROW_ON_ERROR), true, 256, JSON_THROW_ON_ERROR);

            $sourceContext = $this->contexts->resolve($request, $sourceNodeId);
            $outcome = $this->provisioner->createFromImport(
                target: $target,
                requestKey: $requestKey,
                name: $name,
                parentId: $parentId,
                format: $format,
                sourceNodeId: $sourceNodeId,
                sourceRevisionId: $sourceRevisionId,
                options: $options,
                sourceContext: $sourceContext,
            );

            return $this->createdOrReplay($outcome);
        });
    }

    public function fromTemplate(Request $request, string $drive): JsonResponse
    {
        return $this->respond(function () use ($request, $drive): JsonResponse {
            $target = $this->resolveDriveContext($request, $drive);
            $body = $this->decodeBody($request);

            $requestKey = $this->resolveRequestKey($request, $body);
            $name = $body->name ?? null;
            $parentRaw = property_exists($body, 'parent_id') ? $body->parent_id : null;
            if (!is_string($name)) {
                throw new WorkbookProblem('invalid_command', 422);
            }
            $parentId = $this->optionalScalarId($parentRaw);

            $templateNodeRaw = $body->template_node_id ?? ($body->source instanceof stdClass ? ($body->source->node_id ?? null) : null);
            $templateRevisionRaw = property_exists($body, 'template_revision_id')
                ? $body->template_revision_id
                : (($body->source ?? null) instanceof stdClass && property_exists($body->source, 'revision_id')
                    ? $body->source->revision_id
                    : null);

            $templateNodeId = $this->requiredScalarId($templateNodeRaw);
            $templateRevisionId = $this->optionalScalarId($templateRevisionRaw);

            $sourceContext = $this->contexts->resolve($request, $templateNodeId);
            $outcome = $this->provisioner->createFromTemplate(
                target: $target,
                requestKey: $requestKey,
                name: $name,
                parentId: $parentId,
                templateNodeId: $templateNodeId,
                templateRevisionId: $templateRevisionId,
                sourceContext: $sourceContext,
            );

            return $this->createdOrReplay($outcome);
        });
    }

    private function resolveDriveContext(Request $request, string $drive): DriveContext
    {
        $handle = $this->vaulter->findDriveById($drive);
        if ($handle === null) {
            throw new WorkbookProblem('resource_unavailable', 404);
        }
        $rootId = $handle->model()->root_node_id;
        if ((!is_string($rootId) && !is_int($rootId)) || (string) $rootId === '') {
            throw new WorkbookProblem('resource_unavailable', 404);
        }

        return $this->contexts->resolve($request, (string) $rootId);
    }

    private function decodeBody(Request $request): stdClass
    {
        $bytes = $request->getContent();
        if (strlen($bytes) > 256 * 1024) {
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

        return $body;
    }

    private function resolveRequestKey(Request $request, stdClass $body): string
    {
        $key = $body->request_key ?? $request->header('Idempotency-Key');
        if (!is_string($key) || $key === '') {
            throw new WorkbookProblem('invalid_command', 422);
        }

        return $key;
    }

    private function requiredScalarId(mixed $value): string
    {
        if ((!is_string($value) && !is_int($value)) || (string) $value === '') {
            throw new WorkbookProblem('invalid_command', 422);
        }

        return (string) $value;
    }

    private function optionalScalarId(mixed $value): ?string
    {
        if ($value === null) {
            return null;
        }
        if (!is_string($value) && !is_int($value)) {
            throw new WorkbookProblem('invalid_command', 422);
        }
        $str = (string) $value;

        return $str === '' ? null : $str;
    }

    /** @param array<string, mixed> $outcome */
    private function createdOrReplay(array $outcome): JsonResponse
    {
        $status = ($outcome['created'] ?? false) === true ? 201 : 200;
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
