import type { RuleScope } from "./types.js";
/** Message source kind used to recognize injected rule batches. */
export declare const RULE_MESSAGE_KIND = "auto-rules";
export interface Rule {
    key: string;
    path: string;
    scope: RuleScope;
    body: string;
    paths?: string[];
    matchers: RegExp[];
    digest: string;
    bytes: number;
}
export interface RuleIndexOptions {
    userRuleDirs: string[];
    projectRuleDirs: string[];
    maxRuleBytes: number;
    maxRules: number;
    maxRulesBytes: number;
}
export interface CollectInput {
    cwd: string;
    projectRoot: string;
    touchedPaths?: Iterable<string>;
    signal?: AbortSignal;
}
export interface CollectOptions {
    touchedPaths?: Iterable<string>;
    cwd?: string;
    signal?: AbortSignal;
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
 * Whether `rule` applies given the session's touched file paths.
 *
 * - Rules with explicit empty `paths: []` never match.
 * - Unconditional rules (`paths === undefined` and empty `matchers`) always apply.
 * - Scoped user rules match against `cwd`; scoped project rules match against `ruleRoot`.
 */
export declare function ruleMatchesTouched(rule: Pick<Rule, "scope" | "matchers"> & Partial<Pick<Rule, "paths">>, touched: Iterable<string>, cwd: string, ruleRoot: string): boolean;
/**
 * Discover and cache rule files from user and project roots.
 *
 * Files are re-stat'ed on every collection; content is read again only when
 * `mtimeMs`, `ctimeMs`, `size`, or `ino` changes. Local symlinks are followed
 * (for example, symlink-managed user rules under `~/.dsh/rules/`), while
 * network symlink targets and symlink cycles are blocked safely.
 */
export declare class RuleIndex {
    #private;
    readonly userRuleDirs: string[];
    readonly projectRuleDirs: string[];
    readonly maxRuleBytes: number;
    readonly maxRules: number;
    readonly maxRulesBytes: number;
    constructor({ userRuleDirs, projectRuleDirs, maxRuleBytes, maxRules, maxRulesBytes }: RuleIndexOptions);
    /**
     * Collect the rules visible to one session.
     *
     * Accepts either `{ cwd, projectRoot, touchedPaths?, signal? }` or
     * `(projectRoot, { touchedPaths?, cwd?, signal? })`.
     *
     * When `touchedPaths` is provided, rules are filtered with
     * `ruleMatchesTouched` BEFORE applying `maxRules` and `maxRulesBytes` so
     * unmatched conditional rules cannot crowd out unconditional or matched rules.
     */
    collect(input: CollectInput): Promise<CollectResult>;
    collect(projectRoot: string, options?: CollectOptions): Promise<CollectResult>;
}
export declare function renderRules(rules: RenderableRule[], maxBytes: number, warnings?: string[]): RenderedRules | undefined;
