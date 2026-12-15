import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Same availability rule as the other wiring tests; lib/inject.js imports
// @deepseek-ai/dsh-llm, so these skip when no framework peers are present.
const APP_NODE_MODULES = process.env.DSH_APP_NODE_MODULES || undefined;
const LOCAL_FRAMEWORK = new URL("../node_modules/@deepseek-ai/dsh-llm", import.meta.url);
const FRAMEWORK_AVAILABLE = APP_NODE_MODULES
  ? existsSync(join(APP_NODE_MODULES, "@deepseek-ai/dsh-llm"))
  : existsSync(LOCAL_FRAMEWORK);
const skip = !FRAMEWORK_AVAILABLE;

const load = async () => ({
  ...(await import("../lib/config.js")),
  ...(await import("../lib/inject.js")),
  ...(await import("../lib/rules-inject.js")),
  ...(await import("@deepseek-ai/dsh-llm"))
});

// Regression guards for sessions that do not carry every optional field, plus
// targeted unit tests for step timing, digest ordering, abort handling, and
// cross-step rule budgets.

function agentWith({ header, surfaceMessages = [], nextStep, cwd } = {}) {
  const events = surfaceMessages.map((data) => ({ type: "user/message", data }));
  const session = {
    surface: { nodes: events.map((_, index) => index) },
    eventAt(seq) {
      return events[seq];
    }
  };
  if (header !== undefined) session.header = header;
  const agent = {
    session,
    inbox: {
      nextStep: nextStep ?? [{ id: "queued-without-source", role: "user", content: [] }],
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
    }
  };
  if (cwd !== undefined) agent.cwd = cwd;
  return agent;
}

const sourceless = { id: "legacy", role: "user", content: [{ type: "text", text: "old" }] };

function recordingLogger() {
  const warnings = [];
  return { warnings, logger: { warn: (...args) => warnings.push(args) } };
}

function payload(agent, overrides = {}) {
  return {
    agent,
    messages: [],
    step: 1,
    signal: new AbortController().signal,
    ...overrides
  };
}

const enter = async () => ({ kind: "enter", messages: [] });

test("isSubagent checks origin, delegationDepth, and runtime subagentDepth without misclassifying parentSession or side/rewind", { skip }, async () => {
  const { isSubagent, isSubagentAgent } = await load();
  assert.equal(isSubagentAgent, isSubagent);
  assert.equal(isSubagent(agentWith()), false);
  assert.equal(isSubagent(agentWith({ header: null })), false);
  assert.equal(isSubagent(agentWith({ header: { parentSession: "parent-123" } })), false);
  assert.equal(isSubagent(agentWith({ header: { origin: "side" } })), false);
  assert.equal(isSubagent(agentWith({ header: { origin: "rewind" } })), false);
  assert.equal(isSubagent(agentWith({ header: { origin: "subagent" } })), true);
  assert.equal(isSubagent(agentWith({ header: { delegationDepth: 1 } })), true);
  const runtimeSub = Object.assign(agentWith({ header: { delegationDepth: 0 } }), {
    options: { subagentDepth: 1 }
  });
  assert.equal(isSubagent(runtimeSub), true);
});

test("memory injection tolerates a missing header and messages without a source", { skip }, async (t) => {
  const { resolveConfig, createPreStepHandler } = await load();
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-guards-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const config = resolveConfig({ root: join(base, "memory"), rules: false });
  const store = {
    async index() {
      return { exists: true, content: "# Memory\n\n- [Testing](testing.md) — use node --test.\n", truncated: false };
    }
  };
  const { warnings, logger } = recordingLogger();
  const handler = createPreStepHandler({
    projectFor: async () => ({ key: "k", dirLabel: "/memories", store, cwd: base, projectRoot: base, ruleRoot: base }),
    config,
    logger
  });

  const agent = agentWith({ surfaceMessages: [sourceless] });
  const decision = await handler(payload(agent), enter);

  assert.deepEqual(warnings, []);
  assert.equal(decision.kind, "enter");
  // Step 1 with no claimed messages defers the snapshot to the inbox.
  assert.ok(agent.inbox.nextStep.some((message) => message.source?.kind === "auto-memory"));
});

