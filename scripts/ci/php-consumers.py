"""Resolve and boot clean Laravel consumers from local Composer ZIPs, without path repositories."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[2]
SHEETS = "axiomasoft/vaulter-sheets"
BASE = ["axiomasoft/vaulter-" + name for name in ("core", "documents", "drive", "media")]


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def pack(source, version, destination):
    # Only the version is supplied by the release fixture. Never rewrite require.
    manifest = read_json(source / "composer.json")
    manifest["version"] = version
    archive = destination / (manifest["name"].split("/")[1] + "-" + version + ".zip")
    files = subprocess.check_output(["git", "ls-files", "-z"], cwd=source).decode().split("\0")
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as out:
        out.writestr("composer.json", json.dumps(manifest, indent=4) + "\n")
        for file in files:
            if file and file != "composer.json":
                if (source / file).is_symlink():
                    sys.exit(f"Refusing to archive symlink {source / file}")
                out.write(source / file, file)
    return archive


def check_consumer(folder, artifacts, versions, conflict):
    folder.mkdir()
    manifest = {
        "name": "test/vaulter-sheets-consumer",
        "repositories": [{"type": "artifact", "url": str(artifacts)}],
        "require": {**versions, "orchestra/testbench": "^11.3", "pestphp/pest": "^5.2"},
        "autoload-dev": {"psr-4": {"Vaulter\\Sheets\\Tests\\": "vendor/axiomasoft/vaulter-sheets/tests/"}},
        "config": {"allow-plugins": {"pestphp/pest-plugin": True}},
    }
    (folder / "composer.json").write_text(json.dumps(manifest, indent=4))
    resolve = subprocess.run(
        ["composer", "update", "--no-install", "--no-progress", "--no-interaction", "--no-ansi", "--no-audit"],
        cwd=folder, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    if conflict:
        if resolve.returncode != 2 or conflict not in resolve.stdout:
            sys.exit(f"Expected dependency conflict '{conflict}' before install.\n{resolve.stdout}")
        print(f"{folder.name}: rejected before install ({conflict})")
        return {"composer_exit": 2, "conflict": conflict}

    if resolve.returncode != 0:
        sys.exit(f"{folder.name}: Composer failed.\n{resolve.stdout}")
    subprocess.run(["composer", "install", "--no-progress", "--no-interaction", "--prefer-dist", "--quiet"],
                   check=True, cwd=folder)
    packages = read_json(folder / "vendor/composer/installed.json")["packages"]
    actual = {}
    for package in packages:
        name = package["name"]
        if package.get("dist", {}).get("type") == "path":
            sys.exit(f"{folder.name}: path dependency {name}")
        if name.startswith("axiomasoft/"):
            dist = package["dist"]
            if dist["type"] != "zip" or Path(dist["url"]).parent != artifacts:
                sys.exit(f"{folder.name}: {name} did not come from the fixture ZIPs")
            installed_manifest = read_json(folder / "vendor" / name / "composer.json")
            if "repositories" in installed_manifest or "self.version" in installed_manifest["require"].values():
                sys.exit(f"{folder.name}: {name}/composer.json contains local development constraints")
            actual[name] = package["version"]
    if {name: actual.get(name) for name in versions} != versions or "axiomasoft/vaulter-collaboration" in actual:
        sys.exit(f"{folder.name}: unexpected tree {actual}")
    installed = read_json(folder / "vendor" / SHEETS / "composer.json")
    providers = installed.get("extra", {}).get("laravel", {}).get("providers", [])
    if r"Vaulter\Sheets\VaulterSheetsServiceProvider" not in providers:
        sys.exit(f"{folder.name}: {SHEETS} is missing the Laravel auto-discovery provider")
    tests = "vendor/axiomasoft/vaulter-sheets/tests"
    subprocess.run(["vendor/bin/pest", "--test-directory=" + tests,
                    *[f"{tests}/Feature/Spreadsheet{kind}Test.php" for kind in ("Activation", "Disabled", "Content")]],
                   cwd=folder, check=True)
    (folder / "tests").mkdir(exist_ok=True)
    shutil.copy(ROOT / "tests/consumer/FormulaSmokeTest.php", folder / "tests")
    subprocess.run(["vendor/bin/pest", "tests/FormulaSmokeTest.php"], check=True, cwd=folder,
                   env={**os.environ, "SHEETS_TEST_RUNTIME": str(ROOT / "packages/runtime/dist/cli.js")})
    return {"composer_exit": 0, "installed": actual, "tests": "passed"}


def main(vaulter, packman, output):
    os.environ.update(APP_ENV="testing", DB_CONNECTION="sqlite", DB_DATABASE=":memory:")
    builder = vaulter / "scripts/release/build-artifacts.php"
    if not builder.is_file():
        sys.exit(f"Missing Vaulter release builder {builder}. Set VAULTER_DIR to the matching Git checkout.")
    output.mkdir(exist_ok=True, parents=True)
    report = output / "php-consumers.json"
    report.unlink(missing_ok=True)
    with tempfile.TemporaryDirectory(prefix="sheets-php-") as work:
        artifacts = Path(work).resolve() / "archives"
        artifacts.mkdir()
        archive = pack(ROOT / "packages/sheets", "1.0.0", artifacts)
        with zipfile.ZipFile(archive) as built:
            requires = json.loads(built.read("composer.json"))["require"]
        packages = read_json(ROOT / "release/packages.json")["php"]
        ranges = next(pkg["tested_ranges"] for pkg in packages if pkg["name"] == SHEETS)
        for key in BASE:
            if key not in ranges or requires.get(key) != ranges[key]:
                sys.exit(f"{archive.name}/composer.json: {key} requires {requires.get(key)}, "
                         f"release/packages.json declares {ranges.get(key)}")
        shutil.copy(archive, output)
        pins = next(repo["options"]["versions"] for repo in read_json(ROOT / "composer.json")["repositories"]
                    if repo["url"] == "../packman/packages/*")
        for module in ("core", "plugins", "schema"):
            source = packman / "packages" / module
            pack(source, pins[read_json(source / "composer.json")["name"]], artifacts)
        # Vaulter publishes prepared archives with internal self.version constraints expanded.
        for version in ("1.0.0", "1.0.1", "2.0.0"):
            build = Path(work) / f"base-{version}"
            subprocess.run(["php", builder, f"--version={version}", f"--out={build}"],
                           cwd=vaulter, check=True)
            for name in BASE:
                shutil.move(build / f"{name.replace('/', '-')}-{version}.zip", artifacts)

        results = {
            "commits": {
                name: subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
                for name, repo in (("vaulter-sheets", ROOT), ("vaulter", vaulter), ("packman", packman))
            },
            "archives": {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in artifacts.glob("*.zip")},
            "cases": {},
        }
        for case, base, drive, conflict in (
            ("same", "1.0.0", "1.0.0", None),
            ("patch", "1.0.1", "1.0.1", None),
            ("major", "2.0.0", "2.0.0", "axiomasoft/vaulter-sheets 1.0.0 requires axiomasoft/vaulter-core ^1.0"),
            ("mixed", "1.0.0", "1.0.1", "axiomasoft/vaulter-drive 1.0.1 requires axiomasoft/vaulter-core 1.0.1"),
        ):
            versions = {SHEETS: "1.0.0", **dict.fromkeys(BASE, base), "axiomasoft/vaulter-drive": drive}
            folder = Path(work) / case
            result = check_consumer(folder, artifacts, versions, conflict)
            if not conflict:
                shutil.copy(folder / "composer.lock", output / f"{case}.lock")
            results["cases"][case] = {"requested": versions, **result}
        report.write_text(json.dumps(results, indent=4, sort_keys=True) + "\n")
        print(f"Composer matrix passed. See {report}")


if __name__ == "__main__":
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))
