import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const appNodeModules = process.env.DSH_APP_NODE_MODULES;
let anchor;
if (appNodeModules !== undefined && appNodeModules !== "") {
  const appFramework = join(appNodeModules, "@deepseek-ai/dsh-llm");
  if (!existsSync(appFramework)) {
    throw new Error(
      `DSH_APP_NODE_MODULES=${appNodeModules} has no @deepseek-ai/dsh-llm; ` +
        "run scripts/extract-runtime.mjs or unset it to test against the installed peers"
    );
  }
  anchor = pathToFileURL(join(appFramework, "package.json")).href;
}

/**
 * Resolve DSH framework imports from the packaged application during tests
 * when DSH_APP_NODE_MODULES is set; otherwise leave resolution alone so the
 * installed devDependency peers are used. The plugin itself only declares
 * peers; at runtime the launcher installs the same resolution through its
 * immutable runtime table.
 */
export async function resolve(specifier, context, nextResolve) {
  if (anchor !== undefined && specifier.startsWith("@deepseek-ai/")) {
    return nextResolve(specifier, { ...context, parentURL: anchor });
  }
  return nextResolve(specifier, context);
}
