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
  assert.deepEqual(DEFAULT_CONFIG.userRuleDirs, ["rules"]);
  assert.deepEqual(DEFAULT_CONFIG.projectRuleDirs, [".dsh/rules"]);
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

test("buildGuidance supports 0-arg calls, dynamic config paths, and has no Claude references", { skip }, async () => {
  const { buildGuidance, resolveConfig } = await load();

  const zeroArg = buildGuidance();
  assert.doesNotMatch(zeroArg, /claude/i);
  assert.match(zeroArg, /~\/\.dsh\/rules\//);
  assert.match(zeroArg, /\.dsh\/rules\//);
  assert.match(zeroArg, /~\/\.dsh\/auto-memory\//);
  assert.match(zeroArg, /AGENTS\.md/);
  assert.match(zeroArg, /metadata\.modified/);

  const custom = buildGuidance({
    memoryRoot: "/tmp/custom-mem",
    userRuleDirs: ["my-rules"],
    projectRuleDirs: [".team/rules"],
    inject: false,
    rules: true,
    maxIndexLines: 150
  });
  assert.doesNotMatch(custom, /claude/i);
  assert.match(custom, /\$DSH_HOME\/my-rules\//);
  assert.match(custom, /\.team\/rules\//);
  assert.match(custom, /Automatic index injection is disabled/);
  assert.match(custom, /under 150 lines/);

  const noRules = buildGuidance(resolveConfig({ rules: false }));
  assert.doesNotMatch(noRules, /## Repository rules/);
  assert.doesNotMatch(noRules, /claude/i);
});
