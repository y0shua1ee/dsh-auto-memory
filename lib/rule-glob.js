/**
 * Small glob matcher for rule `paths` patterns.
 *
 * Supports `*`, `**`, `?`, brace expansion (`{a,b}`), trailing-slash directory
 * patterns (`docs/`), and character classes (`[abc]`, `[!abc]`). Patterns are
 * relative to the rule's base directory and use `/` separators on every
 * platform.
 *
 * Compiled globs evaluate with a linear-time O(N·M) Thompson NFA over the
 * parsed token stream, eliminating catastrophic RegExp backtracking on any
 * combination of single-segment or recursive wildcards.
 */
const EXPANSION_MAX_PATTERNS = 1000;
const EXPANSION_MAX_BYTES = 4 * 1024 * 1024;
const COMPILED_CACHE = new Map();
const COMPILED_CACHE_LIMIT = 2000;
const MAX_PATTERN_LENGTH = 4096;
const NEVER = /^(?!)$/u;
function findBrace(pattern, from) {
    let depth = 0;
    let start = -1;
    for (let index = from; index < pattern.length; index += 1) {
        const character = pattern[index];
        if (character === "\\") {
            index += 1;
            continue;
        }
        if (character === "{") {
            if (depth === 0)
                start = index;
            depth += 1;
        }
        else if (character === "}") {
            if (depth > 0) {
                depth -= 1;
                if (depth === 0 && start !== -1)
                    return { start, end: index };
            }
        }
    }
    return undefined;
}
function splitAlternatives(inner) {
    const parts = [];
    let current = "";
    let depth = 0;
    for (let index = 0; index < inner.length; index += 1) {
        const character = inner[index];
        if (character === "\\") {
            current += character;
            const next = inner[index + 1];
            if (next !== undefined) {
                current += next;
                index += 1;
            }
            continue;
        }
        if (character === "{") {
            depth += 1;
        }
        else if (character === "}") {
            if (depth > 0)
                depth -= 1;
        }
        else if (character === "," && depth === 0) {
            parts.push(current);
            current = "";
            continue;
        }
        current += character;
    }
    parts.push(current);
    return parts;
}
function expandInto(pattern, from, state) {
    if (state.overflowed)
        return;
    let cursor = from;
    for (;;) {
        const brace = findBrace(pattern, cursor);
        if (brace === undefined) {
            const size = Buffer.byteLength(pattern, "utf8");
            if (state.output.length + 1 > EXPANSION_MAX_PATTERNS ||
                state.bytes + size > EXPANSION_MAX_BYTES) {
                state.overflowed = true;
                return;
            }
            state.output.push(pattern);
            state.bytes += size;
            return;
        }
        const alternatives = splitAlternatives(pattern.slice(brace.start + 1, brace.end));
        if (alternatives.length < 2) {
            cursor = brace.end + 1;
            continue;
        }
        if (state.output.length + alternatives.length > EXPANSION_MAX_PATTERNS) {
            state.overflowed = true;
            return;
        }
        const prefix = pattern.slice(0, brace.start);
        const suffix = pattern.slice(brace.end + 1);
        const prefixBytes = Buffer.byteLength(prefix, "utf8");
        const suffixHasBrace = suffix.includes("{");
        const suffixBytes = Buffer.byteLength(suffix, "utf8");
        for (const alternative of alternatives) {
            if (state.overflowed)
                return;
            const altBytes = Buffer.byteLength(alternative, "utf8");
            const minBytes = prefixBytes + altBytes + (suffixHasBrace ? 0 : suffixBytes);
            if (state.bytes + minBytes > EXPANSION_MAX_BYTES) {
                state.overflowed = true;
                return;
            }
            expandInto(`${prefix}${alternative}${suffix}`, brace.start, state);
        }
        return;
    }
}
/**
 * Expand brace alternatives across all patterns of a single rule under a shared
 * budget (at most 1,000 expanded patterns and 4 MiB total UTF-8 bytes).
 *
 * When expansion overflows either limit, the unexpanded original patterns are
 * returned verbatim instead of a truncated partial expansion.
 */
export function expandRulePaths(patterns) {
    if (patterns.length === 0)
        return [];
    const state = { output: [], bytes: 0, overflowed: false };
    for (const pattern of patterns) {
        expandInto(pattern, 0, state);
        if (state.overflowed)
            return [...patterns];
    }
    return state.output.length > 0 ? state.output : [...patterns];
}
/**
 * Expand brace alternatives for one pattern with a hard pattern-count (1,000)
 * and total UTF-8 size (4 MiB) budget. A pattern over budget is returned
 * unexpanded, so its literal braces match nothing rather than consuming
 * unbounded memory.
 */
