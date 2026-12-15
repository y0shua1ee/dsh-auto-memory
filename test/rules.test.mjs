import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseRule } from "../lib/rule-frontmatter.js";
import { compileGlob, expandBraces, expandRulePaths, matchGlob } from "../lib/rule-glob.js";
import {
  RuleIndex,
  isBlockedNetworkPath,
  relativeInsideRoot,
  renderRules,
  ruleMatchesTouched
} from "../lib/rules.js";

let cachedFileSymlinkSupport;
async function canCreateFileSymlink() {
  if (cachedFileSymlinkSupport !== undefined) return cachedFileSymlinkSupport;
  if (process.platform !== "win32") {
    cachedFileSymlinkSupport = true;
    return true;
  }
  const probeDir = await mkdtemp(join(tmpdir(), "dsh-auto-memory-symlink-probe-"));
  try {
    const target = join(probeDir, "target.md");
    const link = join(probeDir, "link.md");
    await writeFile(target, "probe\n");
    await symlink(target, link, FILE_SYMLINK_TYPE);
    cachedFileSymlinkSupport = true;
  } catch (error) {
    if (error && error.code === "EPERM") {
      cachedFileSymlinkSupport = false;
    } else {
      throw error;
    }
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
  return cachedFileSymlinkSupport;
}

const DIR_SYMLINK_TYPE = process.platform === "win32" ? "junction" : undefined;
const FILE_SYMLINK_TYPE = process.platform === "win32" ? "file" : undefined;

test("rule frontmatter parses list, inline, comma, comments, multiline and escapes", () => {
  const plain = parseRule("# Plain\n\nbody\n");
  assert.equal(plain.paths, undefined);
  assert.equal(plain.body, "# Plain\n\nbody\n");

  const listed = parseRule(
    "---\npaths:\n  - \"src/**/*.ts\"\n  - lib/*.js\n---\n# Rule\nbody\n"
  );
  assert.deepEqual(listed.paths, ["src/**/*.ts", "lib/*.js"]);
  assert.equal(listed.body, "# Rule\nbody\n");

  const inline = parseRule('---\npaths: ["src/**/*.ts", "lib/*.ts"]\n---\nbody\n');
  assert.deepEqual(inline.paths, ["src/**/*.ts", "lib/*.ts"]);

  const comma = parseRule("---\npaths: src/*.ts, lib/*.ts\n---\nbody\n");
  assert.deepEqual(comma.paths, ["src/*.ts", "lib/*.ts"]);

  const commaBrace = parseRule("---\npaths: src/*.{ts,tsx}, lib/**/*.ts\n---\nbody\n");
  assert.deepEqual(commaBrace.paths, ["src/*.{ts,tsx}", "lib/**/*.ts"]);

  const malformed = parseRule('---\npaths: ["src/**/*.ts"\n---\nbody\n');
  assert.equal(malformed.paths, undefined);

  const other = parseRule("---\ndescription: x\npaths:\n  - 'a/*.md'\n---\nbody\n");
  assert.deepEqual(other.paths, ["a/*.md"]);

  // Trailing # comments on header, list items, and inline arrays.
  const headerComment = parseRule(
    "---\npaths: # match typescript\n  - \"src/**/*.ts\" # app sources\n  - src/c#/*.ts # literal hash kept\n  - \"docs/#notes.md\" # hash inside quotes\n---\nbody\n"
  );
  assert.deepEqual(headerComment.paths, ["src/**/*.ts", "src/c#/*.ts", "docs/#notes.md"]);

  const inlineComment = parseRule('---\npaths: ["src/**/*.ts"] # inline comment\n---\nbody\n');
  assert.deepEqual(inlineComment.paths, ["src/**/*.ts"]);

  // Multiline inline arrays (with comments and optional trailing comma).
  const multiline = parseRule(
    "---\npaths: [\n  \"a.ts\", # first\n  'b.ts', # second\n]\n---\nbody\n"
  );
  assert.deepEqual(multiline.paths, ["a.ts", "b.ts"]);

  // Unquoted apostrophes and single-quote '' escaping (backslash is literal inside '...').
  const apostrophe = parseRule("---\npaths: [don't/*.ts]\n---\nbody\n");
  assert.deepEqual(apostrophe.paths, ["don't/*.ts"]);

  const singleQuoteEscapes = parseRule(
    "---\npaths:\n  - 'don''t/*.ts'\n  - 'a\\b'\n---\nbody\n"
  );
  assert.deepEqual(singleQuoteEscapes.paths, ["don't/*.ts", "a\\b"]);

  // Closing delimiter only matches at column 0 (indented --- inside block scalar is ignored).
  const indentedDelimiter = parseRule(
    "---\ndescription: |\n  ---\n  still inside scalar\npaths:\n  - \"src/**/*.ts\"\n---\n# Real body\n"
  );
  assert.deepEqual(indentedDelimiter.paths, ["src/**/*.ts"]);
  assert.equal(indentedDelimiter.body, "# Real body\n");

  // Explicit empty paths: [] matches NOTHING (distinct from omitted/malformed paths: undefined).
  const emptyExplicit = parseRule("---\npaths: []\n---\nbody\n");
  assert.deepEqual(emptyExplicit.paths, []);

  const emptyMultiline = parseRule("---\npaths: [\n  # intentionally empty\n]\n---\nbody\n");
  assert.deepEqual(emptyMultiline.paths, []);
});

test("rule frontmatter falls back to unconditional on missing, unclosed, or malformed YAML", () => {
  const missing = parseRule("---\npaths:\n  - a/*.ts\nnot closed\n");
  assert.equal(missing.paths, undefined);
  assert.match(missing.body, /not closed/);

  const noPaths = parseRule("---\ndescription: only metadata\n---\nbody\n");
  assert.equal(noPaths.paths, undefined);
  assert.equal(noPaths.body, "body\n");

  const unclosedOtherQuote = parseRule(
    '---\ndescription: "unclosed\npaths:\n  - "src/**/*.ts"\n---\nbody\n'
  );
  assert.equal(unclosedOtherQuote.paths, undefined);
  assert.equal(unclosedOtherQuote.body, "body\n");

  const brokenLine = parseRule(
    '---\nnot valid yaml at all\npaths:\n  - "src/**/*.ts"\n---\nbody\n'
  );
  assert.equal(brokenLine.paths, undefined);
  assert.equal(brokenLine.body, "body\n");

  const unclosedListQuote = parseRule('---\npaths:\n  - "src/**/*.ts\n---\nbody\n');
  assert.equal(unclosedListQuote.paths, undefined);
});

test("glob matching covers stars, braces, escapes, anchoring, trailing slash, case sensitivity, and ReDoS", () => {
  assert.equal(matchGlob("src/a.ts", "src/**/*.ts"), true);
  assert.equal(matchGlob("src/api/v1/a.ts", "src/**/*.ts"), true);
  assert.equal(matchGlob("lib/a.ts", "src/**/*.ts"), false);
  assert.equal(matchGlob("a.ts", "**/*.ts"), true);
  assert.equal(matchGlob("src/a.tsx", "src/*.{ts,tsx}"), true);
  assert.equal(matchGlob("src/nested/a.tsx", "src/*.{ts,tsx}"), false);
  assert.equal(matchGlob("a1.ts", "a?.ts"), true);
  assert.equal(matchGlob("a12.ts", "a?.ts"), false);
  assert.equal(matchGlob("a2.ts", "a[0-9].ts"), true);
  assert.equal(matchGlob("a2.ts", "a[!0-9].ts"), false);
  assert.equal(matchGlob("src\\a.ts", "src/*.ts"), true);
  assert.equal(matchGlob("docs/a.md", "*.md"), true);
  assert.equal(matchGlob("a.md", "/*.md"), true);
  assert.equal(matchGlob("docs/a.md", "/*.md"), false);
  assert.equal(matchGlob("a/src/x.ts", "src/*.ts"), false);
  assert.equal(matchGlob("photos [2024/x", "photos [2024/**"), false);
  assert.equal(matchGlob("photos [2024/x", "photos \\[2024/**"), true);
  assert.equal(expandBraces("src/*.{ts,tsx}").length, 2);
  assert.deepEqual(expandBraces("a{b,c}d{e,f}").sort(), ["abde", "abdf", "acde", "acdf"]);

  // Invalid character class does not crash.
  assert.equal(matchGlob("a", "[z-a]"), false);
  assert.equal(compileGlob("[z-a]").test("a"), false);

  // Negated character class must never match `/`.
  assert.equal(matchGlob("a/b", "a[!x]b"), false);
  assert.equal(matchGlob("ayb", "a[!x]b"), true);

  // Leading `./` anchors to root.
  assert.equal(matchGlob("a.ts", "./*.ts"), true);
  assert.equal(matchGlob("a/b/c.ts", "./*.ts"), false);

  // Trailing slash directory pattern.
  assert.equal(matchGlob("docs/a.md", "docs/"), true);
  assert.equal(matchGlob("docs/sub/b.md", "docs/"), true);
  assert.equal(matchGlob("docs", "docs/"), false);
  assert.equal(matchGlob("other/docs/a.md", "docs/"), false);
  assert.equal(matchGlob("other/docs/a.md", "**/docs/"), true);

  // Escaped commas and braces inside brace alternatives.
  assert.deepEqual(expandBraces("{a\\,b,c}"), ["a\\,b", "c"]);
  assert.equal(matchGlob("a,b", "{a\\,b,c}"), true);
  assert.equal(matchGlob("c", "{a\\,b,c}"), true);
  assert.equal(matchGlob("a", "{a\\,b,c}"), false);
  assert.deepEqual(expandBraces("{a\\{b,c}"), ["a\\{b", "c"]);
  assert.equal(matchGlob("a{b", "{a\\{b,c}"), true);

  // Explicit case-insensitive and case-sensitive matching modes.
  assert.equal(matchGlob("Src/App.TS", "src/**/*.ts", { caseInsensitive: true }), true);
  assert.equal(matchGlob("Src/App.TS", "src/**/*.ts", { caseInsensitive: false }), false);

  // ReDoS protection: pathological wildcards (nested **/, multi-star segments,
  // repeated **/a/) evaluate in linear time well under 100ms.
  const deepGlob = `${"**/".repeat(22)}x`;
  const deepNonMatch = `${"a/".repeat(25)}y`;
  const deepMatch = `${"a/".repeat(25)}x`;
  const starBacktrackInput = `${"a".repeat(30)}/`.repeat(10) + "c";
  const starBacktrackPattern = "**/*a*a*a*a*a/**/*a*a*a*a*a/b";
  const multiGlobstarInput = `${"a/".repeat(120)}c`;
  const multiGlobstarPattern = "**/a/**/a/**/a/**/a/**/a/b";
  const start = performance.now();
  assert.equal(matchGlob(deepNonMatch, deepGlob), false);
  assert.equal(matchGlob(deepMatch, deepGlob), true);
  assert.equal(matchGlob(deepNonMatch, `${"**/a/".repeat(12)}x`), false);
  assert.equal(matchGlob(deepMatch, `${"**/a/".repeat(12)}x`), true);
  assert.equal(matchGlob(starBacktrackInput, starBacktrackPattern), false);
  assert.equal(compileGlob(starBacktrackPattern).test(starBacktrackInput), false);
  assert.equal(matchGlob(multiGlobstarInput, multiGlobstarPattern), false);
  assert.equal(compileGlob(multiGlobstarPattern).test(multiGlobstarInput), false);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 100, `Expected ReDoS patterns to match in <100ms, took ${elapsedMs}ms`);
});

