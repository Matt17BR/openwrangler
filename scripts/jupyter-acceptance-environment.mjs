import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  createEditorAcceptanceEnvironment,
  EDITOR_COMMAND_OUTPUT_MAX_BYTES,
  readBoundedAcceptanceText,
  runBoundedEditorCommand
} from "./editor-acceptance.mjs";
import {
  assertEditorAcceptancePrivateRootReceipt,
  createEditorAcceptancePrivateRootReceipt
} from "./packaged-editor-orchestration.mjs";
import {
  CATEGORICAL_R_JUPYTER_SELECTOR,
  CORE_R_JUPYTER_SELECTOR,
  VALUE_R_JUPYTER_SELECTOR,
  PIVOT_WIDER_R_JUPYTER_SELECTOR
} from "./packaged-r-journey.mjs";
import { acquireExactArtifact } from "./r-editor-acceptance-tooling.mjs";

const CORE_DEPENDENCIES = Object.freeze(["ipykernel", "jupyter-client", "pandas"]);
const NOTEBOOK_DEPENDENCIES = Object.freeze([...CORE_DEPENDENCIES, "polars", "duckdb", "pytz"]);
const DEPENDENCIES = Object.freeze(["ipykernel", "pandas", "polars", "duckdb", "pyspark"]);
const BINARY_DEPENDENCIES = Object.freeze([
  "ipykernel",
  "pandas",
  "polars",
  "duckdb",
  "py4j",
  "pyarrow",
  "grpcio",
  "grpcio-status",
  "googleapis-common-protos",
  "protobuf",
  "zstandard"
]);
const RELEASED_JUPYTER_COMPATIBILITY_VERSIONS = Object.freeze({
  ipykernel: "6.30.1",
  "jupyter-client": "8.9.1",
  pandas: "2.3.3",
  polars: "1.35.2",
  duckdb: "1.5.4",
  pytz: "2026.3.post1",
  pyspark: "4.2.0",
  py4j: "0.10.9.9",
  pyarrow: "25.0.0",
  grpcio: "1.83.0",
  "grpcio-status": "1.83.0",
  "googleapis-common-protos": "1.75.0",
  protobuf: "7.35.1",
  zstandard: "0.25.0"
});
const RELEASED_PYSPARK_STABLE_DISTRIBUTION = validatePySparkArtifactReceipt({
  filename: "pyspark-4.2.0.tar.gz",
  mode: "stable-qualification",
  package: "pyspark",
  schemaVersion: 1,
  sha256: "5ad689d53570ee1674193fd4f9bda065f0db3be9363a27d2a3406cc457b70b61",
  size: 450129423,
  url: "https://files.pythonhosted.org/packages/c3/33/c987434f5d50aa802779a004ca0fd45ee4350caab50554ad7283d5a22b50/pyspark-4.2.0.tar.gz",
  version: RELEASED_JUPYTER_COMPATIBILITY_VERSIONS.pyspark
});
export const RELEASED_PYSPARK_PRERELEASE_DENIAL_DISTRIBUTION = validatePySparkArtifactReceipt(
  JSON.parse(readFileSync(new URL("../fixtures/pyspark-prerelease-distribution.json", import.meta.url), "utf8"))
);
export const RELEASED_PYSPARK_PRERELEASE_DENIAL_VERSION = RELEASED_PYSPARK_PRERELEASE_DENIAL_DISTRIBUTION.version;
const BOUNDED_PYTHON_VERSION =
  /^(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:(?:a|b|rc)[0-9]+)?(?:(?:\.post|\.dev)[0-9]+)*(?:\+[a-z0-9]+(?:[._-][a-z0-9]+)*)?$/iu;
const BOUNDED_JAVA_VERSION = /^[0-9][0-9A-Za-z._+-]{0,127}$/u;
const MINIMUM_PYSPARK_JAVA_MAJOR = 17;
const REMOTE_JUPYTER_DESCRIPTOR_PROTOCOL = "openwrangler-remote-jupyter-v1";
const REMOTE_JUPYTER_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const REMOTE_JUPYTER_TOKEN = /^owr_[A-Za-z0-9_-]{39}$/u;
const REMOTE_JUPYTER_DESCRIPTOR_MAX_BYTES = 2_048;
const R_ACCEPTANCE_PRIMARY_SNAPSHOT = "2026-03-10";
const R_ACCEPTANCE_SUPPLEMENTAL_SNAPSHOT = "2026-06-01";
export const R_ACCEPTANCE_REPOSITORY = `https://p3m.dev/cran/${R_ACCEPTANCE_PRIMARY_SNAPSHOT}`;
export const R_ACCEPTANCE_SUPPLEMENTAL_REPOSITORY = `https://p3m.dev/cran/${R_ACCEPTANCE_SUPPLEMENTAL_SNAPSHOT}`;
export const R_ACCEPTANCE_PACKAGE_VERSIONS = Object.freeze({
  IRkernel: "1.3.2",
  jsonlite: "2.0.0",
  rlang: "1.1.7",
  Rcpp: "1.1.1",
  languageserver: "0.3.17",
  rmarkdown: "2.30",
  knitr: "1.51",
  tibble: "3.3.1",
  "data.table": "1.18.2.1",
  collapse: "2.1.7",
  nanoparquet: "0.5.1",
  arrow: "23.0.1.1",
  clock: "0.7.4",
  readxl: "1.4.5",
  bit64: "4.6.0.1", // packageVersion() renders the archive's 4.6.0-1 with dots.
  dplyr: "1.2.1"
});
const R_ACCEPTANCE_MACOS_COLLAPSE_BINARY = Object.freeze({
  version: "2.1.9",
  fileName: "collapse_2.1.9.tgz",
  url: "https://cran.r-project.org/bin/macosx/big-sur-arm64/contrib/4.5/collapse_2.1.9.tgz",
  bytes: 7_884_470,
  sha256: "a3b4d16449c206896bcd8e1b1eddfd0ac1b30babc6e678d6f6865f3a04619087"
});
const R_ACCEPTANCE_KERNEL_ID = "openwrangler-r-acceptance";
const R_ACCEPTANCE_KERNEL_DISPLAY_NAME = "R (Open Wrangler)";
const QUARTO_PYTHON_ACCEPTANCE_KERNEL_ID = "python3";
const QUARTO_PYTHON_ACCEPTANCE_KERNEL_DISPLAY_NAME = "Python (Open Wrangler Quarto)";
const R_ACCEPTANCE_BOOTSTRAP_STAGES = Object.freeze([
  "entered",
  "library-ready",
  "irkernel-loaded",
  "main-entered",
  "main-error",
  "main-returned"
]);
const rAcceptanceBootstrapReceipts = new WeakMap();
const R_ACCEPTANCE_EXECUTABLE_PROBE_TIMEOUT_MS = 300_000;
const R_ACCEPTANCE_KERNEL_PROBE = String.raw`
import os, subprocess, sys, time
stage, manager, client, succeeded = "start", None, None, False
try:
    from jupyter_client import KernelManager
    from jupyter_client.kernelspec import KernelSpec, KernelSpecManager, NoSuchKernel
    class ExactKernelSpecManager(KernelSpecManager):
        def __init__(self, exact_name, exact_spec):
            super().__init__(ensure_native_kernel=False, allowed_kernelspecs={exact_name})
            self._exact_name, self._exact_spec = exact_name, exact_spec
        def get_kernel_spec(self, kernel_name):
            if kernel_name != self._exact_name: raise NoSuchKernel(kernel_name)
            return self._exact_spec
    kernel_id, kernel_spec_path, connection_file, private_cwd = sys.argv[1:]
    kernel_spec = KernelSpec.from_resource_dir(os.path.dirname(kernel_spec_path))
    specs = ExactKernelSpecManager(kernel_id, kernel_spec)
    manager = KernelManager(kernel_name=kernel_id, kernel_spec_manager=specs, connection_file=connection_file)
    if manager.kernel_spec is not kernel_spec: raise RuntimeError("kernel spec mismatch")
    manager.start_kernel(cwd=private_cwd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    stage = "ready"
    client = manager.blocking_client(); client.start_channels(); client.wait_for_ready(timeout=12)
    stage = "execute"
    request = client.execute("cat(\"__OW_RELEASED_R_KERNEL__\", as.character(getRversion()), '\\n', sep = '')", store_history=False, allow_stdin=False, stop_on_error=True)
    deadline, marker = time.monotonic() + 8, False
    while time.monotonic() < deadline:
        message = client.get_iopub_msg(timeout=max(0.01, deadline - time.monotonic()))
        if message.get("parent_header", {}).get("msg_id") != request: continue
        kind, content = message.get("header", {}).get("msg_type"), message.get("content", {})
        if kind == "stream" and content.get("name") == "stdout":
            marker = content.get("text", "").startswith("__OW_RELEASED_R_KERNEL__")
        elif kind == "error": raise RuntimeError("kernel error")
        elif kind == "status" and content.get("execution_state") == "idle":
            if not marker: raise RuntimeError("missing marker")
            succeeded = True; break
except BaseException: pass
finally:
    try:
        if client is not None: client.stop_channels()
        if manager is not None and manager.has_kernel: manager.shutdown_kernel(now=True)
    except BaseException:
        stage, succeeded = "cleanup", False
sys.stdout.write("OPEN_WRANGLER_R_KERNEL_" + ("READY" if succeeded else "FAILED:" + stage) + "\n")
`.trimStart();
const QUARTO_PYTHON_ACCEPTANCE_KERNEL_PROBE = String.raw`
import os, stat, subprocess, sys, time
stage, process, client, connection_identity, succeeded = "start", None, None, None, False
try:
    from jupyter_client import __version__ as jupyter_client_version
    from jupyter_client.blocking.client import BlockingKernelClient
    from jupyter_client.connect import write_connection_file
    from jupyter_client.kernelspec import KernelSpec
    if jupyter_client_version != "8.9.1": raise RuntimeError("jupyter-client version mismatch")
    kernel_id, kernel_spec_path, connection_file, private_cwd = sys.argv[1:]
    kernel_spec = KernelSpec.from_resource_dir(os.path.dirname(kernel_spec_path))
    if kernel_id != "python3": raise RuntimeError("kernel id mismatch")
    if sum(value.count("{connection_file}") for value in kernel_spec.argv) != 1: raise RuntimeError("connection placeholder mismatch")
    command = [value.replace("{connection_file}", connection_file) for value in kernel_spec.argv]
    if command[1:] != ["-I", "-m", "ipykernel_launcher", "-f", connection_file]: raise RuntimeError("kernel argv mismatch")
    if not os.path.samefile(command[0], sys.executable): raise RuntimeError("kernel interpreter mismatch")
    connection_key = os.urandom(32).hex().encode("ascii")
    _, connection_info = write_connection_file(
        fname=connection_file, ip="127.0.0.1", key=connection_key, kernel_name=kernel_id
    )
    connection_stat = os.lstat(connection_file)
    if not stat.S_ISREG(connection_stat.st_mode) or connection_stat.st_nlink != 1:
        raise RuntimeError("connection file identity invalid")
    if os.name == "posix" and connection_stat.st_mode & 0o777 != 0o600:
        raise RuntimeError("connection file mode invalid")
    connection_identity = (connection_stat.st_dev, connection_stat.st_ino, connection_stat.st_mode, connection_stat.st_nlink, connection_stat.st_size, connection_stat.st_mtime_ns, connection_stat.st_ctime_ns)
    kernel_environment = os.environ.copy(); kernel_environment.update(kernel_spec.env or {})
    process = subprocess.Popen(
        command,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=private_cwd,
        env=kernel_environment,
        close_fds=True,
        start_new_session=False,
        creationflags=0,
    )
    if process.poll() is not None: raise RuntimeError("kernel exited during launch")
    if os.name == "posix" and os.getpgid(process.pid) != os.getpgrp(): raise RuntimeError("kernel escaped owned process group")
    client = BlockingKernelClient(); client.load_connection_info(connection_info); client.start_channels(); client.wait_for_ready(timeout=12)
    stage = "execute"
    code = "import pandas as pd\nframe = pd.DataFrame({'city': ['Berlin', 'Oslo'], 'value': [1, 2]})\nassert frame.shape == (2, 2) and list(frame.columns) == ['city', 'value']\nprint('__OW_QUARTO_PYTHON_KERNEL__:2:city,value')"
    request = client.execute(code, store_history=False, allow_stdin=False, stop_on_error=True)
    deadline, output = time.monotonic() + 8, ""
    while time.monotonic() < deadline:
        message = client.get_iopub_msg(timeout=max(0.01, deadline - time.monotonic()))
        if message.get("parent_header", {}).get("msg_id") != request: continue
        kind, content = message.get("header", {}).get("msg_type"), message.get("content", {})
        if kind == "stream" and content.get("name") == "stdout":
            output += content.get("text", "")
            if len(output) > 128: raise RuntimeError("oversized marker")
        elif kind == "error": raise RuntimeError("kernel error")
        elif kind == "status" and content.get("execution_state") == "idle":
            if output != "__OW_QUARTO_PYTHON_KERNEL__:2:city,value\n": raise RuntimeError("missing marker")
            succeeded = True; break
except BaseException: pass
finally:
    cleanup_failed = False
    try:
        if client is not None: client.stop_channels()
    except BaseException:
        cleanup_failed = True
    try:
        if process is not None and process.poll() is None:
            process.terminate()
            try: process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill(); process.wait(timeout=2)
        if process is not None and process.poll() is None: raise RuntimeError("kernel process survived cleanup")
    except BaseException:
        cleanup_failed = True
    try:
        if connection_identity is None:
            if os.path.lexists(connection_file): raise RuntimeError("unowned connection file")
        else:
            connection_stat = os.lstat(connection_file)
            current_identity = (connection_stat.st_dev, connection_stat.st_ino, connection_stat.st_mode, connection_stat.st_nlink, connection_stat.st_size, connection_stat.st_mtime_ns, connection_stat.st_ctime_ns)
            if current_identity != connection_identity: raise RuntimeError("connection file identity changed")
            os.unlink(connection_file)
            if os.path.lexists(connection_file): raise RuntimeError("connection file survived cleanup")
    except BaseException:
        cleanup_failed = True
    if cleanup_failed:
        stage, succeeded = "cleanup", False
sys.stdout.write("OPEN_WRANGLER_QUARTO_PYTHON_KERNEL_" + ("READY" if succeeded else "FAILED:" + stage) + "\n")
`.trimStart();
const jupyterAcceptanceKernelPythonReceipts = new Map();
const quartoPythonKernelReceipts = new WeakMap();

