import { homedir } from "node:os";
import { posix, win32 } from "node:path";
const MAX_SHELL_PATHS = 50;
const MAX_PATCH_PATHS = 500;
function isBlockedNetworkPath(target) {
    if (target.length === 0)
        return false;
    const extendedUnc = /^[/\\]{2}[?.][/\\]UNC(?:[/\\]([^/\\]+))?(?:[/\\]|$)/iu.exec(target);
    if (extendedUnc !== null) {
        const host = (extendedUnc[1] ?? "").toLowerCase();
        return host !== "wsl$" && host !== "wsl.localhost";
    }
    if (/^[/\\]{2}[?.][/\\][A-Za-z]:(?:[/\\]|$)/u.test(target)) {
        return false;
    }
    if (target.startsWith("\\\\") || /^\/\/[^/]/u.test(target) || /^\/\\|^\\\//u.test(target)) {
        const hostMatch = /^[/\\]{2}([^/\\]+)/u.exec(target);
        const host = (hostMatch?.[1] ?? "").toLowerCase();
        if (host === "wsl$" || host === "wsl.localhost")
            return false;
        return true;
    }
    const collapsed = target.replace(/^\/+/u, "/");
    if (/^\/(?:net|network)(?:\/|$)/iu.test(collapsed)) {
        return true;
    }
    return false;
}
function isWindowsStylePath(target) {
    return (/^[A-Za-z]:(?:[/\\]|$)/u.test(target) ||
        /^[/\\]{2}[?.][/\\][A-Za-z]:(?:[/\\]|$)/u.test(target) ||
        /^[/\\]{2}(?:[?.][/\\]UNC[/\\])?wsl(?:\$|\.localhost)(?:[/\\]|$)/iu.test(target));
}
function resolveCandidatePath(operand, effectiveCwd, shell) {
    if (operand.length === 0 || operand.trim().length === 0)
        return undefined;
    if (operand.includes("\0"))
        return undefined;
    if (operand === "-" || operand.startsWith("-"))
        return undefined;
    if (/[*?[]/u.test(operand))
        return undefined;
    if (operand.startsWith("$") || /\$(?:[A-Za-z_({@*?!#0-9-]|env:)/iu.test(operand))
        return undefined;
    if (/%[^%\s]+%/u.test(operand))
        return undefined;
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(operand))
        return undefined;
    if (operand === "/dev/null" || (shell === "pwsh" && /^nul$/iu.test(operand)))
        return undefined;
    if (isBlockedNetworkPath(operand))
        return undefined;
    let expanded = operand;
    const home = homedir();
    if (expanded === "~") {
        expanded = home;
    }
    else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
        const rest = expanded.slice(2);
        const homeIsWin = isWindowsStylePath(home);
        expanded = homeIsWin ? win32.join(home, rest) : posix.join(home, rest.replaceAll("\\", "/"));
    }
    if (isBlockedNetworkPath(expanded))
        return undefined;
    const useWin = isWindowsStylePath(expanded) ||
        (effectiveCwd !== undefined && isWindowsStylePath(effectiveCwd));
    if (useWin) {
        if (win32.isAbsolute(expanded))
            return win32.resolve(expanded);
        if (effectiveCwd === undefined)
            return undefined;
        return win32.resolve(effectiveCwd, expanded);
    }
    const normalized = shell === "pwsh" ? expanded.replaceAll("\\", "/") : expanded;
    if (posix.isAbsolute(normalized))
        return posix.resolve(normalized);
    if (effectiveCwd === undefined)
        return undefined;
    return posix.resolve(effectiveCwd, normalized);
}
function dedupeKey(resolvedPath) {
    return process.platform === "win32" || isWindowsStylePath(resolvedPath)
        ? resolvedPath.toLowerCase()
        : resolvedPath;
}
/**
 * Tokenize a shell command string into sequential subcommands, respecting
 * single/double quotes, shell-specific escapes, line continuations, comments,
 * and command separators (`&&`, `||`, `;`, `|`, newlines).
 */
function tokenizeCommand(command, shell) {
    const segments = [];
    let tokens = [];
    let buf = "";
    let inWord = false;
    let wordQuoted = false;
    const flushWord = () => {
        if (!inWord)
            return;
        tokens.push({ value: buf, quoted: wordQuoted });
        buf = "";
        inWord = false;
        wordQuoted = false;
    };
    const pushSegment = (separator) => {
        flushWord();
        if (tokens.length > 0) {
            segments.push({ tokens, separator });
            tokens = [];
        }
    };
    let index = 0;
    const len = command.length;
    while (index < len) {
        const ch = command[index];
        // Line continuation outside quotes.
        if (shell === "bash" && ch === "\\") {
            if (command[index + 1] === "\n") {
                index += 2;
                continue;
            }
            if (command[index + 1] === "\r" && command[index + 2] === "\n") {
                index += 3;
                continue;
            }
            if (index + 1 < len) {
                buf += command[index + 1];
                inWord = true;
                index += 2;
                continue;
            }
            buf += ch;
            inWord = true;
            index += 1;
            continue;
        }
        if (shell === "pwsh" && ch === "`") {
            if (command[index + 1] === "\n") {
                index += 2;
                continue;
            }
            if (command[index + 1] === "\r" && command[index + 2] === "\n") {
                index += 3;
                continue;
            }
            if (index + 1 < len) {
                buf += command[index + 1];
                inWord = true;
                index += 2;
                continue;
            }
            buf += ch;
            inWord = true;
            index += 1;
            continue;
        }
        // Horizontal whitespace ends current token.
        if (ch === " " || ch === "\t") {
            flushWord();
            index += 1;
            continue;
        }
        // Newlines end the current subcommand.
        if (ch === "\n" || ch === "\r") {
            pushSegment("\n");
            if (ch === "\r" && command[index + 1] === "\n") {
                index += 2;
            }
            else {
                index += 1;
            }
            continue;
        }
        // Shell comments at token boundaries run to end of line.
        if (ch === "#" && !inWord) {
            while (index < len && command[index] !== "\n" && command[index] !== "\r") {
                index += 1;
            }
            continue;
        }
        // Subcommand separators.
        if (ch === ";") {
            pushSegment(";");
            index += 1;
            continue;
        }
        if (ch === "&" && command[index + 1] === "&") {
            pushSegment("&&");
            index += 2;
            continue;
        }
        if (ch === "|" && command[index + 1] === "|") {
            pushSegment("||");
            index += 2;
            continue;
        }
        if (ch === "|") {
            pushSegment("|");
            index += command[index + 1] === "&" ? 2 : 1;
            continue;
        }
        // Single-quoted string.
        if (ch === "'") {
            inWord = true;
            wordQuoted = true;
            index += 1;
            while (index < len) {
                if (command[index] === "'") {
                    if (shell === "pwsh" && command[index + 1] === "'") {
                        buf += "'";
                        index += 2;
                        continue;
                    }
                    index += 1;
                    break;
                }
                buf += command[index];
                index += 1;
            }
            continue;
        }
        // Double-quoted string.
        if (ch === '"') {
            inWord = true;
            wordQuoted = true;
            index += 1;
            while (index < len) {
                const inner = command[index];
                if (inner === '"') {
                    index += 1;
                    break;
                }
                if (shell === "bash" && inner === "\\" && index + 1 < len) {
                    const next = command[index + 1];
                    if (next === "\n") {
                        index += 2;
                        continue;
                    }
                    if (next === "\r" && command[index + 2] === "\n") {
                        index += 3;
                        continue;
                    }
                    if (next === '"' || next === "\\" || next === "$" || next === "`") {
                        buf += next;
                        index += 2;
                        continue;
                    }
                }
                if (shell === "pwsh" && inner === "`" && index + 1 < len) {
                    const next = command[index + 1];
                    if (next === "\n") {
                        index += 2;
                        continue;
                    }
                    if (next === "\r" && command[index + 2] === "\n") {
                        index += 3;
                        continue;
                    }
                    if (next === "t")
                        buf += "\t";
                    else if (next === "n")
                        buf += "\n";
                    else if (next === "r")
                        buf += "\r";
                    else
                        buf += next;
                    index += 2;
                    continue;
                }
                buf += inner;
                index += 1;
            }
            continue;
        }
        // Redirection operators outside quotes.
        if (ch === ">" || ch === "<") {
            // Check for leading fd number / stream prefix in `buf` (e.g. `2>`, `1>>`, `&>`, `*>`)
            let prefix = "";
            if (inWord && !wordQuoted && /^(?:\d+|&|\*)$/u.test(buf)) {
                prefix = buf;
                buf = "";
                inWord = false;
                wordQuoted = false;
            }
            else {
                flushWord();
            }
            let op = ch;
            index += 1;
            if (ch === ">" && (command[index] === ">" || command[index] === "|")) {
                op += command[index];
                index += 1;
            }
            else if (ch === "<" && command[index] === "<") {
                op += "<";
                index += 1;
                if (command[index] === "<") {
                    op += "<";
                    index += 1;
                }
            }
            // Handle fd duplication like `2>&1`, `>&2`, `<&0`.
            if (command[index] === "&") {
                op += "&";
                index += 1;
                while (index < len && /[0-9-]/u.test(command[index])) {
                    op += command[index];
                    index += 1;
                }
            }
            tokens.push({ value: `${prefix}${op}`, quoted: false, operator: `${prefix}${op}` });
            continue;
        }
        // PowerShell comma array separator outside quotes: link adjacent array items.
        if (shell === "pwsh" && ch === ",") {
            flushWord();
            if (tokens.length > 0 && tokens[tokens.length - 1].operator === undefined) {
                tokens[tokens.length - 1].followedByComma = true;
            }
            index += 1;
            continue;
        }
        buf += ch;
        inWord = true;
        index += 1;
    }
    pushSegment("eof");
    return segments;
}
/**
 * Strip redirection tokens from a subcommand:
 * - Write/mutating redirections (`>`, `>>`, `>|`, `2>`, `&>`, `*>`, etc.) drop
 *   both the operator and its target operand.
 * - Heredoc / herestring redirections (`<<`, `<<<`) drop both operator and word.
 * - Fd duplications (`2>&1`, `>&2`, `<&0`) drop only the operator token.
 * - Plain input redirection (`<`) drops only `<` so a read-only command like
 *   `wc -l < src/a.ts` still sees `src/a.ts`.
 */
function stripRedirections(tokens) {
    const result = [];
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token.operator === undefined) {
            result.push(token);
            continue;
        }
        const op = token.operator;
        // Fd duplication (e.g. `2>&1`, `>&2`, `<&0`) has no separate filename token.
        if (/[<>]&[0-9-]+$/u.test(op)) {
            continue;
        }
        // Plain read redirection `<`: drop operator, keep following operand.
        if (op === "<") {
            continue;
        }
        // Write/append redirections (`>`, `>>`, `>|`, `2>`, `&>`, `*>`, etc.) and
        // heredoc/herestring (`<<`, `<<<`): skip the target token too.
        index += 1;
    }
    return result;
}
function commandBaseName(rawCommand, shell) {
    const base = rawCommand.replace(/^.*[/\\]/u, "");
    if (shell === "pwsh") {
        return base.replace(/\.exe$/iu, "").toLowerCase();
    }
    return base.replace(/\.exe$/iu, "");
}
function parseSimpleUnixCommand(args, valueFlags, shortValueChars, options) {
    const files = [];
    let afterDoubleDash = false;
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index];
        const value = token.value;
        if (afterDoubleDash) {
            files.push(value);
            continue;
        }
        if (!token.quoted && value === "--") {
            afterDoubleDash = true;
            continue;
        }
        if (!token.quoted && options?.skipPlusArgs && value.startsWith("+")) {
            continue;
        }
        if (!token.quoted && value.startsWith("-") && value.length > 1) {
            if (value.startsWith("--")) {
                if (!value.includes("=") && valueFlags.has(value)) {
                    index += 1;
                }
                continue;
            }
            // Special-case BSD `stat -f "%z" file` vs GNU `stat -f file`.
            if (options?.statMode && value === "-f") {
                const next = args[index + 1];
                if (next !== undefined && next.value.includes("%")) {
                    index += 1;
                }
                continue;
            }
            if (valueFlags.has(value)) {
                index += 1;
                continue;
            }
            // Combined short flags: check if a value-taking short flag appears.
            for (let c = 1; c < value.length; c += 1) {
                if (shortValueChars.has(value[c])) {
                    if (c === value.length - 1) {
                        index += 1;
                    }
                    break;
                }
            }
            continue;
        }
        files.push(value);
    }
    return files;
}
function parseSedCommand(args) {
    let hasQuiet = false;
    let hasInPlace = false;
    let afterDoubleDash = false;
    // First pass: check read-only requirement (`-n`/`--quiet`/`--silent` AND no `-i`/`--in-place`).
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index];
        const value = token.value;
        if (afterDoubleDash)
            break;
        if (!token.quoted && value === "--") {
            afterDoubleDash = true;
            continue;
        }
        if (!token.quoted && value.startsWith("-") && value.length > 1) {
            if (value === "--quiet" || value === "--silent") {
                hasQuiet = true;
                continue;
            }
            if (value === "--in-place" || value.startsWith("--in-place=")) {
                hasInPlace = true;
                continue;
            }
            if (value === "--expression" || value === "--file" || value === "--line-length") {
                index += 1;
                continue;
            }
            if (value.startsWith("--"))
                continue;
            for (let c = 1; c < value.length; c += 1) {
                const flag = value[c];
                if (flag === "n") {
                    hasQuiet = true;
                }
                else if (flag === "i") {
                    hasInPlace = true;
                    break;
                }
                else if (flag === "e" || flag === "f" || flag === "l") {
                    if (c === value.length - 1) {
                        index += 1;
                    }
                    break;
                }
            }
        }
    }
    if (!hasQuiet || hasInPlace)
        return [];
    // Second pass: collect file operands after skipping script arguments.
    const files = [];
    let hasScript = false;
    afterDoubleDash = false;
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index];
        const value = token.value;
        if (afterDoubleDash) {
            if (!hasScript) {
                hasScript = true;
            }
            else {
                files.push(value);
            }
            continue;
        }
        if (!token.quoted && value === "--") {
            afterDoubleDash = true;
            continue;
        }
        if (!token.quoted && value.startsWith("-") && value.length > 1) {
            if (value === "--expression" || value === "--file") {
                hasScript = true;
                index += 1;
                continue;
            }
            if (value.startsWith("--expression=") || value.startsWith("--file=")) {
                hasScript = true;
                continue;
            }
            if (value === "--line-length") {
                index += 1;
                continue;
            }
            if (value.startsWith("--"))
                continue;
            for (let c = 1; c < value.length; c += 1) {
                const flag = value[c];
                if (flag === "e" || flag === "f") {
                    hasScript = true;
                    if (c === value.length - 1) {
                        index += 1;
                    }
                    break;
                }
                if (flag === "l") {
                    if (c === value.length - 1) {
                        index += 1;
                    }
                    break;
                }
            }
            continue;
        }
        if (!hasScript) {
            hasScript = true;
        }
        else {
            files.push(value);
        }
    }
    return files;
}
const GREP_LONG_VALUE_FLAGS = new Set([
    "--regexp",
    "--file",
    "--max-count",
    "--after-context",
    "--before-context",
    "--context",
    "--directories",
    "--devices",
    "--include",
    "--exclude",
    "--exclude-from",
    "--exclude-dir",
    "--label",
    "--color",
    "--colour",
    "--binary-files",
    "--group-separator",
    "--glob",
    "--type"
]);
const GREP_SHORT_VALUE_CHARS = new Set(["e", "f", "m", "A", "B", "C", "d", "D", "g", "t"]);
const RG_LONG_VALUE_FLAGS = new Set([
    "--regexp",
    "--file",
    "--max-count",
    "--after-context",
    "--before-context",
    "--context",
    "--glob",
    "--iglob",
    "--type",
    "--type-not",
    "--type-add",
    "--type-clear",
    "--max-depth",
    "--max-columns",
    "--max-filesize",
    "--threads",
    "--replace",
    "--encoding",
    "--color",
    "--colors",
    "--engine",
    "--sort",
    "--sortr",
    "--ignore-file",
    "--pre",
    "--pre-glob",
    "--path-separator",
    "--field-context-separator",
    "--field-match-separator",
    "--context-separator"
]);
const RG_SHORT_VALUE_CHARS = new Set([
    "e",
    "f",
    "m",
    "A",
    "B",
    "C",
    "g",
    "t",
    "T",
    "M",
    "j",
    "d",
    "r",
    "E"
]);
function parseSearchCommand(args, isRg) {
    const longValueFlags = isRg ? RG_LONG_VALUE_FLAGS : GREP_LONG_VALUE_FLAGS;
    const shortValueChars = isRg ? RG_SHORT_VALUE_CHARS : GREP_SHORT_VALUE_CHARS;
    const files = [];
    let hasPattern = false;
    let afterDoubleDash = false;
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index];
        const value = token.value;
        if (afterDoubleDash) {
            if (!hasPattern) {
                hasPattern = true;
            }
            else {
                files.push(value);
            }
            continue;
        }
        if (!token.quoted && value === "--") {
            afterDoubleDash = true;
            continue;
        }
        if (!token.quoted && value.startsWith("-") && value.length > 1) {
            if (value.startsWith("--")) {
                const eqIdx = value.indexOf("=");
                const flagName = eqIdx === -1 ? value : value.slice(0, eqIdx);
                if (flagName === "--regexp" || flagName === "--file") {
                    hasPattern = true;
                }
                if (eqIdx === -1 && longValueFlags.has(flagName)) {
                    index += 1;
                }
                continue;
            }
            for (let c = 1; c < value.length; c += 1) {
                const flag = value[c];
                if (flag === "e" || flag === "f") {
                    hasPattern = true;
                }
                if (shortValueChars.has(flag)) {
                    if (c === value.length - 1) {
                        index += 1;
                    }
                    break;
                }
            }
            continue;
        }
        if (!hasPattern) {
            hasPattern = true;
        }
        else {
            files.push(value);
        }
    }
    return files;
}
const AWK_LONG_VALUE_FLAGS = new Set([
    "--file",
    "--field-separator",
    "--assign",
    "--include",
    "--load",
    "--exec"
]);
const AWK_SHORT_VALUE_CHARS = new Set(["f", "F", "v", "i", "l", "E"]);
function parseAwkCommand(args) {
    const files = [];
    let hasProgram = false;
    let afterDoubleDash = false;
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index];
        const value = token.value;
        if (afterDoubleDash) {
            if (!hasProgram) {
                hasProgram = true;
            }
            else if (token.quoted || !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(value)) {
                files.push(value);
            }
            continue;
        }
        if (!token.quoted && value === "--") {
            afterDoubleDash = true;
            continue;
        }
        if (!token.quoted && value.startsWith("-") && value.length > 1) {
            if (value.startsWith("--")) {
                const eqIdx = value.indexOf("=");
                const flagName = eqIdx === -1 ? value : value.slice(0, eqIdx);
                if (flagName === "--file" || flagName === "--exec") {
                    hasProgram = true;
                }
                if (eqIdx === -1 && AWK_LONG_VALUE_FLAGS.has(flagName)) {
                    index += 1;
                }
                continue;
            }
            for (let c = 1; c < value.length; c += 1) {
                const flag = value[c];
                if (flag === "f" || flag === "E") {
                    hasProgram = true;
                }
                if (AWK_SHORT_VALUE_CHARS.has(flag)) {
                    if (c === value.length - 1) {
                        index += 1;
                    }
                    break;
                }
            }
            continue;
        }
        if (!hasProgram) {
            hasProgram = true;
        }
        else if (token.quoted || !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(value)) {
            files.push(value);
        }
    }
    return files;
}
const PWSH_PATH_PARAMS = new Set(["-path", "-literalpath", "-pspath", "-lp"]);
const PWSH_CMDLET_VALUE_PARAMS = {
    "get-content": new Set([
        "-readcount",
        "-totalcount",
        "-first",
        "-head",
        "-tail",
        "-last",
        "-delimiter",
        "-encoding",
        "-stream",
        "-filter",
        "-include",
        "-exclude",
        "-credential"
    ]),
    "select-string": new Set([
        "-pattern",
        "-context",
        "-encoding",
        "-culture",
        "-include",
        "-exclude",
        "-inputobject"
    ]),
    "get-item": new Set(["-filter", "-include", "-exclude", "-stream", "-credential"]),
    "test-path": new Set([
        "-pathtype",
        "-filter",
        "-include",
        "-exclude",
        "-olderthan",
        "-newerthan",
        "-credential"
    ])
};
function consumePwshValueList(args, startIndex, inlineVal, inlineFollowedByComma, collect) {
    let index = startIndex;
    if (inlineVal !== undefined) {
        if (inlineVal.length > 0 && collect !== undefined) {
            collect.push(inlineVal);
        }
        if (!inlineFollowedByComma)
            return index;
    }
    let expectNext = true;
    while (expectNext && index + 1 < args.length) {
        const next = args[index + 1];
        if (!next.quoted && next.value.startsWith("-") && next.value.length > 1)
            break;
        if (collect !== undefined)
            collect.push(next.value);
        index += 1;
        expectNext = Boolean(next.followedByComma);
    }
    return index;
}
function parsePwshCmdlet(canonicalCmd, args) {
    const valueParams = PWSH_CMDLET_VALUE_PARAMS[canonicalCmd];
    const isSelectString = canonicalCmd === "select-string";
    const explicitPaths = [];
    const positional = [];
    let hasPattern = false;
    let afterDoubleDash = false;
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index];
        const value = token.value;
        if (afterDoubleDash) {
            positional.push(value);
            continue;
        }
        if (!token.quoted && value === "--") {
            afterDoubleDash = true;
            continue;
        }
        if (!token.quoted && value.startsWith("-") && value.length > 1) {
            const colonIdx = value.indexOf(":");
            const rawParam = colonIdx === -1 ? value : value.slice(0, colonIdx);
            const inlineVal = colonIdx === -1 ? undefined : value.slice(colonIdx + 1);
            const param = rawParam.toLowerCase();
            if (PWSH_PATH_PARAMS.has(param)) {
                index = consumePwshValueList(args, index, inlineVal, token.followedByComma, explicitPaths);
                continue;
            }
            if (isSelectString && param === "-pattern") {
                hasPattern = true;
                index = consumePwshValueList(args, index, inlineVal, token.followedByComma);
                continue;
            }
            if (valueParams.has(param)) {
                index = consumePwshValueList(args, index, inlineVal, token.followedByComma);
                continue;
            }
            // Unknown or switch parameter (e.g. -Raw, -Force, -Quiet): skip just the flag.
            continue;
        }
        positional.push(value);
    }
    if (isSelectString) {
        // PowerShell Select-String positional order: 0 = Pattern, 1+ = Path.
        const rest = hasPattern ? positional : positional.slice(1);
        return [...explicitPaths, ...rest];
    }
    return [...explicitPaths, ...positional];
}
function parseCdTarget(args, shell) {
    if (args.length === 0) {
        return shell === "bash" ? { kind: "home" } : { kind: "noop" };
    }
    let afterDoubleDash = false;
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index];
        const value = token.value;
        if (afterDoubleDash) {
            if (value === "-" || (shell === "pwsh" && value === "+"))
                return { kind: "unknown" };
            return { kind: "path", value };
        }
        if (!token.quoted && value === "--") {
            afterDoubleDash = true;
            continue;
        }
        if (shell === "pwsh" && !token.quoted && value.startsWith("-") && value.length > 1) {
            const colonIdx = value.indexOf(":");
            const param = (colonIdx === -1 ? value : value.slice(0, colonIdx)).toLowerCase();
            const inlineVal = colonIdx === -1 ? undefined : value.slice(colonIdx + 1);
            if (PWSH_PATH_PARAMS.has(param)) {
                const target = inlineVal !== undefined ? inlineVal : args[index + 1]?.value;
                if (target === undefined || target.length === 0)
                    return { kind: "noop" };
                if (target === "-" || target === "+")
                    return { kind: "unknown" };
                return { kind: "path", value: target };
            }
            if (param === "-stackname") {
                index += 1;
                return { kind: "unknown" };
            }
            continue;
        }
        if (shell === "bash" && !token.quoted && (value === "-P" || value === "-L" || value === "-e")) {
            continue;
        }
        if (value === "-" || (shell === "pwsh" && value === "+")) {
            return { kind: "unknown" };
        }
        if (!token.quoted && value.startsWith("-")) {
            return { kind: "unknown" };
        }
        return { kind: "path", value };
    }
    return { kind: "noop" };
}
const HEAD_TAIL_VALUE_FLAGS = new Set([
    "-n",
    "-c",
    "-s",
    "--lines",
    "--bytes",
    "--sleep-interval",
    "--pid"
]);
const HEAD_TAIL_SHORT_VALUE_CHARS = new Set(["n", "c", "s"]);
const LESS_MORE_VALUE_FLAGS = new Set([
    "-p",
    "-P",
    "-j",
    "-x",
    "-b",
    "-h",
    "-o",
    "-O",
    "-T",
    "-t",
    "-y",
    "-z"
]);
const LESS_MORE_SHORT_VALUE_CHARS = new Set(["p", "P", "j", "x", "b", "h", "o", "O", "T", "t", "y", "z"]);
const NL_VALUE_FLAGS = new Set([
    "-b",
    "-d",
    "-f",
    "-h",
    "-i",
    "-l",
    "-n",
    "-s",
    "-v",
    "-w",
    "--body-numbering",
    "--section-delimiter",
    "--footer-numbering",
    "--header-numbering",
    "--line-increment",
    "--join-blank-lines",
    "--number-format",
    "--number-separator",
    "--starting-line-number",
    "--number-width"
]);
const NL_SHORT_VALUE_CHARS = new Set(["b", "d", "f", "h", "i", "l", "n", "s", "v", "w"]);
const BAT_VALUE_FLAGS = new Set([
    "-l",
    "--language",
    "-H",
    "--highlight-line",
    "-r",
    "--line-range",
    "--theme",
    "--style",
    "--color",
    "--decorations",
    "--paging",
    "--pager",
    "--tabs",
    "--wrap",
    "--terminal-width",
    "-m",
    "--map-syntax",
    "--file-name"
]);
const BAT_SHORT_VALUE_CHARS = new Set(["l", "H", "r", "m"]);
const WC_VALUE_FLAGS = new Set(["--files0-from", "--total"]);
const FILE_VALUE_FLAGS = new Set([
    "-m",
    "--magic-file",
    "-f",
    "--files-from",
    "-F",
    "--separator",
    "-e",
    "--exclude",
    "-P",
    "--parameter"
]);
const FILE_SHORT_VALUE_CHARS = new Set(["m", "f", "F", "e", "P"]);
const STAT_VALUE_FLAGS = new Set(["-c", "--format", "--printf", "-t"]);
const STAT_SHORT_VALUE_CHARS = new Set(["c", "t"]);
const EMPTY_SET = new Set();
function extractOperandsForCommand(cmd, args, shell) {
    if (shell === "pwsh") {
        switch (cmd) {
            case "get-content":
            case "gc":
            case "type":
            case "cat":
                return parsePwshCmdlet("get-content", args);
            case "select-string":
            case "sls":
                return parsePwshCmdlet("select-string", args);
            case "get-item":
            case "gi":
                return parsePwshCmdlet("get-item", args);
            case "test-path":
                return parsePwshCmdlet("test-path", args);
            case "head":
            case "tail":
                return parseSimpleUnixCommand(args, HEAD_TAIL_VALUE_FLAGS, HEAD_TAIL_SHORT_VALUE_CHARS);
            case "rg":
                return parseSearchCommand(args, true);
            case "grep":
            case "egrep":
            case "fgrep":
                return parseSearchCommand(args, false);
            default:
                return [];
        }
    }
    switch (cmd) {
        case "cat":
            return parseSimpleUnixCommand(args, EMPTY_SET, EMPTY_SET);
        case "head":
        case "tail":
            return parseSimpleUnixCommand(args, HEAD_TAIL_VALUE_FLAGS, HEAD_TAIL_SHORT_VALUE_CHARS);
        case "less":
        case "more":
            return parseSimpleUnixCommand(args, LESS_MORE_VALUE_FLAGS, LESS_MORE_SHORT_VALUE_CHARS, {
                skipPlusArgs: true
            });
        case "nl":
            return parseSimpleUnixCommand(args, NL_VALUE_FLAGS, NL_SHORT_VALUE_CHARS);
        case "bat":
        case "batcat":
            return parseSimpleUnixCommand(args, BAT_VALUE_FLAGS, BAT_SHORT_VALUE_CHARS);
        case "wc":
            return parseSimpleUnixCommand(args, WC_VALUE_FLAGS, EMPTY_SET);
        case "file":
            return parseSimpleUnixCommand(args, FILE_VALUE_FLAGS, FILE_SHORT_VALUE_CHARS);
        case "stat":
            return parseSimpleUnixCommand(args, STAT_VALUE_FLAGS, STAT_SHORT_VALUE_CHARS, {
                statMode: true
            });
        case "sed":
            return parseSedCommand(args);
        case "grep":
        case "egrep":
        case "fgrep":
            return parseSearchCommand(args, false);
        case "rg":
            return parseSearchCommand(args, true);
        case "awk":
        case "gawk":
        case "mawk":
        case "nawk":
            return parseAwkCommand(args);
        default:
            return [];
    }
}
/**
 * Conservatively extract resolved file paths inspected by read-only shell
 * commands (`bash` or `pwsh`), tracking sequential `cd` / `Set-Location`
 * transitions and skipping write redirections, flags, globs, env vars, URLs,
 * `/dev/null`, and blocked network paths.
 */