test("memory injection injects immediately on post-tool continuation steps and clears stale inbox entries", { skip }, async (t) => {
  const { resolveConfig, createPreStepHandler, createUserMessage } = await load();
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-post-tool-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const config = resolveConfig({ root: join(base, "memory"), rules: false });
  const store = {
    async index() {
      return { exists: true, content: "# Memory\n\n- [Rule](rule.md) — fresh entry.\n", truncated: false };
    }
  };
  const handler = createPreStepHandler({
    projectFor: async () => ({ key: "k", dirLabel: "/memories", store, cwd: base, projectRoot: base, ruleRoot: base }),
    config
  });

  const staleQueued = createUserMessage({
    content: [{ type: "text", text: "stale" }],
    source: { kind: "auto-memory", projectKey: "k", digest: "old-digest", baseline: true }
  });
  const agent = agentWith({ nextStep: [staleQueued] });

  // Post-tool continuation: step > 1, messages: [], decision.messages: []
  const continuation = await handler(payload(agent, { step: 2, messages: [] }), enter);
  assert.equal(continuation.kind, "enter");
  assert.equal(continuation.messages.length, 1);
  assert.equal(continuation.messages[0].source.kind, "auto-memory");
  assert.match(continuation.messages[0].content[0].text, /fresh entry/);
  assert.equal(agent.inbox.nextStep.length, 0);

  // Empty decision when claimed messages were stripped (step > 1, messages.length > 0) still defers to inbox.
  const user = createUserMessage({ content: [{ type: "text", text: "hi" }], source: { kind: "user" } });
  const strippedAgent = agentWith({ nextStep: [] });
  const deferred = await handler(payload(strippedAgent, { step: 2, messages: [user] }), enter);
  assert.equal(deferred.messages.length, 0);
  assert.equal(strippedAgent.inbox.nextStep.length, 1);
  assert.equal(strippedAgent.inbox.nextStep[0].source.kind, "auto-memory");
});

test("memory injection handles A -> B -> A reversions and cleared-index override snapshots", { skip }, async (t) => {
  const { resolveConfig, createPreStepHandler, createUserMessage } = await load();
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-reversion-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const config = resolveConfig({ root: join(base, "memory"), rules: false });

  let snapshot = { exists: true, content: "# Memory\n\n- [A](a.md) — state A.\n", truncated: false };
  const store = {
    async index() {
      return snapshot;
    }
  };
  const handler = createPreStepHandler({
    projectFor: async () => ({ key: "k", dirLabel: "~/.dsh/auto-memory/--k--", store, cwd: base, projectRoot: base, ruleRoot: base }),
    config
  });

  const user = createUserMessage({ content: [{ type: "text", text: "turn" }], source: { kind: "user" } });
  const surfaceMessages = [];
  const agent = agentWith({ nextStep: [] });
  agent.session = {
    surface: { nodes: [] },
    eventAt(seq) {
      const data = surfaceMessages[seq];
      return data ? { type: "user/message", data } : undefined;
    }
  };
  const commit = (msgs) => {
    for (const msg of msgs) {
      agent.session.surface.nodes.push(surfaceMessages.length);
      surfaceMessages.push(msg);
    }
  };

  // Step 1: inject A
  const s1 = await handler(payload(agent, { step: 1 }), async () => ({ kind: "enter", messages: [user] }));
  const msgA1 = s1.messages.find((m) => m.source?.kind === "auto-memory");
  assert.ok(msgA1);
  commit(s1.messages);

  // Step 2: change to B -> inject B
  snapshot = { exists: true, content: "# Memory\n\n- [B](b.md) — state B.\n", truncated: false };
  const s2 = await handler(payload(agent, { step: 2 }), async () => ({ kind: "enter", messages: [user] }));
  const msgB = s2.messages.find((m) => m.source?.kind === "auto-memory");
  assert.ok(msgB);
  assert.notEqual(msgB.source.digest, msgA1.source.digest);
  commit(s2.messages);

  // Step 3: revert to A -> MUST re-inject A even though A appeared earlier in surface!
  snapshot = { exists: true, content: "# Memory\n\n- [A](a.md) — state A.\n", truncated: false };
  const s3 = await handler(payload(agent, { step: 3 }), async () => ({ kind: "enter", messages: [user] }));
  const msgA2 = s3.messages.find((m) => m.source?.kind === "auto-memory");
  assert.ok(msgA2, "reversion A -> B -> A must re-inject A to supersede B");
  assert.equal(msgA2.source.digest, msgA1.source.digest);
  commit(s3.messages);

  // Step 4: unchanged A -> skip
  const s4 = await handler(payload(agent, { step: 4 }), async () => ({ kind: "enter", messages: [user] }));
  assert.equal(s4.messages.filter((m) => m.source?.kind === "auto-memory").length, 0);

  // Step 5: index emptied -> inject cleared-index override snapshot
  snapshot = { exists: true, content: "# Memory\n\n<!-- empty -->\n", truncated: false };
  const s5 = await handler(payload(agent, { step: 5 }), async () => ({ kind: "enter", messages: [user] }));
  const cleared = s5.messages.find((m) => m.source?.kind === "auto-memory");
  assert.ok(cleared, "emptying an injected index must emit a cleared-index override snapshot");
  assert.equal(cleared.source.form, "notice");
  assert.equal(cleared.source.summary, "Cleared memory index");
  assert.match(cleared.content[0].text, /cleared/i);
  assert.match(cleared.content[0].text, /\(empty index\)/);
  assert.notEqual(cleared.source.digest, msgA1.source.digest);
  commit(s5.messages);

  // Step 6: still empty (deleted) -> do not duplicate cleared snapshot
  snapshot = { exists: false };
  const s6 = await handler(payload(agent, { step: 6 }), async () => ({ kind: "enter", messages: [user] }));
  assert.equal(s6.messages.filter((m) => m.source?.kind === "auto-memory").length, 0);

  // Step 7: memory re-populated -> inject again
  snapshot = { exists: true, content: "# Memory\n\n- [C](c.md) — state C.\n", truncated: false };
  const s7 = await handler(payload(agent, { step: 7 }), async () => ({ kind: "enter", messages: [user] }));
  const msgC = s7.messages.find((m) => m.source?.kind === "auto-memory");
  assert.ok(msgC);
  assert.match(msgC.content[0].text, /state C/);
});

