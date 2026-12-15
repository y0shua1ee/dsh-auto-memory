import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMemory, touchModified } from "../lib/memory-frontmatter.js";
import { MemoryStore } from "../lib/store.js";

const FIXED = new Date("2026-01-02T03:04:05.000Z");
const STAMP = FIXED.toISOString();

test("touchModified updates metadata.modified in place and adds metadata block when missing", () => {
  const nested = "---\nname: a\ndescription: d\nmetadata:\n  type: user\n---\n\nbody\n";
  assert.equal(
    touchModified(nested, FIXED),
    `---\nname: a\ndescription: d\nmetadata:\n  modified: ${STAMP}\n  type: user\n---\n\nbody\n`
  );
  assert.equal(
    touchModified("---\nname: a\nmetadata:\n  modified: 2020-01-01T00:00:00.000Z\n---\nbody", FIXED),
    `---\nname: a\nmetadata:\n  modified: ${STAMP}\n---\nbody`
  );
  // No metadata block: insert metadata:\n  modified: <iso> instead of top-level modified.
  assert.equal(
    touchModified("---\nname: a\ndescription: d\n---\nbody", FIXED),
    `---\nname: a\ndescription: d\nmetadata:\n  modified: ${STAMP}\n---\nbody`
  );
  // Top-level modified is ignored by DSH-only schema; metadata.modified is added.
  const withTop = touchModified("---\nname: a\nmodified: 2020-01-01T00:00:00.000Z\n---\nbody", FIXED);
  assert.equal(
    withTop,
    `---\nname: a\nmodified: 2020-01-01T00:00:00.000Z\nmetadata:\n  modified: ${STAMP}\n---\nbody`
  );
  assert.equal(parseMemory(withTop).modified, STAMP);
});

test("touchModified handles comments, blank lines, indent levels, nested sub-objects, and indented delimiters", () => {
  // Blank line inside metadata must NOT cause a duplicate modified key.
  const withBlank = [
    "---",
    "name: a",
    "metadata: # comment",
    "  # comment",
    "  type: user",
    "",
    "  nested:",
    "    modified: 1999-01-01T00:00:00.000Z",
    "",
    "  modified: 2020-01-01T00:00:00.000Z",
    "---",
    "body"
  ].join("\n");
  const updated = touchModified(withBlank, FIXED);
  assert.equal(
    updated,
    [
      "---",
      "name: a",
      "metadata: # comment",
      "  # comment",
      "  type: user",
      "",
      "  nested:",
      "    modified: 1999-01-01T00:00:00.000Z",
      "",
      `  modified: ${STAMP}`,
      "---",
      "body"
    ].join("\n")
  );
  assert.equal(parseMemory(updated).modified, STAMP);

  // Preserve 4-space child indentation when inserting modified.
  const fourSpace = "---\nname: a\nmetadata:\n    type: project\n---\nbody\n";
  assert.equal(
    touchModified(fourSpace, FIXED),
    `---\nname: a\nmetadata:\n    modified: ${STAMP}\n    type: project\n---\nbody\n`
  );

  // Deeper nested modified under metadata does not prevent inserting direct metadata.modified.
  const nestedOnly = "---\nname: a\nmetadata:\n  type: project\n  nested:\n    modified: 1999-01-01T00:00:00.000Z\n---\nbody\n";
  const updatedNestedOnly = touchModified(nestedOnly, FIXED);
  assert.equal(
    updatedNestedOnly,
    `---\nname: a\nmetadata:\n  modified: ${STAMP}\n  type: project\n  nested:\n    modified: 1999-01-01T00:00:00.000Z\n---\nbody\n`
  );
  assert.equal(parseMemory(updatedNestedOnly).modified, STAMP);

  // Empty flow mapping metadata: {} is expanded cleanly.
  assert.equal(
    touchModified("---\nname: a\nmetadata: {}\n---\nbody\n", FIXED),
    `---\nname: a\nmetadata:\n  modified: ${STAMP}\n---\nbody\n`
  );

  // Indented `---` inside a block scalar is not treated as the closing delimiter.
  const blockScalar = "---\nname: a\ndescription: |\n  ---\nmetadata:\n  type: user\n---\nbody\n";
  assert.equal(
    touchModified(blockScalar, FIXED),
    `---\nname: a\ndescription: |\n  ---\nmetadata:\n  modified: ${STAMP}\n  type: user\n---\nbody\n`
  );
});

