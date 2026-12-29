import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

function collectUsedCodiconNames(rootDir: string): Set<string> {
  const used = new Set<string>();
  const scanFile = (filePath: string) => {
    const content = readFileSync(filePath, "utf8");
    for (const match of content.matchAll(/codicon-([a-z0-9-]+)/gu)) {
      used.add(match[1]!);
    }
    if (filePath.endsWith("operationCatalog.generated.ts")) {
      for (const match of content.matchAll(/\bicon:\s*"([a-z0-9-]+)"/gu)) {
        used.add(match[1]!);
      }
    }
  };
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (/\.(?:ts|tsx|css)$/u.test(entry.name)) scanFile(fullPath);
    }
  };
  walk(resolve(rootDir, "src/webviews"));
  scanFile(resolve(rootDir, "src/shared/operationCatalog.generated.ts"));
  return used;
}

function subsetCodiconCss(rootDir: string): Plugin {
  return {
    name: "openwrangler-subset-codicons",
    enforce: "pre",
    transform(code, id) {
      const normalized = id.replaceAll("\\", "/");
      if (!normalized.endsWith("/@vscode/codicons/dist/codicon.css")) return null;
      const used = collectUsedCodiconNames(rootDir);
      const filtered = code
        .split("\n")
        .filter((line) => {
          const match = /^\.codicon-([a-z0-9-]+):before\s*\{/u.exec(line);
          return match === null || used.has(match[1]!);
        })
        .join("\n");
      return { code: filtered, map: null };
    }
  };
}

const realRContractTests = [
  "src/test/rFrameContract.cross.test.ts",
  "src/test/rInteractiveSessionTransport.cross.test.ts",
  "src/test/rKernelTransport.cross.test.ts",
  "src/test/rProcessTransport.cross.test.ts"
];
const domTests = [
  "src/test/**/*.test.tsx",
  "src/test/gridClipboard.unit.test.ts",
  "src/test/notebookRenderer.unit.test.ts"
];
const testOptions = {
  alias: [{ find: "vscode", replacement: resolve(import.meta.dirname, "src/test/vscode.mock.ts") }],
  globals: true,
  // Hosted Windows runners can take more than Vitest's 5-second default to
  // initialize concurrent jsdom/React files. Keep every test bounded while
  // avoiding platform-load failures unrelated to an individual assertion.
  testTimeout: 15_000,
  // Real-R contracts are an explicit test tier with their own environment,
  // package preflight, and bounded phase runner. Keep ordinary Vitest runs
  // honest instead of discovering and conditionally skipping that tier.
  ...(process.env.OPEN_WRANGLER_R_CONTRACT_TESTS === "1" ? {} : { exclude: realRContractTests })
};

export default defineConfig(({ mode }) => {
  const notebookRendererBuild = mode === "notebook-renderer";
  return {
    base: "./",
    plugins: notebookRendererBuild ? [] : [subsetCodiconCss(import.meta.dirname), react()],
    publicDir: notebookRendererBuild ? false : "assets",
    build: {
      outDir: "media",
      emptyOutDir: false,
      sourcemap: true,
      rollupOptions: {
        preserveEntrySignatures: "strict",
        input: notebookRendererBuild
          ? resolve(import.meta.dirname, "src/webviews/notebookRenderer.ts")
          : {
              webview: resolve(import.meta.dirname, "src/webviews/main.tsx")
            },
        output: {
          entryFileNames: notebookRendererBuild ? "notebookRenderer.js" : "[name].js",
          chunkFileNames: (chunkInfo) => `webview-${chunkInfo.name.replaceAll(".", "-")}.js`,
          assetFileNames: "[name][extname]",
          codeSplitting: notebookRendererBuild
            ? false
            : {
                groups: [
                  {
                    name: "vendor-react",
                    test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/u,
                    priority: 20
                  }
                ]
              }
        }
      }
    },
    test: {
      // Vitest otherwise derives its fork count from the host CPU count. Keep
      // ordinary suites bounded on high-core developer and CI hosts.
      maxWorkers: 4,
      projects: [
        {
          test: {
            ...testOptions,
            name: "node",
            environment: "node",
            include: ["src/test/**/*.test.ts"],
            exclude: [...(testOptions.exclude ?? []), ...domTests]
          }
        },
        {
          test: {
            ...testOptions,
            name: "dom",
            environment: "jsdom",
            include: domTests,
            setupFiles: ["src/test/domMatchersSetup.ts", "src/test/popoverTestSetup.ts"]
          }
        }
      ]
    }
  };
});