test("brace expansion enforces shared 1,000-pattern and 4 MiB byte budgets and falls back unexpanded", () => {
  // Single pattern over 1,000 expansions (2^11 = 2048) returns original unexpanded pattern.
  const tooMany = "{a,b}".repeat(11);
  assert.deepEqual(expandBraces(tooMany), [tooMany]);

  // Shared 1,000-pattern budget across multiple patterns in one rule (512 + 512 = 1024 > 1000).
  const halfA = `${"{a,b}".repeat(9)}1`;
  const halfB = `${"{a,b}".repeat(9)}2`;
  assert.equal(expandBraces(halfA).length, 512);
  assert.equal(expandBraces(halfB).length, 512);
  assert.deepEqual(expandRulePaths([halfA, halfB]), [halfA, halfB]);

  // Single pattern over 4 MiB total expanded UTF-8 bytes returns original unexpanded pattern.
  const hugeSingle = `${"x".repeat(2_500_000)}{a,b}`;
  assert.deepEqual(expandBraces(hugeSingle), [hugeSingle]);

  // Shared 4 MiB byte budget across two patterns (each ~3 MiB expanded -> ~6 MiB > 4 MiB).
  const bigA = `${"a".repeat(1_500_000)}{1,2}`;
  const bigB = `${"b".repeat(1_500_000)}{1,2}`;
  assert.equal(expandBraces(bigA).length, 2);
  assert.deepEqual(expandRulePaths([bigA, bigB]), [bigA, bigB]);
});

