import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename as renameFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { MEMORY_NAME, memoryFrontmatterIssues, parseMemory, touchModified } from "./memory-frontmatter.js";
/** Name of the index file loaded into every session. */
export const INDEX_FILE = "MEMORY.md";
/** Virtual root exposed to the model. */
export const VIRTUAL_ROOT = "/memories";
/** Header written when the index is created automatically. */
export const INDEX_HEADER = `# Project memory

<!-- One line per memory: - [name](name.md) — description. Keep this index short; details live in the memory files. -->
`;
const MAX_PATH_SEGMENTS = 4;
const MAX_SEGMENT_BYTES = 200;
const MAX_RELATIVE_PATH_BYTES = 200;
const MAX_LIST_DEPTH = MAX_PATH_SEGMENTS;
/** Safety cap for reading and rewriting the index; the injected budget is separate. */
const MAX_INDEX_SOURCE_BYTES = 4 * 1024 * 1024;
const NEAR_LIMIT_LINES = 10;
const NEAR_LIMIT_RATIO = 0.9;
const SAFE_SEGMENT = /^[^\\/\u0000-\u001f\u007f:*?"<>|#%[\]()]+$/u;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu;
const INDEX_BULLET = /^(\s*[-*]\s*)/u;
const CHECKBOX = /^\s*(?:[xX])?\s*$/u;
const LOCK_FILE = ".memory.lock";
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const LOCK_BASE_DELAY_MS = 10;
const LOCK_MAX_DELAY_MS = 100;
const LOCK_PID_GRACE_MS = 100;
const WIN32_RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const WIN32_LOCK_RETRY_CODES = WIN32_RENAME_RETRY_CODES;
const WIN32_RENAME_MAX_ATTEMPTS = 5;
const WIN32_RENAME_BASE_DELAY_MS = 20;
const RM_RETRY_OPTIONS = { force: true, maxRetries: 5, retryDelay: 10 };
/** A memory operation failed with a model-actionable reason. */
export class MemoryError extends Error {
    code;
    constructor(message, code = "MEMORY_ERROR") {
        super(message);
        this.name = "MemoryError";
        this.code = code;
    }
}
function byteLength(value) {
    return Buffer.byteLength(value, "utf8");
}
function lineCount(value) {
    if (value.length === 0)
        return 0;
    const trimmed = value.endsWith("\r\n")
        ? value.slice(0, -2)
        : value.endsWith("\n")
            ? value.slice(0, -1)
            : value;
    return trimmed.length === 0 ? 1 : trimmed.split(/\r?\n/u).length;
}
function needsAngle(target) {
    return /\s/u.test(target);
}
function isIndexPath(relativePath) {
    return relativePath.toLowerCase() === INDEX_FILE.toLowerCase();
}
function assertCanonicalIndexCasing(relativePath) {
    if (isIndexPath(relativePath) && relativePath !== INDEX_FILE) {
        throw new MemoryError(`index path must use exact casing ${VIRTUAL_ROOT}/${INDEX_FILE}`, "MEMORY_INVALID_PATH");
    }
}
function assertNoReservedWindowsName(segment) {
    const base = segment.split(".")[0].trimEnd();
    if (WINDOWS_RESERVED_NAME.test(base)) {
        throw new MemoryError(`path segment ${JSON.stringify(segment)} uses a reserved Windows device name`, "MEMORY_INVALID_PATH");
    }
}
function decodeUtf8Prefix(slice) {
    let end = slice.length;
    if (end > 0) {
        let lead = end - 1;
        while (lead > 0 && end - lead < 4 && (slice[lead] & 0b1100_0000) === 0b1000_0000) {
            lead -= 1;
        }
        const first = slice[lead];
        let expected = 1;
        if ((first & 0b1110_0000) === 0b1100_0000)
            expected = 2;
        else if ((first & 0b1111_0000) === 0b1110_0000)
            expected = 3;
        else if ((first & 0b1111_1000) === 0b1111_0000)
            expected = 4;
        if (expected > 1 && end - lead < expected) {
            end = lead;
        }
    }
    return slice.subarray(0, end).toString("utf8");
}
function sliceSafe(value, maxUnits) {
    if (value.length <= maxUnits)
        return value;
    let end = maxUnits;
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
        end -= 1;
    }
    return value.slice(0, end);
}
async function sleep(ms, signal) {
    signal?.throwIfAborted();
    await new Promise((resolvePromise, rejectPromise) => {
        const onAbort = () => {
            clearTimeout(timer);
            rejectPromise(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolvePromise();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}
async function renameWithRetry(from, to, signal) {
    for (let attempt = 0;; attempt += 1) {
        signal?.throwIfAborted();
        try {
            await renameFile(from, to);
            return;
        }
        catch (error) {
            const code = error.code;
            if (process.platform !== "win32" ||
                code === undefined ||
                !WIN32_RENAME_RETRY_CODES.has(code) ||
                attempt + 1 >= WIN32_RENAME_MAX_ATTEMPTS) {
                throw error;
            }
            await sleep(WIN32_RENAME_BASE_DELAY_MS * 2 ** attempt, signal);
        }
    }
}
function isProcessMissing(pid) {
    try {
        process.kill(pid, 0);
        return false;
    }
    catch (error) {
        return error.code === "ESRCH";
    }
}
/**
 * Read a Markdown link destination. A destination with whitespace is written
 * as `<target>`; the bare form is kept for older index lines and for targets
 * without whitespace.
 */
function readTarget(line, start) {
    if (line[start] === "<") {
        const close = line.indexOf(">", start + 1);
        if (close === -1 || line[close + 1] !== ")")
            return undefined;
        return { target: line.slice(start + 1, close), end: close + 2 };
    }
    const close = line.indexOf(")", start);
    if (close === -1)
        return undefined;
    return { target: line.slice(start, close), end: close + 1 };
}
/**
 * Find the title of the first link, matching nested brackets. This keeps a
 * link embedded in a title from becoming the entry target.
 */
function leadingLink(line, open) {
    let depth = 0;
    for (let index = open; index < line.length; index += 1) {
        const char = line[index];
        if (char === "\\") {
            index += 1;
            continue;
        }
        if (char === "[") {
            depth += 1;
        }
        else if (char === "]") {
            depth -= 1;
            if (depth === 0) {
                if (line[index + 1] !== "(")
                    return undefined;
                return { title: line.slice(open + 1, index), targetStart: index + 2 };
            }
        }
    }
    return undefined;
}
/**
 * Parse one index line that links `target`. Only the leading link counts, so
 * links inside a hook never identify the line. A line whose title contains
 * nested brackets is handled by bracket matching; v0.3.0 wrote unescaped
 * names as titles, so a malformed legacy title can still be recognized by the
 * first link after the opening `[` when no second `[` link starts in between.
 */
function parseIndexLine(line, target) {
    const cr = line.endsWith("\r") ? "\r" : "";
    const text = cr.length > 0 ? line.slice(0, -1) : line;
    const bullet = INDEX_BULLET.exec(text);
    if (bullet === null)
        return undefined;
    const prefix = bullet[1];
    const open = prefix.length;
    if (text[open] !== "[")
        return undefined;
    const leading = leadingLink(text, open);
    if (leading !== undefined) {
        const destination = readTarget(text, leading.targetStart);
        if (destination === undefined || destination.target !== target)
            return undefined;
        return {
            bullet: prefix,
            title: leading.title,
            target: destination.target,
            rest: text.slice(destination.end),
            cr
        };
    }
    // `- [ ] [name](target)` is a task list, and `- [foo] bar [baz](target)` has
    // a separate link after `[foo]`, not a single leading entry link.
    const firstLink = text.indexOf("](", open + 1);
    if (firstLink === -1)
        return undefined;
    const firstClose = text.indexOf("]", open + 1);
    if (firstClose !== -1 && firstClose < firstLink) {
        const box = text.slice(open + 1, firstClose);
        if (CHECKBOX.test(box) && text.indexOf("[", firstClose + 1) !== -1)
            return undefined;
        const between = text.slice(firstClose + 1, firstLink);
        if (between.includes("["))
            return undefined;
    }
    // A legacy title such as `- [a]b](target)` lacks a bracket before the
    // destination; fall back to the first link, which is still the entry link.
    const hookAt = text.indexOf(" — ", open + 1);
    if (hookAt !== -1 && firstLink > hookAt)
        return undefined;
    const destination = readTarget(text, firstLink + 2);
    if (destination === undefined || destination.target !== target)
        return undefined;
    return {
        bullet: prefix,
        title: text.slice(open + 1, firstLink),
        target: destination.target,
        rest: text.slice(destination.end),
        cr
    };
}
function formatIndexLine({ bullet, title, target, rest, cr }) {
    const destination = needsAngle(target) ? `<${target}>` : target;
    return `${bullet}[${title}](${destination})${rest}${cr}`;
}
function stem(relativePath) {
    return basename(relativePath, extname(relativePath));
}
function frontmatterIssues(relativePath, content) {
    return memoryFrontmatterIssues(parseMemory(content), stem(relativePath), relativePath);
}
/** Frontmatter problems present after an edit or rename that were not present before it. */
function introducedProblems(relativePath, before, after, previousPath = relativePath) {
    if (isIndexPath(relativePath))
        return [];
    const known = new Set(frontmatterIssues(previousPath, before).map((issue) => issue.code));
    return frontmatterIssues(relativePath, after)
        .filter((issue) => !known.has(issue.code))
        .map((issue) => issue.message);
}
function virtual(relativePath) {
    return relativePath.length === 0 ? VIRTUAL_ROOT : `${VIRTUAL_ROOT}/${relativePath}`;
}
/**
 * Read and write one project's memory directory.
 *
 * Every path is virtual: `/memories` is the directory and
 * `/memories/MEMORY.md` is the index. The store refuses traversal, symlinks,
 * Windows reserved names, non-canonical `MEMORY.md` casing, non-Markdown files,
 * and writes that would exceed the configured limits. Mutations are serialized
 * both in-process and across processes via a directory-level lockfile.
 */
export class MemoryStore {
    root;
    maxFileBytes;
    maxIndexBytes;
    maxIndexLines;
    maxFiles;
    #lockStaleMs;
    #lockTimeoutMs;
    #queue = Promise.resolve();
    constructor({ root, maxFileBytes, maxIndexBytes, maxIndexLines = 200, maxFiles, lockStaleMs = DEFAULT_LOCK_STALE_MS, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS }) {
        this.root = resolve(root);
        this.maxFileBytes = maxFileBytes;
        this.maxIndexBytes = maxIndexBytes;
        this.maxIndexLines = maxIndexLines;
        this.maxFiles = maxFiles;
        this.#lockStaleMs = lockStaleMs;
        this.#lockTimeoutMs = lockTimeoutMs;
    }
    /** Acquire a directory-level lockfile (`O_EXCL`) with stale recovery and backoff. */
    async #withLock(operation, signal) {
        signal?.throwIfAborted();
        await this.#assertSafeAncestors("");
        await mkdir(this.root, { recursive: true });
        const lockPath = join(this.root, LOCK_FILE);
        const token = `${process.pid}:${randomUUID()}`;
        const deadline = Date.now() + this.#lockTimeoutMs;
        let delay = LOCK_BASE_DELAY_MS;
        let lastNonExistError;
        for (;;) {
            signal?.throwIfAborted();
            try {
                const handle = await open(lockPath, "wx", 0o600);
                try {
                    await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), "utf8");
                }
                catch (writeError) {
                    await handle.close().catch(() => undefined);
                    await rm(lockPath, RM_RETRY_OPTIONS).catch(() => undefined);
                    throw writeError;
                }
                await handle.close();
                break;
            }
            catch (error) {
                const code = error.code;
                const isWinTransient = process.platform === "win32" && code !== undefined && WIN32_LOCK_RETRY_CODES.has(code);
                if (code !== "EEXIST" && !isWinTransient)
                    throw error;
                if (code === "EEXIST") {
                    lastNonExistError = undefined;
                    const info = await this.#lstat(lockPath);
                    if (info !== undefined) {
                        const age = Date.now() - info.mtimeMs;
                        let stale = age > this.#lockStaleMs;
                        if (!stale && age > LOCK_PID_GRACE_MS && info.isFile()) {
                            const raw = await readFile(lockPath, "utf8").catch(() => undefined);
                            if (raw !== undefined) {
                                try {
                                    const parsed = JSON.parse(raw);
                                    if (typeof parsed.pid === "number" &&
                                        Number.isInteger(parsed.pid) &&
                                        parsed.pid > 0 &&
                                        parsed.pid !== process.pid &&
                                        isProcessMissing(parsed.pid)) {
                                        stale = true;
                                    }
                                }
                                catch {
                                    // Non-JSON or still being written; rely on mtime age threshold.
                                }
                            }
                        }
                        if (stale) {
                            await rm(lockPath, RM_RETRY_OPTIONS).catch(() => undefined);
                            continue;
                        }
                    }
                }
                else {
                    lastNonExistError = error;
                }
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    if (lastNonExistError !== undefined)
                        throw lastNonExistError;
                    throw new MemoryError("timed out waiting for the memory directory lock", "MEMORY_LOCK_TIMEOUT");
                }
                await sleep(Math.min(delay, remaining), signal);
                delay = Math.min(delay * 2, LOCK_MAX_DELAY_MS);
            }
        }
        try {
            signal?.throwIfAborted();
            return await operation();
        }
        finally {
            try {
                const current = await readFile(lockPath, "utf8").catch(() => undefined);
                if (current !== undefined && current.includes(token)) {
                    await rm(lockPath, RM_RETRY_OPTIONS);
                }
            }
            catch {
                // Best-effort lock cleanup.
            }
        }
    }
    /** Run one mutation after every earlier mutation and return its result. */
    #run(operation, signal) {
        signal?.throwIfAborted();
        const execute = async () => {
            signal?.throwIfAborted();
            return this.#withLock(operation, signal);
        };
        const result = this.#queue.then(execute, execute);
        this.#queue = result.then(() => undefined, () => undefined);
        return result;
    }
    /**
     * Parse a model-supplied virtual path.
     *
     * @param value - path such as `/memories/MEMORY.md`.
     * @returns project-relative path, or `''` for the root.
     */
    static parseVirtualPath(value) {
        if (typeof value !== "string" || value.trim().length === 0) {
            throw new MemoryError("path is required and must be a string", "MEMORY_INVALID_PATH");
        }
        const raw = value.trim();
        if (raw === VIRTUAL_ROOT || raw === `${VIRTUAL_ROOT}/`)
            return "";
        if (!raw.startsWith(`${VIRTUAL_ROOT}/`)) {
            throw new MemoryError(`path must start with ${VIRTUAL_ROOT} (received ${JSON.stringify(value)})`, "MEMORY_INVALID_PATH");
        }
        const relativePath = raw.slice(VIRTUAL_ROOT.length + 1);
        const segments = relativePath.split("/");
        if (segments.length === 0 || segments.length > MAX_PATH_SEGMENTS) {
            throw new MemoryError(`path may have at most ${MAX_PATH_SEGMENTS} segments`, "MEMORY_INVALID_PATH");
        }
        for (const segment of segments) {
            if (segment.length === 0) {
                throw new MemoryError("path must not contain empty segments or a trailing slash", "MEMORY_INVALID_PATH");
            }
            if (segment === "." || segment === ".." || segment.startsWith(".")) {
                throw new MemoryError("path must not contain relative or hidden segments", "MEMORY_INVALID_PATH");
            }
            if (/^\s/u.test(segment)) {
                throw new MemoryError("path segments must not start with whitespace", "MEMORY_INVALID_PATH");
            }
            if (/[.\s]$/u.test(segment)) {
                throw new MemoryError("path segments must not end with a dot or whitespace", "MEMORY_INVALID_PATH");
            }
            if (!SAFE_SEGMENT.test(segment)) {
                throw new MemoryError(`path segment ${JSON.stringify(segment)} contains unsupported characters`, "MEMORY_INVALID_PATH");
            }
            assertNoReservedWindowsName(segment);
            if (byteLength(segment) > MAX_SEGMENT_BYTES) {
                throw new MemoryError("path segment is too long", "MEMORY_INVALID_PATH");
            }
        }
        const joined = segments.join("/");
        if (byteLength(joined) > MAX_RELATIVE_PATH_BYTES) {
            throw new MemoryError("path is too long", "MEMORY_INVALID_PATH");
        }
        assertCanonicalIndexCasing(joined);
        return joined;
    }
    #assertFile(relativePath) {
        if (relativePath.length === 0) {
            throw new MemoryError("this command requires a file path under /memories", "MEMORY_INVALID_ARGUMENT");
        }
        assertCanonicalIndexCasing(relativePath);
        for (const segment of relativePath.split("/")) {
            if (segment.length > 0) {
                assertNoReservedWindowsName(segment);
            }
        }
        if (extname(relativePath).toLowerCase() !== ".md") {
            throw new MemoryError("memory files must use the .md extension", "MEMORY_INVALID_PATH");
        }
        return relativePath;
    }
    #readLimit(relativePath) {
        return isIndexPath(relativePath) ? MAX_INDEX_SOURCE_BYTES : this.maxFileBytes;
    }
    #absolute(relativePath) {
        const target = resolve(this.root, relativePath);
        const rel = relative(this.root, target);
        if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel)) {
            throw new MemoryError("path escapes the memory directory", "MEMORY_INVALID_PATH");
        }
        return target;
    }
    async #lstat(absolutePath) {
        try {
            return await lstat(absolutePath);
        }
        catch (error) {
            const code = error.code;
            if (code === "ENOENT" || code === "ENOTDIR")
                return undefined;
            throw error;
        }
    }
    async #assertSafeAncestors(relativePath) {
        const rootInfo = await this.#lstat(this.root);
        if (rootInfo !== undefined) {
            if (rootInfo.isSymbolicLink()) {
                throw new MemoryError("memory directory is a symbolic link", "MEMORY_SYMLINK");
            }
            if (!rootInfo.isDirectory()) {
                throw new MemoryError("memory directory is not a directory", "MEMORY_NOT_A_DIRECTORY");
            }
        }
        if (relativePath.length === 0)
            return;
        const segments = relativePath.split("/").slice(0, -1);
        let current = this.root;
        for (const segment of segments) {
            current = join(current, segment);
            const info = await this.#lstat(current);
            if (info === undefined)
                return;
            if (info.isSymbolicLink()) {
                throw new MemoryError("path traverses a symbolic link", "MEMORY_SYMLINK");
            }
            if (!info.isDirectory()) {
                throw new MemoryError("a path component is not a directory", "MEMORY_NOT_A_DIRECTORY");
            }
        }
    }
    async #readText(relativePath, limit = this.maxFileBytes) {
        const absolutePath = this.#absolute(relativePath);
        await this.#assertSafeAncestors(relativePath);
        const info = await this.#lstat(absolutePath);
        if (info === undefined) {
            throw new MemoryError(`${virtual(relativePath)} does not exist`, "MEMORY_NOT_FOUND");
        }
        if (info.isSymbolicLink()) {
            throw new MemoryError(`${virtual(relativePath)} is a symbolic link`, "MEMORY_SYMLINK");
        }
        if (!info.isFile()) {
            throw new MemoryError(`${virtual(relativePath)} is not a file`, "MEMORY_NOT_A_FILE");
        }
        if (info.size > limit) {
            throw new MemoryError(`${virtual(relativePath)} is ${info.size} bytes, above the ${limit}-byte read limit`, "MEMORY_TOO_LARGE");
        }
        const content = await readFile(absolutePath, "utf8");
        const size = byteLength(content);
        if (size > limit) {
            throw new MemoryError(`${virtual(relativePath)} grew above the ${limit}-byte read limit`, "MEMORY_TOO_LARGE");
        }
        if (content.includes("\0")) {
            throw new MemoryError(`${virtual(relativePath)} is not a text file`, "MEMORY_NOT_A_FILE");
        }
        return { content, size, mtimeMs: info.mtimeMs };
    }
    async #atomicWrite(relativePath, content, signal) {
        if (content.includes("\0")) {
            throw new MemoryError("memory files must be text without NUL bytes", "MEMORY_INVALID_ARGUMENT");
        }
        const absolutePath = this.#absolute(relativePath);
        await this.#assertSafeAncestors(relativePath);
        await mkdir(dirname(absolutePath), { recursive: true });
        const temporary = join(dirname(absolutePath), `.${basename(absolutePath)}.${randomUUID()}.tmp`);
        await writeFile(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
        try {
            await renameWithRetry(temporary, absolutePath, signal);
        }
        catch (error) {
            await rm(temporary, RM_RETRY_OPTIONS);
            throw error;
        }
        return { bytes: byteLength(content), lines: lineCount(content) };
    }
    #assertWithinFileBudget(relativePath, content) {
        const bytes = byteLength(content);
        if (isIndexPath(relativePath)) {
            if (bytes > MAX_INDEX_SOURCE_BYTES) {
                throw new MemoryError(`${INDEX_FILE} would be ${bytes} bytes, above the ${MAX_INDEX_SOURCE_BYTES}-byte safety limit; rewrite the index`, "MEMORY_INDEX_FULL");
            }
            return bytes;
        }
        if (bytes > this.maxFileBytes) {
            throw new MemoryError(`${virtual(relativePath)} would be ${bytes} bytes, above the ${this.maxFileBytes}-byte limit; split it into topic files`, "MEMORY_TOO_LARGE");
        }
        return bytes;
    }
    async #list(relativePath, signal) {
        signal?.throwIfAborted();
        const absolutePath = this.#absolute(relativePath);
        await this.#assertSafeAncestors(relativePath);
        const info = await this.#lstat(absolutePath);
        if (info === undefined) {
            if (relativePath.length === 0)
                return [];
            throw new MemoryError(`${virtual(relativePath)} does not exist`, "MEMORY_NOT_FOUND");
        }
        if (info.isSymbolicLink()) {
            throw new MemoryError(`${virtual(relativePath)} is a symbolic link`, "MEMORY_SYMLINK");
        }
        if (!info.isDirectory()) {
            throw new MemoryError(`${virtual(relativePath)} is not a directory`, "MEMORY_NOT_A_DIRECTORY");
        }
        const initialDepth = relativePath.length === 0 ? 0 : relativePath.split("/").length;
        const entries = [];
        const walk = async (directory, prefix, depth) => {
            signal?.throwIfAborted();
            const childDepth = depth + 1;
            if (childDepth > MAX_LIST_DEPTH)
                return;
            const children = await readdir(directory, { withFileTypes: true });
            children.sort((left, right) => left.name.localeCompare(right.name));
            for (const child of children) {
                signal?.throwIfAborted();
                if (child.name.startsWith("."))
                    continue;
                const childAbsolute = join(directory, child.name);
                const childRelative = prefix.length === 0 ? child.name : `${prefix}/${child.name}`;
                const childInfo = await this.#lstat(childAbsolute);
                if (childInfo === undefined || childInfo.isSymbolicLink())
                    continue;
                if (childInfo.isDirectory()) {
                    entries.push({ path: virtual(childRelative), kind: "directory", bytes: 0 });
                    await walk(childAbsolute, childRelative, childDepth);
                }
                else if (childInfo.isFile()) {
                    entries.push({ path: virtual(childRelative), kind: "file", bytes: childInfo.size });
                }
            }
        };
        await walk(absolutePath, relativePath, initialDepth);
        return entries;
    }
    async #fileCount() {
        const entries = await this.#list("");
        return entries.filter((entry) => entry.kind === "file").length;
    }
    /**
     * Read the index, if it exists.
     */
    async index(signal) {
        signal?.throwIfAborted();
        await this.#assertSafeAncestors(INDEX_FILE);
        const absolutePath = this.#absolute(INDEX_FILE);
        const info = await this.#lstat(absolutePath);
        if (info === undefined)
            return { exists: false };
        if (info.isSymbolicLink()) {
            throw new MemoryError(`${INDEX_FILE} is a symbolic link`, "MEMORY_SYMLINK");
        }
        if (!info.isFile())
            return { exists: false };
        if (info.size > MAX_INDEX_SOURCE_BYTES) {
            const handle = await open(absolutePath, "r");
            try {
                const buffer = Buffer.alloc(MAX_INDEX_SOURCE_BYTES);
                let totalRead = 0;
                while (totalRead < buffer.length) {
                    signal?.throwIfAborted();
                    const { bytesRead } = await handle.read(buffer, totalRead, buffer.length - totalRead, totalRead);
                    if (bytesRead === 0)
                        break;
                    totalRead += bytesRead;
                }
                const content = decodeUtf8Prefix(buffer.subarray(0, totalRead));
                if (content.includes("\0")) {
                    throw new MemoryError(`${INDEX_FILE} is not a text file`, "MEMORY_NOT_A_FILE");
                }
                return {
                    exists: true,
                    content,
                    bytes: info.size,
                    mtimeMs: info.mtimeMs,
                    truncated: true
                };
            }
            finally {
                await handle.close();
            }
        }
        const content = await readFile(absolutePath, "utf8");
        const size = byteLength(content);
        if (size > MAX_INDEX_SOURCE_BYTES) {
            throw new MemoryError(`${INDEX_FILE} grew above the ${MAX_INDEX_SOURCE_BYTES}-byte read limit`, "MEMORY_TOO_LARGE");
        }
        if (content.includes("\0")) {
            throw new MemoryError(`${INDEX_FILE} is not a text file`, "MEMORY_NOT_A_FILE");
        }
        return { exists: true, content, bytes: size, mtimeMs: info.mtimeMs, truncated: false };
    }
    /**
     * Compare the index against the 200-line and 25KB injection budget.
     *
     * The budget is a read limit, not a hard write limit: a write may leave the
     * index over budget, but the caller must tell the model to rewrite it because
     * everything past the limit is dropped on the next load.
     */
    indexBudget(content, truncated = false) {
        const lines = lineCount(content);
        const bytes = byteLength(content);
        const reasons = [];
        if (lines > this.maxIndexLines)
            reasons.push("lines");
        if (bytes > this.maxIndexBytes)
            reasons.push("bytes");
        if (truncated)
            reasons.push("source");
        const overLimit = reasons.length > 0;
        const nearLimit = !overLimit &&
            (this.maxIndexLines - lines <= NEAR_LIMIT_LINES ||
                bytes >= Math.floor(this.maxIndexBytes * NEAR_LIMIT_RATIO));
        return {
            lines,
            bytes,
            lineLimit: this.maxIndexLines,
            byteLimit: this.maxIndexBytes,
            overLimit,
            nearLimit,
            reasons
        };
    }
    async #snapshotIndexBudget() {
        try {
            const index = await this.index();
            if (!index.exists)
                return undefined;
            return this.indexBudget(index.content, index.truncated);
        }
        catch {
            return undefined;
        }
    }
    async #checkIndexBudget(options = {}) {
        let index;
        try {
            index = await this.index();
        }
        catch (error) {
            if (options.ignoreReadError)
                return {};
            throw error;
        }
        if (!index.exists)
            return {};
        const budget = this.indexBudget(index.content, index.truncated);
        if (budget.overLimit) {
            const nonIncreasing = options.previous !== undefined &&
                budget.lines <= options.previous.lines &&
                budget.bytes <= options.previous.bytes;
            const where = `${INDEX_FILE} is now ${budget.lines} lines / ${budget.bytes} bytes, over its ${budget.lineLimit}-line / ${budget.byteLimit}-byte read limit`;
            if (options.allowOverLimit || nonIncreasing) {
                return {
                    indexBudget: budget,
                    indexBudgetWarning: `${where}. Rewrite the index: keep one line per memory, move detail into topic files, ` +
                        "and merge or drop stale entries."
                };
            }
            throw new MemoryError(`${where}. The change was applied. Rewrite the index: keep one line per memory, move detail into topic files, and merge or drop stale entries.`, "MEMORY_INDEX_OVER_LIMIT");
        }
        return {
            indexBudget: budget,
            ...(budget.nearLimit
                ? {
                    indexBudgetWarning: `${INDEX_FILE} is near its read limit at ${budget.lines}/${budget.lineLimit} lines and ` +
                        `${budget.bytes}/${budget.byteLimit} bytes; keep one line per memory, move detail into topic files, ` +
                        "and merge or drop stale entries."
                }
                : {})
        };
    }
    /**
     * List the root or one subtree.
     */
    async list(relativePath = "", signal) {
        return this.#list(relativePath, signal);
    }
    /**
     * Read one file or list one directory.
     */
    async view(relativePath = "", signal) {
        signal?.throwIfAborted();
        if (relativePath.length === 0) {
            return { kind: "directory", entries: await this.#list("", signal) };
        }
        assertCanonicalIndexCasing(relativePath);
        for (const segment of relativePath.split("/")) {
            assertNoReservedWindowsName(segment);
        }
        const absolutePath = this.#absolute(relativePath);
        await this.#assertSafeAncestors(relativePath);
        const info = await this.#lstat(absolutePath);
        if (info === undefined) {
            throw new MemoryError(`${virtual(relativePath)} does not exist`, "MEMORY_NOT_FOUND");
        }
        if (info.isSymbolicLink()) {
            throw new MemoryError(`${virtual(relativePath)} is a symbolic link`, "MEMORY_SYMLINK");
        }
        if (info.isDirectory()) {
            return { kind: "directory", entries: await this.#list(relativePath, signal) };
        }
        this.#assertFile(relativePath);
        const read = await this.#readText(relativePath, this.#readLimit(relativePath));
        return {
            kind: "file",
            content: read.content,
            bytes: read.size,
            lines: lineCount(read.content)
        };
    }
    /**
     * Create a new file. Creating a topic file also appends an index entry when
     * the index exists and does not already link the file, and reports what its
     * frontmatter is missing without refusing the write.
     */
    async create(relativePath, text, signal) {
        this.#assertFile(relativePath);
        return this.#run(async () => {
            const absolutePath = this.#absolute(relativePath);
            await this.#assertSafeAncestors(relativePath);
            if (await this.#lstat(absolutePath)) {
                throw new MemoryError(`${virtual(relativePath)} already exists; use str_replace or insert`, "MEMORY_ALREADY_EXISTS");
            }
            if ((await this.#fileCount()) >= this.maxFiles) {
                throw new MemoryError(`memory already holds ${this.maxFiles} files; delete or merge some before creating another`, "MEMORY_TOO_MANY_FILES");
            }
            const previousBudget = await this.#snapshotIndexBudget();
            const content = typeof text === "string" ? text : "";
            const next = isIndexPath(relativePath)
                ? content.trim().length === 0
                    ? INDEX_HEADER
                    : content
                : touchModified(content);
            this.#assertWithinFileBudget(relativePath, next);
            const written = await this.#atomicWrite(relativePath, next, signal);
            let indexWarning;
            let indexed = false;
            let frontmatterProblems = [];
            if (!isIndexPath(relativePath)) {
                frontmatterProblems = frontmatterIssues(relativePath, next).map((issue) => issue.message);
                try {
                    indexed = (await this.#linkIndex(relativePath, next, signal)).updated;
                }
                catch (error) {
                    indexWarning = `created the file, but could not update MEMORY.md: ${error.message}`;
                }
            }
            const budget = await this.#checkIndexBudget({
                previous: previousBudget,
                ignoreReadError: !isIndexPath(relativePath)
            });
            return {
                path: virtual(relativePath),
                ...written,
                indexed,
                indexWarning,
                ...budget,
                frontmatterProblems
            };
        }, signal);
    }
    /**
     * Replace exactly one occurrence of `oldStr`. Editing a topic file also
     * refreshes its index line when that line still matches the old frontmatter.
     */
    async strReplace(relativePath, oldStr, newStr = "", signal) {
        this.#assertFile(relativePath);
        if (typeof oldStr !== "string" || oldStr.length === 0) {
            throw new MemoryError("old_str must be a non-empty string", "MEMORY_INVALID_ARGUMENT");
        }
        if (typeof newStr !== "string") {
            throw new MemoryError("new_str must be a string", "MEMORY_INVALID_ARGUMENT");
        }
        return this.#run(async () => {
            const previousBudget = await this.#snapshotIndexBudget();
            const current = await this.#readText(relativePath, this.#readLimit(relativePath));
            const firstIndex = current.content.indexOf(oldStr);
            if (firstIndex === -1) {
                throw new MemoryError("old_str was not found; read the file again before editing", "MEMORY_NO_MATCH");
            }
            const secondIndex = current.content.indexOf(oldStr, firstIndex + oldStr.length);
            if (secondIndex !== -1) {
                let occurrences = 2;
                let searchFrom = secondIndex + oldStr.length;
                while ((searchFrom = current.content.indexOf(oldStr, searchFrom)) !== -1) {
                    occurrences += 1;
                    searchFrom += oldStr.length;
                }
                throw new MemoryError(`old_str occurs ${occurrences} times; include more surrounding text so it is unique`, "MEMORY_MULTIPLE_MATCHES");
            }
            const next = current.content.slice(0, firstIndex) + newStr + current.content.slice(firstIndex + oldStr.length);
            const stamped = isIndexPath(relativePath) ? next : touchModified(next);
            this.#assertWithinFileBudget(relativePath, stamped);
            const written = await this.#atomicWrite(relativePath, stamped, signal);
            const sync = await this.#syncIndex(relativePath, current.content, stamped, signal);
            const budget = await this.#checkIndexBudget({
                previous: previousBudget,
                ignoreReadError: !isIndexPath(relativePath)
            });
            return {
                path: virtual(relativePath),
                ...written,
                ...sync,
                ...budget,
                frontmatterProblems: introducedProblems(relativePath, current.content, stamped)
            };
        }, signal);
    }
    /**
     * Insert text at a zero-based line index. Like `strReplace`, it refreshes a
     * topic file's index line that still matches the old frontmatter.
     */
    async insert(relativePath, line, text, signal) {
        this.#assertFile(relativePath);
        if (line === undefined || !Number.isSafeInteger(line) || line < 0) {
            throw new MemoryError("insert_line must be a non-negative integer", "MEMORY_INVALID_ARGUMENT");
        }
        if (typeof text !== "string" || text.length === 0) {
            throw new MemoryError("insert_text must be a non-empty string", "MEMORY_INVALID_ARGUMENT");
        }
        return this.#run(async () => {
            const previousBudget = await this.#snapshotIndexBudget();
            const current = await this.#readText(relativePath, this.#readLimit(relativePath));
            const eol = current.content.includes("\r\n") ? "\r\n" : "\n";
            const inserted = text.split(/\r?\n/u);
            let next;
            let at;
            if (current.content.length === 0) {
                at = 0;
                next = inserted.join(eol);
            }
            else {
                const lines = current.content.split(/\r?\n/u);
                at = Math.min(line, lines.length);
                lines.splice(at, 0, ...inserted);
                next = lines.join(eol);
            }
            const stamped = isIndexPath(relativePath) ? next : touchModified(next);
            this.#assertWithinFileBudget(relativePath, stamped);
            const written = await this.#atomicWrite(relativePath, stamped, signal);
            const sync = await this.#syncIndex(relativePath, current.content, stamped, signal);
            const budget = await this.#checkIndexBudget({
                previous: previousBudget,
                ignoreReadError: !isIndexPath(relativePath)
            });
            return {
                path: virtual(relativePath),
                ...written,
                insertedAt: at,
                ...sync,
                ...budget,
                frontmatterProblems: introducedProblems(relativePath, current.content, stamped)
            };
        }, signal);
    }
    /**
     * Delete one file. Deleting a topic file also removes index lines that link it.
     */
    async delete(relativePath, signal) {
        this.#assertFile(relativePath);
        return this.#run(async () => {
            const absolutePath = this.#absolute(relativePath);
            await this.#assertSafeAncestors(relativePath);
            const info = await this.#lstat(absolutePath);
            if (info === undefined) {
                throw new MemoryError(`${virtual(relativePath)} does not exist`, "MEMORY_NOT_FOUND");
            }
            if (info.isSymbolicLink()) {
                throw new MemoryError(`${virtual(relativePath)} is a symbolic link`, "MEMORY_SYMLINK");
            }
            if (!info.isFile()) {
                throw new MemoryError(`${virtual(relativePath)} is not a file`, "MEMORY_NOT_A_FILE");
            }
            await rm(absolutePath);
            let indexWarning;
            let indexed = false;
            if (!isIndexPath(relativePath)) {
                try {
                    indexed = await this.#unlinkIndex(relativePath, signal);
                }
                catch (error) {
                    indexWarning = `deleted the file, but could not update MEMORY.md: ${error.message}`;
                }
            }
            const budget = await this.#checkIndexBudget({
                allowOverLimit: true,
                ignoreReadError: !isIndexPath(relativePath)
            });
            return { path: virtual(relativePath), changed: true, indexed, indexWarning, ...budget };
        }, signal);
    }
    /**
     * Rename one file. Links in the index follow the file, and a title still
     * generated from the old file name follows the new one.
     */
    async rename(oldPath, newPath, signal) {
        this.#assertFile(oldPath);
        this.#assertFile(newPath);
        if (isIndexPath(oldPath) || isIndexPath(newPath)) {
            throw new MemoryError("MEMORY.md is the index and cannot be renamed; edit it in place", "MEMORY_INVALID_ARGUMENT");
        }
        return this.#run(async () => {
            const previousBudget = await this.#snapshotIndexBudget();
            const absoluteOld = this.#absolute(oldPath);
            const absoluteNew = this.#absolute(newPath);
            await this.#assertSafeAncestors(oldPath);
            await this.#assertSafeAncestors(newPath);
            const oldInfo = await this.#lstat(absoluteOld);
            if (oldInfo === undefined) {
                throw new MemoryError(`${virtual(oldPath)} does not exist`, "MEMORY_NOT_FOUND");
            }
            if (oldInfo.isSymbolicLink()) {
                throw new MemoryError(`${virtual(oldPath)} is a symbolic link`, "MEMORY_SYMLINK");
            }
            if (!oldInfo.isFile()) {
                throw new MemoryError(`${virtual(oldPath)} is not a file`, "MEMORY_NOT_A_FILE");
            }
            const newInfo = await this.#lstat(absoluteNew);
            const caseOnlyRename = oldPath !== newPath && oldPath.toLowerCase() === newPath.toLowerCase();
            const sameUnderlyingFile = newInfo !== undefined &&
                caseOnlyRename &&
                newInfo.isFile() &&
                !newInfo.isSymbolicLink() &&
                oldInfo.dev === newInfo.dev &&
                oldInfo.ino === newInfo.ino;
            if (newInfo !== undefined && !sameUnderlyingFile) {
                throw new MemoryError(`${virtual(newPath)} already exists`, "MEMORY_ALREADY_EXISTS");
            }
            const content = await this.#readText(oldPath, this.#readLimit(oldPath)).then((read) => read.content, () => undefined);
            await mkdir(dirname(absoluteNew), { recursive: true });
            if (sameUnderlyingFile) {
                const tempPath = join(dirname(absoluteOld), `.${basename(absoluteOld)}.${randomUUID()}.tmp`);
                await renameWithRetry(absoluteOld, tempPath, signal);
                try {
                    await renameWithRetry(tempPath, absoluteNew, signal);
                }
                catch (error) {
                    await renameWithRetry(tempPath, absoluteOld).catch(() => undefined);
                    throw error;
                }
            }
            else {
                await renameWithRetry(absoluteOld, absoluteNew, signal);
            }
            let indexWarning;
            let indexed = false;
            const previousFields = this.#indexFields(oldPath, content);
            const nextFields = this.#indexFields(newPath, content);
            try {
                indexed = await this.#rewriteIndex(oldPath, (entry) => ({
                    ...entry,
                    target: newPath,
                    title: entry.title === previousFields.title || entry.title === previousFields.legacyTitle
                        ? nextFields.title
                        : entry.title
                }), signal);
            }
            catch (error) {
                indexWarning = `renamed the file, but could not update MEMORY.md: ${error.message}`;
            }
            const frontmatterProblems = content === undefined ? [] : introducedProblems(newPath, content, content, oldPath);
            const budget = await this.#checkIndexBudget({
                previous: previousBudget,
                ignoreReadError: true
            });
            return {
                path: virtual(newPath),
                previousPath: virtual(oldPath),
                changed: true,
                indexed,
                indexWarning,
                ...budget,
                frontmatterProblems
            };
        }, signal);
    }
    #indexFields(relativePath, text) {
        const parsed = parseMemory(text ?? "");
        const title = parsed.name !== undefined && MEMORY_NAME.test(parsed.name) ? parsed.name : stem(relativePath);
        const firstLine = parsed.body
            .replace(/<!--[\s\S]*?-->/gu, "")
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .find((line) => line.length > 0 && !line.startsWith("<!--"));
        const hook = sliceSafe((parsed.description ?? firstLine ?? "")
            .replace(/^#+\s*/u, "")
            .replace(/\s+/gu, " ")
            .trim(), 110);
        return { title, hook, legacyTitle: parsed.name };
    }
    #indexEntry(relativePath, text) {
        const { title, hook } = this.#indexFields(relativePath, text);
        return formatIndexLine({
            bullet: "- ",
            title,
            target: relativePath,
            rest: hook.length > 0 ? ` — ${hook}` : "",
            cr: ""
        });
    }
    /**
     * Rewrite the index lines that link `relativePath`.
     *
     * @param update - returns the replacement entry, `null` to drop the line, or
     *   `undefined` to keep it.
     * @returns whether the index changed.
     */
    async #rewriteIndex(relativePath, update, signal) {
        const index = await this.index(signal);
        if (!index.exists)
            return false;
        if (index.truncated) {
            throw new MemoryError(`${INDEX_FILE} is too large to rewrite; rewrite the index before editing more entries`, "MEMORY_INDEX_FULL");
        }
        let changed = false;
        const lines = [];
        for (const line of index.content.split("\n")) {
            const entry = parseIndexLine(line, relativePath);
            const next = entry === undefined ? undefined : update(entry);
            if (next === undefined) {
                lines.push(line);
            }
            else if (next !== null) {
                const formatted = formatIndexLine(next);
                changed ||= formatted !== line;
                lines.push(formatted);
            }
            else {
                changed = true;
            }
        }
        if (!changed)
            return false;
        const content = lines.join("\n");
        if (byteLength(content) > MAX_INDEX_SOURCE_BYTES) {
            throw new MemoryError("MEMORY.md is too large to rewrite; remove or merge entries before adding more", "MEMORY_INDEX_FULL");
        }
        await this.#atomicWrite(INDEX_FILE, content, signal);
        return true;
    }
    /**
     * Refresh the index line of an edited topic file. A title or hook is replaced
     * only while it still equals what the old content would have generated, so a
     * line the model rewrote by hand is left alone. An invalid name from v0.3.0
     * was used as the title then; it is recognized as the legacy generated title
     * and normalized to the current fallback.
     */
    async #syncIndex(relativePath, before, after, signal) {
        if (isIndexPath(relativePath))
            return {};
        const previous = this.#indexFields(relativePath, before);
        const current = this.#indexFields(relativePath, after);
        const legacyStale = previous.legacyTitle !== undefined && previous.legacyTitle !== previous.title;
        if (previous.title === current.title && previous.hook === current.hook && !legacyStale)
            return {};
        try {
            const indexed = await this.#rewriteIndex(relativePath, (entry) => {
                const hook = entry.rest.startsWith(" — ") ? entry.rest.slice(3) : entry.rest.length === 0 ? "" : undefined;
                if (hook === undefined)
                    return undefined;
                const title = entry.title === previous.title || entry.title === previous.legacyTitle
                    ? current.title
                    : entry.title;
                const nextHook = hook === previous.hook ? current.hook : hook;
                return { ...entry, title, rest: nextHook.length > 0 ? ` — ${nextHook}` : "" };
            }, signal);
            return { indexed };
        }
        catch (error) {
            return {
                indexed: false,
                indexWarning: `edited the file, but could not update MEMORY.md: ${error.message}`
            };
        }
    }
    async #linkIndex(relativePath, text, signal) {
        const index = await this.index(signal);
        if (index.exists && index.truncated) {
            throw new MemoryError(`${INDEX_FILE} is too large to rewrite; rewrite the index before adding more entries`, "MEMORY_INDEX_FULL");
        }
        if (index.exists &&
            index.content.split("\n").some((line) => parseIndexLine(line, relativePath) !== undefined)) {
            return { updated: false };
        }
        const entry = this.#indexEntry(relativePath, text);
        let next;
        if (!index.exists || index.content.trim().length === 0) {
            next = `${INDEX_HEADER.replace(/\n*$/u, "")}\n\n${entry}\n`;
        }
        else {
            const content = index.content.replace(/[ \t]+$/u, "");
            const eol = content.includes("\r\n") ? "\r\n" : content.includes("\r") ? "\r" : "\n";
            const separator = content.length === 0 || content.endsWith("\n") || content.endsWith("\r") ? "" : eol;
            next = `${content}${separator}${entry}${eol}`;
        }
        if (byteLength(next) > MAX_INDEX_SOURCE_BYTES) {
            throw new MemoryError("MEMORY.md is too large to rewrite; remove or merge entries before adding more", "MEMORY_INDEX_FULL");
        }
        await this.#atomicWrite(INDEX_FILE, next, signal);
        return { updated: true };
    }
    async #unlinkIndex(relativePath, signal) {
        return this.#rewriteIndex(relativePath, () => null, signal);
    }
}
