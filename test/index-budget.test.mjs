import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryError, MemoryStore } from "../lib/store.js";
import { renderMemoryContext } from "../lib/render.js";
import { buildMemoryToolOptions } from "../lib/tool.js";

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "dsh-auto-memory-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MemoryStore({
    root,
    maxFileBytes: options.maxFileBytes ?? 65_536,
    maxIndexBytes: options.maxIndexBytes ?? 512,
    maxIndexLines: options.maxIndexLines ?? 200,
    maxFiles: options.maxFiles ?? 200
  });
  return { root, store };
}

test("index near its budget warns, then over-budget writes still land and throw", async (t) => {
  const { root, store } = await fixture(t);
  await store.create("MEMORY.md", "");
  let warned = false;
  let over;
  for (let index = 0; index < 40; index += 1) {
    try {
      const result = await store.create(`m${index}.md`, "# T\n");
      if (result.indexBudgetWarning !== undefined) {
        warned = true;
        assert.match(result.indexBudgetWarning, /near its read limit/);
      }
    } catch (error) {
      over = error;
      break;
    }
  }
  assert.equal(warned, true);
  assert.ok(over instanceof MemoryError);
  assert.equal(over.code, "MEMORY_INDEX_OVER_LIMIT");
  assert.match(over.message, /change was applied/);
  assert.match(over.message, /rewrite the index/i);

  const index = await readFile(join(root, "MEMORY.md"), "utf8");
  assert.match(index, /\(m\d+\.md\)/);
  const last = index.split("\n").find((line) => line.startsWith("- [m"));
  assert.ok(last !== undefined);
});

