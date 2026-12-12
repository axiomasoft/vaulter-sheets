"""Optional external reader for the XLSX exports from exchange-matrix.test.ts."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

import uno
from com.sun.star.beans import PropertyValue
from com.sun.star.connection import NoConnectException


def connect(pipe):
    local = uno.getComponentContext()
    resolver = local.ServiceManager.createInstanceWithContext("com.sun.star.bridge.UnoUrlResolver", local)
    for _ in range(120):
        try:
            context = resolver.resolve(f"uno:{pipe};urp;StarOffice.ComponentContext")
            return context.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", context)
        except NoConnectException:
            time.sleep(0.1)
    raise RuntimeError("Calc did not start in its temporary profile")


def inspect(app, path, case):
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    report = json.loads(path.with_suffix(".xlsx.json").read_text(encoding="utf-8"))
    assert report["source"]["source_sha256"] == case["sha256"]
    assert report["export"]["output_sha256"] == digest
    options = dict(Hidden=True, ReadOnly=True, MacroExecutionMode=0, UpdateDocMode=0)
    properties = tuple(PropertyValue(k, 0, v, 0) for k, v in options.items())
    doc = app.loadComponentFromURL(path.as_uri(), "_blank", 0, properties)
    if doc is None:
        raise RuntimeError(f"Calc could not read {path.name}")
    try:
        doc.calculateAll()
        assert list(doc.Sheets.ElementNames) == case["sheets"]
        sheet = doc.Sheets.getByName(case["sheets"][-1])
        cell = sheet.getCellRangeByName
        edit = case["edit"]
        assert cell(edit["address"]).Value == edit["after"]
        values = {}
        for address, expected in case.get("recalculated", {}).items():
            result = cell(address)
            assert result.Error == 0 and result.Formula.startswith("="), (path.name, address, result.String)
            assert abs(result.Value - expected) < 1e-10
            values[address] = result.Value
        if case["name"].startswith("budget-"):
            date = "A3" if path.name == "budget-1900.xlsx" else "A2"
            values[date] = cell(date).String
            assert values[date] == "2025-01-02"
            if path.name == "budget-1900.xlsx":
                assert cell("A2").Value == 60 and cell("E2").String == "#REF!"
                values["serial_60_display"] = cell("A2").String
        elif path.name == "budget-calc.xlsx":
            assert not sheet.Rows.getByIndex(2).IsVisible and not sheet.Rows.getByIndex(5).IsVisible
            assert cell("A1").IsTextWrapped
            assert cell("A2").String == "0012" and cell("A4").String == "12345678901234567890"
            assert cell("B3").Value == 0 and cell("B3").String == ""
            assert cell("C2").String == "25.00%" and cell("D2").String == "2025-01-02 12:00"
            assert sheet.PrintAreas[0].EndColumn == 5
            values.update(B3=cell("B3").String, C2=cell("C2").String, D2=cell("D2").String)
        elif path.name == "LoadPivotTables.xlsx":
            assert doc.Sheets.getByIndex(0).getCellRangeByName("E8").Value == 2966
        print(json.dumps(dict(file=case["name"], sha256=digest, edit=edit, checked=values)))
    finally:
        doc.close(True)


def main(exports):
    if not __debug__:
        raise RuntimeError("Run with Python assertions enabled")
    manifest = Path(__file__).parent.parent / "fixtures/exchange/manifest.json"
    cases = json.loads(manifest.read_text(encoding="utf-8"))["fixtures"]
    pipe = "pipe,name=vaulter_" + uuid.uuid4().hex
    with tempfile.TemporaryDirectory() as profile:
        process = subprocess.Popen([
            "libreoffice", "--headless", "--nologo", "--nodefault", "--nofirststartwizard",
            "-env:UserInstallation=" + Path(profile).as_uri(),
            "--accept=" + pipe + ";urp;StarOffice.ComponentContext",
        ], env={**os.environ, "LC_ALL": "C.UTF-8", "LANGUAGE": "en_US"})
        try:
            app = connect(pipe)
            try:
                for case in cases:
                    if case["format"] == "xlsx":
                        inspect(app, exports / Path(case["name"]).name, case)
            finally:
                app.terminate()
        finally:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.terminate()
                process.wait()


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
