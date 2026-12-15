/** Every plugin option after schema defaults are applied. */
export interface ConfigShape {
    root: string;
    maxIndexBytes: number;
    maxIndexLines: number;
    maxFileBytes: number;
    maxFiles: number;
    projectRootMarkers: string[];
    inject: boolean;
    injectInSubagents: boolean;
    guidance: boolean;
    rules: boolean;
    userRuleDirs: string[];
    projectRuleDirs: string[];
    maxRuleBytes: number;
    maxRulesBytes: number;
    maxRules: number;
}
/**
 * The callable part of the Schemastery schema. Declaring `Config` through this
 * local type keeps the published declarations free of schemastery types; DSH
 * still receives the real schema object at runtime.
 */
export interface ConfigSchema {
    (config?: Partial<ConfigShape> | null): ConfigShape;
}
export declare const Config: ConfigSchema;
/** Validated configuration with resolved absolute DSH paths. */
export interface ResolvedConfig extends ConfigShape {
    memoryRoot: string;
    resolvedUserRuleDirs: string[];
}
/** Schema defaults, used when `apply` is called directly with an incomplete config. */
export declare const DEFAULT_CONFIG: Readonly<ConfigShape>;
/**
 * Resolve one user rule directory entry.
 *
 * @param configured - absolute path, `~`-prefixed path, or a path relative to
 *   the DeepSeek Harness home (`$DSH_HOME`).
 * @returns normalized absolute directory (blocked network paths are preserved
 *   unchanged so `RuleIndex` can report and skip them safely).
 */
export declare function resolveUserRuleDir(configured: string): string;
/**
 * Resolve the configured memory root.
 *
 * @param configured - absolute path, `~`-prefixed path, or a path relative to
 *   the DeepSeek Harness home.
 * @returns normalized absolute directory.
 */
export declare function resolveMemoryRoot(configured: string): string;
/**
 * Normalize configuration for direct `apply` calls. Loader-normalized config
 * already carries schema defaults; this function still validates every value so
 * a bad programmatic mount fails loudly instead of creating a half-working
 * memory store.
 */
export declare function resolveConfig(config?: Partial<ConfigShape> | null): ResolvedConfig;
