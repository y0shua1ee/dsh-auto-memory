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
}
export interface RenderedMemory {
    text: string;
    digest: string;
    truncated: boolean;
}
/**
 * Render an explicit override snapshot when `MEMORY.md` becomes empty after a
 * previously injected non-empty snapshot, so the model does not keep relying
 * on stale entries from earlier in the session.
 */
export declare function renderClearedMemoryContext(memoryDir: string): string;
/**
 * Render the injected `MEMORY.md` snapshot.
 *
 * The text is framed as a system reminder, escaped so untrusted content can
 * never close or forge the frame, bounded by both a line and a byte budget,
 * and hashed. The hash identifies the exact rendered snapshot, so a resumed or
 * compacted session can tell whether this snapshot is still visible.
 */
export declare function renderMemoryContext({ content, memoryDir, projectKey, maxBytes, maxLines, replacePrevious, sourceTruncated, warnings }: RenderMemoryInput): RenderedMemory;
