import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import ts from "typescript";

const COMMONJS_DEFAULT_LIMITS = Object.freeze({
  maximumBytes: 16 * 1024 * 1024,
  maximumEdges: 4_096,
  maximumFileBytes: 4 * 1024 * 1024,
  maximumModules: 512
});

const COMMONJS_BUILTINS = new Set(
  builtinModules.flatMap((name) => (name.startsWith("node:") ? [name, name.slice(5)] : [name, `node:${name}`]))
);

export function reconcileGeneratedCommonJsFileClosure(options) {
  const policy = normalizeCommonJsPolicy(options);
  const root = canonicalDirectoryPath(options?.root, "generated CommonJS closure root");
  const entrypoint = canonicalContainedFilePath(root, options?.entrypoint, "entrypoint");
  return reconcileCommonJsClosure({
    ...policy,
    entrypoint: normalizeModulePath(relative(root, entrypoint).split(sep).join("/"), "entrypoint"),
    load(modulePath) {
      const absolute = canonicalContainedFilePath(root, resolve(root, ...modulePath.split("/")), "compiled module");
      return readRegularUtf8File(absolute, policy.limits.maximumFileBytes);
    },
    resolveLocal(fromModule, specifier) {
      const requested = resolveLocalPath(fromModule, specifier);
      const matches = [];
      for (const candidate of moduleCandidates(requested)) {
        const absolute = resolve(root, ...candidate.split("/"));
        try {
          canonicalContainedFilePath(root, absolute, "local module edge");
          matches.push(candidate);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
      if (matches.length !== 1) throw new Error("A generated CommonJS local edge is unresolved or ambiguous.");
      return matches[0];
    }
  });
}

export function reconcileOpenWranglerCompiledCommonJsClosure({ root, outputRoot }) {
  if (outputRoot !== "dist" && outputRoot !== "dist-test") {
    throw new Error("Open Wrangler compiled CommonJS closure requires the dist or dist-test output root.");
  }
  const canonicalRoot = canonicalDirectoryPath(root, "Open Wrangler compiled repository root");
  const compiledRoot = canonicalDirectoryPath(resolve(canonicalRoot, outputRoot), "Open Wrangler compiled output root");
  return reconcileGeneratedCommonJsFileClosure({
    root: compiledRoot,
    expectedHostExternals: ["vscode"],
    expectedPackagedExternals: outputRoot === "dist-test" ? ["playwright-core"] : [],
    limits: {
      maximumModules: 256,
      maximumEdges: 4_096,
      maximumFileBytes: 4 * 1024 * 1024,
      maximumBytes: 16 * 1024 * 1024
    },
    entrypoint:
      outputRoot === "dist-test"
        ? resolve(compiledRoot, "test", "extensionHost", "index.js")
        : resolve(compiledRoot, "extension", "activate.js")
  });
}

export function reconcileGeneratedCommonJsModuleClosure(options) {
  const policy = normalizeCommonJsPolicy(options);
  const modules = normalizeCommonJsModules(options?.modules, policy.limits);
  const entrypoint = normalizeModulePath(options?.entrypoint, "entrypoint");
  if (!modules.has(entrypoint)) {
    throw new Error("The generated CommonJS entrypoint is missing from its module map.");
  }
  return reconcileCommonJsClosure({
    ...policy,
    entrypoint,
    load(modulePath) {
      const source = modules.get(modulePath);
      if (source === undefined) throw new Error("A generated CommonJS local edge is unresolved.");
      return source;
    },
    resolveLocal(fromModule, specifier) {
      const requested = resolveLocalPath(fromModule, specifier);
      const matches = moduleCandidates(requested).filter((candidate) => modules.has(candidate));
      if (matches.length !== 1) throw new Error("A generated CommonJS local edge is unresolved or ambiguous.");
      return matches[0];
    }
  });
}

function reconcileCommonJsClosure({
  entrypoint,
  expectedHostExternals,
  expectedPackagedExternals,
  limits,
  load,
  resolveLocal
}) {
  const queue = [entrypoint];
  const visited = new Set();
  const hostExternals = new Set();
  const packagedExternals = new Set();
  let bytes = 0;
  let edges = 0;
  while (queue.length > 0) {
    const modulePath = queue.shift();
    if (visited.has(modulePath)) continue;
    if (visited.size >= limits.maximumModules) {
      throw new Error("The generated CommonJS closure exceeded its module bound.");
    }
    const source = load(modulePath);
    bytes += Buffer.byteLength(source, "utf8");
    if (bytes > limits.maximumBytes) throw new Error("The generated CommonJS closure exceeded its byte bound.");
    visited.add(modulePath);
    for (const specifier of parseCommonJsEdges(modulePath, source)) {
      edges += 1;
      if (edges > limits.maximumEdges) throw new Error("The generated CommonJS closure exceeded its edge bound.");
      if (COMMONJS_BUILTINS.has(specifier)) continue;
      if (isUnsafeAbsoluteSpecifier(specifier)) {
        throw new Error("A generated CommonJS module contains an absolute module edge.");
      }
      if (isRelativeSpecifier(specifier)) {
        const target = resolveLocal(modulePath, specifier);
        if (!visited.has(target)) queue.push(target);
        continue;
      }
      const packageName = externalPackageName(specifier);
      if (expectedHostExternals.has(specifier)) hostExternals.add(specifier);
      else if (expectedPackagedExternals.has(specifier)) packagedExternals.add(specifier);
      else {
        throw new Error(
          `The generated CommonJS closure contains unknown external package ${JSON.stringify(packageName)}.`
        );
      }
    }
  }
  assertExactExternals("host", expectedHostExternals, hostExternals);
  assertExactExternals("packaged", expectedPackagedExternals, packagedExternals);
  return Object.freeze({
    entrypoint,
    hostExternals: Object.freeze([...hostExternals].sort()),
    modules: Object.freeze([...visited].sort()),
    packagedExternals: Object.freeze([...packagedExternals].sort())
  });
}

function parseCommonJsEdges(modulePath, source) {
  const syntax = ts.createSourceFile(modulePath, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  if (syntax.parseDiagnostics.length > 0) throw new Error("A generated CommonJS module is not valid JavaScript.");
  const edges = [];
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isExportAssignment(node)
    ) {
      throw new Error("A generated CommonJS module contains unexpected module syntax.");
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        throw new Error("A generated CommonJS module contains a dynamic import.");
      }
      if (
        ts.isIdentifier(node.expression) &&
        (node.expression.text === "eval" || node.expression.text === "Function")
      ) {
        throw new Error("A generated CommonJS module contains dynamic code evaluation.");
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        if (node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0])) {
          throw new Error("A generated CommonJS module contains a dynamic require.");
        }
        const specifier = node.arguments[0].text;
        if (specifier.length === 0 || Buffer.byteLength(specifier, "utf8") > 1_024) {
          throw new Error("A generated CommonJS module contains an invalid module specifier.");
        }
        edges.push(specifier);
      }
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function") {
      throw new Error("A generated CommonJS module contains dynamic code evaluation.");
    }
    ts.forEachChild(node, visit);
  };
  visit(syntax);
  return edges;
}

