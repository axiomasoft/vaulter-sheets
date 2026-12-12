# Workbook calculation wire v1

This protocol connects the PHP workbook owner to the Node calculation runtime. The PHP owner controls access and publication. The runtime computes a candidate or reads ranges. The schema defines message shapes. The rules below define framing, lossless decoding, digests and concurrency. [JSON Schema](../contracts/runtime-v1.schema.json) · [Transport configuration](reference/configuration.md) · [Public HTTP API](../contracts/http-v1.yaml)

## Frames and decoding

A message is one UTF-8 JSON object followed by LF. The response occupies exactly one line. Reject malformed UTF-8, missing LF and trailing data. Enforce the configured byte budget on both ends. Oversized input gives `limit_exceeded`. The original reference profile used 8 MiB. The operator reference records shipped transport limits and fallbacks.

Both decoders reject duplicate object keys, a nesting depth greater than 256 and non-finite numbers, including exponent overflow. An integer token without a decimal point or exponent outside ±(2⁵³−1) must exactly match the ECMAScript string representation of the parsed double. For example, `9007199254740993` loses a digit and must be rejected. Both `10000000000000000` and `123456789012345680000` round-trip and are accepted as workbook values. Coordinates, counts, generation and position must also be safe integers. Represent objects and arrays distinctly throughout decoding and encoding.

## Requests

Every request carries `version: 1`, `request_id`, `operation`, `base: {generation, position, sha256}`, `profile_id` and `workbook`. The workbook is a v2 envelope containing `format_version`, `profile`, `native` and `tables`. A table binding includes stable table, sheet, row and column IDs alongside one-based row and column coordinates. The adapter converts these to zero-based engine indexes.

An `apply` request contains 1–64 commands. A `read` or `recalculate` request carries a selector with `ranges: [{sheet_id, range}]`. Optional `limits` lower the profile's command count, cells per command or calculation timeout. Before opening the engine, verify the workbook digest against `base.sha256`, match the profile and verify its supported resources. Unknown resources give `unsupported_content` with reason `unknown_resource`.

### Cell content and addressing

`CellContent` is null for an empty cell or an object containing exactly one of `number`, `text`, `boolean` or `formula`. Preconditions compare typed content. For formulas, compare the formula source. Text `"5"`, number `5` and a formula returning five therefore have distinct preconditions. A literal in `set_values` is null or a tagged number, text or boolean. Use a formula command to write formula source.

| Operation | Addressing and checks |
| --- | --- |
| Scalar setters | Supply sheet, row, column, expected content and the new value or formula. Check every addressed cell before changing it. |
| `set_values` | Supply the top-left cell and equally sized, rectangular expected-content and literal-value matrices. Validate the entire rectangle and its cell budget before writing. |
| `insert_row_before` | Supply sheet, row and count. Inside a logical table the owner supplies exactly `count` unused IDs in `new_row_ids[table_id]`. An insertion outside all tables requires no IDs. Reuse owner-assigned IDs on replay. |
| `fill_formula` | Resolve sheet, table, destination column and row IDs against the supplied workbook. Validate the expression, expected destinations and declared input preconditions. `fixed_members` operates only on the listed row IDs. `current_rows` requires exact current membership in table order and reports expected and actual IDs on `scope_changed`. |

The schema lists the remaining structural and formatting commands, formula expressions and their fields. Unknown operations outside the selected profile give `unsupported_command`. Validate all targets and preconditions for a command before its first write.

## Responses

A successful `apply` or `recalculate` returns the version, request ID, operation, base digest, candidate workbook and digest, changed ranges, calculation and checks. The checks report resource preservation and readback cells with sheet ID, address, coordinates, formula and value. A successful `read` returns the base digest, calculation and ranges of cells.

Wait for the engine to finish calculation and apply the results. A successful calculation reports `state: "ready"` and the digest of its source. Readback must reflect the completed calculation, including when a snapshot initially contains stale cached values. On timeout, return `calculation_timeout`. Verify that the exported workbook retains the input resources required by its profile. Report a lost resource as `unsupported_content` with reason `resource_lost`.

A failure returns `{version, request_id, ok:false, error:{code, message, detail?}}`. The request ID may be null if it could not be decoded. Discard the candidate on failure.

| Runtime error | Public outcome from PHP |
| --- | --- |
| `precondition_failed` | HTTP 409 `version_conflict` |
| `scope_changed` | HTTP 409 `scope_changed` |
| `unknown_target` | HTTP 422 `unknown_target` |
| `identity_required` | HTTP 422 `invalid_command` |
| `profile_mismatch`, `unsupported_command`, `unsupported_content` | HTTP 422 `unsupported_content` |
| `limit_exceeded` | HTTP 413 `limit_exceeded` |
| `calculation_timeout` | HTTP 503 `calculation_pending` |
| `invalid_message`, `unsupported_version`, `base_mismatch`, invalid output, process failure or mismatched request ID | HTTP 503 `runtime_failed` |

When the runtime has the optional IronCalc package installed, a boolean `ironcalc_verify` or the runtime environment switch enables an additional comparison for apply and recalculate. The optional `checks.ironcalc_verification` contains the engine name, counts of checked, matched, mismatched and unsupported formulas, and the discrepancies with their sheet, address, formula and engine values.

