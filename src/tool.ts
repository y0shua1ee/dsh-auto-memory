import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type {
  DefineToolOptions,
  InferArgs,
  InferValue,
  ParameterSchemaSpec,
  ToolCallView,
  ToolRunContext,
  ValueSchemaSpec
} from "@deepseek-ai/dsh-tools";
import { INDEX_FILE, MemoryError, MemoryStore, VIRTUAL_ROOT } from "./store.js";
import type { ListEntry, ViewResult } from "./store.js";
import type { Agent } from "./types.js";

const COMMANDS = ["view", "create", "str_replace", "insert", "delete", "rename"] as const;

/** A project resolved for the calling session. */
export interface MemoryProject {
  store: MemoryStore;
}

export type ProjectFor = (agent: Agent, signal?: AbortSignal) => Promise<MemoryProject>;

export interface MemoryToolConfig {
  projectFor: ProjectFor;
  inject?: boolean;
  memoryRootLabel?: string;
}

const MEMORY_PARAMETERS = {
  command: {
    type: "string",
    required: true,
    enum: COMMANDS,
    description: "Operation to perform."
  },
  path: {
    type: "string",
    description: `Virtual path such as ${VIRTUAL_ROOT}/${INDEX_FILE} or ${VIRTUAL_ROOT}/prefer-pnpm.md. Required for every command except a root view.`
  },
  file_text: {
    type: "string",
    description:
      "For create: the complete file content. A memory file starts with ---, name: <kebab-case>, description: <one line>, metadata:, type: <user|feedback|project|reference> (indented), ---, then the body. Creating MEMORY.md with empty text writes the standard index header."
  },
  old_str: {
    type: "string",
    description: "For str_replace: text that must occur exactly once in the file."
  },
  new_str: {
    type: "string",
    description: "For str_replace: replacement text; omit or pass an empty string to delete the matched text."
  },
  insert_line: {
    type: "number",
    description: "For insert: zero-based line index at which to insert; 0 inserts before the first line."
  },
  insert_text: {
    type: "string",
    description: "For insert: text to insert as one or more lines."
  },
  new_path: {
    type: "string",
    description: "For rename: the destination virtual path."
  },
  numbered: {
    type: "boolean",
    description: "For view of a file: prefix each line with its 1-based line number."
  }
} as const satisfies ParameterSchemaSpec;

const MEMORY_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    ok: { type: "boolean", required: true },
    output: { type: "string", required: true },
    path: { type: "string" },
    changed: { type: "boolean" },
    bytes: { type: "number" },
    lines: { type: "number" },
    entries: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", required: true },
          kind: { type: "string", required: true, enum: ["file", "directory"] },
          bytes: { type: "number", required: true }
        }
      }
    }
  }
} as const satisfies ValueSchemaSpec;

export type MemoryToolArgs = InferArgs<typeof MEMORY_PARAMETERS>;

export type MemoryToolResult = InferValue<typeof MEMORY_OUTPUT_SCHEMA>;

export type MemoryToolOptions = DefineToolOptions<
  typeof MEMORY_PARAMETERS,
  typeof MEMORY_OUTPUT_SCHEMA
>;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new MemoryError(`${name} is required and must be a string`, "MEMORY_INVALID_ARGUMENT");
  }
  return value;
}

function renderListing(relativePath: string, entries: ListEntry[]): string {
  if (entries.length === 0) {
    return relativePath.length === 0
      ? `${VIRTUAL_ROOT} is empty. Create a memory file with memory create; it is indexed in ${VIRTUAL_ROOT}/${INDEX_FILE} automatically.`
      : `${VIRTUAL_ROOT}/${relativePath} is empty.`;
  }
  const files = entries.filter((entry) => entry.kind === "file");
  const bytes = files.reduce((total, entry) => total + entry.bytes, 0);
  const heading = relativePath.length === 0 ? VIRTUAL_ROOT : `${VIRTUAL_ROOT}/${relativePath}`;
  const lines = [`${heading} (${files.length} ${files.length === 1 ? "file" : "files"}, ${formatBytes(bytes)})`];
  for (const entry of entries) {
    const suffix = entry.kind === "directory" ? "/" : ` (${formatBytes(entry.bytes)})`;
    lines.push(`- ${entry.path}${suffix}`);
  }
  return lines.join("\n");
}

