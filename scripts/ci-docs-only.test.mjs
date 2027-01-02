import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { load } from "js-yaml";
import { proveRuntimeOmissions } from "./ci-docs-only.mjs";

const script = resolve(import.meta.dirname, "ci-docs-only.mjs");
const ciWorkflow = load(readFileSync(resolve(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8"));
const crossPlatformWorkflow = load(
  readFileSync(resolve(import.meta.dirname, "../.github/workflows/cross-platform.yml"), "utf8")
);

const ALL_REQUIRED = {
  docsOnly: false,
  webviewOmittable: false,
  rOmittable: false,
  pythonOmittable: false,
  windowsOmittable: false,
  remoteJupyterOmittable: false
};

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_AUTHOR_NAME: "Test",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test"
    }
  }).trim();
}

function writeRepoFile(cwd, relativePath, contents) {
  const full = join(cwd, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents, "utf8");
}

function withMergeRepo(baseFiles, branchMutation, callback) {
  const cwd = mkdtempSync(join(tmpdir(), "openwrangler-ci-scope-"));
  try {
    runGit(cwd, ["init", "-b", "main"]);
    for (const [path, contents] of Object.entries(baseFiles)) {
      writeRepoFile(cwd, path, contents);
    }
    runGit(cwd, ["add", "."]);
    runGit(cwd, ["commit", "-m", "base"]);
    const baseSha = runGit(cwd, ["rev-parse", "HEAD"]);

    runGit(cwd, ["checkout", "-b", "feature"]);
    branchMutation(cwd);
    runGit(cwd, ["add", "-A"]);
    runGit(cwd, ["commit", "-m", "feature"]);
    const headSha = runGit(cwd, ["rev-parse", "HEAD"]);

    runGit(cwd, ["checkout", "main"]);
    runGit(cwd, ["merge", "--no-ff", "-m", "merge", "feature"]);
    const mergeSha = runGit(cwd, ["rev-parse", "HEAD"]);

    const env = {
      CI_EVENT: "pull_request",
      CI_BASE_REF: "main",
      CI_BASE_SHA: baseSha,
      CI_HEAD_SHA: headSha,
      CI_MERGE_SHA: mergeSha
    };
    return callback(cwd, env);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

test("documentation edits (add, modify, delete) are docsOnly and skip all runtimes", () => {
  withMergeRepo(
    { "README.md": "hello\n", "docs/old.md": "old\n" },
    (cwd) => {
      writeRepoFile(cwd, "README.md", "updated\n");
      writeRepoFile(cwd, "docs/new.md", "new\n");
      rmSync(join(cwd, "docs/old.md"));
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: true,
        webviewOmittable: true,
        rOmittable: true,
        pythonOmittable: true,
        windowsOmittable: true,
        remoteJupyterOmittable: true
      });
    }
  );
});

test("ordinary Python edits (including deletions) skip R and unrelated Windows contracts", () => {
  withMergeRepo(
    {
      "python/openwrangler_runtime/engines/polars_engine.py": "x = 1\n",
      "python/openwrangler_runtime/dead.py": "dead = 1\n"
    },
    (cwd) => {
      writeRepoFile(cwd, "python/openwrangler_runtime/engines/polars_engine.py", "x = 2\n");
      rmSync(join(cwd, "python/openwrangler_runtime/dead.py"));
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: true,
        rOmittable: true,
        pythonOmittable: false,
        windowsOmittable: true,
        remoteJupyterOmittable: true
      });
    }
  );
});

