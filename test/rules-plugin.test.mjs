import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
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

test("rules: DSH-only defaults, unconditional, path-scoped, post-tool step, compaction reset, and post-filter budget", { skip: !FRAMEWORK_AVAILABLE }, async (t) => {
  const plugin = await import("../lib/index.js");
  const { createUserMessage } = await import("@deepseek-ai/dsh-llm");

  const base = await realpath(await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-plugin-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const dshHome = join(base, "dsh-home");
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
  });

  const project = join(base, "repo");
  const cwd = project;
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(join(project, "src"), { recursive: true });
  await mkdir(join(project, ".dsh", "rules"), { recursive: true });
  // Legacy .claude/rules directory must be ignored under default DSH-only config.
  await mkdir(join(project, ".claude", "rules"), { recursive: true });
  await writeFile(join(project, ".claude", "rules", "legacy.md"), "# Legacy\n\nMUST_NOT_LOAD_CLAUDE_RULE.\n");

  const userRules = join(dshHome, "rules");
  await mkdir(userRules, { recursive: true });
  await writeFile(join(userRules, "global.md"), "# Global\n\nAlways apply this user rule.\n");
  await writeFile(join(project, ".dsh", "rules", "always.md"), "# Always\n\nProject unconditional rule.\n");
  const pathRule = join(project, ".dsh", "rules", "ts.md");
  await writeFile(
    pathRule,
    '---\npaths:\n  - "src/**/*.ts"\n---\n# TypeScript\n\nUse strict types.\n'
  );
  const memoryRoot = join(base, "memory");
  const memoryDir = join(memoryRoot, projectKey(project));
  await mkdir(memoryDir, { recursive: true });
  await writeFile(join(memoryDir, "MEMORY.md"), "# Project memory\n\n- [Notes](notes.md) — test note.\n");
  await writeFile(join(memoryDir, "notes.md"), "# Notes\n");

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
      section() {},
      getSectionOrder() {
        return 2400;
      }
    },
    tools: { register() {} },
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

  // Mount with default userRuleDirs (["rules"] -> $DSH_HOME/rules) and projectRuleDirs ([".dsh/rules"]).
  plugin.apply(ctx, { root: memoryRoot });

  const agent = fakeAgent(cwd);
  const user = createUserMessage({ content: [{ type: "text", text: "hello" }], source: { kind: "user" } });

  const first = await runPreStep(
    { agent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(first.messages.filter((message) => message.source.kind === "auto-memory").length, 1);
  const firstRules = first.messages.filter((message) => message.source.kind === "auto-rules");
  assert.equal(firstRules.length, 1);
  assert.equal(firstRules[0].source.form, "notice");
  assert.equal(firstRules[0].source.summary, "Loaded 2 rules (1 user, 1 project)");
  assert.match(firstRules[0].content[0].text, /Always apply this user rule/);
  assert.match(firstRules[0].content[0].text, /Project unconditional rule/);
  assert.doesNotMatch(firstRules[0].content[0].text, /Use strict types/);
  assert.doesNotMatch(firstRules[0].content[0].text, /MUST_NOT_LOAD_CLAUDE_RULE/);
  assert.equal(firstRules[0].source.rules.length, 2);
  assert.equal(
    firstRules[0].source.rules.every((rule) => !/\.claude/i.test(rule.path)),
    true,
    "default config must not load any rules from .claude/rules or ~/.claude/rules"
  );

  const second = await runPreStep(
    { agent, messages: first.messages, step: 2, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [...first.messages, user] })
  );
  assert.equal(second.messages.filter((message) => message.source.kind === "auto-rules").length, 1);

  const toolResultHandlers = handlers.get("tools/result") ?? [];
  assert.equal(toolResultHandlers.length, 1);
  for (const handler of toolResultHandlers) {
    handler(
      { name: "read", arguments: { file_path: "src/a.ts" }, agent, signal: new AbortController().signal },
      { isError: false }
    );
  }

  const third = await runPreStep(
    { agent, messages: second.messages, step: 3, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [...second.messages, user] })
  );
  const thirdRules = third.messages.filter((message) => message.source.kind === "auto-rules");
  assert.equal(thirdRules.length, 2);
  assert.match(thirdRules[1].content[0].text, /Use strict types/);
  assert.equal(thirdRules[1].source.rules.length, 1);

  const fourth = await runPreStep(
    { agent, messages: third.messages, step: 4, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [...third.messages, user] })
  );
  assert.equal(fourth.messages.filter((message) => message.source.kind === "auto-rules").length, 2);

  await writeFile(
    pathRule,
    '---\npaths:\n  - "src/**/*.ts"\n---\n# TypeScript\n\nUse strict types and no any.\n'
  );
  const fifth = await runPreStep(
    { agent, messages: fourth.messages, step: 5, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [...fourth.messages, user] })
  );
  const fifthRules = fifth.messages.filter((message) => message.source.kind === "auto-rules");
  assert.equal(fifthRules.length, 3);
  assert.match(fifthRules[2].content[0].text, /no any/);

  const subagent = fakeAgent(cwd, {
    session: {
      header: { cwd, delegationDepth: 1, origin: "subagent" },
      surface: { nodes: [] },
      eventAt() {
        return undefined;
      }
    }
  });
  const skipped = await runPreStep(
    { agent: subagent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(skipped.messages.filter((message) => message.source.kind === "auto-rules").length, 0);

  // write/edit trigger path-scoped rules; errored and non-file tools do not.
  await writeFile(
    join(project, ".dsh", "rules", "docs.md"),
    '---\npaths:\n  - "docs/**/*.md"\n---\n# Docs\n\nKeep docs crisp.\n'
  );
  const triggerAgent = fakeAgent(cwd);
  const baseStep = await runPreStep(
    { agent: triggerAgent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  for (const handler of toolResultHandlers) {
    handler(
      { name: "bash", arguments: { file_path: "docs/a.md" }, agent: triggerAgent, signal: new AbortController().signal },
      { isError: false }
    );
    handler(
      { name: "write", arguments: { file_path: "docs/a.md" }, agent: triggerAgent, signal: new AbortController().signal },
      { isError: true }
    );
  }
  const notTriggered = await runPreStep(
    { agent: triggerAgent, messages: baseStep.messages, step: 2, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [...baseStep.messages, user] })
  );
  assert.equal(notTriggered.messages.filter((message) => message.source.kind === "auto-rules").length, 1);

  for (const handler of toolResultHandlers) {
    handler(
      { name: "edit", arguments: { file_path: "docs/a.md" }, agent: triggerAgent, signal: new AbortController().signal },
      { isError: false }
    );
  }
  const triggered = await runPreStep(
    { agent: triggerAgent, messages: notTriggered.messages, step: 3, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [...notTriggered.messages, user] })
  );
  const triggeredRules = triggered.messages.filter((message) => message.source.kind === "auto-rules");
  assert.equal(triggeredRules.length, 2);
  assert.match(triggeredRules[1].content[0].text, /Keep docs crisp/);

  // Compaction resets touched paths on the SAME session: unconditional rules re-inject,
  // while path-scoped rules wait until files are touched again.
  const surfaceLog = [];
  const compactAgent = fakeAgent(cwd, {
    session: {
      header: { cwd, delegationDepth: 0 },
      surface: { nodes: [], replaceGeneration: 0 },
      eventAt(seq) {
        const data = surfaceLog[seq];
        return data ? { type: "user/message", data } : undefined;
      }
    }
  });
  const pushSurface = (msgs) => {
    for (const msg of msgs) {
      compactAgent.session.surface.nodes.push(surfaceLog.length);
      surfaceLog.push(msg);
    }
  };
  const c1 = await runPreStep(
    { agent: compactAgent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  pushSurface(c1.messages);

  for (const handler of toolResultHandlers) {
    handler(
      { name: "read", arguments: { file_path: "src/b.ts" }, agent: compactAgent, signal: new AbortController().signal },
      { isError: false }
    );
  }
  // Immediate post-tool continuation step injects ts.md right away.
  const c2 = await runPreStep(
    { agent: compactAgent, messages: [], step: 2, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [] })
  );
  const c2Rules = c2.messages.filter((message) => message.source.kind === "auto-rules");
  assert.equal(c2Rules.length, 1);
  assert.match(c2Rules[0].content[0].text, /no any/);
  pushSurface(c2.messages);

  // Simulate compaction replacing surface nodes with a single summary node.
  const summaryIdx = surfaceLog.length;
  surfaceLog.push(createUserMessage({ content: [{ type: "text", text: "summary" }], source: { kind: "user" } }));
  compactAgent.session.surface.nodes = [summaryIdx];
  compactAgent.session.surface.replaceGeneration = 1;

  const c3 = await runPreStep(
    { agent: compactAgent, messages: [], step: 3, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  const c3Rules = c3.messages.filter((message) => message.source.kind === "auto-rules");
  assert.equal(c3Rules.length, 1);
  assert.match(c3Rules[0].content[0].text, /Always apply this user rule/);
  assert.match(c3Rules[0].content[0].text, /Project unconditional rule/);
  assert.doesNotMatch(
    c3Rules[0].content[0].text,
    /no any/,
    "compaction must reset touched paths so path-scoped rules reload on demand"
  );
  pushSurface(c3.messages);

  // Re-touching a matching file after compaction re-injects the path-scoped rule immediately.
  for (const handler of toolResultHandlers) {
    handler(
      { name: "read", arguments: { file_path: "src/c.ts" }, agent: compactAgent, signal: new AbortController().signal },
      { isError: false }
    );
  }
  const c4 = await runPreStep(
    { agent: compactAgent, messages: [], step: 4, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [] })
  );
  const c4Rules = c4.messages.filter((message) => message.source.kind === "auto-rules");
  assert.equal(c4Rules.length, 1);
  assert.match(c4Rules[0].content[0].text, /no any/);

  // Post-filter maxRules budget: unmatched path-scoped rules must not crowd out unconditional rules.
  const budgetProject = join(base, "budget-repo");
  await mkdir(join(budgetProject, ".git"), { recursive: true });
  await mkdir(join(budgetProject, ".dsh", "rules"), { recursive: true });
  for (let i = 1; i <= 5; i += 1) {
    await writeFile(
      join(budgetProject, ".dsh", "rules", `aaa-unmatched-${i}.md`),
      '---\npaths:\n  - "never-touched/**/*.rs"\n---\nUnmatched rule.\n'
    );
  }
  await writeFile(join(budgetProject, ".dsh", "rules", "zzz-keep-1.md"), "Unconditional one.\n");
  await writeFile(join(budgetProject, ".dsh", "rules", "zzz-keep-2.md"), "Unconditional two.\n");

  const budgetHandlers = new Map();
  const budgetCtx = {
    systemPrompt: { section() {}, getSectionOrder() { return 2400; } },
    tools: { register() {} },
    on(event, listener) {
      const chain = budgetHandlers.get(event) ?? [];
      chain.push(listener);
      budgetHandlers.set(event, chain);
    },
    workingDirectory: { async ensure() { return budgetProject; } },
    logger: { warn() {} }
  };
  plugin.apply(budgetCtx, {
    root: join(base, "budget-memory"),
    inject: false,
    guidance: false,
    userRuleDirs: [],
    maxRules: 2
  });
  const budgetAgent = fakeAgent(budgetProject);
  const budgetPreSteps = budgetHandlers.get("agent/pre-step") ?? [];
  assert.equal(budgetPreSteps.length, 1, "inject: false must not register memory pre-step handler");
  const budgetStep = await budgetPreSteps[0](
    { agent: budgetAgent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  const budgetRules = budgetStep.messages.filter((message) => message.source.kind === "auto-rules");
  assert.equal(budgetRules.length, 1);
  assert.equal(budgetRules[0].source.form, "notice");
  assert.equal(budgetRules[0].source.summary, "Loaded 2 rules");
  assert.equal(budgetRules[0].source.rules.length, 2);
  assert.match(budgetRules[0].content[0].text, /Unconditional one/);
  assert.match(budgetRules[0].content[0].text, /Unconditional two/);
});

test("rules end-to-end: .dsh/rules.local, ruleExcludes, nestedRules, @import, HTML comment stripping, and bash/pwsh/apply_patch triggers", { skip: !FRAMEWORK_AVAILABLE }, async (t) => {
  const plugin = await import("../lib/index.js");
  const { createUserMessage } = await import("@deepseek-ai/dsh-llm");

  const base = await realpath(await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-e2e-")));
  t.after(() => rm(base, { recursive: true, force: true }));

  const project = join(base, "repo");
  await mkdir(join(project, ".git"), { recursive: true });
  await mkdir(join(project, ".dsh", "rules"), { recursive: true });
  await mkdir(join(project, ".dsh", "rules.local"), { recursive: true });
  await mkdir(join(project, "docs"), { recursive: true });
  await mkdir(join(project, "packages", "api", ".dsh", "rules"), { recursive: true });
  await mkdir(join(project, "packages", "web", ".dsh", "rules.local"), { recursive: true });

  await writeFile(join(project, "docs", "shared-import.md"), "<!-- import comment -->\nIMPORTED_SHARED_CONVENTION.\n");
  await writeFile(
    join(project, ".dsh", "rules", "root-with-import.md"),
    "<!-- root comment -->\nRoot rule.\n@../../docs/shared-import.md\n"
  );
  await writeFile(
    join(project, ".dsh", "rules.local", "local-override.md"),
    "LOCAL_GITIGNORED_RULE.\n"
  );
  await writeFile(
    join(project, ".dsh", "rules", "exclude-from-config.md"),
    "EXCLUDED_BY_CONFIG.\n"
  );
  await writeFile(
    join(project, ".dsh", "rules", "exclude-from-project.md"),
    "EXCLUDED_BY_PROJECT_SETTINGS.\n"
  );
  await writeFile(
    join(project, "packages", "api", ".dsh", "rules", "api.md"),
    "NESTED_API_RULE.\n"
  );
  await writeFile(
    join(project, "packages", "web", ".dsh", "rules.local", "web.md"),
    '---\npaths:\n  - "src/**/*.tsx"\n---\nNESTED_WEB_LOCAL_RULE.\n'
  );
  await writeFile(
    join(project, ".dsh", "auto-memory.json"),
    JSON.stringify({ ruleExcludes: ["**/exclude-from-project.md"] })
  );

  const makeCtx = () => {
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
      systemPrompt: { section() {}, getSectionOrder() { return 2400; } },
      tools: { register() {} },
      on(event, handler) {
        const chain = handlers.get(event) ?? [];
        chain.push(handler);
        handlers.set(event, chain);
      },
      workingDirectory: { async ensure() { return project; } },
      logger: { warn() {} }
    };
    return { ctx, handlers, runPreStep };
  };

  const user = createUserMessage({ content: [{ type: "text", text: "go" }], source: { kind: "user" } });
  const { ctx, handlers, runPreStep } = makeCtx();
  plugin.apply(ctx, {
    root: join(base, "memory"),
    inject: false,
    guidance: false,
    userRuleDirs: [],
    ruleExcludes: ["**/exclude-from-config.md"]
  });

  const surfaceLog = [];
  const agent = fakeAgent(project, {
    session: {
      header: { cwd: project, delegationDepth: 0 },
      surface: { nodes: [] },
      eventAt(seq) {
        return surfaceLog[seq] ? { type: "user/message", data: surfaceLog[seq] } : undefined;
      }
    }
  });
  const commit = (msgs) => {
    for (const msg of msgs) {
      agent.session.surface.nodes.push(surfaceLog.length);
      surfaceLog.push(msg);
    }
  };

  // Step 1: loads root-with-import (expanded & comments stripped) + .dsh/rules.local; skips both excluded rules & nested rules
  const s1 = await runPreStep(
    { agent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  const r1 = s1.messages.filter((m) => m.source.kind === "auto-rules");
  assert.equal(r1.length, 1);
  assert.equal(r1[0].source.form, "notice");
  assert.equal(r1[0].source.summary, "Loaded 2 rules");
  assert.match(r1[0].content[0].text, /Root rule/);
  assert.match(r1[0].content[0].text, /IMPORTED_SHARED_CONVENTION/);
  assert.match(r1[0].content[0].text, /LOCAL_GITIGNORED_RULE/);
  assert.doesNotMatch(r1[0].content[0].text, /root comment/);
  assert.doesNotMatch(r1[0].content[0].text, /import comment/);
  assert.doesNotMatch(r1[0].content[0].text, /EXCLUDED_BY_CONFIG/);
  assert.doesNotMatch(r1[0].content[0].text, /EXCLUDED_BY_PROJECT_SETTINGS/);
  assert.doesNotMatch(r1[0].content[0].text, /NESTED_API_RULE/);
  assert.doesNotMatch(r1[0].content[0].text, /NESTED_WEB_LOCAL_RULE/);
  commit(s1.messages);

  const toolHandlers = handlers.get("tools/result") ?? [];
  // Non-zero bash exit must NOT trigger nested API rule
  for (const h of toolHandlers) {
    h(
      { name: "bash", arguments: { command: "cat packages/api/server.ts" }, agent, signal: new AbortController().signal },
      { isError: false, value: { exitCode: 1, cwd: project } }
    );
  }
  const s2 = await runPreStep(
    { agent, messages: [], step: 2, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [] })
  );
  assert.equal(s2.messages.filter((m) => m.source.kind === "auto-rules").length, 0);

  // Successful read-only bash command with cd triggers nested API rule immediately!
  for (const h of toolHandlers) {
    h(
      { name: "bash", arguments: { command: "cd packages/api && head -n 5 server.ts" }, agent, signal: new AbortController().signal },
      { isError: false, value: { exitCode: 0, cwd: project } }
    );
  }
  const s3 = await runPreStep(
    { agent, messages: [], step: 3, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [] })
  );
  const r3 = s3.messages.filter((m) => m.source.kind === "auto-rules");
  assert.equal(r3.length, 1);
  assert.equal(r3[0].source.summary, "Loaded 1 rule");
  assert.match(r3[0].content[0].text, /NESTED_API_RULE/);
  commit(s3.messages);

  // apply_patch triggers nested .dsh/rules.local path-scoped rule
  for (const h of toolHandlers) {
    h(
      {
        name: "apply_patch",
        arguments: { input: "*** Begin Patch\n*** Update File: packages/web/src/App.tsx\n*** End Patch\n" },
        agent,
        signal: new AbortController().signal
      },
      { isError: false, value: {} }
    );
  }
  const s4 = await runPreStep(
    { agent, messages: [], step: 4, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [] })
  );
  const r4 = s4.messages.filter((m) => m.source.kind === "auto-rules");
  assert.equal(r4.length, 1);
  assert.match(r4[0].content[0].text, /NESTED_WEB_LOCAL_RULE/);

  // nestedRules: false & ruleImports: false disable both behaviors
  const off = makeCtx();
  plugin.apply(off.ctx, {
    root: join(base, "memory-off"),
    inject: false,
    guidance: false,
    userRuleDirs: [],
    nestedRules: false,
    ruleImports: false,
    ruleExcludes: ["**/exclude-from-config.md"]
  });
  const offAgent = fakeAgent(project);
  for (const h of off.handlers.get("tools/result") ?? []) {
    h(
      { name: "read", arguments: { file_path: "packages/api/server.ts" }, agent: offAgent, signal: new AbortController().signal },
      { isError: false }
    );
  }
  const offStep = await off.runPreStep(
    { agent: offAgent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [user] })
  );
  const offRules = offStep.messages.filter((m) => m.source.kind === "auto-rules");
  assert.equal(offRules.length, 1);
  assert.doesNotMatch(offRules[0].content[0].text, /IMPORTED_SHARED_CONVENTION/);
  assert.match(offRules[0].content[0].text, /@\.\.\/\.\.\/docs\/shared-import\.md/);
  assert.doesNotMatch(offRules[0].content[0].text, /NESTED_API_RULE/);
});