function normalizeCommonJsPolicy(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("Generated CommonJS closure reconciliation requires one options object.");
  }
  const expectedHostExternals = normalizeExternalSet(options.expectedHostExternals, "host");
  const expectedPackagedExternals = normalizeExternalSet(options.expectedPackagedExternals, "packaged");
  for (const name of expectedHostExternals) {
    if (expectedPackagedExternals.has(name)) {
      throw new Error("Generated CommonJS host and packaged external sets must not overlap.");
    }
  }
  const limits = options.limits ?? COMMONJS_DEFAULT_LIMITS;
  if (
    !limits ||
    typeof limits !== "object" ||
    Array.isArray(limits) ||
    !Number.isSafeInteger(limits.maximumModules) ||
    limits.maximumModules <= 0 ||
    !Number.isSafeInteger(limits.maximumEdges) ||
    limits.maximumEdges <= 0 ||
    !Number.isSafeInteger(limits.maximumFileBytes) ||
    limits.maximumFileBytes <= 0 ||
    !Number.isSafeInteger(limits.maximumBytes) ||
    limits.maximumBytes < limits.maximumFileBytes
  ) {
    throw new Error("Generated CommonJS closure reconciliation requires fixed bounded limits.");
  }
  return Object.freeze({ expectedHostExternals, expectedPackagedExternals, limits: Object.freeze({ ...limits }) });
}

function normalizeExternalSet(value, label) {
  if (!Array.isArray(value) || value.length > 32) {
    throw new Error(`Generated CommonJS ${label} externals must be one bounded array.`);
  }
  const result = new Set();
  for (const name of value) {
    if (typeof name !== "string" || externalPackageName(name) !== name || result.has(name)) {
      throw new Error(`Generated CommonJS ${label} externals contain an invalid package name.`);
    }
    result.add(name);
  }
  return result;
}

