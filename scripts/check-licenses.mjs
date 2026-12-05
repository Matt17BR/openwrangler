import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const APPROVED_PROJECT_LICENSE = Object.freeze({
  spdx: "MIT",
  sha256: "1436578df6da613a94af2095a3bc369ec565175f8b32d4d89f7af5cd5de9ca16"
});

const allowedLicenses = new Set(["MIT", "CC-BY-4.0"]);
const noticeGroups = [
  {
    name: "CodeMirror and Lezer",
    matches: (name) =>
      name.startsWith("@codemirror/") ||
      name.startsWith("@lezer/") ||
      ["@marijn/find-cluster-break", "crelt", "style-mod", "w3c-keyname"].includes(name)
  },
  {
    name: "React",
    matches: (name) => ["react", "react-dom", "scheduler"].includes(name)
  },
  {
    name: "Codicons",
    matches: (name) => name === "@vscode/codicons"
  }
];

export function inspectProjectLicensePolicy({ packageJsonSource, licenseBytes }) {
  if (typeof packageJsonSource !== "string" || !Buffer.isBuffer(licenseBytes)) {
    throw new TypeError("Project license policy requires package metadata and exact license bytes.");
  }

  let packageJson;
  try {
    packageJson = JSON.parse(packageJsonSource);
  } catch {
    return ["package.json must contain valid JSON before its project license can be checked."];
  }

  const errors = [];
  if (packageJson.license !== APPROVED_PROJECT_LICENSE.spdx) {
    errors.push(`package.json must declare the approved ${APPROVED_PROJECT_LICENSE.spdx} project license.`);
  }
  const digest = createHash("sha256").update(licenseBytes).digest("hex");
  if (digest !== APPROVED_PROJECT_LICENSE.sha256) {
    errors.push("LICENSE must byte-match the reviewed Open Wrangler MIT license text.");
  }
  return errors;
}

export function inspectDependencyLicensePolicy({ root, lock, notices }) {
  if (typeof root !== "string" || typeof lock !== "object" || lock === null || typeof notices !== "string") {
    throw new TypeError("Dependency license policy requires a root, lockfile object, and notices text.");
  }

  const errors = [];
  const productionPackages = [];
  for (const [packagePath, metadata] of Object.entries(lock.packages)) {
    if (metadata.link) {
      if (lock.packages[metadata.resolved] === undefined) {
        errors.push(`${packagePath} has no lockfile-owned link target.`);
      }
      continue;
    }
    if (!packagePath || metadata.dev) continue;
    const manifest = JSON.parse(readFileSync(resolve(root, packagePath, "package.json"), "utf8"));
    const name = manifest.name ?? metadata.name ?? packagePath.split("node_modules/").at(-1);
    const license = manifest.license ?? metadata.license;
    productionPackages.push({ name, license });
    if (!license) errors.push(`${name} does not declare a license.`);
    else if (!allowedLicenses.has(license)) errors.push(`${name} uses unapproved production license ${license}.`);

    const group = noticeGroups.find((candidate) => candidate.matches(name));
    if (!group) errors.push(`${name} is not assigned to a third-party notice group.`);
    else if (!notices.includes(group.name)) errors.push(`THIRD_PARTY_NOTICES.md is missing ${group.name}.`);
  }

  for (const required of [
    "MIT",
    "CC-BY-4.0",
    "Pandas",
    "Polars",
    "PyArrow",
    "openpyxl",
    "fastexcel",
    "fsspec: BSD-3-Clause License"
  ]) {
    if (!notices.includes(required)) errors.push(`THIRD_PARTY_NOTICES.md is missing ${required}.`);
  }
  return { errors, productionPackages };
}