## Canonicalization and publication

Compute SHA-256 over the RFC 8785 canonical encoding of the **entire workbook envelope**, including profile and table bindings. Use lowercase hex. Sort object keys by UTF-16 code units, print numbers using ECMAScript rules and preserve the difference between an empty object and an empty array. PHP represents objects as `stdClass`. The workbook supports fractional and large double values in cell content. Its digest uses that numeric profile independently of Office proposal digests.

The owner compares the echoed base digest with the input marker, recomputes the candidate digest and checks that `calculation.source_sha256` matches it. Publication also requires the `ready` state, the original profile including engine and plugin versions, and a document within the configured size limit. A mismatch in any of the three digests, the profile or the calculation state in a success response yields HTTP 503 `runtime_failed`. The current head and ETag stay unchanged.

For a read, the calculation source is the base digest. A dense result must contain every requested rectangle, in order, and all its cells in row-major order. The owner checks each sheet, address, coordinate and `calculated_position` against the request, including for nonadjacent table columns and semantic references. A missing `formula` or `value` field differs from an explicit null. Incomplete or stale results return HTTP 503 `runtime_failed` without partial data. Sparse projection builds use a separate selector.

Custom v1 adapters must emit `calculated_position` equal to `base.position` on every returned `read` cell, including sparse results. Older adapters that omitted it could serve table and semantic-reference reads on earlier owners. Those responses now produce HTTP 503 `runtime_failed`. Upgrade the adapter first, check both selectors with a known position, then deploy the owner. The built-in runtime already emits this field. `apply` and `recalculate` return checks on an unpublished candidate, so position stays optional for those checks.

### Reproducing the calculation contract

The [input frame](../packages/runtime/tests/fixtures/apply-request.json) follows the [budget example](../examples/workbook.json). The [shared calculation case](../packages/runtime/tests/fixtures/calculation-contract.json) supplies a table binding, a stale cached total of 999 in Summary!B2 and six typed cells in Detail!A5:F5. A read returns 35. Changing Detail!C3 from 5 to 7 produces 21 in Detail!D3 and 41 in Summary!B2, both formatted with `0.00`. The fixture pins the base digest and separate candidate digests for a price edit alone and for the editor's additional font-color command. Equal totals can belong to different workbook envelopes.

A batch first changes the price and then checks number `5`, text `"5"`, formula `=2+3`, an empty cell, empty text and Boolean false. A single mistyped precondition anywhere in the second command rejects the entire batch. The CLI and HTTP runtime return `precondition_failed` without a candidate. The owner returns HTTP 409 `version_conflict` with the original workbook intact.

During a keyboard edit or paste, Univer may emit local formula updates alongside the user's edit. The snapshot editor ignores updates marked with both `onlyLocal` and `fromFormula` and takes the preconditions for the user's write from the accepted snapshot. It keeps formatting commands and checks the host's supported commands against the final batch. Replacing `=2+3` with the number `5` still changes the stored type.

Run these from a checkout with the [test prerequisites](guides/testing-and-ci.md) installed. The two shell scripts create disposable PostgreSQL instances through Docker.

```sh
node --test packages/runtime/tests/calculation-contract.test.ts
APP_ENV=testing DB_CONNECTION=sqlite DB_DATABASE=:memory: vendor/bin/pest -c packages/sheets/phpunit.xml --test-directory=packages/sheets/tests packages/sheets/tests/Contract/CalculationContractTest.php
bash scripts/ci/workbook-contract.sh
bash scripts/ci/workbook-browser.sh
```

If a profile upgrade breaks verification, suspend publication, restore the compatible owner and runtime pair, and rerun the case. Recompute from the current input before resuming publication.

### Changes to the head during calculation

Calculate outside the transaction. Lock the document before publication and compare generation, position and digest with the base that was calculated.

For an exact edit send `expected_generation` from the workbook marker and `If-Match` from the same GET. Retry the identical request with its original `command_id` after a lost response. The recorded `receipt_id` and result marker still identify that edit even when another command has advanced the head. A fresh GET supplies the current marker and ETag. Check changed inputs again before submitting a new intent.

| Policy | Owner behavior |
| --- | --- |
| `exact_base` | Require `If-Match` for edits using exact addresses. Discard the candidate and return `version_conflict` if the head moves. Structural edits use this policy. |
| `rebase_cells` | Require `If-Match`. Reapply eligible cell edits on the new head and check each expected value again. Return `version_conflict` if a cell changed, an intervening structural receipt affects its sheet, or the receipt history has a gap. Return `generation_changed` after a generation change. |
| `revalidate_by_id` | Supply the expected generation and omit `If-Match`. Resolve stable IDs again on the new head. Validate fixed or current membership. After the retry budget is exhausted, return HTTP 503 `contention`. A generation change gives `generation_changed`. |

The command contract script exercises real calculations against the PHP owner. ACID publication, HTTP transport, ACL enforcement, browser edits, restore and collaboration also have package-level tests. [Testing guide](guides/testing-and-ci.md)
