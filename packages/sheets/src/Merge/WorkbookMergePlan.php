<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Merge;

/**
 * Immutable value object representing the outcome of an MG04 workbook merge plan.
 * Matches the wire/portable planner schema (`decision`, `reason`, `candidate`, `conflicts`, `losses`, `review`).
 */
final readonly class WorkbookMergePlan
{
    /**
     * @param 'merge'|'noop'|'conflict'|'copy'|'blocked'           $decision
     * @param list<array{code: string, location: string}>          $conflicts
     * @param list<string>                                         $losses
     * @param list<string>                                         $review
     * @param list<string>                                         $dependencies
     * @param array<string, mixed>|null                            $candidate
     */
    public function __construct(
        public string $decision,
        public ?string $reason = null,
        public ?array $candidate = null,
        public array $conflicts = [],
        public array $losses = [],
        public array $review = [],
        public array $dependencies = [],
        public ?string $receiptRevision = null,
    ) {}

    public function canCommit(): bool
    {
        return $this->decision === 'merge' && $this->candidate !== null && $this->conflicts === [];
    }

    public function isNoop(): bool
    {
        return $this->decision === 'noop';
    }

    public function httpStatus(): int
    {
        return match ($this->decision) {
            'merge', 'noop', 'copy' => 200,
            'conflict' => match ($this->conflicts[0]['code'] ?? '') {
                'remote_changed' => 412,
                'generation_changed' => 409,
                default => 409,
            },
            'blocked' => match ($this->reason) {
                'access_revoked', 'target_protected' => 403,
                'owner_mode_changed', 'idempotency_conflict' => 409,
                default => 422,
            },
            default => 422,
        };
    }

    /**
     * @param array<string, mixed> $payload
     */
    public static function fromArray(array $payload): self
    {
        $conflicts = [];
        foreach ((array) ($payload['conflicts'] ?? []) as $conflict) {
            if (is_array($conflict) && isset($conflict['code'], $conflict['location'])) {
                $conflicts[] = [
                    'code' => (string) $conflict['code'],
                    'location' => (string) $conflict['location'],
                ];
            }
        }

        return new self(
            decision: (string) ($payload['decision'] ?? 'blocked'),
            reason: isset($payload['reason']) ? (string) $payload['reason'] : null,
            candidate: isset($payload['candidate']) && is_array($payload['candidate']) ? $payload['candidate'] : null,
            conflicts: $conflicts,
            losses: array_values(array_map('strval', (array) ($payload['losses'] ?? []))),
            review: array_values(array_map('strval', (array) ($payload['review'] ?? []))),
            dependencies: array_values(array_map('strval', (array) ($payload['dependencies'] ?? []))),
            receiptRevision: isset($payload['receiptRevision']) ? (string) $payload['receiptRevision'] : null,
        );
    }

    /** @return array<string, mixed> */
    public function toArray(): array
    {
        $out = [
            'decision' => $this->decision,
            'conflicts' => $this->conflicts,
            'losses' => $this->losses,
        ];
        if ($this->reason !== null) {
            $out['reason'] = $this->reason;
        }
        if ($this->candidate !== null) {
            $out['candidate'] = $this->candidate;
        }
        if ($this->review !== []) {
            $out['review'] = $this->review;
        }
        if ($this->dependencies !== []) {
            $out['dependencies'] = $this->dependencies;
        }
        if ($this->receiptRevision !== null) {
            $out['receiptRevision'] = $this->receiptRevision;
        }

        return $out;
    }
}
