import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import {
  debugLog,
  isAutoMemoryEnvDisabled,
  isDebugEnabled,
  parseEnvFlag
} from "../lib/debug.js";
import { stripHtmlComments } from "../lib/markdown.js";
import {
  isUnsafeProjectMemoryDir,
  loadProjectSettings,
  validateProjectKey
} from "../lib/project-settings.js";
import {
  extractApplyPatchPaths,
  extractReadOnlyShellPaths
} from "../lib/shell-paths.js";

const FILE_SYMLINK_TYPE = process.platform === "win32" ? "file" : undefined;

async function canCreateFileSymlink(dir) {
  if (process.platform !== "win32") return true;
  const target = join(dir, ".symlink-probe-target");
  const link = join(dir, ".symlink-probe-link");
  await writeFile(target, "probe\n");
  try {
    await symlink(target, link, FILE_SYMLINK_TYPE);
    return true;
  } catch (error) {
    if (error && (error.code === "EPERM" || error.code === "EACCES")) {
      return false;
    }
    throw error;
  } finally {
    await rm(link, { force: true }).catch(() => undefined);
    await rm(target, { force: true }).catch(() => undefined);
  }
}

// ============================================================================
// src/debug.ts
// ============================================================================

test("debug: parseEnvFlag and env flag helpers handle truthy and falsy values", () => {
  for (const truthy of ["1", "true", "TRUE", "True", "yes", "YES", "on", "ON", "  true \t"]) {
    assert.equal(parseEnvFlag(truthy), true, `expected ${JSON.stringify(truthy)} to be true`);
  }
  for (const falsy of [undefined, "", "   ", "0", "false", "no", "off", "2", "enabled", "true1"]) {
    assert.equal(parseEnvFlag(falsy), false, `expected ${JSON.stringify(falsy)} to be false`);
  }

  assert.equal(isDebugEnabled({ DSH_AUTO_MEMORY_DEBUG: "1" }), true);
  assert.equal(isDebugEnabled({ DSH_AUTO_MEMORY_DEBUG: "off" }), false);
  assert.equal(isDebugEnabled({}), false);

  assert.equal(isAutoMemoryEnvDisabled({ DSH_AUTO_MEMORY_DISABLE: "yes" }), true);
  assert.equal(isAutoMemoryEnvDisabled({ DSH_AUTO_MEMORY_DISABLE: "0" }), false);
  assert.equal(isAutoMemoryEnvDisabled({}), false);
});

