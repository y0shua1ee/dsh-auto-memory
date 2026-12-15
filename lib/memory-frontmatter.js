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
const DELIMITER_LINE = /^---[ \t]*$/u;
/** Memory taxonomy supported by DSH auto-memory. */
export const MEMORY_TYPES = ["user", "feedback", "project", "reference"];
/** Memory names share DSH's skill-name shape so `[[name]]` maps to `name.md`. */
export const MEMORY_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
function stripUnquotedComment(text) {
    let quote = null;
    for (let index = 0; index < text.length; index += 1) {
        const ch = text[index];
        if (quote === '"') {
            if (ch === "\\") {
                index += 1;
                continue;
            }
            if (ch === '"')
                quote = null;
        }
        else if (quote === "'") {
            if (ch === "'") {
                if (text[index + 1] === "'") {
                    index += 1;
                    continue;
                }
                quote = null;
            }
        }
        else {
            const atBoundary = index === 0 || text[index - 1] === " " || text[index - 1] === "\t";
            if ((ch === '"' || ch === "'") && atBoundary) {
                quote = ch;
            }
            else if (ch === "#" && atBoundary) {
                return text.slice(0, index).trim();
            }
        }
    }
    return text.trim();
}
function parseDoubleQuotedScalar(trimmed) {
    let out = "";
    for (let index = 1; index < trimmed.length; index += 1) {
        const ch = trimmed[index];
        if (ch === "\\") {
            if (index + 1 >= trimmed.length)
                return undefined;
            const next = trimmed[index + 1];
            if (next === '"')
                out += '"';
            else if (next === "\\")
                out += "\\";
            else if (next === "n")
                out += "\n";
            else if (next === "r")
                out += "\r";
            else if (next === "t")
                out += "\t";
            else if (next === "/")
                out += "/";
            else
                out += next;
            index += 1;
            continue;
        }
        if (ch === '"') {
            const rest = trimmed.slice(index + 1).trim();
            if (rest.length === 0 || rest.startsWith("#")) {
                return out.trim();
            }
            return undefined;
        }
        out += ch;
    }
    return undefined;
}
function parseSingleQuotedScalar(trimmed) {
    let out = "";
    for (let index = 1; index < trimmed.length; index += 1) {
        const ch = trimmed[index];
        if (ch === "'") {
            if (trimmed[index + 1] === "'") {
                out += "'";
                index += 1;
                continue;
            }
            const rest = trimmed.slice(index + 1).trim();
            if (rest.length === 0 || rest.startsWith("#")) {
                return out.trim();
            }
            return undefined;
        }
        out += ch;
    }
    return undefined;
}
function scalar(value) {
    const trimmed = value.trim();
    if (trimmed.length === 0)
        return "";
    if (trimmed.startsWith('"')) {
        const parsed = parseDoubleQuotedScalar(trimmed);
        if (parsed !== undefined)
            return parsed;
    }
    else if (trimmed.startsWith("'")) {
        const parsed = parseSingleQuotedScalar(trimmed);
        if (parsed !== undefined)
            return parsed;
    }
    return stripUnquotedComment(trimmed);
}
function findFrontmatterEnd(lines) {
    for (let index = 1; index < lines.length; index += 1) {
        if (DELIMITER_LINE.test(lines[index]))
            return index;
    }
    return -1;
}
/**
 * Read a memory file's frontmatter fields and body.
 */
export function parseMemory(content) {
    const source = content.startsWith("\uFEFF") ? content.slice(1) : content;
    const lines = source.split(/\r?\n/u);
    if (lines.length === 0 || !DELIMITER_LINE.test(lines[0])) {
        return { frontmatter: false, body: source };
    }
    const end = findFrontmatterEnd(lines);
    if (end === -1)
        return { frontmatter: false, body: source };
    const top = {};
    const metadata = {};
    let inMetadata = false;
    let metadataIndent;
    for (const line of lines.slice(1, end)) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#"))
            continue;
        if (!/^[ \t]/u.test(line)) {
            inMetadata = false;
            metadataIndent = undefined;
            const match = /^([A-Za-z_][\w-]*)[ \t]*:(.*)$/u.exec(line);
            if (match === null)
                continue;
            const [, key, rest] = match;
            if (key === "metadata" && stripUnquotedComment(rest).trim().length === 0) {
                inMetadata = true;
            }
            else {
                top[key] = scalar(rest);
            }
            continue;
        }
        if (!inMetadata)
            continue;
        const match = /^([ \t]+)([A-Za-z_][\w-]*)[ \t]*:(.*)$/u.exec(line);
        if (match === null)
            continue;
        const [, indent, key, rest] = match;
        if (metadataIndent === undefined) {
            metadataIndent = indent;
        }
        if (indent === metadataIndent) {
            metadata[key] = scalar(rest);
        }
    }
    const result = {
        frontmatter: true,
        body: lines.slice(end + 1).join("\n").replace(/^\n+/u, "")
    };
    const name = top.name;
    const description = top.description;
    const type = metadata.type;
    const modified = metadata.modified;
    if (name !== undefined && name.length > 0)
        result.name = name;
    if (description !== undefined && description.length > 0)
        result.description = description;
    if (type !== undefined && type.length > 0)
        result.type = type;
    if (modified !== undefined && modified.length > 0)
        result.modified = modified;
    return result;
}
/**
 * Describe each frontmatter problem as a stable code plus a readable message.
 *
 * Codes stay stable when only the offending value changes, so callers can tell
 * "the same problem still exists" from "this edit introduced a new problem".
 */
