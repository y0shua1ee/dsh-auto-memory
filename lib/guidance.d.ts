export interface GuidanceOptions {
    memoryRoot?: string;
    maxIndexLines?: number;
    inject?: boolean;
    rules?: boolean;
    userRuleDirs?: readonly string[];
    resolvedUserRuleDirs?: readonly string[];
    projectRuleDirs?: readonly string[];
    subagentMemory?: boolean;
    nestedRules?: boolean;
}
/**
 * Build the stable system-prompt section that teaches the memory workflow.
 *
 * The exact project directory cannot be known here (one plugin instance serves
 * every session), so this text names the root and the tool contract; the
 * per-session injection carries the exact directory and index.
 */
export declare function buildGuidance(options?: GuidanceOptions): string;