export function inspectVendoredRuntimeLicensePolicy({
  packageJsonSource,
  lock,
  notices,
  jsYamlPackageJsonSource,
  jsYamlLicenseBytes,
  vendoredPackagingManifestSource,
  vendoredPackagingLicenseBytes,
  vendoredPackagingApacheLicenseBytes,
  vendoredPackagingBsdLicenseBytes
}) {
  if (
    typeof packageJsonSource !== "string" ||
    typeof lock !== "object" ||
    lock === null ||
    typeof notices !== "string" ||
    typeof jsYamlPackageJsonSource !== "string" ||
    !Buffer.isBuffer(jsYamlLicenseBytes) ||
    typeof vendoredPackagingManifestSource !== "string" ||
    !Buffer.isBuffer(vendoredPackagingLicenseBytes) ||
    !Buffer.isBuffer(vendoredPackagingApacheLicenseBytes) ||
    !Buffer.isBuffer(vendoredPackagingBsdLicenseBytes)
  ) {
    throw new TypeError("Vendored runtime license policy requires package metadata, license text, and notices text.");
  }

  let packageJson;
  let jsYamlPackageJson;
  let vendoredPackagingManifest;
  try {
    packageJson = JSON.parse(packageJsonSource);
    jsYamlPackageJson = JSON.parse(jsYamlPackageJsonSource);
    vendoredPackagingManifest = JSON.parse(vendoredPackagingManifestSource);
  } catch {
    return ["Package metadata must contain valid JSON before the vendored runtime can be checked."];
  }

  const errors = [];
  if (packageJson.dependencies?.["js-yaml"] !== undefined) {
    errors.push("js-yaml must remain a development dependency because only its CommonJS runtime is bundled.");
  }
  const locked = lock.packages?.["node_modules/js-yaml"];
  if (
    typeof locked?.version !== "string" ||
    locked.dev !== true ||
    locked.license !== "MIT" ||
    packageJson.devDependencies?.["js-yaml"] !== `^${locked.version}`
  ) {
    errors.push("package.json and package-lock.json must agree on one MIT js-yaml development dependency.");
  }
  if (
    jsYamlPackageJson?.name !== "js-yaml" ||
    jsYamlPackageJson?.version !== locked?.version ||
    jsYamlPackageJson?.license !== "MIT"
  ) {
    errors.push("The installed js-yaml package must match the lockfile and declare the MIT license.");
  }
  const exactLicense = jsYamlLicenseBytes.toString("utf8");
  if (exactLicense.length === 0 || !notices.includes("js-yaml") || !notices.includes(exactLicense)) {
    errors.push("THIRD_PARTY_NOTICES.md must include js-yaml's complete installed MIT notice.");
  }
  const packages = Array.isArray(vendoredPackagingManifest?.packages) ? vendoredPackagingManifest.packages : [];
  const packaging = packages.find((item) => item?.name === "packaging");
  if (
    packaging?.version !== "26.3" ||
    packaging?.license !== "Apache-2.0 OR BSD-2-Clause" ||
    packaging?.source !== "https://github.com/pypa/packaging/archive/refs/tags/26.3.tar.gz" ||
    packaging?.directory !== "packaging" ||
    packaging?.record !== "packaging/RECORD" ||
    JSON.stringify(packaging?.licenseFiles) !== JSON.stringify(["LICENSE", "LICENSE.APACHE", "LICENSE.BSD"])
  ) {
    errors.push("The vendored packaging manifest must pin packaging 26.3, its source, record and license files.");
  }
  for (const [label, bytes] of [
    ["LICENSE", vendoredPackagingLicenseBytes],
    ["LICENSE.APACHE", vendoredPackagingApacheLicenseBytes],
    ["LICENSE.BSD", vendoredPackagingBsdLicenseBytes]
  ]) {
    if (bytes.length === 0) errors.push(`The vendored packaging ${label} file must not be empty.`);
  }
  for (const required of [
    "packaging` 26.3",
    "Apache-2.0 OR BSD-2-Clause",
    "python/openwrangler_vendor/packaging/LICENSE",
    "LICENSE.APACHE",
    "LICENSE.BSD"
  ]) {
    if (!notices.includes(required)) errors.push(`THIRD_PARTY_NOTICES.md is missing ${required}.`);
  }
  return errors;
}

export function runLicenseCheck(root = resolve(import.meta.dirname, "..")) {
  const lock = JSON.parse(readFileSync(resolve(root, "package-lock.json"), "utf8"));
  const notices = readFileSync(resolve(root, "THIRD_PARTY_NOTICES.md"), "utf8");
  const packageJsonSource = readFileSync(resolve(root, "package.json"), "utf8");
  const errors = inspectProjectLicensePolicy({
    packageJsonSource,
    licenseBytes: readFileSync(resolve(root, "LICENSE"))
  });
  const dependencyPolicy = inspectDependencyLicensePolicy({ root, lock, notices });
  errors.push(...dependencyPolicy.errors);
  errors.push(
    ...inspectVendoredRuntimeLicensePolicy({
      packageJsonSource,
      lock,
      notices,
      jsYamlPackageJsonSource: readFileSync(resolve(root, "node_modules/js-yaml/package.json"), "utf8"),
      jsYamlLicenseBytes: readFileSync(resolve(root, "node_modules/js-yaml/LICENSE")),
      vendoredPackagingManifestSource: readFileSync(resolve(root, "python/openwrangler_vendor/VENDORED.json"), "utf8"),
      vendoredPackagingLicenseBytes: readFileSync(resolve(root, "python/openwrangler_vendor/packaging/LICENSE")),
      vendoredPackagingApacheLicenseBytes: readFileSync(
        resolve(root, "python/openwrangler_vendor/packaging/LICENSE.APACHE")
      ),
      vendoredPackagingBsdLicenseBytes: readFileSync(resolve(root, "python/openwrangler_vendor/packaging/LICENSE.BSD"))
    })
  );

  if (errors.length) throw new Error(`License policy failed:\n- ${[...new Set(errors)].join("\n- ")}`);

  const counts = new Map();
  for (const dependency of dependencyPolicy.productionPackages) {
    counts.set(dependency.license, (counts.get(dependency.license) ?? 0) + 1);
  }
  return `Verified the ${APPROVED_PROJECT_LICENSE.spdx} project license, js-yaml's bundled MIT notice, packaging 26.3's bundled license, and ${
    dependencyPolicy.productionPackages.length
  } bundled production packages: ${[...counts.entries()].map(([license, count]) => `${count} ${license}`).join(", ")}.`;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  try {
    console.log(runLicenseCheck());
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "License policy failed."}\n`);
    process.exitCode = 1;
  }
}
