import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type {
  DefineToolOptions,
  GenericCallView,
  GenericResultView,
  InferArgs,
  InferValue,
  ParameterSchemaSpec,
  ToolCallKind,
  ToolCallView,
  ToolResult,
  ToolResultView,
  ToolRunContext,
  ValueSchemaSpec
} from "@deepseek-ai/dsh-tools";
import { INDEX_FILE, MemoryError, MemoryStore, VIRTUAL_ROOT } from "./store.js";
import type { ListEntry, ViewResult } from "./store.js";
import type { Agent } from "./types.js";

const COMMANDS = ["view", "create", "str_replace", "insert", "delete", "rename"] as const;
const ACTIONS = ["recalled", "listed", "saved", "updated", "deleted", "renamed"] as const;
const INDEX_VIRTUAL_PATH = `${VIRTUAL_ROOT}/${INDEX_FILE}`;

/** Maximum character length for a `notice` context summary (matches `@deepseek-ai/dsh-llm`). */
export const CONTEXT_SUMMARY_MAX_CHARS = 120;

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
    previousPath: { type: "string" },
    action: { type: "string", enum: ACTIONS },
    sessionSummary: { type: "string" },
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

/**
 * Bound a one-line context summary to `maxChars` UTF-16 code units, collapsing
 * line breaks and surrounding whitespace and ellipsizing overflow cleanly
 * without splitting a UTF-16 surrogate pair.
 */
export function boundContextSummary(
  text: string,
  maxChars: number = CONTEXT_SUMMARY_MAX_CHARS
): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  const limit = Number.isFinite(maxChars) ? Math.floor(maxChars) : CONTEXT_SUMMARY_MAX_CHARS;
  if (limit <= 0) return "";
  if (normalized.length <= limit) return normalized;
  if (limit === 1) return "…";
  let end = limit - 1;
  const lastCode = normalized.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return `${normalized.slice(0, end)}…`;
}

function sanitizeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Format cumulative per-session memory read/write counters into a concise UI
 * summary (e.g. `"Saved 1 memory"`, `"Recalled 2 memories"`,
 * `"Saved 1, recalled 2 memories"`). Returns `""` when all counts are zero.
 */
export function formatMemoryActivitySummary(counts: MemorySessionActivity): string {
  const parts: Array<{ verb: string; count: number }> = [];
  const saved = sanitizeCount(counts.saved);
  const updated = sanitizeCount(counts.updated);
  const deleted = sanitizeCount(counts.deleted);
  const recalled = sanitizeCount(counts.recalled);
  if (saved > 0) parts.push({ verb: "saved", count: saved });
  if (updated > 0) parts.push({ verb: "updated", count: updated });
  if (deleted > 0) parts.push({ verb: "deleted", count: deleted });
  if (recalled > 0) parts.push({ verb: "recalled", count: recalled });
  if (parts.length === 0) return "";
  const formatted = parts.map((part, index) => {
    const label = index === 0 ? part.verb[0].toUpperCase() + part.verb.slice(1) : part.verb;
    return `${label} ${part.count}`;
  });
  const lastCount = parts[parts.length - 1].count;
  const noun = lastCount === 1 ? "memory" : "memories";
  return `${formatted.join(", ")} ${noun}`;
}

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

function displayVirtualPath(rawPath: unknown, fallback: string = VIRTUAL_ROOT): string {
  if (typeof rawPath !== "string") return fallback;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return fallback;
  const collapsed = trimmed.replace(/\/+/gu, "/");
  if (collapsed === "/") return "/";
  const normalized = collapsed.replace(/\/+$/u, "");
  return normalized.length === 0 ? "/" : normalized;
}

function isIndexVirtualPath(virtualPath: string): boolean {
  return virtualPath === INDEX_VIRTUAL_PATH;
}

function isDirectoryViewPath(rawPath: unknown): boolean {
  if (rawPath === undefined) return true;
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.endsWith("/")) return true;
  const normalized = displayVirtualPath(trimmed);
  if (normalized === VIRTUAL_ROOT) return true;
  return !normalized.toLowerCase().endsWith(".md");
}

function countTopicEntries(entries: readonly ListEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.kind === "file" && !isIndexVirtualPath(entry.path)) {
      count += 1;
    }
  }
  return count;
}

function formatListedCountTitle(entryCount: number): string {
  return entryCount === 1 ? "Listed 1 memory" : `Listed ${entryCount} memories`;
}

