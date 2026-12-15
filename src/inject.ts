import { createHash } from "node:crypto";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { ResolvedConfig } from "./config.js";
import { renderClearedMemoryContext, renderMemoryContext } from "./render.js";
import type { MemoryStore } from "./store.js";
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
}

export type ProjectFor = (agent: Agent, signal?: AbortSignal) => Promise<InjectionProject>;

function isAutoMemoryMessage(message: Message | undefined): message is AutoMemoryMessage {
  return message?.source?.kind === AUTO_MEMORY_SOURCE_KIND;
}

function clearedMemoryDigest(projectKey: string, text: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ version: 1, cleared: true, projectKey, text }))
    .digest("hex");
}

/**
 * Whether the index holds anything beyond its heading and HTML comments.
 * A header-only index (for example after deleting the last memory) carries no
 * context and is not worth injecting.
 */
export function hasIndexEntries(content: string): boolean {
  return content
    .replace(/<!--[\s\S]*?-->/gu, "")
    .split("\n")
    .some((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith("#");
    });
}

export function isSubagent(agent: Agent): boolean {
  // Hosts and older runtimes may hand over a session without a header;
  // treat that as a top-level agent rather than throwing outside the
  // listeners' try/catch.
  const header = agent.session?.header as Agent["session"]["header"] | undefined;
  if (header === undefined || header === null) return false;
  return header.origin === "subagent" || (header.delegationDepth ?? 0) > 0;
}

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
    if (!config.inject) return decision;
    if (!config.injectInSubagents && isSubagent(agent)) return decision;
    try {
      const project = await projectFor(agent, signal);
      if (signal?.aborted) return decision;
      const index = await project.store.index(signal);
      if (signal?.aborted) return decision;

      const { latest, hasVisibleSnapshot } = latestAutoMemoryState(agent, decision);

      if (!index.exists || !hasIndexEntries(index.content)) {
        if (!hasVisibleSnapshot) {
          for (const extra of (agent.inbox?.nextStep ?? []).filter(isAutoMemoryMessage)) {
            agent.inbox.remove(extra.id);
          }
          return decision;
        }
        const clearedText = renderClearedMemoryContext(project.dirLabel);
        const digest = clearedMemoryDigest(project.key, clearedText);
        if (latest?.source.digest === digest) return decision;
        const message = createUserMessage({
          content: [{ type: "text", text: clearedText }] satisfies ContentBlock[],
          source: {
            kind: AUTO_MEMORY_SOURCE_KIND,
            projectKey: project.key,
            digest,
            baseline: true
          } satisfies AutoMemorySource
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
        sourceTruncated: index.truncated
      });
      if (latest?.source.digest === rendered.digest) return decision;
      const message = createUserMessage({
        content: [{ type: "text", text: rendered.text }] satisfies ContentBlock[],
        source: {
          kind: AUTO_MEMORY_SOURCE_KIND,
          projectKey: project.key,
          digest: rendered.digest,
          baseline: true
        } satisfies AutoMemorySource
      });
      return enterWithMessage(agent, messages, decision, message, isAutoMemoryMessage, step);
    } catch (error) {
      if (signal?.aborted) return decision;
      logger?.warn?.("auto-memory: could not load project memory for this step: %o", error);
      return decision;
    }
  };
}
