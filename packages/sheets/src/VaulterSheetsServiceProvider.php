<?php

declare(strict_types=1);

namespace Vaulter\Sheets;

use Closure;
use Illuminate\Support\ServiceProvider;
use Override;
use Packman\Attributes\Api;
use Vaulter\Collaboration\VaulterCollaborationServiceProvider;
use Vaulter\Kernel;
use Vaulter\Modules\OffersModules;
use Vaulter\Sheets\Console\DoctorRuntime;
use Vaulter\Sheets\Contracts\WorkbookExchangeRuntime;
use Vaulter\Sheets\Contracts\WorkbookFormulaAddition;
use Vaulter\Sheets\Contracts\WorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookRangeReader;
use Vaulter\Sheets\Contracts\WorkbookRecoveryContext;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Realtime\SheetsRealtimeModule;

/**
 * Vaulter Sheets — registers the spreadsheet document type module with Vaulter's kernel.
 */
#[Api(since: '1.0')]
final class VaulterSheetsServiceProvider extends ServiceProvider
{
    use OffersModules;

    /** @var array<class-string, array{instance: ?object, binding: ?array{concrete: Closure, shared: bool}}> */
    private array $capturedHostBindings = [];

    private bool $hostBindingsCaptured = false;

    #[Override]
    public function register(): void
    {
        if ($this->moduleProviderRegistered()) {
            return;
        }

        $this->preserveHostSpiBindings([
            WorkbookOperations::class,
            WorkbookFormulaAddition::class,
            WorkbookRangeReader::class,
            WorkbookRecoveryContext::class,
            WorkbookRuntime::class,
            WorkbookExchangeRuntime::class,
        ]);

        $this->mergeConfigFrom(dirname(__DIR__).'/config/vaulter-sheets.php', 'vaulter-sheets');
        $this->offerModule(SheetsModule::class);
        if (class_exists(VaulterCollaborationServiceProvider::class)) {
            $this->offerModule(SheetsRealtimeModule::class);
        }
    }

    public function boot(): void
    {
        if ($this->moduleProviderBooted()) {
            return;
        }

        $this->restoreHostSpiBindings();
        $this->commands([DoctorRuntime::class]);
        $this->markModuleProviderBooted();
    }

    /** @param list<class-string> $contracts */
    private function preserveHostSpiBindings(array $contracts): void
    {
        $capture = function () use ($contracts): void {
            if ($this->hostBindingsCaptured) {
                return;
            }

            $this->hostBindingsCaptured = true;
            $bindings = $this->app->getBindings();

            foreach ($contracts as $contract) {
                if ($this->app->resolved($contract)) {
                    $this->capturedHostBindings[$contract] = ['instance' => $this->app->make($contract), 'binding' => null];
                } elseif (isset($bindings[$contract])) {
                    $this->capturedHostBindings[$contract] = ['instance' => null, 'binding' => $bindings[$contract]];
                }
            }
        };

        $this->app->beforeResolving(Kernel::class, $capture);
        $this->app->booting(function () use ($capture): void {
            $capture();
            $this->restoreHostSpiBindings();
        });
    }

    private function restoreHostSpiBindings(): void
    {
        foreach ($this->capturedHostBindings as $contract => $entry) {
            if ($entry['instance'] !== null) {
                $this->app->instance($contract, $entry['instance']);
            } elseif ($entry['binding'] !== null) {
                $this->app->bind($contract, $entry['binding']['concrete'], $entry['binding']['shared']);
            }
        }
    }
}