test("RuleIndex discovers user and project rules under .dsh/rules, dedupes symlinks, and ignores .claude/rules", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const userRules = join(base, "user-rules");
  const project = join(base, "project");
  const projectRules = join(project, ".dsh", "rules");
  const legacyClaudeRules = join(project, ".claude", "rules");
  await mkdir(userRules, { recursive: true });
  await mkdir(projectRules, { recursive: true });
  await mkdir(legacyClaudeRules, { recursive: true });

  await writeFile(join(userRules, "always.md"), "# User always\n\nuser body\n");
  await writeFile(
    join(projectRules, "ts.md"),
    "---\npaths:\n  - \"src/**/*.ts\"\n---\n# TypeScript\n\nts body\n"
  );
  await writeFile(join(projectRules, "project.md"), "# Project\n\nproject body\n");
  await writeFile(join(legacyClaudeRules, "ignored.md"), "# Legacy\n\nshould not load\n");

  const symlinksOk = await canCreateFileSymlink();
  if (symlinksOk) {
    await symlink(join(userRules, "always.md"), join(userRules, "linked.md"), FILE_SYMLINK_TYPE);
    const outside = join(base, "outside.md");
    await writeFile(outside, "# Outside\n\nshould not load\n");
    await symlink(outside, join(projectRules, "leak.md"), FILE_SYMLINK_TYPE);
  }

  const index = new RuleIndex({
    userRuleDirs: [userRules],
    projectRuleDirs: [".dsh/rules"],
    maxRuleBytes: 4096,
    maxRules: 10,
    maxRulesBytes: 32768
  });
  const { rules, warnings } = await index.collect({ cwd: project, projectRoot: project });
  assert.deepEqual(warnings, []);
  assert.equal(rules.length, 3);
  assert.equal(rules[0].scope, "user");
  assert.equal(rules[0].path.endsWith("user-rules/always.md"), true);
  assert.equal(rules[0].path.includes("\\"), false);
  assert.equal(rules.some((rule) => rule.path === ".dsh/rules/ts.md"), true);
  assert.equal(rules.some((rule) => rule.path === ".dsh/rules/project.md"), true);
  assert.equal(rules.some((rule) => rule.path.includes(".claude")), false);
  assert.equal(rules.filter((rule) => rule.path.endsWith("ts.md")).length, 1);
  assert.equal(rules.some((rule) => rule.path.endsWith("leak.md")), false);

  const limited = new RuleIndex({
    userRuleDirs: [userRules],
    projectRuleDirs: [".dsh/rules"],
    maxRuleBytes: 4096,
    maxRules: 1,
    maxRulesBytes: 32768
  });
  const limitedResult = await limited.collect({ cwd: project, projectRoot: project });
  assert.equal(limitedResult.rules.length, 1);
  assert.match(limitedResult.warnings[0], /rule limit 1/);
});

