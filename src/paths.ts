import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";

const MAX_PROJECT_KEY_BODY = 251;
const PROJECT_KEY_HASH_LENGTH = 8;

function normalizeDriveLetter(target: string): string {
  return target.replace(/^([a-z]):/u, (_, drive: string) => `${drive.toUpperCase()}:`);
}

function canonicalizePath(target: string): string {
  const resolved = resolve(target);
  let canonical = resolved;
  try {
    canonical =
      typeof realpathSync.native === "function" ? realpathSync.native(resolved) : realpathSync(resolved);
  } catch {
    try {
      canonical = realpathSync(resolved);
    } catch {
      canonical = resolved;
    }
  }
  return process.platform === "win32" ? normalizeDriveLetter(canonical) : canonical;
}

/**
 * Normalize a filesystem path for use as an in-memory map key or equality check.
 * Resolves the path and lowercases it on case-insensitive Windows (`win32`).
 */
export function normalizePathKey(target: string): string {
  const resolved = resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Encode one project directory the same way DSH names its session project
 * directories: separator and drive runs collapse to a single `-`, unsafe code
 * units use `~XXXX`, and the result is wrapped in `--…--`.
 *
 * Short paths stay identical to `@deepseek-ai/dsh-session-persistence-jsonl` so
 * memory folders sit next to the session folders they belong to under `~/.dsh`.
 * Paths whose encoded body exceeds 251 characters append a deterministic short
 * SHA-256 suffix so long or CJK paths never silently collide.
 */
export function projectKey(cwd: string): string {
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new TypeError("auto-memory: cannot encode an empty project path");
  }
  const stripped = cwd.replace(/[/\\]+$/u, "");
  const normalized = stripped.length > 0 ? stripped : "/";

  let readable = "";
  let separatorRun = false;
  for (let index = 0; index < normalized.length; index += 1) {
    const code = normalized.charCodeAt(index);
    const character = String.fromCharCode(code);
    if (character === "/" || character === "\\" || character === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (character !== "~" && /^[A-Za-z0-9._-]$/.test(character)) {
      readable += character;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
      separatorRun = false;
    }
  }
  const body = readable.replace(/^-+/, "") || "root";
  if (body.length <= MAX_PROJECT_KEY_BODY) {
    return `--${body}--`;
  }
  const digest = createHash("sha256")
    .update(normalized)
    .digest("hex")
    .slice(0, PROJECT_KEY_HASH_LENGTH);
  const prefixBudget = MAX_PROJECT_KEY_BODY - PROJECT_KEY_HASH_LENGTH - 1;
  const prefix = body
    .slice(0, prefixBudget)
    .replace(/~[0-9A-F]{0,3}$/u, "")
    .replace(/-+$/u, "");
  return `--${prefix}-${digest}--`;
}

/**
 * Extract the main repository checkout path from a `.git` file's `gitdir:`
 * target when it points at `<main>/.git/worktrees/<name>`.
 *
 * Submodules point under `.git/modules/` and return `undefined`.
 */
export function resolveWorktreeGitdir(
  candidate: string,
  gitFileText: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const match = /^gitdir:\s*(.+?)\s*$/mu.exec(gitFileText);
  if (match === null) return undefined;
  const pathApi = platform === "win32" ? win32 : posix;
  const rawTarget = platform === "win32" ? match[1] : match[1].replaceAll("\\", "/");
  const gitdir = pathApi.resolve(candidate, rawTarget);
  const normalized = gitdir.replaceAll("\\", "/");
  const worktree = /(?:^|\/)\.git\/worktrees\/[^/]+\/?$/u.exec(normalized);
  if (worktree === null || !normalized.endsWith(worktree[0])) return undefined;
  let rawRoot = normalized.slice(0, normalized.length - worktree[0].length);
  if (rawRoot.length === 0) return undefined;
  if (/^[A-Za-z]:$/u.test(rawRoot)) {
    rawRoot = `${rawRoot}/`;
  }
  const resolved = pathApi.resolve(rawRoot);
  return platform === "win32" ? normalizeDriveLetter(resolved) : resolved;
}

/**
 * Map a linked git worktree to the repository it shares with its main checkout.
 *
 * A linked worktree stores a `.git` file whose `gitdir:` points at
 * `<main>/.git/worktrees/<name>`. DSH auto-memory keys memory by repository,
 * so the main checkout directory is the project root. Submodules store a
 * `gitdir:` under `.git/modules/` and stay separate.
 */
async function resolveWorktreeRoot(candidate: string, signal?: AbortSignal): Promise<string> {
  const gitPath = join(candidate, ".git");
  let info;
  try {
    info = await stat(gitPath);
  } catch {
    return candidate;
  }
  if (!info.isFile()) return candidate;
  let text: string;
  try {
    text = await readFile(gitPath, "utf8");
  } catch {
    return candidate;
  }
  signal?.throwIfAborted();
  const root = resolveWorktreeGitdir(candidate, text);
  if (root === undefined) return candidate;
  try {
    const rootInfo = await stat(root);
    if (!rootInfo.isDirectory()) return candidate;
  } catch {
    return candidate;
  }
  return canonicalizePath(root);
}

/** The memory key root and the directory project rules are anchored to. */
export interface ProjectLocation {
  /** Shared memory key: the main checkout for linked worktrees. */
  projectRoot: string;
  /** Directory that owns `.dsh/rules` for this session. */
  ruleRoot: string;
}

/**
 * Walk up from `cwd` until a directory containing one of `markers` is found.
 *
 * Memory is keyed by `projectRoot` (a linked worktree resolves to its main
 * checkout), while project rules and their `paths` base stay anchored to the
 * checkout the session actually works in (`ruleRoot`). When no marker exists
 * the working directory is both.
 */
export async function findProjectLocation(
  cwd: string,
  markers: string[],
  signal?: AbortSignal
): Promise<ProjectLocation> {
  const start = canonicalizePath(cwd);
  if (!Array.isArray(markers) || markers.length === 0) {
    return { projectRoot: start, ruleRoot: start };
  }
  const checkGitWorktree = markers.includes(".git");
  let current = start;
  for (;;) {
    signal?.throwIfAborted();
    let matched = false;
    for (const marker of markers) {
      signal?.throwIfAborted();
      let found = false;
      try {
        const info = await stat(join(current, marker));
        found = info !== undefined;
      } catch {
        // A permission error on one marker must not hide another marker or a
        // parent project; keep walking.
      }
      signal?.throwIfAborted();
      if (found) {
        matched = true;
        break;
      }
    }
    if (matched) {
      const ruleRoot = canonicalizePath(current);
      const projectRoot = checkGitWorktree
        ? await resolveWorktreeRoot(ruleRoot, signal)
        : ruleRoot;
      return { projectRoot, ruleRoot };
    }
    const parent = dirname(current);
    if (parent === current) return { projectRoot: start, ruleRoot: start };
    current = parent;
  }
}

/**
 * Return only the memory project root (the main checkout for linked worktrees).
 */
export async function findProjectRoot(
  cwd: string,
  markers: string[],
  signal?: AbortSignal
): Promise<string> {
  const location = await findProjectLocation(cwd, markers, signal);
  return location.projectRoot;
}

/**
 * Abbreviate a path below `homeDir` for model-facing prompts using consistent
 * POSIX `/` separators.
 */
export function formatDisplayPath(
  target: string,
  homeDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (target.length === 0) return target;
  const toPosix = (value: string): string => (platform === "win32" ? value.replaceAll("\\", "/") : value);
  if (homeDir.trim().length === 0) return toPosix(target);

  const pathApi = platform === "win32" ? win32 : posix;
  if (!pathApi.isAbsolute(target)) return toPosix(target);

  const resolvedHome = pathApi.resolve(homeDir);
  const homeRoot = pathApi.parse(resolvedHome).root;
  const home =
    resolvedHome.length > homeRoot.length ? resolvedHome.replace(/[/\\]+$/u, "") : resolvedHome;

  const resolvedTarget = pathApi.resolve(target);
  const targetRoot = pathApi.parse(resolvedTarget).root;
  const normalizedTarget =
    resolvedTarget.length > targetRoot.length
      ? resolvedTarget.replace(/[/\\]+$/u, "")
      : resolvedTarget;

  const homeCmp = platform === "win32" ? home.toLowerCase() : home;
  const targetCmp = platform === "win32" ? normalizedTarget.toLowerCase() : normalizedTarget;

  if (targetCmp === homeCmp) return "~";
  const prefix = homeCmp.endsWith(pathApi.sep) ? homeCmp : `${homeCmp}${pathApi.sep}`;
  if (targetCmp.startsWith(prefix)) {
    const rest = normalizedTarget.slice(prefix.length);
    return `~/${rest.replaceAll("\\", "/")}`;
  }
  return toPosix(normalizedTarget);
}

/**
 * Abbreviate a path below the OS home for model-facing prompts.
 */
export function displayPath(path: string): string {
  return formatDisplayPath(path, homedir(), process.platform);
}

/**
 * Compute the memory directory for one project.
 */
export function memoryDirectory(memoryRoot: string, key: string): string {
  return join(memoryRoot, key);
}
