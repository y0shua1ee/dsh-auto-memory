/**
 * Pure structured debug logging and environment flag helpers.
 *
 * Callers must pass metadata only — never raw memory or rule file bodies.
 */
/** Optional runtime hooks for `debugLog` (useful for testing without mutating globals). */
export interface DebugLogOptions {
    env?: NodeJS.ProcessEnv;
    write?: (line: string) => void;
}
/**
 * Parse a boolean environment flag.
 *
 * Returns `true` only for trimmed, case-insensitive `"1"`, `"true"`, `"yes"`,
 * or `"on"`; returns `false` for everything else.
 */
export declare function parseEnvFlag(value: string | undefined): boolean;
/** Whether structured auto-memory debug logging is enabled via `DSH_AUTO_MEMORY_DEBUG`. */
export declare function isDebugEnabled(env?: NodeJS.ProcessEnv): boolean;
/** Whether auto-memory is globally disabled via `DSH_AUTO_MEMORY_DISABLE`. */
export declare function isAutoMemoryEnvDisabled(env?: NodeJS.ProcessEnv): boolean;
/**
 * Emit a single structured debug log line when `DSH_AUTO_MEMORY_DEBUG` is enabled.
 *
 * Format: `[dsh-auto-memory] <event>` (plus ` <json>` when fields are present) + `\n`.
 * Never throws, even on circular objects, BigInts, throwing getters, or writer errors.
 */
export declare function debugLog(event: string, fields?: Record<string, unknown>, options?: DebugLogOptions): void;