test("touchModified preserves CRLF, BOM and files without frontmatter", () => {
  const crlf = "\uFEFF---\r\nname: a\r\nmetadata:\r\n  type: user\r\n---\r\nbody\r\n";
  const result = touchModified(crlf, FIXED);
  assert.equal(
    result,
    `\uFEFF---\r\nname: a\r\nmetadata:\r\n  modified: ${STAMP}\r\n  type: user\r\n---\r\nbody\r\n`
  );

  const crlfNoMetadata = "\uFEFF---\r\nname: a\r\n---\r\nbody\r\n";
  assert.equal(
    touchModified(crlfNoMetadata, FIXED),
    `\uFEFF---\r\nname: a\r\nmetadata:\r\n  modified: ${STAMP}\r\n---\r\nbody\r\n`
  );

  assert.equal(touchModified("plain body\n", FIXED), "plain body\n");
  assert.equal(touchModified("---\nname: a\n", FIXED), "---\nname: a\n");
});

test("memory writes record modified, edits refresh it, and MEMORY.md is untouched", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dsh-auto-memory-modified-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MemoryStore({
    root,
    maxFileBytes: 65_536,
    maxIndexBytes: 25_600,
    maxIndexLines: 200,
    maxFiles: 200
  });
  const created = await store.create(
    "prefer-pnpm.md",
    "---\nname: prefer-pnpm\ndescription: use pnpm\nmetadata:\n  type: feedback\n---\n\nbody\n"
  );
  assert.deepEqual(created.frontmatterProblems, []);
  const first = await readFile(join(root, "prefer-pnpm.md"), "utf8");
  const firstStamp = parseMemory(first).modified;
  assert.match(firstStamp ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.match(first, /metadata:\n  modified: /);

  await new Promise((resolve) => setTimeout(resolve, 5));
  await store.strReplace("prefer-pnpm.md", "body", "body 2");
  const second = await readFile(join(root, "prefer-pnpm.md"), "utf8");
  const secondStamp = parseMemory(second).modified;
  assert.notEqual(secondStamp, firstStamp);
  assert.match(second, /body 2/);

  const index = await readFile(join(root, "MEMORY.md"), "utf8");
  assert.doesNotMatch(index, /modified/);

  await new Promise((resolve) => setTimeout(resolve, 5));
  await store.insert("prefer-pnpm.md", 10, "extra line");
  const third = await readFile(join(root, "prefer-pnpm.md"), "utf8");
  const thirdStamp = parseMemory(third).modified;
  assert.notEqual(thirdStamp, secondStamp);
  assert.match(third, /extra line/);

  await new Promise((resolve) => setTimeout(resolve, 5));
  await store.rename("prefer-pnpm.md", "use-pnpm.md");
  const renamed = await readFile(join(root, "use-pnpm.md"), "utf8");
  assert.equal(parseMemory(renamed).modified, thirdStamp);
});

test("parseMemory reads only metadata.modified (DSH-only schema)", () => {
  assert.equal(
    parseMemory("---\nname: a\nmodified: 2026-01-02T03:04:05.000Z\n---\nbody").modified,
    undefined
  );
  assert.equal(
    parseMemory(
      "---\nname: a\nmodified: 2020-01-01T00:00:00.000Z\nmetadata:\n  modified: 2026-01-02T03:04:05.000Z\n---\nbody"
    ).modified,
    "2026-01-02T03:04:05.000Z"
  );
});