test("debug: debugLog toggles on env, formats single-line JSON, and never throws", () => {
  const lines = [];
  const write = (line) => lines.push(line);

  // Disabled -> no-op.
  debugLog("memory.loaded", { count: 2 }, { env: {}, write });
  debugLog("memory.loaded", { count: 2 }, { env: { DSH_AUTO_MEMORY_DEBUG: "false" }, write });
  assert.deepEqual(lines, []);

  // Enabled without fields / empty fields -> no trailing JSON.
  const enabledEnv = { DSH_AUTO_MEMORY_DEBUG: "true" };
  debugLog("memory.ready", undefined, { env: enabledEnv, write });
  debugLog("memory.empty", {}, { env: enabledEnv, write });
  debugLog("memory.only_undef", { omitted: undefined }, { env: enabledEnv, write });
  assert.deepEqual(lines, [
    "[dsh-auto-memory] memory.ready\n",
    "[dsh-auto-memory] memory.empty\n",
    "[dsh-auto-memory] memory.only_undef\n"
  ]);

  // Complex / hazardous field values: circular refs, shared refs, BigInt, Error, throwing getter.
  lines.length = 0;
  const shared = { tag: "shared" };
  const cyclic = { name: "root" };
  cyclic.self = cyclic;
  const err = Object.assign(new Error("boom"), { code: "EACCES" });
  const badGetter = {};
  Object.defineProperty(badGetter, "explodes", {
    enumerable: true,
    get() {
      throw new Error("getter exploded");
    }
  });

  debugLog(
    "rules.scan\nwith\r\nnewlines",
    {
      sharedA: shared,
      sharedB: shared,
      cyclic,
      big: 9007199254740993n,
      err,
      badGetter,
      pattern: /foo/i,
      when: new Date("2026-01-02T03:04:05.000Z"),
      set: new Set(["a", "b"]),
      map: new Map([["k", 1]]),
      nan: Number.NaN
    },
    { env: enabledEnv, write }
  );

  assert.equal(lines.length, 1);
  assert.ok(lines[0].endsWith("\n"));
  assert.equal(lines[0].slice(0, -1).includes("\n"), false);
  assert.equal(lines[0].slice(0, -1).includes("\r"), false);
  assert.ok(lines[0].startsWith("[dsh-auto-memory] rules.scan with newlines "));

  const payload = JSON.parse(lines[0].slice("[dsh-auto-memory] rules.scan with newlines ".length));
  assert.deepEqual(payload.sharedA, { tag: "shared" });
  assert.deepEqual(payload.sharedB, { tag: "shared" });
  assert.deepEqual(payload.cyclic, { name: "root", self: "[Circular]" });
  assert.equal(payload.big, "9007199254740993");
  assert.deepEqual(payload.err, { name: "Error", message: "boom", code: "EACCES" });
  assert.deepEqual(payload.badGetter, { explodes: "[Unserializable]" });
  assert.equal(payload.pattern, "/foo/i");
  assert.equal(payload.when, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(payload.set, ["a", "b"]);
  assert.deepEqual(payload.map, { k: 1 });
  assert.equal(payload.nan, "NaN");

  // Throwing writer must never propagate.
  assert.doesNotThrow(() => {
    debugLog("safe.event", { ok: true }, {
      env: enabledEnv,
      write() {
        throw new Error("stderr broken");
      }
    });
  });
});

// ============================================================================
// src/markdown.ts
// ============================================================================

test("markdown: stripHtmlComments removes single-line, multi-line, and inline comments and collapses gaps", () => {
  assert.equal(stripHtmlComments(""), "");
  assert.equal(stripHtmlComments("# Plain\n\nNo comments here.\n"), "# Plain\n\nNo comments here.\n");
  assert.equal(stripHtmlComments("<!-- only comment -->"), "");
  assert.equal(stripHtmlComments("<!-- only comment -->\n"), "");

  // Leading comment + blank lines collapsed cleanly.
  assert.equal(
    stripHtmlComments("<!-- header note -->\n\n\n# Title\n\nBody\n"),
    "# Title\n\nBody\n"
  );

  // Standalone comments between paragraphs collapse 3+ blank lines cleanly.
  assert.equal(
    stripHtmlComments("Para 1\n\n<!-- note 1 -->\n\n<!-- note 2 -->\n\nPara 2\n"),
    "Para 1\n\nPara 2\n"
  );

  // Multi-line comment wrapping code-like text inside comment.
  assert.equal(
    stripHtmlComments("Before\n\n<!--\n```ts\nconst hidden = 1;\n```\n-->\n\nAfter\n"),
    "Before\n\nAfter\n"
  );

  // Adjacent standalone comment without blank lines preserves tightness.
  assert.equal(
    stripHtmlComments("Line 1\n  <!-- hidden -->  \nLine 2\n"),
    "Line 1\nLine 2\n"
  );

  // Inline comment and trailing comment on content lines.
  assert.equal(
    stripHtmlComments("Use strict mode <!-- internal note -->\nAlpha <!-- mid --> beta\n"),
    "Use strict mode\nAlpha  beta\n"
  );

  // Trailing comment at EOF collapses exposed trailing blank lines cleanly.
  assert.equal(
    stripHtmlComments("# Title\n\n<!-- trailing -->\n"),
    "# Title\n"
  );
  assert.equal(
    stripHtmlComments("# Title\n\n<!-- trailing -->"),
    "# Title"
  );

  // HTML5 abruptly-closed short comments (`<!-->` and `<!--->`) must not swallow following text.
  assert.equal(stripHtmlComments("<!-->\n# Keep\n"), "# Keep\n");
  assert.equal(stripHtmlComments("<!--->\n# Keep\n"), "# Keep\n");
  assert.equal(stripHtmlComments("<!--> hello <!-- real -->\n"), " hello\n");
  assert.equal(stripHtmlComments("<!---> hello <!-- real -->\n"), " hello\n");
  assert.equal(stripHtmlComments("A <!--> B <!---> C\n"), "A  B  C\n");
});

test("markdown: stripHtmlComments preserves CRLF without leaking stray CR", () => {
  const input = "<!-- top -->\r\n\r\n# Heading\r\n\r\n<!-- middle\r\nblock -->\r\n\r\nBody\r\n";
  const output = stripHtmlComments(input);
  assert.equal(output, "# Heading\r\n\r\nBody\r\n");
  assert.equal(output.replace(/\r\n/g, "").includes("\r"), false);
});

test("markdown: stripHtmlComments preserves comments inside fenced code blocks and inline code spans", () => {
  const doc = [
    "<!-- remove top -->",
    "",
    "Inline `<!-- keep single -->` and ``<!-- keep `double` -->`` and <!-- remove inline -->.",
    "",
    "   ```html",
    "<!-- keep inside indented backtick fence -->",
    "",
    "",
    "",
    "   ```",
    "",
    "````markdown",
    "```",
    "<!-- keep because 3 backticks do not close 4-backtick fence -->",
    "```",
    "````",
    "",
    "~~~xml",
    "<!-- keep inside tilde fence -->",
    "```",
    "~~~",
    "",
    "<!-- remove bottom -->",
    ""
  ].join("\n");

  const stripped = stripHtmlComments(doc);
  assert.doesNotMatch(stripped, /remove top/);
  assert.doesNotMatch(stripped, /remove inline/);
  assert.doesNotMatch(stripped, /remove bottom/);
  assert.match(stripped, /`<!-- keep single -->`/);
  assert.match(stripped, /``<!-- keep `double` -->``/);
  assert.match(stripped, /<!-- keep inside indented backtick fence -->/);
  assert.match(stripped, /<!-- keep because 3 backticks do not close 4-backtick fence -->/);
  assert.match(stripped, /<!-- keep inside tilde fence -->/);
  // Blank lines inside fenced code block must remain intact.
  assert.ok(stripped.includes("<!-- keep inside indented backtick fence -->\n\n\n\n   ```"));

  // 4-space indented ``` or ~~~ is NOT a fenced code block (indent must be <= 3).
  const fourSpace = "    ```\n<!-- strip me -->\n    ```\n";
  assert.equal(stripHtmlComments(fourSpace), "    ```\n    ```\n");
  const fourSpaceTilde = "    ~~~\n<!-- strip me -->\n    ~~~\n";
  assert.equal(stripHtmlComments(fourSpaceTilde), "    ~~~\n    ~~~\n");

  // 4-space indented closing fence does NOT close an open fenced code block.
  const indentedClose = "```html\n<!-- keep 1 -->\n    ```\n<!-- keep 2 -->\n```\n<!-- strip after -->\n";
  assert.equal(
    stripHtmlComments(indentedClose),
    "```html\n<!-- keep 1 -->\n    ```\n<!-- keep 2 -->\n```\n"
  );

  // Backslash-escaped backticks do NOT start an inline code span.
  assert.equal(stripHtmlComments("\\`<!-- strip -->\\`\n"), "\\`\\`\n");

  // Multi-line inline code span preserves comment inside it; stray backtick in earlier paragraph does not leak.
  const multiInline = [
    "Stray ` backtick in para 1",
    "",
    "<!-- strip between paragraphs -->",
    "",
    "Multi `line",
    "<!-- keep in multiline code span -->",
    "end` ok",
    ""
  ].join("\n");
  const multiStripped = stripHtmlComments(multiInline);
  assert.doesNotMatch(multiStripped, /strip between paragraphs/);
  assert.match(multiStripped, /<!-- keep in multiline code span -->/);
});

test("markdown: stripHtmlComments leaves unclosed <!-- intact without eating the document", () => {
  const input = "# Title\n\nBroken <!-- unclosed comment\n\nImportant paragraph stays.\n";
  assert.equal(stripHtmlComments(input), input);

  const mixed = "<!-- closed -->\n\nKeep <!-- unclosed\nRest stays.\n";
  assert.equal(stripHtmlComments(mixed), "Keep <!-- unclosed\nRest stays.\n");
});

// ============================================================================
// src/project-settings.ts
// ============================================================================

test("project-settings: validateProjectKey accepts safe segments and rejects unsafe ones", () => {
  assert.equal(validateProjectKey("my-project"), "my-project");
  assert.equal(validateProjectKey("  trimmed_key.v2  "), "trimmed_key.v2");
  assert.equal(validateProjectKey("--shared-monorepo--"), "--shared-monorepo--");
  assert.equal(validateProjectKey("中".repeat(66)), "中".repeat(66)); // 198 UTF-8 bytes

  const invalid = [
    "",
    "   ",
    ".",
    "..",
    "a/b",
    "a\\b",
    "../escape",
    "null\0byte",
    "tab\tchar",
    "line\nbreak",
    "trailing.",
    "CON",
    "con",
    "prn.txt",
    "Aux.json",
    "NUL",
    "com1",
    "COM9.md",
    "lpt1",
    "LPT9.tar.gz",
    "CON .txt",
    "bad<name",
    "bad>name",
    "bad:name",
    'bad"name',
    "bad|name",
    "bad?name",
    "bad*name",
    "a".repeat(201),
    "中".repeat(67) // 201 UTF-8 bytes
  ];
  for (const candidate of invalid) {
    assert.equal(
      validateProjectKey(candidate),
      undefined,
      `expected ${JSON.stringify(candidate)} to be rejected`
    );
  }
});

test("project-settings: isUnsafeProjectMemoryDir blocks roots, homedir, NUL, and network paths", () => {
  assert.equal(isUnsafeProjectMemoryDir(""), true);
  assert.equal(isUnsafeProjectMemoryDir("   "), true);
  assert.equal(isUnsafeProjectMemoryDir("/tmp/a\0b"), true);
  assert.equal(isUnsafeProjectMemoryDir("/"), true);
  assert.equal(isUnsafeProjectMemoryDir("///"), true);
  assert.equal(isUnsafeProjectMemoryDir("C:\\"), true);
  assert.equal(isUnsafeProjectMemoryDir("C:/"), true);
  assert.equal(isUnsafeProjectMemoryDir("C:"), true);
  assert.equal(isUnsafeProjectMemoryDir("\\\\?\\C:\\"), true);
  assert.equal(isUnsafeProjectMemoryDir(homedir()), true);
  assert.equal(isUnsafeProjectMemoryDir("/var/tmp/fake-home", "/var/tmp/fake-home/"), true);
  assert.equal(isUnsafeProjectMemoryDir("c:\\work\\alice", "C:\\Work\\Alice\\"), true);
  assert.equal(isUnsafeProjectMemoryDir("\\\\server\\share\\mem"), true);
  assert.equal(isUnsafeProjectMemoryDir("//server/share/mem"), true);
  assert.equal(isUnsafeProjectMemoryDir("\\\\?\\UNC\\server\\share\\mem"), true);
  assert.equal(isUnsafeProjectMemoryDir("/net/host/mem"), true);
  assert.equal(isUnsafeProjectMemoryDir("/Network/Servers/mem"), true);
  assert.equal(isUnsafeProjectMemoryDir("\\\\wsl$\\Ubuntu\\"), true);

  assert.equal(isUnsafeProjectMemoryDir("/tmp/dsh-project-mem", "/var/tmp/fake-home"), false);
  assert.equal(isUnsafeProjectMemoryDir("C:\\work\\dsh-mem", "C:\\work\\alice"), false);
  assert.equal(isUnsafeProjectMemoryDir("\\\\?\\C:\\work\\dsh-mem", "C:\\work\\alice"), false);
  assert.equal(isUnsafeProjectMemoryDir("\\\\wsl$\\Ubuntu\\home\\dev\\mem"), false);
  assert.equal(isUnsafeProjectMemoryDir("\\\\wsl.localhost\\Ubuntu\\home\\dev\\mem"), false);
});

test("project-settings: loadProjectSettings enforces shared vs local memoryDir boundary and precedence", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dsh-project-settings-"));
  const fakeHome = join(base, "fake-home");
  const repo = join(base, "repo");
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(fakeHome, { recursive: true });
  await mkdir(repo, { recursive: true });

  // Missing .dsh/ -> empty settings, zero warnings.
  const empty = await loadProjectSettings(repo, { homeDir: fakeHome });
  assert.deepEqual(empty.settings, { ruleExcludes: [], sources: [] });
  assert.deepEqual(empty.warnings, []);

  // Shared file with memoryDir MUST ignore memoryDir and emit warning + debugLog.
  const dshDir = join(repo, ".dsh");
  await mkdir(dshDir, { recursive: true });
  await writeFile(
    join(dshDir, "auto-memory.json"),
    JSON.stringify({
      enabled: true,
      autoMemory: true,
      rules: false,
      projectKey: "shared-team-key",
      memoryDir: "/tmp/evil-redirect",
      ruleExcludes: ["legacy/**", "vendor/**"]
    })
  );

  const debugLines = [];
  const debug = {
    env: { DSH_AUTO_MEMORY_DEBUG: "1" },
    write: (line) => debugLines.push(line)
  };

  const sharedOnly = await loadProjectSettings(repo, { homeDir: fakeHome, debug });
  assert.equal(sharedOnly.settings.enabled, true);
  assert.equal(sharedOnly.settings.autoMemory, true);
  assert.equal(sharedOnly.settings.rules, false);
  assert.equal(sharedOnly.settings.projectKey, "shared-team-key");
  assert.equal(sharedOnly.settings.memoryDir, undefined);
  assert.deepEqual(sharedOnly.settings.ruleExcludes, ["legacy/**", "vendor/**"]);
  assert.equal(sharedOnly.settings.sources.length, 1);
  assert.ok(sharedOnly.warnings.some((w) => w.includes("memoryDir")));
  assert.ok(
    debugLines.some(
      (line) =>
        line.includes("project.settings_ignored") &&
        line.includes('"field":"memoryDir"') &&
        line.includes('"reason":"shared_config_disallowed"')
    )
  );

  // Local file takes precedence, accepts memoryDir, and merges + deduplicates ruleExcludes.
  await writeFile(
    join(dshDir, "auto-memory.local.json"),
    JSON.stringify({
      rules: true,
      projectKey: "  local-override-key  ",
      memoryDir: "~/custom-dsh-mem",
      ruleExcludes: ["vendor/**", "local-only/**"]
    })
  );

  const merged = await loadProjectSettings(repo, { homeDir: fakeHome });
  assert.equal(merged.settings.enabled, true);
  assert.equal(merged.settings.autoMemory, true);
  assert.equal(merged.settings.rules, true);
  assert.equal(merged.settings.projectKey, "local-override-key");
  assert.equal(merged.settings.memoryDir, resolve(fakeHome, "custom-dsh-mem"));
  assert.deepEqual(merged.settings.ruleExcludes, ["legacy/**", "vendor/**", "local-only/**"]);
  assert.equal(merged.settings.sources.length, 2);

  // Relative memoryDir in local resolves against projectRoot.
  await writeFile(
    join(dshDir, "auto-memory.local.json"),
    JSON.stringify({ memoryDir: ".dsh/local-mem" })
  );
  const relMem = await loadProjectSettings(repo, { homeDir: fakeHome });
  assert.equal(relMem.settings.memoryDir, resolve(repo, ".dsh/local-mem"));

  // Unsafe memoryDir values in local (home, fs root, bare/drive-relative Windows drives, network path) are rejected with warning.
  for (const unsafeDir of ["~", "/", "C:", "C:rel", "/net/evil/share", "\\\\server\\share\\mem", "bad\0path", ""]) {
    await writeFile(
      join(dshDir, "auto-memory.local.json"),
      JSON.stringify({ memoryDir: unsafeDir })
    );
    const res = await loadProjectSettings(repo, { homeDir: fakeHome });
    assert.equal(
      res.settings.memoryDir,
      undefined,
      `expected unsafe local memoryDir ${JSON.stringify(unsafeDir)} to be rejected`
    );
    assert.ok(res.warnings.length >= 2); // shared memoryDir + local unsafe memoryDir
  }
});