function rAcceptanceKernelBootstrap(libraryDir, stagePath) {
  const libraryLiteral = JSON.stringify(libraryDir.replaceAll("\\", "/"));
  const stageLiteral = JSON.stringify(stagePath.replaceAll("\\", "/"));
  return `local({
  .ow_stage_path <- ${stageLiteral}
  .ow_stage <- function(value) cat(value, "\\n", file = .ow_stage_path, append = TRUE, sep = "")
  .ow_stage("entered")
  .ow_library <- normalizePath(${libraryLiteral}, winslash = "/", mustWork = TRUE)
  .libPaths(unique(c(.ow_library, .libPaths())))
  if (!identical(normalizePath(.libPaths()[[1L]], winslash = "/", mustWork = TRUE), .ow_library)) {
    stop("Open Wrangler R acceptance library is not first.")
  }
  .ow_stage("library-ready")
  .ow_namespace <- loadNamespace("IRkernel", lib.loc = .ow_library)
  .ow_stage("irkernel-loaded")
  .ow_stage("main-entered")
  tryCatch(
    get("main", envir = .ow_namespace, inherits = FALSE)(),
    error = function(error) {
      .ow_stage("main-error")
      stop(error)
    }
  )
  .ow_stage("main-returned")
})
`;
}
const R_ACCEPTANCE_EXECUTABLE_PROBE = [
  '.ow_r <- file.path(R.home("bin"), if (.Platform$OS.type == "windows") "R.exe" else "R")',
  'cat(paste(c(normalizePath(.ow_r, winslash = "/", mustWork = TRUE), as.character(getRversion()), R.version$platform), collapse = "\\n"), sep = "")'
].join("\n");
const R_ACCEPTANCE_PROBE = [
  ".ow_packages <- names(.ow_expected)",
  '.ow_library <- normalizePath(Sys.getenv("R_LIBS_USER"), winslash = "/", mustWork = TRUE)',
  ".ow_locations <- vapply(.ow_packages, function(.ow_package) {",
  "  .ow_location <- find.package(.ow_package, lib.loc = .ow_library, quiet = TRUE)",
  '  if (length(.ow_location) == 1L) .ow_location else ""',
  "}, character(1L), USE.NAMES = FALSE)",
  'if (any(!nzchar(.ow_locations))) quit(save = "no", status = 10L)',
  ".ow_versions <- vapply(.ow_packages, function(.ow_package) {",
  "  as.character(utils::packageVersion(.ow_package, lib.loc = .ow_library))",
  "}, character(1L), USE.NAMES = FALSE)",
  "if (!identical(.ow_versions, unname(.ow_expected))) {",
  "  .ow_mismatches <- which(.ow_versions != unname(.ow_expected))",
  "  cat(sprintf('%s: expected %s, actual %s',",
  "    .ow_packages[.ow_mismatches], substr(unname(.ow_expected)[.ow_mismatches], 1L, 64L),",
  "    substr(.ow_versions[.ow_mismatches], 1L, 64L)), sep = '\\n', file = stderr())",
  '  quit(save = "no", status = 11L)',
  "}",
  ".ow_loadable <- vapply(.ow_packages, function(.ow_package) {",
  "  tryCatch({",
  "    loadNamespace(.ow_package, lib.loc = .ow_library)",
  "    TRUE",
  "  }, error = function(...) FALSE)",
  "}, logical(1L), USE.NAMES = FALSE)",
  'if (any(!.ow_loadable)) quit(save = "no", status = 12L)'
].join("\n");
const R_ACCEPTANCE_COLLAPSE_PROBE = [
  ".ow_row_count <- 1205L",
  ".ow_collapse_input <- data.frame(",
  "  row_id = seq_len(.ow_row_count),",
  "  group = c(rep('A', 602L), rep('B', .ow_row_count - 602L)),",
  "  score = as.numeric(seq_len(.ow_row_count)),",
  "  label = sprintf('row-%04d', seq_len(.ow_row_count)),",
  "  fractional_score = ifelse(seq_len(.ow_row_count) %% 2L == 0L, -as.numeric(seq_len(.ow_row_count)) - 0.25, as.numeric(seq_len(.ow_row_count)) + 0.25),",
  "  check.names = FALSE,",
  "  stringsAsFactors = FALSE",
  ")",
  "for (.ow_column_index in seq_len(20L)) {",
  "  .ow_collapse_input[[sprintf('extra_%02d', .ow_column_index)]] <- sprintf('value-%02d-%04d', .ow_column_index, seq_len(.ow_row_count))",
  "}",
  ".ow_collapse_input$extra_20[1L] <- NA_character_",
  ".ow_collapse_input$fractional_score[603L] <- NA_real_",
  "row.names(.ow_collapse_input) <- sprintf('case-%04d', seq_len(.ow_row_count))",
  ".ow_collapse_stage <- function(.ow_stage) {",
  "  cat('OPEN_WRANGLER_R_COLLAPSE_PROBE:', .ow_stage, '\\n', sep = '', file = stderr())",
  "  flush(stderr())",
  "}",
  ".ow_collapse_stage('qDF')",
  ".ow_qdf <- tryCatch(",
  "  suppressMessages(suppressWarnings(collapse::qDF(.ow_collapse_input))),",
  "  error = function(...) NULL",
  ")",
  'if (!inherits(.ow_qdf, "data.frame")) quit(save = "no", status = 13L)',
  ".ow_collapse_stage('qTBL')",
  ".ow_qtbl <- tryCatch(",
  "  suppressMessages(suppressWarnings(collapse::qTBL(.ow_collapse_input))),",
  "  error = function(...) NULL",
  ")",
  'if (!inherits(.ow_qtbl, "tbl_df")) quit(save = "no", status = 14L)',
  ".ow_collapse_stage('qDT')",
  ".ow_qdt <- tryCatch(",
  "  suppressMessages(suppressWarnings(collapse::qDT(.ow_collapse_input))),",
  "  error = function(...) NULL",
  ")",
  'if (!inherits(.ow_qdt, "data.table")) quit(save = "no", status = 15L)',
  ".ow_collapse_stage('fgroup_by')",
  ".ow_grouped <- tryCatch(",
  "  suppressMessages(suppressWarnings(collapse::fgroup_by(.ow_qdf, group))),",
  "  error = function(...) NULL",
  ")",
  'if (!inherits(.ow_grouped, "grouped_df")) quit(save = "no", status = 16L)',
  ".ow_collapse_stage('findex_by')",
  ".ow_indexed <- tryCatch(",
  "  suppressMessages(suppressWarnings(collapse::findex_by(.ow_qdf, group, row_id))),",
  "  error = function(...) NULL",
  ")",
  'if (!inherits(.ow_indexed, "indexed_frame")) quit(save = "no", status = 17L)'
].join("\n");
const UBUNTU_R_DISTRIBUTIONS = new Map([
  ["24.04", "noble"],
  ["26.04", "resolute"]
]);

