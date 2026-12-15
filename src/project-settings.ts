import type { Stats } from "node:fs";
import { lstat, readFile, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, win32 } from "node:path";
import { debugLog } from "./debug.js";
import type { DebugLogOptions } from "./debug.js";
import { normalizePathKey } from "./paths.js";

const MAX_PROJECT_KEY_BYTES = 200;
const MAX_SETTINGS_BYTES = 256 * 1024;
const MAX_SYMLINK_HOPS = 40;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu;
const WINDOWS_ILLEGAL_CHARS = /[<>:"|?*]/u;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

/** Merged per-project DSH auto-memory settings loaded from `.dsh/auto-memory*.json`. */
export interface ProjectSettings {
  enabled?: boolean;
  autoMemory?: boolean;
  rules?: boolean;
  projectKey?: string;
  memoryDir?: string;
  ruleExcludes: string[];
  sources: string[];
}

/** Result of loading optional per-project DSH settings files. */
export interface LoadProjectSettingsResult {
  settings: ProjectSettings;
  warnings: string[];
}

/** Options accepted by `loadProjectSettings`. */
export interface LoadProjectSettingsOptions {
  signal?: AbortSignal;
  homeDir?: string;
  debug?: DebugLogOptions;
}

type SafeFileResult =
  | { kind: "ok"; resolvedPath: string; info: Stats }
  | { kind: "missing" }
  | { kind: "blocked"; reason: string; target?: string }
  | { kind: "error"; message: string };

function isBlockedNetworkPath(target: string): boolean {
  if (target.length === 0) return false;

  // Extended-length or device UNC paths: \\?\UNC\... or \\.\UNC\...
  const extendedUnc = /^[/\\]{2}[?.][/\\]UNC(?:[/\\]([^/\\]+))?(?:[/\\]|$)/iu.exec(target);
  if (extendedUnc !== null) {
    const host = (extendedUnc[1] ?? "").toLowerCase();
    return host !== "wsl$" && host !== "wsl.localhost";
  }

  // Local Windows extended-length drive paths (e.g. \\?\C:\...) are local, not UNC.
  if (/^[/\\]{2}[?.][/\\][A-Za-z]:(?:[/\\]|$)/u.test(target)) {
    return false;
  }

  // Standard UNC paths (`\\server\share`, `//server/share`, mixed `\/` or `/\`),
  // excluding POSIX triple-slash root paths (`///...`).
  if (target.startsWith("\\\\") || /^\/\/[^/]/u.test(target) || /^\/\\|^\\\//u.test(target)) {
    const hostMatch = /^[/\\]{2}([^/\\]+)/u.exec(target);
    const host = (hostMatch?.[1] ?? "").toLowerCase();
    if (host === "wsl$" || host === "wsl.localhost") return false;
    return true;
  }

  // POSIX automounts: /net/... and /Network/... (case-insensitive for APFS).
  const collapsed = target.replace(/^\/+/u, "/");
  if (/^\/(?:net|network)(?:\/|$)/iu.test(collapsed)) {
    return true;
  }

  return false;
}

function isWindowsDrivePath(target: string): boolean {
  return /^[A-Za-z]:(?:[/\\]|$)/u.test(target) || /^[/\\]{2}[?.][/\\][A-Za-z]:(?:[/\\]|$)/u.test(target);
}

function isWslSharePath(target: string): boolean {
  return /^[/\\]{2}(?:[?.][/\\]UNC[/\\])?wsl(?:\$|\.localhost)(?:[/\\]|$)/iu.test(target);
}

function normalizeExtendedWindowsPath(target: string): string {
  const unc = /^[/\\]{2}[?.][/\\]UNC[/\\](.+)$/iu.exec(target);
  if (unc !== null) {
    return `\\\\${unc[1]}`;
  }
  return target.replace(/^[/\\]{2}[?.][/\\]([A-Za-z]:)/u, "$1");
}

function expandHome(target: string, homeDir: string): string {
  if (target === "~") return homeDir;
  if (target.startsWith("~/") || target.startsWith("~\\")) {
    return join(homeDir, target.slice(2));
  }
  return target;
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel.length === 0 || isAbsolute(rel)) return false;
  const posixRel = rel.replaceAll("\\", "/");
  return posixRel !== ".." && !posixRel.startsWith("../");
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Trim and validate an explicit `projectKey` as a single safe directory segment.
 *
 * Rejects empty values, path separators, NUL/control bytes, `.`, `..`, trailing
 * dots, Windows reserved device names (with or without extension), Windows
 * illegal filename characters, and UTF-8 byte lengths over 200.
 */
export function validateProjectKey(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed === "." || trimmed === "..") return undefined;
  if (trimmed.includes("/") || trimmed.includes("\\")) return undefined;
  if (trimmed.endsWith(".")) return undefined;
  if (CONTROL_CHARS.test(trimmed)) return undefined;
  if (WINDOWS_ILLEGAL_CHARS.test(trimmed)) return undefined;

  const base = trimmed.split(".")[0].trimEnd();
  if (WINDOWS_RESERVED_NAME.test(base)) return undefined;
  if (Buffer.byteLength(trimmed, "utf8") > MAX_PROJECT_KEY_BYTES) return undefined;

  return trimmed;
}