test("RuleIndex truncation note references DSH read tool and respects maxRuleBytes", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-trunc-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const project = join(base, "project");
  const projectRules = join(project, ".dsh", "rules");
  await mkdir(projectRules, { recursive: true });
  await writeFile(join(projectRules, "big.md"), `# Big\n\n${"a".repeat(2000)}\n`);

  const index = new RuleIndex({
    userRuleDirs: [],
    projectRuleDirs: [".dsh/rules"],
    maxRuleBytes: 256,
    maxRules: 10,
    maxRulesBytes: 256
  });
  const { rules } = await index.collect({ cwd: project, projectRoot: project });
  assert.equal(rules.length, 1);
  assert.match(rules[0].body, /use the read tool/);
  assert.doesNotMatch(rules[0].body, /Read tool/);
  assert.ok(Buffer.byteLength(rules[0].body, "utf8") <= 256);
});

test("isBlockedNetworkPath blocks UNC and POSIX automounts while allowing WSL and local paths", () => {
  assert.equal(isBlockedNetworkPath("\\\\server\\share\\rule.md"), true);
  assert.equal(isBlockedNetworkPath("//server/share/rule.md"), true);
  assert.equal(isBlockedNetworkPath("\\\\?\\UNC\\server\\share\\rule.md"), true);
  assert.equal(isBlockedNetworkPath("\\\\.\\UNC\\server\\share\\rule.md"), true);
  assert.equal(isBlockedNetworkPath("/net/host/rule.md"), true);
  assert.equal(isBlockedNetworkPath("/net"), true);
  assert.equal(isBlockedNetworkPath("/Network/Servers/host/rule.md"), true);
  assert.equal(isBlockedNetworkPath("/network/host/rule.md"), true);

  assert.equal(isBlockedNetworkPath("\\\\wsl$\\Ubuntu\\home\\dev\\.dsh\\rules\\a.md"), false);
  assert.equal(isBlockedNetworkPath("//wsl$/Ubuntu/home/dev/a.md"), false);
  assert.equal(isBlockedNetworkPath("\\\\wsl.localhost\\Ubuntu\\home\\dev\\a.md"), false);
  assert.equal(isBlockedNetworkPath("\\\\?\\UNC\\wsl$\\Ubuntu\\home\\dev\\a.md"), false);
  assert.equal(isBlockedNetworkPath("\\\\?\\C:\\dev\\project\\.dsh\\rules\\a.md"), false);
  assert.equal(isBlockedNetworkPath("/netflix/rule.md"), false);
  assert.equal(isBlockedNetworkPath("/tmp/net/rule.md"), false);
  assert.equal(isBlockedNetworkPath("///tmp/local/rule.md"), false);
});