function presentMemoryCall(args: MemoryToolArgs): GenericCallView {
  const command = args.command;
  const path = displayVirtualPath(args.path);
  let kind: ToolCallKind = "other";
  let title: string;
  let rawInput: string = path;

  if (command === "view") {
    kind = "read";
    if (isDirectoryViewPath(args.path)) {
      title = `List ${path}`;
    } else if (isIndexVirtualPath(path)) {
      title = `Read ${path}`;
    } else {
      title = `Recall ${path}`;
    }
  } else if (command === "create") {
    kind = "edit";
    title = `Save ${path}`;
  } else if (command === "str_replace" || command === "insert") {
    kind = "edit";
    title = `Update ${path}`;
  } else if (command === "delete") {
    kind = "delete";
    title = `Delete ${path}`;
  } else if (command === "rename") {
    kind = "move";
    const newPath =
      typeof args.new_path === "string" && args.new_path.trim().length > 0
        ? displayVirtualPath(args.new_path)
        : undefined;
    title = newPath !== undefined ? `Rename ${path} -> ${newPath}` : `Rename ${path}`;
    rawInput = newPath !== undefined ? `${path} -> ${newPath}` : path;
  } else {
    title = `${String(command)} project memory`;
  }

  return {
    card: "generic",
    title,
    kind,
    rawInput
  };
}

function buildPresentationMeta(
  args: MemoryToolArgs,
  value: MemoryToolResult
): Record<string, string | number> {
  const command = args.command;
  const sessionSummary =
    typeof value.sessionSummary === "string" && value.sessionSummary.trim().length > 0
      ? value.sessionSummary.trim()
      : undefined;

  let action: MemoryToolAction;
  let path: string;
  let newPath: string | undefined;
  let entryCount: number | undefined;
  let title: string;

  if (command === "view") {
    path = typeof value.path === "string" && value.path.length > 0 ? value.path : displayVirtualPath(args.path);
    if (Array.isArray(value.entries)) {
      action = "listed";
      entryCount = countTopicEntries(value.entries);
      title = formatListedCountTitle(entryCount);
    } else if (value.action === "listed" || isIndexVirtualPath(path)) {
      action = "listed";
      title = `Read ${path}`;
    } else {
      action = "recalled";
      title = `Recalled ${path}`;
    }
  } else if (command === "create") {
    action = "saved";
    path = typeof value.path === "string" && value.path.length > 0 ? value.path : displayVirtualPath(args.path);
    title = `Saved ${path}`;
  } else if (command === "str_replace" || command === "insert") {
    action = "updated";
    path = typeof value.path === "string" && value.path.length > 0 ? value.path : displayVirtualPath(args.path);
    title = `Updated ${path}`;
  } else if (command === "delete") {
    action = "deleted";
    path = typeof value.path === "string" && value.path.length > 0 ? value.path : displayVirtualPath(args.path);
    title = `Deleted ${path}`;
  } else {
    action = "renamed";
    path =
      typeof value.previousPath === "string" && value.previousPath.length > 0
        ? value.previousPath
        : displayVirtualPath(args.path);
    newPath =
      typeof value.path === "string" && value.path.length > 0
        ? value.path
        : typeof args.new_path === "string" && args.new_path.trim().length > 0
          ? displayVirtualPath(args.new_path)
          : undefined;
    title = newPath !== undefined ? `Renamed ${path} -> ${newPath}` : `Renamed ${path}`;
  }

  const meta: Record<string, string | number> = {
    command,
    action,
    path,
    title
  };
  if (newPath !== undefined) meta.newPath = newPath;
  if (entryCount !== undefined) meta.entryCount = entryCount;
  if (sessionSummary !== undefined) meta.sessionSummary = sessionSummary;
  return meta;
}

function fallbackResultTitle(args: MemoryToolArgs): string {
  const command = args.command;
  const path = displayVirtualPath(args.path);
  if (command === "view") {
    if (isDirectoryViewPath(args.path)) return `Listed ${path}`;
    if (isIndexVirtualPath(path)) return `Read ${path}`;
    return `Recalled ${path}`;
  }
  if (command === "create") return `Saved ${path}`;
  if (command === "str_replace" || command === "insert") return `Updated ${path}`;
  if (command === "delete") return `Deleted ${path}`;
  if (command === "rename") {
    const newPath =
      typeof args.new_path === "string" && args.new_path.trim().length > 0
        ? displayVirtualPath(args.new_path)
        : undefined;
    return newPath !== undefined ? `Renamed ${path} -> ${newPath}` : `Renamed ${path}`;
  }
  return `Memory ${String(command)}`;
}