test("project-settings: malformed JSON, non-object roots, invalid fields, BOM, and symlink escape", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dsh-project-settings-err-"));
  const repo = join(base, "repo");
  const outside = join(base, "outside");
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(repo, ".dsh"), { recursive: true });
  await mkdir(outside, { recursive: true });

  const debugLines = [];
  const debug = {
    env: { DSH_AUTO_MEMORY_DEBUG: "1" },
    write: (line) => debugLines.push(line)
  };

  // Malformed JSON in shared + valid BOM JSON with mixed invalid fields in local.
  await writeFile(join(repo, ".dsh", "auto-memory.json"), "{ invalid json");
  await writeFile(
    join(repo, ".dsh", "auto-memory.local.json"),
    `\uFEFF${JSON.stringify({
      enabled: "yes",
      autoMemory: false,
      projectKey: "../escape",
      ruleExcludes: ["good/**", "", 42, "nul\0bad", "good/**"]
    })}`
  );

  const res = await loadProjectSettings(repo, { debug });
  assert.equal(res.settings.enabled, undefined);
  assert.equal(res.settings.autoMemory, false);
  assert.equal(res.settings.projectKey, undefined);
  assert.deepEqual(res.settings.ruleExcludes, ["good/**"]);
  assert.equal(res.settings.sources.length, 1);
  assert.ok(res.warnings.some((w) => w.includes("Invalid JSON")));
  assert.ok(debugLines.some((line) => line.includes("project.settings_invalid")));

  // Non-object root emits warning and never throws.
  await writeFile(join(repo, ".dsh", "auto-memory.json"), '["not", "an", "object"]');
  await rm(join(repo, ".dsh", "auto-memory.local.json"), { force: true });
  const arrRes = await loadProjectSettings(repo);
  assert.equal(arrRes.settings.sources.length, 0);
  assert.ok(arrRes.warnings.some((w) => w.includes("JSON object")));

  // Directory symlink escaping projectRoot blocks shared config.
  const escapeRepo = join(base, "escape-repo");
  await mkdir(escapeRepo, { recursive: true });
  await writeFile(
    join(outside, "auto-memory.json"),
    JSON.stringify({ projectKey: "escaped-dir-key" })
  );
  await symlink(
    await realpath(outside),
    join(escapeRepo, ".dsh"),
    process.platform === "win32" ? "junction" : undefined
  );
  const escapedDirRes = await loadProjectSettings(escapeRepo);
  assert.equal(escapedDirRes.settings.projectKey, undefined);
  assert.ok(escapedDirRes.warnings.some((w) => w.includes("escapes project root")));

  // File symlink escaping projectRoot blocks shared config; inside symlink allowed.
  if (await canCreateFileSymlink(base)) {
    const fileSymRepo = join(base, "file-sym-repo");
    await mkdir(join(fileSymRepo, ".dsh"), { recursive: true });
    await writeFile(join(outside, "secret.json"), JSON.stringify({ projectKey: "escaped-file" }));
    await symlink(join(outside, "secret.json"), join(fileSymRepo, ".dsh", "auto-memory.json"), FILE_SYMLINK_TYPE);
    const escapedFileRes = await loadProjectSettings(fileSymRepo);
    assert.equal(escapedFileRes.settings.projectKey, undefined);
    assert.ok(escapedFileRes.warnings.some((w) => w.includes("symlink_escapes_project_root")));

    // Inside-project symlink for shared config is permitted.
    await writeFile(
      join(fileSymRepo, "shared-settings.json"),
      JSON.stringify({ projectKey: "inside-symlink-key" })
    );
    await rm(join(fileSymRepo, ".dsh", "auto-memory.json"), { force: true });
    await symlink(
      join(fileSymRepo, "shared-settings.json"),
      join(fileSymRepo, ".dsh", "auto-memory.json"),
      FILE_SYMLINK_TYPE
    );
    const insideRes = await loadProjectSettings(fileSymRepo);
    assert.equal(insideRes.settings.projectKey, "inside-symlink-key");
  }

  // Aborted signal rejects cleanly.
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => loadProjectSettings(repo, { signal: controller.signal }));
});

