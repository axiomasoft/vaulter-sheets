# Formula profile for Univer 1.5.2

The `univer-oss-basic-1` runtime calculates with Univer. Optional
`ironcalc_verify` compares the candidate with IronCalc 0.9.1. It compares
raw numbers with the relative tolerance of 1e-9 and keeps text, booleans and
errors distinct. A shared `#NAME?` counts as unsupported. A one-sided name error is a discrepancy with a cell address. A
nonzero `skipped_unsupported` or `mismatched` needs review before release.

The existing [budget example](../../examples/workbook.json) uses multiplication,
a cross-sheet SUM, an edit and a row insertion. It is a synthetic example.
No approved customer frequency data or recalculated desktop Excel baseline
has been supplied. The following candidate coverage is provisional.

| Expression | Scope | Boundary | Failure |
| --- | --- | --- | --- |
| SUM | Numeric ranges and absolute A1 names | Empty range | Error argument |
| IF | Numeric condition and branches | Unused failing branch | Failing condition |
| VLOOKUP | Exact numeric match | First key | Missing key |
| ROUND | Decimal positions | Negative half | Error argument |
| DATE | Numeric year, month and day | Month 13 | Error argument |

The [vectors](../../bench/engines/formula-cases.json) give expressions and
expected types. Absolute names cover simple workbook or sheet A1 ranges.
Dynamic names, arrays and unknown functions remain outside the parity claim.
The owner preserves SEQUENCE children as calculated values and rejects sorting
through spills. Independent error disagreements appear as `error_mismatch`.

## Repeat the comparison

Use Node from the workspace. Run `node bench/engines/formula-pilot.mjs inventory approved-v2.json`
only with authorized v2 JSON snapshots. Supply separate paths to aggregate
before sharing. The report retains counts of the five candidate names,
SEQUENCE, other functions and known error codes. Formula text, worksheet names
and values stay out of the report. The lexical count excludes quoted strings.

Run `node bench/engines/formula-pilot.mjs prepare synthetic.xlsx` to create a
new synthetic file. Open it in Excel, change D1 to 12345, force a full
recalculation and save a separate copy. Record the Excel version and locale.
Run `node bench/engines/formula-pilot.mjs compare recalculated.xlsx` on that
copy. The command checks the D1/E1 probe, the dependent SUM, PilotInput name and IF in F1:H1, then compares the stored OOXML types,
expressions and values before comparing Univer and IronCalc. A probe detects
an unchanged export. The operator supplies evidence of the desktop program
and recalculation. Investigate every failed or skipped comparison by cell.