export function rAcceptanceRepositories(platform = process.platform, osReleaseText) {
  if (platform === "linux") {
    let text = osReleaseText;
    if (text === undefined) {
      try {
        text = readFileSync("/etc/os-release", "utf8");
      } catch {
        text = "";
      }
    }
    const host = new Map();
    for (const line of text.split(/\r?\n/u)) {
      const match = /^(ID|VERSION_ID)=(["']?)([^"']*)\2$/u.exec(line);
      if (match) host.set(match[1], match[3]);
    }
    const distribution = host.get("ID") === "ubuntu" ? UBUNTU_R_DISTRIBUTIONS.get(host.get("VERSION_ID")) : undefined;
    if (distribution) {
      return Object.freeze({
        repository: `https://p3m.dev/cran/__linux__/${distribution}/${R_ACCEPTANCE_PRIMARY_SNAPSHOT}`,
        supplementalRepository: `https://p3m.dev/cran/__linux__/${distribution}/${R_ACCEPTANCE_SUPPLEMENTAL_SNAPSHOT}`
      });
    }
  }
  if (["linux", "darwin", "win32"].includes(platform)) {
    return Object.freeze({
      repository: R_ACCEPTANCE_REPOSITORY,
      supplementalRepository: R_ACCEPTANCE_SUPPLEMENTAL_REPOSITORY
    });
  }
  throw new Error(`Released-Jupyter R acceptance does not support ${JSON.stringify(platform)}.`);
}

function rAcceptanceInstall({ repository, supplementalRepository }, platform, packages, collapseBinaryPath) {
  const supplementalPackages = ["collapse", "nanoparquet", "dplyr"].filter((packageName) =>
    packages.includes(packageName)
  );
  const binarySupplementalPackages = supplementalPackages.filter(
    (packageName) => platform !== "darwin" || packageName !== "collapse"
  );
  const nativeCollapseInstall =
    platform === "darwin" && packages.includes("collapse")
      ? [
          '.ow_install_started <- proc.time()[["elapsed"]]',
          ...(collapseBinaryPath
            ? [
                "utils::install.packages(",
                `  ${JSON.stringify(collapseBinaryPath)},`,
                "  lib = .ow_library,",
                "  repos = NULL,",
                '  type = "mac.binary",',
                "  dependencies = FALSE,",
                "  quiet = TRUE",
                ")"
              ]
            : [
                'Sys.setenv(MAKEFLAGS = "-s -j2")',
                "utils::install.packages(",
                '  "collapse",',
                "  lib = .ow_library,",
                `  repos = ${JSON.stringify(supplementalRepository)},`,
                '  type = "source",',
                "  dependencies = NA,",
                "  quiet = TRUE",
                ")"
              ]),
          `cat(sprintf("OPEN_WRANGLER_R_INSTALL:macos-collapse-${collapseBinaryPath ? "binary" : "source"}:%d\\n", as.integer(round(1000 * (proc.time()[["elapsed"]] - .ow_install_started)))))`
        ]
      : [];
  return [
    platform === "linux" ? 'Sys.setenv(MAKEFLAGS = "-s -j2")' : 'Sys.setenv(MAKEFLAGS = "-s")',
    ...(platform === "linux" && repository.includes("/__linux__/")
      ? [
          'options(HTTPUserAgent = sprintf("R/%s R (%s)", getRversion(), paste(getRversion(), R.version["platform"], R.version["arch"], R.version["os"])))'
        ]
      : []),
    `.ow_packages <- c(${packages.map((packageName) => JSON.stringify(packageName)).join(", ")})`,
    `.ow_supplemental_packages <- c(${supplementalPackages.map((packageName) => JSON.stringify(packageName)).join(", ")})`,
    `.ow_binary_supplemental_packages <- c(${binarySupplementalPackages.map((packageName) => JSON.stringify(packageName)).join(", ")})`,
    ".ow_core_packages <- setdiff(.ow_packages, .ow_supplemental_packages)",
    '.ow_library <- normalizePath(Sys.getenv("R_LIBS_USER"), winslash = "/", mustWork = TRUE)',
    '.ow_install_started <- proc.time()[["elapsed"]]',
    "utils::install.packages(",
    "  .ow_core_packages,",
    "  lib = .ow_library,",
    `  repos = ${JSON.stringify(repository)},`,
    "  dependencies = NA,",
    "  quiet = TRUE",
    ")",
    'cat(sprintf("OPEN_WRANGLER_R_INSTALL:core:%d\\n", as.integer(round(1000 * (proc.time()[["elapsed"]] - .ow_install_started)))))',
    '.ow_install_started <- proc.time()[["elapsed"]]',
    ...(binarySupplementalPackages.length > 0
      ? [
          "utils::install.packages(",
          "  .ow_binary_supplemental_packages,",
          "  lib = .ow_library,",
          `  repos = ${JSON.stringify(supplementalRepository)},`,
          "  dependencies = NA,",
          "  quiet = TRUE",
          ")"
        ]
      : []),
    'cat(sprintf("OPEN_WRANGLER_R_INSTALL:supplemental:%d\\n", as.integer(round(1000 * (proc.time()[["elapsed"]] - .ow_install_started)))))',
    ...nativeCollapseInstall
  ].join("\n");
}

export function createRemoteJupyterAcceptanceToken(randomBytesImpl = randomBytes) {
  if (typeof randomBytesImpl !== "function") {
    throw new TypeError("Remote Jupyter acceptance requires one cryptographic random source.");
  }
  const entropy = randomBytesImpl(30);
  if (!Buffer.isBuffer(entropy) || entropy.length !== 30) {
    throw new Error("Remote Jupyter acceptance did not receive its exact private-token entropy.");
  }
  const token = `owr_${entropy.toString("base64url").slice(0, 39)}`;
  if (!REMOTE_JUPYTER_TOKEN.test(token)) {
    throw new Error("Remote Jupyter acceptance could not create its bounded private token.");
  }
  return token;
}

export function acceptancePythonForPhase(phase, testPython, jupyterKernelPython) {
  if (
    phase === "jupyter-deny" ||
    phase === "jupyter-allow" ||
    phase === "jupyter-pyspark" ||
    phase === "jupyter-coexist-open-select" ||
    phase === "jupyter-coexist-open-restart" ||
    phase === "jupyter-coexist-data-select" ||
    phase === "jupyter-coexist-data-restart"
  ) {
    if (
      typeof jupyterKernelPython !== "string" ||
      !isAbsolute(jupyterKernelPython) ||
      /[\0\r\n]/u.test(jupyterKernelPython)
    ) {
      throw new Error("Released-Jupyter acceptance requires its dedicated private kernel interpreter.");
    }
    return jupyterKernelPython;
  }
  return testPython;
}

export async function createJupyterAcceptanceKernelPython(
  directory,
  basePython,
  {
    containedBy,
    environment = createEditorAcceptanceEnvironment(),
    platform = process.platform,
    includePySpark = true,
    pysparkDistribution = RELEASED_PYSPARK_STABLE_DISTRIBUTION,
    acquirePySparkArtifact = acquireVerifiedPySparkArtifact,
    runCommand = runBoundedEditorCommand
  } = {}
) {
  validateJupyterAcceptanceKernelPythonInput(directory, basePython, containedBy, runCommand, acquirePySparkArtifact);
  if (typeof includePySpark !== "boolean") {
    throw new Error("Released-Jupyter acceptance requires an explicit PySpark provisioning decision.");
  }
  let exactPySparkDistribution;
  if (includePySpark) {
    if (platform !== process.platform || platform !== "linux") {
      throw new Error("Released-Jupyter PySpark acceptance requires Linux descriptor isolation before setup.");
    }
    exactPySparkDistribution = validateReleasedPySparkDistribution(pysparkDistribution);
    const java = await probeJupyterAcceptanceJava({ environment, runCommand });
    console.log(`Released-Jupyter PySpark Java preflight passed: Java ${java.version} (major ${java.major}).`);
  }
  return createJupyterAcceptanceKernelPythonEnvironment(directory, basePython, {
    containedBy,
    environment,
    platform,
    acquirePySparkArtifact,
    pysparkDistribution: exactPySparkDistribution,
    runCommand,
    includePySpark,
    binaryDependencies: includePySpark ? BINARY_DEPENDENCIES : NOTEBOOK_DEPENDENCIES,
    dependencies: includePySpark ? DEPENDENCIES : NOTEBOOK_DEPENDENCIES,
    labels: Object.freeze({
      create: "Released-Jupyter private kernel environment creation",
      install: "Released-Jupyter private kernel binary dependency installation",
      pysparkInstall: "Released-Jupyter private kernel PySpark installation",
      finalProbe: "Released-Jupyter private kernel dependency probe",
      compatibility: "Released-Jupyter private kernel"
    })
  });
}

export async function createJupyterAcceptanceCoreKernelPython(
  directory,
  basePython,
  {
    containedBy,
    environment = createEditorAcceptanceEnvironment(),
    platform = process.platform,
    runCommand = runBoundedEditorCommand
  } = {}
) {
  validateJupyterAcceptanceKernelPythonInput(directory, basePython, containedBy, runCommand);
  return createJupyterAcceptanceKernelPythonEnvironment(directory, basePython, {
    containedBy,
    environment,
    platform,
    runCommand,
    includePySpark: false,
    binaryDependencies: CORE_DEPENDENCIES,
    dependencies: CORE_DEPENDENCIES,
    labels: Object.freeze({
      create: "Core Jupyter private kernel environment creation",
      install: "Core Jupyter private kernel dependency installation",
      finalProbe: "Core Jupyter private kernel dependency probe",
      compatibility: "Core Jupyter private kernel"
    })
  });
}

function validateJupyterAcceptanceKernelPythonInput(
  directory,
  basePython,
  containedBy,
  runCommand,
  acquirePySparkArtifact
) {
  if (
    typeof directory !== "string" ||
    !isAbsolute(directory) ||
    /[\0\r\n]/u.test(directory) ||
    existsSync(directory) ||
    typeof containedBy !== "string" ||
    !isAbsolute(containedBy) ||
    /[\0\r\n]/u.test(containedBy) ||
    typeof basePython !== "string" ||
    !isAbsolute(basePython) ||
    /[\0\r\n]/u.test(basePython) ||
    !existsSync(basePython) ||
    typeof runCommand !== "function" ||
    (acquirePySparkArtifact !== undefined && typeof acquirePySparkArtifact !== "function")
  ) {
    throw new Error(
      "Released-Jupyter acceptance requires a new contained private environment and an existing absolute base interpreter."
    );
  }
}

async function createJupyterAcceptanceKernelPythonEnvironment(
  directory,
  basePython,
  {
    containedBy,
    environment,
    platform,
    runCommand,
    includePySpark,
    binaryDependencies,
    dependencies,
    labels,
    pysparkDistribution,
    acquirePySparkArtifact
  }
) {
  mkdirSync(directory, { recursive: false, mode: 0o700 });
  const directoryReceipt = createEditorAcceptancePrivateRootReceipt(directory, { containedBy });
  const venvDirectory = resolve(directory, "v");
  await runCommand(
    {
      executable: basePython,
      args: ["-I", "-m", "venv", venvDirectory],
      environment,
      label: labels.create
    },
    { timeoutMs: 60_000 }
  );
  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
  const kernelPython =
    platform === "win32" ? resolve(venvDirectory, "Scripts", "python.exe") : resolve(venvDirectory, "bin", "python");
  if (!existsSync(kernelPython)) {
    throw new Error("Released-Jupyter private kernel environment did not create its interpreter.");
  }
  await runCommand(
    {
      executable: kernelPython,
      args: [
        "-I",
        "-m",
        "pip",
        "--isolated",
        "install",
        "--disable-pip-version-check",
        "--no-input",
        "--no-warn-script-location",
        "--no-cache-dir",
        "--only-binary=:all:",
        ...binaryDependencies.map(
          (dependency) => `${dependency}==${RELEASED_JUPYTER_COMPATIBILITY_VERSIONS[dependency]}`
        )
      ],
      environment,
      label: labels.install
    },
    { timeoutMs: 240_000 }
  );
  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
  if (includePySpark) {
    let acquiredArtifact;
    let installFailure;
    try {
      acquiredArtifact = await acquirePySparkArtifact(directory, pysparkDistribution);
      const artifact = validateAcquiredPySparkArtifact(directory, acquiredArtifact, pysparkDistribution);
      assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
      await runCommand(
        {
          executable: kernelPython,
          args: [
            "-I",
            "-m",
            "pip",
            "--isolated",
            "install",
            "--disable-pip-version-check",
            "--no-input",
            "--no-warn-script-location",
            "--no-cache-dir",
            "--no-deps",
            artifact.path
          ],
          environment,
          label: labels.pysparkInstall
        },
        { timeoutMs: 240_000 }
      );
      assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
    } catch (error) {
      installFailure = error;
    } finally {
      if (acquiredArtifact !== undefined) {
        try {
          await disposeAcquiredPySparkArtifact(acquiredArtifact);
        } catch (cleanupError) {
          if (installFailure !== undefined) {
            installFailure = new AggregateError(
              [installFailure, cleanupError],
              "Released-Jupyter PySpark installation and artifact cleanup both failed."
            );
          } else {
            installFailure = cleanupError;
          }
        }
      }
    }
    if (installFailure !== undefined) throw installFailure;
    assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
  }
  const installedVersions = await probeJupyterAcceptancePythonDependencies(kernelPython, dependencies, {
    environment,
    label: labels.finalProbe,
    requireRuntimeAbsent: true,
    runCommand
  });
  for (const dependency of dependencies) {
    const expectedVersion =
      dependency === "pyspark" ? pysparkDistribution.version : RELEASED_JUPYTER_COMPATIBILITY_VERSIONS[dependency];
    if (installedVersions[dependency] !== expectedVersion) {
      throw new Error(`${labels.compatibility} did not retain the ${dependency} compatibility version.`);
    }
  }
  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
  if (!includePySpark) {
    jupyterAcceptanceKernelPythonReceipts.set(
      kernelPython,
      Object.freeze({
        directoryReceipt,
        identity: captureKernelPythonIdentity(kernelPython, directoryReceipt)
      })
    );
  }
  return kernelPython;
}

async function disposeAcquiredPySparkArtifact(artifact) {
  if (typeof artifact?.dispose !== "function") {
    throw new Error("Released-Jupyter PySpark acquisition did not expose exact artifact disposal.");
  }
  await artifact.dispose();
}

function validateReleasedPySparkDistribution(value) {
  const receipt = validatePySparkArtifactReceipt(value);
  const expected =
    receipt.mode === "stable-qualification"
      ? RELEASED_PYSPARK_STABLE_DISTRIBUTION
      : receipt.mode === "prerelease-denial"
        ? RELEASED_PYSPARK_PRERELEASE_DENIAL_DISTRIBUTION
        : undefined;
  if (expected === undefined || Object.keys(expected).some((key) => receipt[key] !== expected[key])) {
    throw new Error("Released-Jupyter PySpark provisioning requires one exact bounded distribution receipt.");
  }
  return receipt;
}

function validatePySparkArtifactReceipt(value) {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).sort().join("\0") !== "filename\0mode\0package\0schemaVersion\0sha256\0size\0url\0version" ||
    value.schemaVersion !== 1 ||
    !["stable-qualification", "prerelease-denial"].includes(value.mode) ||
    value.package !== "pyspark" ||
    typeof value.version !== "string" ||
    !/^[0-9A-Za-z.+-]{1,64}$/u.test(value.version) ||
    value.filename !== `pyspark-${value.version}.tar.gz` ||
    typeof value.url !== "string" ||
    value.url.length > 2_048 ||
    typeof value.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.sha256) ||
    !Number.isSafeInteger(value.size) ||
    value.size <= 0 ||
    value.size > 512 * 1024 * 1024
  ) {
    throw new Error("Released-Jupyter PySpark provisioning requires one exact bounded distribution receipt.");
  }
  let distributionUrl;
  try {
    distributionUrl = new URL(value.url);
  } catch {
    throw new Error("Released-Jupyter PySpark provisioning requires one valid source-distribution URL.");
  }
  if (
    distributionUrl.protocol !== "https:" ||
    distributionUrl.hostname !== "files.pythonhosted.org" ||
    distributionUrl.port !== "" ||
    distributionUrl.username !== "" ||
    distributionUrl.password !== "" ||
    distributionUrl.search !== "" ||
    distributionUrl.hash !== "" ||
    !distributionUrl.pathname.startsWith("/packages/") ||
    !distributionUrl.pathname.endsWith(`/${value.filename}`)
  ) {
    throw new Error("Released-Jupyter PySpark provisioning requires one exact PyPI source distribution.");
  }
  return Object.freeze({
    filename: value.filename,
    mode: value.mode,
    package: value.package,
    schemaVersion: value.schemaVersion,
    sha256: value.sha256,
    size: value.size,
    url: value.url,
    version: value.version
  });
}

