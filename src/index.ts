import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { Config, resolveConfig } from "./config.js";
import type { ConfigShape, ResolvedConfig } from "./config.js";
import { debugLog } from "./debug.js";
import { buildGuidance } from "./guidance.js";
import { createPreStepHandler, isSubagentAgent } from "./inject.js";
import { createRulesFeature } from "./rules-inject.js";
import {
  displayPath,
  findProjectLocation,
  normalizePathKey,
  resolveProjectMemoryDir,
  sanitizeSubagentScope,
  subagentMemoryDir
} from "./paths.js";
import { loadProjectSettings, validateProjectKey } from "./project-settings.js";
import { MemoryError, MemoryStore } from "./store.js";
import { buildMemoryToolOptions } from "./tool.js";
import type { MemoryToolArgs, MemoryToolResult } from "./tool.js";
import type { Agent, PluginContext } from "./types.js";

export { Config, resolveConfig };

/** Plugin name shown by the Loader. */
export const name = "auto-memory";

/** Services required before the plugin activates. */
export const inject = ["tools", "systemPrompt", "workingDirectory"] as const;

const SECTION_ORDER_KEY = "TOOL_GOAL";
const MAX_SEEN_WARNINGS = 200;

interface CachedStore {
  dir: string;
  dirLabel: string;
  store: MemoryStore;
}

interface Project extends CachedStore {
  key: string;
  projectRoot: string;
  cwd: string;
  ruleRoot: string;
  scope?: string;
  autoMemoryEnabled: boolean;
  rulesEnabled: boolean;
  ruleExcludes: readonly string[];
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return (
    error instanceof Error &&
    typeof (error as NodeJS.ErrnoException).code === "string" &&
    (error as NodeJS.ErrnoException).code!.length > 0
  );
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return isErrnoException(error) && error.code === "ABORT_ERR";
}

/**
 * Resolve a durable subagent memory scope for named or preset-scoped subagents.
 *
 * Returns `undefined` for top-level agents, ephemeral auto-numbered names
 * (`agent-1`, ...), UUIDs, `"lead"`, and anonymous subagents without a valid
 * name or preset.
 */
export function resolveSubagentScope(agent: Agent): string | undefined {
  if (!isSubagentAgent(agent)) return undefined;

  const agentLike = agent as unknown as {
    id?: unknown;
    ctx?: { get?: (service: string) => unknown };
    session?: { header?: { agentPreset?: unknown } | null };
  };

  // 1. Named subagent via optional DSH `subagents` service.
  try {
    const subagentsService = agentLike.ctx?.get?.("subagents") as
      | { namesOf?: (target: Agent) => { self?: unknown } | undefined }
      | undefined;
    const names = subagentsService?.namesOf?.(agent);
    const selfName = names?.self;
    if (
      typeof selfName === "string" &&
      selfName.length > 0 &&
      (typeof agentLike.id !== "string" || selfName !== agentLike.id)
    ) {
      const sanitized = sanitizeSubagentScope(selfName);
      if (sanitized !== undefined) return sanitized;
    }
  } catch {
    // `namesOf` may throw UNAUTHORIZED when an agent is not registered with SubagentManager.
  }

  // 2. Fallback to session header `agentPreset` or optional `agentPresets` service.
  const headerPreset = agentLike.session?.header?.agentPreset;
  if (typeof headerPreset === "string" && headerPreset.length > 0) {
    const sanitized = sanitizeSubagentScope(headerPreset);
    if (sanitized !== undefined) return sanitized;
  }

  try {
    const presetsService = agentLike.ctx?.get?.("agentPresets") as
      | { composedPreset?: (ctx: unknown) => unknown }
      | undefined;
    const composed = presetsService?.composedPreset?.(agentLike.ctx);
    if (typeof composed === "string" && composed.length > 0) {
      const sanitized = sanitizeSubagentScope(composed);
      if (sanitized !== undefined) return sanitized;
    }
  } catch {
    // Optional preset service lookups must never break resolution.
  }

  return undefined;
}

