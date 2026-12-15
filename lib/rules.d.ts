import type { DebugLogOptions } from "./debug.js";
import type { RuleScope } from "./types.js";
/** Message source kind used to recognize injected rule batches. */
export declare const RULE_MESSAGE_KIND = "auto-rules";
/** Maximum source file size (4 MiB) allowed for a rule file or imported file. */
export declare const MAX_SOURCE_BYTES: number;
export interface Rule {
    key: string;
    path: string;
    scope: RuleScope;
    /** Path-matching base directory for nested subdirectory project rules. */
    ruleRoot?: string;
    body: string;
    paths?: string[];
    matchers: RegExp[];
    digest: string;
    bytes: number;
}
/** Alias for `Rule` kept for consumers referring to rule entries. */
export type RuleEntry = Rule;
export interface RuleIndexOptions {
    userRuleDirs: string[];
    projectRuleDirs: string[];
    maxRuleBytes: number;
    maxRules: number;
    maxRulesBytes: number;
    ruleExcludes?: readonly string[];
    nestedRules?: boolean;
    ruleImports?: boolean;
    debug?: DebugLogOptions;
}
export interface CollectInput {
    cwd: string;
    projectRoot: string;
    touchedPaths?: Iterable<string>;
    ruleExcludes?: readonly string[];
    signal?: AbortSignal;
    debug?: DebugLogOptions;
}
export interface CollectOptions {
    touchedPaths?: Iterable<string>;
    cwd?: string;
    ruleExcludes?: readonly string[];
    signal?: AbortSignal;
    debug?: DebugLogOptions;
}
export interface CollectResult {
    rules: Rule[];
    warnings: string[];
}
/** The subset of a rule that rendering needs. */
export interface RenderableRule {
    key: string;
    path: string;
    scope: RuleScope;
    body: string;
    digest: string;
}
export interface RenderedRules {
    text: string;
    digest: string;
    rules: RenderableRule[];
}
/**
 * Return `true` when `target` points to a network filesystem path that must be
 * blocked before any `lstat`/`stat`/`realpath`/`readFile` call to avoid
 * network I/O or Windows NTLM credential leakage.
 *
 * Blocks UNC paths (`\\server\share`, `//server/share`, `\\?\UNC\...`) except
 * local WSL shares (`\\wsl$\...` and `\\wsl.localhost\...`), as well as POSIX
 * automount roots (`/net/...` and `/Network/...`).
 */
export declare function isBlockedNetworkPath(target: string): boolean;
/**
 * Return the POSIX relative path from `root` to `target` when `target` is
 * inside `root` (and not `root` itself), or `undefined` when it escapes.
 */
export declare function relativeInsideRoot(root: string, target: string): string | undefined;
/**
 * Format a compact one-line UI notice summary for loaded rules.
 */
export declare function formatRulesLoadedSummary(rules: readonly Pick<RuleEntry, "scope">[]): string;
/**
 * Whether `rule` applies given the session's touched file paths.
 *
 * - Rules with explicit empty `paths: []` never match.
 * - Unconditional rules (`paths === undefined` and empty `matchers`) always apply.
 * - Scoped user rules match against `cwd`; scoped project rules match against
 *   `rule.ruleRoot ?? ruleRoot`.
 */
export declare function ruleMatchesTouched(rule: Pick<Rule, "scope" | "matchers"> & Partial<Pick<Rule, "paths" | "ruleRoot">>, touched: Iterable<string>, cwd: string, ruleRoot: string): boolean;
/**
 * Discover and cache rule files from user, project, and (lazily) nested
 * subdirectory roots.
 *
 * Files (and any `@import` dependencies) are re-stat'ed on every collection;
 * content is read again only when `mtimeMs`, `ctimeMs`, `size`, `ino`, or
 * symlink targets change. Local symlinks are followed (for example,
 * symlink-managed user rules under `~/.dsh/rules/`), while network symlink
 * targets and symlink cycles are blocked safely.
 */
export declare class RuleIndex {
    #private;
    readonly userRuleDirs: string[];
    readonly projectRuleDirs: string[];
    readonly maxRuleBytes: number;
    readonly maxRules: number;
    readonly maxRulesBytes: number;
    readonly ruleExcludes: readonly string[];
    readonly nestedRules: boolean;
    readonly ruleImports: boolean;
    constructor({ userRuleDirs, projectRuleDirs, maxRuleBytes, maxRules, maxRulesBytes, ruleExcludes, nestedRules, ruleImports, debug }: RuleIndexOptions);
    /**
     * Collect the rules visible to one session.
     *
     * Accepts either `{ cwd, projectRoot, touchedPaths?, ruleExcludes?, signal?, debug? }`
     * or `(projectRoot, { touchedPaths?, cwd?, ruleExcludes?, signal?, debug? })`.
     *
     * When `touchedPaths` is provided, nested subdirectory rules are lazily
     * discovered for ancestor directories between `projectRoot` and each touched
     * file, and rules are filtered with `ruleMatchesTouched` BEFORE applying
     * `maxRules` and `maxRulesBytes` so unmatched conditional rules cannot crowd
     * out unconditional or matched rules.
     */
    collect(input: CollectInput): Promise<CollectResult>;
    collect(projectRoot: string, options?: CollectOptions): Promise<CollectResult>;
}
export declare function renderRules(rules: RenderableRule[], maxBytes: number, warnings?: string[], debugOpts?: DebugLogOptions): RenderedRules | undefined;
