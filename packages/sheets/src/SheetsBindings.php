<?php

declare(strict_types=1);

namespace Vaulter\Sheets;

use Closure;
use Illuminate\Contracts\Config\Repository;
use Illuminate\Contracts\Foundation\Application;
use Vaulter\Modules\ModuleBindings;
use Vaulter\Sheets\Contracts\GuardedWorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookCatalogReader;
use Vaulter\Sheets\Contracts\WorkbookExchangeRuntime;
use Vaulter\Sheets\Contracts\WorkbookFormulaAddition;
use Vaulter\Sheets\Contracts\WorkbookOperations;
use Vaulter\Sheets\Contracts\WorkbookProvisioner;
use Vaulter\Sheets\Contracts\WorkbookRangeReader;
use Vaulter\Sheets\Contracts\WorkbookRecoveryContext;
use Vaulter\Sheets\Contracts\WorkbookRuntime;
use Vaulter\Sheets\Contracts\WorkbookSemanticReferenceReader;
use Vaulter\Sheets\Exchange\HttpWorkbookExchangeRuntime;
use Vaulter\Sheets\Exchange\LaravelWorkbookProvisioner;
use Vaulter\Sheets\Exchange\NodeWorkbookExchangeRuntime;
use Vaulter\Sheets\Http\SheetsProblemResponder;
use Vaulter\Sheets\Merge\WorkbookMergeOwner;
use Vaulter\Sheets\Operations\LaravelWorkbookOperations;
use Vaulter\Sheets\Operations\LaravelWorkbookRecoveryContext;
use Vaulter\Sheets\Runtime\HttpWorkbookRuntime;
use Vaulter\Sheets\Runtime\NodeWorkbookRuntime;
use Vaulter\Sheets\Runtime\RuntimeTokenReader;

final class SheetsBindings implements ModuleBindings
{
    public function register(Application $app): void
    {
        $config = $app->make(Repository::class);
        $config->set('queue.connections.sheets-commands', $config->get('queue.connections.sheets-commands') ?? [
            'driver' => 'database', 'table' => 'jobs', 'queue' => 'sheets-commands', 'retry_after' => 75, 'after_commit' => true,
        ]);
        $config->set('queue.connections.sheets-exchange', $config->get('queue.connections.sheets-exchange') ?? [
            'driver' => 'database', 'table' => 'jobs', 'queue' => 'sheets-exchange', 'retry_after' => 90, 'after_commit' => true,
        ]);
        self::bindScopedDefault($app, SheetsProblemResponder::class, SheetsProblemResponder::class);
        self::bindScopedDefault($app, RuntimeTokenReader::class, RuntimeTokenReader::class);
        self::bindScopedDefault($app, WorkbookOperations::class, LaravelWorkbookOperations::class);
        self::bindScopedDefault($app, GuardedWorkbookOperations::class, LaravelWorkbookOperations::class);
        self::bindScopedDefault($app, WorkbookCatalogReader::class, LaravelWorkbookOperations::class);
        self::bindScopedDefault($app, WorkbookFormulaAddition::class, LaravelWorkbookOperations::class);
        self::bindScopedDefault($app, WorkbookRangeReader::class, LaravelWorkbookOperations::class);
        self::bindScopedDefault($app, WorkbookSemanticReferenceReader::class, LaravelWorkbookOperations::class);
        self::bindScopedDefault($app, WorkbookProvisioner::class, LaravelWorkbookProvisioner::class);
        self::bindScopedDefault($app, WorkbookRecoveryContext::class, LaravelWorkbookRecoveryContext::class);
        self::bindScopedDefault($app, WorkbookMergeOwner::class, WorkbookMergeOwner::class);
        self::bindScopedDefault(
            $app,
            WorkbookRuntime::class,
            static fn (Application $app): WorkbookRuntime => $app->make(
                self::usesHttpRuntime($app) ? HttpWorkbookRuntime::class : NodeWorkbookRuntime::class,
            ),
        );
        self::bindScopedDefault(
            $app,
            WorkbookExchangeRuntime::class,
            static fn (Application $app): WorkbookExchangeRuntime => $app->make(
                self::usesHttpRuntime($app) ? HttpWorkbookExchangeRuntime::class : NodeWorkbookExchangeRuntime::class,
            ),
        );
    }

    /**
     * Register a default scoped binding only when the host has not already bound the contract.
     *
     * @param class-string                              $contract
     * @param class-string|Closure(Application): object $concrete
     */
    private static function bindScopedDefault(Application $app, string $contract, string|Closure $concrete): void
    {
        if (!$app->bound($contract)) {
            $app->scoped($contract, $concrete);
        }
    }

    /** The HTTP calculator is used whenever a runtime URL is configured; otherwise the CLI runtime is spawned. */
    private static function usesHttpRuntime(Application $app): bool
    {
        $url = $app->make(Repository::class)->get('vaulter-sheets.runtime_url');

        return is_string($url) && $url !== '';
    }

    public function boot(Application $app): void {}
}
