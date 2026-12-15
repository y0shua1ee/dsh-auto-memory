/**
 * Pure structured debug logging and environment flag helpers.
 *
 * Callers must pass metadata only — never raw memory or rule file bodies.
 */
const TRUTHY_FLAGS = new Set(["1", "true", "yes", "on"]);
const MAX_SERIALIZE_DEPTH = 8;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 50;
/**
 * Parse a boolean environment flag.
 *
 * Returns `true` only for trimmed, case-insensitive `"1"`, `"true"`, `"yes"`,
 * or `"on"`; returns `false` for everything else.
 */
export function parseEnvFlag(value) {
    if (typeof value !== "string")
        return false;
    return TRUTHY_FLAGS.has(value.trim().toLowerCase());
}
/** Whether structured auto-memory debug logging is enabled via `DSH_AUTO_MEMORY_DEBUG`. */
export function isDebugEnabled(env) {
    const source = env ?? process.env;
    return parseEnvFlag(source.DSH_AUTO_MEMORY_DEBUG);
}
/** Whether auto-memory is globally disabled via `DSH_AUTO_MEMORY_DISABLE`. */
export function isAutoMemoryEnvDisabled(env) {
    const source = env ?? process.env;
    return parseEnvFlag(source.DSH_AUTO_MEMORY_DISABLE);
}
function sanitizeValue(value, ancestors, depth) {
    if (value === null || value === undefined)
        return value;
    const kind = typeof value;
    if (kind === "string" || kind === "boolean")
        return value;
    if (kind === "number") {
        return Number.isFinite(value) ? value : String(value);
    }
    if (kind === "bigint")
        return value.toString();
    if (kind === "symbol")
        return value.toString();
    if (kind === "function") {
        const fnName = value.name;
        return fnName ? `[Function ${fnName}]` : "[Function]";
    }
    if (typeof value !== "object")
        return String(value);
    const obj = value;
    if (obj instanceof Date) {
        return Number.isNaN(obj.getTime()) ? null : obj.toISOString();
    }
    if (obj instanceof RegExp) {
        return obj.toString();
    }
    if (obj instanceof URL) {
        return obj.href;
    }
    if (obj instanceof Error) {
        const record = {
            name: typeof obj.name === "string" ? obj.name : "Error",
            message: typeof obj.message === "string" ? obj.message : ""
        };
        const code = obj.code;
        if (typeof code === "string" || typeof code === "number") {
            record.code = code;
        }
        return record;
    }
    if (ancestors.has(obj))
        return "[Circular]";
    if (depth >= MAX_SERIALIZE_DEPTH)
        return "[MaxDepth]";
    ancestors.add(obj);
    try {
        if (Array.isArray(obj)) {
            const limit = Math.min(obj.length, MAX_ARRAY_ITEMS);
            const out = [];
            for (let index = 0; index < limit; index += 1) {
                let item;
                try {
                    item = obj[index];
                }
                catch {
                    out.push("[Unserializable]");
                    continue;
                }
                const sanitized = sanitizeValue(item, ancestors, depth + 1);
                out.push(sanitized === undefined ? null : sanitized);
            }
            if (obj.length > MAX_ARRAY_ITEMS) {
                out.push(`[+${obj.length - MAX_ARRAY_ITEMS} more]`);
            }
            return out;
        }
        if (obj instanceof Set) {
            const out = [];
            let count = 0;
            for (const item of obj) {
                if (count >= MAX_ARRAY_ITEMS) {
                    out.push(`[+${obj.size - count} more]`);
                    break;
                }
                const sanitized = sanitizeValue(item, ancestors, depth + 1);
                out.push(sanitized === undefined ? null : sanitized);
                count += 1;
            }
            return out;
        }
        if (obj instanceof Map) {
            const out = {};
            let count = 0;
            for (const [key, entry] of obj) {
                if (count >= MAX_OBJECT_KEYS) {
                    out["..."] = `[+${obj.size - count} more]`;
                    break;
                }
                const sanitized = sanitizeValue(entry, ancestors, depth + 1);
                if (sanitized !== undefined) {
                    out[String(key)] = sanitized;
                }
                count += 1;
            }
            return out;
        }
        const out = {};
        let keys;
        try {
            keys = Object.keys(obj);
        }
        catch {
            return "[Unserializable]";
        }
        const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
        for (let index = 0; index < limit; index += 1) {
            const key = keys[index];
            let entry;
            try {
                entry = obj[key];
            }
            catch {
                out[key] = "[Unserializable]";
                continue;
            }
            const sanitized = sanitizeValue(entry, ancestors, depth + 1);
            if (sanitized !== undefined) {
                out[key] = sanitized;
            }
        }
        if (keys.length > MAX_OBJECT_KEYS) {
            out["..."] = `[+${keys.length - MAX_OBJECT_KEYS} more]`;
        }
        return out;
    }
    finally {
        ancestors.delete(obj);
    }
}
function serializeFields(fields) {
    try {
        const sanitized = sanitizeValue(fields, new WeakSet(), 0);
        if (typeof sanitized !== "object" ||
            sanitized === null ||
            Array.isArray(sanitized) ||
            Object.keys(sanitized).length === 0) {
            return undefined;
        }
        return JSON.stringify(sanitized);
    }
    catch {
        return JSON.stringify({ error: "unserializable_fields" });
    }
}
/**
 * Emit a single structured debug log line when `DSH_AUTO_MEMORY_DEBUG` is enabled.
 *
 * Format: `[dsh-auto-memory] <event>` (plus ` <json>` when fields are present) + `\n`.
 * Never throws, even on circular objects, BigInts, throwing getters, or writer errors.
 */
export function debugLog(event, fields, options) {
    try {
        if (!isDebugEnabled(options?.env))
            return;
        const safeEvent = String(event).replace(/[\r\n]+/gu, " ").trim() || "event";
        const serialized = fields !== undefined ? serializeFields(fields) : undefined;
        const line = serialized !== undefined
            ? `[dsh-auto-memory] ${safeEvent} ${serialized}\n`
            : `[dsh-auto-memory] ${safeEvent}\n`;
        const write = options?.write ?? ((output) => {
            process.stderr.write(output);
        });
        write(line);
    }
    catch {
        // Debug logging must never disrupt normal plugin operation.
    }
}
