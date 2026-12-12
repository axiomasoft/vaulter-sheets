# Univer Sheets in Vue and Chromium

Run the probe from the repository root with Node.js, npm and Chrome installed.

```bash
CHROME_BIN=/usr/bin/google-chrome bash bench/probes/sheets-browser/run.sh
```

Omit `CHROME_BIN` to use Playwright Chromium. The first run downloads the browser. The probe copies `snapshot-v1.json`, installs its locked dependencies in a temporary directory and starts Vite on a free loopback port. Vue mounts Univer into its own DOM container.

On 20 November 2026 the probe used Linux, Node 24.12.0, npm 11.6.2, Google Chrome 156.0.8078.47 and Chrome for Testing 149.0.7827.55, Vue 3.5.39, Vite 6.4.3, Playwright 1.61.1, Univer 1.5.2, React and React DOM 19.3.1, and RxJS 7.8.2.

| Action | Expected result |
| --- | --- |
| Open `vaulter-smoke` and click Summary | The facade reads 35 in B2 and the canvas draws `35.00`. |
| Select Detail!C3 with the mouse, type 7 and press Enter | C3 changes from 5 to 7, D3 from 15 to 21 and Summary!B2 to 41. The canvas draws `41.00`. |
| Call `insertRowBefore(1)` on the same workbook | C4 and D4 contain 7 and 21. The formulas become `=B4*C4` and `=SUM(Detail!D3:D4)`. The total remains 41. |

The probe observes selection, keyboard input, DOM tab changes, canvas `fillText` calls and calculation. Pixel comparison, mobile editing, menu-driven insertion, server persistence, concurrent editors and large workbooks have separate test requirements.

## Office workbook matrix (S11)

Use a prepared repository checkout with the same PHP, Composer dependencies,
Node.js 26.13.1 or later, locked npm workspaces, Docker and Playwright Chromium
as the realtime suite. Run from the repository root with a **new** report path.
Set `SHEETS_CHROMIUM_EXECUTABLE` for a local Chromium executable.
Use free `SHEETS_OWNER_PORT` and `SHEETS_BROWSER_PORT` values (defaults 18086
and 15176). The runner owns a disposable PostgreSQL container, a temporary
Media directory, a single local PHP worker with a 1536 MiB limit, a Vite server
and a Sheets room on a free loopback port. The benchmark option selects this
probe instead of the ordinary browser suite.

```bash
bash scripts/ci/workbook-browser.sh --benchmark /tmp/office-workbook-candidate.json
```

Record a baseline and candidate on the same host with the same versions,
limits and background load. Compare matching `spec` entries only when the
whole report has `status: complete`. Each entry has raw samples and a summary
with a median, nearest-rank p95 and maximum. Use cold medians and warm p95s.
The report includes the Git revision, versions, engine profile, limits and CPU.
A failed run keeps the partial report and diagnostic directory.

- Each case contains exactly 1,000, 10,000 or 100,000 filled cells. The extra
  rows use a stride of one or four in both axes. Exactly 1% or 10% of all
  filled cells depend on C3, including Detail!D3 and Summary!B2. Other inputs
  stay fixed. A writer alternates 5 and 7 via the journal. Both clients must
  agree with the receipt, the expected values, formats and formula caches.
- After warmup, 20 edits measure receipt and observer latency from submission
  in one browser clock. Each edit also measures a separate GET of Summary!B2.
  The final committed value is 41. The runner compares the owner's canonical
  snapshot with the last acknowledged SHA-256. A separate rejected request
  sets the runtime snapshot limit to one byte below the actual canonical size.
  Its refusal time covers frame parsing, validation and the limit check.
- `engineMs` and `calculateMs` measure the real runtime CLI's session creation
  and calculation barriers. `ownerMs` spans the PHP append request after
  bootstrap. `writeQueryMs` and `lockingQueryMs` sum the relevant SQL
  durations. `transactionMs` contains top-level transaction durations and
  `commitTransactionMs` records the transaction inserting the receipt. These intervals overlap.
  CLI and PHP peak bytes are process RSS high-water and PHP allocated memory,
  respectively. A separate contended edit holds the document row until
  PostgreSQL reports a blocked backend, then waits 125 ms. Its
  `pgWaitLowerBoundMs` runs from the actual lock wait start until just before
  release. This edit is excluded from p95.
- Three fresh Chromium processes per case load the editor code before timing
  the first workbook GET. Server caches may remain warm. Headers, body,
  UTF-8/JSON parsing, editor creation and the remaining calculation barrier
  are separate. Response bytes count the decoded body. First-range time
  starts just before mount and ends with the first formatted Detail amount
  on the canvas. Open-through-paint starts at fetch. These measurements
  overlap calculation. After switching back to Detail, the probe samples the
  heap, then validates every filled cell, formula cache and formatted amount in
  both the HTTP response and the mounted editor's `FWorkbook.save()` snapshot.
  On Linux the renderer peak includes startup and verification. It is the
  largest renderer RSS high-water mark in the fresh browser.
- Each 100,000-cell case then mounts and disposes 20 times in one page,
  switching to Summary and back each time. It records post-GC heap and live
  weak references. A missing dispose, remaining main canvas, more than one
  engine retained at the end or growth beyond cycle five fails the run.
  Inspect the full heap series as well as the retained instance count.