export function expandBraces(pattern) {
    return expandRulePaths([pattern]);
}
function hasUnescapedTrailingSlash(value) {
    if (!value.endsWith("/"))
        return false;
    let backslashes = 0;
    for (let index = value.length - 2; index >= 0 && value[index] === "\\"; index -= 1) {
        backslashes += 1;
    }
    return backslashes % 2 === 0;
}
function normalizePattern(pattern) {
    let value = pattern;
    let anchored = false;
    while (value.startsWith("./")) {
        value = value.slice(2);
        anchored = true;
    }
    if (value.startsWith("/")) {
        value = value.replace(/^\/+/u, "");
        anchored = true;
    }
    if (value.includes("/")) {
        anchored = true;
    }
    if (value.length > 0 && hasUnescapedTrailingSlash(value)) {
        while (value.length > 1 && hasUnescapedTrailingSlash(value.slice(0, -1))) {
            value = value.slice(0, -1);
        }
        value = `${value}**`;
    }
    return { pattern: value, anchored };
}
function tokenizeGlob(source, caseInsensitive) {
    const tokens = [];
    for (let index = 0; index < source.length; index += 1) {
        const character = source[index];
        if (character === "\\") {
            const next = source[index + 1];
            const literal = next !== undefined ? next : "\\";
            tokens.push({ kind: "literal", char: literal, lower: literal.toLowerCase() });
            if (next !== undefined)
                index += 1;
            continue;
        }
        if (character === "/") {
            tokens.push({ kind: "slash" });
            continue;
        }
        if (character === "*") {
            let end = index;
            while (source[end + 1] === "*")
                end += 1;
            if (end > index) {
                if (source[end + 1] === "/") {
                    tokens.push({ kind: "globstarSlash" });
                    index = end + 1;
                }
                else {
                    tokens.push({ kind: "globstar" });
                    index = end;
                }
            }
            else {
                tokens.push({ kind: "star" });
            }
            continue;
        }
        if (character === "?") {
            tokens.push({ kind: "qmark" });
            continue;
        }
        if (character === "[") {
            let close = -1;
            for (let cursor = index + 1; cursor < source.length; cursor += 1) {
                if (source[cursor] === "\\") {
                    cursor += 1;
                    continue;
                }
                if (source[cursor] === "]") {
                    close = cursor;
                    break;
                }
            }
            if (close === -1)
                return undefined;
            let characterClass = source.slice(index + 1, close);
            if (characterClass.length === 0)
                return undefined;
            if (characterClass.startsWith("!") || characterClass.startsWith("^")) {
                const inner = characterClass.slice(1);
                if (inner.length === 0)
                    return undefined;
                characterClass = `^${inner}`;
            }
            let regex;
            try {
                regex = new RegExp(`^(?!/)[${characterClass}]$`, caseInsensitive ? "i" : "");
            }
            catch {
                return undefined;
            }
            tokens.push({ kind: "charClass", regex });
            index = close;
            continue;
        }
        tokens.push({ kind: "literal", char: character, lower: character.toLowerCase() });
    }
    return tokens;
}
function collapseTokens(tokens) {
    const collapsed = [];
    for (const token of tokens) {
        const previous = collapsed[collapsed.length - 1];
        if (previous !== undefined) {
            if (previous.kind === "globstarSlash" && token.kind === "globstarSlash") {
                continue;
            }
            if (previous.kind === "globstarSlash" && token.kind === "globstar") {
                collapsed[collapsed.length - 1] = { kind: "globstar" };
                continue;
            }
            if (previous.kind === "globstar" &&
                (token.kind === "globstar" || token.kind === "globstarSlash" || token.kind === "star")) {
                continue;
            }
            if (previous.kind === "star" && token.kind === "globstar") {
                collapsed[collapsed.length - 1] = { kind: "globstar" };
                continue;
            }
            if (previous.kind === "star" && token.kind === "star") {
                continue;
            }
        }
        collapsed.push(token);
    }
    return collapsed;
}
function buildNfa(tokens) {
    const states = [];
    for (const token of tokens) {
        const index = states.length;
        switch (token.kind) {
            case "globstarSlash":
                // `(?:.*/)?`: skip directly to `index + 2` or enter loop at `index + 1`.
                states.push({ kind: "epsilon", next: [index + 1, index + 2] });
                states.push({ kind: "globstarSlashLoop", next: index + 2 });
                break;
            case "globstar":
                states.push({ kind: "globstar", next: index + 1 });
                break;
            case "star":
                states.push({ kind: "star", next: index + 1 });
                break;
            case "qmark":
                states.push({ kind: "qmark", next: index + 1 });
                break;
            case "slash":
                states.push({ kind: "slash", next: index + 1 });
                break;
            case "charClass":
                states.push({ kind: "charClass", regex: token.regex, next: index + 1 });
                break;
            case "literal":
                states.push({ kind: "literal", char: token.char, lower: token.lower, next: index + 1 });
                break;
        }
    }
    states.push({ kind: "accept" });
    return states;
}
function createNfaMatcher(states, caseInsensitive) {
    const acceptState = states.length - 1;
    const stamp = new Int32Array(states.length);
    const stack = [];
    let generation = 0;
    const addClosure = (start, target, gen) => {
        stack.length = 0;
        stack.push(start);
        while (stack.length > 0) {
            const stateIndex = stack.pop();
            if (stamp[stateIndex] === gen)
                continue;
            stamp[stateIndex] = gen;
            const state = states[stateIndex];
            if (state.kind === "epsilon") {
                stack.push(state.next[0], state.next[1]);
            }
            else if (state.kind === "star" || state.kind === "globstar") {
                target.push(stateIndex);
                stack.push(state.next);
            }
            else {
                target.push(stateIndex);
            }
        }
    };
    return (input) => {
        generation += 1;
        if (generation >= 0x7fff_0000) {
            stamp.fill(0);
            generation = 1;
        }
        let current = [];
        let next = [];
        addClosure(0, current, generation);
        for (let i = 0; i < input.length; i += 1) {
            if (current.length === 0)
                return false;
            const ch = input[i];
            const chLower = caseInsensitive ? ch.toLowerCase() : ch;
            generation += 1;
            if (generation >= 0x7fff_0000) {
                stamp.fill(0);
                generation = 1;
            }
            next.length = 0;
            for (let k = 0; k < current.length; k += 1) {
                const stateIndex = current[k];
                const state = states[stateIndex];
                switch (state.kind) {
                    case "literal":
                        if (caseInsensitive ? ch === state.char || chLower === state.lower : ch === state.char) {
                            addClosure(state.next, next, generation);
                        }
                        break;
                    case "slash":
                        if (ch === "/")
                            addClosure(state.next, next, generation);
                        break;
                    case "qmark":
                        if (ch !== "/")
                            addClosure(state.next, next, generation);
                        break;
                    case "charClass":
                        if (ch !== "/" && state.regex.test(ch))
                            addClosure(state.next, next, generation);
                        break;
                    case "star":
                        if (ch !== "/")
                            addClosure(stateIndex, next, generation);
                        break;
                    case "globstar":
                        addClosure(stateIndex, next, generation);
                        break;
                    case "globstarSlashLoop":
                        addClosure(stateIndex, next, generation);
                        if (ch === "/")
                            addClosure(state.next, next, generation);
                        break;
                    case "accept":
                    case "epsilon":
                        break;
                }
            }
            const swap = current;
            current = next;
            next = swap;
        }
        return stamp[acceptState] === generation;
    };
}
class LinearGlobRegExp extends RegExp {
    #match;
    constructor(match, flags) {
        super("(?:)", flags);
        this.#match = match;
    }
    test(input) {
        return this.#match(String(input));
    }
}
/**
 * Compile one glob pattern into an anchored linear-time matcher (`RegExp`
 * subclass).
 *
 * Invalid character-class syntax or oversized patterns fail closed to a
 * never-matching expression instead of throwing.
 */
