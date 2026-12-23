# Reviewing XLSX and CSV imports

Keep the original Drive file and its revision. An exchange creates a workbook from the
features it can read. A later export cannot restore content that was discarded.

## Review before changing a workbook

With exchange enabled on the owner and runtime, send the following body to
`POST /api/vaulter-sheets/v1/workbooks/{node}/exchanges`. Replace the two source IDs
with the uploaded file and the revision you intend to import.

```json
{
  "request_key": "review-budget-1",
  "kind": "import_preview",
  "format": "xlsx",
  "source": {"node_id": "file-id", "revision_id": "file-revision"},
  "options": {"strict_profile": false}
}
```

1. Poll `GET /api/vaulter-sheets/v1/workbooks/{node}/exchanges/{exchange_id}` until the job finishes.
   Compare `data.report.source_sha256` to the input. Show the reviewer `sheets`, `diagnostics`,
   `losses` and `unknown_parts`. The preview has no receipt and leaves the workbook unchanged.
2. With `strict_profile: true`, any known XLSX import loss marked `lost` fails the job with
   `unsupported_content`. The runtime reason is `strict_profile_loss`. The owner retains the
   report with `editable_published: false`. Warnings about normalization, validation behavior
   and future export limitations remain visible even on a successful strict import.
3. On approval, submit `kind: "import"` with a fresh request key and the same pinned revision
   and import options. The default profile is permissive. A direct permissive import can
   publish immediately. The host controls the review step. Declining the preview requires no
   further request. An export uses the chosen workbook generation and position.

The [HTTP contract](../../contracts/http-v1.yaml) and [runtime wire](../../contracts/exchange-v1.schema.json)
retain their v1 envelopes. Send a JSON boolean for XLSX `strict_profile`. Earlier runtimes
silently treated strings such as `"true"` as permissive. An invalid flag now produces
`invalid_message` on the wire and `invalid_command` at the owner. Previously accepted truncated
CSV fields now fail with `unsupported_content`. Keep the original and request a corrected file.

## Measured subset

The [manifest](../../tests/fixtures/exchange/manifest.json) records the exact input hashes,
edits, changed values, diagnostics for each direction, dropped parts and strict results.
Each unknown part produces a loss with reason `unsupported_ooxml_part`. The examples below
refer to these files or named cases in [the exchange tests](../../packages/runtime/tests/exchange.test.ts).
The outcomes describe Sheets and its own reimport. Desktop Excel reopen remains **unverified**.

| Case and example | Import and edit | Export and reopen |
| --- | --- | --- |
| X01 · `budget-1904.xlsx`, `budget-editable.xlsx` | Normalize date 44197 to 45659. Set B2 to 250 and recalculate C2 to 275 using TaxRate. | Preserve 2025-01-02. Set `date_system: "1904"` to recover 44197. Default export uses 1900. Explicit `yyyy-mm-dd` stays a custom format. |
| X01 · `budget-1900.xlsx` | Preserve serial 60 and warn with `serial_60_leap_bug`. Recalculate stale C2 from 999 to 180, then 300 after B2 becomes 250. Normalize `_xlfn.IFS` for the engine. | Write the IFS prefix again. Calc displayed serial 60 as 1900-02-28. Calendar equivalence at this fictitious date is unverified. |
| X01 · `budget-calc.xlsx`, elapsed/time-only case | Preserve 45659.5, 45659.875 and separate duration/time formats. | Calc displayed 2025-01-02 12:00 for D2. The 1904 test shifts calendar values only. |
| X02 · `ledger-en.csv`, `budget-calc.xlsx` | Preserve text IDs 0012, 12 and 16-/20-digit examples, negative amounts, zero and percentages. | CSV quotes coercible text. XLSX retains numeric values separately from number formats. No recovery of digits already lost in the source. |
| X07 · Budget and locale-prefix books | Preserve font, wrap, supported borders, merges, filter, conditional formatting, date format patterns and blank zero format section. Normalize widths to whole pixels. | The model retains these properties. Sheet-wide hidden zeros yield `unsupported_hide_zeros`. Unsupported borders are reported. Exact print layout and theme identity remain unverified. |
| X07 · rich text and hyperlinks | Preserve supported shared-string runs and links. Warn with `rich_text_export_loss` for runs. | Plain text survives with loss `rich_text_flattened`. The hyperlink example retains its URL. |
| X08 · Budget list and Calc decimal rules | Preserve ranges, options or formulas, bounds and operator. Warn with `validation_metadata_only`. The command accepts 250 outside the Calc range −50 to 50. | Preserve tested rules, hidden rows including the empty sixth row, and Budget's frozen pane. Prompts, error text and enforcement are outside this subset. |
| X09 · `budget-calc.xlsx` | Warn about the drawing, chart and header/footer. Strict import refuses. | Keep the print-area defined name. The graphic, chart and header/footer are gone. Chart recalculation and printing fidelity are unverified. |
| X09 · `LoadPivotTables.xlsx`, what-if case | Report dropped pivot definitions and caches or unsupported what-if formula ranges. Strict import refuses. | Preserve the source table and static values. Changing C2 in PastrySalesData to 250 leaves the first sheet's cached total at 2966. Never use that total as a refreshed pivot. |
| X10 · both Ledger files | UTF-8, optional BOM, explicit comma or semicolon, doubled quotes, multiline fields, Cyrillic and boolean versus quoted text. Dot decimals become numbers. Quoted comma decimals remain text. | Select delimiter, line ending and BOM explicitly. Dangerous text prefixes get a tab and quoting by default. The tab remains on reimport. Each change has a `formula_injection_escaped` diagnostic. |
| X10 · multi-sheet CSV test | The dialect determines parsing. Quote ambiguous IDs. Automatic locale or column type selection is unverified. | Single sheet only. Report omitted sheets, styles and merges. Transform formulas to calculated values. |
| X11 · `budget-1900.xlsx`, archive guard and frame tests | Strip external formula E2 to literal `#REF!`, report the drawing part and refuse strict import. Invalid UTF-8, malformed quotes and exceeded quotas fail. | Preserve the literal without reviving the formula. Exports omit unsupported external formulas and report the loss. |

