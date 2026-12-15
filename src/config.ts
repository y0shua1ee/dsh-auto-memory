import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { expandHomePath, resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { isAutoMemoryEnvDisabled } from "./debug.js";
import { normalizePathKey } from "./paths.js";
import { validateProjectKey } from "./project-settings.js";
import { isBlockedNetworkPath } from "./rules.js";

/** Every plugin option after schema defaults are applied. */
export interface ConfigShape {
  enabled: boolean;
  autoMemory: boolean;
  root: string;
  projectKey: string;
  maxIndexBytes: number;
  maxIndexLines: number;
  maxFileBytes: number;
  maxFiles: number;
  projectRootMarkers: string[];
  inject: boolean;
  injectInSubagents: boolean;
  subagentMemory: boolean;
  guidance: boolean;
  rules: boolean;
  userRuleDirs: string[];
  projectRuleDirs: string[];
  ruleExcludes: string[];
  nestedRules: boolean;
  ruleImports: boolean;
  maxRuleBytes: number;
  maxRulesBytes: number;
  maxRules: number;
}

/**
 * Plugin configuration.
 *
 * `root` and `userRuleDirs` entries are resolved against `$DSH_HOME` unless
 * they are absolute or start with `~`. All size limits are bytes; line limits
 * are used only when rendering the injected index, never when writing files.
 */
const fields = {
  enabled: z.boolean().default(true),
  autoMemory: z.boolean().default(true),
  root: z.string().default("auto-memory"),
  projectKey: z.string().default(""),
  maxIndexBytes: z.number().step(1).min(1024).default(25600),
  maxIndexLines: z.number().step(1).min(1).default(200),
  maxFileBytes: z.number().step(1).min(1024).default(65536),
  maxFiles: z.number().step(1).min(1).default(200),
  projectRootMarkers: z.array(z.string()).default([".git"]),
  inject: z.boolean().default(true),
  injectInSubagents: z.boolean().default(false),
  subagentMemory: z.boolean().default(true),
  guidance: z.boolean().default(true),
  rules: z.boolean().default(true),
  userRuleDirs: z.array(z.string()).default(["rules"]),
  projectRuleDirs: z.array(z.string()).default([".dsh/rules", ".dsh/rules.local"]),
  ruleExcludes: z.array(z.string()).default([]),
  nestedRules: z.boolean().default(true),
  ruleImports: z.boolean().default(true),
  maxRuleBytes: z.number().step(1).min(1024).default(65536),
  maxRulesBytes: z.number().step(1).min(1024).default(131072),
  maxRules: z.number().step(1).min(1).default(100)
};
const schema = z.object(fields);

// Compile-time guard: the schema declares exactly the `ConfigShape` keys and
// its output is mutually assignable with `ConfigShape`, so the hand-written
// interface cannot drift from the schema. Keys come from the field dictionary
// because Schemastery's object type carries a string index signature.
type SchemaShape = Schemastery.TypeT<typeof schema>;
type SameKeys<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type SameShape = SameKeys<keyof typeof fields, keyof ConfigShape> extends true
  ? [SchemaShape] extends [ConfigShape]
    ? [ConfigShape] extends [SchemaShape]
      ? true
      : false
    : false
  : false;
const schemaMatchesShape: SameShape = true;
void schemaMatchesShape;

/**
 * The callable part of the Schemastery schema. Declaring `Config` through this
 * local type keeps the published declarations free of schemastery types; DSH
 * still receives the real schema object at runtime.
 */
export interface ConfigSchema {
  (config?: Partial<ConfigShape> | null): ConfigShape;
}

export const Config: ConfigSchema = schema;

/** Validated configuration with resolved absolute DSH paths and effective switches. */
export interface ResolvedConfig extends ConfigShape {
  memoryRoot: string;
  resolvedUserRuleDirs: string[];
  autoMemoryEnabled: boolean;
  rulesEnabled: boolean;
  /** Validated project key provided via `DSH_AUTO_MEMORY_PROJECT_KEY`, if set. */
  envProjectKey?: string;
}

/** Schema defaults, used when `apply` is called directly with an incomplete config. */
export const DEFAULT_CONFIG: Readonly<ConfigShape> = Object.freeze(schema({}));

const MIN_BYTE_LIMIT = 1024;

function positiveInteger(value: unknown, name: string, min = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`auto-memory: ${name} must be a positive safe integer`);
  }
  if (value < min) {
    throw new TypeError(`auto-memory: ${name} must be at least ${min}`);
  }
  return value;
}

function assertNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`auto-memory: ${name} must be a non-empty string`);
  }
  if (value.includes("\0")) {
    throw new TypeError(`auto-memory: ${name} must not contain NUL bytes`);
  }
  return value;
}

