import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectVsixArchive, readBoundedVsixFileSnapshot } from "./vsix-archive.mjs";
import { reconcileGeneratedCommonJsModuleClosure } from "./remote-workspace-staging.mjs";
import {
  inspectNotebookRendererBundle,
  inspectPackagedReadmeSource,
  inspectPackagedSourceDocumentParity,
  inspectReadmeSourceSrcsets,
  inspectVsixPreReleaseMetadata,
  packagedSourceDocumentEntries
} from "./vsix-contents.mjs";

const root = resolve(import.meta.dirname, "..");
const MIB = 1024 * 1024;
const KIB = 1024;

export const VSIX_SIZE_BUDGETS = Object.freeze({
  archiveBytes: 2.5 * MIB,
  extensionHostBytes: 1_450_000,
  webviewBytes: 800 * KIB,
  webviewTotalJsBytes: 1_400 * KIB,
  notebookRendererBytes: 90 * KIB
});

export function inspectVsixSizeBudgets(payload, archiveBytes) {
  const entrySizes = new Map(payload.entrySizes);
  const measureBytes = (value) =>
    typeof value === "string" || Buffer.isBuffer(value) ? Buffer.byteLength(value) : undefined;
  let webviewTotalJsBytes = 0;
  let hasWebviewJs = false;
  for (const [entry, size] of entrySizes) {
    if (/^extension\/media\/webview(?:-[A-Za-z0-9_-]+)?\.js$/u.test(entry) && typeof size === "number") {
      webviewTotalJsBytes += size;
      hasWebviewJs = true;
    }
  }
  const measured = [
    ["compressed VSIX", archiveBytes, VSIX_SIZE_BUDGETS.archiveBytes],
    ["extension/activate.js", measureBytes(payload.extensionHostBundle), VSIX_SIZE_BUDGETS.extensionHostBytes],
    ["media/webview.js", entrySizes.get("extension/media/webview.js"), VSIX_SIZE_BUDGETS.webviewBytes],
    ["media/webview*.js", hasWebviewJs ? webviewTotalJsBytes : undefined, VSIX_SIZE_BUDGETS.webviewTotalJsBytes],
    ["media/notebookRenderer.js", measureBytes(payload.notebookRenderer), VSIX_SIZE_BUDGETS.notebookRendererBytes]
  ];
  return measured.flatMap(([name, bytes, budget]) => {
    if (typeof bytes !== "number") {
      return [`${name} is missing from the VSIX archive.`];
    }
    return bytes > budget ? [`${name} is ${bytes} bytes, over its ${budget}-byte budget.`] : [];
  });
}

async function main() {
  const requested = process.argv[2];
  if (!requested) {
    throw new Error("Pass the exact VSIX path to verify; implicit artifact selection is intentionally disabled.");
  }
  const vsix = resolve(root, requested);
  const snapshot = readBoundedVsixFileSnapshot(vsix);
  const payload = await inspectVsixArchive(snapshot.bytes);
  const {
    archiveEntries,
    packagedCommonJsModules,
    packagedPackageJson,
    packagedReadme,
    vsixManifest,
    webviewCss,
    notebookRenderer
  } = payload;
  reconcileGeneratedCommonJsModuleClosure({
    entrypoint: "extension/activate.js",
    modules: packagedCommonJsModules,
    expectedHostExternals: ["vscode"],
    expectedPackagedExternals: [],
    limits: {
      maximumModules: 256,
      maximumEdges: 4_096,
      maximumFileBytes: 4 * 1024 * 1024,
      maximumBytes: 16 * 1024 * 1024
    }
  });
  const sizeProblems = inspectVsixSizeBudgets(payload, snapshot.bytes.length);
  if (sizeProblems.length > 0) {
    throw new Error(`Invalid ${basename(vsix)}. ${sizeProblems.join(" ")}`);
  }
  const preReleaseProblems = inspectVsixPreReleaseMetadata(packagedPackageJson, vsixManifest);
  if (preReleaseProblems.length > 0) {
    throw new Error(`Invalid ${basename(vsix)}. ${preReleaseProblems.join(" ")}`);
  }

  const bundleRelativeCodicon = /url\((?:["'])?\.\/codicon\.ttf(?:\?[^)"']*)?(?:["'])?\)/u;
  const sourceDocuments = new Map(
    packagedSourceDocumentEntries.map(({ source }) => [source, readFileSync(resolve(root, source))])
  );
  const sourceReadme = sourceDocuments.get("README.md")?.toString("utf8");
  const packagedDocumentProblems = [
    ...inspectPackagedReadmeSource(sourceReadme, packagedReadme),
    ...inspectReadmeSourceSrcsets(packagedReadme),
    ...inspectPackagedSourceDocumentParity(sourceDocuments, payload.entryDigests, payload.entrySizes)
  ];
  const notebookRendererProblems = inspectNotebookRendererBundle(notebookRenderer);

  if (!bundleRelativeCodicon.test(webviewCss)) {
    throw new Error(`Invalid ${basename(vsix)}. webview.css must load codicon.ttf from its own bundle directory.`);
  }
  if (packagedDocumentProblems.length > 0) {
    throw new Error(`Invalid ${basename(vsix)}. ${packagedDocumentProblems.join(" ")}`);
  }
  if (notebookRendererProblems.length > 0) {
    throw new Error(`Invalid ${basename(vsix)}. ${notebookRendererProblems.join(" ")}`);
  }

  console.log(`Verified ${basename(vsix)} (${archiveEntries.length} archive entries).`);
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
