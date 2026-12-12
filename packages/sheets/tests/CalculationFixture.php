<?php

declare(strict_types=1);

namespace Vaulter\Sheets\Tests;

final class CalculationFixture
{
    /** @return array<string, mixed> */
    public static function load(): array
    {
        $dir = dirname(__DIR__, 2).'/runtime/tests/fixtures/';
        $case = json_decode(file_get_contents($dir.'calculation-contract.json'), true, flags: JSON_THROW_ON_ERROR);
        $request = json_decode(file_get_contents($dir.'apply-request.json'), true, flags: JSON_THROW_ON_ERROR);
        $book = $request['workbook'];
        $book['native']['sheets']['summary']['cellData'][1][1]['v'] = $case['stale_summary'];
        $book['native']['sheets']['detail']['cellData'][4] = $case['row5'];
        $book['tables'] = [$case['table']];

        return [...$case, 'book' => $book, 'price' => $request['commands'][0]];
    }
}
