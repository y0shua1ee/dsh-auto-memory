/**
 * Parse frontmatter for DSH rule files under `.dsh/rules/` and `~/.dsh/rules/`.
 *
 * Only `paths` is meaningful here; every other frontmatter field is ignored.
 *
 * Semantics of `ParsedRule.paths`:
 * - `paths: undefined` — omitted, null, or malformed YAML frontmatter; the rule
 *   loads unconditionally.
 * - `paths: []` — explicit empty array (`paths: []`); the rule is conditional
 *   and matches no files.
 * - `paths: [...]` — conditional rule matching files that satisfy any glob.
 */
export interface ParsedRule {
    /**
     * Optional glob patterns scoping the rule.
     * - `undefined`: unconditional rule (no `paths` field, or malformed YAML fallback).
     * - `[]`: explicit empty `paths: []` (conditional rule matching nothing).
     * - non-empty array: conditional rule matching any listed pattern.
     */
    paths?: string[];
    body: string;
    /** Short diagnostic reason when malformed frontmatter degraded to unconditional loading. */
    parseError?: string;
}
/** Alias for `ParsedRule` kept for frontmatter consumers. */
export type ParsedRuleFrontmatter = ParsedRule;
/**
 * Read the rule body and its optional path patterns.
 */
export declare function parseRule(content: string): ParsedRule;
