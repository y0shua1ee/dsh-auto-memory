import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  ...(await import("../lib/rules-inject.js"))
});

// Regression guards for sessions that do not carry every optional field:
// a missing session header, and surface/inbox messages without a `source`.

function agentWith({ header, surfaceMessages = [] } = {}) {
  const events = surfaceMessages.map((data) => ({ type: "user/message", data }));
  const session = {
    surface: { nodes: events.map((_, index) => index) },
    eventAt(seq) {
      return events[seq];
    }
  };
  if (header !== undefined) session.header = header;
  return {
    session,
    inbox: {
      nextStep: [{ id: "queued-without-source", role: "user", content: [] }],
      prepend(_queue, message) {
        this.nextStep.unshift(message);
      },
      replace() {},
      remove() {}
    }
  };
}

const sourceless = { id: "legacy", role: "user", content: [{ type: "text", text: "old" }] };

function recordingLogger() {
  const warnings = [];
  return { warnings, logger: { warn: (...args) => warnings.push(args) } };
}

function payload(agent) {
  return { agent, messages: [], step: 1, signal: new AbortController().signal };
}

const enter = async () => ({ kind: "enter", messages: [] });

test("isSubagent treats a session without a header as a top-level agent", { skip }, async () => {
  const { isSubagent } = await load();
  assert.equal(isSubagent(agentWith()), false);
  assert.equal(isSubagent(agentWith({ header: null })), false);
  assert.equal(isSubagent(agentWith({ header: { origin: "subagent" } })), true);
  assert.equal(isSubagent(agentWith({ header: { delegationDepth: 1 } })), true);
});

test("memory injection tolerates a missing header and messages without a source", { skip }, async () => {
  const { resolveConfig, createPreStepHandler } = await load();
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-guards-"));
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
  // With no claimed messages the snapshot is queued on the inbox.
  assert.ok(agent.inbox.nextStep.some((message) => message.source?.kind === "auto-memory"));
});

test("rule injection tolerates a missing header and messages without a source", { skip }, async () => {
  const { resolveConfig, createRulesFeature } = await load();
  const base = await mkdtemp(join(tmpdir(), "dsh-auto-memory-guards-"));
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
  const decision = await preStep(payload(agent), enter);

  assert.deepEqual(warnings, []);
  assert.equal(decision.kind, "enter");
  assert.ok(agent.inbox.nextStep.some((message) => message.source?.kind === "auto-rules"));
});