function indexNote({
  indexed,
  indexWarning,
  action
}: {
  indexed: boolean;
  indexWarning?: string;
  action: string;
}): string {
  if (indexWarning !== undefined) return indexWarning;
  if (indexed) return `Updated MEMORY.md (${action}).`;
  return `MEMORY.md already links this file (${action}).`;
}

function frontmatterNote(problems: string[] | undefined): string[] {
  return problems !== undefined && problems.length > 0
    ? [`Frontmatter: ${problems.join("; ")}. Fix it with str_replace, or rename the file when the name and path disagree.`]
    : [];
}

function editIndexNote({ indexed, indexWarning }: { indexed?: boolean; indexWarning?: string }): string[] {
  if (indexWarning !== undefined) return [indexWarning];
  return indexed ? ["Updated its MEMORY.md line to match the new frontmatter."] : [];
}

function budgetNote(warning: string | undefined): string[] {
  return warning !== undefined && warning.length > 0 ? [warning] : [];
}

function formatNumberedContent(content: string): string {
  if (content.length === 0) return "";
  const trimmed = content.endsWith("\r\n")
    ? content.slice(0, -2)
    : content.endsWith("\n")
      ? content.slice(0, -1)
      : content;
  return trimmed
    .split(/\r?\n/u)
    .map((line, index) => `${String(index + 1).padStart(4, " ")}: ${line}`)
    .join("\n");
}

async function viewToolOutput(
  store: MemoryStore,
  relativePath: string,
  numbered: boolean,
  signal?: AbortSignal
): Promise<MemoryToolResult> {
  const result: ViewResult = await store.view(relativePath, signal);
  if (result.kind === "directory") {
    return {
      ok: true,
      output: renderListing(relativePath, result.entries),
      path: relativePath.length === 0 ? VIRTUAL_ROOT : `${VIRTUAL_ROOT}/${relativePath}`,
      entries: result.entries
    };
  }
  const output = numbered ? formatNumberedContent(result.content) : result.content;
  return {
    ok: true,
    output,
    path: `${VIRTUAL_ROOT}/${relativePath}`,
    bytes: result.bytes,
    lines: result.lines
  };
}

/**
 * Build the `memory` tool definition options.
 *
 * The returned object is passed to `defineTool` by the plugin entry. Keeping it
 * free of `defineTool` imports lets the command semantics be tested without a
 * running harness.
 */