function assertOptionalProjectKey(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`auto-memory: ${name} must be a string`);
  }
  if (value.includes("\0")) {
    throw new TypeError(`auto-memory: ${name} must not contain NUL bytes`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  const validated = validateProjectKey(trimmed);
  if (validated === undefined) {
    throw new TypeError(
      `auto-memory: ${name} must be empty or a valid single directory segment`
    );
  }
  return validated;
}

function assertProjectRootMarker(value: unknown, name: string): string {
  const marker = assertNonEmptyString(value, name);
  const trimmed = marker.trim();
  if (
    trimmed === "." ||
    trimmed === ".." ||
    marker.includes("/") ||
    marker.includes("\\")
  ) {
    throw new TypeError(
      `auto-memory: ${name} must be a single name (not ".", "..", or a path containing "/" or "\\")`
    );
  }
  return marker;
}

function resolveDirs(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`auto-memory: ${name} must be an array of strings`);
  }
  return value.map((entry, index) => assertNonEmptyString(entry, `${name}[${index}]`));
}

function assertBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`auto-memory: ${name} must be a boolean`);
  }
  return value;
}

/**
 * Resolve one user rule directory entry.
 *
 * @param configured - absolute path, `~`-prefixed path, or a path relative to
 *   the DeepSeek Harness home (`$DSH_HOME`).
 * @param env - environment variables used to resolve `$DSH_HOME`.
 * @returns normalized absolute directory (blocked network paths are preserved
 *   unchanged so `RuleIndex` can report and skip them safely).
 */
export function resolveUserRuleDir(
  configured: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  assertNonEmptyString(configured, "userRuleDirs");
  if (isBlockedNetworkPath(configured)) return configured;
  const expanded = expandHomePath(configured);
  if (isBlockedNetworkPath(expanded)) return expanded;
  return resolve(isAbsolute(expanded) ? expanded : join(resolveDshHome(undefined, env), expanded));
}

/**
 * Resolve the configured memory root.
 *
 * @param configured - absolute path, `~`-prefixed path, or a path relative to
 *   the DeepSeek Harness home.
 * @param env - environment variables used to resolve `$DSH_HOME`.
 * @returns normalized absolute directory.
 */
export function resolveMemoryRoot(
  configured: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  assertNonEmptyString(configured, "root");
  if (/^[A-Za-z]:(?:[^/\\]|$)/u.test(configured.trim())) {
    throw new TypeError("auto-memory: root must not be a bare or drive-relative Windows drive path");
  }
  if (isBlockedNetworkPath(configured)) {
    throw new TypeError("auto-memory: root must not be a network path");
  }
  const expanded = expandHomePath(configured);
  if (isBlockedNetworkPath(expanded)) {
    throw new TypeError("auto-memory: root must not be a network path");
  }
  const resolved = resolve(
    isAbsolute(expanded) ? expanded : join(resolveDshHome(undefined, env), expanded)
  );
  if (isBlockedNetworkPath(resolved)) {
    throw new TypeError("auto-memory: root must not be a network path");
  }
  return resolved;
}

/**
 * Normalize configuration for direct `apply` calls. Loader-normalized config
 * already carries schema defaults; this function still validates every value so
 * a bad programmatic mount fails loudly instead of creating a half-working
 * memory store.
 */
