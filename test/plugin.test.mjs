import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectKey } from "../lib/paths.js";

// Mirrors test/loader.mjs: the packaged runtime when DSH_APP_NODE_MODULES is
// set, otherwise the installed devDependency peers.
const APP_NODE_MODULES = process.env.DSH_APP_NODE_MODULES || undefined;
const LOCAL_FRAMEWORK = new URL("../node_modules/@deepseek-ai/dsh-llm", import.meta.url);
const FRAMEWORK_AVAILABLE = APP_NODE_MODULES
  ? existsSync(join(APP_NODE_MODULES, "@deepseek-ai/dsh-llm"))
  : existsSync(LOCAL_FRAMEWORK);

function fakeInbox() {
  return {
    nextStep: [],
    prepend(_queue, message) {
      this.nextStep.unshift(message);
    },
    replace(id, message) {
      const index = this.nextStep.findIndex((candidate) => candidate.id === id);
      if (index >= 0) this.nextStep[index] = message;
    },
    remove(id) {
      this.nextStep = this.nextStep.filter((candidate) => candidate.id !== id);
    }
  };
}

function fakeAgent(cwd, overrides = {}) {
  return {
    session: {
      header: { cwd, delegationDepth: 0 },
      surface: { nodes: [] },
      eventAt() {
        return undefined;
      }
    },
    inbox: fakeInbox(),
    ...overrides
  };
}

