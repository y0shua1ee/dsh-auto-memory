import { createHash } from "node:crypto";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { ResolvedConfig } from "./config.js";
import { debugLog } from "./debug.js";
import {
  countIndexEntries,
  formatMemoryClearedSummary,
  formatMemoryRecallSummary,
  renderClearedMemoryContext,
  renderMemoryContext
} from "./render.js";
import type { MemoryStore } from "./store.js";
import { boundContextSummary } from "./tool.js";
import type {
  Agent,
  AutoMemoryMessage,
  AutoMemorySource,
  EnterDecision,
  Logger,
  Message,
  PreStepDecision,
  PreStepHandler,
  PreStepPayload,
  UserMessage
} from "./types.js";

/** Message source kind used to recognize injected memory snapshots. */
export const AUTO_MEMORY_SOURCE_KIND = "auto-memory";

/** The project fields the injection path needs. */
export interface InjectionProject {
  key: string;
  dirLabel: string;
  store: MemoryStore;
  cwd: string;
  projectRoot: string;
  ruleRoot: string;
  scope?: string;
  autoMemoryEnabled?: boolean;
  rulesEnabled?: boolean;
  ruleExcludes?: readonly string[];
}

export type ProjectFor = (agent: Agent, signal?: AbortSignal) => Promise<InjectionProject>;

function isAutoMemoryMessage(message: Message | undefined): message is AutoMemoryMessage {
  return message?.source?.kind === AUTO_MEMORY_SOURCE_KIND;
}

