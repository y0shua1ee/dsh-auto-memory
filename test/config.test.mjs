import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, resolve } from "node:path";

const APP_NODE_MODULES = process.env.DSH_APP_NODE_MODULES || undefined;
const LOCAL_FRAMEWORK = new URL("../node_modules/@deepseek-ai/dsh-llm", import.meta.url);
const FRAMEWORK_AVAILABLE = APP_NODE_MODULES
  ? existsSync(join(APP_NODE_MODULES, "@deepseek-ai/dsh-llm"))
  : existsSync(LOCAL_FRAMEWORK);
const skip = !FRAMEWORK_AVAILABLE;

const load = async () => ({
  ...(await import("../lib/config.js")),
  ...(await import("../lib/guidance.js"))
});

test("DEFAULT_CONFIG matches Config({}), is frozen, and uses DSH-only rule dirs", { skip }, async () => {
  const { Config, DEFAULT_CONFIG } = await load();
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
  assert.deepEqual(DEFAULT_CONFIG, Config({}));
  assert.equal(DEFAULT_CONFIG.enabled, true);
  assert.equal(DEFAULT_CONFIG.autoMemory, true);
  assert.equal(DEFAULT_CONFIG.projectKey, "");
  assert.equal(DEFAULT_CONFIG.subagentMemory, true);
  assert.deepEqual(DEFAULT_CONFIG.userRuleDirs, ["rules"]);
  assert.deepEqual(DEFAULT_CONFIG.projectRuleDirs, [".dsh/rules", ".dsh/rules.local"]);
  assert.deepEqual(DEFAULT_CONFIG.ruleExcludes, []);
  assert.equal(DEFAULT_CONFIG.nestedRules, true);
  assert.equal(DEFAULT_CONFIG.ruleImports, true);
  assert.doesNotMatch(JSON.stringify(DEFAULT_CONFIG), /claude/i);
});