export function extractReadOnlyShellPaths(command, options) {
    if (typeof command !== "string" || command.trim().length === 0)
        return [];
    if (typeof options?.cwd !== "string" || options.cwd.trim().length === 0)
        return [];
    const shell = options.shell;
    let effectiveCwd = isWindowsStylePath(options.cwd)
        ? win32.resolve(options.cwd)
        : posix.resolve(options.cwd);
    const segments = tokenizeCommand(command, shell);
    const results = [];
    const seen = new Set();
    for (const segment of segments) {
        if (results.length >= MAX_SHELL_PATHS)
            break;
        const cleaned = stripRedirections(segment.tokens);
        let cursor = 0;
        // Skip leading bash env assignments (`FOO=bar cmd ...`) and `command` builtin.
        if (shell === "bash") {
            while (cursor < cleaned.length &&
                !cleaned[cursor].quoted &&
                /^[A-Za-z_][A-Za-z0-9_]*=/u.test(cleaned[cursor].value)) {
                cursor += 1;
            }
            if (cursor < cleaned.length && cleaned[cursor].value === "command") {
                const next = cleaned[cursor + 1];
                if (next === undefined || (!next.quoted && (next.value === "-v" || next.value === "-V"))) {
                    continue;
                }
                cursor += 1;
                if (cleaned[cursor]?.value === "--")
                    cursor += 1;
            }
        }
        if (cursor >= cleaned.length)
            continue;
        const cmd = commandBaseName(cleaned[cursor].value, shell);
        const args = cleaned.slice(cursor + 1);
        // Track sequential directory changes across `&&`, `;`, and newlines (never across `|` or `||`).
        const isCdCommand = (shell === "bash" && cmd === "cd") ||
            (shell === "pwsh" && (cmd === "cd" || cmd === "set-location" || cmd === "sl"));
        if (isCdCommand) {
            const propagates = segment.separator === "&&" ||
                segment.separator === ";" ||
                segment.separator === "\n" ||
                segment.separator === "eof";
            if (propagates) {
                const cdTarget = parseCdTarget(args, shell);
                if (cdTarget.kind === "home") {
                    effectiveCwd = homedir();
                }
                else if (cdTarget.kind === "unknown") {
                    effectiveCwd = undefined;
                }
                else if (cdTarget.kind === "path") {
                    const nextCwd = resolveCandidatePath(cdTarget.value, effectiveCwd, shell);
                    effectiveCwd = nextCwd;
                }
            }
            continue;
        }
        const candidates = extractOperandsForCommand(cmd, args, shell);
        for (const candidate of candidates) {
            if (results.length >= MAX_SHELL_PATHS)
                break;
            const resolved = resolveCandidatePath(candidate, effectiveCwd, shell);
            if (resolved === undefined)
                continue;
            const key = dedupeKey(resolved);
            if (seen.has(key))
                continue;
            seen.add(key);
            results.push(resolved);
        }
    }
    return results;
}
const APPLY_PATCH_HEADER = /^\*\*\* (?:Update File|Add File|Delete File|Move to):\s*(.+?)\s*$/u;
/**
 * Extract resolved file paths from `apply_patch` patch headers
 * (`*** Update File:`, `*** Add File:`, `*** Delete File:`, `*** Move to:`).
 */