function clearedMemoryDigest(projectKey: string, text: string, subagentScope?: string): string {
  const payload =
    subagentScope !== undefined && subagentScope.length > 0
      ? { version: 1, cleared: true, projectKey, subagentScope, text }
      : { version: 1, cleared: true, projectKey, text };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * Whether the index holds anything beyond its heading and HTML comments.
 * A header-only index (for example after deleting the last memory) carries no
 * context and is not worth injecting.
 */
export function hasIndexEntries(content: string): boolean {
  return countIndexEntries(content) > 0;
}

/**
 * Determine whether `agent` is a delegated subagent.
 *
 * Checks both durable session header metadata (`origin === "subagent"` and
 * `delegationDepth > 0`) and the runtime `agent.options.subagentDepth` floor.
 * Never treats `parentSession` alone as proof of a subagent, and leaves other
 * non-subagent origins (such as `"side"` or `"rewind"`) as top-level agents.
 */
export function isSubagent(agent: Agent): boolean {
  // Hosts and older runtimes may hand over a session without a header;
  // treat that as a top-level agent rather than throwing outside the
  // listeners' try/catch.
  const header = agent?.session?.header as Agent["session"]["header"] | undefined;
  const rawRuntimeDepth = (agent?.options as { subagentDepth?: unknown } | undefined)
    ?.subagentDepth;
  const runtimeDepth =
    typeof rawRuntimeDepth === "number" && Number.isFinite(rawRuntimeDepth)
      ? rawRuntimeDepth
      : 0;
  const headerDepth =
    typeof header?.delegationDepth === "number" && Number.isFinite(header.delegationDepth)
      ? header.delegationDepth
      : 0;
  if (Math.max(headerDepth, runtimeDepth) > 0) return true;
  if (header === undefined || header === null) return false;
  return header.origin === "subagent";
}

/** Alias for `isSubagent` matching DSH subagent detection semantics. */
export const isSubagentAgent = isSubagent;

/**
 * Find the chronologically latest `auto-memory` message visible to the model
 * (`surface.nodes` -> `decision.messages` -> `inbox.nextStep`), plus whether
 * any snapshot has already entered the surface or current decision.
 */
function latestAutoMemoryState(
  agent: Agent,
  decision: EnterDecision
): {
  latest: AutoMemoryMessage | undefined;
  hasVisibleSnapshot: boolean;
} {
  let latest: AutoMemoryMessage | undefined;
  let hasVisibleSnapshot = false;
  const nodes = agent.session?.surface?.nodes ?? [];
  for (const seq of nodes) {
    const event = agent.session.eventAt(seq);
    if (event?.type === "user/message" && isAutoMemoryMessage(event.data)) {
      latest = event.data;
      hasVisibleSnapshot = true;
    }
  }
  for (const message of decision.messages) {
    if (isAutoMemoryMessage(message)) {
      latest = message;
      hasVisibleSnapshot = true;
    }
  }
  const nextStep = agent.inbox?.nextStep ?? [];
  for (const message of nextStep) {
    if (isAutoMemoryMessage(message)) {
      latest = message;
    }
  }
  return { latest, hasVisibleSnapshot };
}

export function enterWithMessage(
  agent: Agent,
  messages: UserMessage[],
  decision: EnterDecision,
  message: UserMessage,
  isManaged: (candidate: UserMessage) => boolean,
  step = 1
): PreStepDecision {
  const pending = (agent.inbox?.nextStep ?? []).filter(isManaged);
  if (decision.messages.length === 0) {
    // Only empty no-request decisions (`step === 1 || messages.length > 0`)
    // defer to the inbox; post-tool continuation steps (`step > 1` with no
    // claimed user messages) still issue a model request immediately.
    if (step > 1 && messages.length === 0) {
      for (const extra of pending) agent.inbox.remove(extra.id);
      return {
        ...decision,
        messages: [message]
      };
    }
    if (pending.length > 0) {
      agent.inbox.replace(pending[0].id, message);
      for (const extra of pending.slice(1)) agent.inbox.remove(extra.id);
    } else {
      agent.inbox.prepend("next-step", message);
    }
    return decision;
  }
  for (const extra of pending) agent.inbox.remove(extra.id);
  const lastClaimedIndex = decision.messages.findLastIndex((candidate) => messages.includes(candidate));
  return {
    ...decision,
    messages: decision.messages.toSpliced(lastClaimedIndex + 1, 0, message)
  };
}

/**
 * Create the `agent/pre-step` listener that injects the project index.
 *
 * The index is re-read on every step. The rendered snapshot's digest is
 * compared against only the chronologically last `auto-memory` message so
 * `A -> B -> A` reversions re-inject `A` and an emptied index explicitly
 * supersedes an earlier non-empty snapshot.
 */
export function createPreStepHandler({
  projectFor,
  config,
  logger
}: {
  projectFor: ProjectFor;
  config: ResolvedConfig;
  logger?: Logger;
}): PreStepHandler {
  return async ({ agent, messages, step, signal }: PreStepPayload, next) => {
    const decision = await next();
    if (decision.kind === "reject" || signal?.aborted) return decision;
    if (config.autoMemoryEnabled === false || !config.inject) return decision;
    const subagent = isSubagent(agent);
    if (subagent && !config.subagentMemory && !config.injectInSubagents) {
      debugLog("memory.skip", { reason: "subagent_skipped" });
      return decision;
    }
    try {
      const project = await projectFor(agent, signal);
      if (signal?.aborted) return decision;
      if (project.autoMemoryEnabled === false) {
        debugLog("memory.skip", {
          reason: "disabled_for_project",
          projectRoot: project.projectRoot
        });
        return decision;
      }
      if (subagent && project.scope === undefined && !config.injectInSubagents) {
        debugLog("memory.skip", {
          reason: "subagent_skipped",
          projectRoot: project.projectRoot
        });
        return decision;
      }
      const index = await project.store.index(signal);
      if (signal?.aborted) return decision;

      const { latest, hasVisibleSnapshot } = latestAutoMemoryState(agent, decision);
      const entryCount = index.exists ? countIndexEntries(index.content) : 0;

      if (!index.exists || entryCount === 0) {
        if (!hasVisibleSnapshot) {
          for (const extra of (agent.inbox?.nextStep ?? []).filter(isAutoMemoryMessage)) {
            agent.inbox.remove(extra.id);
          }
          debugLog("memory.skip", {
            reason: index.exists ? "empty_index" : "missing_index",
            projectKey: project.key,
            scope: project.scope
          });
          return decision;
        }
        const clearedText = renderClearedMemoryContext(project.dirLabel, project.scope);
        const digest = clearedMemoryDigest(project.key, clearedText, project.scope);
        if (latest?.source.digest === digest) {
          debugLog("memory.skip", {
            reason: "unchanged_cleared",
            projectKey: project.key,
            scope: project.scope
          });
          return decision;
        }
        const summary = boundContextSummary(formatMemoryClearedSummary(project.scope));
        const message = createUserMessage({
          content: [{ type: "text", text: clearedText }] satisfies ContentBlock[],
          source: {
            kind: AUTO_MEMORY_SOURCE_KIND,
            form: "notice",
            summary,
            projectKey: project.key,
            digest,
            baseline: true
          } satisfies AutoMemorySource
        });
        debugLog("memory.clear", {
          projectKey: project.key,
          scope: project.scope,
          digest,
          bytes: Buffer.byteLength(clearedText, "utf8")
        });
        return enterWithMessage(agent, messages, decision, message, isAutoMemoryMessage, step);
      }

      const rendered = renderMemoryContext({
        content: index.content,
        memoryDir: project.dirLabel,
        projectKey: project.key,
        maxBytes: config.maxIndexBytes,
        maxLines: config.maxIndexLines,
        replacePrevious: true,
        sourceTruncated: index.truncated,
        ...(project.scope !== undefined ? { subagentScope: project.scope } : {})
      });
      if (latest?.source.digest === rendered.digest) {
        debugLog("memory.skip", {
          reason: "unchanged",
          projectKey: project.key,
          scope: project.scope,
          digest: rendered.digest
        });
        return decision;
      }
      const summary = boundContextSummary(formatMemoryRecallSummary(entryCount, project.scope));
      const message = createUserMessage({
        content: [{ type: "text", text: rendered.text }] satisfies ContentBlock[],
        source: {
          kind: AUTO_MEMORY_SOURCE_KIND,
          form: "notice",
          summary,
          projectKey: project.key,
          digest: rendered.digest,
          baseline: true
        } satisfies AutoMemorySource
      });
      debugLog("memory.inject", {
        projectKey: project.key,
        scope: project.scope,
        entries: entryCount,
        bytes: Buffer.byteLength(rendered.text, "utf8"),
        truncated: rendered.truncated,
        digest: rendered.digest
      });
      return enterWithMessage(agent, messages, decision, message, isAutoMemoryMessage, step);
    } catch (error) {
      if (signal?.aborted) return decision;
      logger?.warn?.("auto-memory: could not load project memory for this step: %o", error);
      return decision;
    }
  };
}