test("plugin wiring: tool, prompt section, injection and dedupe", { skip: !FRAMEWORK_AVAILABLE }, async (t) => {
  const plugin = await import("../lib/index.js");
  const { createUserMessage } = await import("@deepseek-ai/dsh-llm");
  const { MemoryStore } = await import("../lib/store.js");

  const base = await realpath(await mkdtemp(join(tmpdir(), "dsh-auto-memory-plugin-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const projectRoot = join(base, "repo");
  const cwd = join(projectRoot, "src");
  await mkdir(join(projectRoot, ".git"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  const memoryRoot = join(base, "memory");
  const key = projectKey(projectRoot);
  const dir = join(memoryRoot, key);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "testing.md"), "# Testing\n\nTOPIC_BODY_ONLY_ON_DEMAND\n");
  await writeFile(
    join(dir, "MEMORY.md"),
    "# Project memory\n\n- [Testing](testing.md) — use node --test.\n"
  );

  const sections = [];
  const tools = [];
  const handlers = new Map();
  const runPreStep = async (payload, next) => {
    const chain = handlers.get("agent/pre-step") ?? [];
    let index = 0;
    const dispatch = async (current) => {
      if (index >= chain.length) return next();
      const listener = chain[index];
      index += 1;
      return listener(current, () => dispatch(current));
    };
    return dispatch(payload);
  };
  const ctx = {
    systemPrompt: {
      section(section) {
        sections.push(section);
      },
      getSectionOrder() {
        return 2400;
      }
    },
    tools: {
      register(tool) {
        tools.push(tool);
      }
    },
    on(event, handler) {
      const chain = handlers.get(event) ?? [];
      chain.push(handler);
      handlers.set(event, chain);
    },
    workingDirectory: {
      async ensure() {
        return cwd;
      }
    },
    logger: { warn() {} }
  };

  assert.throws(
    () => plugin.resolveConfig({ root: "." }),
    /dedicated directory/
  );
  assert.throws(
    () => plugin.resolveConfig({ root: "/" }),
    /filesystem root/
  );

  plugin.apply(ctx, { root: memoryRoot, rules: false });

  assert.equal(plugin.name, "auto-memory");
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, "tool:memory");
  assert.match(sections[0].text, /Persistent project memory/);
  assert.doesNotMatch(sections[0].text, /claude/i);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "memory");
  assert.match(tools[0].description, /memory/);

  const agent = fakeAgent(cwd);
  const user = createUserMessage({ content: [{ type: "text", text: "hello" }], source: { kind: "user" } });
  const handler = runPreStep;
  assert.equal(typeof handler, "function");

  const first = await handler(
    { agent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(first.messages.length, 2);
  assert.equal(first.messages[0].source.kind, "auto-memory");
  assert.equal(first.messages[0].source.form, "notice");
  assert.equal(first.messages[0].source.summary, "Recalled 1 memory (MEMORY.md)");
  assert.match(first.messages[0].content[0].text, /use node --test/);
  assert.doesNotMatch(first.messages[0].content[0].text, /TOPIC_BODY_ONLY_ON_DEMAND/);
  assert.match(first.messages[0].content[0].text, new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const firstDigest = first.messages[0].source.digest;

  // Surface dedupe + re-injection after compaction removes the snapshot from surface.
  const compactedEvents = [{ type: "user/message", data: first.messages[0] }];
  const surfaceAgent = fakeAgent(cwd, {
    session: {
      header: { cwd, delegationDepth: 0 },
      surface: { nodes: [0] },
      eventAt(seq) {
        return compactedEvents[seq];
      }
    }
  });
  const onSurface = await handler(
    { agent: surfaceAgent, messages: [], step: 2, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(onSurface.messages.filter((message) => message.source.kind === "auto-memory").length, 0);

  surfaceAgent.session.surface.nodes = [];
  const afterCompaction = await handler(
    { agent: surfaceAgent, messages: [], step: 3, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(afterCompaction.messages.filter((message) => message.source.kind === "auto-memory").length, 1);
  assert.equal(afterCompaction.messages[0].source.digest, firstDigest);

  const claimed = first.messages;
  const second = await handler(
    { agent, messages: claimed, step: 2, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [...claimed, user] })
  );
  assert.equal(second.messages.length, claimed.length + 1);
  assert.equal(second.messages.filter((message) => message.source.kind === "auto-memory").length, 1);

  await writeFile(
    join(dir, "MEMORY.md"),
    "# Project memory\n\n- [Testing](testing.md) — use node --test --concurrency=1.\n"
  );
  const third = await handler(
    { agent, messages: second.messages, step: 3, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [...second.messages, user] })
  );
  const injected = third.messages.filter((message) => message.source.kind === "auto-memory");
  assert.equal(injected.length, 2);
  assert.notEqual(injected[1].source.digest, firstDigest);
  assert.match(injected[1].content[0].text, /concurrency=1/);

  const store = new MemoryStore({
    root: dir,
    maxFileBytes: 65_536,
    maxIndexBytes: 25_600,
    maxFiles: 200
  });
  // The plugin's own store instance is cached per normalized memory dir; this
  // separate instance only checks the on-disk effect of the tool below.
  assert.equal((await store.index()).exists, true);

  const exec = { agent, signal: new AbortController().signal };
  const created = await tools[0].execute(
    { command: "create", path: "/memories/notes.md", file_text: "# Notes\n\nUse pnpm.\n" },
    exec
  );
  assert.match(created.output, /Created \/memories\/notes\.md/);
  assert.match(created.output, /Updated MEMORY\.md/);
  assert.match(await readFile(join(dir, "MEMORY.md"), "utf8"), /\(notes\.md\)/);

  const listing = await tools[0].execute({ command: "view", path: "/memories" }, exec);
  assert.match(listing.output, /notes\.md/);
  assert.match(listing.output, /testing\.md/);

  const file = await tools[0].execute({ command: "view", path: "/memories/notes.md" }, exec);
  assert.equal(file.output, "# Notes\n\nUse pnpm.\n");

  const numbered = await tools[0].execute(
    { command: "view", path: "/memories/notes.md", numbered: true },
    exec
  );
  assert.match(numbered.output, /^ {3}1: # Notes/);

  const edited = await tools[0].execute(
    { command: "str_replace", path: "/memories/notes.md", old_str: "pnpm", new_str: "pnpm --offline" },
    exec
  );
  assert.match(edited.output, /Edited/);
  assert.match(await readFile(join(dir, "notes.md"), "utf8"), /pnpm --offline/);

  const rendered = tools[0].output.render({}, file);
  assert.deepEqual(rendered, [{ type: "text", text: file.output }]);

  // Verify defineTool preserves presentCall, output.presentationMeta, and presentResult.
  assert.equal(typeof tools[0].presentCall, "function");
  assert.equal(typeof tools[0].presentResult, "function");
  assert.equal(typeof tools[0].output.presentationMeta, "function");
  const createCallView = tools[0].presentCall({
    command: "create",
    path: "/memories/notes.md",
    file_text: "# Notes\n"
  });
  assert.equal(createCallView?.title, "Save /memories/notes.md");
  assert.equal(createCallView?.kind, "edit");
  const createMeta = tools[0].output.presentationMeta(
    { command: "create", path: "/memories/notes.md", file_text: "# Notes\n" },
    created
  );
  assert.equal(createMeta?.title, "Saved /memories/notes.md");
  assert.equal(createMeta?.sessionSummary, "Saved 1 memory");
  const createResultView = tools[0].presentResult(
    { command: "create", path: "/memories/notes.md", file_text: "# Notes\n" },
    { content: [{ type: "text", text: created.output }], isError: false, meta: createMeta }
  );
  assert.equal(createResultView?.title, "Saved /memories/notes.md · Saved 1 memory");

  await assert.rejects(
    tools[0].execute({ command: "view", path: "/not-memories" }, exec),
    (error) => error.code === "MEMORY_INVALID_PATH"
  );

  await writeFile(
    join(dir, "MEMORY.md"),
    "# Project memory\n\n<!-- One line per memory. -->\n"
  );
  const headerOnly = fakeAgent(cwd);
  const notInjected = await handler(
    { agent: headerOnly, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(notInjected.messages.length, 1);
  assert.equal(notInjected.messages[0].source.kind, "user");

  const subagent = fakeAgent(cwd, {
    session: {
      header: { cwd, delegationDepth: 1, origin: "subagent" },
      surface: { nodes: [] },
      eventAt() {
        return undefined;
      }
    }
  });
  const skipped = await handler(
    { agent: subagent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(skipped.messages.length, 1);
  assert.equal(skipped.messages[0].source.kind, "user");

  // Subagents still have access to the memory tool even when injection is disabled.
  const subagentRead = await tools[0].execute(
    { command: "view", path: "/memories/testing.md" },
    { agent: subagent, signal: new AbortController().signal }
  );
  assert.match(subagentRead.output, /TOPIC_BODY_ONLY_ON_DEMAND/);

  // Enabling injectInSubagents restores injection for subagents.
  await writeFile(
    join(dir, "MEMORY.md"),
    "# Project memory\n\n- [Testing](testing.md) — subagent-visible.\n"
  );
  const subHandlers = new Map();
  const subCtx = {
    ...ctx,
    on(event, listener) {
      const chain = subHandlers.get(event) ?? [];
      chain.push(listener);
      subHandlers.set(event, chain);
    }
  };
  plugin.apply(subCtx, { root: memoryRoot, rules: false, guidance: false, injectInSubagents: true });
  const subInjected = await subHandlers.get("agent/pre-step")[0](
    { agent: subagent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(subInjected.messages.filter((message) => message.source.kind === "auto-memory").length, 1);
});

test("plugin caches MemoryStore by normalized dir, reflects disabled inject, and wraps ErrnoException while preserving AbortError", { skip: !FRAMEWORK_AVAILABLE }, async (t) => {
  const plugin = await import("../lib/index.js");
  const { HarnessError } = await import("@deepseek-ai/dsh-llm");

  const base = await realpath(await mkdtemp(join(tmpdir(), "dsh-auto-memory-index-edge-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  // Two distinct project roots whose projectKey() collides to the same memory directory.
  const projA = join(base, "a", "b-c");
  const projB = join(base, "a-b", "c");
  await mkdir(join(projA, ".git"), { recursive: true });
  await mkdir(join(projB, ".git"), { recursive: true });
  assert.equal(projectKey(projA), projectKey(projB));

  const memoryRoot = join(base, "memory");
  const sections = [];
  const tools = [];
  let injectErrno = null;

  const ctx = {
    systemPrompt: {
      section(section) {
        sections.push(section);
      },
      getSectionOrder() {
        return 2400;
      }
    },
    tools: {
      register(tool) {
        tools.push(tool);
      }
    },
    on() {},
    workingDirectory: {
      async ensure(agent) {
        if (injectErrno !== null) throw injectErrno;
        return agent.session.header.cwd;
      }
    },
    logger: { warn() {} }
  };

  plugin.apply(ctx, { root: memoryRoot, inject: false, rules: false });
  assert.match(sections[0].text, /Automatic index injection is disabled/);
  assert.match(tools[0].description, /automatic session injection is disabled/);

  // Concurrent writes through both colliding project roots share one MemoryStore & queue.
  const agentA = fakeAgent(projA);
  const agentB = fakeAgent(projB);
  await Promise.all([
    tools[0].execute(
      { command: "create", path: "/memories/from-a.md", file_text: "# A\n\nFrom A.\n" },
      { agent: agentA, signal: new AbortController().signal }
    ),
    tools[0].execute(
      { command: "create", path: "/memories/from-b.md", file_text: "# B\n\nFrom B.\n" },
      { agent: agentB, signal: new AbortController().signal }
    )
  ]);

  const indexText = await readFile(join(memoryRoot, projectKey(projA), "MEMORY.md"), "utf8");
  assert.match(indexText, /\(from-a\.md\)/);
  assert.match(indexText, /\(from-b\.md\)/);

  // AbortError must pass through unchanged (not wrapped as MEMORY_FS_*).
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    tools[0].execute({ command: "view", path: "/memories" }, { agent: agentA, signal: aborted.signal }),
    (error) => !(error instanceof HarnessError) && error.name === "AbortError"
  );

  // System ErrnoException is wrapped into HarnessError with MEMORY_FS_<CODE>.
  const fsErr = Object.assign(new Error("permission denied"), { code: "EACCES" });
  injectErrno = fsErr;
  await assert.rejects(
    tools[0].execute(
      { command: "view", path: "/memories" },
      { agent: agentA, signal: new AbortController().signal }
    ),
    (error) =>
      error instanceof HarnessError &&
      error.code === "MEMORY_FS_EACCES" &&
      error.cause === fsErr
  );
});

function createHarnessContext(getCwd) {
  const sections = [];
  const tools = [];
  const handlers = new Map();
  const warnings = [];
  const runPreStep = async (payload, next) => {
    const chain = handlers.get("agent/pre-step") ?? [];
    let index = 0;
    const dispatch = async (current) => {
      if (index >= chain.length) return next();
      const listener = chain[index];
      index += 1;
      return listener(current, () => dispatch(current));
    };
    return dispatch(payload);
  };
  const ctx = {
    systemPrompt: {
      section(section) {
        sections.push(section);
      },
      getSectionOrder() {
        return 2400;
      }
    },
    tools: {
      register(tool) {
        tools.push(tool);
      }
    },
    on(event, handler) {
      const chain = handlers.get(event) ?? [];
      chain.push(handler);
      handlers.set(event, chain);
    },
    workingDirectory: {
      async ensure(agent) {
        return getCwd(agent);
      }
    },
    logger: {
      warn(...args) {
        warnings.push(args);
      }
    }
  };
  return { ctx, sections, tools, handlers, warnings, runPreStep };
}

test("plugin switches & env overrides: enabled=false, autoMemory=false, DSH_AUTO_MEMORY_DISABLE/DIR/PROJECT_KEY", { skip: !FRAMEWORK_AVAILABLE }, async (t) => {
  const plugin = await import("../lib/index.js");
  const { createUserMessage } = await import("@deepseek-ai/dsh-llm");

  const base = await realpath(await mkdtemp(join(tmpdir(), "dsh-auto-memory-switches-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const repoA = join(base, "repo-a");
  const repoB = join(base, "repo-b");
  await mkdir(join(repoA, ".git"), { recursive: true });
  await mkdir(join(repoB, ".git"), { recursive: true });
  await mkdir(join(repoA, ".dsh", "rules"), { recursive: true });
  await writeFile(join(repoA, ".dsh", "rules", "base.md"), "Always run checks.\n");
  const user = createUserMessage({ content: [{ type: "text", text: "hi" }], source: { kind: "user" } });

  // 1. enabled: false registers NOTHING
  const disabled = createHarnessContext((agent) => agent.session.header.cwd);
  plugin.apply(disabled.ctx, { enabled: false, root: join(base, "mem-disabled") });
  assert.equal(disabled.tools.length, 0);
  assert.equal(disabled.sections.length, 0);
  assert.equal(disabled.handlers.size, 0);

  // 2. autoMemory: false skips tool/guidance/memory inject while still loading rules
  const rulesOnly = createHarnessContext((agent) => agent.session.header.cwd);
  plugin.apply(rulesOnly.ctx, {
    autoMemory: false,
    rules: true,
    root: join(base, "mem-rules-only"),
    userRuleDirs: []
  });
  assert.equal(rulesOnly.tools.length, 0);
  assert.equal(rulesOnly.sections.length, 0);
  assert.equal((rulesOnly.handlers.get("agent/pre-step") ?? []).length, 1);
  assert.equal((rulesOnly.handlers.get("tools/result") ?? []).length, 1);
  const rulesOnlyDecision = await rulesOnly.runPreStep(
    { agent: fakeAgent(repoA), messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(rulesOnlyDecision.messages.filter((m) => m.source.kind === "auto-memory").length, 0);
  assert.equal(rulesOnlyDecision.messages.filter((m) => m.source.kind === "auto-rules").length, 1);

  // 3. DSH_AUTO_MEMORY_DISABLE=1 disables auto-memory while preserving rules
  const prevDisable = process.env.DSH_AUTO_MEMORY_DISABLE;
  process.env.DSH_AUTO_MEMORY_DISABLE = "1";
  try {
    const envDisabled = createHarnessContext((agent) => agent.session.header.cwd);
    plugin.apply(envDisabled.ctx, { root: join(base, "mem-env-disable"), userRuleDirs: [] });
    assert.equal(envDisabled.tools.length, 0);
    assert.equal(envDisabled.sections.length, 0);
    assert.equal((envDisabled.handlers.get("agent/pre-step") ?? []).length, 1);
    const step = await envDisabled.runPreStep(
      { agent: fakeAgent(repoA), messages: [], step: 1, signal: new AbortController().signal },
      async () => ({ kind: "enter", messages: [user] })
    );
    assert.equal(step.messages.filter((m) => m.source.kind === "auto-rules").length, 1);
    assert.equal(step.messages.filter((m) => m.source.kind === "auto-memory").length, 0);
  } finally {
    if (prevDisable === undefined) delete process.env.DSH_AUTO_MEMORY_DISABLE;
    else process.env.DSH_AUTO_MEMORY_DISABLE = prevDisable;
  }

  // 4. DSH_AUTO_MEMORY_DIR + DSH_AUTO_MEMORY_PROJECT_KEY redirect & share across two repos
  const envMemRoot = join(base, "env-memory-root");
  await writeFile(join(repoA, ".dsh", "auto-memory.json"), JSON.stringify({ projectKey: "from-settings" }));
  const prevDir = process.env.DSH_AUTO_MEMORY_DIR;
  const prevKey = process.env.DSH_AUTO_MEMORY_PROJECT_KEY;
  process.env.DSH_AUTO_MEMORY_DIR = envMemRoot;
  process.env.DSH_AUTO_MEMORY_PROJECT_KEY = "env-shared-key";
  try {
    const envHarness = createHarnessContext((agent) => agent.session.header.cwd);
    plugin.apply(envHarness.ctx, {
      root: join(base, "ignored-config-root"),
      projectKey: "from-config",
      rules: false,
      guidance: false
    });
    const agentA = fakeAgent(repoA);
    const agentB = fakeAgent(repoB);
    await envHarness.tools[0].execute(
      { command: "create", path: "/memories/shared.md", file_text: "# Shared\n\nCross-repo fact.\n" },
      { agent: agentA, signal: new AbortController().signal }
    );
    // Stored under envMemRoot/env-shared-key (env overrides both settings and config)
    const onDisk = await readFile(join(envMemRoot, "env-shared-key", "shared.md"), "utf8");
    assert.match(onDisk, /Cross-repo fact/);
    // Repo B reads the exact same shared memory
    const readFromB = await envHarness.tools[0].execute(
      { command: "view", path: "/memories/shared.md" },
      { agent: agentB, signal: new AbortController().signal }
    );
    assert.match(readFromB.output, /Cross-repo fact/);
  } finally {
    if (prevDir === undefined) delete process.env.DSH_AUTO_MEMORY_DIR;
    else process.env.DSH_AUTO_MEMORY_DIR = prevDir;
    if (prevKey === undefined) delete process.env.DSH_AUTO_MEMORY_PROJECT_KEY;
    else process.env.DSH_AUTO_MEMORY_PROJECT_KEY = prevKey;
  }
});

test("per-project .dsh/auto-memory.json and .local.json enforce memoryDir boundary, precedence, and project disables", { skip: !FRAMEWORK_AVAILABLE }, async (t) => {
  const plugin = await import("../lib/index.js");
  const { createUserMessage, HarnessError } = await import("@deepseek-ai/dsh-llm");

  const base = await realpath(await mkdtemp(join(tmpdir(), "dsh-auto-memory-proj-settings-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const dshHome = join(base, "dsh-home");
  await mkdir(dshHome, { recursive: true });
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
  });

  const memoryRoot = join(base, "memory-root");
  const user = createUserMessage({ content: [{ type: "text", text: "go" }], source: { kind: "user" } });

  // Repo 1: shared settings sets projectKey and tries to set memoryDir (MUST be ignored!)
  const repo1 = join(base, "repo1");
  const repo2 = join(base, "repo2");
  const forbiddenSharedDir = join(base, "forbidden-shared-dir");
  await mkdir(join(repo1, ".git"), { recursive: true });
  await mkdir(join(repo1, ".dsh"), { recursive: true });
  await mkdir(join(repo2, ".git"), { recursive: true });
  await mkdir(join(repo2, ".dsh"), { recursive: true });
  await writeFile(
    join(repo1, ".dsh", "auto-memory.json"),
    JSON.stringify({ projectKey: "team-key", memoryDir: forbiddenSharedDir })
  );
  await writeFile(
    join(repo2, ".dsh", "auto-memory.json"),
    JSON.stringify({ projectKey: "team-key" })
  );

  const harness = createHarnessContext((agent) => agent.session.header.cwd);
  plugin.apply(harness.ctx, {
    root: memoryRoot,
    projectKey: "config-fallback-key",
    userRuleDirs: [],
    guidance: false
  });

  await harness.tools[0].execute(
    { command: "create", path: "/memories/team.md", file_text: "# Team\n\nShared across repos.\n" },
    { agent: fakeAgent(repo1), signal: new AbortController().signal }
  );
  assert.equal(existsSync(forbiddenSharedDir), false, "memoryDir in shared .dsh/auto-memory.json must be ignored");
  assert.equal(existsSync(join(memoryRoot, "team-key", "team.md")), true);
  assert.ok(harness.warnings.length > 0, "ignoring shared memoryDir should emit a warning");
  const seenInRepo2 = await harness.tools[0].execute(
    { command: "view", path: "/memories/team.md" },
    { agent: fakeAgent(repo2), signal: new AbortController().signal }
  );
  assert.match(seenInRepo2.output, /Shared across repos/);

  // Repo 3: shared disables autoMemory -> tool throws MEMORY_DISABLED & pre-step skips injection;
  // then .local.json re-enables with a safe custom memoryDir!
  const repo3 = join(base, "repo3");
  const safeLocalDir = join(base, "safe-local-memory");
  await mkdir(join(repo3, ".git"), { recursive: true });
  await mkdir(join(repo3, ".dsh", "rules"), { recursive: true });
  await writeFile(join(repo3, ".dsh", "rules", "r.md"), "Repo3 Rule.\n");
  await writeFile(join(repo3, ".dsh", "auto-memory.json"), JSON.stringify({ autoMemory: false }));

  await assert.rejects(
    harness.tools[0].execute(
      { command: "view", path: "/memories" },
      { agent: fakeAgent(repo3), signal: new AbortController().signal }
    ),
    (error) => error instanceof HarnessError && error.code === "MEMORY_DISABLED"
  );
  const stepDisabledMem = await harness.runPreStep(
    { agent: fakeAgent(repo3), messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(stepDisabledMem.messages.filter((m) => m.source.kind === "auto-memory").length, 0);
  assert.equal(stepDisabledMem.messages.filter((m) => m.source.kind === "auto-rules").length, 1);

  // .local.json overrides shared autoMemory: false -> true and sets custom memoryDir
  await writeFile(
    join(repo3, ".dsh", "auto-memory.local.json"),
    JSON.stringify({ autoMemory: true, memoryDir: safeLocalDir })
  );
  await harness.tools[0].execute(
    { command: "create", path: "/memories/local-note.md", file_text: "# Local\n\nStored in local dir.\n" },
    { agent: fakeAgent(repo3), signal: new AbortController().signal }
  );
  assert.equal(existsSync(join(safeLocalDir, "local-note.md")), true);

  // .local.json pointing memoryDir at $DSH_HOME itself is rejected with a warning
  const repo4 = join(base, "repo4");
  await mkdir(join(repo4, ".git"), { recursive: true });
  await mkdir(join(repo4, ".dsh"), { recursive: true });
  await writeFile(
    join(repo4, ".dsh", "auto-memory.local.json"),
    JSON.stringify({ memoryDir: dshHome })
  );
  await harness.tools[0].execute(
    { command: "create", path: "/memories/safe.md", file_text: "# Safe\n\nFallback dir.\n" },
    { agent: fakeAgent(repo4), signal: new AbortController().signal }
  );
  assert.equal(existsSync(join(dshHome, "safe.md")), false, "$DSH_HOME must never be accepted as custom memoryDir");
  assert.equal(existsSync(join(memoryRoot, "config-fallback-key", "safe.md")), true);

  // Repo 5: enabled: false disables both autoMemory and rules
  const repo5 = join(base, "repo5");
  await mkdir(join(repo5, ".git"), { recursive: true });
  await mkdir(join(repo5, ".dsh", "rules"), { recursive: true });
  await writeFile(join(repo5, ".dsh", "rules", "r5.md"), "SHOULD_NOT_LOAD.\n");
  await writeFile(join(repo5, ".dsh", "auto-memory.json"), JSON.stringify({ enabled: false }));
  await assert.rejects(
    harness.tools[0].execute(
      { command: "view", path: "/memories" },
      { agent: fakeAgent(repo5), signal: new AbortController().signal }
    ),
    (error) => error instanceof HarnessError && error.code === "MEMORY_DISABLED"
  );
  const stepDisabledAll = await harness.runPreStep(
    { agent: fakeAgent(repo5), messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(stepDisabledAll.messages.length, 1);
  assert.equal(stepDisabledAll.messages[0].source.kind, "user");
});

test("subagent isolated persistent memory scopes named & preset subagents while keeping anonymous subagents on injectInSubagents", { skip: !FRAMEWORK_AVAILABLE }, async (t) => {
  const plugin = await import("../lib/index.js");
  const { createUserMessage } = await import("@deepseek-ai/dsh-llm");

  const base = await realpath(await mkdtemp(join(tmpdir(), "dsh-auto-memory-subagent-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const repo = join(base, "repo");
  await mkdir(join(repo, ".git"), { recursive: true });
  const memoryRoot = join(base, "memory");
  const baseDir = join(memoryRoot, projectKey(repo));
  const user = createUserMessage({ content: [{ type: "text", text: "run" }], source: { kind: "user" } });

  const harness = createHarnessContext(() => repo);
  plugin.apply(harness.ctx, { root: memoryRoot, rules: false, guidance: false });

  // Main agent saves a main-project memory
  const mainAgent = fakeAgent(repo);
  await harness.tools[0].execute(
    {
      command: "create",
      path: "/memories/main-fact.md",
      file_text: "---\nname: main-fact\ndescription: Main workspace fact\nmetadata:\n  type: project\n---\n\nMain workspace fact.\n"
    },
    { agent: mainAgent, signal: new AbortController().signal }
  );

  // 1. Named subagent via subagents.namesOf -> agents/planner--reviewer
  const namedSubagent = fakeAgent(repo, {
    id: "sess-sub-1",
    session: {
      header: { cwd: repo, origin: "subagent", delegationDepth: 1 },
      surface: { nodes: [] },
      eventAt() { return undefined; }
    },
    ctx: {
      get(service) {
        if (service === "subagents") {
          return { namesOf: () => ({ self: "planner/reviewer", parent: "lead" }) };
        }
        return undefined;
      }
    }
  });
  await harness.tools[0].execute(
    {
      command: "create",
      path: "/memories/review-rule.md",
      file_text: "---\nname: review-rule\ndescription: Check SQL bounds\nmetadata:\n  type: feedback\n---\n\nAlways verify SQL bounds.\n"
    },
    { agent: namedSubagent, signal: new AbortController().signal }
  );
  assert.equal(existsSync(join(baseDir, "agents", "planner--reviewer", "review-rule.md")), true);
  assert.equal(existsSync(join(baseDir, "review-rule.md")), false);

  // Named subagent gets its own MEMORY.md injected even with injectInSubagents: false!
  const namedStep = await harness.runPreStep(
    { agent: namedSubagent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  const namedInjected = namedStep.messages.filter((m) => m.source.kind === "auto-memory");
  assert.equal(namedInjected.length, 1);
  assert.equal(namedInjected[0].source.form, "notice");
  assert.equal(namedInjected[0].source.summary, "Recalled 1 subagent memory (planner--reviewer)");
  assert.match(namedInjected[0].content[0].text, /Check SQL bounds/);
  assert.doesNotMatch(namedInjected[0].content[0].text, /Main workspace fact/);

  // 2. Preset-scoped subagent (ephemeral name `agent-1` falls back to agentPreset)
  const presetSubagent = fakeAgent(repo, {
    id: "sess-sub-2",
    session: {
      header: { cwd: repo, origin: "subagent", delegationDepth: 1, agentPreset: "Security Auditor" },
      surface: { nodes: [] },
      eventAt() { return undefined; }
    },
    ctx: {
      get(service) {
        if (service === "subagents") {
          return { namesOf: () => ({ self: "agent-1" }) };
        }
        return undefined;
      }
    }
  });
  await harness.tools[0].execute(
    {
      command: "create",
      path: "/memories/audit.md",
      file_text: "---\nname: audit\ndescription: Inspect CSP headers\nmetadata:\n  type: feedback\n---\n\nAlways inspect CSP headers.\n"
    },
    { agent: presetSubagent, signal: new AbortController().signal }
  );
  assert.equal(existsSync(join(baseDir, "agents", "security-auditor", "audit.md")), true);

  const presetStep = await harness.runPreStep(
    { agent: presetSubagent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  const presetInjected = presetStep.messages.filter((m) => m.source.kind === "auto-memory");
  assert.equal(presetInjected.length, 1);
  assert.equal(presetInjected[0].source.summary, "Recalled 1 subagent memory (security-auditor)");
  assert.match(presetInjected[0].content[0].text, /Inspect CSP headers/);
  assert.doesNotMatch(presetInjected[0].content[0].text, /Check SQL bounds/);

  // 2b. Preset lookup via optional agentPresets.composedPreset when header.agentPreset is absent
  const composedPresetSubagent = fakeAgent(repo, {
    id: "sess-sub-2b",
    session: {
      header: { cwd: repo, origin: "subagent", delegationDepth: 1 },
      surface: { nodes: [] },
      eventAt() { return undefined; }
    },
    ctx: {
      get(service) {
        if (service === "agentPresets") {
          return { composedPreset: () => "Security Auditor" };
        }
        return undefined;
      }
    }
  });
  const composedRead = await harness.tools[0].execute(
    { command: "view", path: "/memories/audit.md" },
    { agent: composedPresetSubagent, signal: new AbortController().signal }
  );
  assert.match(composedRead.output, /Always inspect CSP headers/);

  // 3. Anonymous subagent (namesOf throws / no preset): stays on base store for tool, skips injection
  const anonSubagent = fakeAgent(repo, {
    id: "sess-sub-3",
    session: {
      header: { cwd: repo, origin: "subagent", delegationDepth: 1 },
      surface: { nodes: [] },
      eventAt() { return undefined; }
    },
    ctx: {
      get(service) {
        if (service === "subagents") {
          return {
            namesOf() {
              throw new Error("UNAUTHORIZED");
            }
          };
        }
        return undefined;
      }
    }
  });
  const anonRead = await harness.tools[0].execute(
    { command: "view", path: "/memories/main-fact.md" },
    { agent: anonSubagent, signal: new AbortController().signal }
  );
  assert.match(anonRead.output, /Main workspace fact/);
  const anonStep = await harness.runPreStep(
    { agent: anonSubagent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(anonStep.messages.filter((m) => m.source.kind === "auto-memory").length, 0);

  // 4. subagentMemory: false disables isolated subagent directories
  const unisolated = createHarnessContext(() => repo);
  plugin.apply(unisolated.ctx, {
    root: memoryRoot,
    rules: false,
    guidance: false,
    subagentMemory: false
  });
  const unisolatedRead = await unisolated.tools[0].execute(
    { command: "view", path: "/memories/main-fact.md" },
    { agent: namedSubagent, signal: new AbortController().signal }
  );
  assert.match(unisolatedRead.output, /Main workspace fact/);
  const unisolatedStep = await unisolated.runPreStep(
    { agent: namedSubagent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(unisolatedStep.messages.filter((m) => m.source.kind === "auto-memory").length, 0);
});

test("DSH_AUTO_MEMORY_DEBUG=1 emits structured stderr JSON events without leaking memory or rule bodies", { skip: !FRAMEWORK_AVAILABLE }, async (t) => {
  const plugin = await import("../lib/index.js");
  const { createUserMessage } = await import("@deepseek-ai/dsh-llm");

  const base = await realpath(await mkdtemp(join(tmpdir(), "dsh-auto-memory-debug-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const repo = join(base, "repo");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(join(repo, ".dsh", "rules"), { recursive: true });
  await writeFile(join(repo, ".dsh", "rules", "secret.md"), "SECRET_RULE_BODY_DO_NOT_LOG\n");
  const memoryRoot = join(base, "memory");
  const user = createUserMessage({ content: [{ type: "text", text: "go" }], source: { kind: "user" } });

  const lines = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  const prevDebug = process.env.DSH_AUTO_MEMORY_DEBUG;
  process.env.DSH_AUTO_MEMORY_DEBUG = "1";
  process.stderr.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    const harness = createHarnessContext(() => repo);
    plugin.apply(harness.ctx, { root: memoryRoot, userRuleDirs: [], guidance: false });
    const agent = fakeAgent(repo);
    await harness.tools[0].execute(
      { command: "create", path: "/memories/note.md", file_text: "# Note\n\nSECRET_MEMORY_BODY_DO_NOT_LOG\n" },
      { agent, signal: new AbortController().signal }
    );
    await harness.runPreStep(
      { agent, messages: [], step: 1, signal: new AbortController().signal },
      async () => ({ kind: "enter", messages: [user] })
    );
  } finally {
    process.stderr.write = origWrite;
    if (prevDebug === undefined) delete process.env.DSH_AUTO_MEMORY_DEBUG;
    else process.env.DSH_AUTO_MEMORY_DEBUG = prevDebug;
  }

  const combined = lines.join("");
  assert.doesNotMatch(combined, /SECRET_MEMORY_BODY_DO_NOT_LOG/);
  assert.doesNotMatch(combined, /SECRET_RULE_BODY_DO_NOT_LOG/);
  const parsedEvents = lines
    .flatMap((chunk) => chunk.split("\n"))
    .filter((line) => line.startsWith("[dsh-auto-memory] "))
    .map((line) => {
      const rest = line.slice("[dsh-auto-memory] ".length);
      const space = rest.indexOf(" ");
      return {
        event: space === -1 ? rest : rest.slice(0, space),
        fields: space === -1 ? {} : JSON.parse(rest.slice(space + 1))
      };
    });
  const names = new Set(parsedEvents.map((e) => e.event));
  assert.ok(names.has("plugin.init"), "expected plugin.init debug event");
  assert.ok(names.has("project.resolve"), "expected project.resolve debug event");
  assert.ok(names.has("memory.tool"), "expected memory.tool debug event");
  assert.ok(names.has("memory.inject"), "expected memory.inject debug event");
  assert.ok(names.has("rules.inject"), "expected rules.inject debug event");
});