export async function acquireVerifiedPySparkArtifact(
  directory,
  distribution,
  { fetchImpl = globalThis.fetch, timeoutMs = 300_000 } = {}
) {
  const receipt = validatePySparkArtifactReceipt(distribution);
  const path = await acquireExactArtifact(
    directory,
    "pyspark",
    {
      fileName: receipt.filename,
      url: receipt.url,
      bytes: receipt.size,
      sha256: receipt.sha256
    },
    { fetchImpl, timeoutMs }
  );
  let disposed = false;
  return Object.freeze({
    path,
    sha256: receipt.sha256,
    size: receipt.size,
    async dispose() {
      if (disposed) return;
      disposed = true;
      rmSync(path, { force: true });
    }
  });
}

function validateAcquiredPySparkArtifact(directory, value, distribution) {
  const relativePath = typeof value?.path === "string" ? relative(resolve(directory), value.path) : undefined;
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof value.path !== "string" ||
    !isAbsolute(value.path) ||
    /[\0\r\n]/u.test(value.path) ||
    relativePath === undefined ||
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    typeof value.dispose !== "function" ||
    typeof value.sha256 !== "string" ||
    value.sha256 !== distribution.sha256 ||
    !Number.isSafeInteger(value.size) ||
    value.size !== distribution.size ||
    (basename(value.path) !== distribution.filename && !value.path.endsWith(`-${distribution.filename}`))
  ) {
    throw new Error("Released-Jupyter PySpark acquisition did not return one bounded local artifact.");
  }
  return value;
}

export async function probeJupyterAcceptanceJava({
  environment = createEditorAcceptanceEnvironment(),
  runCommand = runBoundedEditorCommand
} = {}) {
  let result;
  try {
    result = await runCommand(
      {
        executable: "java",
        args: ["-XshowSettings:properties", "-version"],
        environment,
        label: "Released-Jupyter PySpark Java compatibility probe"
      },
      { timeoutMs: 30_000 }
    );
  } catch {
    throw new Error(
      "Released-Jupyter PySpark acceptance requires Java 17 or newer, but the Java compatibility probe failed."
    );
  }
  const output = `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`;
  const specificationVersion = singleJavaProperty(output, "java.specification.version");
  const version = singleJavaProperty(output, "java.version");
  if (!BOUNDED_JAVA_VERSION.test(version)) {
    throw new Error("Released-Jupyter PySpark Java compatibility probe returned an unsafe Java version.");
  }
  const major = javaSpecificationMajor(specificationVersion);
  if (major < MINIMUM_PYSPARK_JAVA_MAJOR) {
    throw new Error(
      `Released-Jupyter PySpark acceptance requires Java ${MINIMUM_PYSPARK_JAVA_MAJOR} or newer; ` +
        `detected Java ${version} (major ${major}).`
    );
  }
  return { major, version };
}

function singleJavaProperty(output, property) {
  const escapedProperty = property.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const matches = [
    ...output.matchAll(
      new RegExp(`^[^\\S\\r\\n]*${escapedProperty}[^\\S\\r\\n]*=[^\\S\\r\\n]*(\\S+)[^\\S\\r\\n]*$`, "gmu")
    )
  ];
  if (matches.length !== 1 || typeof matches[0]?.[1] !== "string") {
    throw new Error(`Released-Jupyter PySpark Java compatibility probe did not report one ${property} property.`);
  }
  return matches[0][1];
}

function javaSpecificationMajor(specificationVersion) {
  if (!/^[0-9]+(?:\.[0-9]+)?$/u.test(specificationVersion)) {
    throw new Error("Released-Jupyter PySpark Java compatibility probe returned an unsafe specification version.");
  }
  const parts = specificationVersion.split(".").map(Number);
  const major = parts[0] === 1 && parts.length === 2 ? parts[1] : parts[0];
  if (!Number.isSafeInteger(major) || major <= 0) {
    throw new Error("Released-Jupyter PySpark Java compatibility probe returned an invalid specification version.");
  }
  return major;
}

export function rAcceptancePackageRecordMatches(stdout, packageRecord) {
  return stdout.replaceAll("\r\n", "\n") === packageRecord;
}

