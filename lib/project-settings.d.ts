import type { DebugLogOptions } from "./debug.js";
/** Merged per-project DSH auto-memory settings loaded from `.dsh/auto-memory*.json`. */
export interface ProjectSettings {
    enabled?: boolean;
    autoMemory?: boolean;
    rules?: boolean;
    projectKey?: string;
    memoryDir?: string;
    ruleExcludes: string[];
    sources: string[];
}
/** Result of loading optional per-project DSH settings files. */
export interface LoadProjectSettingsResult {
    settings: ProjectSettings;
    warnings: string[];
}
/** Options accepted by `loadProjectSettings`. */
export interface LoadProjectSettingsOptions {
    signal?: AbortSignal;
    homeDir?: string;
    debug?: DebugLogOptions;
}
/**
 * Trim and validate an explicit `projectKey` as a single safe directory segment.
 *
 * Rejects empty values, path separators, NUL/control bytes, `.`, `..`, trailing
 * dots, Windows reserved device names (with or without extension), Windows
 * illegal filename characters, and UTF-8 byte lengths over 200.
 */
export declare function validateProjectKey(raw: string): string | undefined;
/**
 * Return `true` when `resolvedDir` is unsafe as a per-project memory directory:
 * empty, contains NUL bytes, is a blocked network path, is a filesystem root,
 * or points directly to the user's home directory.
 */
export declare function isUnsafeProjectMemoryDir(resolvedDir: string, homeDir?: string): boolean;
/**
 * Load optional per-project DSH settings from:
 * 1. `<projectRoot>/.dsh/auto-memory.json` (repo-shared)
 * 2. `<projectRoot>/.dsh/auto-memory.local.json` (user-local, takes precedence)
 *
 * Security boundaries:
 * - `memoryDir` in the repo-shared file is ALWAYS ignored with a warning so
 *   untrusted repositories cannot redirect memory writes.
 * - Symlinks for the repo-shared `.dsh/` directory or file that escape
 *   `projectRoot` are skipped safely.
 * - Malformed JSON, non-object roots, and invalid field values never throw;
 *   they emit warnings and structured debug logs and continue cleanly.
 */
export declare function loadProjectSettings(projectRoot: string, options?: LoadProjectSettingsOptions): Promise<LoadProjectSettingsResult>;
