import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inspectVsixArchive, MAX_VSIX_BYTES } from "./vsix-archive.mjs";
import { inspectVsixPreReleaseMetadata } from "./vsix-contents.mjs";

const EXTENSION_ID = "Matt17BR.openwrangler";
const OPEN_VSX_BASE = "https://open-vsx.org/api/Matt17BR/openwrangler";
const MARKETPLACE_QUERY_URL = "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery";

class RetryableVerificationError extends Error {}

function isRetryableStatus(status) {
  return status === 404 || status === 408 || status === 429 || status >= 500;
}

async function readBoundedBytes(response, maxBytes, label) {
  if (!response.ok) {
    const message = `${label} returned HTTP ${response.status}.`;
    if (isRetryableStatus(response.status)) throw new RetryableVerificationError(message);
    throw new Error(message);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0 || buffer.length > maxBytes) {
    throw new Error(`${label} returned ${buffer.length} bytes (limit ${maxBytes}).`);
  }
  return buffer;
}

async function fetchOrRetry(fetchImpl, url, init, label) {
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    throw new RetryableVerificationError(
      `${label} request failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

async function fetchOpenVsxMetadata(version, fetchImpl) {
  const response = await fetchOrRetry(
    fetchImpl,
    `${OPEN_VSX_BASE}/${encodeURIComponent(version)}`,
    undefined,
    "Open VSX metadata"
  );
  if (response.status === 404) return undefined;
  const data = JSON.parse((await readBoundedBytes(response, 1024 * 1024, "Open VSX metadata")).toString("utf8"));
  if (data.error) return undefined;
  return {
    version: data.version,
    preRelease: Boolean(data.preRelease),
    downloadUrl: data.files?.download
  };
}

async function fetchMarketplaceMetadata(version, fetchImpl) {
  const response = await fetchOrRetry(
    fetchImpl,
    MARKETPLACE_QUERY_URL,
    {
      method: "POST",
      headers: {
        Accept: "application/json;api-version=7.1-preview.1",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        filters: [{ criteria: [{ filterType: 7, value: EXTENSION_ID }] }],
        flags: 0x1 | 0x2 | 0x10
      })
    },
    "Marketplace query"
  );
  const payload = JSON.parse((await readBoundedBytes(response, 4 * 1024 * 1024, "Marketplace query")).toString("utf8"));
  const extension = payload.results?.[0]?.extensions?.[0];
  const entry = extension?.versions?.find((item) => item.version === version);
  if (!entry) return undefined;
  const preReleaseProp = entry.properties?.find((p) => p.key === "Microsoft.VisualStudio.Code.PreRelease");
  const vsixFile = entry.files?.find((f) => f.assetType === "Microsoft.VisualStudio.Services.VSIXPackage");
  return {
    version: entry.version,
    preRelease: preReleaseProp?.value === "true",
    downloadUrl: vsixFile?.source
  };
}

export async function verifyPublishedExtension({
  registry,
  candidateBytes,
  attempts = 15,
  delayMs = 20_000,
  fetchImpl = fetch,
  sleep = delay
}) {
  if (registry !== "open-vsx" && registry !== "marketplace") {
    throw new Error(`Unsupported registry: ${String(registry)}`);
  }
  const candidate = await inspectVsixArchive(candidateBytes);
  const manifest = JSON.parse(candidate.packagedPackageJson);
  const expectedVersion = manifest.version;
  const expectedPreRelease = Boolean(manifest.preview);

  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const metadata =
        registry === "open-vsx"
          ? await fetchOpenVsxMetadata(expectedVersion, fetchImpl)
          : await fetchMarketplaceMetadata(expectedVersion, fetchImpl);
      if (!metadata) {
        throw new RetryableVerificationError(`${registry} does not list ${EXTENSION_ID} v${expectedVersion} yet.`);
      }
      if (metadata.version !== expectedVersion || metadata.preRelease !== expectedPreRelease) {
        throw new Error(
          `${registry} metadata mismatch: expected v${expectedVersion} (preRelease=${expectedPreRelease}), got v${metadata.version} (preRelease=${metadata.preRelease}).`
        );
      }
      if (typeof metadata.downloadUrl !== "string" || !metadata.downloadUrl.startsWith("https://")) {
        throw new Error(`${registry} did not return a valid HTTPS download URL.`);
      }
      const publishedBytes = await readBoundedBytes(
        await fetchOrRetry(fetchImpl, metadata.downloadUrl, undefined, `${registry} VSIX download`),
        MAX_VSIX_BYTES,
        `${registry} VSIX download`
      );
      const published = await inspectVsixArchive(publishedBytes);
      const publishedManifest = JSON.parse(published.packagedPackageJson);
      const preReleaseProblems = inspectVsixPreReleaseMetadata(published.packagedPackageJson, published.vsixManifest);
      if (
        publishedManifest.publisher !== manifest.publisher ||
        publishedManifest.name !== manifest.name ||
        publishedManifest.version !== expectedVersion ||
        Boolean(publishedManifest.preview) !== expectedPreRelease ||
        preReleaseProblems.length > 0
      ) {
        throw new Error(
          `${registry} published VSIX package metadata does not match candidate (${preReleaseProblems.join(" ") || "manifest mismatch"}).`
        );
      }
      return Object.freeze({
        registry,
        version: expectedVersion,
        preRelease: expectedPreRelease,
        entries: published.archiveEntries.length,
        attempt
      });
    } catch (error) {
      if (!(error instanceof RetryableVerificationError)) throw error;
      lastError = error;
      if (attempt < attempts) {
        const backoffMs = Math.min(delayMs, Math.min(delayMs, 2_000) * 2 ** (attempt - 1));
        await sleep(backoffMs);
      }
    }
  }
  throw lastError;
}

async function main() {
  const args = process.argv.slice(2);
  let registry;
  let candidatePath;
  let attempts = 15;
  let delayMs = 20_000;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--open-vsx") registry = "open-vsx";
    else if (arg === "--marketplace") registry = "marketplace";
    else if (arg === "--attempts") attempts = Number(args[++i]);
    else if (arg === "--delay-ms") delayMs = Number(args[++i]);
    else if (!arg.startsWith("--") && candidatePath === undefined) candidatePath = resolve(process.cwd(), arg);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!registry || !candidatePath) {
    throw new Error(
      "Usage: node scripts/verify-published-extension.mjs (--open-vsx|--marketplace) <vsix> [--attempts N] [--delay-ms MS]"
    );
  }
  const result = await verifyPublishedExtension({
    registry,
    candidateBytes: readFileSync(candidatePath),
    attempts,
    delayMs
  });
  console.log(
    `Verified ${EXTENSION_ID} v${result.version} on ${result.registry} (${result.preRelease ? "preview" : "stable"}, ${result.entries} entries, attempt ${result.attempt}).`
  );
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
