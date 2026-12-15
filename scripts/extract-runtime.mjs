#!/usr/bin/env node
/**
 * Extract the packaged DSH runtime from `app.asar` for tests and local
 * inspection.
 *
 * The Electron archive on this build is a Chromium pickle with a 16-byte
 * prefix before the JSON header; the usual `@electron/asar` reader does not
 * apply. Native modules live in the sibling `app.asar.unpacked/dsh` tree and
 * are copied over the extracted files.
 *
 * Usage:
 *   node scripts/extract-runtime.mjs [app.asar] [destination]
 *
 * Defaults:
 *   macOS:       /Applications/DeepSeek Harness.app/Contents/Resources/app.asar
 *   Windows:     %LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar
 *                %ProgramFiles%\DeepSeek Harness\resources\app.asar
 *   Linux:       /opt/DeepSeek Harness/resources/app.asar
 *   destination: <os.tmpdir()>/dsh-app
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function defaultAsarCandidates(platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    return ["/Applications/DeepSeek Harness.app/Contents/Resources/app.asar"];
  }
  if (platform === "win32") {
    const candidates = [];
    if (env.LOCALAPPDATA) {
      candidates.push(
        path.win32.join(env.LOCALAPPDATA, "Programs", "DeepSeek Harness", "resources", "app.asar")
      );
    }
    const programFiles = env.ProgramFiles || env.PROGRAMFILES;
    if (programFiles) {
      candidates.push(
        path.win32.join(programFiles, "DeepSeek Harness", "resources", "app.asar")
      );
    }
    return candidates;
  }
  if (platform === "linux") {
    return ["/opt/DeepSeek Harness/resources/app.asar"];
  }
  return [];
}

function defaultDestination() {
  return path.join(os.tmpdir(), "dsh-app");
}

function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function printUsage(stream = process.stderr) {
  stream.write(
    [
      "Usage:",
      "  node scripts/extract-runtime.mjs [app.asar] [destination]",
      "",
      "Default app.asar locations:",
      "  macOS:   /Applications/DeepSeek Harness.app/Contents/Resources/app.asar",
      "  Windows: %LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\app.asar",
      "           %ProgramFiles%\\DeepSeek Harness\\resources\\app.asar",
      "  Linux:   /opt/DeepSeek Harness/resources/app.asar",
      "",
      `Default destination: ${defaultDestination()}`,
      ""
    ].join("\n")
  );
}

function readExact(fd, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const bytesRead = fs.readSync(
      fd,
      buffer,
      offset,
      buffer.length - offset,
      position + offset
    );
    if (bytesRead <= 0) {
      throw new Error(
        `Unexpected EOF reading archive at offset ${position + offset} (expected ${buffer.length} bytes, read ${offset})`
      );
    }
    offset += bytesRead;
  }
  return buffer;
}

function resolveInsideDestination(root, entryPath) {
  if (entryPath.includes("\0")) {
    throw new Error(
      `Refusing to extract archive entry containing NUL byte: ${JSON.stringify(entryPath)}`
    );
  }
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, entryPath);
  const rel = path.relative(resolvedRoot, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to extract archive entry outside destination: ${entryPath}`);
  }
  return target;
}

if (process.argv[2] === "-h" || process.argv[2] === "--help") {
  printUsage(process.stdout);
  process.exit(0);
}

const explicitAsar = process.argv[2];
const destination = path.resolve(process.argv[3] ?? defaultDestination());

let asar;
if (explicitAsar) {
  asar = explicitAsar;
  if (!isExistingFile(asar)) {
    console.error(`app.asar not found: ${asar}`);
    printUsage(process.stderr);
    process.exit(1);
  }
} else {
  const candidates = defaultAsarCandidates();
  asar = candidates.find((candidate) => isExistingFile(candidate));
  if (!asar) {
    console.error(`Could not locate DeepSeek Harness app.asar on ${process.platform}.`);
    if (candidates.length > 0) {
      console.error("Checked:");
      for (const candidate of candidates) {
        console.error(`  - ${candidate}`);
      }
    }
    printUsage(process.stderr);
    process.exit(1);
  }
}

const unpacked = `${asar}.unpacked`;

const handle = fs.openSync(asar, "r");
try {
  const archiveSize = fs.fstatSync(handle).size;
  const prefix = Buffer.alloc(16);
  readExact(handle, prefix, 0);
  const headerBytes = prefix.readUInt32LE(12);
  const dataBase = 8 + prefix.readUInt32LE(4);
  if (headerBytes === 0 || 16 + headerBytes > archiveSize || dataBase > archiveSize) {
    throw new Error(
      `Invalid archive header bounds (headerBytes=${headerBytes}, dataBase=${dataBase}, archiveSize=${archiveSize})`
    );
  }
  const headerBuffer = Buffer.alloc(headerBytes);
  readExact(handle, headerBuffer, 16);
  const header = JSON.parse(headerBuffer.toString("utf8"));

  const files = [];
  let skippedSymlinks = 0;
  const walk = (node, parent) => {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      const relative = parent === "" ? name : `${parent}/${name}`;
      const relevant = relative === "dsh" || relative.startsWith("dsh/");
      if (!relevant) continue;
      if (
        name === "" ||
        name === "." ||
        name === ".." ||
        name.includes("/") ||
        name.includes("\\") ||
        name.includes("\0")
      ) {
        throw new Error(`Unsafe archive entry name: ${JSON.stringify(name)}`);
      }
      if (!entry || typeof entry !== "object") continue;
      if (entry.files) {
        walk(entry, relative);
      } else if (typeof entry.link === "string") {
        if (relative.startsWith("dsh/")) {
          skippedSymlinks += 1;
        }
      } else if (!entry.unpacked) {
        if (!relative.startsWith("dsh/")) continue;
        const offset = Number(entry.offset);
        const size = Number(entry.size);
        if (
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isSafeInteger(size) ||
          size < 0
        ) {
          throw new Error(`Invalid archive entry metadata for ${relative}`);
        }
        files.push({ path: relative, offset, size });
      }
    }
  };
  walk(header, "");

  let extracted = 0;
  for (const file of files) {
    if (!file.path.startsWith("dsh/")) continue;
    const target = resolveInsideDestination(destination, file.path);
    if (dataBase + file.offset + file.size > archiveSize) {
      throw new Error(
        `Unexpected EOF: archive entry ${file.path} (${file.size} bytes at offset ${dataBase + file.offset}) exceeds archive size (${archiveSize} bytes)`
      );
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const content = Buffer.alloc(file.size);
    readExact(handle, content, dataBase + file.offset);
    fs.writeFileSync(target, content);
    extracted += 1;
  }

  if (skippedSymlinks > 0) {
    console.warn(
      `skipped ${skippedSymlinks} symlink entr${skippedSymlinks === 1 ? "y" : "ies"} in archive`
    );
  }

  if (fs.existsSync(path.join(unpacked, "dsh"))) {
    fs.cpSync(path.join(unpacked, "dsh"), path.join(destination, "dsh"), {
      recursive: true,
      force: true
    });
  }

  const modules = path.join(destination, "dsh", "node_modules");
  console.log(`extracted ${extracted} files to ${destination}`);
  console.log(`DSH_APP_NODE_MODULES=${modules}`);
} finally {
  fs.closeSync(handle);
}
