type ShellKind = "bash" | "pwsh";
/** Options for `extractReadOnlyShellPaths`. */
export interface ExtractReadOnlyShellPathsOptions {
    shell: ShellKind;
    cwd: string;
}
/**
 * Conservatively extract resolved file paths inspected by read-only shell
 * commands (`bash` or `pwsh`), tracking sequential `cd` / `Set-Location`
 * transitions and skipping write redirections, flags, globs, env vars, URLs,
 * `/dev/null`, and blocked network paths.
 */
export declare function extractReadOnlyShellPaths(command: string, options: ExtractReadOnlyShellPathsOptions): string[];
/**
 * Extract resolved file paths from `apply_patch` patch headers
 * (`*** Update File:`, `*** Add File:`, `*** Delete File:`, `*** Move to:`).
 */
export declare function extractApplyPatchPaths(patchInput: string, cwd: string): string[];
export {};