/**
 * Return `true` when `resolvedDir` is unsafe as a per-project memory directory:
 * empty, contains NUL bytes, is a blocked network path, is a filesystem root,
 * or points directly to the user's home directory.
 */
export function isUnsafeProjectMemoryDir(resolvedDir: string, homeDir?: string): boolean {
  if (typeof resolvedDir !== "string") return true;
  const trimmed = resolvedDir.trim();
  if (trimmed.length === 0 || resolvedDir.includes("\0")) return true;
  if (isBlockedNetworkPath(trimmed)) return true;

  // Reject POSIX root directly (including multiple slashes).
  if (/^\/+$/u.test(trimmed)) return true;

  // Reject Windows drive roots and WSL share roots even when evaluated on POSIX.
  if (isWindowsDrivePath(trimmed) || isWslSharePath(trimmed)) {
    const stripped = normalizeExtendedWindowsPath(trimmed);
    if (/^[A-Za-z]:[/\\]*$/u.test(stripped)) return true;
    const resolvedWin = win32.resolve(stripped);
    const normalizedWin = resolvedWin.replace(/[/\\]+$/u, "");
    const winRoot = win32.parse(resolvedWin).root.replace(/[/\\]+$/u, "");
    if (normalizedWin.toLowerCase() === winRoot.toLowerCase()) return true;
    const effectiveHome = homeDir ?? homedir();
    if (
      typeof effectiveHome === "string" &&
      effectiveHome.trim().length > 0 &&
      (isWindowsDrivePath(effectiveHome) || isWslSharePath(effectiveHome))
    ) {
      const normalizedHome = win32
        .resolve(normalizeExtendedWindowsPath(effectiveHome.trim()))
        .replace(/[/\\]+$/u, "");
      if (normalizedWin.toLowerCase() === normalizedHome.toLowerCase()) return true;
    }
    return false;
  }

  const resolved = resolve(trimmed);
  const rootPath = parse(resolved).root;
  if (normalizePathKey(resolved) === normalizePathKey(rootPath)) return true;

  const effectiveHome = homeDir ?? homedir();
  if (typeof effectiveHome === "string" && effectiveHome.trim().length > 0) {
    if (normalizePathKey(resolved) === normalizePathKey(effectiveHome.trim())) {
      return true;
    }
  }

  return false;
}

