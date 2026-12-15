/**
 * Pure Markdown preprocessing utilities.
 */
/**
 * Strip HTML comments (`<!-- ... -->`, single-line and multi-line) outside
 * fenced code blocks and inline code spans.
 *
 * - Preserves original EOL style (`\r\n` vs `\n`) without leaking stray `\r`.
 * - Leaves unclosed `<!--` intact so broken syntax does not erase the rest of
 *   the document.
 * - Collapses excessive blank lines (and leading/trailing blank lines exposed
 *   by removed comments) cleanly outside fenced code blocks.
 */
export declare function stripHtmlComments(markdown: string): string;
