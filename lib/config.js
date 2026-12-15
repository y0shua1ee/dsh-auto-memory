import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { expandHomePath, resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { normalizePathKey } from "./paths.js";
import { isBlockedNetworkPath } from "./rules.js";
/**
 * Plugin configuration.
 *
 * `root` and `userRuleDirs` entries are resolved against `$DSH_HOME` unless
 * they are absolute or start with `~`. All size limits are bytes; line limits
 * are used only when rendering the injected index, never when writing files.
 */
const fields = {
    root: z.string().default("auto-memory"),
    maxIndexBytes: z.number().step(1).min(1024).default(25600),
    maxIndexLines: z.number().step(1).min(1).default(200),
    maxFileBytes: z.number().step(1).min(1024).default(65536),
    maxFiles: z.number().step(1).min(1).default(200),
    projectRootMarkers: z.array(z.string()).default([".git"]),
    inject: z.boolean().default(true),
    injectInSubagents: z.boolean().default(false),
    guidance: z.boolean().default(true),
    rules: z.boolean().default(true),
    userRuleDirs: z.array(z.string()).default(["rules"]),
    projectRuleDirs: z.array(z.string()).default([".dsh/rules"]),
    maxRuleBytes: z.number().step(1).min(1024).default(65536),
    maxRulesBytes: z.number().step(1).min(1024).default(131072),
    maxRules: z.number().step(1).min(1).default(100)
};
const schema = z.object(fields);
const schemaMatchesShape = true;
void schemaMatchesShape;
export const Config = schema;
/** Schema defaults, used when `apply` is called directly with an incomplete config. */
export const DEFAULT_CONFIG = Object.freeze(schema({}));
const MIN_BYTE_LIMIT = 1024;
function positiveInteger(value, name, min = 1) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new TypeError(`auto-memory: ${name} must be a positive safe integer`);
    }
    if (value < min) {
        throw new TypeError(`auto-memory: ${name} must be at least ${min}`);
    }
    return value;
}
function assertNonEmptyString(value, name) {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw new TypeError(`auto-memory: ${name} must be a non-empty string`);
    }
    if (value.includes("\0")) {
        throw new TypeError(`auto-memory: ${name} must not contain NUL bytes`);
    }
    return value;
}
function assertProjectRootMarker(value, name) {
    const marker = assertNonEmptyString(value, name);
    const trimmed = marker.trim();
    if (trimmed === "." ||
        trimmed === ".." ||
        marker.includes("/") ||
        marker.includes("\\")) {
        throw new TypeError(`auto-memory: ${name} must be a single name (not ".", "..", or a path containing "/" or "\\")`);
    }
    return marker;
}
function resolveDirs(value, name) {
    if (!Array.isArray(value)) {
        throw new TypeError(`auto-memory: ${name} must be an array of strings`);
    }
    return value.map((entry, index) => assertNonEmptyString(entry, `${name}[${index}]`));
}
function assertBoolean(value, name) {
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
 * @returns normalized absolute directory (blocked network paths are preserved
 *   unchanged so `RuleIndex` can report and skip them safely).
 */
export function resolveUserRuleDir(configured) {
    assertNonEmptyString(configured, "userRuleDirs");
    if (isBlockedNetworkPath(configured))
        return configured;
    const expanded = expandHomePath(configured);
    if (isBlockedNetworkPath(expanded))
        return expanded;
    return resolve(isAbsolute(expanded) ? expanded : join(resolveDshHome(), expanded));
}
/**
 * Resolve the configured memory root.
 *
 * @param configured - absolute path, `~`-prefixed path, or a path relative to
 *   the DeepSeek Harness home.
 * @returns normalized absolute directory.
 */
export function resolveMemoryRoot(configured) {
    assertNonEmptyString(configured, "root");
    const expanded = expandHomePath(configured);
    return resolve(isAbsolute(expanded) ? expanded : join(resolveDshHome(), expanded));
}
/**
 * Normalize configuration for direct `apply` calls. Loader-normalized config
 * already carries schema defaults; this function still validates every value so
 * a bad programmatic mount fails loudly instead of creating a half-working
 * memory store.
 */
export function resolveConfig(config) {
    const raw = { ...DEFAULT_CONFIG };
    if (config !== null && config !== undefined) {
        for (const key of Object.keys(DEFAULT_CONFIG)) {
            if (config[key] !== undefined) {
                raw[key] = config[key];
            }
        }
    }
    const root = assertNonEmptyString(raw.root, "root");
    const markers = Array.isArray(raw.projectRootMarkers)
        ? raw.projectRootMarkers.map((marker, index) => assertProjectRootMarker(marker, `projectRootMarkers[${index}]`))
        : (() => {
            throw new TypeError("auto-memory: projectRootMarkers must be an array of strings");
        })();
    const memoryRoot = resolveMemoryRoot(root);
    const memoryRootKey = normalizePathKey(memoryRoot);
    if (memoryRootKey === normalizePathKey(resolveDshHome())) {
        throw new TypeError("auto-memory: root must be a dedicated directory, not $DSH_HOME itself");
    }
    if (memoryRootKey === normalizePathKey(homedir())) {
        throw new TypeError("auto-memory: root must be a dedicated directory, not the home directory itself");
    }
    if (memoryRootKey === normalizePathKey(parse(memoryRoot).root)) {
        throw new TypeError("auto-memory: root must not be a filesystem root");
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
    const resolvedUserRuleDirs = userRuleDirs.map((entry) => resolveUserRuleDir(entry));
    return {
        root,
        memoryRoot,
        maxIndexBytes,
        maxIndexLines: positiveInteger(raw.maxIndexLines, "maxIndexLines"),
        maxFileBytes,
        maxFiles: positiveInteger(raw.maxFiles, "maxFiles"),
        projectRootMarkers: markers,
        inject: assertBoolean(raw.inject, "inject"),
        injectInSubagents: assertBoolean(raw.injectInSubagents, "injectInSubagents"),
        guidance: assertBoolean(raw.guidance, "guidance"),
        rules: assertBoolean(raw.rules, "rules"),
        userRuleDirs,
        resolvedUserRuleDirs,
        projectRuleDirs,
        maxRuleBytes,
        maxRulesBytes,
        maxRules: positiveInteger(raw.maxRules, "maxRules")
    };
}
