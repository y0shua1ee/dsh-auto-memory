import { isAbsolute, resolve } from "node:path";
import { expandHomePath } from "@deepseek-ai/dsh-home-paths";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { debugLog } from "./debug.js";
import { enterWithMessage, isSubagent } from "./inject.js";
import { RULE_MESSAGE_KIND, RuleIndex, formatRulesLoadedSummary, isBlockedNetworkPath, renderRules } from "./rules.js";
import { extractApplyPatchPaths, extractReadOnlyShellPaths } from "./shell-paths.js";
import { boundContextSummary } from "./tool.js";
const FILE_PATH_TOOLS = new Set(["read", "write", "edit", "read_image"]);
const MAX_TOUCHED_PATHS = 500;
/**
 * Scan visible rule digests in chronological order (`surface.nodes` ->
 * `decision.messages` -> `inbox.nextStep`) so newer batches override older
 * ones and never the reverse.
 */
function visibleRuleDigests(agent, decision) {
    const visible = new Map();
    const collect = (message) => {
        if (!isRulesMessage(message))
            return;
        const entries = Array.isArray(message.source.rules)
            ? message.source.rules
            : [];
        for (const entry of entries) {
            if (typeof entry !== "object" || entry === null)
                continue;
            const candidate = entry;
            if (typeof candidate.key === "string" && typeof candidate.digest === "string") {
                visible.set(candidate.key, candidate.digest);
            }
        }
    };
    const nodes = agent.session?.surface?.nodes ?? [];
    for (const seq of nodes) {
        const event = agent.session.eventAt(seq);
        if (event?.type === "user/message")
            collect(event.data);
    }
    for (const message of decision.messages)
        collect(message);
    const nextStep = agent.inbox?.nextStep ?? [];
    for (const message of nextStep)
        collect(message);
    return visible;
}
function isRulesMessage(message) {
    return message?.source?.kind === RULE_MESSAGE_KIND;
}
function asRecord(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return undefined;
    return value;
}
function nonEmptyString(value) {
    if (typeof value !== "string")
        return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}
function agentCwdOf(agent, fallbackCwd, hostCwd) {
    const direct = nonEmptyString(agent.cwd);
    if (direct !== undefined)
        return direct;
    const host = nonEmptyString(hostCwd);
    if (host !== undefined)
        return host;
    const fallback = nonEmptyString(fallbackCwd);
    if (fallback !== undefined)
        return fallback;
    const headerCwd = nonEmptyString(agent.session?.header?.cwd);
    if (headerCwd !== undefined)
        return headerCwd;
    return undefined;
}
function normalizeTouchedPath(rawPath, baseCwd) {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0 || trimmed.includes("\0"))
        return undefined;
    if (isBlockedNetworkPath(trimmed))
        return undefined;
    const expanded = expandHomePath(trimmed);
    if (isBlockedNetworkPath(expanded))
        return undefined;
    if (isAbsolute(expanded))
        return resolve(expanded);
    if (baseCwd !== undefined)
        return resolve(baseCwd, expanded);
    return expanded;
}
function captureSurface(session) {
    const surface = session?.surface;
    const nodes = Array.isArray(surface?.nodes) ? surface.nodes : [];
    const replaceGeneration = typeof surface?.replaceGeneration === "number" ? surface.replaceGeneration : undefined;
    return {
        length: nodes.length,
        firstNode: nodes.length > 0 ? nodes[0] : undefined,
        replaceGeneration
    };
}
function didSurfaceCompact(previous, current) {
    if (previous.replaceGeneration !== undefined &&
        current.replaceGeneration !== undefined &&
        current.replaceGeneration !== previous.replaceGeneration) {
        return true;
    }
    if (current.length < previous.length)
        return true;
    if (previous.length > 0 && current.length > 0 && current.firstNode !== previous.firstNode) {
        return true;
    }
    return false;
}
/**
 * Render only newly visible or updated rules while enforcing `maxRulesBytes`
 * across consecutive steps so rules dropped by `renderRules` on an earlier
 * step cannot sneak in on the next step.
 */