/**
 * Cache one `MemoryStore` per normalized on-disk memory directory (`dir`),
 * not per `projectRoot`: sessions opened in subdirectories, linked worktrees,
 * differently-cased Windows paths, isolated subagent scopes, or colliding keys
 * that map to the same directory must share one `MemoryStore` and one mutation
 * queue.
 */
function createProjectResolver(
  ctx: PluginContext,
  config: ResolvedConfig,
  env: NodeJS.ProcessEnv = process.env
): { resolve: (agent: Agent, signal?: AbortSignal) => Promise<Project> } {
  const stores = new Map<string, CachedStore>();
  const seenWarnings = new Set<string>();

  const warnOnce = (message: string): void => {
    if (seenWarnings.has(message)) return;
    if (seenWarnings.size >= MAX_SEEN_WARNINGS) seenWarnings.clear();
    seenWarnings.add(message);
    ctx.logger?.warn?.("auto-memory: %s", message);
  };

  return {
    async resolve(agent: Agent, signal?: AbortSignal): Promise<Project> {
      const cwd = await ctx.workingDirectory.ensure(agent, signal);
      const location = await findProjectLocation(cwd, config.projectRootMarkers, signal);
      const settingsResult = await loadProjectSettings(location.ruleRoot, { signal });
      for (const warning of settingsResult.warnings) {
        warnOnce(warning);
      }
      const projectSettings = settingsResult.settings;

      const rawEnvKey = env.DSH_AUTO_MEMORY_PROJECT_KEY;
      const envKey =
        config.envProjectKey ??
        (typeof rawEnvKey === "string" && rawEnvKey.trim().length > 0
          ? validateProjectKey(rawEnvKey)
          : undefined);
      const projectKeyOverride =
        envKey || projectSettings.projectKey || config.projectKey || undefined;

      let customMemoryDir = projectSettings.memoryDir;
      if (customMemoryDir !== undefined) {
        const dshHome = resolveDshHome(undefined, env);
        if (normalizePathKey(customMemoryDir) === normalizePathKey(dshHome)) {
          warnOnce(
            `Ignored "memoryDir" in project settings (${customMemoryDir}): must be a dedicated directory, not $DSH_HOME itself`
          );
          debugLog("project.settings_invalid", {
            projectRoot: location.projectRoot,
            ruleRoot: location.ruleRoot,
            field: "memoryDir",
            reason: "dsh_home_disallowed"
          });
          customMemoryDir = undefined;
        }
      }

      const base = resolveProjectMemoryDir({
        memoryRoot: config.memoryRoot,
        projectRoot: location.projectRoot,
        ...(projectKeyOverride !== undefined ? { projectKeyOverride } : {}),
        ...(customMemoryDir !== undefined ? { customMemoryDir } : {})
      });

      const scope = config.subagentMemory ? resolveSubagentScope(agent) : undefined;
      const dir = scope !== undefined ? subagentMemoryDir(base.dir, scope) : base.dir;
      const dirKey = normalizePathKey(dir);

      let cached = stores.get(dirKey);
      if (cached === undefined) {
        cached = {
          dir,
          dirLabel: displayPath(dir),
          store: new MemoryStore({
            root: dir,
            maxFileBytes: config.maxFileBytes,
            maxIndexBytes: config.maxIndexBytes,
            maxIndexLines: config.maxIndexLines,
            maxFiles: config.maxFiles
          })
        };
        stores.set(dirKey, cached);
      }

      const projectEnabled = projectSettings.enabled !== false;
      const autoMemoryEnabled =
        config.autoMemoryEnabled && projectEnabled && projectSettings.autoMemory !== false;
      const rulesEnabled =
        config.rulesEnabled && projectEnabled && projectSettings.rules !== false;
      const ruleExcludes =
        projectSettings.ruleExcludes.length === 0
          ? config.ruleExcludes
          : [...config.ruleExcludes, ...projectSettings.ruleExcludes];

      debugLog("project.resolve", {
        cwd,
        projectRoot: location.projectRoot,
        ruleRoot: location.ruleRoot,
        key: base.key,
        dir,
        scope,
        autoMemoryEnabled,
        rulesEnabled,
        settingsSources: projectSettings.sources
      });

      return {
        ...cached,
        key: base.key,
        projectRoot: location.projectRoot,
        cwd,
        ruleRoot: location.ruleRoot,
        ...(scope !== undefined ? { scope } : {}),
        autoMemoryEnabled,
        rulesEnabled,
        ruleExcludes
      };
    }
  };
}

