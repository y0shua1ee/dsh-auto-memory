import type { ResolvedConfig } from "./config.js";
import type { MemoryStore } from "./store.js";
import type { Agent, EnterDecision, Logger, PreStepDecision, PreStepHandler, UserMessage } from "./types.js";
/** Message source kind used to recognize injected memory snapshots. */
export declare const AUTO_MEMORY_SOURCE_KIND = "auto-memory";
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
/**
 * Whether the index holds anything beyond its heading and HTML comments.
 * A header-only index (for example after deleting the last memory) carries no
 * context and is not worth injecting.
 */
export declare function hasIndexEntries(content: string): boolean;
export declare function isSubagent(agent: Agent): boolean;
export declare function enterWithMessage(agent: Agent, messages: UserMessage[], decision: EnterDecision, message: UserMessage, isManaged: (candidate: UserMessage) => boolean, step?: number): PreStepDecision;
/**
 * Create the `agent/pre-step` listener that injects the project index.
 *
 * The index is re-read on every step. The rendered snapshot's digest is
 * compared against only the chronologically last `auto-memory` message so
 * `A -> B -> A` reversions re-inject `A` and an emptied index explicitly
 * supersedes an earlier non-empty snapshot.
 */
export declare function createPreStepHandler({ projectFor, config, logger }: {
    projectFor: ProjectFor;
    config: ResolvedConfig;
    logger?: Logger;
}): PreStepHandler;