test("resolveMemoryRoot and resolveUserRuleDir resolve relative to $DSH_HOME, ~/, and absolute paths", { skip }, async () => {
  const { resolveConfig, resolveMemoryRoot, resolveUserRuleDir } = await load();
  const previous = process.env.DSH_HOME;
  const customHome = resolve("/tmp/dsh-auto-memory-home-test");
  process.env.DSH_HOME = customHome;
  try {
    assert.equal(resolveMemoryRoot("auto-memory"), join(customHome, "auto-memory"));
    assert.equal(resolveMemoryRoot("~/custom-mem"), join(homedir(), "custom-mem"));
    assert.equal(resolveMemoryRoot("/tmp/abs-mem"), resolve("/tmp/abs-mem"));

    assert.equal(resolveUserRuleDir("rules"), join(customHome, "rules"));
    assert.equal(resolveUserRuleDir("~/custom-rules"), join(homedir(), "custom-rules"));
    assert.equal(resolveUserRuleDir("/tmp/abs-rules"), resolve("/tmp/abs-rules"));
    // Blocked network paths are preserved so RuleIndex can warn and skip them safely.
    assert.equal(resolveUserRuleDir("//server/share/rules"), "//server/share/rules");
    assert.equal(resolveUserRuleDir("\\\\server\\share\\rules"), "\\\\server\\share\\rules");

    const resolved = resolveConfig({
      userRuleDirs: ["rules", "~/extra-rules", "/tmp/abs-rules"]
    });
    assert.deepEqual(resolved.resolvedUserRuleDirs, [
      join(customHome, "rules"),
      join(homedir(), "extra-rules"),
      resolve("/tmp/abs-rules")
    ]);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test("resolveConfig ignores undefined keys and validates unsafe roots, NUL bytes, min limits, and markers", { skip }, async () => {
  const { DEFAULT_CONFIG, resolveConfig } = await load();
  const previous = process.env.DSH_HOME;
  const customHome = resolve("/tmp/dsh-auto-memory-home-validate");
  process.env.DSH_HOME = customHome;
  try {
    // Explicit undefined keys preserve defaults instead of overwriting with undefined.
    const withUndefined = resolveConfig({
      root: undefined,
      userRuleDirs: undefined,
      projectRuleDirs: undefined,
      maxIndexBytes: undefined,
      inject: undefined
    });
    assert.equal(withUndefined.root, DEFAULT_CONFIG.root);
    assert.deepEqual(withUndefined.userRuleDirs, DEFAULT_CONFIG.userRuleDirs);
    assert.deepEqual(withUndefined.projectRuleDirs, DEFAULT_CONFIG.projectRuleDirs);
    assert.equal(withUndefined.maxIndexBytes, DEFAULT_CONFIG.maxIndexBytes);
    assert.equal(withUndefined.inject, DEFAULT_CONFIG.inject);
    assert.equal(withUndefined.memoryRoot, join(customHome, "auto-memory"));
    assert.deepEqual(withUndefined.resolvedUserRuleDirs, [join(customHome, "rules")]);

    assert.equal(resolveConfig(null).memoryRoot, join(customHome, "auto-memory"));

    // Unsafe roots: $DSH_HOME, homedir (~), and filesystem root.
    assert.throws(() => resolveConfig({ root: "." }), /dedicated directory/);
    assert.throws(() => resolveConfig({ root: customHome }), /dedicated directory/);
    assert.throws(() => resolveConfig({ root: "~" }), /home directory/);
    assert.throws(() => resolveConfig({ root: homedir() }), /home directory/);
    assert.throws(() => resolveConfig({ root: parse(customHome).root }), /filesystem root/);
    assert.throws(() => resolveConfig({ root: "   " }), /non-empty string/);

    // NUL byte rejection across all path/marker fields.
    assert.throws(() => resolveConfig({ root: "auto\0memory" }), /NUL/);
    assert.throws(() => resolveConfig({ userRuleDirs: ["rules\0x"] }), /NUL/);
    assert.throws(() => resolveConfig({ projectRuleDirs: [".dsh/\0rules"] }), /NUL/);
    assert.throws(() => resolveConfig({ projectRootMarkers: [".git\0"] }), /NUL/);

    // Integer & minimum 1024-byte budget checks.
    assert.throws(() => resolveConfig({ maxIndexLines: 0 }), /positive safe integer/);
    assert.throws(() => resolveConfig({ maxIndexBytes: 1.5 }), /positive safe integer/);
    assert.throws(() => resolveConfig({ maxIndexBytes: 1023 }), /at least 1024/);
    assert.throws(() => resolveConfig({ maxFileBytes: 512 }), /at least 1024/);
    assert.throws(() => resolveConfig({ maxRuleBytes: 1023 }), /at least 1024/);
    assert.throws(() => resolveConfig({ maxRulesBytes: 100 }), /at least 1024/);
    assert.throws(
      () => resolveConfig({ maxRuleBytes: 8192, maxRulesBytes: 4096 }),
      /maxRulesBytes must be at least maxRuleBytes/
    );
    const exactMin = resolveConfig({
      maxIndexBytes: 1024,
      maxFileBytes: 1024,
      maxRuleBytes: 1024,
      maxRulesBytes: 1024
    });
    assert.equal(exactMin.maxIndexBytes, 1024);
    assert.equal(exactMin.maxRulesBytes, 1024);

    // Boolean & marker validation.
    assert.throws(() => resolveConfig({ inject: "yes" }), /must be a boolean/);
    assert.throws(() => resolveConfig({ projectRootMarkers: ".git" }), /array of strings/);
    assert.throws(() => resolveConfig({ projectRootMarkers: [""] }), /non-empty string/);
    assert.throws(() => resolveConfig({ projectRootMarkers: ["."] }), /single name/);
    assert.throws(() => resolveConfig({ projectRootMarkers: [".."] }), /single name/);
    assert.throws(() => resolveConfig({ projectRootMarkers: [" . "] }), /single name/);
    assert.throws(() => resolveConfig({ projectRootMarkers: ["a/b"] }), /single name/);
    assert.throws(() => resolveConfig({ projectRootMarkers: ["a\\b"] }), /single name/);
    assert.throws(() => resolveConfig({ projectRootMarkers: ["/"] }), /single name/);
    assert.throws(() => resolveConfig({ userRuleDirs: [""] }), /non-empty string/);

    const emptyMarkers = resolveConfig({ projectRootMarkers: [] });
    assert.deepEqual(emptyMarkers.projectRootMarkers, []);
    assert.equal(emptyMarkers.memoryRoot, join(customHome, "auto-memory"));
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test("resolveConfig supports env overrides and validates new switches, projectKey, and ruleExcludes", { skip }, async () => {
  const { resolveConfig } = await load();
  const customHome = resolve("/tmp/dsh-auto-memory-home-env");

  // Default effective switches
  const base = resolveConfig({}, { DSH_HOME: customHome });
  assert.equal(base.autoMemoryEnabled, true);
  assert.equal(base.rulesEnabled, true);
  assert.equal(base.projectKey, "");
  assert.equal(base.envProjectKey, undefined);

  // Master switch disables both autoMemory and rules
  const disabledAll = resolveConfig({ enabled: false }, { DSH_HOME: customHome });
  assert.equal(disabledAll.autoMemoryEnabled, false);
  assert.equal(disabledAll.rulesEnabled, false);

  // autoMemory: false disables auto-memory only; rules stay enabled
  const noAutoMem = resolveConfig({ autoMemory: false, rules: true }, { DSH_HOME: customHome });
  assert.equal(noAutoMem.autoMemoryEnabled, false);
  assert.equal(noAutoMem.rulesEnabled, true);

  // DSH_AUTO_MEMORY_DISABLE disables auto-memory only (rules unaffected)
  for (const truthy of ["1", "true", "YES", " on "]) {
    const envDisabled = resolveConfig(
      { enabled: true, autoMemory: true, rules: true },
      { DSH_HOME: customHome, DSH_AUTO_MEMORY_DISABLE: truthy }
    );
    assert.equal(envDisabled.autoMemoryEnabled, false);
    assert.equal(envDisabled.rulesEnabled, true);
  }
  const envNotDisabled = resolveConfig(
    {},
    { DSH_HOME: customHome, DSH_AUTO_MEMORY_DISABLE: "0" }
  );
  assert.equal(envNotDisabled.autoMemoryEnabled, true);

  // DSH_AUTO_MEMORY_DIR overrides root when computing memoryRoot
  const envDirRel = resolveConfig(
    { root: "auto-memory" },
    { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: "alt-memory" }
  );
  assert.equal(envDirRel.root, "auto-memory");
  assert.equal(envDirRel.memoryRoot, join(customHome, "alt-memory"));

  const envDirAbs = resolveConfig(
    {},
    { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: " /tmp/dsh-env-mem-dir " }
  );
  assert.equal(envDirAbs.memoryRoot, resolve("/tmp/dsh-env-mem-dir"));

  // Blank DSH_AUTO_MEMORY_DIR is ignored
  const envDirBlank = resolveConfig(
    {},
    { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: "   " }
  );
  assert.equal(envDirBlank.memoryRoot, join(customHome, "auto-memory"));

  // Unsafe DSH_AUTO_MEMORY_DIR and network paths are rejected
  assert.throws(
    () => resolveConfig({}, { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: "." }),
    /DSH_AUTO_MEMORY_DIR.*dedicated directory/
  );
  assert.throws(
    () => resolveConfig({}, { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: homedir() }),
    /DSH_AUTO_MEMORY_DIR.*home directory/
  );
  assert.throws(
    () => resolveConfig({}, { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: parse(customHome).root }),
    /DSH_AUTO_MEMORY_DIR.*filesystem root/
  );
  assert.throws(
    () => resolveConfig({}, { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: "bad\0dir" }),
    /NUL/
  );
  assert.throws(
    () => resolveConfig({}, { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: "//server/share/mem" }),
    /network path/
  );
  assert.throws(
    () => resolveConfig({}, { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: "\\\\server\\share\\mem" }),
    /network path/
  );
  assert.throws(
    () => resolveConfig({ root: "/net/host/mem" }, { DSH_HOME: customHome }),
    /network path/
  );
  assert.throws(
    () => resolveConfig({ root: "C:" }, { DSH_HOME: customHome }),
    /drive/i
  );
  assert.throws(
    () => resolveConfig({}, { DSH_HOME: customHome, DSH_AUTO_MEMORY_DIR: "C:rel" }),
    /drive/i
  );

  // Explicit projectKey and DSH_AUTO_MEMORY_PROJECT_KEY validation & precedence
  const cfgKey = resolveConfig({ projectKey: "  team-shared  " }, { DSH_HOME: customHome });
  assert.equal(cfgKey.projectKey, "team-shared");
  assert.equal(cfgKey.envProjectKey, undefined);

  const envKey = resolveConfig(
    { projectKey: "from-config" },
    { DSH_HOME: customHome, DSH_AUTO_MEMORY_PROJECT_KEY: "from-env" }
  );
  assert.equal(envKey.projectKey, "from-env");
  assert.equal(envKey.envProjectKey, "from-env");

  for (const badKey of ["..", ".", "a/b", "a\\b", "CON", "bad\0key", "trailing."]) {
    assert.throws(() => resolveConfig({ projectKey: badKey }, { DSH_HOME: customHome }), TypeError);
    assert.throws(
      () => resolveConfig({}, { DSH_HOME: customHome, DSH_AUTO_MEMORY_PROJECT_KEY: badKey }),
      TypeError
    );
  }
  assert.throws(() => resolveConfig({ projectKey: 123 }, { DSH_HOME: customHome }), TypeError);

  // New booleans and ruleExcludes validation
  for (const field of ["enabled", "autoMemory", "subagentMemory", "nestedRules", "ruleImports"]) {
    assert.throws(() => resolveConfig({ [field]: "true" }, { DSH_HOME: customHome }), /must be a boolean/);
  }
  assert.throws(() => resolveConfig({ ruleExcludes: "a.md" }, { DSH_HOME: customHome }), /array of strings/);
  assert.throws(() => resolveConfig({ ruleExcludes: [""] }, { DSH_HOME: customHome }), /non-empty string/);
  assert.throws(() => resolveConfig({ ruleExcludes: ["bad\0.md"] }, { DSH_HOME: customHome }), /NUL/);
  const validExcludes = resolveConfig({ ruleExcludes: [" **/legacy.md "] }, { DSH_HOME: customHome });
  assert.deepEqual(validExcludes.ruleExcludes, ["**/legacy.md"]);
});

test("buildGuidance supports 0-arg calls, dynamic config paths, and has no Claude references", { skip }, async () => {
  const { buildGuidance, resolveConfig } = await load();

  const zeroArg = buildGuidance();
  assert.doesNotMatch(zeroArg, /claude/i);
  assert.match(zeroArg, /~\/\.dsh\/rules\//);
  assert.match(zeroArg, /\.dsh\/rules\//);
  assert.match(zeroArg, /\.dsh\/rules\.local\//);
  assert.match(zeroArg, /~\/\.dsh\/auto-memory\//);
  assert.match(zeroArg, /AGENTS\.md/);
  assert.match(zeroArg, /metadata\.modified/);
  assert.match(zeroArg, /agents\/<scope>\//);
  assert.match(zeroArg, /Nested subdirectory rule directories/);

  const custom = buildGuidance({
    memoryRoot: "/tmp/custom-mem",
    userRuleDirs: ["my-rules"],
    projectRuleDirs: [".team/rules"],
    inject: false,
    rules: true,
    subagentMemory: false,
    nestedRules: false,
    maxIndexLines: 150
  });
  assert.doesNotMatch(custom, /claude/i);
  assert.match(custom, /\$DSH_HOME\/my-rules\//);
  assert.match(custom, /\.team\/rules\//);
  assert.match(custom, /Automatic index injection is disabled/);
  assert.match(custom, /under 150 lines/);
  assert.doesNotMatch(custom, /agents\/<scope>\//);
  assert.doesNotMatch(custom, /Nested subdirectory rule directories/);

  const noRules = buildGuidance(resolveConfig({ rules: false }));
  assert.doesNotMatch(noRules, /## Repository rules/);
  assert.doesNotMatch(noRules, /claude/i);
});