function renderFreshRulesWithinBudget(eligible, visible, maxRulesBytes, warnings) {
    const alreadyVisible = [];
    const notYetVisible = [];
    for (const rule of eligible) {
        if (visible.get(rule.key) === rule.digest) {
            alreadyVisible.push(rule);
        }
        else {
            notYetVisible.push(rule);
        }
    }
    if (notYetVisible.length === 0)
        return undefined;
    if (alreadyVisible.length === 0) {
        return renderRules(notYetVisible, maxRulesBytes, warnings);
    }
    const ordered = [...alreadyVisible, ...notYetVisible];
    const combined = renderRules(ordered, maxRulesBytes, warnings);
    if (combined === undefined)
        return undefined;
    const admittedKeys = new Set(combined.rules.map((rule) => rule.key));
    const allAlreadyVisibleKept = alreadyVisible.every((rule) => admittedKeys.has(rule.key));
    let fresh;
    if (allAlreadyVisibleKept) {
        fresh = notYetVisible.filter((rule) => admittedKeys.has(rule.key));
    }
    else {
        // `renderRules` orders user rules ahead of project rules, so a newly active
        // user rule can displace an already-visible project rule when their combined
        // bytes exceed `maxRulesBytes`. Explicitly reserve the already-visible rules'
        // rendered bytes so cross-step injections still respect `maxRulesBytes`.
        const alreadyRendered = renderRules(alreadyVisible, maxRulesBytes, []);
        const usedBytes = alreadyRendered === undefined ? 0 : Buffer.byteLength(alreadyRendered.text, "utf8");
        const existingScopes = new Set(alreadyVisible.map((rule) => rule.scope));
        let remaining = maxRulesBytes - usedBytes;
        fresh = [];
        for (const rule of notYetVisible) {
            const headingBytes = existingScopes.has(rule.scope)
                ? 0
                : Buffer.byteLength(rule.scope === "user" ? "## User rules\n\n" : "## Project rules\n\n", "utf8");
            const blockBytes = headingBytes + Buffer.byteLength(`### ${rule.path}\n\n${rule.body}\n\n`, "utf8");
            if (blockBytes > remaining)
                break;
            remaining -= blockBytes;
            existingScopes.add(rule.scope);
            fresh.push(rule);
        }
    }
    if (fresh.length === 0)
        return undefined;
    const effectiveWarnings = alreadyVisible.length + fresh.length < eligible.length &&
        !warnings.some((warning) => warning.includes("budget") || warning.includes("omitted"))
        ? [...warnings, `rule byte budget ${maxRulesBytes} reached; later rules omitted`]
        : warnings;
    return renderRules(fresh, maxRulesBytes, effectiveWarnings);
}
/**
 * Register rule injection and file-touch tracking.
 */
