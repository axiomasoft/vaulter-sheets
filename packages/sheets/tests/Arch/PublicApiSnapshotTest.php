<?php

declare(strict_types=1);

use Packman\DevTools\Gates\Runner\PackmanManifestReader;
use Packman\DevTools\Scanners\Surface\PhpApiDocument;
use Packman\DevTools\Scanners\Surface\SurfaceScanner;

it('matches the Packman PHP API and SPI snapshot', function (): void {
    $root = dirname(__DIR__, 4);
    $package = new PackmanManifestReader()->read($root)->findPackageByName('axiomasoft/vaulter-sheets')
        ?? throw new RuntimeException('Sheets is missing from packman.json');
    $directory = $root.'/'.$package->path;
    $report = new SurfaceScanner()->scanPackage($package->name, $directory.'/src');

    // Implementation classes outside Contracts are not all classified yet.
    $errors = [];
    foreach ($report->diagnostics as $diagnostic) {
        if ($diagnostic->code !== 'surface.missing_attribute' || str_starts_with($diagnostic->symbol, $package->normalizedNamespace().'Contracts\\')) {
            $errors[] = $diagnostic->format();
        }
    }

    expect($errors)->toBeEmpty()
        ->and($report->symbols)->not->toBeEmpty();

    $manifest = PhpApiDocument::encode($report);
    $snapshot = $directory.'/resources/contracts/php-api.json';
    if (getenv('UPDATE_SNAPSHOT') === '1') {
        if (!is_dir(dirname($snapshot))) {
            mkdir(dirname($snapshot), 0o755, true);
        }

        file_put_contents($snapshot, $manifest);
    }

    expect(is_file($snapshot))->toBeTrue()
        ->and($manifest)->toBe(file_get_contents($snapshot), 'Review API/SPI changes before regenerating with UPDATE_SNAPSHOT=1.');
});