export function buildMemoryToolOptions({
  projectFor,
  inject = true,
  memoryRootLabel = "~/.dsh/auto-memory"
}: MemoryToolConfig): MemoryToolOptions {
  const indexBehavior = inject
    ? "is the index loaded into future sessions"
    : "is the index (automatic session injection is disabled; read it with memory view when needed)";
  return {
    name: "memory",
    description:
      `Read and maintain this project's persistent memory, stored outside the repository under ${memoryRootLabel}. ` +
      `Paths are virtual: /memories is the directory and /memories/MEMORY.md ${indexBehavior}. ` +
      "Use view to list or read, create for a new .md file, str_replace to change exactly one occurrence, insert to add lines, delete to remove a file, and rename to move one. " +
      "Each memory file holds one fact, is named <name>.md, and starts with frontmatter: name, description, and metadata.type (user, feedback, project, or reference). " +
      "Save durable preferences, corrections, decisions, constraints, and pitfalls; never save secrets or transient task state.",
    parameters: MEMORY_PARAMETERS,
    output: {
      schema: MEMORY_OUTPUT_SCHEMA,
      render: (_args: MemoryToolArgs, value: MemoryToolResult): ContentBlock[] => [
        { type: "text", text: value.output }
      ]
    },
    presentCall: (args: MemoryToolArgs): ToolCallView => ({
      card: "generic",
      title: args.command === "view" ? "Read project memory" : `${args.command} project memory`,
      kind: args.command === "view" ? "read" : "other",
      rawInput: typeof args.path === "string" ? args.path : VIRTUAL_ROOT
    }),
    execute: async (args: MemoryToolArgs, exec: ToolRunContext): Promise<MemoryToolResult> => {
      exec.signal?.throwIfAborted();
      const agent = exec.agent;
      if (agent === undefined) {
        throw new MemoryError("memory requires a calling agent", "MEMORY_NO_AGENT");
      }
      const project = await projectFor(agent, exec.signal);
      exec.signal?.throwIfAborted();
      const store = project.store;
      const command = args.command;
      if (command === "view") {
        return viewToolOutput(
          store,
          MemoryStore.parseVirtualPath(args.path === undefined ? VIRTUAL_ROOT : args.path),
          args.numbered === true,
          exec.signal
        );
      }
      const relativePath = MemoryStore.parseVirtualPath(requireString(args.path, "path"));
      if (command === "create") {
        const fileText = args.file_text === undefined ? "" : requireString(args.file_text, "file_text");
        const result = await store.create(relativePath, fileText, exec.signal);
        const output = [
          `Created ${result.path} (${formatBytes(result.bytes)}, ${result.lines} lines).`,
          result.indexWarning ??
            (relativePath === INDEX_FILE
              ? "This is the index injected into future sessions."
              : indexNote({ ...result, action: "created" })),
          ...frontmatterNote(result.frontmatterProblems),
          ...budgetNote(result.indexBudgetWarning)
        ].join("\n");
        return { ok: true, output, path: result.path, changed: true, bytes: result.bytes, lines: result.lines };
      }
      if (command === "str_replace") {
        const oldStr = requireString(args.old_str, "old_str");
        const newStr = args.new_str === undefined ? "" : requireString(args.new_str, "new_str");
        const result = await store.strReplace(relativePath, oldStr, newStr, exec.signal);
        return {
          ok: true,
          output: [
            `Edited ${result.path} (${formatBytes(result.bytes)}, ${result.lines} lines).`,
            ...editIndexNote(result),
            ...frontmatterNote(result.frontmatterProblems),
            ...budgetNote(result.indexBudgetWarning)
          ].join("\n"),
          path: result.path,
          changed: true,
          bytes: result.bytes,
          lines: result.lines
        };
      }
      if (command === "insert") {
        const insertText = requireString(args.insert_text, "insert_text");
        // The store owns insert_line validation (safe, non-negative integer).
        const result = await store.insert(relativePath, args.insert_line, insertText, exec.signal);
        return {
          ok: true,
          output: [
            `Inserted text at line ${result.insertedAt} in ${result.path} (${formatBytes(result.bytes)}, ${result.lines} lines).`,
            ...editIndexNote(result),
            ...frontmatterNote(result.frontmatterProblems),
            ...budgetNote(result.indexBudgetWarning)
          ].join("\n"),
          path: result.path,
          changed: true,
          bytes: result.bytes,
          lines: result.lines
        };
      }
      if (command === "delete") {
        const result = await store.delete(relativePath, exec.signal);
        const output = [
          `Deleted ${result.path}.`,
          result.indexWarning ?? (result.indexed ? "Removed its MEMORY.md index line." : "No MEMORY.md index line referenced it."),
          ...budgetNote(result.indexBudgetWarning)
        ].join("\n");
        return { ok: true, output, path: result.path, changed: true };
      }
      if (command === "rename") {
        const newPath = requireString(args.new_path, "new_path");
        const result = await store.rename(relativePath, MemoryStore.parseVirtualPath(newPath), exec.signal);
        const output = [
          `Renamed ${result.previousPath} to ${result.path}.`,
          result.indexWarning ?? (result.indexed ? "Updated its MEMORY.md link." : "No MEMORY.md link referenced it."),
          ...frontmatterNote(result.frontmatterProblems),
          ...budgetNote(result.indexBudgetWarning)
        ].join("\n");
        return { ok: true, output, path: result.path, changed: true };
      }
      throw new MemoryError(`unknown command ${JSON.stringify(command)}`, "MEMORY_INVALID_ARGUMENT");
    }
  };
}