test("memory injection forwards AbortSignal to store.index and avoids inbox mutation when aborted", { skip }, async (t) => {
  const { resolveConfig, createPreStepHandler } = await load();
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-abort-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const config = resolveConfig({ root: join(base, "memory"), rules: false });
  const controller = new AbortController();
  let seenSignal;
  const store = {
    async index(signal) {
      seenSignal = signal;
      controller.abort();
      return { exists: true, content: "# Memory\n\n- [A](a.md) — A.\n", truncated: false };
    }
  };
  const handler = createPreStepHandler({
    projectFor: async () => ({ key: "k", dirLabel: "/memories", store, cwd: base, projectRoot: base, ruleRoot: base }),
    config
  });

  const agent = agentWith({ nextStep: [] });
  const decision = await handler(payload(agent, { step: 1, signal: controller.signal }), enter);
  assert.equal(seenSignal, controller.signal);
  assert.equal(decision.messages.length, 0);
  assert.equal(agent.inbox.nextStep.length, 0);
});

test("rule injection tolerates missing header, null session, malformed toolResult, and sourceless messages", { skip }, async (t) => {
  const { resolveConfig, createRulesFeature } = await load();
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-guards-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const userRules = join(base, "user-rules");
  await mkdir(userRules, { recursive: true });
  await writeFile(join(userRules, "style.md"), "Prefer small commits.\n");
  const config = resolveConfig({
    root: join(base, "memory"),
    inject: false,
    userRuleDirs: [userRules],
    projectRuleDirs: []
  });
  const { warnings, logger } = recordingLogger();
  const { preStep, toolResult } = createRulesFeature({
    projectFor: async () => ({ key: "k", dirLabel: "/memories", store: {}, cwd: base, projectRoot: base, ruleRoot: base }),
    config,
    logger
  });
  const agent = agentWith({ surfaceMessages: [sourceless] });

  assert.doesNotThrow(() =>
    toolResult({ name: "read", agent, arguments: { file_path: join(base, "a.md") } }, { isError: false })
  );
  // Null / missing session and malformed payloads must never throw.
  assert.doesNotThrow(() =>
    toolResult({ name: "read", agent: { session: null }, arguments: { file_path: "a.md" } }, { isError: false })
  );
  assert.doesNotThrow(() =>
    toolResult({ name: "read", agent: {}, arguments: { file_path: "a.md" } }, { isError: false })
  );
  assert.doesNotThrow(() => toolResult(undefined, undefined));

  const decision = await preStep(payload(agent), enter);
  assert.deepEqual(warnings, []);
  assert.equal(decision.kind, "enter");
  assert.ok(agent.inbox.nextStep.some((message) => message.source?.kind === "auto-rules"));
});

