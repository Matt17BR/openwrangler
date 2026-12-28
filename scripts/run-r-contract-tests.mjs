import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync } from "node:fs";
import { availableParallelism } from "node:os";
import { delimiter, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";

const root = resolve(import.meta.dirname, "..");
const MAX_R_CONTRACT_JOBS = 64;
const DEFAULT_MAX_R_CONTRACT_JOBS = 4;
const FRAME_CONTRACT_TIMEOUT_MS = 120_000;
const KERNEL_AGENT_TIMEOUT_MS = 360_000;
const CATALOG_CONTRACT_TIMEOUT_MS = 120_000;
const SHORT_VITEST_PHASE_TIMEOUT_MS = 60_000;
const TRANSPORT_VITEST_PHASE_TIMEOUT_MS = 90_000;
const R_WARNING_CONTRACT_RUNNER = "r/tests/run_warning_strict.R";
const DEFAULT_R_CONTRACT_SEED = 20_260_820;
const PROCESS_TERMINATION_GRACE_MS = 2_000;

export const R_FRAME_CONTRACT_CASES = Object.freeze([
  "decimal-ordering",
  "capture-and-export",
  "custom-code",
  "group-by",
  "column-operations",
  "by-example",
  "formula",
  "text",
  "numeric-and-datetime",
  "fill-missing",
  "cast-and-structure",
  "profiling",
  "interactive",
  "validation-and-categorical"
]);

export const R_KERNEL_AGENT_CASES = Object.freeze([
  "numeric-portability",
  "csv-import",
  "lifecycle-and-structure",
  "text-fill-and-cast",
  "rows-and-numeric",
  "formula",
  "datetime-and-categorical",
  "by-example",
  "by-example-isolation",
  "group-pivot-and-export",
  "slice-and-combine",
  "custom-code"
]);

const framePhaseId = (caseId) => `frame:${caseId}`;

export const R_CONTRACT_SHARDS = Object.freeze([
  Object.freeze({
    id: "frame-foundations",
    phaseIds: Object.freeze(
      ["decimal-ordering", "capture-and-export", "custom-code", "validation-and-categorical"].map(framePhaseId)
    )
  }),
  Object.freeze({
    id: "frame-transformations",
    phaseIds: Object.freeze(
      [
        "group-by",
        "column-operations",
        "by-example",
        "formula",
        "text",
        "numeric-and-datetime",
        "fill-missing",
        "cast-and-structure"
      ].map(framePhaseId)
    )
  }),
  Object.freeze({ id: "frame-query", phaseIds: Object.freeze(["profiling", "interactive"].map(framePhaseId)) }),
  Object.freeze({
    id: "kernel-agent",
    phaseIds: Object.freeze([
      ...R_KERNEL_AGENT_CASES.map((caseId) => `kernel:${caseId}`),
      "generated-code",
      "runnable-script"
    ])
  }),
  Object.freeze({
    id: "runtime-transport",
    phaseIds: Object.freeze(["kernel-transport", "process-transport", "interactive-transport"])
  })
]);

export const R_CONTRACT_SHARD_ALIASES = Object.freeze([
  Object.freeze({
    id: "frame-catalog-and-transport",
    phaseIds: Object.freeze([
      ...R_FRAME_CONTRACT_CASES.map(framePhaseId),
      "kernel-transport",
      "interactive-transport",
      "catalog",
      "typescript-frame",
      "process-transport"
    ])
  })
]);

function resolveExecutable(command) {
  const candidates = isAbsolute(command)
    ? [command]
    : (process.env.PATH ?? "")
        .split(delimiter)
        .filter(Boolean)
        .flatMap((entry) =>
          process.platform === "win32"
            ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT")
                .split(";")
                .map((extension) => resolve(entry, `${command}${extension}`))
            : [resolve(entry, command)]
        );
  for (const candidate of candidates) {
    try {
      accessSync(candidate, fsConstants.X_OK);
      return realpathSync(candidate);
    } catch {
      // Keep searching PATH.
    }
  }
  throw new Error(`Could not find the requested Rscript executable: ${command}`);
}

function vitestPhase(id, label, files, timeoutMs, { environment, node, vitest }) {
  return Object.freeze({
    id,
    label,
    command: node,
    args: Object.freeze([vitest, "run", ...files, "--maxWorkers=1", "--reporter=verbose"]),
    environment,
    timeoutMs
  });
}

function nativeRPhase(id, label, testFile, timeoutMs, { environment, phaseEnvironment = {}, rscript }) {
  return Object.freeze({
    id,
    label,
    command: rscript,
    args: Object.freeze(["--vanilla", R_WARNING_CONTRACT_RUNNER]),
    environment: Object.freeze({
      ...environment,
      ...phaseEnvironment,
      OPEN_WRANGLER_R_CONTRACT_TEST: testFile
    }),
    timeoutMs
  });
}

export function createRContractPhases({
  environment,
  node = process.execPath,
  r,
  rscript,
  vitest = "node_modules/vitest/vitest.mjs"
}) {
  const rEnvironment = Object.freeze({ ...environment, R: r, RSCRIPT: rscript });
  const vitestEnvironment = Object.freeze({ ...rEnvironment, OPEN_WRANGLER_R_CONTRACT_TESTS: "1" });
  const framePhases = R_FRAME_CONTRACT_CASES.map((caseId) =>
    nativeRPhase(
      framePhaseId(caseId),
      `native frame contract: ${caseId}`,
      caseId === "interactive" ? "r/tests/interactive_contract.R" : "r/tests/frame_contract.R",
      FRAME_CONTRACT_TIMEOUT_MS,
      {
        environment: rEnvironment,
        phaseEnvironment: { OPEN_WRANGLER_R_FRAME_CASE: caseId },
        rscript
      }
    )
  );
  const kernelPhases = R_KERNEL_AGENT_CASES.map((caseId) =>
    nativeRPhase(
      `kernel:${caseId}`,
      `native kernel-agent contract: ${caseId}`,
      "r/tests/kernel_agent.R",
      caseId === "numeric-portability" || caseId === "csv-import" ? 120_000 : KERNEL_AGENT_TIMEOUT_MS,
      {
        environment: rEnvironment,
        phaseEnvironment: { OPEN_WRANGLER_R_KERNEL_CASE: caseId },
        rscript
      }
    )
  );
  return Object.freeze([
    ...framePhases,
    ...kernelPhases,
    nativeRPhase(
      "catalog",
      "complete native catalog contract",
      "r/tests/complete_catalog_contract.R",
      CATALOG_CONTRACT_TIMEOUT_MS,
      { environment: rEnvironment, rscript }
    ),
    nativeRPhase(
      "generated-code",
      "readable generated R code contract",
      "r/tests/generated_code_contract.R",
      CATALOG_CONTRACT_TIMEOUT_MS,
      { environment: rEnvironment, rscript }
    ),
    nativeRPhase(
      "runnable-script",
      "standalone runnable R script contract",
      "r/tests/runnable_script_contract.R",
      CATALOG_CONTRACT_TIMEOUT_MS,
      { environment: rEnvironment, rscript }
    ),
    vitestPhase(
      "typescript-frame",
      "TypeScript R frame contracts",
      ["src/test/rFrameContract.cross.test.ts"],
      SHORT_VITEST_PHASE_TIMEOUT_MS,
      { environment: vitestEnvironment, node, vitest }
    ),
    vitestPhase(
      "kernel-transport",
      "real-R kernel transport contract",
      [
        "src/test/rKernelTransport.cross.test.ts",
        "src/test/rKernelTransport.unit.test.ts",
        "src/test/rNotebookVariableDiscovery.unit.test.ts"
      ],
      TRANSPORT_VITEST_PHASE_TIMEOUT_MS,
      { environment: vitestEnvironment, node, vitest }
    ),
    vitestPhase(
      "process-transport",
      "real-R process transport contract",
      ["src/test/rProcessTransport.cross.test.ts"],
      TRANSPORT_VITEST_PHASE_TIMEOUT_MS,
      { environment: vitestEnvironment, node, vitest }
    ),
    vitestPhase(
      "interactive-transport",
      "real-R interactive transport contract",
      ["src/test/rInteractiveSessionTransport.cross.test.ts"],
      SHORT_VITEST_PHASE_TIMEOUT_MS,
      { environment: vitestEnvironment, node, vitest }
    )
  ]);
}

function parseJobsValue(value, sourceLabel) {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/u.test(value)) {
    throw new Error(`${sourceLabel} must be an integer between 1 and ${MAX_R_CONTRACT_JOBS}.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_R_CONTRACT_JOBS) {
    throw new Error(`${sourceLabel} must be an integer between 1 and ${MAX_R_CONTRACT_JOBS}.`);
  }
  return parsed;
}

export function parseRContractSelection(arguments_) {
  if (!Array.isArray(arguments_)) throw new TypeError("R contract arguments must be an array.");
  const usage =
    "Usage: run-r-contract-tests.mjs [--phase <phase-id> | --shard <shard-id>] [--seed <uint32>] [--jobs <1-64>]";
  let selection;
  let seed;
  let jobs;
  for (let index = 0; index < arguments_.length; index += 2) {
    const option = arguments_[index];
    const value = arguments_[index + 1];
    if (value === undefined) {
      throw new Error(usage);
    }
    if (option === "--seed") {
      if (seed !== undefined || !/^(0|[1-9][0-9]*)$/u.test(value)) {
        throw new Error("The R contract random-order seed must be one canonical unsigned 32-bit integer.");
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed > 0xffff_ffff) {
        throw new Error("The R contract random-order seed must be one canonical unsigned 32-bit integer.");
      }
      seed = parsed;
      continue;
    }
    if (option === "--jobs") {
      if (jobs !== undefined) {
        throw new Error("The R contract --jobs option may only be specified once.");
      }
      jobs = parseJobsValue(value, "The R contract --jobs value");
      continue;
    }
    if (option !== "--phase" && option !== "--shard") {
      throw new Error(usage);
    }
    if (selection !== undefined || typeof value !== "string" || value.length === 0) {
      throw new Error("The R contract selection must contain one non-empty phase or shard ID.");
    }
    selection = { kind: option === "--phase" ? "phase" : "shard", id: value };
  }
  const resolvedSelection = selection ?? { kind: "all" };
  const resolvedSeed = seed ?? (resolvedSelection.kind === "all" ? DEFAULT_R_CONTRACT_SEED : undefined);
  return Object.freeze({
    ...resolvedSelection,
    ...(resolvedSeed === undefined ? {} : { seed: resolvedSeed }),
    ...(jobs === undefined ? {} : { jobs })
  });
}

export function selectRContractPhases(phases, selection) {
  if (!Array.isArray(phases) || phases.length === 0)
    throw new TypeError("R contract phases must be a non-empty array.");
  const phasesById = new Map();
  for (const phase of phases) {
    if (typeof phase?.id !== "string" || phase.id.length === 0) {
      throw new Error("Every R contract phase must have a non-empty ID.");
    }
    if (phasesById.has(phase.id)) throw new Error(`Duplicate R contract phase ID: ${phase.id}`);
    phasesById.set(phase.id, phase);
  }
  if (selection?.kind === "all") return Object.freeze([...phases]);
  if (selection?.kind === "phase") {
    const phase = phasesById.get(selection.id);
    if (!phase) {
      throw new Error(
        `Unknown R contract phase ${selection.id}; expected one of: ${[...phasesById.keys()].join(", ")}.`
      );
    }
    return Object.freeze([phase]);
  }
  if (selection?.kind === "shard") {
    const allShards = [...R_CONTRACT_SHARDS, ...R_CONTRACT_SHARD_ALIASES];
    const shard = allShards.find(({ id }) => id === selection.id);
    if (!shard) {
      throw new Error(
        `Unknown R contract shard ${selection.id}; expected one of: ${allShards.map(({ id }) => id).join(", ")}.`
      );
    }
    return Object.freeze(
      shard.phaseIds.map((phaseId) => {
        const phase = phasesById.get(phaseId);
        if (!phase) throw new Error(`R contract shard ${shard.id} references unknown phase ${phaseId}.`);
        return phase;
      })
    );
  }
  throw new Error("The R contract selection must be all, phase, or shard.");
}

export function orderRContractPhases(phases, seed) {
  if (!Array.isArray(phases)) throw new TypeError("R contract phases must be an array.");
  const ordered = [...phases];
  if (seed === undefined) return Object.freeze(ordered);
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new RangeError("The R contract random-order seed must be an unsigned 32-bit integer.");
  }
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
  for (let index = ordered.length - 1; index > 0; index -= 1) {
    const other = Math.floor(next() * (index + 1));
    [ordered[index], ordered[other]] = [ordered[other], ordered[index]];
  }
  return Object.freeze(ordered);
}

function formattedSeconds(milliseconds) {
  return `${(milliseconds / 1000).toFixed(1)}s`;
}

function terminateProcessTree(child, signal = "SIGTERM") {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      try {
        child.kill();
      } catch {
        // Process already exited.
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

export async function runPhase(
  phase,
  {
    bufferOutput = false,
    cwd = root,
    writeCapturedOutput = (chunk) => process.stdout.write(chunk),
    writeLine = (line) => process.stdout.write(`${line}\n`),
    terminationSignal,
    terminationGraceMs = PROCESS_TERMINATION_GRACE_MS
  } = {}
) {
  const startedAt = performance.now();
  writeLine(`[r-contract] START ${phase.label}; timeout ${formattedSeconds(phase.timeoutMs)}`);
  return await new Promise((resolvePhase, rejectPhase) => {
    const child = spawn(phase.command, [...phase.args], {
      cwd,
      env: phase.environment,
      stdio: bufferOutput ? ["ignore", "pipe", "pipe"] : "inherit",
      detached: process.platform !== "win32",
      windowsHide: true
    });

    const capturedChunks = [];
    if (bufferOutput) {
      child.stdout?.on("data", (chunk) => capturedChunks.push(chunk));
      child.stderr?.on("data", (chunk) => capturedChunks.push(chunk));
    }

    const flushCapturedOutput = () => {
      if (bufferOutput && capturedChunks.length > 0) {
        writeCapturedOutput(Buffer.concat(capturedChunks));
      }
    };

    let timedOut = false;
    let interruptedBy;
    let spawnError;
    let killTimer;

    const terminate = () => {
      terminateProcessTree(child, "SIGTERM");
      if (process.platform !== "win32" && !killTimer) {
        killTimer = setTimeout(() => terminateProcessTree(child, "SIGKILL"), terminationGraceMs);
        killTimer.unref();
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, phase.timeoutMs);
    timeoutTimer.unref();

    const onAbort = () => {
      interruptedBy = String(terminationSignal?.reason ?? "SIGTERM");
      terminate();
    };
    if (terminationSignal?.aborted) {
      onAbort();
    } else {
      terminationSignal?.addEventListener("abort", onAbort, { once: true });
    }

    child.once("error", (error) => {
      spawnError = error;
    });

    child.once("close", (code, signal) => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      terminationSignal?.removeEventListener("abort", onAbort);
      const elapsed = performance.now() - startedAt;
      if (spawnError) {
        flushCapturedOutput();
        rejectPhase(new Error(`[r-contract] ERROR ${phase.label}: ${spawnError.message}`, { cause: spawnError }));
        return;
      }
      if (timedOut) {
        flushCapturedOutput();
        rejectPhase(
          new Error(
            `[r-contract] TIMEOUT ${phase.label} after ${formattedSeconds(elapsed)}; phase limit ${formattedSeconds(phase.timeoutMs)}.`
          )
        );
        return;
      }
      if (interruptedBy !== undefined) {
        flushCapturedOutput();
        rejectPhase(new Error(`[r-contract] INTERRUPTED ${phase.label} by ${interruptedBy}.`));
        return;
      }
      if (code !== 0) {
        flushCapturedOutput();
        const outcome = signal ? `signal ${signal}` : `exit ${code}`;
        rejectPhase(new Error(`[r-contract] FAIL ${phase.label} after ${formattedSeconds(elapsed)} with ${outcome}.`));
        return;
      }
      flushCapturedOutput();
      writeLine(`[r-contract] PASS ${phase.label} in ${formattedSeconds(elapsed)}`);
      resolvePhase();
    });
  });
}

export async function runRContractPhases(phases, options = {}) {
  const {
    jobs = 1,
    writeLine = (line) => process.stdout.write(`${line}\n`),
    terminationSignal,
    ...phaseOptions
  } = options;
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > MAX_R_CONTRACT_JOBS) {
    throw new RangeError(`R contract jobs must be an integer between 1 and ${MAX_R_CONTRACT_JOBS}.`);
  }
  const failures = [];
  const concurrency = Math.min(jobs, Math.max(1, phases.length));
  const bufferOutput = concurrency > 1 ? (phaseOptions.bufferOutput ?? true) : (phaseOptions.bufferOutput ?? false);
  let nextIndex = 0;
  let interruptedBeforePhaseId;

  const runWorker = async () => {
    while (nextIndex < phases.length) {
      const phase = phases[nextIndex];
      nextIndex += 1;
      if (terminationSignal?.aborted) {
        if (interruptedBeforePhaseId === undefined) {
          interruptedBeforePhaseId = phase.id;
          failures.push(new Error(`[r-contract] INTERRUPTED before ${phase.id} by ${terminationSignal.reason}.`));
        }
        return;
      }
      try {
        await runPhase(phase, { ...phaseOptions, bufferOutput, writeLine, terminationSignal });
      } catch (error) {
        const normalized = error instanceof Error ? error : new Error(String(error));
        failures.push(normalized);
        writeLine(`[r-contract] RECORDED ${phase.id}: ${normalized.message}`);
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  if (interruptedBeforePhaseId !== undefined) {
    throw new AggregateError(
      failures,
      `[r-contract] stopped before ${interruptedBeforePhaseId} because the runner received an external termination signal.`
    );
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `[r-contract] ${failures.length} of ${phases.length} selected phases failed.`);
  }
}

function defaultRContractJobs(env = process.env) {
  const configured = env.OPEN_WRANGLER_R_CONTRACT_JOBS?.trim();
  if (configured) {
    return parseJobsValue(configured, "OPEN_WRANGLER_R_CONTRACT_JOBS");
  }
  return Math.min(DEFAULT_MAX_R_CONTRACT_JOBS, Math.max(1, availableParallelism()));
}

async function main() {
  const selection = parseRContractSelection(process.argv.slice(2));
  const jobs = selection.jobs ?? defaultRContractJobs();
  const rscript = resolveExecutable(process.env.RSCRIPT ?? "Rscript");
  const r = resolveExecutable(process.env.R ?? "R");
  const phases = createRContractPhases({ environment: process.env, r, rscript });
  const selected = selectRContractPhases(phases, selection);
  const ordered = orderRContractPhases(selected, selection.seed);
  if (selection.seed !== undefined) {
    process.stdout.write(`[r-contract] ORDER seed ${selection.seed}: ${ordered.map(({ id }) => id).join(", ")}\n`);
  }
  if (jobs > 1 && ordered.length > 1) {
    process.stdout.write(
      `[r-contract] CONCURRENCY ${Math.min(jobs, ordered.length)} jobs across ${ordered.length} phases\n`
    );
  }
  const termination = new AbortController();
  const handlers = new Map(
    ["SIGINT", "SIGTERM"].map((signal) => [
      signal,
      () => {
        if (!termination.signal.aborted) termination.abort(signal);
      }
    ])
  );
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    await runRContractPhases(ordered, { jobs, terminationSignal: termination.signal });
  } finally {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((error) => {
    process.stderr.write(`${inspect(error)}\n`);
    process.exitCode = 1;
  });
}