export function rAcceptanceInstallTimings(stdout) {
  if (
    typeof stdout !== "string" ||
    stdout.length > EDITOR_COMMAND_OUTPUT_MAX_BYTES ||
    Buffer.byteLength(stdout, "utf8") > EDITOR_COMMAND_OUTPUT_MAX_BYTES
  ) {
    return [];
  }
  const timings = new Map();
  for (const line of stdout.split(/\r?\n/u)) {
    const match =
      /^OPEN_WRANGLER_R_INSTALL:(core|supplemental|macos-collapse-source|macos-collapse-binary):(0|[1-9][0-9]{0,6})$/u.exec(
        line
      );
    if (!match || Number(match[2]) > 1_200_000) continue;
    timings.set(match[1], timings.has(match[1]) ? undefined : Number(match[2]));
  }
  return [...timings].flatMap(([stage, milliseconds]) =>
    milliseconds === undefined ? [] : [`R acceptance ${stage} installation completed in ${milliseconds} ms.`]
  );
}

export async function prepareJupyterAcceptanceREnvironment(
  directory,
  rscript,
  {
    containedBy,
    environment = createEditorAcceptanceEnvironment(),
    platform = process.platform,
    osReleaseText,
    purpose = "literate-documents",
    runCommand = runBoundedEditorCommand,
    acquireArtifact = acquireExactArtifact
  } = {}
) {
  const focusedNotebook =
    purpose === CATEGORICAL_R_JUPYTER_SELECTOR ||
    purpose === VALUE_R_JUPYTER_SELECTOR ||
    purpose === PIVOT_WIDER_R_JUPYTER_SELECTOR;
  const notebook = purpose === "notebook" || purpose === CORE_R_JUPYTER_SELECTOR;
  if (
    !focusedNotebook &&
    !notebook &&
    !["interactive-terminal", "literate-documents", "source-contracts"].includes(purpose)
  ) {
    throw new Error("R acceptance requires a known preparation purpose.");
  }
  if (
    typeof directory !== "string" ||
    !isAbsolute(directory) ||
    /[\0\r\n]/u.test(directory) ||
    existsSync(directory) ||
    typeof containedBy !== "string" ||
    !isAbsolute(containedBy) ||
    /[\0\r\n]/u.test(containedBy) ||
    typeof rscript !== "string" ||
    !isAbsolute(rscript) ||
    /[\0\r\n]/u.test(rscript) ||
    !existsSync(rscript) ||
    !environment ||
    typeof environment !== "object" ||
    Array.isArray(environment) ||
    typeof runCommand !== "function" ||
    typeof acquireArtifact !== "function"
  ) {
    throw new Error(
      "Released-Jupyter R acceptance requires a new contained private environment and an existing absolute Rscript executable."
    );
  }

  const packageEntries = Object.entries(R_ACCEPTANCE_PACKAGE_VERSIONS).filter(([packageName]) => {
    if (packageName === "dplyr") return purpose === CORE_R_JUPYTER_SELECTOR;
    if (purpose === "source-contracts") return ["jsonlite", "bit64"].includes(packageName);
    if (packageName === "readxl" || packageName === "nanoparquet") return notebook && platform === "win32";
    if (packageName === "bit64") return notebook;
    if (focusedNotebook && ["Rcpp", "collapse"].includes(packageName)) return false;
    if (
      purpose === "interactive-terminal" &&
      ["IRkernel", "Rcpp", "collapse", "rmarkdown", "languageserver", "knitr"].includes(packageName)
    )
      return false;
    return (!notebook && !focusedNotebook) || !["languageserver", "rmarkdown", "knitr"].includes(packageName);
  });
  const packages = Object.freeze(packageEntries.map(([packageName]) => packageName));
  const repositories = rAcceptanceRepositories(platform, osReleaseText);
  const canonicalRscript = validateRExecutable(rscript, "Rscript");
  const root = validateNewContainedRDirectory(directory, containedBy);
  const selectedR = await resolveJupyterAcceptanceRExecutable(canonicalRscript, {
    environment: Object.freeze(rIndependentCommandEnvironment(environment)),
    runCommand
  });
  const rExecutable = selectedR.executable;
  const useCollapseBinary =
    platform === "darwin" &&
    packages.includes("collapse") &&
    selectedR.version === "4.5.2" &&
    selectedR.platform === "aarch64-apple-darwin20";
  const selectedEntries = packageEntries.map(([name, version]) => [
    name,
    useCollapseBinary && name === "collapse" ? R_ACCEPTANCE_MACOS_COLLAPSE_BINARY.version : version
  ]);
  const packageVersions = Object.freeze(Object.fromEntries(selectedEntries));
  const packageRecord = selectedEntries.map(([name, version]) => `${name}=${version}`).join("\n");
  const expectedVersions = selectedEntries
    .map(([name, version]) => `${JSON.stringify(name)} = ${JSON.stringify(version)}`)
    .join(", ");
  mkdirSync(root, { recursive: false, mode: 0o700 });
  const directoryReceipt = createEditorAcceptancePrivateRootReceipt(root, { containedBy });
  const libraryDir = resolve(root, "l");
  const homeDir = resolve(root, "h");
  const tempDir = resolve(root, "t");
  for (const path of [libraryDir, homeDir, tempDir]) mkdirSync(path, { recursive: true, mode: 0o700 });
  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
  let collapseBinaryPath;
  if (useCollapseBinary) {
    try {
      collapseBinaryPath = await acquireArtifact(root, "collapseBinary", R_ACCEPTANCE_MACOS_COLLAPSE_BINARY, {
        timeoutMs: 120_000
      });
    } catch (error) {
      try {
        assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
      } catch (identityError) {
        throw new AggregateError([error, identityError], "R acceptance acquisition lost its private root.");
      }
      throw error;
    }
    assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
    if (
      collapseBinaryPath !== resolve(root, R_ACCEPTANCE_MACOS_COLLAPSE_BINARY.fileName) ||
      !lstatSync(collapseBinaryPath).isFile()
    ) {
      throw new Error("Released-Jupyter R acceptance lost its exact acquired collapse archive path.");
    }
  }

  const commandEnvironment = privateRCommandEnvironment(environment, {
    homeDir,
    libraryDir,
    tempDir
  });
  const dependencyProbe = freezeRCommandInvocation(
    {
      executable: canonicalRscript,
      args: [
        "--vanilla",
        "-e",
        [
          `.ow_expected <- c(${expectedVersions})`,
          R_ACCEPTANCE_PROBE,
          ...(packages.includes("collapse") ? [R_ACCEPTANCE_COLLAPSE_PROBE] : []),
          'cat(paste(.ow_packages, .ow_versions, sep = "=", collapse = "\\n"), sep = "")'
        ].join("\n")
      ],
      environment: commandEnvironment,
      label: "Released-Jupyter private R dependency probe"
    },
    30_000
  );
  const dependencyInstall = freezeRCommandInvocation(
    {
      executable: canonicalRscript,
      args: ["--vanilla", "-e", rAcceptanceInstall(repositories, platform, packages, collapseBinaryPath)],
      environment: commandEnvironment,
      label: "Released-Jupyter private R dependency installation"
    },
    1_200_000
  );
  const dependencies = {
    root,
    libraryDir,
    rExecutable,
    packages,
    packageVersions,
    packageRecord,
    repository: repositories.repository,
    supplementalRepository: repositories.supplementalRepository,
    dependencyProbe,
    dependencyInstall
  };
  if (purpose === "source-contracts") return Object.freeze(dependencies);

  const dataDir = resolve(root, "d");
  const runtimeDir = resolve(root, "r");
  const configDir = resolve(root, "c");
  const pathDir = resolve(root, "p");
  for (const path of [dataDir, runtimeDir, configDir, pathDir]) mkdirSync(path, { recursive: true, mode: 0o700 });
  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
  const jupyterEnvironment = Object.freeze({
    dataDir,
    runtimeDir,
    configDir,
    path: pathDir,
    rscriptPath: canonicalRscript,
    rLibraryDir: libraryDir,
    rCollapseVersion: packageVersions.collapse ?? null
  });
  if (purpose === "interactive-terminal") return Object.freeze({ ...dependencies, jupyterEnvironment });

  const kernelProbeWorkingDirectory = resolve(root, "Notebook workspace");
  const kernelBootstrapPath = resolve(root, "kernel-bootstrap.R");
  const kernelBootstrapStagePath = resolve(root, "kernel-bootstrap-stage");
  const kernelDirectory = resolve(dataDir, "kernels", R_ACCEPTANCE_KERNEL_ID);
  for (const path of [kernelProbeWorkingDirectory, kernelDirectory]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);

  writeFileSync(kernelBootstrapStagePath, "", { encoding: "utf8", flag: "wx", mode: 0o600 });
  const kernelBootstrapStageIdentity = ownedRBootstrapStageIdentity(kernelBootstrapStagePath);
  writeFileSync(kernelBootstrapPath, rAcceptanceKernelBootstrap(libraryDir, kernelBootstrapStagePath), {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600
  });
  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
  const kernelEnvironment = {
    HOME: commandEnvironment.HOME,
    USERPROFILE: commandEnvironment.USERPROFILE,
    TMPDIR: commandEnvironment.TMPDIR,
    TMP: commandEnvironment.TMP,
    TEMP: commandEnvironment.TEMP,
    R_USER: commandEnvironment.R_USER,
    R_LIBS_USER: commandEnvironment.R_LIBS_USER
  };

  const kernelSpecPath = resolve(kernelDirectory, "kernel.json");
  writeFileSync(
    kernelSpecPath,
    `${JSON.stringify(
      {
        argv: [canonicalRscript, "--vanilla", kernelBootstrapPath, "{connection_file}"],
        display_name: R_ACCEPTANCE_KERNEL_DISPLAY_NAME,
        language: "R",
        env: kernelEnvironment
      },
      null,
      2
    )}\n`,
    { encoding: "utf8", flag: "wx", mode: 0o600 }
  );
  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);

  const prepared = Object.freeze({
    ...dependencies,
    kernelId: R_ACCEPTANCE_KERNEL_ID,
    kernelDisplayName: R_ACCEPTANCE_KERNEL_DISPLAY_NAME,
    kernelProbeWorkingDirectory,
    kernelBootstrapPath,
    kernelBootstrapStagePath,
    kernelSpecPath,
    jupyterEnvironment
  });
  rAcceptanceBootstrapReceipts.set(prepared, {
    directoryReceipt,
    stagePath: kernelBootstrapStagePath,
    stageIdentity: kernelBootstrapStageIdentity,
    readinessTokens: undefined
  });
  return prepared;
}