test("rule injection scans digests chronologically, injects immediately post-tool, resolves cwd/tilde paths, caps touched FIFO, and enforces cross-step budget", { skip }, async (t) => {
  const { resolveConfig, createRulesFeature, createUserMessage } = await load();
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-rules-edge-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  // 1. Chronological visibleRuleDigests: decision.messages newer digest overrides older surface digest.
  const rulesDir = join(base, "rules-order");
  await mkdir(rulesDir, { recursive: true });
  const ruleFile = join(rulesDir, "r.md");
  await writeFile(ruleFile, "Version two body.\n");
  const orderConfig = resolveConfig({
    root: join(base, "mem1"),
    inject: false,
    userRuleDirs: [rulesDir],
    projectRuleDirs: []
  });
  const orderFeature = createRulesFeature({
    projectFor: async () => ({ key: "k", dirLabel: "/memories", store: {}, cwd: base, projectRoot: base, ruleRoot: base }),
    config: orderConfig
  });

  // First obtain the real key & digest for Version two.
  const probeAgent = agentWith({ nextStep: [] });
  const probe = await orderFeature.preStep(payload(probeAgent, { step: 2 }), enter);
  assert.equal(probe.messages.length, 1);
  const v2RuleRef = probe.messages[0].source.rules[0];
  const oldSurfaceMsg = createUserMessage({
    content: [{ type: "text", text: "v1" }],
    source: {
      kind: "auto-rules",
      form: "instructions",
      digest: "old-batch",
      rules: [{ ...v2RuleRef, digest: "old-digest-v1" }]
    }
  });
  const newerDecisionMsg = probe.messages[0];
  const orderAgent = agentWith({ surfaceMessages: [oldSurfaceMsg], nextStep: [] });
  const deduped = await orderFeature.preStep(
    payload(orderAgent, { step: 2 }),
    async () => ({ kind: "enter", messages: [newerDecisionMsg] })
  );
  assert.equal(
    deduped.messages.filter((m) => m.source?.kind === "auto-rules").length,
    1,
    "newer decision.messages digest must not be overwritten by older surface digest"
  );

  // 2. Post-tool immediate injection + cwd snapshot + FIFO 500 cap + abort safety.
  const proj = join(base, "proj");
  const subA = join(proj, "src");
  const subB = join(proj, "other");
  await mkdir(join(proj, ".dsh", "rules"), { recursive: true });
  await mkdir(subA, { recursive: true });
  await mkdir(subB, { recursive: true });
  await writeFile(
    join(proj, ".dsh", "rules", "src.md"),
    '---\npaths:\n  - "src/**/*.ts"\n---\nUse strict TS.\n'
  );
  await writeFile(
    join(proj, ".dsh", "rules", "early.md"),
    '---\npaths:\n  - "fifo/file-0.txt"\n---\nEarly file rule.\n'
  );
  await writeFile(
    join(proj, ".dsh", "rules", "late.md"),
    '---\npaths:\n  - "fifo/file-504.txt"\n---\nLate file rule.\n'
  );

  const projConfig = resolveConfig({
    root: join(base, "mem2"),
    inject: false,
    userRuleDirs: [],
    projectRuleDirs: [".dsh/rules"]
  });
  let activeCwd = subA;
  const projFeature = createRulesFeature({
    projectFor: async () => ({ key: "k", dirLabel: "/memories", store: {}, cwd: activeCwd, projectRoot: proj, ruleRoot: proj }),
    config: projConfig
  });

  // Relative path resolved immediately against agent.cwd (subA -> proj/src/a.ts),
  // even if cwd later moves to subB before preStep!
  const cwdAgent = agentWith({ cwd: subA, nextStep: [] });
  projFeature.toolResult(
    { name: "read", agent: cwdAgent, arguments: { file_path: "a.ts" } },
    { isError: false }
  );
  activeCwd = subB;
  const postTool = await projFeature.preStep(payload(cwdAgent, { step: 2, messages: [] }), enter);
  assert.equal(postTool.messages.length, 1, "post-tool continuation step must inject matched path rule immediately");
  assert.match(postTool.messages[0].content[0].text, /Use strict TS/);
  assert.equal(cwdAgent.inbox.nextStep.length, 0);

  // FIFO cap at 500 touched paths: file-0 evicted, file-504 retained.
  const fifoAgent = agentWith({ cwd: proj, nextStep: [] });
  for (let i = 0; i < 505; i += 1) {
    projFeature.toolResult(
      { name: "read", agent: fifoAgent, arguments: { file_path: `fifo/file-${i}.txt` } },
      { isError: false }
    );
  }
  activeCwd = proj;
  const fifoStep = await projFeature.preStep(payload(fifoAgent, { step: 2, messages: [] }), enter);
  assert.equal(fifoStep.messages.length, 1);
  assert.match(fifoStep.messages[0].content[0].text, /Late file rule/);
  assert.doesNotMatch(fifoStep.messages[0].content[0].text, /Early file rule/);

  // Tilde path expansion in toolResult.
  const homeRulesDir = join(base, "home-rules");
  await mkdir(homeRulesDir, { recursive: true });
  await writeFile(
    join(homeRulesDir, "tilde.md"),
    '---\npaths:\n  - "sub/*.md"\n---\nHome tilde rule.\n'
  );
  const tildeConfig = resolveConfig({
    root: join(base, "mem-tilde"),
    inject: false,
    userRuleDirs: [homeRulesDir],
    projectRuleDirs: []
  });
  const tildeFeature = createRulesFeature({
    projectFor: async () => ({ key: "k", dirLabel: "/memories", store: {}, cwd: homedir(), projectRoot: homedir(), ruleRoot: homedir() }),
    config: tildeConfig
  });
  const tildeAgent = agentWith({ cwd: base, nextStep: [] });
  tildeFeature.toolResult(
    { name: "read", agent: tildeAgent, arguments: { file_path: "~/sub/note.md" } },
    { isError: false }
  );
  const tildeStep = await tildeFeature.preStep(payload(tildeAgent, { step: 2, messages: [] }), enter);
  assert.equal(tildeStep.messages.length, 1);
  assert.match(tildeStep.messages[0].content[0].text, /Home tilde rule/);

  // Abort after projectFor does not mutate inbox.
  const abortController = new AbortController();
  const abortFeature = createRulesFeature({
    projectFor: async () => {
      abortController.abort();
      return { key: "k", dirLabel: "/memories", store: {}, cwd: base, projectRoot: base, ruleRoot: base };
    },
    config: orderConfig
  });
  const abortAgent = agentWith({ nextStep: [] });
  const abortedDecision = await abortFeature.preStep(
    payload(abortAgent, { step: 1, signal: abortController.signal }),
    enter
  );
  assert.equal(abortedDecision.messages.length, 0);
  assert.equal(abortAgent.inbox.nextStep.length, 0);

  // 3. Cross-step maxRulesBytes budget accounting:
  // Both files (~400B each, ~800B total <= 1024B) pass RuleIndex.collect(), so
  // renderRules drops b.md on Step 1 due to framing overhead. Step 2 must still
  // block b.md in renderFreshRulesWithinBudget rather than bypassing maxRulesBytes.
  const budgetDir = join(base, "budget-rules");
  await mkdir(budgetDir, { recursive: true });
  await writeFile(join(budgetDir, "a.md"), `Rule A: ${"a".repeat(390)}\n`);
  await writeFile(join(budgetDir, "b.md"), `Rule B: ${"b".repeat(390)}\n`);
  const budgetConfig = resolveConfig({
    root: join(base, "mem-budget"),
    inject: false,
    userRuleDirs: [budgetDir],
    projectRuleDirs: [],
    maxRuleBytes: 1024,
    maxRulesBytes: 1024
  });
  const budgetFeature = createRulesFeature({
    projectFor: async () => ({ key: "k", dirLabel: "/memories", store: {}, cwd: base, projectRoot: base, ruleRoot: base }),
    config: budgetConfig
  });
  const budgetSurface = [];
  const budgetAgent = agentWith({ nextStep: [] });
  budgetAgent.session = {
    surface: { nodes: [] },
    eventAt(seq) {
      const data = budgetSurface[seq];
      return data ? { type: "user/message", data } : undefined;
    }
  };
  const user = createUserMessage({ content: [{ type: "text", text: "go" }], source: { kind: "user" } });
  const b1 = await budgetFeature.preStep(
    payload(budgetAgent, { step: 1 }),
    async () => ({ kind: "enter", messages: [user] })
  );
  const b1Rules = b1.messages.filter((m) => m.source?.kind === "auto-rules");
  assert.equal(b1Rules.length, 1);
  assert.equal(b1Rules[0].source.rules.length, 1);
  assert.match(b1Rules[0].content[0].text, /Rule A:/);
  assert.match(b1Rules[0].content[0].text, /omitted to fit the configured budget/);
  assert.ok(Buffer.byteLength(b1Rules[0].content[0].text, "utf8") <= 1024);
  for (const msg of b1.messages) {
    budgetAgent.session.surface.nodes.push(budgetSurface.length);
    budgetSurface.push(msg);
  }

  const b2 = await budgetFeature.preStep(
    payload(budgetAgent, { step: 2 }),
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(
    b2.messages.filter((m) => m.source?.kind === "auto-rules").length,
    0,
    "overflow rule omitted by renderRules on step 1 must not bypass maxRulesBytes on step 2"
  );

  // 4. Cross-scope cross-step maxRulesBytes budget accounting:
  // Step 1 injects an unconditional project rule (~420B). Step 2 triggers a large
  // path-scoped user rule (~420B). Even though collect() returns both (840B <= 1024B)
  // and renderRules puts user rules ahead of project rules, Step 2 must not inject
  // the user rule on top of the already-visible project rule when combined bytes > 1024B.
  const crossProj = join(base, "cross-budget-proj");
  const crossUserDir = join(base, "cross-budget-user");
  await mkdir(join(crossProj, ".dsh", "rules"), { recursive: true });
  await mkdir(crossUserDir, { recursive: true });
  await writeFile(join(crossProj, ".dsh", "rules", "proj.md"), `Proj rule: ${"p".repeat(410)}\n`);
  await writeFile(
    join(crossUserDir, "big-user.md"),
    `---\npaths:\n  - "src/**/*.ts"\n---\nUser rule: ${"u".repeat(410)}\n`
  );
  const crossConfig = resolveConfig({
    root: join(base, "mem-cross-budget"),
    inject: false,
    userRuleDirs: [crossUserDir],
    projectRuleDirs: [".dsh/rules"],
    maxRuleBytes: 1024,
    maxRulesBytes: 1024
  });
  const crossFeature = createRulesFeature({
    projectFor: async () => ({
      key: "k",
      dirLabel: "/memories",
      store: {},
      cwd: crossProj,
      projectRoot: crossProj,
      ruleRoot: crossProj
    }),
    config: crossConfig
  });
  const crossSurface = [];
  const crossAgent = agentWith({ cwd: crossProj, nextStep: [] });
  crossAgent.session = {
    surface: { nodes: [] },
    eventAt(seq) {
      const data = crossSurface[seq];
      return data ? { type: "user/message", data } : undefined;
    }
  };
  const c1 = await crossFeature.preStep(
    payload(crossAgent, { step: 1 }),
    async () => ({ kind: "enter", messages: [user] })
  );
  const c1Rules = c1.messages.filter((m) => m.source?.kind === "auto-rules");
  assert.equal(c1Rules.length, 1);
  assert.match(c1Rules[0].content[0].text, /Proj rule:/);
  for (const msg of c1.messages) {
    crossAgent.session.surface.nodes.push(crossSurface.length);
    crossSurface.push(msg);
  }

  crossFeature.toolResult(
    { name: "read", agent: crossAgent, arguments: { file_path: "src/index.ts" } },
    { isError: false }
  );
  const c2 = await crossFeature.preStep(
    payload(crossAgent, { step: 2, messages: [] }),
    enter
  );
  assert.equal(
    c2.messages.filter((m) => m.source?.kind === "auto-rules").length,
    0,
    "cross-scope user rule triggered on step 2 must not overflow maxRulesBytes on top of already-visible project rule"
  );
});

test("memory and rules pre-step honor per-project disable, subagent isolated scope, notice summaries, and expanded tool triggers", { skip }, async (t) => {
  const { resolveConfig, createPreStepHandler, createRulesFeature, createUserMessage } = await load();
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-guards-p1p2-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const user = createUserMessage({ content: [{ type: "text", text: "go" }], source: { kind: "user" } });
  const config = resolveConfig({ root: join(base, "memory"), rules: false });

  // 1. Per-project autoMemoryEnabled: false skips memory injection
  const disabledHandler = createPreStepHandler({
    projectFor: async () => ({
      key: "k",
      dirLabel: "/memories",
      store: {
        async index() {
          throw new Error("store.index must not be called when autoMemoryEnabled is false");
        }
      },
      cwd: base,
      projectRoot: base,
      ruleRoot: base,
      autoMemoryEnabled: false
    }),
    config
  });
  const disabledDecision = await disabledHandler(
    payload(agentWith({ nextStep: [] }), { step: 1 }),
    async () => ({ kind: "enter", messages: [user] })
  );
  assert.equal(disabledDecision.messages.length, 1);
  assert.equal(disabledDecision.messages[0].source.kind, "user");

  // 2. Scoped subagent injects isolated MEMORY.md even when injectInSubagents is false
  let subContent = {
    exists: true,
    content: "# Memory\n\n<!-- hidden comment -->\n- [Check](check.md) — review API contracts.\n",
    truncated: false
  };
  const scopedHandler = createPreStepHandler({
    projectFor: async () => ({
      key: "k",
      dirLabel: "~/.dsh/auto-memory/--k--/agents/reviewer",
      store: { async index() { return subContent; } },
      cwd: base,
      projectRoot: base,
      ruleRoot: base,
      scope: "reviewer",
      autoMemoryEnabled: true
    }),
    config
  });
  const subSurface = [];
  const subAgent = agentWith({ header: { origin: "subagent", delegationDepth: 1 }, nextStep: [] });
  subAgent.session.surface = { nodes: [] };
  subAgent.session.eventAt = (seq) => (subSurface[seq] ? { type: "user/message", data: subSurface[seq] } : undefined);

  const sub1 = await scopedHandler(
    payload(subAgent, { step: 1 }),
    async () => ({ kind: "enter", messages: [user] })
  );
  const subMsg = sub1.messages.find((m) => m.source?.kind === "auto-memory");
  assert.ok(subMsg);
  assert.equal(subMsg.source.form, "notice");
  assert.equal(subMsg.source.summary, "Recalled 1 subagent memory (reviewer)");
  assert.match(subMsg.content[0].text, /subagent reviewer/);
  assert.doesNotMatch(subMsg.content[0].text, /hidden comment/);
  for (const m of sub1.messages) {
    subAgent.session.surface.nodes.push(subSurface.length);
    subSurface.push(m);
  }

  subContent = { exists: false };
  const sub2 = await scopedHandler(
    payload(subAgent, { step: 2 }),
    async () => ({ kind: "enter", messages: [user] })
  );
  const subCleared = sub2.messages.find((m) => m.source?.kind === "auto-memory");
  assert.ok(subCleared);
  assert.equal(subCleared.source.form, "notice");
  assert.equal(subCleared.source.summary, "Cleared subagent memory index (reviewer)");

  // 3. Rules: per-project disable + bash/pwsh/apply_patch/read_image/str_replace_editor triggers + notice summary
  const proj = join(base, "rules-proj");
  await mkdir(join(proj, ".dsh", "rules"), { recursive: true });
  await writeFile(join(proj, ".dsh", "rules", "bash-hit.md"), '---\npaths:\n  - "api/*.ts"\n---\nAPI Bash Rule.\n');
  await writeFile(join(proj, ".dsh", "rules", "pwsh-hit.md"), '---\npaths:\n  - "win/*.ps1"\n---\nPWSH Rule.\n');
  await writeFile(join(proj, ".dsh", "rules", "patch-hit.md"), '---\npaths:\n  - "patched/*.ts"\n---\nPatch Rule.\n');
  await writeFile(join(proj, ".dsh", "rules", "patch-fallback.md"), '---\npaths:\n  - "fallback/*.ts"\n---\nFallback Patch Rule.\n');
  await writeFile(join(proj, ".dsh", "rules", "img-hit.md"), '---\npaths:\n  - "assets/*.png"\n---\nImage Rule.\n');
  await writeFile(join(proj, ".dsh", "rules", "editor-hit.md"), '---\npaths:\n  - "ed/*.md"\n---\nEditor Rule.\n');
  await writeFile(join(proj, ".dsh", "rules", "fail-bash.md"), '---\npaths:\n  - "fail/*.ts"\n---\nMUST_NOT_TRIGGER_FAILED_BASH.\n');

  let rulesEnabled = false;
  const rulesConfig = resolveConfig({
    root: join(base, "mem-rules"),
    inject: false,
    userRuleDirs: [],
    projectRuleDirs: [".dsh/rules"]
  });
  const rulesFeature = createRulesFeature({
    projectFor: async () => ({
      key: "k",
      dirLabel: "/memories",
      store: {},
      cwd: proj,
      projectRoot: proj,
      ruleRoot: proj,
      rulesEnabled
    }),
    config: rulesConfig
  });

  const agent = agentWith({ cwd: proj, nextStep: [] });
  // Trigger all supported tools + failed/timed-out bash commands
  rulesFeature.toolResult(
    { name: "bash", agent, arguments: { command: "cat a.ts", workdir: "api" } },
    { isError: false, value: { exitCode: 0 } }
  );
  rulesFeature.toolResult(
    { name: "bash", agent, arguments: { command: "cat fail/nope.ts" } },
    { isError: false, value: { exitCode: 1 } }
  );
  rulesFeature.toolResult(
    { name: "bash", agent, arguments: { command: "cat fail/timeout.ts" } },
    { isError: false, value: { timedOut: true } }
  );
  rulesFeature.toolResult(
    { name: "bash", agent, arguments: { command: "cat fail/aborted.ts" } },
    { isError: false, value: { aborted: true } }
  );
  rulesFeature.toolResult(
    { name: "bash", agent, arguments: { command: "cat fail/signaled.ts" } },
    { isError: false, value: { signal: "SIGTERM", exitCode: null } }
  );
  rulesFeature.toolResult(
    { name: "bash", agent, arguments: { command: "cat fail/background.ts" } },
    { isError: false, value: { kind: "background", cwd: proj } }
  );
  rulesFeature.toolResult(
    { name: "pwsh", agent, arguments: { command: "Get-Content fail/promoted.ts" } },
    { isError: false, value: { kind: "promoted", cwd: proj } }
  );
  rulesFeature.toolResult(
    { name: "pwsh", agent, arguments: { command: "Get-Content -Path script.ps1" } },
    { isError: false, value: { exitCode: 0, cwd: join(proj, "win") } }
  );
  rulesFeature.toolResult(
    { name: "apply_patch", agent, arguments: { input: "" } },
    { isError: false, value: { affectedPaths: [join(proj, "patched", "x.ts")] } }
  );
  rulesFeature.toolResult(
    { name: "apply_patch", agent, arguments: { input: "*** Begin Patch\n*** Update File: fallback/y.ts\n*** End Patch\n" } },
    { isError: false, value: {} }
  );
  rulesFeature.toolResult(
    { name: "read_image", agent, arguments: { file_path: "assets/logo.png" } },
    { isError: false }
  );
  rulesFeature.toolResult(
    { name: "str_replace_editor", agent, arguments: { command: "view", path: join(proj, "ed", "doc.md") } },
    { isError: false }
  );

  // Disabled for project -> skips rules completely
  const skippedRules = await rulesFeature.preStep(payload(agent, { step: 2, messages: [] }), enter);
  assert.equal(skippedRules.messages.length, 0);

  // Enable for project -> all 6 valid tool triggers fire, failed bash does NOT
  rulesEnabled = true;
  const loadedRules = await rulesFeature.preStep(payload(agent, { step: 2, messages: [] }), enter);
  assert.equal(loadedRules.messages.length, 1);
  const rulesMsg = loadedRules.messages[0];
  assert.equal(rulesMsg.source.kind, "auto-rules");
  assert.equal(rulesMsg.source.form, "notice");
  assert.equal(rulesMsg.source.summary, "Loaded 6 rules");
  assert.match(rulesMsg.content[0].text, /API Bash Rule/);
  assert.match(rulesMsg.content[0].text, /PWSH Rule/);
  assert.match(rulesMsg.content[0].text, /Patch Rule/);
  assert.match(rulesMsg.content[0].text, /Fallback Patch Rule/);
  assert.match(rulesMsg.content[0].text, /Image Rule/);
  assert.match(rulesMsg.content[0].text, /Editor Rule/);
  assert.doesNotMatch(rulesMsg.content[0].text, /MUST_NOT_TRIGGER_FAILED_BASH/);
});