test("Windows-sensitive Python edits enable Windows contracts while skipping R", () => {
  withMergeRepo(
    {
      "python/openwrangler_runtime/engines/_duckdb_sql_primitives.py": "x = 1\n",
      "python/runtime-dependencies.json": "{}\n"
    },
    (cwd) => {
      writeRepoFile(cwd, "python/openwrangler_runtime/engines/_duckdb_sql_primitives.py", "x = 2\n");
      writeRepoFile(cwd, "python/runtime-dependencies.json", '{"v":1}\n');
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: true,
        rOmittable: true,
        pythonOmittable: false,
        windowsOmittable: false,
        remoteJupyterOmittable: true
      });
    }
  );
  withMergeRepo(
    { "scripts/remote-jupyter/Dockerfile.r": "FROM rocker/r-ver:4.6.2\n" },
    (cwd) => {
      writeRepoFile(cwd, "scripts/remote-jupyter/Dockerfile.r", "FROM rocker/r-ver:4.6.2\nRUN true\n");
    },
    (cwd, env) => {
      const scope = proveRuntimeOmissions({ cwd, env });
      assert.equal(scope.rOmittable, false);
      assert.equal(scope.remoteJupyterOmittable, false);
    }
  );
  withMergeRepo(
    {
      "python/openwrangler_runtime/engines/duckdb_engine.py": "a = 1\n",
      "python/openwrangler_runtime/dependency_guard.py": "b = 1\n"
    },
    (cwd) => {
      writeRepoFile(cwd, "python/openwrangler_runtime/engines/duckdb_engine.py", "a = 2\n");
      writeRepoFile(cwd, "python/openwrangler_runtime/dependency_guard.py", "b = 2\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: true,
        rOmittable: true,
        pythonOmittable: false,
        windowsOmittable: false,
        remoteJupyterOmittable: true
      });
    }
  );
});

test("R edits run native R and skip Python; R process transport edits also enable Windows contracts", () => {
  withMergeRepo(
    { "r/openwrangler_runtime/frame_contract.R": "1\n" },
    (cwd) => {
      writeRepoFile(cwd, "r/openwrangler_runtime/frame_contract.R", "2\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: true,
        rOmittable: false,
        pythonOmittable: true,
        windowsOmittable: true,
        remoteJupyterOmittable: true
      });
    }
  );

  withMergeRepo(
    { "src/extension/r/rProcessTransport.ts": "1\n" },
    (cwd) => {
      writeRepoFile(cwd, "src/extension/r/rProcessTransport.ts", "2\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: true,
        rOmittable: false,
        pythonOmittable: true,
        windowsOmittable: false,
        remoteJupyterOmittable: true
      });
    }
  );

  withMergeRepo(
    {
      "src/extension/r/rInteractiveSessionTransport.ts": "1\n",
      "src/test/rFrameContract.cross.test.ts": "1\n"
    },
    (cwd) => {
      writeRepoFile(cwd, "src/extension/r/rInteractiveSessionTransport.ts", "2\n");
      writeRepoFile(cwd, "src/test/rFrameContract.cross.test.ts", "2\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: true,
        rOmittable: false,
        pythonOmittable: true,
        windowsOmittable: true,
        remoteJupyterOmittable: true
      });
    }
  );
});

test("webview source and browser harness edits skip Python, R, and Windows", () => {
  withMergeRepo(
    {
      "src/webviews/App.tsx": "a\n",
      "src/test/app.component.test.tsx": "b\n",
      "src/test/webviewPanelTestHarness.ts": "h\n",
      "scripts/check-docs.mjs": "c\n",
      "scripts/obsolete.mjs": "d\n"
    },
    (cwd) => {
      writeRepoFile(cwd, "src/webviews/App.tsx", "a2\n");
      writeRepoFile(cwd, "src/test/app.component.test.tsx", "b2\n");
      writeRepoFile(cwd, "src/test/webviewPanelTestHarness.ts", "h2\n");
      writeRepoFile(cwd, "scripts/check-docs.mjs", "c2\n");
      rmSync(join(cwd, "scripts/obsolete.mjs"));
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: false,
        rOmittable: true,
        pythonOmittable: true,
        windowsOmittable: true,
        remoteJupyterOmittable: true
      });
    }
  );

  withMergeRepo(
    { "src/test/rExportTestOptions.ts": "1\n" },
    (cwd) => {
      writeRepoFile(cwd, "src/test/rExportTestOptions.ts", "2\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: true,
        rOmittable: false,
        pythonOmittable: true,
        windowsOmittable: true,
        remoteJupyterOmittable: true
      });
    }
  );
});

test("release metadata edits run JS, package, fast Python, webview, and Windows while skipping R", () => {
  withMergeRepo(
    {
      "package.json": '{"version":"2.6.0"}\n',
      "package-lock.json": '{"version":"2.6.0"}\n',
      "python/openwrangler_runtime/version.py": '__version__ = "2.6.0"\n',
      "CHANGELOG.md": "# Changelog\n"
    },
    (cwd) => {
      writeRepoFile(cwd, "package.json", '{"version":"2.7.0"}\n');
      writeRepoFile(cwd, "package-lock.json", '{"version":"2.7.0"}\n');
      writeRepoFile(cwd, "python/openwrangler_runtime/version.py", '__version__ = "2.7.0"\n');
      writeRepoFile(cwd, "CHANGELOG.md", "# Changelog\n\n## [2.7.0]\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: false,
        rOmittable: true,
        pythonOmittable: false,
        windowsOmittable: false,
        remoteJupyterOmittable: true
      });
    }
  );
});

