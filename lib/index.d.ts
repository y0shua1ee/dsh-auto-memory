import { Config, resolveConfig } from "./config.js";
import type { ConfigShape } from "./config.js";
import type { Agent, PluginContext } from "./types.js";
export { Config, resolveConfig };
/** Plugin name shown by the Loader. */
export declare const name = "auto-memory";
/** Services required before the plugin activates. */
export declare const inject: readonly ["tools", "systemPrompt", "workingDirectory"];
/**
 * Resolve a durable subagent memory scope for named or preset-scoped subagents.
 *
 * Returns `undefined` for top-level agents, ephemeral auto-numbered names
 * (`agent-1`, ...), UUIDs, `"lead"`, and anonymous subagents without a valid
 * name or preset.
 */
export declare function resolveSubagentScope(agent: Agent): string | undefined;
/**
 * Mount the memory tool, its prompt guidance, per-step index injection, and
 * path-scoped workspace rules.
 */
export declare function apply(ctx: PluginContext, config?: Partial<ConfigShape>): void;