function readPresentationMeta(meta: unknown): { title?: string; sessionSummary?: string } {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return {};
  const record = meta as Record<string, unknown>;
  const title =
    typeof record.title === "string" && record.title.trim().length > 0
      ? record.title.trim()
      : undefined;
  const sessionSummary =
    typeof record.sessionSummary === "string" && record.sessionSummary.trim().length > 0
      ? record.sessionSummary.trim()
      : undefined;
  return { title, sessionSummary };
}

function presentMemoryResult(args: MemoryToolArgs, result: ToolResult): GenericResultView {
  if (result.isError) {
    const commandLabel =
      typeof args.command === "string" && args.command.length > 0 ? args.command : "unknown";
    return {
      card: "generic",
      title: `Memory error (${commandLabel})`,
      content: result.content
    };
  }
  const parsed = readPresentationMeta(result.meta);
  const baseTitle = parsed.title ?? fallbackResultTitle(args);
  const title =
    parsed.sessionSummary !== undefined
      ? `${baseTitle} · ${parsed.sessionSummary}`
      : baseTitle;
  return {
    card: "generic",
    title,
    content: result.content
  };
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

type CounterField = keyof MemorySessionActivity;

function recordSessionActivity(
  sessions: WeakMap<object, MemorySessionActivity>,
  agent: Agent,
  increment: CounterField | undefined
): string | undefined {
  const session = agent.session;
  if (typeof session !== "object" || session === null) {
    if (increment === undefined) return undefined;
    const single: MemorySessionActivity = { recalled: 0, saved: 0, updated: 0, deleted: 0 };
    single[increment] = 1;
    const summary = formatMemoryActivitySummary(single);
    return summary.length > 0 ? summary : undefined;
  }
  let counts = sessions.get(session);
  if (counts === undefined) {
    counts = { recalled: 0, saved: 0, updated: 0, deleted: 0 };
    sessions.set(session, counts);
  }
  if (increment !== undefined) {
    counts[increment] += 1;
  }
  const summary = formatMemoryActivitySummary(counts);
  return summary.length > 0 ? summary : undefined;
}

function emitActivity(
  onActivity: ((event: MemoryToolActivityEvent) => void) | undefined,
  event: MemoryToolActivityEvent
): void {
  if (onActivity === undefined) return;
  try {
    onActivity(event);
  } catch {
    // Observer failures must never break a completed memory operation.
  }
}

async function viewToolOutput(
  store: MemoryStore,
  relativePath: string,
  numbered: boolean,
  signal?: AbortSignal
): Promise<{
  result: Omit<MemoryToolResult, "sessionSummary">;
  action: MemoryToolAction;
  increment: CounterField | undefined;
}> {
  const result: ViewResult = await store.view(relativePath, signal);
  if (result.kind === "directory") {
    return {
      result: {
        ok: true,
        output: renderListing(relativePath, result.entries),
        path: relativePath.length === 0 ? VIRTUAL_ROOT : `${VIRTUAL_ROOT}/${relativePath}`,
        action: "listed",
        entries: result.entries
      },
      action: "listed",
      increment: undefined
    };
  }
  const output = numbered ? formatNumberedContent(result.content) : result.content;
  const isIndex = relativePath === INDEX_FILE;
  const action: MemoryToolAction = isIndex ? "listed" : "recalled";
  return {
    result: {
      ok: true,
      output,
      path: `${VIRTUAL_ROOT}/${relativePath}`,
      action,
      bytes: result.bytes,
      lines: result.lines
    },
    action,
    increment: isIndex ? undefined : "recalled"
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
  memoryRootLabel = "~/.dsh/auto-memory",
  onActivity
}: MemoryToolConfig): MemoryToolOptions {
  const sessions = new WeakMap<object, MemorySessionActivity>();
  const indexBehavior = inject
    ? "is the index loaded into future sessions"
    : "is the index (automatic session injection is disabled; read it with memory view when needed)";

  const finalizeActivity = (
    agent: Agent,
    scope: string | undefined,
    command: MemoryToolCommand,
    path: string,
    action: MemoryToolAction,
    increment: CounterField | undefined,
    newPath?: string
  ): string | undefined => {
    const sessionSummary = recordSessionActivity(sessions, agent, increment);
    emitActivity(onActivity, {
      command,
      path,
      ...(newPath !== undefined ? { newPath } : {}),
      action,
      ...(sessionSummary !== undefined ? { sessionSummary } : {}),
      ...(scope !== undefined ? { scope } : {})
    });
    return sessionSummary;
  };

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
      ],
      presentationMeta: (args: MemoryToolArgs, value: MemoryToolResult) =>
        buildPresentationMeta(args, value)
    },
    presentCall: (args: MemoryToolArgs): ToolCallView => presentMemoryCall(args),
    presentResult: (args: MemoryToolArgs, result: ToolResult): ToolResultView =>
      presentMemoryResult(args, result),
    execute: async (args: MemoryToolArgs, exec: ToolRunContext): Promise<MemoryToolResult> => {
      exec.signal?.throwIfAborted();
      const agent = exec.agent;
      if (agent === undefined) {
        throw new MemoryError("memory requires a calling agent", "MEMORY_NO_AGENT");
      }
      const project = await projectFor(agent, exec.signal);
      exec.signal?.throwIfAborted();
      const store = project.store;
      const scope = project.scope;
      const command = args.command;
      if (command === "view") {
        const viewed = await viewToolOutput(
          store,
          MemoryStore.parseVirtualPath(args.path === undefined ? VIRTUAL_ROOT : args.path),
          args.numbered === true,
          exec.signal
        );
        const sessionSummary = finalizeActivity(
          agent,
          scope,
          "view",
          viewed.result.path ?? VIRTUAL_ROOT,
          viewed.action,
          viewed.increment
        );
        return {
          ...viewed.result,
          ...(sessionSummary !== undefined ? { sessionSummary } : {})
        };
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
        const sessionSummary = finalizeActivity(agent, scope, "create", result.path, "saved", "saved");
        return {
          ok: true,
          output,
          path: result.path,
          action: "saved",
          changed: true,
          bytes: result.bytes,
          lines: result.lines,
          ...(sessionSummary !== undefined ? { sessionSummary } : {})
        };
      }
      if (command === "str_replace") {
        const oldStr = requireString(args.old_str, "old_str");
        const newStr = args.new_str === undefined ? "" : requireString(args.new_str, "new_str");
        const result = await store.strReplace(relativePath, oldStr, newStr, exec.signal);
        const sessionSummary = finalizeActivity(agent, scope, "str_replace", result.path, "updated", "updated");
        return {
          ok: true,
          output: [
            `Edited ${result.path} (${formatBytes(result.bytes)}, ${result.lines} lines).`,
            ...editIndexNote(result),
            ...frontmatterNote(result.frontmatterProblems),
            ...budgetNote(result.indexBudgetWarning)
          ].join("\n"),
          path: result.path,
          action: "updated",
          changed: true,
          bytes: result.bytes,
          lines: result.lines,
          ...(sessionSummary !== undefined ? { sessionSummary } : {})
        };
      }
      if (command === "insert") {
        const insertText = requireString(args.insert_text, "insert_text");
        // The store owns insert_line validation (safe, non-negative integer).
        const result = await store.insert(relativePath, args.insert_line, insertText, exec.signal);
        const sessionSummary = finalizeActivity(agent, scope, "insert", result.path, "updated", "updated");
        return {
          ok: true,
          output: [
            `Inserted text at line ${result.insertedAt} in ${result.path} (${formatBytes(result.bytes)}, ${result.lines} lines).`,
            ...editIndexNote(result),
            ...frontmatterNote(result.frontmatterProblems),
            ...budgetNote(result.indexBudgetWarning)
          ].join("\n"),
          path: result.path,
          action: "updated",
          changed: true,
          bytes: result.bytes,
          lines: result.lines,
          ...(sessionSummary !== undefined ? { sessionSummary } : {})
        };
      }
      if (command === "delete") {
        const result = await store.delete(relativePath, exec.signal);
        const output = [
          `Deleted ${result.path}.`,
          result.indexWarning ?? (result.indexed ? "Removed its MEMORY.md index line." : "No MEMORY.md index line referenced it."),
          ...budgetNote(result.indexBudgetWarning)
        ].join("\n");
        const sessionSummary = finalizeActivity(agent, scope, "delete", result.path, "deleted", "deleted");
        return {
          ok: true,
          output,
          path: result.path,
          action: "deleted",
          changed: true,
          ...(sessionSummary !== undefined ? { sessionSummary } : {})
        };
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
        const sessionSummary = finalizeActivity(
          agent,
          scope,
          "rename",
          result.previousPath,
          "renamed",
          "updated",
          result.path
        );
        return {
          ok: true,
          output,
          path: result.path,
          previousPath: result.previousPath,
          action: "renamed",
          changed: true,
          ...(sessionSummary !== undefined ? { sessionSummary } : {})
        };
      }
      throw new MemoryError(`unknown command ${JSON.stringify(command)}`, "MEMORY_INVALID_ARGUMENT");
    }
  };
}
