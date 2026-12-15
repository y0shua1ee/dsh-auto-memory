import type { DefineToolOptions, InferArgs, InferValue } from "@deepseek-ai/dsh-tools";
import { MemoryStore } from "./store.js";
import type { Agent } from "./types.js";
declare const COMMANDS: readonly ["view", "create", "str_replace", "insert", "delete", "rename"];
declare const ACTIONS: readonly ["recalled", "listed", "saved", "updated", "deleted", "renamed"];
/** Maximum character length for a `notice` context summary (matches `@deepseek-ai/dsh-llm`). */
export declare const CONTEXT_SUMMARY_MAX_CHARS = 120;
export type MemoryToolCommand = (typeof COMMANDS)[number];
export type MemoryToolAction = (typeof ACTIONS)[number];
/** Per-session counters tracking memory reads and mutations. */
export interface MemorySessionActivity {
    recalled: number;
    saved: number;
    updated: number;
    deleted: number;
}
/** Structured activity event emitted after a successful `memory` tool call. */
export interface MemoryToolActivityEvent {
    command: MemoryToolCommand;
    path: string;
    newPath?: string;
    action: MemoryToolAction;
    sessionSummary?: string;
    scope?: string;
}
/** Compact lossless-JSON metadata projected by `output.presentationMeta`. */
export type MemoryToolPresentationMeta = {
    command: MemoryToolCommand;
    action: MemoryToolAction;
    path: string;
    newPath?: string;
    entryCount?: number;
    title: string;
    sessionSummary?: string;
};
/** A project resolved for the calling session. */
export interface MemoryProject {
    store: MemoryStore;
    scope?: string;
}
export type ProjectFor = (agent: Agent, signal?: AbortSignal) => Promise<MemoryProject>;
export interface MemoryToolConfig {
    projectFor: ProjectFor;
    inject?: boolean;
    memoryRootLabel?: string;
    onActivity?: (event: MemoryToolActivityEvent) => void;
}
export type BuildMemoryToolOptions = MemoryToolConfig;
declare const MEMORY_PARAMETERS: {
    readonly command: {
        readonly type: "string";
        readonly required: true;
        readonly enum: readonly ["view", "create", "str_replace", "insert", "delete", "rename"];
        readonly description: "Operation to perform.";
    };
    readonly path: {
        readonly type: "string";
        readonly description: "Virtual path such as /memories/MEMORY.md or /memories/prefer-pnpm.md. Required for every command except a root view.";
    };
    readonly file_text: {
        readonly type: "string";
        readonly description: "For create: the complete file content. A memory file starts with ---, name: <kebab-case>, description: <one line>, metadata:, type: <user|feedback|project|reference> (indented), ---, then the body. Creating MEMORY.md with empty text writes the standard index header.";
    };
    readonly old_str: {
        readonly type: "string";
        readonly description: "For str_replace: text that must occur exactly once in the file.";
    };
    readonly new_str: {
        readonly type: "string";
        readonly description: "For str_replace: replacement text; omit or pass an empty string to delete the matched text.";
    };
    readonly insert_line: {
        readonly type: "number";
        readonly description: "For insert: zero-based line index at which to insert; 0 inserts before the first line.";
    };
    readonly insert_text: {
        readonly type: "string";
        readonly description: "For insert: text to insert as one or more lines.";
    };
    readonly new_path: {
        readonly type: "string";
        readonly description: "For rename: the destination virtual path.";
    };
    readonly numbered: {
        readonly type: "boolean";
        readonly description: "For view of a file: prefix each line with its 1-based line number.";
    };
};
declare const MEMORY_OUTPUT_SCHEMA: {
    readonly type: "object";
    readonly additionalProperties: false;
    readonly properties: {
        readonly ok: {
            readonly type: "boolean";
            readonly required: true;
        };
        readonly output: {
            readonly type: "string";
            readonly required: true;
        };
        readonly path: {
            readonly type: "string";
        };
        readonly previousPath: {
            readonly type: "string";
        };
        readonly action: {
            readonly type: "string";
            readonly enum: readonly ["recalled", "listed", "saved", "updated", "deleted", "renamed"];
        };
        readonly sessionSummary: {
            readonly type: "string";
        };
        readonly changed: {
            readonly type: "boolean";
        };
        readonly bytes: {
            readonly type: "number";
        };
        readonly lines: {
            readonly type: "number";
        };
        readonly entries: {
            readonly type: "array";
            readonly items: {
                readonly type: "object";
                readonly additionalProperties: false;
                readonly properties: {
                    readonly path: {
                        readonly type: "string";
                        readonly required: true;
                    };
                    readonly kind: {
                        readonly type: "string";
                        readonly required: true;
                        readonly enum: readonly ["file", "directory"];
                    };
                    readonly bytes: {
                        readonly type: "number";
                        readonly required: true;
                    };
                };
            };
        };
    };
};
export type MemoryToolArgs = InferArgs<typeof MEMORY_PARAMETERS>;
export type MemoryToolResult = InferValue<typeof MEMORY_OUTPUT_SCHEMA>;
export type MemoryToolOptions = DefineToolOptions<typeof MEMORY_PARAMETERS, typeof MEMORY_OUTPUT_SCHEMA>;
/**
 * Bound a one-line context summary to `maxChars` UTF-16 code units, collapsing
 * line breaks and surrounding whitespace and ellipsizing overflow cleanly
 * without splitting a UTF-16 surrogate pair.
 */
export declare function boundContextSummary(text: string, maxChars?: number): string;
/**
 * Format cumulative per-session memory read/write counters into a concise UI
 * summary (e.g. `"Saved 1 memory"`, `"Recalled 2 memories"`,
 * `"Saved 1, recalled 2 memories"`). Returns `""` when all counts are zero.
 */
export declare function formatMemoryActivitySummary(counts: MemorySessionActivity): string;
/**
 * Build the `memory` tool definition options.
 *
 * The returned object is passed to `defineTool` by the plugin entry. Keeping it
 * free of `defineTool` imports lets the command semantics be tested without a
 * running harness.
 */
export declare function buildMemoryToolOptions({ projectFor, inject, memoryRootLabel, onActivity }: MemoryToolConfig): MemoryToolOptions;
export {};
