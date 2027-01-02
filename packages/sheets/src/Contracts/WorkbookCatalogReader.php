<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Contracts;

use Illuminate\Contracts\Auth\Access\Authorizable;
use Packman\Attributes\Api;
use Vaulter\Sheets\Data\WorkbookMarker;

/**
 * @phpstan-type CatalogMetadata array{
 *     marker: WorkbookMarker,
 *     sheets: array<array-key, string>,
 *     tables: array<array-key, array{sheet_id: string, columns: array<array-key, string>}>
 * }
 */
#[Api]
interface WorkbookCatalogReader
{
    /**
     * Group up to 50 node IDs by drive ID in the current tenant. Results are keyed by
     * node ID and omit inaccessible workbooks and those without a current projection.
     * Sheets map sheet IDs to names. Each table ID maps to its sheet ID and a map
     * of column IDs to displayed headers (falling back to the column ID).
     * Names and headers are limited to 255 characters. The reader raises
     * limit_exceeded above 10,000 projected metadata rows.
     *
     * @param  array<array-key, list<string>>    $nodesByDrive
     * @return array<array-key, CatalogMetadata>
     */
    public function catalogMany(Authorizable $actor, array $nodesByDrive): array;
}