/**
 * Mount the memory tool, its prompt guidance, per-step index injection, and
 * path-scoped workspace rules.
 */
export function apply(ctx: PluginContext, config?: Partial<ConfigShape>): void {
  const resolved = resolveConfig(config);
  if (!resolved.enabled) {
    debugLog("plugin.init", { enabled: false });
    return;
  }

  debugLog("plugin.init", {
    enabled: resolved.enabled,
    autoMemoryEnabled: resolved.autoMemoryEnabled,
    rulesEnabled: resolved.rulesEnabled,
    memoryRoot: resolved.memoryRoot,
    guidance: resolved.guidance,
    inject: resolved.inject,
    subagentMemory: resolved.subagentMemory,
    nestedRules: resolved.nestedRules,
    ruleImports: resolved.ruleImports
  });

  if (!resolved.autoMemoryEnabled && !resolved.rulesEnabled) {
    return;
  }

  const projects = createProjectResolver(ctx, resolved);

  if (resolved.autoMemoryEnabled) {
    if (resolved.guidance) {
      ctx.systemPrompt.section({
        name: "tool:memory",
        order: ctx.systemPrompt.getSectionOrder(SECTION_ORDER_KEY),
        text: buildGuidance(resolved)
      });
    }

    const options = buildMemoryToolOptions({
      projectFor: async (agent: Agent, signal?: AbortSignal) => {
        const project = await projects.resolve(agent, signal);
        if (!project.autoMemoryEnabled) {
          throw new HarnessError("Auto-memory is disabled for this project.", "MEMORY_DISABLED");
        }
        return project;
      },
      inject: resolved.inject,
      memoryRootLabel: displayPath(resolved.memoryRoot),
      onActivity: (event) => {
        debugLog("memory.tool", { ...event });
      }
    });

    ctx.tools.register(
      defineTool({
        ...options,
        execute: async (args: MemoryToolArgs, exec: ToolRunContext): Promise<MemoryToolResult> => {
          try {
            return await options.execute(args, exec);
          } catch (error) {
            if (error instanceof MemoryError) {
              throw new HarnessError(error.message, error.code, { cause: error });
            }
            if (error instanceof HarnessError) throw error;
            if (isAbortError(error, exec.signal)) throw error;
            if (isErrnoException(error)) {
              const suffix = /^[A-Z0-9_]+$/u.test(error.code ?? "") ? error.code : "ERROR";
              throw new HarnessError(
                `memory operation failed (${error.code}): ${error.message}`,
                `MEMORY_FS_${suffix}`,
                { cause: error }
              );
            }
            throw error;
          }
        }
      })
    );

    if (resolved.inject) {
      ctx.on(
        "agent/pre-step",
        createPreStepHandler({
          projectFor: projects.resolve,
          config: resolved,
          logger: ctx.logger
        })
      );
    }
  }

  if (resolved.rulesEnabled) {
    const rules = createRulesFeature({
      projectFor: projects.resolve,
      config: resolved,
      logger: ctx.logger
    });
    ctx.on("agent/pre-step", rules.preStep);
    ctx.on("tools/result", rules.toolResult);
  }
}