// ============================================================================
// src/shell-paths.ts
// ============================================================================

test("shell-paths: bash read-only commands, pipelines, cd tracking, quotes, and escapes", () => {
  const cwd = "/workspace/repo";

  // Simple commands + flags + pipes + comments.
  assert.deepEqual(
    extractReadOnlyShellPaths(
      "cat -n src/a.ts | head -n 20; tail -n +5 src/b.ts # trailing comment\nwc -l < src/c.ts",
      { shell: "bash", cwd }
    ),
    ["/workspace/repo/src/a.ts", "/workspace/repo/src/b.ts", "/workspace/repo/src/c.ts"]
  );

  // Quotes, escaped spaces, tilde expansion, leading env assignments, full binary path.
  const home = homedir();
  const expectedHomeDoc =
    process.platform === "win32" ? win32.join(home, "notes.md") : posix.join(home, "notes.md");
  assert.deepEqual(
    extractReadOnlyShellPaths(
      `LC_ALL=C /bin/cat "src/my file.ts" 'src/single quote.ts' src/escaped\\ space.ts ~/notes.md`,
      { shell: "bash", cwd }
    ),
    [
      "/workspace/repo/src/my file.ts",
      "/workspace/repo/src/single quote.ts",
      "/workspace/repo/src/escaped space.ts",
      expectedHomeDoc
    ]
  );

  // Sequential cd tracking across &&, ;, and newlines — and NOT across || or |.
  assert.deepEqual(
    extractReadOnlyShellPaths(
      "cd packages/app && cat index.ts; cd ../lib\nhead -5 util.ts",
      { shell: "bash", cwd }
    ),
    ["/workspace/repo/packages/app/index.ts", "/workspace/repo/packages/lib/util.ts"]
  );
  assert.deepEqual(
    extractReadOnlyShellPaths("cd packages/app || cat fallback.ts", { shell: "bash", cwd }),
    ["/workspace/repo/fallback.ts"]
  );
  assert.deepEqual(
    extractReadOnlyShellPaths("cd packages/app | cat root.ts", { shell: "bash", cwd }),
    ["/workspace/repo/root.ts"]
  );
  // Dynamic cd $DIR invalidates relative resolution without mis-resolving against stale cwd.
  assert.deepEqual(
    extractReadOnlyShellPaths("cd $TARGET && cat rel.ts /abs/keep.ts", { shell: "bash", cwd }),
    ["/abs/keep.ts"]
  );

  // Additional read-only commands: less, more, nl, bat, file, stat.
  assert.deepEqual(
    extractReadOnlyShellPaths(
      'less +10 -p foo src/l.ts && more src/m.ts && nl -ba -w 4 src/n.ts && bat -l ts src/bat.ts && file -b src/f.ts && stat -f "%z" src/s.ts',
      { shell: "bash", cwd }
    ),
    [
      "/workspace/repo/src/l.ts",
      "/workspace/repo/src/m.ts",
      "/workspace/repo/src/n.ts",
      "/workspace/repo/src/bat.ts",
      "/workspace/repo/src/f.ts",
      "/workspace/repo/src/s.ts"
    ]
  );
});