export async function probeJupyterAcceptanceRKernel(python, prepared, { runCommand = runBoundedEditorCommand } = {}) {
  if (
    typeof python !== "string" ||
    !isAbsolute(python) ||
    /[\0\r\n]/u.test(python) ||
    !existsSync(python) ||
    prepared?.kernelId !== R_ACCEPTANCE_KERNEL_ID ||
    typeof prepared.root !== "string" ||
    !isAbsolute(prepared.root) ||
    typeof prepared.kernelSpecPath !== "string" ||
    !isAbsolute(prepared.kernelSpecPath) ||
    typeof prepared.kernelBootstrapPath !== "string" ||
    !isAbsolute(prepared.kernelBootstrapPath) ||
    typeof prepared.kernelProbeWorkingDirectory !== "string" ||
    !isAbsolute(prepared.kernelProbeWorkingDirectory) ||
    typeof prepared.jupyterEnvironment?.runtimeDir !== "string" ||
    !isAbsolute(prepared.jupyterEnvironment.runtimeDir) ||
    typeof prepared.dependencyProbe?.input?.environment !== "object" ||
    typeof runCommand !== "function"
  ) {
    throw new Error("Released-Jupyter R kernel readiness requires one exact prepared private environment.");
  }
  const receipt = rAcceptanceBootstrapReceipt(prepared);

  const bootstrapMetadata = lstatSync(prepared.kernelBootstrapPath, { bigint: true });
  if (!bootstrapMetadata.isFile() || bootstrapMetadata.isSymbolicLink() || bootstrapMetadata.nlink !== 1n) {
    throw new Error("Released-Jupyter R kernel readiness requires one owned bootstrap file.");
  }
  const canonicalRoot = realpathSync(prepared.root);
  const canonicalBootstrap = realpathSync(prepared.kernelBootstrapPath);
  const bootstrapRelativePath = relative(canonicalRoot, canonicalBootstrap);
  if (
    bootstrapRelativePath.length === 0 ||
    bootstrapRelativePath === ".." ||
    bootstrapRelativePath.startsWith(`..${sep}`) ||
    isAbsolute(bootstrapRelativePath)
  ) {
    throw new Error("Released-Jupyter R kernel bootstrap must stay inside its private environment.");
  }
  const probeWorkingDirectoryMetadata = lstatSync(prepared.kernelProbeWorkingDirectory, { bigint: true });
  if (!probeWorkingDirectoryMetadata.isDirectory() || probeWorkingDirectoryMetadata.isSymbolicLink()) {
    throw new Error("Released-Jupyter R kernel readiness requires one owned probe workspace.");
  }
  const probeEnvironment = Object.freeze({
    ...prepared.dependencyProbe.input.environment,
    JUPYTER_DATA_DIR: prepared.jupyterEnvironment.dataDir,
    JUPYTER_RUNTIME_DIR: prepared.jupyterEnvironment.runtimeDir,
    JUPYTER_CONFIG_DIR: prepared.jupyterEnvironment.configDir,
    JUPYTER_PATH: prepared.jupyterEnvironment.path,
    OPEN_WRANGLER_TEST_RSCRIPT: prepared.jupyterEnvironment.rscriptPath,
    R_LIBS_USER: prepared.jupyterEnvironment.rLibraryDir
  });
  const result = await runCommand(
    {
      executable: python,
      args: [
        "-I",
        "-c",
        R_ACCEPTANCE_KERNEL_PROBE,
        prepared.kernelId,
        prepared.kernelSpecPath,
        resolve(prepared.jupyterEnvironment.runtimeDir, "kernel-readiness.json"),
        prepared.kernelProbeWorkingDirectory
      ],
      environment: probeEnvironment,
      label: "Released-Jupyter private R kernel readiness probe"
    },
    { timeoutMs: 30_000, maxOutputBytes: 1_024 }
  );
  if (result?.stderr !== "") {
    throw new Error("Released-Jupyter R kernel readiness probe returned a malformed fixed result.");
  }
  if (/^OPEN_WRANGLER_R_KERNEL_READY\r?\n$/u.test(result.stdout)) {
    const readinessTokens = readRBootstrapTokens(receipt);
    const requiredPrefix = ["entered", "library-ready", "irkernel-loaded", "main-entered"];
    if (requiredPrefix.some((token, index) => readinessTokens[index] !== token)) {
      const readinessStage = readinessTokens.length === 0 ? "not-entered" : readinessTokens.at(-1);
      throw new Error(
        `Released-Jupyter R kernel readiness did not reach the private IRkernel bootstrap (last stage: ${readinessStage}).`
      );
    }
    receipt.readinessTokens = readinessTokens;
    return;
  }
  const failure = /^OPEN_WRANGLER_R_KERNEL_FAILED:(start|ready|execute|cleanup)\r?\n$/u.exec(result.stdout);
  if (failure) throw new Error(`Released-Jupyter R kernel readiness failed during ${failure[1]}.`);
  throw new Error("Released-Jupyter R kernel readiness probe returned a malformed fixed result.");
}

export function jupyterAcceptanceRKernelBootstrapStage(prepared) {
  const receipt = rAcceptanceBootstrapReceipt(prepared);
  if (!Array.isArray(receipt.readinessTokens)) {
    throw new Error("Released-Jupyter R bootstrap stage requires a completed readiness baseline.");
  }
  const tokens = readRBootstrapTokens(receipt);
  if (
    tokens.length < receipt.readinessTokens.length ||
    receipt.readinessTokens.some((token, index) => tokens[index] !== token)
  ) {
    throw new Error("Released-Jupyter R bootstrap stage no longer matches its readiness baseline.");
  }
  const editorTokens = tokens.slice(receipt.readinessTokens.length);
  return editorTokens.length === 0 ? "not-entered" : editorTokens.at(-1);
}

export function appendJupyterAcceptanceRKernelBootstrapStage(error, stage) {
  if (stage !== "not-entered" && !R_ACCEPTANCE_BOOTSTRAP_STAGES.includes(stage)) {
    throw new Error("Released-Jupyter R bootstrap received an invalid fixed stage.");
  }
  const suffix = `Released-Jupyter R kernel bootstrap: ${stage}.`;
  if (error instanceof Error) {
    try {
      error.message = `${error.message}\n${suffix}`;
      return error;
    } catch {
      // Keep the original classified failure as a leaf if it cannot be annotated in place.
    }
  }
  return new AggregateError([error], suffix);
}

function rAcceptanceBootstrapReceipt(prepared) {
  const receipt = rAcceptanceBootstrapReceipts.get(prepared);
  if (!receipt) throw new Error("Released-Jupyter R bootstrap requires its exact prepared environment.");
  assertEditorAcceptancePrivateRootReceipt(receipt.directoryReceipt);
  assertOwnedRBootstrapStageIdentity(receipt.stagePath, receipt.stageIdentity);
  return receipt;
}

function readRBootstrapTokens(receipt) {
  const snapshot = assertOwnedRBootstrapStageIdentity(receipt.stagePath, receipt.stageIdentity);
  const contents = readBoundedAcceptanceText(receipt.stagePath, 1_024, "Released-Jupyter R bootstrap stage", {
    expectedPathSnapshot: snapshot
  });
  if (contents.length === 0) return [];
  const lineEnding = contents.endsWith("\r\n") ? "\r\n" : contents.endsWith("\n") ? "\n" : undefined;
  if (!lineEnding) {
    throw new Error("Released-Jupyter R bootstrap stage contained an invalid fixed value.");
  }
  const withoutLineEndings = contents.replaceAll(lineEnding, "");
  if (withoutLineEndings.includes("\r") || withoutLineEndings.includes("\n")) {
    throw new Error("Released-Jupyter R bootstrap stage contained an invalid fixed value.");
  }
  const tokens = contents.slice(0, -lineEnding.length).split(lineEnding);
  let previous;
  for (const token of tokens) {
    if (!R_ACCEPTANCE_BOOTSTRAP_STAGES.includes(token)) {
      throw new Error("Released-Jupyter R bootstrap stage contained an invalid fixed value.");
    }
    if (token === "entered") {
      previous = token;
      continue;
    }
    const valid =
      (token === "library-ready" && previous === "entered") ||
      (token === "irkernel-loaded" && previous === "library-ready") ||
      (token === "main-entered" && previous === "irkernel-loaded") ||
      ((token === "main-error" || token === "main-returned") && previous === "main-entered");
    if (!valid) throw new Error("Released-Jupyter R bootstrap stage contained an invalid fixed sequence.");
    previous = token;
  }
  return tokens;
}

function ownedRBootstrapStageIdentity(path) {
  const metadata = lstatSync(path, { bigint: true });
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n) {
    throw new Error("Released-Jupyter R bootstrap stage must be one owned regular file.");
  }
  return Object.freeze({ dev: metadata.dev, ino: metadata.ino });
}

function assertOwnedRBootstrapStageIdentity(path, expected) {
  const metadata = lstatSync(path, { bigint: true });
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1n ||
    metadata.dev !== expected.dev ||
    metadata.ino !== expected.ino
  ) {
    throw new Error("Released-Jupyter R bootstrap stage lost its owned file identity.");
  }
  return metadata;
}

async function resolveJupyterAcceptanceRExecutable(rscript, { environment, runCommand }) {
  let result;
  try {
    result = await runCommand(
      {
        executable: rscript,
        args: ["--vanilla", "-e", R_ACCEPTANCE_EXECUTABLE_PROBE],
        environment,
        label: "Released-Jupyter matching R executable probe"
      },
      { timeoutMs: R_ACCEPTANCE_EXECUTABLE_PROBE_TIMEOUT_MS }
    );
  } catch (error) {
    throw new Error("Released-Jupyter R acceptance could not resolve the R executable matching Rscript.", {
      cause: error
    });
  }
  const stdout = result?.stdout;
  if (typeof stdout !== "string" || Buffer.byteLength(stdout, "utf8") > 4_352) {
    throw new Error("Released-Jupyter R acceptance received invalid matching R executable metadata.");
  }
  const metadata = stdout.replaceAll("\r\n", "\n");
  const fields = metadata.split("\n");
  const [executable, version, platform] = fields;
  if (
    /[\0\r]/u.test(metadata) ||
    fields.length !== 3 ||
    !executable ||
    Buffer.byteLength(executable, "utf8") > 4_096 ||
    !isAbsolute(executable) ||
    !version ||
    version.length > 64 ||
    !/^[0-9]+(?:\.[0-9]+)+$/u.test(version) ||
    !platform ||
    platform.length > 128 ||
    !/^[A-Za-z0-9_.-]+$/u.test(platform)
  ) {
    throw new Error("Released-Jupyter R acceptance received invalid matching R executable metadata.");
  }
  const resolved = validateRExecutable(executable, "R");
  if (resolved === rscript) {
    throw new Error("Released-Jupyter R acceptance resolved Rscript instead of the matching R executable.");
  }
  return { executable: resolved, version, platform };
}