function normalizeCommonJsModules(rawModules, limits) {
  if (!rawModules || typeof rawModules[Symbol.iterator] !== "function") {
    throw new Error("Generated CommonJS closure reconciliation requires an iterable module map.");
  }
  const modules = new Map();
  let bytes = 0;
  for (const item of rawModules) {
    if (!Array.isArray(item) || item.length !== 2) {
      throw new Error("A generated CommonJS module-map entry is malformed.");
    }
    const modulePath = normalizeModulePath(item[0], "module-map path");
    if (modules.has(modulePath)) throw new Error("The generated CommonJS module map contains a duplicate path.");
    const source = Buffer.isBuffer(item[1]) ? decodeUtf8(item[1]) : item[1];
    if (typeof source !== "string") throw new Error("A generated CommonJS module-map source is malformed.");
    const size = Buffer.byteLength(source, "utf8");
    if (size <= 0 || size > limits.maximumFileBytes) {
      throw new Error("A generated CommonJS module-map source exceeds its file bound.");
    }
    bytes += size;
    if (modules.size >= limits.maximumModules || bytes > limits.maximumBytes) {
      throw new Error("The generated CommonJS module map exceeded its fixed bounds.");
    }
    modules.set(modulePath, source);
  }
  return modules;
}

function moduleCandidates(requested) {
  return requested.endsWith(".js") ? [requested] : [`${requested}.js`, `${requested}/index.js`];
}

function resolveLocalPath(fromModule, specifier) {
  const requested = posix.normalize(posix.join(posix.dirname(fromModule), specifier));
  if (
    !requested ||
    requested.length > 4_096 ||
    requested.includes("\\") ||
    posix.isAbsolute(requested) ||
    requested === "." ||
    requested === ".." ||
    requested.startsWith("../") ||
    requested.endsWith("/")
  ) {
    throw new Error("A generated CommonJS local edge escapes its closure root.");
  }
  return requested;
}

function normalizeModulePath(value, label) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4_096 ||
    value.includes("\\") ||
    posix.isAbsolute(value) ||
    posix.normalize(value) !== value ||
    value === "." ||
    value === ".." ||
    value.startsWith("../") ||
    !value.endsWith(".js")
  ) {
    throw new Error(`The generated CommonJS ${label} is invalid.`);
  }
  return value;
}

function externalPackageName(specifier) {
  if (typeof specifier !== "string" || specifier.length === 0 || specifier.includes("\\")) return undefined;
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) {
    return parts.length >= 2 && parts[0] && parts[1] ? `${parts[0]}/${parts[1]}` : undefined;
  }
  return parts[0] || undefined;
}

function isRelativeSpecifier(specifier) {
  return specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");
}

function isUnsafeAbsoluteSpecifier(specifier) {
  return (
    isAbsolute(specifier) ||
    /^[A-Za-z]:[\\/]/u.test(specifier) ||
    specifier.startsWith("file:") ||
    specifier.startsWith("/")
  );
}

function assertExactExternals(label, expected, actual) {
  if (expected.size !== actual.size || [...expected].some((name) => !actual.has(name))) {
    throw new Error(`The generated CommonJS closure has missing or stale expected ${label} externals.`);
  }
}

function isContainedBy(root, candidate) {
  const fromRoot = relative(root, candidate);
  return fromRoot !== "" && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

function canonicalDirectoryPath(dirPath, label) {
  if (typeof dirPath !== "string" || !isAbsolute(dirPath) || dirPath.length > 16_384) {
    throw new Error(`The generated CommonJS closure requires one bounded absolute ${label} path.`);
  }
  const resolved = resolve(dirPath);
  const canonical = realpathSync(resolved);
  const metadata = lstatSync(resolved);
  if (canonical !== resolved || !metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`The generated CommonJS closure requires one canonical regular ${label}.`);
  }
  return canonical;
}

function canonicalContainedFilePath(root, filePath, label) {
  if (
    typeof filePath !== "string" ||
    !isAbsolute(filePath) ||
    resolve(filePath) !== filePath ||
    !isContainedBy(root, filePath)
  ) {
    throw new Error(`The generated CommonJS ${label} escapes its closure root.`);
  }
  const canonical = realpathSync.native(filePath);
  if (canonical !== filePath || !isContainedBy(root, canonical)) {
    throw new Error(`The generated CommonJS ${label} contains or traverses a link.`);
  }
  return canonical;
}

function readRegularUtf8File(filePath, maximumBytes) {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const metadata = fstatSync(fd);
    if (!metadata.isFile() || metadata.size <= 0 || metadata.size > maximumBytes) {
      throw new Error("A generated CommonJS module must be one bounded regular file.");
    }
    return decodeUtf8(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

function decodeUtf8(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error("A generated CommonJS module must contain valid UTF-8.", { cause: error });
  }
}
