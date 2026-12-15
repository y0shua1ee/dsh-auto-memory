import test from "node:test";
import assert from "node:assert/strict";
import { memoryFrontmatterIssues, memoryFrontmatterProblems, parseMemory } from "../lib/memory-frontmatter.js";

test("parseMemory reads name, description and metadata.type (DSH-only schema)", () => {
  assert.deepEqual(
    parseMemory('\uFEFF---\r\nname: "prefer-pnpm"\r\ndescription: \'Use pnpm\'\r\nmetadata:\r\n  type: feedback\r\n---\r\n\r\nbody\r\n'),
    { frontmatter: true, name: "prefer-pnpm", description: "Use pnpm", type: "feedback", body: "body\n" }
  );
  // Top-level `type` is not accepted; DSH auto-memory requires `metadata.type`.
  assert.equal(parseMemory("---\nname: x\ntype: user\n---\n").type, undefined);
  assert.equal(parseMemory("---\ntype: user\nmetadata:\n  type: project\n---\n").type, "project");
  assert.equal(parseMemory("---\nname: x\nother:\n  type: user\n---\n").type, undefined);
});

test("parseMemory handles comments, blank lines, nested sub-objects, block delimiters and quoting", () => {
  const rich = [
    "---",
    'name: "prefer-pnpm" # trailing comment',
    'description: "Use \\"pnpm\\", never npm" # inline note',
    "metadata: # block comment",
    "  # comment inside metadata",
    "  type: feedback # type comment",
    "",
    "  nested:",
    "    type: user",
    "    modified: 1999-01-01T00:00:00.000Z",
    "",
    "  modified: 2026-01-02T03:04:05.000Z # stamp",
    "---",
    "",
    "body"
  ].join("\n");
  assert.deepEqual(parseMemory(rich), {
    frontmatter: true,
    name: "prefer-pnpm",
    description: 'Use "pnpm", never npm',
    type: "feedback",
    modified: "2026-01-02T03:04:05.000Z",
    body: "body"
  });

  // Closing delimiter must be at column 0; indented `---` inside a block scalar does not close frontmatter.
  const indentedFence = [
    "---",
    "name: block-test",
    "description: |",
    "  ---",
    "metadata:",
    "  type: project",
    "---",
    "actual body"
  ].join("\n");
  const parsedBlock = parseMemory(indentedFence);
  assert.equal(parsedBlock.frontmatter, true);
  assert.equal(parsedBlock.name, "block-test");
  assert.equal(parsedBlock.type, "project");
  assert.equal(parsedBlock.body, "actual body");

  // Multi-quoted values must not lose their outer quotes; single-quote '' decodes; unquoted apostrophe does not swallow #.
  const quotes = [
    "---",
    'description: "a" and "b" # comment',
    "name: 'don''t-fail' # note",
    "metadata:",
    "  type: reference",
    "---"
  ].join("\n");
  const parsedQuotes = parseMemory(quotes);
  assert.equal(parsedQuotes.description, '"a" and "b"');
  assert.equal(parsedQuotes.name, "don't-fail");

  const unquoted = parseMemory(
    "---\nname: csharp\ndescription: Don't break C# or https://a.com#top # strip me\nmetadata:\n  type: project\n---\n"
  );
  assert.equal(unquoted.description, "Don't break C# or https://a.com#top");

  // 4-space indentation under metadata works cleanly.
  const fourSpace = parseMemory(
    "---\nname: four\ndescription: d\nmetadata:\n    type: user\n    modified: 2026-02-03T04:05:06.000Z\n---\n"
  );
  assert.equal(fourSpace.type, "user");
  assert.equal(fourSpace.modified, "2026-02-03T04:05:06.000Z");
});

test("parseMemory treats missing or unclosed frontmatter as plain text", () => {
  assert.deepEqual(parseMemory("# Title\n"), { frontmatter: false, body: "# Title\n" });
  assert.deepEqual(parseMemory("---\nname: x\n"), { frontmatter: false, body: "---\nname: x\n" });
  assert.deepEqual(parseMemory("  ---\nname: x\n---\n"), { frontmatter: false, body: "  ---\nname: x\n---\n" });
});

test("memoryFrontmatterProblems lists every missing or invalid field", () => {
  assert.deepEqual(memoryFrontmatterProblems(parseMemory("body"), "a"), ["no frontmatter (name, description, metadata.type)"]);
  assert.deepEqual(memoryFrontmatterProblems(parseMemory("---\n---\n"), "a"), [
    "missing name",
    "missing description",
    "missing metadata.type"
  ]);
  assert.deepEqual(
    memoryFrontmatterProblems(parseMemory("---\nname: a\ndescription: d\nmetadata:\n  type: user\n---\n"), "a"),
    []
  );
  assert.deepEqual(
    memoryFrontmatterProblems(parseMemory("---\nname: a\ndescription: d\nmetadata:\n  type: user\n---\n")),
    []
  );
});

test("frontmatter issues keep stable codes while only the value changes", () => {
  const content = (name, type = "user") =>
    `---\nname: ${name}\ndescription: d\nmetadata:\n  type: ${type}\n---\n`;
  assert.deepEqual(
    memoryFrontmatterIssues(parseMemory(content("bar")), "foo", "foo.md").map((issue) => issue.code),
    ["name-unmatched"]
  );
  assert.deepEqual(
    memoryFrontmatterIssues(parseMemory(content("baz")), "foo", "foo.md").map((issue) => issue.code),
    ["name-unmatched"]
  );
  assert.deepEqual(
    memoryFrontmatterIssues(parseMemory(content("foo")), "foo", "sub/foo.md").map((issue) => issue.code),
    ["name-nested"]
  );
  assert.match(
    memoryFrontmatterIssues(parseMemory(content("foo")), "foo", "sub/foo.md")[0].message,
    /subdirectory/
  );
  assert.deepEqual(
    memoryFrontmatterIssues(parseMemory(content("foo", "todo")), "foo", "foo.md").map((issue) => issue.code),
    ["type-invalid"]
  );
});