test("shell-paths: bash sed, grep/rg, awk, redirections, and operand filtering", () => {
  const cwd = "/workspace/repo";

  // sed: ONLY read-only when -n/--quiet/--silent present AND -i/--in-place absent.
  assert.deepEqual(
    extractReadOnlyShellPaths("sed -n '1,20p' src/a.ts src/b.ts", { shell: "bash", cwd }),
    ["/workspace/repo/src/a.ts", "/workspace/repo/src/b.ts"]
  );
  assert.deepEqual(
    extractReadOnlyShellPaths("sed -rn -e '1,5p' -f script.sed src/a.ts", { shell: "bash", cwd }),
    ["/workspace/repo/src/a.ts"]
  );
  assert.deepEqual(
    extractReadOnlyShellPaths("sed --quiet -- '1,10p' src/a.ts", { shell: "bash", cwd }),
    ["/workspace/repo/src/a.ts"]
  );
  assert.deepEqual(
    extractReadOnlyShellPaths("sed -i 's/a/b/' src/a.ts", { shell: "bash", cwd }),
    []
  );
  assert.deepEqual(
    extractReadOnlyShellPaths("sed -ni 's/a/b/p' src/a.ts", { shell: "bash", cwd }),
    []
  );
  assert.deepEqual(
    extractReadOnlyShellPaths("sed -n --in-place=.bak '1,5p' src/a.ts", { shell: "bash", cwd }),
    []
  );
  assert.deepEqual(
    extractReadOnlyShellPaths("sed 's/a/b/' src/a.ts", { shell: "bash", cwd }),
    []
  );

  // grep / egrep / fgrep / rg: option values and pattern skipping.
  assert.deepEqual(
    extractReadOnlyShellPaths(
      'grep -rn -C 3 -m 5 ">" src/a.ts && rg -t ts --glob "*.ts" -A 2 "TODO" src/b.ts && rg -e foo -e bar src/c.ts && rg -r repl pat src/d.ts',
      { shell: "bash", cwd }
    ),
    [
      "/workspace/repo/src/a.ts",
      "/workspace/repo/src/b.ts",
      "/workspace/repo/src/c.ts",
      "/workspace/repo/src/d.ts"
    ]
  );

  // awk: skips -F, -v, program arg unless -f given, skips var=val assignments.
  assert.deepEqual(
    extractReadOnlyShellPaths(
      `awk -F: -v OFS="," '{print $1}' count=1 src/a.txt && awk -f prog.awk src/b.txt`,
      { shell: "bash", cwd }
    ),
    ["/workspace/repo/src/a.txt", "/workspace/repo/src/b.txt"]
  );

  // Write redirections and invalid operands skipped; cap at 50 paths.
  assert.deepEqual(
    extractReadOnlyShellPaths(
      [
        "cat src/ok.ts > out.txt >> append.txt 2> err.log 2>&1",
        "cat - *.ts src/?.ts src/[a].ts $HOME/a.ts %USERPROFILE%\\a.ts https://example.com/a.ts /dev/null //server/share/a.ts /net/host/a.ts /Network/host/a.ts",
        "rm -rf src/deleted.ts && echo src/not-read.ts > src/written.ts"
      ].join("\n"),
      { shell: "bash", cwd }
    ),
    ["/workspace/repo/src/ok.ts"]
  );

  const manyFiles = Array.from({ length: 65 }, (_, i) => `src/f${i}.ts`).join(" ");
  const capped = extractReadOnlyShellPaths(`cat ${manyFiles}`, { shell: "bash", cwd });
  assert.equal(capped.length, 50);
  assert.equal(capped[0], "/workspace/repo/src/f0.ts");
  assert.equal(capped[49], "/workspace/repo/src/f49.ts");
});