export function resolveConfig(
  config?: Partial<ConfigShape> | null,
  env: NodeJS.ProcessEnv = process.env
): ResolvedConfig {
  const raw = { ...DEFAULT_CONFIG } as Record<keyof ConfigShape, unknown>;
  if (config !== null && config !== undefined) {
    for (const key of Object.keys(DEFAULT_CONFIG) as Array<keyof ConfigShape>) {
      if (config[key] !== undefined) {
        raw[key] = config[key];
      }
    }
  }
  const enabled = assertBoolean(raw.enabled, "enabled");
  const autoMemory = assertBoolean(raw.autoMemory, "autoMemory");
  const rules = assertBoolean(raw.rules, "rules");
  const root = assertNonEmptyString(raw.root, "root");
  const configProjectKey = assertOptionalProjectKey(raw.projectKey, "projectKey");

  const rawEnvDir = env.DSH_AUTO_MEMORY_DIR;
  if (typeof rawEnvDir === "string" && rawEnvDir.includes("\0")) {
    throw new TypeError("auto-memory: DSH_AUTO_MEMORY_DIR must not contain NUL bytes");
  }
  const envDir = typeof rawEnvDir === "string" ? rawEnvDir.trim() : "";
  const effectiveRoot = envDir.length > 0 ? envDir : root;
  const rootLabel = envDir.length > 0 ? "DSH_AUTO_MEMORY_DIR" : "root";

  const rawEnvProjectKey = env.DSH_AUTO_MEMORY_PROJECT_KEY;
  if (typeof rawEnvProjectKey === "string" && rawEnvProjectKey.includes("\0")) {
    throw new TypeError("auto-memory: DSH_AUTO_MEMORY_PROJECT_KEY must not contain NUL bytes");
  }
  const trimmedEnvProjectKey = typeof rawEnvProjectKey === "string" ? rawEnvProjectKey.trim() : "";
  let envProjectKey: string | undefined;
  if (trimmedEnvProjectKey.length > 0) {
    envProjectKey = validateProjectKey(trimmedEnvProjectKey);
    if (envProjectKey === undefined) {
      throw new TypeError(
        "auto-memory: DSH_AUTO_MEMORY_PROJECT_KEY must be a valid single directory segment"
      );
    }
  }

  const markers = Array.isArray(raw.projectRootMarkers)
    ? raw.projectRootMarkers.map((marker, index) =>
        assertProjectRootMarker(marker, `projectRootMarkers[${index}]`)
      )
    : (() => {
        throw new TypeError("auto-memory: projectRootMarkers must be an array of strings");
      })();

  if (isBlockedNetworkPath(effectiveRoot)) {
    throw new TypeError(`auto-memory: ${rootLabel} must not be a network path`);
  }
  const memoryRoot = resolveMemoryRoot(effectiveRoot, env);
  const memoryRootKey = normalizePathKey(memoryRoot);
  if (memoryRootKey === normalizePathKey(resolveDshHome(undefined, env))) {
    throw new TypeError(
      `auto-memory: ${rootLabel} must be a dedicated directory, not $DSH_HOME itself`
    );
  }
  if (memoryRootKey === normalizePathKey(homedir())) {
    throw new TypeError(
      `auto-memory: ${rootLabel} must be a dedicated directory, not the home directory itself`
    );
  }
  if (memoryRootKey === normalizePathKey(parse(memoryRoot).root)) {
    throw new TypeError(`auto-memory: ${rootLabel} must not be a filesystem root`);
  }

  const maxIndexBytes = positiveInteger(raw.maxIndexBytes, "maxIndexBytes", MIN_BYTE_LIMIT);
  const maxFileBytes = positiveInteger(raw.maxFileBytes, "maxFileBytes", MIN_BYTE_LIMIT);
  const maxRuleBytes = positiveInteger(raw.maxRuleBytes, "maxRuleBytes", MIN_BYTE_LIMIT);
  const maxRulesBytes = positiveInteger(raw.maxRulesBytes, "maxRulesBytes", MIN_BYTE_LIMIT);
  if (maxRulesBytes < maxRuleBytes) {
    throw new TypeError("auto-memory: maxRulesBytes must be at least maxRuleBytes");
  }
  const userRuleDirs = resolveDirs(raw.userRuleDirs, "userRuleDirs");
  const projectRuleDirs = resolveDirs(raw.projectRuleDirs, "projectRuleDirs");
  const ruleExcludes = resolveDirs(raw.ruleExcludes, "ruleExcludes").map((entry) => entry.trim());
  const resolvedUserRuleDirs = userRuleDirs.map((entry) => resolveUserRuleDir(entry, env));

  return {
    enabled,
    autoMemory,
    root,
    projectKey: envProjectKey ?? configProjectKey,
    ...(envProjectKey !== undefined ? { envProjectKey } : {}),
    memoryRoot,
    maxIndexBytes,
    maxIndexLines: positiveInteger(raw.maxIndexLines, "maxIndexLines"),
    maxFileBytes,
    maxFiles: positiveInteger(raw.maxFiles, "maxFiles"),
    projectRootMarkers: markers,
    inject: assertBoolean(raw.inject, "inject"),
    injectInSubagents: assertBoolean(raw.injectInSubagents, "injectInSubagents"),
    subagentMemory: assertBoolean(raw.subagentMemory, "subagentMemory"),
    guidance: assertBoolean(raw.guidance, "guidance"),
    rules,
    userRuleDirs,
    resolvedUserRuleDirs,
    projectRuleDirs,
    ruleExcludes,
    nestedRules: assertBoolean(raw.nestedRules, "nestedRules"),
    ruleImports: assertBoolean(raw.ruleImports, "ruleImports"),
    maxRuleBytes,
    maxRulesBytes,
    maxRules: positiveInteger(raw.maxRules, "maxRules"),
    autoMemoryEnabled: enabled && autoMemory && !isAutoMemoryEnvDisabled(env),
    rulesEnabled: enabled && rules
  };
}