export function createRulesFeature({ projectFor, config, logger }) {
    const index = new RuleIndex({
        userRuleDirs: config.resolvedUserRuleDirs ?? config.userRuleDirs,
        projectRuleDirs: config.projectRuleDirs,
        maxRuleBytes: config.maxRuleBytes,
        maxRules: config.maxRules,
        maxRulesBytes: config.maxRulesBytes,
        ruleExcludes: config.ruleExcludes,
        nestedRules: config.nestedRules,
        ruleImports: config.ruleImports
    });
    const touched = new WeakMap();
    const lastSurface = new WeakMap();
    const sessionCwd = new WeakMap();
    const recordTouchedPath = (session, rawPath, baseCwd) => {
        const normalized = normalizeTouchedPath(rawPath, baseCwd);
        if (normalized === undefined)
            return;
        let paths = touched.get(session);
        if (paths === undefined) {
            paths = new Set();
            touched.set(session, paths);
        }
        if (!paths.has(normalized)) {
            while (paths.size >= MAX_TOUCHED_PATHS) {
                const oldest = paths.values().next().value;
                if (oldest === undefined)
                    break;
                paths.delete(oldest);
            }
            paths.add(normalized);
        }
    };
    const toolResult = (exec, result) => {
        try {
            if (config.rulesEnabled === false || !config.rules)
                return;
            if (!result || result.isError)
                return;
            if (!exec || typeof exec.name !== "string")
                return;
            const agent = exec.agent;
            if (agent === undefined || agent === null)
                return;
            const session = agent.session;
            if (typeof session !== "object" || session === null)
                return;
            if (!config.injectInSubagents && isSubagent(agent))
                return;
            const argsObj = asRecord(exec.arguments);
            const resultObj = asRecord(result);
            const valueObj = asRecord(resultObj?.value);
            const metaObj = asRecord(resultObj?.meta);
            const hostCwd = nonEmptyString(asRecord(exec.host)?.cwd);
            const baseCwd = agentCwdOf(agent, sessionCwd.get(session), hostCwd);
            if (FILE_PATH_TOOLS.has(exec.name)) {
                const raw = nonEmptyString(argsObj?.file_path);
                if (raw !== undefined)
                    recordTouchedPath(session, raw, baseCwd);
                return;
            }
            if (exec.name === "str_replace_editor") {
                const raw = nonEmptyString(argsObj?.path);
                if (raw !== undefined)
                    recordTouchedPath(session, raw, baseCwd);
                return;
            }
            if (exec.name === "apply_patch") {
                let recorded = 0;
                const affected = valueObj?.affectedPaths;
                if (Array.isArray(affected)) {
                    for (const entry of affected) {
                        const raw = nonEmptyString(entry);
                        if (raw === undefined)
                            continue;
                        recordTouchedPath(session, raw, baseCwd);
                        recorded += 1;
                    }
                }
                if (recorded === 0) {
                    const patchInput = typeof argsObj?.input === "string" ? argsObj.input : undefined;
                    if (patchInput !== undefined && baseCwd !== undefined) {
                        for (const extracted of extractApplyPatchPaths(patchInput, baseCwd)) {
                            recordTouchedPath(session, extracted, baseCwd);
                        }
                    }
                }
                return;
            }
            if (exec.name === "bash" || exec.name === "pwsh") {
                if (valueObj?.timedOut === true ||
                    valueObj?.aborted === true ||
                    (typeof valueObj?.signal === "string" && valueObj.signal.length > 0) ||
                    valueObj?.kind === "background" ||
                    valueObj?.kind === "promoted") {
                    return;
                }
                const exitCode = valueObj?.exitCode;
                if (exitCode !== undefined && exitCode !== 0)
                    return;
                const command = nonEmptyString(argsObj?.command);
                if (command === undefined)
                    return;
                const valueCwd = nonEmptyString(valueObj?.cwd);
                const metaCwd = nonEmptyString(metaObj?.cwd);
                const argWorkdir = nonEmptyString(argsObj?.workdir);
                let execCwd;
                if (valueCwd !== undefined) {
                    execCwd = normalizeTouchedPath(valueCwd, baseCwd);
                }
                else if (metaCwd !== undefined) {
                    execCwd = normalizeTouchedPath(metaCwd, baseCwd);
                }
                else if (argWorkdir !== undefined) {
                    execCwd = normalizeTouchedPath(argWorkdir, baseCwd);
                }
                else {
                    execCwd = baseCwd;
                }
                if (execCwd === undefined)
                    return;
                const shellPaths = extractReadOnlyShellPaths(command, {
                    shell: exec.name,
                    cwd: execCwd
                });
                for (const extracted of shellPaths) {
                    recordTouchedPath(session, extracted, execCwd);
                }
            }
        }
        catch (error) {
            logger?.warn?.("auto-memory: could not record touched file path: %o", error);
        }
    };
    const preStep = async ({ agent, messages, step, signal }, next) => {
        const decision = await next();
        if (decision.kind === "reject" || signal?.aborted)
            return decision;
        if (config.rulesEnabled === false || !config.rules)
            return decision;
        if (!config.injectInSubagents && isSubagent(agent)) {
            debugLog("rules.skip", { reason: "subagent_skipped" });
            return decision;
        }
        try {
            const session = agent?.session;
            const hasSession = typeof session === "object" && session !== null;
            if (hasSession) {
                const currentSurface = captureSurface(session);
                const previousSurface = lastSurface.get(session);
                if (previousSurface !== undefined && didSurfaceCompact(previousSurface, currentSurface)) {
                    touched.delete(session);
                }
                lastSurface.set(session, currentSurface);
            }
            const project = await projectFor(agent, signal);
            if (signal?.aborted)
                return decision;
            if (hasSession)
                sessionCwd.set(session, project.cwd);
            if (project.rulesEnabled === false) {
                debugLog("rules.skip", {
                    reason: "disabled_for_project",
                    projectRoot: project.projectRoot
                });
                return decision;
            }
            const sessionTouches = (hasSession ? touched.get(session) : undefined) ?? new Set();
            const { rules: eligible, warnings } = await index.collect({
                cwd: project.cwd,
                projectRoot: project.ruleRoot,
                touchedPaths: sessionTouches,
                ruleExcludes: project.ruleExcludes,
                signal
            });
            if (signal?.aborted)
                return decision;
            if (eligible.length === 0)
                return decision;
            const visible = visibleRuleDigests(agent, decision);
            const rendered = renderFreshRulesWithinBudget(eligible, visible, config.maxRulesBytes, warnings);
            if (rendered === undefined)
                return decision;
            const summary = boundContextSummary(formatRulesLoadedSummary(rendered.rules));
            const message = createUserMessage({
                content: [{ type: "text", text: rendered.text }],
                source: {
                    kind: RULE_MESSAGE_KIND,
                    form: "notice",
                    summary,
                    digest: rendered.digest,
                    rules: rendered.rules.map((rule) => ({
                        key: rule.key,
                        path: rule.path,
                        scope: rule.scope,
                        digest: rule.digest
                    }))
                }
            });
            debugLog("rules.inject", {
                count: rendered.rules.length,
                bytes: Buffer.byteLength(rendered.text, "utf8"),
                warningsCount: warnings.length,
                digest: rendered.digest
            });
            return enterWithMessage(agent, messages, decision, message, isRulesMessage, step);
        }
        catch (error) {
            if (signal?.aborted)
                return decision;
            logger?.warn?.("auto-memory: could not load rules for this step: %o", error);
            return decision;
        }
    };
    return { preStep, toolResult };
}
