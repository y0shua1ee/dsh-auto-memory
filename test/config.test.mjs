import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const APP_NODE_MODULES = process.env.DSH_APP_NODE_MODULES || undefined;
const LOCAL_FRAMEWORK = new URL("../node_modules/@deepseek-ai/dsh-llm", import.meta.url);
const FRAMEWORK_AVAILABLE = APP_NODE_MODULES
  ? existsSync(join(APP_NODE_MODULES, "@deepseek-ai/dsh-llm"))
  : existsSync(LOCAL_FRAMEWORK);
const skip = !FRAMEWORK_AVAILABLE;

const load = async () => import("../lib/config.js");

test("DEFAULT_CONFIG matches Config({}) and is frozen", { skip }, async () => {
  const { Config, DEFAULT_CONFIG } = await load();
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
  assert.deepEqual(DEFAULT_CONFIG, Config({}));
});

test("resolveMemoryRoot resolves relative to $DSH_HOME, ~/, and absolute paths", { skip }, async () => {
  const { resolveMemoryRoot } = await load();
  const previous = process.env.DSH_HOME;
  const customHome = resolve("/tmp/dsh-auto-memory-home-test");
  process.env.DSH_HOME = customHome;
  try {
    assert.equal(resolveMemoryRoot("auto-memory"), join(customHome, "auto-memory"));
    assert.equal(resolveMemoryRoot("~/custom-mem"), join(homedir(), "custom-mem"));
    assert.equal(resolveMemoryRoot("/tmp/abs-mem"), resolve("/tmp/abs-mem"));
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test("resolveConfig validates unsafe roots, budgets, and option types", { skip }, async () => {
  const { resolveConfig } = await load();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = resolve("/tmp/dsh-auto-memory-home-validate");
  try {
    assert.throws(() => resolveConfig({ root: "." }), /dedicated directory/);
    assert.throws(() => resolveConfig({ root: "/" }), /filesystem root/);
    assert.throws(() => resolveConfig({ root: "   " }), /non-empty string/);
    assert.throws(() => resolveConfig({ maxIndexLines: 0 }), /positive safe integer/);
    assert.throws(() => resolveConfig({ maxIndexBytes: 1.5 }), /positive safe integer/);
    assert.throws(
      () => resolveConfig({ maxRuleBytes: 8192, maxRulesBytes: 4096 }),
      /maxRulesBytes must be at least maxRuleBytes/
    );
    assert.throws(() => resolveConfig({ inject: "yes" }), /must be a boolean/);
    assert.throws(() => resolveConfig({ projectRootMarkers: ".git" }), /array of strings/);
    assert.throws(() => resolveConfig({ projectRootMarkers: [""] }), /non-empty string/);
    assert.throws(() => resolveConfig({ userRuleDirs: [""] }), /non-empty string/);

    const emptyMarkers = resolveConfig({ projectRootMarkers: [] });
    assert.deepEqual(emptyMarkers.projectRootMarkers, []);
    assert.equal(emptyMarkers.memoryRoot, join(process.env.DSH_HOME, "auto-memory"));
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});
