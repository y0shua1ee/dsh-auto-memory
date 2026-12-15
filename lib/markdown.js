/**
 * Pure Markdown preprocessing utilities.
 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
function matchFenceOpen(line) {
    const match = FENCE_OPEN.exec(line);
    if (match === null)
        return undefined;
    const run = match[1];
    const info = match[2];
    const char = run[0];
    // CommonMark §4.5: backtick fence info strings cannot contain backticks.
    if (char === "`" && info.includes("`"))
        return undefined;
    return { char, len: run.length };
}
function isFenceClose(line, fence) {
    const match = FENCE_CLOSE.exec(line);
    if (match === null)
        return false;
    const run = match[1];
    return run[0] === fence.char && run.length >= fence.len;
}
function isAsciiPunctuation(ch) {
    if (ch.length !== 1)
        return false;
    const code = ch.charCodeAt(0);
    return ((code >= 0x21 && code <= 0x2f) ||
        (code >= 0x3a && code <= 0x40) ||
        (code >= 0x5b && code <= 0x60) ||
        (code >= 0x7b && code <= 0x7e));
}
/**
 * Find the matching closing backtick run of exact length `tickLen` starting at
 * `searchStart`, stopping at paragraph boundaries (blank lines or fenced code
 * block openers) so an unclosed backtick does not swallow later blocks.
 */
function findInlineCodeClose(source, searchStart, tickLen, sameLineOnly) {
    let index = searchStart;
    while (index < source.length) {
        const ch = source[index];
        if (ch === "\n") {
            if (sameLineOnly)
                return -1;
            // Check if the next line is blank or opens a fenced code block.
            const lineStart = index + 1;
            const nextNewline = source.indexOf("\n", lineStart);
            const lineEnd = nextNewline === -1 ? source.length : nextNewline;
            const nextLine = source.slice(lineStart, lineEnd);
            if (nextLine.trim().length === 0 || matchFenceOpen(nextLine) !== undefined) {
                return -1;
            }
            index += 1;
            continue;
        }
        if (ch === "`") {
            let runEnd = index + 1;
            while (runEnd < source.length && source[runEnd] === "`") {
                runEnd += 1;
            }
            if (runEnd - index === tickLen) {
                return index;
            }
            index = runEnd;
            continue;
        }
        index += 1;
    }
    return -1;
}
function makeLine(inFence = false) {
    return {
        text: "",
        inFence,
        hadComment: false,
        hadNonWsOutsideComment: inFence,
        trailingCommentAtEol: false
    };
}
/**
 * Strip HTML comments (`<!-- ... -->`, single-line and multi-line) outside
 * fenced code blocks and inline code spans.
 *
 * - Preserves original EOL style (`\r\n` vs `\n`) without leaking stray `\r`.
 * - Leaves unclosed `<!--` intact so broken syntax does not erase the rest of
 *   the document.
 * - Collapses excessive blank lines (and leading/trailing blank lines exposed
 *   by removed comments) cleanly outside fenced code blocks.
 */