function validateRExecutable(executable, name) {
  try {
    const canonical = realpathSync(executable);
    if (!lstatSync(canonical).isFile()) {
      throw new Error("not a file");
    }
    accessSync(canonical, constants.X_OK);
    return canonical;
  } catch {
    throw new Error(`Released-Jupyter R acceptance requires ${name} to be an executable file.`);
  }
}

function validateNewContainedRDirectory(directory, containedBy) {
  const root = resolve(directory);
  let canonicalContainer;
  let canonicalParent;
  try {
    canonicalContainer = realpathSync(resolve(containedBy));
    canonicalParent = realpathSync(dirname(root));
  } catch {
    throw new Error("Released-Jupyter R acceptance requires an existing caller-owned parent directory.");
  }
  const parentWithinContainer = relative(canonicalContainer, canonicalParent);
  if (
    parentWithinContainer === ".." ||
    parentWithinContainer.startsWith(`..${sep}`) ||
    isAbsolute(parentWithinContainer)
  ) {
    throw new Error("Released-Jupyter R acceptance environment must stay inside its caller-owned root.");
  }
  return root;
}

function privateRCommandEnvironment(environment, { homeDir, libraryDir, tempDir }) {
  const isolated = rIndependentCommandEnvironment(environment);
  Object.assign(isolated, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    TMPDIR: tempDir,
    TMP: tempDir,
    TEMP: tempDir,
    R_USER: homeDir,
    R_LIBS_USER: libraryDir
  });
  return Object.freeze(isolated);
}

function rIndependentCommandEnvironment(environment) {
  const isolated = {};
  for (const [key, value] of Object.entries(environment)) {
    if (typeof value !== "string" || /[\0\r\n]/u.test(key) || /[\0]/u.test(value)) {
      throw new Error("Released-Jupyter R acceptance received an invalid command environment.");
    }
    if (/^R_/iu.test(key)) continue;
    isolated[key] = value;
  }
  return isolated;
}

function freezeRCommandInvocation(input, timeoutMs) {
  return Object.freeze({
    input: Object.freeze({
      ...input,
      args: Object.freeze([...input.args])
    }),
    options: Object.freeze({ timeoutMs })
  });
}

export function writeJupyterAcceptanceEnvironment(directory, python) {
  if (
    typeof directory !== "string" ||
    !isAbsolute(directory) ||
    /[\0\r\n]/u.test(directory) ||
    typeof python !== "string" ||
    !isAbsolute(python) ||
    /[\0\r\n]/u.test(python) ||
    !existsSync(python)
  ) {
    throw new Error("Released-Jupyter acceptance requires absolute private directories and an existing interpreter.");
  }
  const dataDir = resolve(directory, "d");
  const runtimeDir = resolve(directory, "r");
  const configDir = resolve(directory, "c");
  const pathDir = resolve(directory, "p");
  const ipythonDir = resolve(directory, "i");
  const kernelDirectory = resolve(dataDir, "kernels", "openwrangler-acceptance");
  for (const path of [dataDir, runtimeDir, configDir, pathDir, ipythonDir, kernelDirectory]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  writeFileSync(
    resolve(kernelDirectory, "kernel.json"),
    `${JSON.stringify(
      {
        argv: [python, "-I", "-m", "ipykernel_launcher", "-f", "{connection_file}"],
        display_name: "Python 3.12 (Open Wrangler)",
        language: "python",
        metadata: { debugger: false },
        env: { IPYTHONDIR: ipythonDir }
      },
      null,
      2
    )}\n`,
    { encoding: "utf8", flag: "wx", mode: 0o600 }
  );
  return { dataDir, runtimeDir, configDir, path: pathDir };
}

function sameKernelPathSnapshot(left, right) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function captureStandaloneKernelPythonIdentity(python) {
  let invocationSnapshot;
  let canonicalPath;
  let targetSnapshot;
  try {
    invocationSnapshot = lstatSync(python, { bigint: true });
    canonicalPath = realpathSync(python);
    targetSnapshot = lstatSync(canonicalPath, { bigint: true });
  } catch {
    throw new Error("Quarto Python acceptance requires an existing regular-file interpreter.");
  }
  if (
    (!invocationSnapshot.isFile() && !invocationSnapshot.isSymbolicLink()) ||
    !targetSnapshot.isFile() ||
    targetSnapshot.isSymbolicLink()
  ) {
    throw new Error("Quarto Python acceptance requires an existing regular-file interpreter.");
  }
  return Object.freeze({ python, canonicalPath, invocationSnapshot, targetSnapshot });
}

function captureKernelPythonIdentity(python, directoryReceipt) {
  const relativePython = relative(directoryReceipt.path, resolve(python));
  if (
    relativePython.length === 0 ||
    relativePython === ".." ||
    relativePython.startsWith(`..${sep}`) ||
    isAbsolute(relativePython)
  ) {
    throw new Error("A private Jupyter kernel interpreter must stay inside its owned environment path.");
  }
  return captureStandaloneKernelPythonIdentity(python);
}

function assertKernelPythonIdentity(identity) {
  let invocationSnapshot;
  let canonicalPath;
  let targetSnapshot;
  try {
    invocationSnapshot = lstatSync(identity.python, { bigint: true });
    canonicalPath = realpathSync(identity.python);
    targetSnapshot = lstatSync(canonicalPath, { bigint: true });
  } catch {
    throw new Error("Quarto Python private kernel interpreter identity changed.");
  }
  if (
    canonicalPath !== identity.canonicalPath ||
    !sameKernelPathSnapshot(invocationSnapshot, identity.invocationSnapshot) ||
    !sameKernelPathSnapshot(targetSnapshot, identity.targetSnapshot)
  ) {
    throw new Error("Quarto Python private kernel interpreter identity changed.");
  }
}

function captureOwnedFileIdentity(path, description) {
  let snapshot;
  let canonicalPath;
  try {
    snapshot = lstatSync(path, { bigint: true });
    canonicalPath = realpathSync(path);
  } catch {
    throw new Error(`The ${description} lost its owned file identity.`);
  }
  if (!snapshot.isFile() || snapshot.isSymbolicLink() || snapshot.nlink !== 1n) {
    throw new Error(`The ${description} lost its owned file identity.`);
  }
  return Object.freeze({ canonicalPath, snapshot });
}

function assertOwnedFileIdentity(path, identity, description) {
  const current = captureOwnedFileIdentity(path, description);
  if (
    current.canonicalPath !== identity.canonicalPath ||
    !sameKernelPathSnapshot(current.snapshot, identity.snapshot)
  ) {
    throw new Error(`The ${description} lost its owned file identity.`);
  }
}

export function addJupyterAcceptancePythonKernel(prepared, python) {
  if (
    typeof python !== "string" ||
    !isAbsolute(python) ||
    /[\0\r\n]/u.test(python) ||
    prepared?.kernelId !== R_ACCEPTANCE_KERNEL_ID ||
    typeof prepared.root !== "string" ||
    !isAbsolute(prepared.root) ||
    typeof prepared.jupyterEnvironment?.dataDir !== "string" ||
    !isAbsolute(prepared.jupyterEnvironment.dataDir)
  ) {
    throw new Error("Quarto Python acceptance requires one exact prepared private R environment and interpreter.");
  }
  const receipt = rAcceptanceBootstrapReceipt(prepared);
  const privatePythonReceipt = jupyterAcceptanceKernelPythonReceipts.get(python);
  if (privatePythonReceipt) jupyterAcceptanceKernelPythonReceipts.delete(python);
  assertEditorAcceptancePrivateRootReceipt(receipt.directoryReceipt);

  try {
    const resolvedPython = realpathSync(python);
    const pythonMetadata = lstatSync(resolvedPython, { bigint: true });
    if (!pythonMetadata.isFile() || pythonMetadata.isSymbolicLink()) throw new Error("invalid interpreter");
  } catch {
    throw new Error("Quarto Python acceptance requires an existing regular-file interpreter.");
  }

  const canonicalRoot = realpathSync(prepared.root);
  const canonicalDataDir = realpathSync(prepared.jupyterEnvironment.dataDir);
  const dataRelativePath = relative(canonicalRoot, canonicalDataDir);
  if (
    dataRelativePath.length === 0 ||
    dataRelativePath === ".." ||
    dataRelativePath.startsWith(`..${sep}`) ||
    isAbsolute(dataRelativePath)
  ) {
    throw new Error("The Quarto Python kernelspec must stay inside its prepared private R environment.");
  }
  const dataMetadata = lstatSync(canonicalDataDir, { bigint: true });
  if (!dataMetadata.isDirectory() || dataMetadata.isSymbolicLink()) {
    throw new Error("The Quarto Python kernelspec requires one owned Jupyter data directory.");
  }

  const kernelsDirectory = resolve(canonicalDataDir, "kernels");
  const kernelDirectory = resolve(kernelsDirectory, QUARTO_PYTHON_ACCEPTANCE_KERNEL_ID);
  const ipythonDir = resolve(canonicalDataDir, "python-ipython");
  const kernelsMetadata = lstatSync(kernelsDirectory, { bigint: true });
  if (!kernelsMetadata.isDirectory() || kernelsMetadata.isSymbolicLink()) {
    throw new Error("The Quarto Python kernelspec requires one owned kernels directory.");
  }
  mkdirSync(ipythonDir, { recursive: false, mode: 0o700 });
  mkdirSync(kernelDirectory, { recursive: false, mode: 0o700 });
  const kernelSpecPath = resolve(kernelDirectory, "kernel.json");
  writeFileSync(
    kernelSpecPath,
    `${JSON.stringify(
      {
        argv: [python, "-I", "-m", "ipykernel_launcher", "-f", "{connection_file}"],
        display_name: QUARTO_PYTHON_ACCEPTANCE_KERNEL_DISPLAY_NAME,
        language: "python",
        metadata: { debugger: false },
        env: { IPYTHONDIR: ipythonDir }
      },
      null,
      2
    )}\n`,
    { encoding: "utf8", flag: "wx", mode: 0o600 }
  );
  assertEditorAcceptancePrivateRootReceipt(receipt.directoryReceipt);
  const added = Object.freeze({
    id: QUARTO_PYTHON_ACCEPTANCE_KERNEL_ID,
    displayName: QUARTO_PYTHON_ACCEPTANCE_KERNEL_DISPLAY_NAME,
    kernelSpecPath,
    ipythonDir
  });
  quartoPythonKernelReceipts.set(
    added,
    Object.freeze({
      prepared,
      python,
      pythonIdentity: captureStandaloneKernelPythonIdentity(python),
      privatePythonReceipt,
      kernelSpecIdentity: captureOwnedFileIdentity(kernelSpecPath, "Quarto Python kernelspec")
    })
  );
  return added;
}

export async function probeJupyterAcceptanceQuartoPythonKernel(
  prepared,
  added,
  { runCommand = runBoundedEditorCommand } = {}
) {
  if (
    prepared?.kernelId !== R_ACCEPTANCE_KERNEL_ID ||
    added?.id !== QUARTO_PYTHON_ACCEPTANCE_KERNEL_ID ||
    typeof added.kernelSpecPath !== "string" ||
    !isAbsolute(added.kernelSpecPath) ||
    typeof prepared.kernelProbeWorkingDirectory !== "string" ||
    !isAbsolute(prepared.kernelProbeWorkingDirectory) ||
    typeof prepared.jupyterEnvironment?.runtimeDir !== "string" ||
    !isAbsolute(prepared.jupyterEnvironment.runtimeDir) ||
    typeof prepared.dependencyProbe?.input?.environment !== "object" ||
    typeof runCommand !== "function"
  ) {
    throw new Error("Quarto Python kernel readiness requires one exact prepared private environment and kernelspec.");
  }
  const kernelReceipt = quartoPythonKernelReceipts.get(added);
  if (!kernelReceipt || kernelReceipt.prepared !== prepared) {
    throw new Error("Quarto Python kernel readiness requires the exact returned private kernelspec.");
  }
  if (!kernelReceipt.privatePythonReceipt) {
    throw new Error("Quarto Python kernel readiness requires its dedicated private core interpreter.");
  }
  const connectionFile = resolve(prepared.jupyterEnvironment.runtimeDir, "python-kernel-readiness.json");

  const assertReadinessIdentity = () => {
    rAcceptanceBootstrapReceipt(prepared);
    assertEditorAcceptancePrivateRootReceipt(kernelReceipt.privatePythonReceipt.directoryReceipt);
    assertKernelPythonIdentity(kernelReceipt.privatePythonReceipt.identity);
    assertKernelPythonIdentity(kernelReceipt.pythonIdentity);
    assertOwnedFileIdentity(added.kernelSpecPath, kernelReceipt.kernelSpecIdentity, "Quarto Python kernelspec");
    const expectedKernelSpec = {
      argv: [kernelReceipt.python, "-I", "-m", "ipykernel_launcher", "-f", "{connection_file}"],
      display_name: QUARTO_PYTHON_ACCEPTANCE_KERNEL_DISPLAY_NAME,
      language: "python",
      metadata: { debugger: false },
      env: { IPYTHONDIR: added.ipythonDir }
    };
    let kernelSpec;
    try {
      kernelSpec = JSON.parse(
        readBoundedAcceptanceText(added.kernelSpecPath, 4_096, "Quarto Python kernelspec", {
          expectedPathSnapshot: kernelReceipt.kernelSpecIdentity.snapshot
        })
      );
    } catch (error) {
      throw new Error("Quarto Python kernel readiness could not validate its exact private kernelspec.", {
        cause: error
      });
    }
    if (JSON.stringify(kernelSpec) !== JSON.stringify(expectedKernelSpec)) {
      throw new Error("Quarto Python kernel readiness requires its unchanged exact private kernelspec.");
    }
  };
  const assertConnectionTargetAbsent = () => {
    try {
      lstatSync(connectionFile);
      throw new Error("Quarto Python kernel readiness requires an absent private connection-file target.");
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "ENOENT") throw error;
    }
  };
  assertReadinessIdentity();
  assertConnectionTargetAbsent();

  const probeEnvironment = Object.freeze({
    ...prepared.dependencyProbe.input.environment,
    JUPYTER_DATA_DIR: prepared.jupyterEnvironment.dataDir,
    JUPYTER_RUNTIME_DIR: prepared.jupyterEnvironment.runtimeDir,
    JUPYTER_CONFIG_DIR: prepared.jupyterEnvironment.configDir,
    JUPYTER_PATH: prepared.jupyterEnvironment.path
  });
  const result = await runCommand(
    {
      executable: kernelReceipt.python,
      args: [
        "-I",
        "-c",
        QUARTO_PYTHON_ACCEPTANCE_KERNEL_PROBE,
        added.id,
        added.kernelSpecPath,
        connectionFile,
        prepared.kernelProbeWorkingDirectory
      ],
      environment: probeEnvironment,
      label: "Quarto Python private kernel readiness probe",
      beforeSpawnCheck() {
        assertReadinessIdentity();
        assertConnectionTargetAbsent();
      }
    },
    { timeoutMs: 30_000, maxOutputBytes: 1_024 }
  );
  assertReadinessIdentity();
  if (result?.stderr !== "") {
    throw new Error("Quarto Python kernel readiness probe returned a malformed fixed result.");
  }
  if (/^OPEN_WRANGLER_QUARTO_PYTHON_KERNEL_READY\r?\n$/u.test(result.stdout)) {
    assertConnectionTargetAbsent();
    return;
  }
  const failure = /^OPEN_WRANGLER_QUARTO_PYTHON_KERNEL_FAILED:(start|execute|cleanup)\r?\n$/u.exec(result.stdout);
  if (failure) {
    if (failure[1] !== "cleanup") assertConnectionTargetAbsent();
    throw new Error(`Quarto Python kernel readiness failed during ${failure[1]}.`);
  }
  throw new Error("Quarto Python kernel readiness probe returned a malformed fixed result.");
}

