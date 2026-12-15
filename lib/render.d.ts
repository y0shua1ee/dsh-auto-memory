export interface RenderMemoryInput {
    content: string;
    memoryDir: string;
    projectKey: string;
    maxBytes: number;
    maxLines: number;
    replacePrevious?: boolean;
    /** The on-disk index was larger than the safety cap and only its start was read. */
    sourceTruncated?: boolean;
    /** Optional non-fatal warnings to append inside the reminder frame. */
    warnings?: string[];
    /** Optional subagent scope when rendering isolated subagent auto-memory. */
    subagentScope?: string;
}
export interface RenderedMemory {
    text: string;
    digest: string;
    truncated: boolean;
}
/**
 * Count meaningful memory entries in a `MEMORY.md` index after stripping HTML
 * comments outside code blocks/inline code.
 *
 * Counts markdown bullet lines (`/^\s*[-*+]\s+\S/u`); when no bullets are
 * present, falls back to counting non-empty, non-heading lines so custom
 * index formats still report an accurate positive count. Returns `0` for an
 * empty, heading-only, or comment-only index.
 */
export declare function countIndexEntries(markdown: string): number;
/**
 * Format a one-line UI notice summary for an injected memory snapshot.
 */
export declare function formatMemoryRecallSummary(entryCount: number, scope?: string): string;
/**
 * Format a one-line UI notice summary for a cleared memory index snapshot.
 */
export declare function formatMemoryClearedSummary(scope?: string): string;
/**
 * Render an explicit override snapshot when `MEMORY.md` becomes empty after a
 * previously injected non-empty snapshot, so the model does not keep relying
 * on stale entries from earlier in the session.
 */
export declare function renderClearedMemoryContext(memoryDir: string, subagentScope?: string): string;
/**
 * Render the injected `MEMORY.md` snapshot.
 *
 * HTML comments outside fenced code blocks and inline code are stripped before
 * line/byte budgeting so index instructions and user comments never consume
 * prompt budget. The text is framed as a system reminder, escaped so untrusted
 * content can never close or forge the frame, bounded by both a line and a
 * byte budget, and hashed. The hash identifies the exact rendered snapshot, so
 * a resumed or compacted session can tell whether this snapshot is still
 * visible.
 */
export declare function renderMemoryContext({ content, memoryDir, projectKey, maxBytes, maxLines, replacePrevious, sourceTruncated, warnings, subagentScope }: RenderMemoryInput): RenderedMemory;