async function resolveSafePath(
  entryPath: string,
  mustStayInsideRoot: string | undefined,
  signal?: AbortSignal
): Promise<SafeFileResult> {
  if (isBlockedNetworkPath(entryPath)) {
    return { kind: "blocked", reason: "blocked_network_path", target: entryPath };
  }

  let current = entryPath;
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop += 1) {
    signal?.throwIfAborted();
    if (isBlockedNetworkPath(current)) {
      return { kind: "blocked", reason: "blocked_network_path", target: current };
    }

    let info: Stats;
    try {
      info = await lstat(current);
    } catch (error) {
      if (isMissingError(error)) return { kind: "missing" };
      return {
        kind: "error",
        message: error instanceof Error ? error.message : String(error)
      };
    }

    if (!info.isSymbolicLink()) {
      let finalPath = current;
      try {
        finalPath = await realpath(current);
      } catch (error) {
        if (isMissingError(error)) return { kind: "missing" };
        return {
          kind: "error",
          message: error instanceof Error ? error.message : String(error)
        };
      }
      if (isBlockedNetworkPath(finalPath)) {
        return { kind: "blocked", reason: "blocked_network_path", target: finalPath };
      }
      if (mustStayInsideRoot !== undefined && !isInsideRoot(mustStayInsideRoot, finalPath)) {
        return { kind: "blocked", reason: "symlink_escapes_project_root", target: finalPath };
      }
      return { kind: "ok", resolvedPath: finalPath, info };
    }

    let rawTarget: string;
    try {
      rawTarget = await readlink(current);
    } catch (error) {
      if (isMissingError(error)) return { kind: "missing" };
      return {
        kind: "error",
        message: error instanceof Error ? error.message : String(error)
      };
    }
    if (isBlockedNetworkPath(rawTarget)) {
      return { kind: "blocked", reason: "blocked_network_path", target: rawTarget };
    }
    const next = isAbsolute(rawTarget) ? rawTarget : resolve(dirname(current), rawTarget);
    if (isBlockedNetworkPath(next)) {
      return { kind: "blocked", reason: "blocked_network_path", target: next };
    }
    current = next;
  }

  return { kind: "blocked", reason: "symlink_loop", target: entryPath };
}

/**
 * Load optional per-project DSH settings from:
 * 1. `<projectRoot>/.dsh/auto-memory.json` (repo-shared)
 * 2. `<projectRoot>/.dsh/auto-memory.local.json` (user-local, takes precedence)
 *
 * Security boundaries:
 * - `memoryDir` in the repo-shared file is ALWAYS ignored with a warning so
 *   untrusted repositories cannot redirect memory writes.
 * - Symlinks for the repo-shared `.dsh/` directory or file that escape
 *   `projectRoot` are skipped safely.
 * - Malformed JSON, non-object roots, and invalid field values never throw;
 *   they emit warnings and structured debug logs and continue cleanly.
 */
