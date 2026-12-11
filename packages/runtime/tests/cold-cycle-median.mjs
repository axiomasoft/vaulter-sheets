// Runs the cold 100k-cell / 10k-formula cycle in three fresh processes and checks the median against the
// unchanged 950 ms budget of cold-cycle.mjs. A single sample on a shared GitHub runner varies by ~50%
// (724-1092 ms observed for the same commit), while a real regression moves every sample.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cycle = fileURLToPath(new URL("./cold-cycle.mjs", import.meta.url));
const samples = [];
for (let run = 0; run < 3; run++) {
  const result = spawnSync(
    process.execPath,
    ["--max-old-space-size=640", cycle],
    { encoding: "utf8" },
  );
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  const match = /"totalMs":(\d+)/.exec(result.stdout);
  if (!match) {
    console.error(
      `cold-cycle run ${run + 1} produced no timing (exit ${result.status})`,
    );
    process.exit(result.status || 1);
  }
  // A failed assertion on the value or the budget still reports its timing; correctness failures stay fatal.
  if (result.status !== 0 && !result.stderr.includes("exceeded 950 ms")) {
    process.exit(result.status);
  }
  samples.push(Number(match[1]));
}
const median = [...samples].sort((a, b) => a - b)[1];
console.log(JSON.stringify({ coldCycleSamplesMs: samples, medianMs: median }));
if (median > 950) {
  console.error(
    `Cold 100k-cell / 10k-formula workbook exceeded 950 ms (median of ${samples.join(", ")} ms)`,
  );
  process.exit(1);
}