export function extractApplyPatchPaths(patchInput, cwd) {
    if (typeof patchInput !== "string" || patchInput.length === 0)
        return [];
    if (typeof cwd !== "string" || cwd.trim().length === 0)
        return [];
    const cwdIsWin = isWindowsStylePath(cwd);
    const resolvedCwd = cwdIsWin ? win32.resolve(cwd) : posix.resolve(cwd);
    const home = homedir();
    const results = [];
    const seen = new Set();
    for (const line of patchInput.split(/\r?\n/u)) {
        if (results.length >= MAX_PATCH_PATHS)
            break;
        const match = APPLY_PATCH_HEADER.exec(line);
        if (match === null)
            continue;
        const rawPath = match[1].trim();
        if (rawPath.length === 0 || rawPath.includes("\0"))
            continue;
        if (isBlockedNetworkPath(rawPath))
            continue;
        let expanded = rawPath;
        if (expanded === "~") {
            expanded = home;
        }
        else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
            const rest = expanded.slice(2);
            expanded = isWindowsStylePath(home)
                ? win32.join(home, rest)
                : posix.join(home, rest.replaceAll("\\", "/"));
        }
        if (isBlockedNetworkPath(expanded))
            continue;
        const useWin = cwdIsWin || isWindowsStylePath(expanded);
        const resolved = useWin
            ? win32.isAbsolute(expanded)
                ? win32.resolve(expanded)
                : win32.resolve(resolvedCwd, expanded)
            : posix.isAbsolute(expanded)
                ? posix.resolve(expanded)
                : posix.resolve(resolvedCwd, expanded.replaceAll("\\", "/"));
        const key = dedupeKey(resolved);
        if (seen.has(key))
            continue;
        seen.add(key);
        results.push(resolved);
    }
    return results;
}