export function compileGlob(pattern, options) {
    const caseInsensitive = options?.caseInsensitive ?? process.platform === "win32";
    const cacheKey = `${caseInsensitive ? "i" : "s"}\0${pattern}`;
    const cached = COMPILED_CACHE.get(cacheKey);
    if (cached !== undefined)
        return cached;
    let compiled;
    if (pattern.length > MAX_PATTERN_LENGTH) {
        compiled = NEVER;
    }
    else {
        const normalized = normalizePattern(pattern);
        const rawTokens = tokenizeGlob(normalized.pattern, caseInsensitive);
        if (rawTokens === undefined) {
            compiled = NEVER;
        }
        else {
            const collapsed = collapseTokens(rawTokens);
            const first = collapsed[0];
            const needsUnanchoredPrefix = !normalized.anchored &&
                (first === undefined || (first.kind !== "globstarSlash" && first.kind !== "globstar"));
            const tokens = needsUnanchoredPrefix
                ? [{ kind: "globstarSlash" }, ...collapsed]
                : collapsed;
            const states = buildNfa(tokens);
            const match = createNfaMatcher(states, caseInsensitive);
            compiled = new LinearGlobRegExp(match, caseInsensitive ? "i" : "");
        }
    }
    if (COMPILED_CACHE.size >= COMPILED_CACHE_LIMIT)
        COMPILED_CACHE.clear();
    COMPILED_CACHE.set(cacheKey, compiled);
    return compiled;
}
/**
 * Test one `/`-separated relative path against a glob.
 */
export function matchGlob(path, pattern, options) {
    const normalized = path.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
    return expandBraces(pattern).some((expanded) => compileGlob(expanded, options).test(normalized));
}