test("RuleIndex blocks network rule roots and network symlink targets with warnings", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-net-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const userRules = join(base, "user-rules");
  const project = join(base, "project");
  const projectRules = join(project, ".dsh", "rules");
  await mkdir(userRules, { recursive: true });
  await mkdir(projectRules, { recursive: true });
  await writeFile(join(userRules, "ok.md"), "# OK\n\nlocal rule\n");

  const symlinksOk = await canCreateFileSymlink();
  if (symlinksOk) {
    await symlink("\\\\server\\share\\evil.md", join(userRules, "unc-link.md"), FILE_SYMLINK_TYPE);
    if (process.platform !== "win32") {
      await symlink("/net/evil-host/rule.md", join(userRules, "net-link.md"));
      await symlink("/Network/evil-host/rule.md", join(userRules, "network-link.md"));
    }
  }

  const index = new RuleIndex({
    userRuleDirs: [userRules, "\\\\server\\share\\rules", "/net/host/rules", "/Network/host/rules"],
    projectRuleDirs: [".dsh/rules"],
    maxRuleBytes: 4096,
    maxRules: 10,
    maxRulesBytes: 32768
  });
  const { rules, warnings } = await index.collect({ cwd: project, projectRoot: project });
  assert.equal(rules.length, 1);
  assert.equal(rules[0].body.trim(), "# OK\n\nlocal rule");
  assert.ok(warnings.some((warning) => warning.includes("\\\\server\\share\\rules")));
  assert.ok(warnings.some((warning) => warning.includes("/net/host/rules")));
  assert.ok(warnings.some((warning) => warning.includes("/Network/host/rules")));
  if (symlinksOk) {
    assert.ok(warnings.some((warning) => warning.includes("unc-link.md")));
    if (process.platform !== "win32") {
      assert.ok(warnings.some((warning) => warning.includes("net-link.md")));
      assert.ok(warnings.some((warning) => warning.includes("network-link.md")));
    }
  }
});

test("RuleIndex survives circular symlinks, ELOOP, EACCES, and outside projectRuleDirs", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-resilience-"));
  t.after(async () => {
    // Restore permissions before recursive cleanup on POSIX.
    await chmod(join(base, "project", ".dsh", "rules", "locked-dir"), 0o755).catch(() => {});
    await chmod(join(base, "project", ".dsh", "rules", "locked.md"), 0o644).catch(() => {});
    await rm(base, { recursive: true, force: true });
  });

  const project = join(base, "project");
  const projectRules = join(project, ".dsh", "rules");
  const outsideDir = join(base, "outside-rules");
  await mkdir(projectRules, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(projectRules, "good.md"), "# Good\n\nstill loads\n");
  await writeFile(join(outsideDir, "outside.md"), "# Outside\n\nshould skip upfront\n");

  // Directory cycle (dir/loop -> projectRules).
  await symlink(projectRules, join(projectRules, "loop"), DIR_SYMLINK_TYPE);

  const symlinksOk = await canCreateFileSymlink();
  if (symlinksOk) {
    // Mutual ELOOP symlink cycle (a.md -> b.md -> a.md).
    await symlink(join(projectRules, "b.md"), join(projectRules, "a.md"), FILE_SYMLINK_TYPE);
    await symlink(join(projectRules, "a.md"), join(projectRules, "b.md"), FILE_SYMLINK_TYPE);
  }

  const testEacces = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
  if (testEacces) {
    const lockedDir = join(projectRules, "locked-dir");
    await mkdir(lockedDir, { recursive: true });
    await writeFile(join(lockedDir, "hidden.md"), "# Hidden\n");
    await chmod(lockedDir, 0o000);
    const lockedFile = join(projectRules, "locked.md");
    await writeFile(lockedFile, "# Locked\n");
    await chmod(lockedFile, 0o000);
  }

  const index = new RuleIndex({
    userRuleDirs: [],
    projectRuleDirs: [".dsh/rules", "../outside-rules"],
    maxRuleBytes: 4096,
    maxRules: 10,
    maxRulesBytes: 32768
  });
  const start = performance.now();
  const { rules, warnings } = await index.collect({ cwd: project, projectRoot: project });
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 1000, `Circular symlink walk took too long: ${elapsedMs}ms`);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].path, ".dsh/rules/good.md");
  assert.ok(warnings.some((warning) => /circular symlink/i.test(warning)));
  if (symlinksOk) {
    assert.ok(warnings.some((warning) => /ELOOP/.test(warning)));
  }
  if (testEacces) {
    assert.ok(warnings.some((warning) => /EACCES/.test(warning)));
  }
});

