<?php

declare(strict_types=1);

use Illuminate\Config\Repository as ConfigRepository;
use Illuminate\Container\Container;
use Illuminate\Contracts\Config\Repository;
use Illuminate\Foundation\Application;
use Vaulter\Sheets\Contracts\WorkbookExchangeRuntime;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Data\WorkbookProblem;
use Vaulter\Sheets\Runtime\RuntimeWire;
use Vaulter\Sheets\SheetsBindings;
use Vaulter\Sheets\VaulterSheetsServiceProvider;

it('accepts a typed optional IronCalc comparison and rejects malformed diagnostics', function (): void {
    $sha = str_repeat('a', 64);
    $request = (object) ['request_id' => 'verify', 'operation' => 'recalculate', 'base' => (object) ['sha256' => $sha]];
    $report = [
        'engine' => '@ironcalc/nodejs', 'checked_formulas' => 1, 'matched' => 1, 'mismatched' => 0,
        'skipped_unsupported' => 0, 'discrepancies' => [],
    ];
    $frame = static fn (array $diagnostics): string => json_encode([
        'version' => 1, 'request_id' => 'verify', 'ok' => true, 'operation' => 'recalculate', 'base_sha256' => $sha,
        'candidate_sha256' => $sha, 'workbook' => new stdClass, 'changed_ranges' => [],
        'calculation' => ['state' => 'ready', 'source_sha256' => $sha],
        'checks' => ['cells' => [], 'resources_preserved' => [], 'ironcalc_verification' => $diagnostics],
    ], JSON_THROW_ON_ERROR)."\n";

    expect(RuntimeWire::response($frame($report), $request)->checks->ironcalc_verification->matched)->toBe(1);
    $report['matched'] = 'one';
    expect(fn (): stdClass => RuntimeWire::response($frame($report), $request))->toThrow(WorkbookProblem::class, 'runtime_failed');
});

it('preserves transient host WorkbookRuntime and WorkbookExchangeRuntime SPI bindings across provider and module registration', function (): void {
    $previous = Container::getInstance();

    try {
        $app = new Application(sys_get_temp_dir().'/vaulter-sheets-spi-'.bin2hex(random_bytes(4)));
        $config = new ConfigRepository([]);
        $app->instance('config', $config);
        $app->instance(Repository::class, $config);

        $app->bind(WorkbookRuntime::class, static fn (): WorkbookRuntime => new class implements WorkbookRuntime
        {
            public function exchange(stdClass $request): stdClass
            {
                return new stdClass;
            }
        });
        $app->bind(WorkbookExchangeRuntime::class, static fn (): WorkbookExchangeRuntime => new class implements WorkbookExchangeRuntime
        {
            public function exchange(stdClass $request): stdClass
            {
                return new stdClass;
            }
        });

        $preResolvedRuntime = $app->make(WorkbookRuntime::class);
        $preResolvedExchange = $app->make(WorkbookExchangeRuntime::class);

        $provider = new VaulterSheetsServiceProvider($app);
        $provider->register();
        (new SheetsBindings)->register($app);
        $app->boot();

        expect($app->isShared(WorkbookRuntime::class))->toBeFalse()
            ->and($app->make(WorkbookRuntime::class))->not->toBe($preResolvedRuntime)
            ->and($app->make(WorkbookRuntime::class))->not->toBe($app->make(WorkbookRuntime::class))
            ->and($app->isShared(WorkbookExchangeRuntime::class))->toBeFalse()
            ->and($app->make(WorkbookExchangeRuntime::class))->not->toBe($preResolvedExchange)
            ->and($app->make(WorkbookExchangeRuntime::class))->not->toBe($app->make(WorkbookExchangeRuntime::class));
    } finally {
        Container::setInstance($previous);
    }
});

it('preserves singleton, instance, and alias host SPI bindings across SheetsBindings registration', function (): void {
    $previous = Container::getInstance();

    try {
        $app = new Application(sys_get_temp_dir().'/vaulter-sheets-spi-'.bin2hex(random_bytes(4)));
        $config = new ConfigRepository([]);
        $app->instance('config', $config);
        $app->instance(Repository::class, $config);

        $runtimeInstance = new class implements WorkbookRuntime
        {
            public function exchange(stdClass $request): stdClass
            {
                return (object) ['source' => 'host-instance'];
            }
        };
        $exchangeInstance = new class implements WorkbookExchangeRuntime
        {
            public function exchange(stdClass $request): stdClass
            {
                return (object) ['source' => 'host-alias'];
            }
        };

        $app->instance(WorkbookRuntime::class, $runtimeInstance);
        $app->singleton('host.custom.exchange_runtime', static fn (): WorkbookExchangeRuntime => $exchangeInstance);
        $app->alias('host.custom.exchange_runtime', WorkbookExchangeRuntime::class);

        (new SheetsBindings)->register($app);

        expect($app->make(WorkbookRuntime::class))->toBe($runtimeInstance)
            ->and($app->make(WorkbookExchangeRuntime::class))->toBe($exchangeInstance)
            ->and($app->isAlias(WorkbookExchangeRuntime::class))->toBeTrue();
    } finally {
        Container::setInstance($previous);
    }
});
