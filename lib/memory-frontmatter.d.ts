/**
 * Parse the frontmatter of one DSH auto-memory file:
 *
 * ```markdown
 * ---
 * name: prefer-pnpm
 * description: The user wants pnpm, never npm, in this repo
 * metadata:
 *   type: feedback
 *   modified: 2026-01-02T03:04:05.000Z
 * ---
 * ```
 *
 * Only flat top-level `key: value` scalars and direct children of the
 * `metadata:` block (`metadata.type`, `metadata.modified`) are read. Anything
 * unparsable yields no fields, so a malformed file still loads as plain text.
 */
/** Memory taxonomy supported by DSH auto-memory. */
export declare const MEMORY_TYPES: readonly ["user", "feedback", "project", "reference"];
export type MemoryType = (typeof MEMORY_TYPES)[number];
/** Memory names share DSH's skill-name shape so `[[name]]` maps to `name.md`. */
export declare const MEMORY_NAME: RegExp;
/** One parsed memory file. */
export interface ParsedMemory {
    frontmatter: boolean;
    name?: string;
    description?: string;
    type?: string;
    modified?: string;
    body: string;
}
/** One stable frontmatter problem code plus a readable message. */
export interface MemoryIssue {
    code: string;
    message: string;
}
/**
 * Read a memory file's frontmatter fields and body.
 */
export declare function parseMemory(content: string): ParsedMemory;
/**
 * Describe each frontmatter problem as a stable code plus a readable message.
 *
 * Codes stay stable when only the offending value changes, so callers can tell
 * "the same problem still exists" from "this edit introduced a new problem".
 */
export declare function memoryFrontmatterIssues(parsed: ParsedMemory, fileStem?: string, filePath?: string): MemoryIssue[];
/**
 * List what a topic file's frontmatter is missing, for a non-blocking hint.
 */
export declare function memoryFrontmatterProblems(parsed: ParsedMemory, fileStem?: string, filePath?: string): string[];
/**
 * Record the write time in the `metadata.modified` frontmatter field.
 *
 * A file without frontmatter is left untouched. An existing `metadata.modified`
 * entry is updated in place (preserving indentation); if `metadata:` exists
 * without `modified`, `modified` is inserted using the block's child indent;
 * if frontmatter has no `metadata:` block, a new `metadata:` block with
 * `modified` is appended. Line endings, BOM, and every other line are preserved.
 */
export declare function touchModified(content: string, now?: Date): string;