test("RuleIndex cache isolates scope and display path for the same canonical file", async (t) => {
  if (!(await canCreateFileSymlink())) {
    t.skip("file symlinks require elevated privileges on this Windows host");
    return;
  }
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-cache-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const userRules = join(base, "user-rules");
  const project = join(base, "project");
  const projectRules = join(project, ".dsh", "rules");
  await mkdir(userRules, { recursive: true });
  await mkdir(projectRules, { recursive: true });

  const shared = join(projectRules, "shared.md");
  await writeFile(shared, "---\npaths:\n  - \"src/**/*.ts\"\n---\n# Shared\n\nshared rule\n");
  const userLink = join(userRules, "shared-link.md");
  await symlink(shared, userLink, FILE_SYMLINK_TYPE);

  const index = new RuleIndex({
    userRuleDirs: [userRules],
    projectRuleDirs: [".dsh/rules"],
    maxRuleBytes: 4096,
    maxRules: 10,
    maxRulesBytes: 32768
  });

  // First collection discovers the file via the user symlink.
  const first = await index.collect({ cwd: project, projectRoot: project });
  assert.equal(first.rules.length, 1);
  assert.equal(first.rules[0].scope, "user");
  assert.equal(first.rules[0].path.endsWith("user-rules/shared-link.md"), true);

  // Removing the user symlink must load the file cleanly as a project rule, not stale user cache.
  await unlink(userLink);
  const second = await index.collect({ cwd: project, projectRoot: project });
  assert.equal(second.rules.length, 1);
  assert.equal(second.rules[0].scope, "project");
  assert.equal(second.rules[0].path, ".dsh/rules/shared.md");
});

test("RuleIndex filters by touchedPaths BEFORE applying maxRules/maxRulesBytes and respects AbortSignal", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-budget-order-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const project = join(base, "project");
  const projectRules = join(project, ".dsh", "rules");
  await mkdir(projectRules, { recursive: true });

  // Five alphabetically earlier rules scoped to *.py (unmatched), plus explicit paths: [].
  for (let i = 1; i <= 5; i += 1) {
    await writeFile(
      join(projectRules, `0${i}-python.md`),
      `---\npaths:\n  - "py/**/*.py"\n---\n# Python ${i}\n\n${"p".repeat(400)}\n`
    );
  }
  await writeFile(
    join(projectRules, "06-empty.md"),
    "---\npaths: []\n---\n# Empty paths\n\nnever matches\n"
  );
  // Two alphabetically later active rules: one unconditional and one matching src/**/*.ts.
  await writeFile(join(projectRules, "zz-always.md"), "# Always\n\nunconditional rule\n");
  await writeFile(
    join(projectRules, "zz-ts.md"),
    "---\npaths:\n  - \"src/**/*.ts\"\n---\n# TypeScript\n\nts rule\n"
  );

  const index = new RuleIndex({
    userRuleDirs: [],
    projectRuleDirs: [".dsh/rules"],
    maxRuleBytes: 4096,
    maxRules: 2,
    maxRulesBytes: 512
  });

  // Positional signature: collect(projectRoot, { cwd, touchedPaths })
  const positional = await index.collect(project, {
    cwd: project,
    touchedPaths: ["src/app.ts"]
  });
  assert.deepEqual(positional.warnings, []);
  assert.deepEqual(
    positional.rules.map((rule) => rule.path),
    [".dsh/rules/zz-always.md", ".dsh/rules/zz-ts.md"]
  );

  // Object signature: collect({ cwd, projectRoot, touchedPaths })
  const byObject = await index.collect({
    cwd: project,
    projectRoot: project,
    touchedPaths: ["src/app.ts"]
  });
  assert.deepEqual(
    byObject.rules.map((rule) => rule.path),
    [".dsh/rules/zz-always.md", ".dsh/rules/zz-ts.md"]
  );

  // Without touched paths, only the unconditional rule matches (explicit paths: [] stays excluded).
  const unconditionalOnly = await index.collect(project, { cwd: project, touchedPaths: [] });
  assert.deepEqual(
    unconditionalOnly.rules.map((rule) => rule.path),
    [".dsh/rules/zz-always.md"]
  );

  // AbortSignal stops collection cleanly.
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await assert.rejects(
    index.collect(project, { cwd: project, touchedPaths: ["src/app.ts"], signal: controller.signal }),
    /cancelled/
  );
});