export async function loadProjectSettings(
  projectRoot: string,
  options?: LoadProjectSettingsOptions
): Promise<LoadProjectSettingsResult> {
  const signal = options?.signal;
  signal?.throwIfAborted();

  const settings: ProjectSettings = {
    ruleExcludes: [],
    sources: []
  };
  const warnings: string[] = [];

  if (
    typeof projectRoot !== "string" ||
    projectRoot.trim().length === 0 ||
    projectRoot.includes("\0") ||
    isBlockedNetworkPath(projectRoot)
  ) {
    return { settings, warnings };
  }

  const effectiveHome = options?.homeDir ?? homedir();
  const debugOpts = options?.debug;
  const resolvedRoot = resolve(projectRoot);
  const canonicalRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
  const dshDir = join(resolvedRoot, ".dsh");

  // Inspect `.dsh` directory before descending so symlinks escaping projectRoot
  // or pointing to network locations are caught before any file read.
  const dshDirCheck = await resolveSafePath(dshDir, undefined, signal);
  if (dshDirCheck.kind === "missing") {
    return { settings, warnings };
  }
  if (dshDirCheck.kind === "blocked") {
    warnings.push(`Skipped project settings directory ${dshDir}: ${dshDirCheck.reason}`);
    debugLog(
      "project.settings_skipped",
      { path: dshDir, reason: dshDirCheck.reason },
      debugOpts
    );
    return { settings, warnings };
  }
  if (dshDirCheck.kind === "error") {
    warnings.push(`Could not inspect project settings directory ${dshDir}: ${dshDirCheck.message}`);
    debugLog(
      "project.settings_invalid",
      { path: dshDir, reason: "stat_failed", error: dshDirCheck.message },
      debugOpts
    );
    return { settings, warnings };
  }
  if (!dshDirCheck.info.isDirectory()) {
    return { settings, warnings };
  }

  const dshDirInsideRoot = isInsideRoot(canonicalRoot, dshDirCheck.resolvedPath);
  const ruleExcludesSet = new Set<string>();

  const candidates: Array<{ filePath: string; isLocal: boolean }> = [
    { filePath: join(dshDir, "auto-memory.json"), isLocal: false },
    { filePath: join(dshDir, "auto-memory.local.json"), isLocal: true }
  ];

  for (const { filePath, isLocal } of candidates) {
    signal?.throwIfAborted();

    if (!isLocal && !dshDirInsideRoot) {
      warnings.push(
        `Skipped shared project settings ${filePath}: .dsh directory symlink escapes project root`
      );
      debugLog(
        "project.settings_skipped",
        { path: filePath, reason: "symlink_escapes_project_root" },
        debugOpts
      );
      continue;
    }

    const fileCheck = await resolveSafePath(
      filePath,
      isLocal ? undefined : canonicalRoot,
      signal
    );

    if (fileCheck.kind === "missing") continue;
    if (fileCheck.kind === "blocked") {
      warnings.push(`Skipped project settings ${filePath}: ${fileCheck.reason}`);
      debugLog(
        "project.settings_skipped",
        { path: filePath, reason: fileCheck.reason },
        debugOpts
      );
      continue;
    }
    if (fileCheck.kind === "error") {
      warnings.push(`Could not inspect project settings ${filePath}: ${fileCheck.message}`);
      debugLog(
        "project.settings_invalid",
        { path: filePath, reason: "stat_failed", error: fileCheck.message },
        debugOpts
      );
      continue;
    }

    let fileInfo = fileCheck.info;
    if (!fileInfo.isFile()) {
      try {
        fileInfo = await stat(fileCheck.resolvedPath);
      } catch (error) {
        if (isMissingError(error)) continue;
        const message = error instanceof Error ? error.message : String(error);
        warnings.push(`Could not stat project settings ${filePath}: ${message}`);
        debugLog(
          "project.settings_invalid",
          { path: filePath, reason: "stat_failed", error: message },
          debugOpts
        );
        continue;
      }
      if (!fileInfo.isFile()) {
        warnings.push(`Skipped project settings ${filePath}: not a regular file`);
        debugLog("project.settings_invalid", { path: filePath, reason: "not_a_file" }, debugOpts);
        continue;
      }
    }

    if (fileInfo.size > MAX_SETTINGS_BYTES) {
      warnings.push(
        `Skipped project settings ${filePath}: file exceeds ${MAX_SETTINGS_BYTES} byte limit`
      );
      debugLog(
        "project.settings_invalid",
        { path: filePath, reason: "file_too_large", bytes: fileInfo.size },
        debugOpts
      );
      continue;
    }

    let rawText: string;
    try {
      rawText = await readFile(fileCheck.resolvedPath, "utf8");
    } catch (error) {
      if (isMissingError(error)) continue;
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`Failed to read project settings ${filePath}: ${message}`);
      debugLog(
        "project.settings_invalid",
        { path: filePath, reason: "read_failed", error: message },
        debugOpts
      );
      continue;
    }

    signal?.throwIfAborted();
    if (rawText.charCodeAt(0) === 0xfeff) {
      rawText = rawText.slice(1);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`Invalid JSON in project settings ${filePath}: ${message}`);
      debugLog(
        "project.settings_invalid",
        { path: filePath, reason: "invalid_json", error: message },
        debugOpts
      );
      continue;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      warnings.push(`Invalid project settings ${filePath}: root value must be a JSON object`);
      debugLog(
        "project.settings_invalid",
        { path: filePath, reason: "non_object_root" },
        debugOpts
      );
      continue;
    }

    const record = parsed as Record<string, unknown>;
    settings.sources.push(filePath);

    for (const boolField of ["enabled", "autoMemory", "rules"] as const) {
      if (record[boolField] === undefined) continue;
      if (typeof record[boolField] === "boolean") {
        settings[boolField] = record[boolField];
      } else {
        warnings.push(
          `Invalid "${boolField}" in ${filePath}: expected boolean`
        );
        debugLog(
          "project.settings_invalid",
          { path: filePath, field: boolField, reason: "expected_boolean" },
          debugOpts
        );
      }
    }

    if (record.projectKey !== undefined) {
      if (typeof record.projectKey !== "string") {
        warnings.push(`Invalid "projectKey" in ${filePath}: expected string`);
        debugLog(
          "project.settings_invalid",
          { path: filePath, field: "projectKey", reason: "expected_string" },
          debugOpts
        );
      } else {
        const validated = validateProjectKey(record.projectKey);
        if (validated !== undefined) {
          settings.projectKey = validated;
        } else {
          warnings.push(`Invalid "projectKey" in ${filePath}: unsafe or malformed directory segment`);
          debugLog(
            "project.settings_invalid",
            { path: filePath, field: "projectKey", reason: "invalid_project_key" },
            debugOpts
          );
        }
      }
    }

    if (record.memoryDir !== undefined) {
      if (!isLocal) {
        warnings.push(
          `Ignored "memoryDir" in shared project settings ${filePath}; configure it in .dsh/auto-memory.local.json instead`
        );
        debugLog(
          "project.settings_ignored",
          { path: filePath, field: "memoryDir", reason: "shared_config_disallowed" },
          debugOpts
        );
      } else if (typeof record.memoryDir !== "string") {
        warnings.push(`Invalid "memoryDir" in ${filePath}: expected string`);
        debugLog(
          "project.settings_invalid",
          { path: filePath, field: "memoryDir", reason: "expected_string" },
          debugOpts
        );
      } else {
        const trimmedDir = record.memoryDir.trim();
        if (trimmedDir.length === 0 || record.memoryDir.includes("\0")) {
          warnings.push(`Invalid "memoryDir" in ${filePath}: must be a non-empty NUL-free path`);
          debugLog(
            "project.settings_invalid",
            { path: filePath, field: "memoryDir", reason: "invalid_path" },
            debugOpts
          );
        } else if (/^[A-Za-z]:(?:[^/\\]|$)/u.test(trimmedDir)) {
          warnings.push(
            `Ignored "memoryDir" in ${filePath}: bare or drive-relative Windows drive paths are not allowed`
          );
          debugLog(
            "project.settings_invalid",
            { path: filePath, field: "memoryDir", reason: "unsafe_memory_dir" },
            debugOpts
          );
        } else if (isBlockedNetworkPath(trimmedDir)) {
          warnings.push(`Ignored "memoryDir" in ${filePath}: network paths are not allowed`);
          debugLog(
            "project.settings_invalid",
            { path: filePath, field: "memoryDir", reason: "blocked_network_path" },
            debugOpts
          );
        } else {
          const expanded = expandHome(trimmedDir, effectiveHome);
          const candidate = isBlockedNetworkPath(expanded)
            ? expanded
            : isAbsolute(expanded)
              ? resolve(expanded)
              : resolve(resolvedRoot, expanded);
          if (isUnsafeProjectMemoryDir(candidate, effectiveHome)) {
            warnings.push(
              `Ignored "memoryDir" in ${filePath}: must be a dedicated local directory (not filesystem root, home directory, or network path)`
            );
            debugLog(
              "project.settings_invalid",
              { path: filePath, field: "memoryDir", reason: "unsafe_memory_dir" },
              debugOpts
            );
          } else {
            settings.memoryDir = candidate;
          }
        }
      }
    }

    if (record.ruleExcludes !== undefined) {
      if (!Array.isArray(record.ruleExcludes)) {
        warnings.push(`Invalid "ruleExcludes" in ${filePath}: expected array of strings`);
        debugLog(
          "project.settings_invalid",
          { path: filePath, field: "ruleExcludes", reason: "expected_string_array" },
          debugOpts
        );
      } else {
        for (let index = 0; index < record.ruleExcludes.length; index += 1) {
          const item = record.ruleExcludes[index];
          if (typeof item !== "string" || item.trim().length === 0 || item.includes("\0")) {
            warnings.push(
              `Ignored invalid "ruleExcludes[${index}]" in ${filePath}: expected non-empty NUL-free string`
            );
            debugLog(
              "project.settings_invalid",
              { path: filePath, field: "ruleExcludes", index, reason: "invalid_entry" },
              debugOpts
            );
            continue;
          }
          ruleExcludesSet.add(item.trim());
        }
      }
    }
  }

  settings.ruleExcludes = [...ruleExcludesSet];
  return { settings, warnings };
}