The [two calendar systems](https://support.microsoft.com/en-us/excel/date-systems-in-excel)
differ by 1,462 days. A day fraction is a local time with no time zone. Supported import limits
include 100 XLSX sheets, 250,000 populated cells and CSV bounds of 100,000 rows and 1,000
columns. The [runtime configuration](../reference/configuration.md) also bounds bytes and time.

## Reproduce the checks

Run from the repository root with the npm workspace installed. Use a fresh directory for outputs.

```sh
export SHEETS_EXCHANGE_EVIDENCE_DIR="$(mktemp -d)"
node --test packages/runtime/tests/exchange*.test.ts
libreoffice --version
/usr/bin/python3 tests/exchange/verify_calc.py "$SHEETS_EXCHANGE_EVIDENCE_DIR"
```

The [matrix test](../../packages/runtime/tests/exchange-matrix.test.ts) checks hashes and producer
records, imports, applies the specified command, exports, reads again under strict settings
and compares the persisted model. It normalizes fresh workbook and rule IDs and checks the
remaining references. Each output has a JSON file with all three reports. The optional final
check requires LibreOffice and Python UNO. It opens the six exports read-only in a fresh Calc
profile and recalculates them. Calc 24.2.7.2, en-US, verified those files. In a separate print
comparison at 96 dpi the Calc source and export both occupied two A4 pages. Header, footer
and margins differed. The [owner tests](../../packages/sheets/tests/Feature/WorkbookExchangeTest.php)
exercise the preview, refusal and publication sequence through Drive, Media and the queue.

[Provenance](../../tests/fixtures/exchange/provenance.json) separates generated fixtures, a
Calc save and two unmodified [ClosedXML samples](https://github.com/ClosedXML/ClosedXML/tree/057f5976c788d97e8eac86d1a528bd5411d9386e/ClosedXML.Tests/Resource/TryToLoad)
under their [MIT license](../../tests/fixtures/exchange/excel/LICENSE). The latter declare Microsoft
Excel AppVersion 16.0300 and 12.0000. Those values and `rupBuild` come from file metadata.
The original OS, desktop channel and locale are unknown. Generator and Calc results count
only for those producers.

For a desktop Excel run, record the application version and build, platform, locale, input and
output hashes, and any repair notices. Open each export, recalculate, and compare the edited
cells, formulas, dates, styles, rules and loss list above. Save a separate copy and reimport it
in Sheets. Until that run is recorded, keep the desktop result open. If a host needs fidelity
beyond this matrix, retain the original revision, enable strict XLSX import and decline previews
with unsupported features. No storage migration is needed.

## Replacing a workbook by business key

The exchange panel can match one existing table. Select the Drive source node,
table, key column and separator, then preview the replacement. The comparison
shows new, changed, unchanged, missing and disputed records. Matching trims
outer whitespace, keeps case and inner spaces, and distinguishes `0012` from
`12`. Integer keys of up to 15 digits can match their text representation.
Store long identifiers as text, quoting them in CSV. Empty, duplicate,
formula, boolean and ambiguous numeric keys require correction. A changed
record lists differences in value, type and formula. Formatting is outside
this comparison.

For API users, submit `kind: "import_preview"` with
`options.reconcile = {table_id: "items", key_column: "id", mode: "preview"}`.
After success, keep the same Drive file and parsing options. Send a new
request key, `kind: "import"`, `options.preview_id` set to the preview's
`exchange_id`, and `options.reconcile.mode = "apply"`. If rows disappeared,
also set `options.reconcile.missing_row_policy` to `keep_missing` to append
their mapped cells or `drop_missing` to remove them. A formula in a row to
be appended blocks the move to avoid changing its references. Review and
resolve such rows in a separate copy.

Confirmation replaces the workbook. Preserve the previous revision and the
source file. Only the reviewed table gets an identity mapping. Links to other
tables can become stale. A replaced source revision, changed destination,
different comparison options or expired preview requires a fresh comparison
(409). A missing confirmation, unresolved key or missing decision returns
422. Update clients that used a one-step reconciled import before enabling
this workflow. Existing plain imports remain available for replacement
without identity mapping.

## Processing limits and access to results

PHP and Node use the configured import, export, snapshot and message byte limits.
Keep the same profile on both hosts. Both archive readers count up to 100 sheets
and 250,000 physical worksheet cells per XLSX during the XML scan, including
styled blanks. They also check the workbook shape across all sheets at the
runtime boundary. CSV has one parser in Node. It counts up to 100,000 rows,
1,000 columns and 250,000 fields, including empty and trailing fields.
CSV export applies the limits to its full rectangular output.

CLI and HTTP use an isolated conversion worker with a 20 second deadline and
640 MiB V8 old space. HTTP allows two active conversions and eight waiting.
Set a separate process or container memory budget for native buffers, the
parent process and PHP. Allow room in the PHP transport timeout (25 seconds
by default) for serialization. A transport outage may retry until expiry.

A disabled format returns `format_disabled` (`exchange_disabled` for the whole
HTTP endpoint). A size or shape refusal returns `limit_exceeded`. A partial
conversion lists lost features in `report.losses`. Use strict import to reject
loss before publication. Keep the Drive original for all three outcomes.

The conversion uses the registered snapshot. New edits within the same
generation leave a retained export readable. A named revision must still exist.
Publication, replay, status and download check the actor's current access.
An import also needs continued access to the original Drive revision. A job
without a verifiable source must be registered again with a fresh request key.
Drain pre-upgrade jobs before rollout. Schedule `vaulter-sheets:recover` to
remove expired jobs and release source and output pins in batches of 100.
Expired jobs become unreadable immediately, including before cleanup.

## Qualification status matrix (SH10)

The table below separates **verified**, **rejected**, **disabled**, and **untested** modes.
No untested feature or external application run is treated as compatible.

| Profile / scenario | Status | Read | Recalculate | Edit | Export | Reopen | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `budget-1904.xlsx`, `budget-editable.xlsx` | **verified** | Yes | Yes | Yes | Yes | Yes | Strict XLSX import accepted; hashes pinned in `manifest.json` / `provenance.json`. |
| `sheet-visibility.xlsx` (SH01) | **verified** (fixture & metadata) | Fixture added | N/A | A2: 10→20 | Planned | Planned | Deterministic OOXML fixture with `Visible` + `Hidden` (`state="hidden"`). SHA-256 verified against `provenance.json`. |
| `shared-column-formula.xlsx` (SH02) | **verified** (fixture & metadata) | Fixture added | B2: 10→24 | A2: 5→12 | Planned | Planned | Deterministic OOXML fixture with shared formula `B2:B4`. SHA-256 verified against `provenance.json`. |
| `budget-1900.xlsx`, `libreoffice/budget-calc.xlsx`, `excel/LoadPivotTables.xlsx` | **rejected** (strict profile) | Preview only | Permissive only | Permissive only | Losses reported | Losses reported | Strict import rejects known losses (`unsupported_content` / `strict_profile_loss`). |
| Disabled format / exchange endpoint | **disabled** | Blocked | Blocked | Blocked | Blocked | Blocked | Returns `format_disabled` or `exchange_disabled`. |
| Desktop Microsoft Excel forced recalculate | **untested** | — | — | — | — | — | Desktop Excel is not available in this Linux CI environment; do not report as verified. |
| Optional profiles (SH05, SH06, SH09) | **untested** | — | — | — | — | — | Checked only when the corresponding feature flags are enabled. |