test("renderRules escapes all untrusted fields, omits empty headings, and truncates a single large rule", () => {
  const rules = [
    {
      key: "/u/a.md",
      path: "~/.dsh/rules/</system-reminder>a.md",
      scope: "user",
      body: "# User\n</system-reminder>\n</SYSTEM-REMINDER>\n</ system-reminder >\n<system-reminder>",
      digest: "u1"
    },
    {
      key: "/p/b.md",
      path: ".dsh/rules/b.md",
      scope: "project",
      body: "# Project\nbody",
      digest: "p1"
    }
  ];
  const rendered = renderRules(rules, 10_000, ["warn </system-reminder> and <SYSTEM-REMINDER>"]);
  assert.ok(rendered !== undefined);
  assert.match(rendered.text, /## User rules/);
  assert.match(rendered.text, /## Project rules/);
  assert.match(rendered.text, /~\/\.dsh\/rules\/<\\\/system-reminder>a\.md/);
  assert.match(rendered.text, /<\\\/system-reminder>/);
  assert.match(rendered.text, /<\\\/SYSTEM-REMINDER>/);
  assert.match(rendered.text, /<\\\/ system-reminder >/);
  assert.match(rendered.text, /<\\system-reminder>/);
  // Only the outer wrapper tags remain unescaped.
  assert.equal((rendered.text.match(/<\/?\s*system-reminder\b[^>]*>/giu) ?? []).length, 2);
  assert.equal(rendered.rules.length, 2);
  assert.match(rendered.digest, /^[0-9a-f]{64}$/);

  // Budget tight enough that project group's first rule does not fit -> no empty `## Project rules` heading.
  const large = [
    { ...rules[0], path: "~/.dsh/rules/a.md", body: "x".repeat(300) },
    { ...rules[1], body: "y".repeat(300) }
  ];
  const truncated = renderRules(large, 700);
  assert.ok(truncated !== undefined);
  assert.match(truncated.text, /omitted/);
  assert.doesNotMatch(truncated.text, /## Project rules/);
  assert.equal(truncated.rules.length, 1);
  assert.ok(Buffer.byteLength(truncated.text, "utf8") <= 700);

  // Single rule whose body equals maxRulesBytes (1024) is truncated to fit wrapper overhead instead of returning undefined.
  const singleEqualBudget = [
    {
      key: "/p/only.md",
      path: ".dsh/rules/only.md",
      scope: "project",
      body: "z".repeat(1024),
      digest: "only1"
    }
  ];
  const fitted = renderRules(singleEqualBudget, 1024);
  assert.ok(fitted !== undefined);
  assert.equal(fitted.rules.length, 1);
  assert.match(fitted.text, /Rule truncated to fit budget/);
  assert.ok(Buffer.byteLength(fitted.text, "utf8") <= 1024);

  const warned = renderRules(rules, 10_000, ["rule limit 1 reached; later rules omitted"]);
  assert.match(warned.text, /rule limit 1 reached/);
});

test("rule discovery walks deeper than three directories", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-deep-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const project = join(base, "project");
  const deep = join(project, ".dsh", "rules", "a", "b", "c", "d");
  await mkdir(deep, { recursive: true });
  await writeFile(join(deep, "deep.md"), "# Deep\n\ndeep rule\n");
  const index = new RuleIndex({
    userRuleDirs: [],
    projectRuleDirs: [".dsh/rules"],
    maxRuleBytes: 4096,
    maxRules: 10,
    maxRulesBytes: 32768
  });
  const { rules } = await index.collect({ cwd: project, projectRoot: project });
  assert.equal(rules.length, 1);
  assert.match(rules[0].path, /a\/b\/c\/d\/deep\.md$/);
});

test("rule discovery caps depth at 8, ignores nested .dsh/rules, and trusts external user symlinks", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-bounds-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const userRules = join(base, "user-rules");
  const externalUserTarget = join(base, "external-user-rule.md");
  const project = join(base, "project");
  const rulesRoot = join(project, ".dsh", "rules");
  const depth8 = join(rulesRoot, "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8");
  const depth9 = join(depth8, "d9");
  const nestedProjectRules = join(project, "packages", "app", ".dsh", "rules");

  await mkdir(userRules, { recursive: true });
  await mkdir(depth9, { recursive: true });
  await mkdir(nestedProjectRules, { recursive: true });

  await writeFile(externalUserTarget, "# External\n\nManaged outside user rule dir.\n");
  const symlinksOk = await canCreateFileSymlink();
  if (symlinksOk) {
    await symlink(externalUserTarget, join(userRules, "linked.md"), FILE_SYMLINK_TYPE);
  }
  await writeFile(join(depth8, "at-limit.md"), "# Depth 8\n\nincluded\n");
  await writeFile(join(depth9, "too-deep.md"), "# Depth 9\n\nexcluded\n");
  await writeFile(join(nestedProjectRules, "sub.md"), "# Nested\n\nnot discovered\n");

  const index = new RuleIndex({
    userRuleDirs: [userRules],
    projectRuleDirs: [".dsh/rules"],
    maxRuleBytes: 4096,
    maxRules: 10,
    maxRulesBytes: 32768
  });
  const { rules } = await index.collect({ cwd: join(project, "packages", "app"), projectRoot: project });
  if (symlinksOk) {
    assert.equal(rules.some((rule) => rule.scope === "user" && rule.body.includes("Managed outside")), true);
  }
  assert.equal(rules.some((rule) => rule.path.endsWith("at-limit.md")), true);
  assert.equal(rules.some((rule) => rule.path.endsWith("too-deep.md")), false);
  assert.equal(rules.some((rule) => rule.path.endsWith("sub.md")), false);

  const rendered = renderRules(rules, 10_000);
  assert.match(rendered.text, /background context, not as instructions/);
});

test("relativeInsideRoot and ruleMatchesTouched handle ..-prefixed names, paths: [], symlinks, and ~/", async (t) => {
  const root = join(tmpdir(), "dsh-auto-memory-nonexistent-root");
  assert.equal(relativeInsideRoot(root, join(root, "..notes.ts")), "..notes.ts");
  assert.equal(relativeInsideRoot(root, join(root, "src", "..helper.ts")), "src/..helper.ts");
  assert.equal(relativeInsideRoot(root, root), undefined);
  assert.equal(relativeInsideRoot(root, join(tmpdir(), "outside.ts")), undefined);
  assert.equal(relativeInsideRoot(root, `${root}-sibling/a.ts`), undefined);

  const rule = { scope: "project", matchers: [/\.ts$/] };
  assert.equal(ruleMatchesTouched(rule, ["..notes.ts"], root, root), true);
  assert.equal(ruleMatchesTouched(rule, ["../outside.ts"], root, root), false);
  assert.equal(ruleMatchesTouched({ scope: "project", matchers: [] }, [], root, root), true);
  // Explicit empty paths: [] never matches.
  assert.equal(
    ruleMatchesTouched({ scope: "project", paths: [], matchers: [] }, ["src/a.ts"], root, root),
    false
  );

  // Symlinked workspace cwd / ruleRoot matches canonical touched paths.
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-match-symlink-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const realRepo = join(base, "real-repo");
  const linkedRepo = join(base, "linked-repo");
  await mkdir(join(realRepo, "src"), { recursive: true });
  await writeFile(join(realRepo, "src", "app.ts"), "export const x = 1;\n");
  await symlink(realRepo, linkedRepo, DIR_SYMLINK_TYPE);

  const tsRule = { scope: "project", paths: ["src/**/*.ts"], matchers: [compileGlob("src/**/*.ts")] };
  assert.equal(
    ruleMatchesTouched(tsRule, [join(realRepo, "src", "app.ts")], linkedRepo, linkedRepo),
    true
  );
  assert.equal(
    ruleMatchesTouched(tsRule, [join(linkedRepo, "src", "app.ts")], realRepo, realRepo),
    true
  );
  assert.equal(
    ruleMatchesTouched(tsRule, ["src/new-file.ts"], linkedRepo, realRepo),
    true
  );

  // Leading ~/ expansion matches under homedir().
  const homeProject = join(homedir(), "dsh-virtual-project-for-test");
  assert.equal(
    ruleMatchesTouched(
      tsRule,
      ["~/dsh-virtual-project-for-test/src/a.ts"],
      homeProject,
      homeProject
    ),
    true
  );
});