export function memoryFrontmatterIssues(parsed, fileStem, filePath) {
    if (!parsed.frontmatter) {
        return [{ code: "frontmatter-missing", message: "no frontmatter (name, description, metadata.type)" }];
    }
    const issues = [];
    if (parsed.name === undefined) {
        issues.push({ code: "name-missing", message: "missing name" });
    }
    else if (!MEMORY_NAME.test(parsed.name)) {
        issues.push({
            code: "name-invalid",
            message: `name ${JSON.stringify(parsed.name)} is not kebab-case`
        });
    }
    else if (fileStem !== undefined && parsed.name !== fileStem) {
        const file = filePath ?? `${fileStem}.md`;
        issues.push({
            code: "name-unmatched",
            message: `name ${JSON.stringify(parsed.name)} does not match the file name ${file}, so [[${parsed.name}]] will not resolve`
        });
    }
    else if (filePath !== undefined && filePath.includes("/")) {
        issues.push({
            code: "name-nested",
            message: `name ${JSON.stringify(parsed.name)} matches the file name, but the file is in a subdirectory; ` +
                `[[${parsed.name}]] resolves to /memories/${parsed.name}.md, not this file`
        });
    }
    if (parsed.description === undefined) {
        issues.push({ code: "description-missing", message: "missing description" });
    }
    if (parsed.type === undefined) {
        issues.push({ code: "type-missing", message: "missing metadata.type" });
    }
    else if (!MEMORY_TYPES.includes(parsed.type)) {
        issues.push({
            code: "type-invalid",
            message: `metadata.type ${JSON.stringify(parsed.type)} is not one of ${MEMORY_TYPES.join(", ")}`
        });
    }
    return issues;
}
/**
 * List what a topic file's frontmatter is missing, for a non-blocking hint.
 */
export function memoryFrontmatterProblems(parsed, fileStem, filePath) {
    return memoryFrontmatterIssues(parsed, fileStem, filePath).map((issue) => issue.message);
}
/**
 * Record the write time in the `metadata.modified` frontmatter field.
 *
 * A file without frontmatter is left untouched. An existing `metadata.modified`
 * entry is updated in place (preserving indentation); if `metadata:` exists
 * without `modified`, `modified` is inserted using the block's child indent;
 * if frontmatter has no `metadata:` block, a new `metadata:` block with
 * `modified` is appended. Line endings, BOM, and every other line are preserved.
 */
export function touchModified(content, now = new Date()) {
    const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
    const source = bom.length > 0 ? content.slice(1) : content;
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const lines = source.split(/\r?\n/u);
    if (lines.length === 0 || !DELIMITER_LINE.test(lines[0]))
        return content;
    const end = findFrontmatterEnd(lines);
    if (end === -1)
        return content;
    const timestamp = now.toISOString();
    const frontmatter = lines.slice(1, end);
    let metadataStart = -1;
    let emptyFlowMetadata = false;
    for (let index = 0; index < frontmatter.length; index += 1) {
        const line = frontmatter[index];
        if (/^[ \t]/u.test(line))
            continue;
        const match = /^metadata[ \t]*:(.*)$/u.exec(line);
        if (match === null)
            continue;
        const value = stripUnquotedComment(match[1]).trim();
        if (value.length === 0 || value === "{}") {
            metadataStart = index;
            emptyFlowMetadata = value === "{}";
            break;
        }
    }
    if (metadataStart !== -1) {
        if (emptyFlowMetadata) {
            frontmatter[metadataStart] = frontmatter[metadataStart].replace(/[ \t]*\{\s*\}/u, "").trimEnd();
        }
        let childIndent;
        let nestedModified = -1;
        for (let index = metadataStart + 1; index < frontmatter.length; index += 1) {
            const line = frontmatter[index];
            const trimmed = line.trim();
            if (trimmed.length === 0 || trimmed.startsWith("#"))
                continue;
            if (!/^[ \t]/u.test(line))
                break;
            const match = /^([ \t]+)([A-Za-z_][\w-]*)[ \t]*:(.*)$/u.exec(line);
            if (match === null)
                continue;
            const [, indent, key] = match;
            if (childIndent === undefined) {
                childIndent = indent;
            }
            if (indent === childIndent && key === "modified" && nestedModified === -1) {
                nestedModified = index;
            }
        }
        if (nestedModified !== -1) {
            const prefix = /^([ \t]*modified[ \t]*:).*$/u.exec(frontmatter[nestedModified]);
            frontmatter[nestedModified] =
                prefix === null ? frontmatter[nestedModified] : `${prefix[1]} ${timestamp}`;
        }
        else {
            const indent = childIndent ?? "  ";
            frontmatter.splice(metadataStart + 1, 0, `${indent}modified: ${timestamp}`);
        }
    }
    else {
        const detectedIndent = frontmatter
            .map((line) => (/^[ \t]+(?:\S)/u.test(line) && !line.trimStart().startsWith("#") ? /^([ \t]+)/u.exec(line)?.[1] : undefined))
            .find((indent) => indent !== undefined);
        const indent = detectedIndent ?? "  ";
        frontmatter.push("metadata:", `${indent}modified: ${timestamp}`);
    }
    const next = [lines[0], ...frontmatter, ...lines.slice(end)].join(eol);
    return `${bom}${next}`;
}
