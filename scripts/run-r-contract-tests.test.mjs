import assert from "node:assert/strict";
import test from "node:test";
import {
  createRContractPhases,
  orderRContractPhases,
  parseRContractSelection,
  R_CONTRACT_SHARD_ALIASES,
  R_CONTRACT_SHARDS,
  runPhase,
  runRContractPhases,
  selectRContractPhases
} from "./run-r-contract-tests.mjs";

test("parses all, phase, shard, and seeded selections", () => {
  const all = parseRContractSelection([]);
  assert.equal(all.kind, "all");
  assert.equal(typeof all.seed, "number");

  const phase = parseRContractSelection(["--phase", "catalog"]);
  assert.deepEqual(phase, { kind: "phase", id: "catalog" });

  const shard = parseRContractSelection(["--shard", "kernel-agent", "--seed", "42"]);
  assert.deepEqual(shard, { kind: "shard", id: "kernel-agent", seed: 42 });

  const parallel = parseRContractSelection(["--shard", "kernel-agent", "--jobs", "4"]);
  assert.deepEqual(parallel, { kind: "shard", id: "kernel-agent", jobs: 4 });

  assert.throws(() => parseRContractSelection(["--phase"]), /Usage:/u);
  assert.throws(() => parseRContractSelection(["--seed", "-1"]), /unsigned 32-bit integer/u);
  assert.throws(() => parseRContractSelection(["--jobs", "0"]), /between 1 and 64/u);
  assert.throws(() => parseRContractSelection(["--jobs", "2", "--jobs", "3"]), /only be specified once/u);
  assert.throws(() => parseRContractSelection(["--phase", "a", "--shard", "b"]), /one non-empty phase or shard ID/u);
});

test("selects phases and shards and orders deterministically by seed", () => {
  const phases = createRContractPhases({ environment: {}, r: "R", rscript: "Rscript" });
  const all = selectRContractPhases(phases, { kind: "all" });
  assert.equal(all.length, phases.length);

  for (const shard of [...R_CONTRACT_SHARDS, ...R_CONTRACT_SHARD_ALIASES]) {
    const selected = selectRContractPhases(phases, { kind: "shard", id: shard.id });
    assert.deepEqual(
      selected.map((p) => p.id),
      [...shard.phaseIds]
    );
  }

  const first = orderRContractPhases(phases, 12345).map((p) => p.id);
  const second = orderRContractPhases(phases, 12345).map((p) => p.id);
  assert.deepEqual(first, second);
  assert.notDeepEqual(
    first,
    phases.map((p) => p.id)
  );
  assert.throws(() => selectRContractPhases(phases, { kind: "phase", id: "missing" }), /Unknown R contract phase/u);
});

test("runPhase enforces timeouts and runRContractPhases continues across phase failures", async () => {
  const lines = [];
  await assert.rejects(
    () =>
      runPhase(
        {
          id: "slow",
          label: "slow phase",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10_000)"],
          environment: process.env,
          timeoutMs: 120
        },
        { writeLine: (line) => lines.push(line), terminationGraceMs: 50 }
      ),
    /TIMEOUT slow phase/u
  );

  await assert.rejects(
    () =>
      runRContractPhases(
        [
          {
            id: "bad",
            label: "failing phase",
            command: process.execPath,
            args: ["-e", "process.exit(2)"],
            environment: process.env,
            timeoutMs: 5_000
          },
          {
            id: "good",
            label: "passing phase",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            environment: process.env,
            timeoutMs: 5_000
          }
        ],
        { writeLine: (line) => lines.push(line) }
      ),
    (error) =>
      error instanceof AggregateError &&
      error.errors.length === 1 &&
      /FAIL failing phase/u.test(error.errors[0].message)
  );
  assert.ok(lines.some((line) => line.includes("[r-contract] PASS passing phase")));
});

test("runRContractPhases executes phases in parallel when jobs > 1 and buffers child output", async () => {
  const lines = [];
  const captured = [];
  await assert.rejects(
    () =>
      runRContractPhases(
        [
          {
            id: "slow-pass",
            label: "slow passing phase",
            command: process.execPath,
            args: ["-e", "setTimeout(() => { console.log('slow-ok'); }, 120)"],
            environment: process.env,
            timeoutMs: 5_000
          },
          {
            id: "fast-pass",
            label: "fast passing phase",
            command: process.execPath,
            args: ["-e", "console.log('fast-ok')"],
            environment: process.env,
            timeoutMs: 5_000
          },
          {
            id: "fast-fail",
            label: "fast failing phase",
            command: process.execPath,
            args: ["-e", "console.error('boom'); process.exit(3)"],
            environment: process.env,
            timeoutMs: 5_000
          }
        ],
        {
          jobs: 3,
          writeLine: (line) => lines.push(line),
          writeCapturedOutput: (chunk) => captured.push(chunk.toString("utf8"))
        }
      ),
    (error) =>
      error instanceof AggregateError &&
      error.errors.length === 1 &&
      /FAIL fast failing phase/u.test(error.errors[0].message)
  );
  assert.ok(lines.some((line) => line.includes("[r-contract] PASS slow passing phase")));
  assert.ok(lines.some((line) => line.includes("[r-contract] PASS fast passing phase")));
  assert.ok(captured.some((output) => output.includes("fast-ok")));
  assert.ok(captured.some((output) => output.includes("boom")));
});