test("delete and shrinking edits while MEMORY.md is over budget warn instead of throwing", async (t) => {
  const { root, store } = await fixture(t, { maxIndexBytes: 256, maxIndexLines: 10 });
  const entries = Array.from({ length: 15 }, (_, i) => `- [item${i}](item${i}.md) — description ${i}`);
  await writeFile(join(root, "MEMORY.md"), `# Project memory\n\n${entries.join("\n")}\n`);
  await writeFile(join(root, "item0.md"), "# Item 0\n\nbody\n");
  await writeFile(join(root, "item1.md"), "# Item 1\n\nbody\n");

  // Deleting a topic file while MEMORY.md is still over budget succeeds with indexBudgetWarning.
  const deleted = await store.delete("item0.md");
  assert.equal(deleted.changed, true);
  assert.equal(deleted.indexed, true);
  assert.ok(deleted.indexBudget?.overLimit);
  assert.match(deleted.indexBudgetWarning ?? "", /over its .* read limit/);
  assert.doesNotMatch(await readFile(join(root, "MEMORY.md"), "utf8"), /\(item0\.md\)/);

  // Shrinking MEMORY.md via strReplace while still over budget succeeds with indexBudgetWarning.
  const shrunk = await store.strReplace("MEMORY.md", "- [item1](item1.md) — description 1\n", "");
  assert.ok(shrunk.indexBudget?.overLimit);
  assert.match(shrunk.indexBudgetWarning ?? "", /over its .* read limit/);

  // Editing a topic file body (without growing MEMORY.md) warns instead of throwing.
  const topicEdit = await store.strReplace("item1.md", "body", "updated body");
  assert.ok(topicEdit.indexBudget?.overLimit);
  assert.match(topicEdit.indexBudgetWarning ?? "", /over its .* read limit/);

  // Growing an over-budget MEMORY.md still lands and throws MEMORY_INDEX_OVER_LIMIT.
  await assert.rejects(
    store.insert("MEMORY.md", 100, "- [extra](extra.md) — more text"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INDEX_OVER_LIMIT"
  );

  // Deleting a topic file still succeeds even if MEMORY.md is corrupt (contains NUL bytes).
  await writeFile(join(root, "MEMORY.md"), "corrupt\0index");
  const deletedWithCorruptIndex = await store.delete("item1.md");
  assert.equal(deletedWithCorruptIndex.changed, true);
  assert.equal(deletedWithCorruptIndex.indexed, false);
  assert.match(deletedWithCorruptIndex.indexWarning ?? "", /could not update MEMORY\.md/);
});

test("an 81KB index is read in full instead of refusing injection", async (t) => {
  const { root, store } = await fixture(t, { maxIndexBytes: 25_600, maxFileBytes: 65_536 });
  const lines = Array.from({ length: 4_500 }, (_, index) => `- [m${index}](m${index}.md) — hook`);
  const content = `# Project memory\n\n${lines.join("\n")}\n`;
  assert.ok(Buffer.byteLength(content, "utf8") > 65_536);
  await writeFile(join(root, "MEMORY.md"), content);

  const index = await store.index();
  assert.equal(index.exists, true);
  assert.equal(index.truncated, false);
  assert.equal(index.content, content);

  const rendered = renderMemoryContext({
    content: index.content,
    memoryDir: "~/.dsh/auto-memory/x",
    projectKey: "x",
    maxBytes: 25_600,
    maxLines: 200
  });
  assert.equal(rendered.truncated, true);
  assert.match(rendered.text, /truncated/);
});

test("an index over the 4MiB safety cap is read as a UTF-8 boundary-safe marked prefix", async (t) => {
  const { root, store } = await fixture(t, { maxIndexBytes: 25_600, maxFileBytes: 65_536 });
  const cap = 4 * 1024 * 1024;
  // Place a 3-byte CJK char so it straddles the exact 4MiB boundary (cap - 1 bytes of ASCII + "汉").
  const prefix = `${"#".repeat(cap - 1)}汉tail\n`;
  await writeFile(join(root, "MEMORY.md"), prefix);

  const index = await store.index();
  assert.equal(index.exists, true);
  assert.equal(index.truncated, true);
  assert.equal(index.content.includes("\uFFFD"), false);
  assert.equal(Buffer.byteLength(index.content, "utf8"), cap - 1);

  const rendered = renderMemoryContext({
    content: index.content,
    memoryDir: "~/.dsh/auto-memory/x",
    projectKey: "x",
    maxBytes: 25_600,
    maxLines: 200,
    sourceTruncated: index.truncated
  });
  assert.equal(rendered.truncated, true);
  assert.match(rendered.text, /safety cap/);
});

test("direct MEMORY.md writes over the budget still succeed on disk", async (t) => {
  const { root, store } = await fixture(t);
  const body = `# Project memory\n\n${"- [m](m.md) — hook\n".repeat(40)}`;
  await assert.rejects(
    store.create("MEMORY.md", body),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INDEX_OVER_LIMIT"
  );
  assert.equal(await readFile(join(root, "MEMORY.md"), "utf8"), body);
  assert.equal((await store.view("MEMORY.md")).kind, "file");
});

test("memory tool output carries the near-limit warning and the over-limit error", async (t) => {
  const { store } = await fixture(t);
  const tool = buildMemoryToolOptions({
    projectFor: async () => ({ store })
  });
  const exec = { agent: { session: {}, inbox: {} } };
  await tool.execute({ command: "create", path: "/memories/MEMORY.md", file_text: "" }, exec);
  let warned;
  for (let index = 0; index < 40; index += 1) {
    try {
      const result = await tool.execute(
        { command: "create", path: `/memories/t${index}.md`, file_text: "# T\n" },
        exec
      );
      if (result.output.includes("near its read limit")) warned = result.output;
    } catch (error) {
      assert.equal(error.code, "MEMORY_INDEX_OVER_LIMIT");
      assert.match(error.message, /rewrite the index/i);
      break;
    }
  }
  assert.match(warned ?? "", /near its read limit/);
});

test("the 200-line limit reports before a new entry silently falls out of the injected index", async (t) => {
  const { root, store } = await fixture(t, { maxIndexBytes: 1_000_000, maxIndexLines: 200, maxFiles: 300 });
  await store.create("MEMORY.md", "");
  let warned = false;
  let over;
  let lastIndex = -1;
  for (let index = 0; index < 260; index += 1) {
    try {
      const result = await store.create(`line-${index}.md`, "# T\n");
      if (result.indexBudgetWarning !== undefined) warned = true;
      lastIndex = index;
    } catch (error) {
      over = error;
      break;
    }
  }
  assert.equal(warned, true);
  assert.ok(over instanceof MemoryError);
  assert.equal(over.code, "MEMORY_INDEX_OVER_LIMIT");
  const content = await readFile(join(root, "MEMORY.md"), "utf8");
  assert.match(content, new RegExp(`line-${lastIndex + 1}\\.md`));
  assert.ok(content.split("\n").length > 200);
});

test("memory tool leaves insert_line validation to the store", async (t) => {
  const { store } = await fixture(t);
  const tool = buildMemoryToolOptions({ projectFor: async () => ({ store }) });
  const exec = { agent: { session: {}, inbox: {} } };
  await tool.execute({ command: "create", path: "/memories/notes.md", file_text: "a\nb\n" }, exec);
  for (const insert_line of [undefined, -1, 1.5, Number.NaN]) {
    await assert.rejects(
      tool.execute({ command: "insert", path: "/memories/notes.md", insert_line, insert_text: "x" }, exec),
      (error) => error.code === "MEMORY_INVALID_ARGUMENT" && /insert_line/.test(error.message),
      `insert_line=${insert_line}`
    );
  }
  const inserted = await tool.execute(
    { command: "insert", path: "/memories/notes.md", insert_line: 1, insert_text: "x" },
    exec
  );
  assert.match(inserted.output, /Inserted text at line 1/);
});

test("memory view rejects null or non-string path instead of defaulting to /memories", async (t) => {
  const { store } = await fixture(t);
  const tool = buildMemoryToolOptions({ projectFor: async () => ({ store }) });
  const exec = { agent: { session: {}, inbox: {} } };
  for (const path of [null, 123, ""]) {
    await assert.rejects(
      tool.execute({ command: "view", path }, exec),
      (error) => error.code === "MEMORY_INVALID_PATH",
      `path=${JSON.stringify(path)}`
    );
  }
  const omitted = await tool.execute({ command: "view" }, exec);
  assert.equal(omitted.path, "/memories");
});

test("memory tool honors exec.signal abort, formats CRLF numbered view cleanly, and supports optional inject description", async (t) => {
  const { root, store } = await fixture(t);
  const tool = buildMemoryToolOptions({
    projectFor: async () => ({ store }),
    inject: false,
    memoryRootLabel: "~/custom-mem"
  });
  assert.match(tool.description, /~\/custom-mem/);
  assert.match(tool.description, /automatic session injection is disabled/);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    tool.execute(
      { command: "create", path: "/memories/aborted.md", file_text: "# Nope\n" },
      { agent: { session: {}, inbox: {} }, signal: aborted.signal }
    ),
    { name: "AbortError" }
  );
  await assert.rejects(readFile(join(root, "aborted.md"), "utf8"), { code: "ENOENT" });

  await store.create("crlf.md", "line1\r\nline2\r\n");
  const numbered = await tool.execute(
    { command: "view", path: "/memories/crlf.md", numbered: true },
    { agent: { session: {}, inbox: {} }, signal: new AbortController().signal }
  );
  assert.equal(numbered.output.includes("\r"), false);
  assert.equal(numbered.output, "   1: line1\n   2: line2");
  assert.equal(numbered.lines, 2);
});
