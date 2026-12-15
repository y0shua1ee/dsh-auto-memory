import { HarnessError } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { Config, resolveConfig } from "./config.js";
import type { ConfigShape, ResolvedConfig } from "./config.js";
import { buildGuidance } from "./guidance.js";
import { createPreStepHandler } from "./inject.js";
import { createRulesFeature } from "./rules-inject.js";
import {
  displayPath,
  findProjectLocation,
  memoryDirectory,
  normalizePathKey,
  projectKey
} from "./paths.js";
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

interface CachedStore {
  key: string;
  dir: string;
  dirLabel: string;
  store: MemoryStore;
}

interface Project extends CachedStore {
  projectRoot: string;
  cwd: string;
  ruleRoot: string;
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
 * Cache one `MemoryStore` per normalized on-disk memory directory (`dir`),
 * not per `projectRoot`: sessions opened in subdirectories, linked worktrees,
 * differently-cased Windows paths, or colliding keys that map to the same
 * directory must share one `MemoryStore` and one mutation queue.
 */
function createProjectResolver(
  ctx: PluginContext,
  config: ResolvedConfig
): { resolve: (agent: Agent, signal?: AbortSignal) => Promise<Project> } {
  const stores = new Map<string, CachedStore>();
  return {
    async resolve(agent: Agent, signal?: AbortSignal): Promise<Project> {
      const cwd = await ctx.workingDirectory.ensure(agent, signal);
      const location = await findProjectLocation(cwd, config.projectRootMarkers, signal);
      const projectRoot = location.projectRoot;
      const key = projectKey(projectRoot);
      const dir = memoryDirectory(config.memoryRoot, key);
      const dirKey = normalizePathKey(dir);
      let cached = stores.get(dirKey);
      if (cached === undefined) {
        cached = {
          key,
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
      return {
        ...cached,
        projectRoot,
        cwd,
        ruleRoot: location.ruleRoot
      };
    }
  };
}

/**
 * Mount the memory tool, its prompt guidance, and the per-step index
 * injection.
 */
export function apply(ctx: PluginContext, config?: Partial<ConfigShape>): void {
  const resolved = resolveConfig(config);
  const projects = createProjectResolver(ctx, resolved);
  if (process.env.DSH_AUTO_MEMORY_DEBUG === "1") {
    process.stderr.write(
      `[auto-memory] mounted root=${resolved.memoryRoot} guidance=${String(resolved.guidance)} rules=${String(resolved.rules)}\n`
    );
  }

  if (resolved.guidance) {
    ctx.systemPrompt.section({
      name: "tool:memory",
      order: ctx.systemPrompt.getSectionOrder(SECTION_ORDER_KEY),
      text: buildGuidance(resolved)
    });
  }

  const options = buildMemoryToolOptions({
    projectFor: projects.resolve,
    inject: resolved.inject,
    memoryRootLabel: displayPath(resolved.memoryRoot)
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

  ctx.on(
    "agent/pre-step",
    createPreStepHandler({
      projectFor: projects.resolve,
      config: resolved,
      logger: ctx.logger
    })
  );

  if (resolved.rules) {
    const rules = createRulesFeature({
      projectFor: projects.resolve,
      config: resolved,
      logger: ctx.logger
    });
    ctx.on("agent/pre-step", rules.preStep);
    ctx.on("tools/result", rules.toolResult);
  }
}
