import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  prepareJupyterAcceptanceREnvironment,
  rAcceptancePackageRecordMatches
} from "./jupyter-acceptance-environment.mjs";
import { runBoundedEditorCommand } from "./editor-acceptance.mjs";
import {
  createEditorAcceptancePrivateRootReceipt,
  removeEditorAcceptancePrivateRoot
} from "./packaged-editor-orchestration.mjs";
import { createRContractPhases, selectRContractPhases } from "./run-r-contract-tests.mjs";

const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", maxBuffer: 4096 }).trim();
if (!/^[0-9a-f]{40}$/u.test(checkout) || checkout !== process.env.GITHUB_SHA) {
  throw new Error("R source qualification must use the workflow's exact checkout.");
}
console.log(`R source checkout: ${checkout}; Node ${process.version}; ${process.platform}/${process.arch}`);

const parent = realpathSync(process.env.RUNNER_TEMP);
const privateRoot = mkdtempSync(join(parent, "openwrangler-r-source-"));
const receipt = createEditorAcceptancePrivateRootReceipt(privateRoot, { containedBy: parent });
const prepared = await prepareJupyterAcceptanceREnvironment(
  join(privateRoot, "r"),
  process.env.OPEN_WRANGLER_TEST_RSCRIPT,
  { containedBy: privateRoot, purpose: "source-contracts" }
);
const environment = prepared.dependencyProbe.input.environment;
const runtime = await runBoundedEditorCommand(
  {
    executable: prepared.dependencyProbe.input.executable,
    args: [
      "--vanilla",
      "-e",
      'cat(R.version.string, R.version$platform, Sys.info()[["sysname"]], Sys.info()[["machine"]], sep = "\\n")'
    ],
    environment,
    label: "R source qualification runtime identity"
  },
  prepared.dependencyProbe.options
);
console.log(runtime.stdout);
await runBoundedEditorCommand(prepared.dependencyInstall.input, prepared.dependencyInstall.options);
const probe = await runBoundedEditorCommand(prepared.dependencyProbe.input, prepared.dependencyProbe.options);
if (!rAcceptancePackageRecordMatches(probe.stdout, prepared.packageRecord)) {
  throw new Error("R source qualification did not resolve its reviewed private package versions.");
}
console.log(`R source packages:\n${prepared.packageRecord}`);

const phases = createRContractPhases({
  environment,
  r: prepared.rExecutable,
  rscript: prepared.dependencyProbe.input.executable
});
// These trusted cases never start child processes. Broad process tests stay in native R CI.
for (const id of ["kernel:numeric-portability", "kernel:csv-import"]) {
  const [phase] = selectRContractPhases(phases, { kind: "phase", id });
  const startedAt = performance.now();
  const output = execFileSync(phase.command, phase.args, {
    env: phase.environment,
    encoding: "utf8",
    timeout: phase.timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 2 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
  console.log(output);
  console.log(`${id} passed in ${((performance.now() - startedAt) / 1000).toFixed(1)} s.`);
}
// Preparation and both exact R children have succeeded; any earlier failure retains this root.
removeEditorAcceptancePrivateRoot(receipt, { processTreeVerifiedStopped: true, privatePathsVerified: true });