export function stripHtmlComments(markdown) {
    if (typeof markdown !== "string" || markdown.length === 0)
        return "";
    if (!markdown.includes("<!--"))
        return markdown;
    const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
    const normalized = markdown.replace(/\r\n/gu, "\n");
    const hadTrailingNewline = normalized.endsWith("\n");
    const lines = [];
    let fence;
    let anyRemoved = false;
    let cur = makeLine(false);
    let lineHasStarted = false;
    let index = 0;
    while (index < normalized.length) {
        if (!lineHasStarted) {
            const nextNewline = normalized.indexOf("\n", index);
            const lineEnd = nextNewline === -1 ? normalized.length : nextNewline;
            const fullLine = normalized.slice(index, lineEnd);
            if (fence !== undefined) {
                lines.push({
                    text: fullLine,
                    inFence: true,
                    hadComment: false,
                    hadNonWsOutsideComment: true,
                    trailingCommentAtEol: false
                });
                if (isFenceClose(fullLine, fence)) {
                    fence = undefined;
                }
                index = nextNewline === -1 ? normalized.length : nextNewline + 1;
                continue;
            }
            const opened = matchFenceOpen(fullLine);
            if (opened !== undefined) {
                fence = opened;
                lines.push({
                    text: fullLine,
                    inFence: true,
                    hadComment: false,
                    hadNonWsOutsideComment: true,
                    trailingCommentAtEol: false
                });
                index = nextNewline === -1 ? normalized.length : nextNewline + 1;
                continue;
            }
            cur = makeLine(false);
            lineHasStarted = true;
        }
        const ch = normalized[index];
        if (ch === "\n") {
            if (cur.trailingCommentAtEol && cur.hadNonWsOutsideComment) {
                cur.text = cur.text.replace(/[ \t]+$/u, "");
            }
            lines.push(cur);
            cur = makeLine(false);
            lineHasStarted = false;
            index += 1;
            continue;
        }
        // Backslash escape for ASCII punctuation outside code spans/fences.
        if (ch === "\\" && index + 1 < normalized.length && isAsciiPunctuation(normalized[index + 1])) {
            cur.text += normalized.slice(index, index + 2);
            cur.hadNonWsOutsideComment = true;
            cur.trailingCommentAtEol = false;
            index += 2;
            continue;
        }
        // Inline code span: match exact backtick run length.
        if (ch === "`") {
            let runEnd = index + 1;
            while (runEnd < normalized.length && normalized[runEnd] === "`") {
                runEnd += 1;
            }
            const tickLen = runEnd - index;
            const sameLineOnly = !cur.hadNonWsOutsideComment && /^(?: {4,}|\t)/u.test(cur.text);
            const closePos = findInlineCodeClose(normalized, runEnd, tickLen, sameLineOnly);
            if (closePos !== -1) {
                const span = normalized.slice(index, closePos + tickLen);
                const parts = span.split("\n");
                cur.text += parts[0];
                cur.hadNonWsOutsideComment = true;
                cur.trailingCommentAtEol = false;
                for (let partIndex = 1; partIndex < parts.length; partIndex += 1) {
                    lines.push(cur);
                    cur = makeLine(false);
                    cur.text = parts[partIndex];
                    cur.hadNonWsOutsideComment = true;
                }
                index = closePos + tickLen;
                continue;
            }
            cur.text += normalized.slice(index, runEnd);
            cur.hadNonWsOutsideComment = true;
            cur.trailingCommentAtEol = false;
            index = runEnd;
            continue;
        }
        // HTML comment outside fences and inline code spans.
        if (ch === "<" && normalized.startsWith("<!--", index)) {
            let closeEnd = -1;
            if (normalized[index + 4] === ">") {
                // HTML5 abruptly-closed empty comment: `<!-->`
                closeEnd = index + 5;
            }
            else if (normalized.startsWith("->", index + 4)) {
                // HTML5 abruptly-closed empty comment: `<!--->`
                closeEnd = index + 6;
            }
            else {
                const closeIdx = normalized.indexOf("-->", index + 4);
                if (closeIdx !== -1) {
                    closeEnd = closeIdx + 3;
                }
            }
            if (closeEnd === -1) {
                // Unclosed comment: keep verbatim so broken syntax never drops the rest of the doc.
                cur.text += "<!--";
                cur.hadNonWsOutsideComment = true;
                cur.trailingCommentAtEol = false;
                index += 4;
                continue;
            }
            anyRemoved = true;
            cur.hadComment = true;
            cur.trailingCommentAtEol = true;
            index = closeEnd;
            continue;
        }
        cur.text += ch;
        if (ch !== " " && ch !== "\t") {
            cur.hadNonWsOutsideComment = true;
            cur.trailingCommentAtEol = false;
        }
        index += 1;
    }
    if (lineHasStarted) {
        if (cur.trailingCommentAtEol && cur.hadNonWsOutsideComment) {
            cur.text = cur.text.replace(/[ \t]+$/u, "");
        }
        lines.push(cur);
    }
    if (!anyRemoved)
        return markdown;
    // Collapse standalone comment lines and resulting blank-line gaps outside fenced code blocks.
    const outputLines = [];
    let blankRun = [];
    let gapHasRemoved = false;
    const flushGap = (isAtEnd) => {
        const isAtStart = outputLines.length === 0;
        if (isAtStart) {
            if (!gapHasRemoved) {
                outputLines.push(...blankRun);
            }
        }
        else if (isAtEnd) {
            if (!gapHasRemoved) {
                outputLines.push(...blankRun);
            }
        }
        else if (gapHasRemoved) {
            if (blankRun.length >= 1) {
                outputLines.push("");
            }
        }
        else if (blankRun.length >= 3) {
            outputLines.push("", "");
        }
        else {
            outputLines.push(...blankRun);
        }
        blankRun = [];
        gapHasRemoved = false;
    };
    for (const record of lines) {
        if (!record.inFence && record.hadComment && !record.hadNonWsOutsideComment) {
            // Standalone comment line: drop and mark this gap as touched by comment removal.
            gapHasRemoved = true;
            continue;
        }
        if (!record.inFence && record.text.trim().length === 0) {
            blankRun.push(record.text);
            continue;
        }
        if (blankRun.length > 0 || gapHasRemoved) {
            flushGap(false);
        }
        outputLines.push(record.text);
    }
    if (blankRun.length > 0 || gapHasRemoved) {
        flushGap(true);
    }
    if (outputLines.length === 0)
        return "";
    const joined = outputLines.join(eol);
    return hadTrailingNewline ? `${joined}${eol}` : joined;
}