test("Azure Marketplace pipeline edits skip browser and runtime jobs", () => {
  withMergeRepo(
    { "azure-pipelines-marketplace.yml": "steps:\n  - script: one\n" },
    (cwd) => {
      writeRepoFile(cwd, "azure-pipelines-marketplace.yml", "steps:\n  - script: two\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), {
        docsOnly: false,
        webviewOmittable: true,
        rOmittable: true,
        pythonOmittable: true,
        windowsOmittable: true,
        remoteJupyterOmittable: true
      });
    }
  );
});

test("workflow, scope classifier, and forged merge identity fail closed", () => {
  withMergeRepo(
    { ".github/workflows/ci.yml": "a: 1\n", "README.md": "hi\n" },
    (cwd) => {
      writeRepoFile(cwd, ".github/workflows/ci.yml", "a: 2\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), ALL_REQUIRED);
    }
  );

  withMergeRepo(
    { "scripts/ci-docs-only.mjs": "a\n" },
    (cwd) => {
      writeRepoFile(cwd, "scripts/ci-docs-only.mjs", "b\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env }), ALL_REQUIRED);
    }
  );

  withMergeRepo(
    { "README.md": "hi\n" },
    (cwd) => {
      writeRepoFile(cwd, "README.md", "bye\n");
    },
    (cwd, env) => {
      assert.deepEqual(proveRuntimeOmissions({ cwd, env: { ...env, CI_EVENT: "push" } }), ALL_REQUIRED);
      assert.deepEqual(proveRuntimeOmissions({ cwd, env: { ...env, CI_BASE_REF: "other" } }), ALL_REQUIRED);
      assert.deepEqual(proveRuntimeOmissions({ cwd, env: { ...env, CI_MERGE_SHA: env.CI_HEAD_SHA } }), ALL_REQUIRED);
    }
  );
});

test("CLI writes GITHUB_OUTPUT keys and workflows separate PR checks from cross-platform editor acceptance", () => {
  withMergeRepo(
    { "README.md": "hi\n" },
    (cwd) => {
      writeRepoFile(cwd, "README.md", "updated\n");
    },
    (cwd, env) => {
      const output = join(cwd, "github_output.txt");
      execFileSync(process.execPath, [script], {
        cwd,
        env: { ...process.env, ...env, GITHUB_OUTPUT: output }
      });
      assert.equal(
        readFileSync(output, "utf8"),
        "docs_only=true\nwebview_omittable=true\nr_omittable=true\npython_omittable=true\nwindows_omittable=true\nremote_jupyter_omittable=true\n"
      );
    }
  );

  assert.equal(ciWorkflow.jobs["r-macos"], undefined);
  assert.equal(ciWorkflow.jobs["r-windows"], undefined);
  assert.deepEqual(ciWorkflow.jobs.r.needs, ["docs-proof", "r-runtime"]);
  assert.deepEqual(ciWorkflow.jobs.python.needs, ["docs-proof", "python-runtime"]);
  assert.deepEqual(ciWorkflow.jobs.windows.needs, ["docs-proof", "windows-runtime"]);
  assert.equal(ciWorkflow.jobs.javascript.needs, "docs-proof");
  assert.equal(ciWorkflow.jobs["package-editor"].needs, "docs-proof");
  assert.equal(ciWorkflow.jobs["webview-acceptance"].needs, "docs-proof");
  assert.match(ciWorkflow.jobs["webview-acceptance"].if, /outputs\.webview_omittable == 'false'/u);
  assert.equal(ciWorkflow.jobs["remote-jupyter-containers"].needs, "docs-proof");
  assert.match(ciWorkflow.jobs["remote-jupyter-containers"].if, /outputs\.remote_jupyter_omittable == 'false'/u);
  assert.equal(crossPlatformWorkflow.jobs["r-macos"].with.target, "macos-r");
  assert.equal(crossPlatformWorkflow.jobs["r-windows"].with.target, "windows-r");
});
