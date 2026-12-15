/**
 * Parse frontmatter for DSH rule files under `.dsh/rules/` and `~/.dsh/rules/`.
 *
 * Only `paths` is meaningful here; every other frontmatter field is ignored.
 *
 * Semantics of `ParsedRule.paths`:
 * - `paths: undefined` — omitted, null, or malformed YAML frontmatter; the rule
 *   loads unconditionally.
 * - `paths: []` — explicit empty array (`paths: []`); the rule is conditional
 *   and matches no files.
 * - `paths: [...]` — conditional rule matching files that satisfy any glob.
 */
const DELIMITER_LINE = /^---[ \t]*$/u;
const BLOCK_SCALAR_HEADER = /^[|>](?:[+-]\d*|\d+[+-]?)?(?:[ \t]+#.*)?$/u;
const PATHS_HEADER = /^paths[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/u;
const LIST_ITEM = /^-(?:[ \t]+(.*)|[ \t]*)$/u;
const MAPPING_ENTRY = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:#[\]{},\s][^:]*?)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/u;
function leadingSpaces(line) {
    let count = 0;
    while (count < line.length && line[count] === " ")
        count += 1;
    return count;
}
function hasTabIndent(line) {
    for (let index = 0; index < line.length; index += 1) {
        const ch = line[index];
        if (ch === "\t")
            return true;
        if (ch !== " ")
            return false;
    }
    return false;
}
function parseDoubleQuoted(text, start) {
    let value = "";
    for (let index = start + 1; index < text.length; index += 1) {
        const ch = text[index];
        if (ch === "\\") {
            const next = text[index + 1];
            if (next === undefined)
                return undefined;
            switch (next) {
                case '"':
                    value += '"';
                    break;
                case "\\":
                    value += "\\";
                    break;
                case "/":
                    value += "/";
                    break;
                case "n":
                    value += "\n";
                    break;
                case "r":
                    value += "\r";
                    break;
                case "t":
                    value += "\t";
                    break;
                default:
                    value += `\\${next}`;
                    break;
            }
            index += 1;
            continue;
        }
        if (ch === '"') {
            return { value, end: index + 1 };
        }
        value += ch;
    }
    return undefined;
}
function parseSingleQuoted(text, start) {
    let value = "";
    for (let index = start + 1; index < text.length; index += 1) {
        const ch = text[index];
        if (ch === "'") {
            if (text[index + 1] === "'") {
                value += "'";
                index += 1;
                continue;
            }
            return { value, end: index + 1 };
        }
        value += ch;
    }
    return undefined;
}
function isQuoteStartDelimiter(ch) {
    return ch === " " || ch === "\t" || ch === "[" || ch === "{" || ch === "," || ch === ":";
}
/**
 * Strip a trailing YAML `#` comment outside quoted strings.
 *
 * Returns `undefined` if a quoted string on the line is unclosed.
 * Unquoted apostrophes inside tokens (e.g. `[don't/*.ts]`) are treated as
 * literal characters rather than starting a quoted string.
 */
function stripInlineComment(line) {
    let canStartQuote = true;
    for (let index = 0; index < line.length; index += 1) {
        const ch = line[index];
        if (canStartQuote && ch === '"') {
            const parsed = parseDoubleQuoted(line, index);
            if (parsed === undefined)
                return undefined;
            index = parsed.end - 1;
            canStartQuote = false;
            continue;
        }
        if (canStartQuote && ch === "'") {
            const parsed = parseSingleQuoted(line, index);
            if (parsed === undefined)
                return undefined;
            index = parsed.end - 1;
            canStartQuote = false;
            continue;
        }
        if (ch === "#" && (index === 0 || line[index - 1] === " " || line[index - 1] === "\t")) {
            return line.slice(0, index).trimEnd();
        }
        canStartQuote = isQuoteStartDelimiter(ch);
    }
    return line.trimEnd();
}
function parseSingleScalar(raw) {
    const stripped = stripInlineComment(raw);
    if (stripped === undefined)
        return { ok: false };
    const trimmed = stripped.trim();
    if (trimmed.length === 0)
        return { ok: true, value: "" };
    if (trimmed[0] === '"') {
        const parsed = parseDoubleQuoted(trimmed, 0);
        if (parsed === undefined)
            return { ok: false };
        if (trimmed.slice(parsed.end).trim().length > 0)
            return { ok: false };
        return { ok: true, value: parsed.value };
    }
    if (trimmed[0] === "'") {
        const parsed = parseSingleQuoted(trimmed, 0);
        if (parsed === undefined)
            return { ok: false };
        if (trimmed.slice(parsed.end).trim().length > 0)
            return { ok: false };
        return { ok: true, value: parsed.value };
    }
    return { ok: true, value: trimmed };
}
function updateFlowDepth(line, state) {
    let canStartQuote = true;
    for (let index = 0; index < line.length; index += 1) {
        const ch = line[index];
        if (canStartQuote && ch === '"') {
            const parsed = parseDoubleQuoted(line, index);
            if (parsed === undefined)
                return false;
            index = parsed.end - 1;
            canStartQuote = false;
            continue;
        }
        if (canStartQuote && ch === "'") {
            const parsed = parseSingleQuoted(line, index);
            if (parsed === undefined)
                return false;
            index = parsed.end - 1;
            canStartQuote = false;
            continue;
        }
        if (ch === "\\") {
            index += 1;
            canStartQuote = false;
            continue;
        }
        if (ch === "[") {
            state.brackets += 1;
        }
        else if (ch === "]") {
            state.brackets -= 1;
            if (state.brackets < 0)
                return false;
        }
        else if (ch === "{") {
            state.braces += 1;
        }
        else if (ch === "}") {
            state.braces -= 1;
            if (state.braces < 0)
                return false;
        }
        canStartQuote = isQuoteStartDelimiter(ch);
    }
    return true;
}
function collectFlowArray(firstChunk, frontmatter, startLine) {
    const depth = { brackets: 0, braces: 0 };
    if (!updateFlowDepth(firstChunk, depth))
        return undefined;
    const chunks = [firstChunk];
    let endLine = startLine;
    while (depth.brackets > 0 || depth.braces > 0) {
        endLine += 1;
        if (endLine >= frontmatter.length)
            return undefined;
        const rawLine = frontmatter[endLine];
        if (hasTabIndent(rawLine))
            return undefined;
        const stripped = stripInlineComment(rawLine);
        if (stripped === undefined)
            return undefined;
        if (!updateFlowDepth(stripped, depth))
            return undefined;
        chunks.push(stripped);
    }
    return { text: chunks.join("\n"), endLine };
}
function parseFlowArray(raw) {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("["))
        return undefined;
    const entries = [];
    let index = 1;
    const skipWhitespace = () => {
        while (index < trimmed.length &&
            (trimmed[index] === " " ||
                trimmed[index] === "\t" ||
                trimmed[index] === "\r" ||
                trimmed[index] === "\n")) {
            index += 1;
        }
    };
    for (;;) {
        skipWhitespace();
        if (index >= trimmed.length)
            return undefined;
        if (trimmed[index] === "]") {
            if (trimmed.slice(index + 1).trim().length > 0)
                return undefined;
            return entries;
        }
        if (trimmed[index] === ",")
            return undefined;
        if (trimmed[index] === '"') {
            const parsed = parseDoubleQuoted(trimmed, index);
            if (parsed === undefined)
                return undefined;
            index = parsed.end;
            if (parsed.value.length > 0)
                entries.push(parsed.value);
        }
        else if (trimmed[index] === "'") {
            const parsed = parseSingleQuoted(trimmed, index);
            if (parsed === undefined)
                return undefined;
            index = parsed.end;
            if (parsed.value.length > 0)
                entries.push(parsed.value);
        }
        else {
            let token = "";
            let innerBrackets = 0;
            let innerBraces = 0;
            while (index < trimmed.length) {
                const ch = trimmed[index];
                if (ch === "\\") {
                    token += ch;
                    const next = trimmed[index + 1];
                    if (next !== undefined) {
                        token += next;
                        index += 1;
                    }
                    index += 1;
                    continue;
                }
                if (ch === "[") {
                    innerBrackets += 1;
                    token += ch;
                    index += 1;
                    continue;
                }
                if (ch === "]") {
                    if (innerBrackets === 0)
                        break;
                    innerBrackets -= 1;
                    token += ch;
                    index += 1;
                    continue;
                }
                if (ch === "{") {
                    innerBraces += 1;
                    token += ch;
                    index += 1;
                    continue;
                }
                if (ch === "}") {
                    if (innerBraces === 0)
                        return undefined;
                    innerBraces -= 1;
                    token += ch;
                    index += 1;
                    continue;
                }
                if (ch === "," && innerBrackets === 0 && innerBraces === 0)
                    break;
                if (ch === "\n" || ch === "\r")
                    break;
                token += ch;
                index += 1;
            }
            if (innerBrackets !== 0 || innerBraces !== 0)
                return undefined;
            const item = token.trim();
            if (item.length > 0)
                entries.push(item);
        }
        skipWhitespace();
        if (index >= trimmed.length)
            return undefined;
        if (trimmed[index] === ",") {
            index += 1;
            continue;
        }
        if (trimmed[index] === "]") {
            continue;
        }
        return undefined;
    }
}
function parseCommaList(raw) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed === "null" || trimmed === "~") {
        return { ok: true, paths: undefined };
    }
    const entries = [];
    let index = 0;
    const skipSpaces = () => {
        while (index < trimmed.length && (trimmed[index] === " " || trimmed[index] === "\t")) {
            index += 1;
        }
    };
    while (index < trimmed.length) {
        skipSpaces();
        if (index >= trimmed.length)
            break;
        if (trimmed[index] === '"') {
            const parsed = parseDoubleQuoted(trimmed, index);
            if (parsed === undefined)
                return { ok: false };
            index = parsed.end;
            if (parsed.value.length > 0)
                entries.push(parsed.value);
            skipSpaces();
            if (index < trimmed.length) {
                if (trimmed[index] !== ",")
                    return { ok: false };
                index += 1;
            }
        }
        else if (trimmed[index] === "'") {
            const parsed = parseSingleQuoted(trimmed, index);
            if (parsed === undefined)
                return { ok: false };
            index = parsed.end;
            if (parsed.value.length > 0)
                entries.push(parsed.value);
            skipSpaces();
            if (index < trimmed.length) {
                if (trimmed[index] !== ",")
                    return { ok: false };
                index += 1;
            }
        }
        else {
            let token = "";
            let brackets = 0;
            let braces = 0;
            while (index < trimmed.length) {
                const ch = trimmed[index];
                if (ch === "\\") {
                    token += ch;
                    const next = trimmed[index + 1];
                    if (next !== undefined) {
                        token += next;
                        index += 1;
                    }
                    index += 1;
                    continue;
                }
                if (ch === "[") {
                    brackets += 1;
                }
                else if (ch === "]") {
                    brackets -= 1;
                    if (brackets < 0)
                        return { ok: false };
                }
                else if (ch === "{") {
                    braces += 1;
                }
                else if (ch === "}") {
                    braces -= 1;
                    if (braces < 0)
                        return { ok: false };
                }
                else if (ch === "," && brackets === 0 && braces === 0) {
                    index += 1;
                    break;
                }
                token += ch;
                index += 1;
            }
            if (brackets !== 0 || braces !== 0)
                return { ok: false };
            const item = token.trim();
            if (item.length > 0)
                entries.push(item);
        }
    }
    return { ok: true, paths: entries.length > 0 ? entries : undefined };
}
function validateOtherValue(rawValue, indent) {
    const trimmed = rawValue.trim();
    if (trimmed.length === 0)
        return { ok: true };
    if (BLOCK_SCALAR_HEADER.test(trimmed)) {
        return { ok: true, blockScalarIndent: indent };
    }
    const stripped = stripInlineComment(trimmed);
    if (stripped === undefined)
        return { ok: false };
    const clean = stripped.trim();
    if (clean.length === 0)
        return { ok: true };
    if (clean[0] === '"' || clean[0] === "'") {
        return parseSingleScalar(clean).ok ? { ok: true } : { ok: false };
    }
    if (clean[0] === "[" || clean[0] === "{") {
        const depth = { brackets: 0, braces: 0 };
        if (!updateFlowDepth(clean, depth))
            return { ok: false };
        if (depth.brackets > 0 || depth.braces > 0) {
            return { ok: true, openFlow: depth };
        }
    }
    return { ok: true };
}
function parseFrontmatterPaths(frontmatter) {
    let blockScalarIndent = null;
    let openFlow = null;
    let prevKeyIndent = null;
    let foundPaths = false;
    let parsedPaths;
    for (let index = 0; index < frontmatter.length; index += 1) {
        const line = frontmatter[index];
        if (line.trim().length === 0)
            continue;
        if (blockScalarIndent !== null) {
            const indent = leadingSpaces(line);
            if (indent > blockScalarIndent || (blockScalarIndent === 0 && line.startsWith("\t"))) {
                continue;
            }
            blockScalarIndent = null;
        }
        if (hasTabIndent(line)) {
            return { ok: false, error: "tab indentation in frontmatter" };
        }
        const indent = leadingSpaces(line);
        const trimmed = line.slice(indent);
        if (trimmed.startsWith("#"))
            continue;
        if (openFlow !== null) {
            const stripped = stripInlineComment(trimmed);
            if (stripped === undefined) {
                return { ok: false, error: "unclosed quoted string in flow collection" };
            }
            if (!updateFlowDepth(stripped, openFlow)) {
                return { ok: false, error: "malformed flow collection" };
            }
            if (openFlow.brackets === 0 && openFlow.braces === 0)
                openFlow = null;
            continue;
        }
        const pathsHeader = indent === 0 ? PATHS_HEADER.exec(trimmed) : null;
        if (pathsHeader !== null) {
            prevKeyIndent = 0;
            const rawRemainder = pathsHeader[1] ?? "";
            const stripped = stripInlineComment(rawRemainder);
            if (stripped === undefined) {
                return { ok: false, error: "unclosed quoted string in paths" };
            }
            const value = stripped.trim();
            if (value.startsWith("[")) {
                const collected = collectFlowArray(value, frontmatter, index);
                if (collected === undefined) {
                    return { ok: false, error: "unclosed or malformed inline paths array" };
                }
                const parsed = parseFlowArray(collected.text);
                if (parsed === undefined) {
                    return { ok: false, error: "malformed inline paths array" };
                }
                index = collected.endLine;
                parsedPaths = parsed;
                foundPaths = true;
                continue;
            }
            if (value.length > 0) {
                const parsed = parseCommaList(value);
                if (!parsed.ok) {
                    return { ok: false, error: "malformed paths value" };
                }
                parsedPaths = parsed.paths;
                foundPaths = true;
                continue;
            }
            // Empty `paths:` header — collect block list or indented flow array on following lines.
            const items = [];
            let handledFlow = false;
            for (let cursor = index + 1; cursor < frontmatter.length; cursor += 1) {
                const subLine = frontmatter[cursor];
                if (subLine.trim().length === 0)
                    continue;
                if (hasTabIndent(subLine)) {
                    return { ok: false, error: "tab indentation under paths" };
                }
                const subIndent = leadingSpaces(subLine);
                const subTrimmed = subLine.slice(subIndent);
                if (subTrimmed.startsWith("#"))
                    continue;
                if (items.length === 0 && subTrimmed.startsWith("[")) {
                    const subStripped = stripInlineComment(subTrimmed);
                    if (subStripped === undefined) {
                        return { ok: false, error: "unclosed quoted string in paths array" };
                    }
                    const collected = collectFlowArray(subStripped.trim(), frontmatter, cursor);
                    if (collected === undefined) {
                        return { ok: false, error: "unclosed or malformed inline paths array" };
                    }
                    const parsed = parseFlowArray(collected.text);
                    if (parsed === undefined) {
                        return { ok: false, error: "malformed inline paths array" };
                    }
                    index = collected.endLine;
                    parsedPaths = parsed;
                    foundPaths = true;
                    handledFlow = true;
                    break;
                }
                const listMatch = LIST_ITEM.exec(subTrimmed);
                if (listMatch !== null) {
                    const scalar = parseSingleScalar(listMatch[1] ?? "");
                    if (!scalar.ok) {
                        return { ok: false, error: "malformed paths list item" };
                    }
                    if (scalar.value.length > 0)
                        items.push(scalar.value);
                    index = cursor;
                    continue;
                }
                if (subIndent === 0)
                    break;
                // Indented non-list content directly under `paths:` is not a valid paths list.
                return { ok: false, error: "invalid indented content under paths" };
            }
            if (!handledFlow) {
                parsedPaths = items.length > 0 ? items : undefined;
                foundPaths = true;
            }
            continue;
        }
        const listMatch = LIST_ITEM.exec(trimmed);
        if (listMatch !== null) {
            const checked = validateOtherValue(listMatch[1] ?? "", indent);
            if (!checked.ok) {
                return { ok: false, error: "malformed frontmatter list item" };
            }
            if (checked.blockScalarIndent !== undefined)
                blockScalarIndent = checked.blockScalarIndent;
            if (checked.openFlow !== undefined)
                openFlow = checked.openFlow;
            continue;
        }
        const mappingMatch = MAPPING_ENTRY.exec(trimmed);
        if (mappingMatch !== null) {
            prevKeyIndent = indent;
            const checked = validateOtherValue(mappingMatch[1] ?? "", indent);
            if (!checked.ok) {
                return { ok: false, error: "malformed frontmatter value" };
            }
            if (checked.blockScalarIndent !== undefined)
                blockScalarIndent = checked.blockScalarIndent;
            if (checked.openFlow !== undefined)
                openFlow = checked.openFlow;
            continue;
        }
        // Indented continuation of a plain multiline scalar is allowed; a bare
        // non-mapping line at column 0 (or not indented under a key) is malformed.
        if (indent === 0 || prevKeyIndent === null || indent <= prevKeyIndent) {
            return { ok: false, error: "invalid YAML mapping line" };
        }
        if (stripInlineComment(trimmed) === undefined) {
            return { ok: false, error: "unclosed quoted string in frontmatter" };
        }
    }
    if (openFlow !== null) {
        return { ok: false, error: "unclosed flow collection in frontmatter" };
    }
    return { ok: true, paths: foundPaths ? parsedPaths : undefined };
}
/**
 * Read the rule body and its optional path patterns.
 */
export function parseRule(content) {
    const source = content.startsWith("\uFEFF") ? content.slice(1) : content;
    const lines = source.split(/\r?\n/u);
    if (lines[0] === undefined || !DELIMITER_LINE.test(lines[0]))
        return { body: source };
    let end = -1;
    for (let index = 1; index < lines.length; index += 1) {
        if (DELIMITER_LINE.test(lines[index])) {
            end = index;
            break;
        }
    }
    if (end === -1)
        return { body: source, parseError: "unclosed frontmatter delimiter" };
    const frontmatter = lines.slice(1, end);
    const body = lines.slice(end + 1).join("\n").replace(/^\n+/u, "");
    const result = parseFrontmatterPaths(frontmatter);
    if (!result.ok) {
        return { body, parseError: result.error };
    }
    return result.paths === undefined ? { body } : { paths: result.paths, body };
}
