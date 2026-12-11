<?php

declare(strict_types=1);

use Illuminate\Routing\Route;
use Illuminate\Support\Facades\Route as RouteFacade;
use Symfony\Component\Yaml\Yaml;

it('keeps every vaulter-sheets HTTP route aligned with contracts/http-v1.yaml', function (): void {
    $spec = Yaml::parseFile(dirname(__DIR__, 4).'/contracts/http-v1.yaml');
    expect($spec)->toBeArray()->and($spec['paths'] ?? null)->toBeArray();

    /** @var array<string, list<string>> $specRoutes */
    $specRoutes = [];
    foreach ($spec['paths'] as $path => $operations) {
        if (!is_string($path) || !is_array($operations)) {
            continue;
        }
        $methods = [];
        foreach (array_keys($operations) as $key) {
            $upper = strtoupper((string) $key);
            if (in_array($upper, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], true)) {
                $methods[] = $upper;
            }
        }
        sort($methods);
        $specRoutes[$path] = $methods;
    }

    $prefix = trim((string) config('vaulter-sheets.prefix', 'api/vaulter-sheets/v1'), '/');
    /** @var array<string, list<string>> $laravelRoutes */
    $laravelRoutes = [];
    /** @var Route $route */
    foreach (RouteFacade::getRoutes() as $route) {
        $name = (string) ($route->getName() ?? '');
        if (!str_starts_with($name, 'vaulter.sheets.v1.')) {
            continue;
        }
        $uri = ltrim($route->uri(), '/');
        $relative = str_starts_with($uri, $prefix.'/') ? '/'.substr($uri, strlen($prefix) + 1) : '/'.$uri;
        $methods = array_values(array_diff($route->methods(), ['HEAD', 'OPTIONS']));
        sort($methods);
        $laravelRoutes[$relative] = array_values(array_unique(array_merge($laravelRoutes[$relative] ?? [], $methods)));
        sort($laravelRoutes[$relative]);
    }

    expect($laravelRoutes)->not->toBeEmpty();
    foreach ($laravelRoutes as $path => $methods) {
        expect($specRoutes)->toHaveKey($path);
        foreach ($methods as $method) {
            expect($specRoutes[$path])->toContain($method);
        }
    }

    // Core non-realtime paths in OpenAPI must all be mounted by sheets.php.
    foreach ($specRoutes as $path => $methods) {
        if (str_starts_with($path, '/realtime/') || str_contains($path, '/realtime/')) {
            continue;
        }
        expect($laravelRoutes)->toHaveKey($path);
        foreach ($methods as $method) {
            expect($laravelRoutes[$path])->toContain($method);
        }
    }
});
