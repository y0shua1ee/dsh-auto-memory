/**
 * Small glob matcher for rule `paths` patterns.
 *
 * Supports `*`, `**`, `?`, brace expansion (`{a,b}`), trailing-slash directory
 * patterns (`docs/`), and character classes (`[abc]`, `[!abc]`). Patterns are
 * relative to the rule's base directory and use `/` separators on every
 * platform.
 *
 * Compiled globs evaluate with a linear-time O(N·M) Thompson NFA over the
 * parsed token stream, eliminating catastrophic RegExp backtracking on any
 * combination of single-segment or recursive wildcards.
 */
export interface GlobOptions {
    /** Override case sensitivity (defaults to `process.platform === "win32"`). */
    caseInsensitive?: boolean;
}
/**
 * Expand brace alternatives across all patterns of a single rule under a shared
 * budget (at most 1,000 expanded patterns and 4 MiB total UTF-8 bytes).
 *
 * When expansion overflows either limit, the unexpanded original patterns are
 * returned verbatim instead of a truncated partial expansion.
 */
export declare function expandRulePaths(patterns: readonly string[]): string[];
/**
 * Expand brace alternatives for one pattern with a hard pattern-count (1,000)
 * and total UTF-8 size (4 MiB) budget. A pattern over budget is returned
 * unexpanded, so its literal braces match nothing rather than consuming
 * unbounded memory.
 */
export declare function expandBraces(pattern: string): string[];
/**
 * Compile one glob pattern into an anchored linear-time matcher (`RegExp`
 * subclass).
 *
 * Invalid character-class syntax or oversized patterns fail closed to a
 * never-matching expression instead of throwing.
 */
export declare function compileGlob(pattern: string, options?: GlobOptions): RegExp;
/**
 * Test one `/`-separated relative path against a glob.
 */
export declare function matchGlob(path: string, pattern: string, options?: GlobOptions): boolean;