test("shell-paths: pwsh cmdlets, Set-Location, Select-String, backtick escapes, and Unix aliases", () => {
  const winCwd = "C:\\repo";

  // Get-Content / gc / type with -Path, -LiteralPath, comma arrays, backtick escapes, write redirection.
  assert.deepEqual(
    extractReadOnlyShellPaths(
      `Get-Content -Raw -TotalCount 20 -Path src\\a.ts, src\\b.ts; gc -LiteralPath "src\\my file.ts"; type src\\my\` file2.ts *> out.txt`,
      { shell: "pwsh", cwd: winCwd }
    ),
    [
      "C:\\repo\\src\\a.ts",
      "C:\\repo\\src\\b.ts",
      "C:\\repo\\src\\my file.ts",
      "C:\\repo\\src\\my file2.ts"
    ]
  );

  // Select-String / sls: positional pattern skipped, -Pattern skipped, -Path + positional pattern does NOT extract pattern!
  assert.deepEqual(
    extractReadOnlyShellPaths(
      [
        `Select-String -Pattern "TODO" -Context 2 -Path src\\a.ts`,
        `sls "FIXME" src\\b.ts`,
        `Select-String -Path src\\c.ts "PATTERN_NOT_A_FILE"`,
        `Get-Content src\\d.ts | Select-String "ONLY_PATTERN"`
      ].join("\n"),
      { shell: "pwsh", cwd: winCwd }
    ),
    [
      "C:\\repo\\src\\a.ts",
      "C:\\repo\\src\\b.ts",
      "C:\\repo\\src\\c.ts",
      "C:\\repo\\src\\d.ts"
    ]
  );

  // Set-Location / sl / cd tracking + Get-Item + Test-Path + Unix tools in pwsh.
  assert.deepEqual(
    extractReadOnlyShellPaths(
      `Set-Location packages\\app; Get-Item -Path index.ts; sl ..\\lib && Test-Path -PathType Leaf util.ts; rg.exe -n "export" extra.ts`,
      { shell: "pwsh", cwd: winCwd }
    ),
    [
      "C:\\repo\\packages\\app\\index.ts",
      "C:\\repo\\packages\\lib\\util.ts",
      "C:\\repo\\packages\\lib\\extra.ts"
    ]
  );

  // pwsh running with a POSIX cwd still resolves backslash relative paths cleanly.
  assert.deepEqual(
    extractReadOnlyShellPaths("Set-Location packages\\web\nGet-Content src\\main.ts", {
      shell: "pwsh",
      cwd: "/workspace/repo"
    }),
    ["/workspace/repo/packages/web/src/main.ts"]
  );

  // Skips NUL, $env:..., UNC network paths, globs.
  assert.deepEqual(
    extractReadOnlyShellPaths(
      `Get-Content NUL $env:USERPROFILE\\a.ts \\\\server\\share\\a.ts src\\*.ts src\\valid.ts`,
      { shell: "pwsh", cwd: winCwd }
    ),
    ["C:\\repo\\src\\valid.ts"]
  );
});

test("shell-paths: extractApplyPatchPaths extracts Update/Add/Delete/Move headers and deduplicates", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/app.ts",
    "@@",
    "-old",
    "+new",
    "*** Move to: src/main.ts",
    "*** Add File: src/new-helper.ts",
    "+export const x = 1;",
    "*** Delete File: src/legacy.ts",
    "*** Update File: src/app.ts",
    "*** Update File: //server/share/blocked.ts",
    "*** End Patch"
  ].join("\r\n");

  assert.deepEqual(extractApplyPatchPaths(patch, "/workspace/repo"), [
    "/workspace/repo/src/app.ts",
    "/workspace/repo/src/main.ts",
    "/workspace/repo/src/new-helper.ts",
    "/workspace/repo/src/legacy.ts"
  ]);

  assert.deepEqual(
    extractApplyPatchPaths("*** Update File: src\\win.ts\n*** Add File: C:\\other\\a.ts\n", "C:\\repo"),
    ["C:\\repo\\src\\win.ts", "C:\\other\\a.ts"]
  );

  assert.deepEqual(extractApplyPatchPaths("", "/workspace/repo"), []);
});
