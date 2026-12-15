import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const APP_NODE_MODULES = process.env.DSH_APP_NODE_MODULES || undefined;
const LOCAL_FRAMEWORK = new URL("../node_modules/@deepseek-ai/dsh-llm", import.meta.url);
const FRAMEWORK_AVAILABLE = APP_NODE_MODULES
  ? existsSync(join(APP_NODE_MODULES, "@deepseek-ai/dsh-llm"))
  : existsSync(LOCAL_FRAMEWORK);

const PURE_SRC_FILES = [
  "debug.ts",
  "guidance.ts",
  "markdown.ts",
  "memory-frontmatter.ts",
  "paths.ts",
  "project-settings.ts",
  "render.ts",
  "rule-frontmatter.ts",
  "rule-glob.ts",
  "rules.ts",
  "shell-paths.ts",
  "store.ts"
];

/**
 * Match ES static imports/exports and dynamic import() of a given scope/package,
 * distinguishing type-only imports (`import type ...` / `export type ...`).
 */
function findModuleSpecifiers(source, packagePrefix) {
  const results = [];
  const staticImport = /^\s*(import|export)\s+(type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/gmu;
  for (const match of source.matchAll(staticImport)) {
    const [, , typeKeyword, specifier] = match;
    if (specifier.startsWith(packagePrefix)) {
      results.push({ specifier, typeOnly: typeKeyword !== undefined });
    }
  }
  const sideEffectImport = /^\s*import\s+["']([^"']+)["']/gmu;
  for (const match of source.matchAll(sideEffectImport)) {
    if (match[1].startsWith(packagePrefix)) {
      results.push({ specifier: match[1], typeOnly: false });
    }
  }
  const dynamicImport = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu;
  for (const match of source.matchAll(dynamicImport)) {
    if (match[1].startsWith(packagePrefix)) {
      results.push({ specifier: match[1], typeOnly: false });
    }
  }
  return results;
}

test("package.json keeps @deepseek-ai/* as peers and bundle metadata matches cordis.patch.yml", async () => {
  const pkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8"));
  const deps = Object.keys(pkg.dependencies ?? {});
  const badDeps = deps.filter((name) => name.startsWith("@deepseek-ai/"));
  assert.deepEqual(
    badDeps,
    [],
    "Framework packages (@deepseek-ai/*) must stay in peerDependencies, never dependencies"
  );

  assert.equal(pkg.name, "@y0shua1ee/dsh-auto-memory");
  assert.equal(pkg.dsh?.bundle?.patch, "./cordis.patch.yml");

  for (const rel of [pkg.main, pkg.types, pkg.icon, pkg.dsh.bundle.patch, ...Object.values(pkg.exports)]) {
    assert.equal(
      existsSync(join(REPO_ROOT, rel)),
      true,
      `package.json references missing file: ${rel}`
    );
  }
  for (const rel of pkg.files) {
    assert.equal(
      existsSync(join(REPO_ROOT, rel)),
      true,
      `package.json files entry does not exist: ${rel}`
    );
  }

  const patch = await readFile(join(REPO_ROOT, "cordis.patch.yml"), "utf8");
  assert.match(
    patch,
    /^\s*-\s*id:\s*dsh-auto-memory\s*$/mu,
    "cordis.patch.yml must keep bundle row id `dsh-auto-memory` (not `auto-memory`)"
  );
  assert.match(
    patch,
    new RegExp(`^\\s*name:\\s*['"]?${pkg.name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}['"]?\\s*$`, "mu"),
    "cordis.patch.yml row name must match package.json name"
  );
});

test("CI lowest peer pins match the lower bounds of package.json peerDependencies", async () => {
  const pkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8"));
  const workflow = await readFile(join(REPO_ROOT, ".github/workflows/test.yml"), "utf8");

  const pinned = new Map();
  for (const match of workflow.matchAll(/(@deepseek-ai\/[a-z0-9-]+)@([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)/gu)) {
    pinned.set(match[1], match[2]);
  }

  for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
    if (!name.startsWith("@deepseek-ai/")) continue;
    const lowerBound = /^\^?([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)/u.exec(range.trim());
    assert.ok(lowerBound !== null, `Could not parse lower bound for peer ${name}: ${range}`);
    assert.equal(
      pinned.get(name),
      lowerBound[1],
      `CI lowest peer pin for ${name} must match peerDependencies lower bound (${lowerBound[1]}); update .github/workflows/test.yml when raising peer ranges`
    );
  }
  assert.equal(
    pinned.size,
    Object.keys(pkg.peerDependencies ?? {}).filter((n) => n.startsWith("@deepseek-ai/")).length,
    "CI lowest peer pins must cover the exact set of @deepseek-ai/* peerDependencies"
  );
});

test("module dependency boundaries: pure modules, tool.ts, and type-only dsh-agent", async () => {
  for (const file of PURE_SRC_FILES) {
    const source = await readFile(join(REPO_ROOT, "src", file), "utf8");
    const imports = findModuleSpecifiers(source, "@deepseek-ai/");
    assert.deepEqual(
      imports,
      [],
      `src/${file} must stay pure with zero @deepseek-ai/* imports (found: ${JSON.stringify(imports)})`
    );
  }

  const toolSource = await readFile(join(REPO_ROOT, "src/tool.ts"), "utf8");
  const toolRuntimeImports = findModuleSpecifiers(toolSource, "@deepseek-ai/").filter(
    (entry) => !entry.typeOnly
  );
  assert.deepEqual(
    toolRuntimeImports,
    [],
    "src/tool.ts must not have runtime @deepseek-ai/* imports (keep defineTool in src/index.ts so command semantics stay testable without a harness)"
  );

  const srcFiles = (await readdir(join(REPO_ROOT, "src"))).filter((name) => name.endsWith(".ts"));
  for (const file of srcFiles) {
    const source = await readFile(join(REPO_ROOT, "src", file), "utf8");
    const agentRuntimeImports = findModuleSpecifiers(source, "@deepseek-ai/dsh-agent").filter(
      (entry) => !entry.typeOnly
    );
    assert.deepEqual(
      agentRuntimeImports,
      [],
      `src/${file} must treat @deepseek-ai/dsh-agent as type-only (no runtime import)`
    );
  }
});

test("pure test suite never imports @deepseek-ai/* or DSH-coupled lib modules", async () => {
  const pkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8"));
  const pureCmd = pkg.scripts?.["test:pure"] ?? "";
  const pureTests = [...pureCmd.matchAll(/test\/[A-Za-z0-9_.-]+\.test\.mjs/gu)].map((m) => m[0]);
  assert.ok(pureTests.length > 0, "package.json test:pure script must list pure test files");

  const coupledLib = /["']\.\.\/lib\/(?:index|config|inject|rules-inject)\.js["']/u;
  for (const rel of pureTests) {
    const source = await readFile(join(REPO_ROOT, rel), "utf8");
    assert.deepEqual(
      findModuleSpecifiers(source, "@deepseek-ai/"),
      [],
      `${rel} is in test:pure and must not import @deepseek-ai/*`
    );
    assert.doesNotMatch(
      source,
      coupledLib,
      `${rel} is in test:pure and must not import DSH-coupled lib modules (extract pure helpers into pure src modules instead)`
    );
  }
});

test("published lib/*.d.ts declarations do not leak @deepseek-ai/schemastery", async () => {
  const entries = (await readdir(join(REPO_ROOT, "lib"))).filter((name) => name.endsWith(".d.ts"));
  assert.ok(entries.length > 0, "lib/*.d.ts must exist (run pnpm build)");
  for (const file of entries) {
    const dts = await readFile(join(REPO_ROOT, "lib", file), "utf8");
    const withoutComments = dts
      .replace(/\/\*[\s\S]*?\*\//gu, "")
      .replace(/\/\/[^\n]*/gu, "");
    assert.doesNotMatch(
      withoutComments,
      /schemastery/iu,
      `lib/${file} must not import or reference schemastery types (keep ConfigShape/ConfigSchema decoupled so published .d.ts does not require schemastery)`
    );
  }
});

test("shipped source and config files contain no machine-specific home paths", async () => {
  const pathsToCheck = [
    ...(await readdir(join(REPO_ROOT, "src")))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => join("src", name)),
    ...(await readdir(join(REPO_ROOT, "scripts")))
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => join("scripts", name)),
    "cordis.patch.yml",
    "examples/cordis.patch.yml"
  ];
  const machinePath = /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)[A-Za-z0-9._-]+/u;
  for (const rel of pathsToCheck) {
    const content = await readFile(join(REPO_ROOT, rel), "utf8");
    assert.doesNotMatch(content, machinePath, `${rel} must not contain a machine-specific absolute home path`);
  }
});

test(
  "examples/cordis.patch.yml and README.md config table stay in sync with DEFAULT_CONFIG",
  { skip: !FRAMEWORK_AVAILABLE },
  async () => {
    const { DEFAULT_CONFIG } = await import("../lib/config.js");

    // 1. examples/cordis.patch.yml
    const example = await readFile(join(REPO_ROOT, "examples/cordis.patch.yml"), "utf8");
    assert.match(
      example,
      /^\s*-\s*id:\s*dsh-auto-memory\s*$/mu,
      "examples/cordis.patch.yml must override id `dsh-auto-memory`"
    );
    const exampleValues = {};
    let inConfig = false;
    for (const line of example.split(/\r?\n/u)) {
      if (/^\s*config:\s*$/u.test(line)) {
        inConfig = true;
        continue;
      }
      if (!inConfig || line.trim().length === 0 || line.trim().startsWith("#")) continue;
      const match = /^\s{4}([A-Za-z0-9_]+):\s*(.+?)\s*$/u.exec(line);
      if (match !== null) {
        exampleValues[match[1]] = JSON.parse(match[2]);
      }
    }
    assert.deepEqual(
      exampleValues,
      DEFAULT_CONFIG,
      "examples/cordis.patch.yml config defaults must match DEFAULT_CONFIG"
    );

    // 2. README.md config table
    const readme = await readFile(join(REPO_ROOT, "README.md"), "utf8");
    const section = /## 配置\r?\n([\s\S]*?)(?:\r?\n## |\s*$)/u.exec(readme);
    assert.ok(section !== null, "README.md must contain a `## 配置` section");
    const readmeDefaults = {};
    for (const line of section[1].split(/\r?\n/u)) {
      const row = /^\|\s*`([A-Za-z0-9_]+)`\s*\|\s*`([^`]+)`\s*\|/u.exec(line);
      if (row !== null) {
        readmeDefaults[row[1]] = JSON.parse(row[2]);
      }
    }
    assert.deepEqual(
      readmeDefaults,
      DEFAULT_CONFIG,
      "README.md `## 配置` table keys and defaults must match DEFAULT_CONFIG"
    );
  }
);