export function writeRemoteJupyterAcceptanceEnvironment(directory) {
  if (typeof directory !== "string" || !isAbsolute(directory) || /[\0\r\n]/u.test(directory)) {
    throw new Error("Remote Jupyter acceptance requires one absolute private environment directory.");
  }
  const dataDir = resolve(directory, "d");
  const runtimeDir = resolve(directory, "r");
  const configDir = resolve(directory, "c");
  const pathDir = resolve(directory, "p");
  for (const path of [dataDir, runtimeDir, configDir, pathDir]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  return { dataDir, runtimeDir, configDir, path: pathDir };
}

export function writeRemoteJupyterAcceptanceDescriptor(
  directory,
  { baseUrl, token, runId, hostname },
  { containedBy, platform = process.platform } = {}
) {
  if (platform !== "linux") {
    throw new Error("Remote Jupyter acceptance descriptors are supported only on Linux.");
  }
  if (
    typeof directory !== "string" ||
    !isAbsolute(directory) ||
    /[\0\r\n]/u.test(directory) ||
    typeof containedBy !== "string" ||
    !isAbsolute(containedBy) ||
    /[\0\r\n]/u.test(containedBy)
  ) {
    throw new Error("Remote Jupyter acceptance requires one contained absolute descriptor directory.");
  }
  const directoryReceipt = createEditorAcceptancePrivateRootReceipt(directory, { containedBy });
  if (!REMOTE_JUPYTER_RUN_ID.test(runId ?? "")) {
    throw new Error("Remote Jupyter acceptance requires one correlated UUID run ID.");
  }
  const expectedHostname = `owr-${runId.replaceAll("-", "").slice(0, 12).toLowerCase()}`;
  if (hostname !== expectedHostname) {
    throw new Error("Remote Jupyter acceptance requires its run-derived container hostname.");
  }
  if (!REMOTE_JUPYTER_TOKEN.test(token ?? "")) {
    throw new Error("Remote Jupyter acceptance requires one bounded opaque private token.");
  }
  const canonicalBaseUrl = validateRemoteJupyterBaseUrl(baseUrl);
  const contents = Buffer.from(
    `${JSON.stringify({
      protocol: REMOTE_JUPYTER_DESCRIPTOR_PROTOCOL,
      baseUrl: canonicalBaseUrl,
      token,
      runId,
      hostname
    })}\n`,
    "utf8"
  );
  if (contents.length === 0 || contents.length > REMOTE_JUPYTER_DESCRIPTOR_MAX_BYTES) {
    throw new Error("Remote Jupyter acceptance descriptor exceeds its fixed byte bound.");
  }

  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
  const descriptorPath = resolve(directory, "remote-jupyter.json");
  writeFileSync(descriptorPath, contents, { flag: "wx", mode: 0o400 });
  assertEditorAcceptancePrivateRootReceipt(directoryReceipt);
  return descriptorPath;
}

function validateRemoteJupyterBaseUrl(baseUrl) {
  if (typeof baseUrl !== "string" || baseUrl.length === 0 || baseUrl.length > 64 || /[\0\r\n]/u.test(baseUrl)) {
    throw new Error("Remote Jupyter acceptance requires one bounded loopback origin.");
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("Remote Jupyter acceptance requires one bounded loopback origin.");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    !/^(?:[1-9][0-9]{0,4})$/u.test(parsed.port) ||
    Number(parsed.port) > 65_535 ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.origin !== baseUrl
  ) {
    throw new Error("Remote Jupyter acceptance requires one canonical IPv4-loopback HTTP origin.");
  }
  return baseUrl;
}

async function probeJupyterAcceptancePythonDependencies(
  python,
  dependencies,
  { environment, label, requireRuntimeAbsent, runCommand }
) {
  const probe = [
    "import importlib.metadata",
    "import importlib.util",
    "import json",
    ...dependencies.map((dependency) => `import ${dependency.replace("-", "_")}`),
    "print(json.dumps({",
    ...dependencies.map(
      (dependency) => `  ${JSON.stringify(dependency)}: importlib.metadata.version(${JSON.stringify(dependency)}),`
    ),
    '  "openwranglerRuntimePresent": importlib.util.find_spec("openwrangler_runtime") is not None,',
    "}, sort_keys=True))"
  ].join("\n");
  const { stdout } = await runCommand(
    {
      executable: python,
      args: ["-I", "-c", probe],
      environment,
      label
    },
    { timeoutMs: 30_000 }
  );
  let versions;
  try {
    versions = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Released-Jupyter Python dependency probe did not return its bounded JSON version report.");
  }
  for (const dependency of dependencies) {
    const version = versions?.[dependency];
    if (
      typeof version !== "string" ||
      version.length === 0 ||
      version.length > 128 ||
      !BOUNDED_PYTHON_VERSION.test(version)
    ) {
      throw new Error(`Released-Jupyter Python dependency probe did not report a safe ${dependency} version.`);
    }
  }
  if (typeof versions?.openwranglerRuntimePresent !== "boolean") {
    throw new Error("Released-Jupyter Python dependency probe did not report runtime visibility.");
  }
  if (requireRuntimeAbsent && versions.openwranglerRuntimePresent) {
    throw new Error("Released-Jupyter private kernel environment exposes openwrangler_runtime.");
  }
  return versions;
}
