import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../lib/store.js";
import {
  CONTEXT_SUMMARY_MAX_CHARS,
  boundContextSummary,
  buildMemoryToolOptions,
  formatMemoryActivitySummary
} from "../lib/tool.js";

async function createFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "dsh-auto-memory-tool-ui-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MemoryStore({
    root,
    maxFileBytes: 65_536,
    maxIndexBytes: 25_600,
    maxIndexLines: 200,
    maxFiles: 200
  });
  const events = [];
  const tool = buildMemoryToolOptions({
    projectFor: async () => ({ store, ...(options.scope !== undefined ? { scope: options.scope } : {}) }),
    onActivity: options.onActivity ?? ((event) => events.push(event))
  });
  return { root, store, tool, events };
}

function makeExec(session = {}) {
  return {
    agent: { session, inbox: {} },
    signal: new AbortController().signal
  };
}

function assertLosslessJson(value, label) {
  const serialized = JSON.stringify(value);
  assert.notEqual(serialized, undefined, `${label} must serialize to JSON`);
  const roundTripped = JSON.parse(serialized);
  assert.deepEqual(value, roundTripped, `${label} must have no undefined values or non-JSON fields`);
}

function topicDoc(name, description, body = "Keep tests fast.") {
  return `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: feedback\n---\n\n${body}\n`;
}

test("presentCall formats crisp titles, kinds, and rawInput for all 6 commands", async (t) => {
  const { tool } = await createFixture(t);

  assert.deepEqual(tool.presentCall({ command: "view" }), {
    card: "generic",
    title: "List /memories",
    kind: "read",
    rawInput: "/memories"
  });
  assert.deepEqual(tool.presentCall({ command: "view", path: "/memories/" }), {
    card: "generic",
    title: "List /memories",
    kind: "read",
    rawInput: "/memories"
  });
  assert.deepEqual(tool.presentCall({ command: "view", path: "/memories/team" }), {
    card: "generic",
    title: "List /memories/team",
    kind: "read",
    rawInput: "/memories/team"
  });
  assert.deepEqual(tool.presentCall({ command: "view", path: "/memories/MEMORY.md" }), {
    card: "generic",
    title: "Read /memories/MEMORY.md",
    kind: "read",
    rawInput: "/memories/MEMORY.md"
  });
  assert.deepEqual(tool.presentCall({ command: "view", path: "/memories//MEMORY.md" }), {
    card: "generic",
    title: "Read /memories/MEMORY.md",
    kind: "read",
    rawInput: "/memories/MEMORY.md"
  });
  assert.deepEqual(tool.presentCall({ command: "view", path: "/memories/prefer-pnpm.md" }), {
    card: "generic",
    title: "Recall /memories/prefer-pnpm.md",
    kind: "read",
    rawInput: "/memories/prefer-pnpm.md"
  });
  assert.deepEqual(
    tool.presentCall({ command: "create", path: "/memories/prefer-pnpm.md", file_text: "# x\n" }),
    {
      card: "generic",
      title: "Save /memories/prefer-pnpm.md",
      kind: "edit",
      rawInput: "/memories/prefer-pnpm.md"
    }
  );
  assert.deepEqual(
    tool.presentCall({ command: "str_replace", path: "/memories/prefer-pnpm.md", old_str: "a", new_str: "b" }),
    {
      card: "generic",
      title: "Update /memories/prefer-pnpm.md",
      kind: "edit",
      rawInput: "/memories/prefer-pnpm.md"
    }
  );
  assert.deepEqual(
    tool.presentCall({ command: "insert", path: "/memories/prefer-pnpm.md", insert_line: 0, insert_text: "a" }),
    {
      card: "generic",
      title: "Update /memories/prefer-pnpm.md",
      kind: "edit",
      rawInput: "/memories/prefer-pnpm.md"
    }
  );
  assert.deepEqual(tool.presentCall({ command: "delete", path: "/memories/old.md" }), {
    card: "generic",
    title: "Delete /memories/old.md",
    kind: "delete",
    rawInput: "/memories/old.md"
  });
  assert.deepEqual(
    tool.presentCall({ command: "rename", path: "/memories/old.md", new_path: "/memories/new.md" }),
    {
      card: "generic",
      title: "Rename /memories/old.md -> /memories/new.md",
      kind: "move",
      rawInput: "/memories/old.md -> /memories/new.md"
    }
  );
  assert.deepEqual(tool.presentCall({ command: "rename", path: "/memories/old.md" }), {
    card: "generic",
    title: "Rename /memories/old.md",
    kind: "move",
    rawInput: "/memories/old.md"
  });
});

test("output.presentationMeta and presentResult cover all 6 commands, replay fallback, and errors", async (t) => {
  const { tool } = await createFixture(t);
  const exec = makeExec();

  // 1. view empty directory (fresh session -> no sessionSummary)
  const emptyArgs = { command: "view", path: "/memories" };
  const emptyValue = await tool.execute(emptyArgs, exec);
  assertLosslessJson(emptyValue, "empty view value");
  const emptyMeta = tool.output.presentationMeta(emptyArgs, emptyValue);
  assertLosslessJson(emptyMeta, "empty view meta");
  assert.deepEqual(emptyMeta, {
    command: "view",
    action: "listed",
    path: "/memories",
    entryCount: 0,
    title: "Listed 0 memories"
  });
  const emptyContent = tool.output.render(emptyArgs, emptyValue);
  assert.deepEqual(tool.presentResult(emptyArgs, { content: emptyContent, isError: false, meta: emptyMeta }), {
    card: "generic",
    title: "Listed 0 memories",
    content: emptyContent
  });

  // 2. create topic file -> saved = 1
  const createArgs = {
    command: "create",
    path: "/memories/prefer-pnpm.md",
    file_text: topicDoc("prefer-pnpm", "Use pnpm over npm", "Always run pnpm.")
  };
  const createValue = await tool.execute(createArgs, exec);
  assertLosslessJson(createValue, "create value");
  const createMeta = tool.output.presentationMeta(createArgs, createValue);
  assertLosslessJson(createMeta, "create meta");
  assert.deepEqual(createMeta, {
    command: "create",
    action: "saved",
    path: "/memories/prefer-pnpm.md",
    title: "Saved /memories/prefer-pnpm.md",
    sessionSummary: "Saved 1 memory"
  });
  const createContent = tool.output.render(createArgs, createValue);
  const createView = tool.presentResult(createArgs, {
    content: createContent,
    isError: false,
    meta: createMeta
  });
  assert.deepEqual(createView, {
    card: "generic",
    title: "Saved /memories/prefer-pnpm.md · Saved 1 memory",
    content: createContent
  });

  // 3. view directory with 1 topic memory (+ auto-created MEMORY.md excluded from entryCount)
  const listOneValue = await tool.execute(emptyArgs, exec);
  const listOneMeta = tool.output.presentationMeta(emptyArgs, listOneValue);
  assert.deepEqual(listOneMeta, {
    command: "view",
    action: "listed",
    path: "/memories",
    entryCount: 1,
    title: "Listed 1 memory",
    sessionSummary: "Saved 1 memory"
  });

  // Create two more memories so listing shows "Listed 3 memories"
  await tool.execute(
    { command: "create", path: "/memories/a.md", file_text: topicDoc("a", "fact a") },
    exec
  );
  await tool.execute(
    { command: "create", path: "/memories/b.md", file_text: topicDoc("b", "fact b") },
    exec
  );
  const listThreeValue = await tool.execute(emptyArgs, exec);
  const listThreeMeta = tool.output.presentationMeta(emptyArgs, listThreeValue);
  assert.equal(listThreeMeta.entryCount, 3);
  assert.equal(listThreeMeta.title, "Listed 3 memories");
  assert.equal(listThreeMeta.sessionSummary, "Saved 3 memories");

  // 4. view topic file -> recalled = 1
  const recallArgs = { command: "view", path: "/memories/prefer-pnpm.md" };
  const recallValue = await tool.execute(recallArgs, exec);
  assertLosslessJson(recallValue, "recall value");
  const recallMeta = tool.output.presentationMeta(recallArgs, recallValue);
  assertLosslessJson(recallMeta, "recall meta");
  assert.deepEqual(recallMeta, {
    command: "view",
    action: "recalled",
    path: "/memories/prefer-pnpm.md",
    title: "Recalled /memories/prefer-pnpm.md",
    sessionSummary: "Saved 3, recalled 1 memory"
  });
  const recallContent = tool.output.render(recallArgs, recallValue);
  assert.deepEqual(
    tool.presentResult(recallArgs, { content: recallContent, isError: false, meta: recallMeta }),
    {
      card: "generic",
      title: "Recalled /memories/prefer-pnpm.md · Saved 3, recalled 1 memory",
      content: recallContent
    }
  );

  // 5. view MEMORY.md -> action "listed", does NOT increment recalled
  const indexArgs = { command: "view", path: "/memories/MEMORY.md" };
  const indexValue = await tool.execute(indexArgs, exec);
  const indexMeta = tool.output.presentationMeta(indexArgs, indexValue);
  assertLosslessJson(indexMeta, "index view meta");
  assert.deepEqual(indexMeta, {
    command: "view",
    action: "listed",
    path: "/memories/MEMORY.md",
    title: "Read /memories/MEMORY.md",
    sessionSummary: "Saved 3, recalled 1 memory"
  });

  // 6. str_replace -> updated = 1
  const replaceArgs = {
    command: "str_replace",
    path: "/memories/prefer-pnpm.md",
    old_str: "Always run pnpm.",
    new_str: "Always run pnpm --offline."
  };
  const replaceValue = await tool.execute(replaceArgs, exec);
  assertLosslessJson(replaceValue, "str_replace value");
  const replaceMeta = tool.output.presentationMeta(replaceArgs, replaceValue);
  assertLosslessJson(replaceMeta, "str_replace meta");
  assert.deepEqual(replaceMeta, {
    command: "str_replace",
    action: "updated",
    path: "/memories/prefer-pnpm.md",
    title: "Updated /memories/prefer-pnpm.md",
    sessionSummary: "Saved 3, updated 1, recalled 1 memory"
  });

  // 7. insert -> updated = 2
  const insertArgs = {
    command: "insert",
    path: "/memories/prefer-pnpm.md",
    insert_line: 8,
    insert_text: "Extra note."
  };
  const insertValue = await tool.execute(insertArgs, exec);
  assertLosslessJson(insertValue, "insert value");
  const insertMeta = tool.output.presentationMeta(insertArgs, insertValue);
  assertLosslessJson(insertMeta, "insert meta");
  assert.deepEqual(insertMeta, {
    command: "insert",
    action: "updated",
    path: "/memories/prefer-pnpm.md",
    title: "Updated /memories/prefer-pnpm.md",
    sessionSummary: "Saved 3, updated 2, recalled 1 memory"
  });

  // 8. rename -> action "renamed", updated = 3, carries path & newPath
  const renameArgs = {
    command: "rename",
    path: "/memories/prefer-pnpm.md",
    new_path: "/memories/use-pnpm.md"
  };
  const renameValue = await tool.execute(renameArgs, exec);
  assertLosslessJson(renameValue, "rename value");
  assert.equal(renameValue.path, "/memories/use-pnpm.md");
  const renameMeta = tool.output.presentationMeta(renameArgs, renameValue);
  assertLosslessJson(renameMeta, "rename meta");
  assert.deepEqual(renameMeta, {
    command: "rename",
    action: "renamed",
    path: "/memories/prefer-pnpm.md",
    newPath: "/memories/use-pnpm.md",
    title: "Renamed /memories/prefer-pnpm.md -> /memories/use-pnpm.md",
    sessionSummary: "Saved 3, updated 3, recalled 1 memory"
  });
  const renameContent = tool.output.render(renameArgs, renameValue);
  assert.deepEqual(
    tool.presentResult(renameArgs, { content: renameContent, isError: false, meta: renameMeta }),
    {
      card: "generic",
      title: "Renamed /memories/prefer-pnpm.md -> /memories/use-pnpm.md · Saved 3, updated 3, recalled 1 memory",
      content: renameContent
    }
  );

  // 9. delete -> action "deleted", deleted = 1
  const deleteArgs = { command: "delete", path: "/memories/use-pnpm.md" };
  const deleteValue = await tool.execute(deleteArgs, exec);
  assertLosslessJson(deleteValue, "delete value");
  const deleteMeta = tool.output.presentationMeta(deleteArgs, deleteValue);
  assertLosslessJson(deleteMeta, "delete meta");
  assert.deepEqual(deleteMeta, {
    command: "delete",
    action: "deleted",
    path: "/memories/use-pnpm.md",
    title: "Deleted /memories/use-pnpm.md",
    sessionSummary: "Saved 3, updated 3, deleted 1, recalled 1 memory"
  });

  // Purity / replay safety: re-presenting an earlier call yields the exact historical title
  assert.deepEqual(
    tool.presentResult(createArgs, { content: createContent, isError: false, meta: createMeta }),
    createView
  );

  // Fallback without meta (older session logs)
  const sampleContent = [{ type: "text", text: "ok" }];
  assert.equal(
    tool.presentResult({ command: "view" }, { content: sampleContent, isError: false }).title,
    "Listed /memories"
  );
  assert.equal(
    tool.presentResult({ command: "view", path: "/memories/MEMORY.md" }, { content: sampleContent, isError: false }).title,
    "Read /memories/MEMORY.md"
  );
  assert.equal(
    tool.presentResult({ command: "view", path: "/memories/a.md" }, { content: sampleContent, isError: false }).title,
    "Recalled /memories/a.md"
  );
  assert.equal(
    tool.presentResult({ command: "create", path: "/memories/a.md" }, { content: sampleContent, isError: false }).title,
    "Saved /memories/a.md"
  );
  assert.equal(
    tool.presentResult({ command: "str_replace", path: "/memories/a.md" }, { content: sampleContent, isError: false }).title,
    "Updated /memories/a.md"
  );
  assert.equal(
    tool.presentResult({ command: "insert", path: "/memories/a.md" }, { content: sampleContent, isError: false }).title,
    "Updated /memories/a.md"
  );
  assert.equal(
    tool.presentResult({ command: "delete", path: "/memories/a.md" }, { content: sampleContent, isError: false }).title,
    "Deleted /memories/a.md"
  );
  assert.equal(
    tool.presentResult(
      { command: "rename", path: "/memories/a.md", new_path: "/memories/b.md" },
      { content: sampleContent, isError: false }
    ).title,
    "Renamed /memories/a.md -> /memories/b.md"
  );

  // Malformed meta degrades cleanly to fallback title
  for (const badMeta of [null, "str", 42, [], { title: "" }]) {
    assert.equal(
      tool.presentResult(
        { command: "create", path: "/memories/a.md" },
        { content: sampleContent, isError: false, meta: badMeta }
      ).title,
      "Saved /memories/a.md"
    );
  }

  // Error results for all commands
  const errContent = [{ type: "text", text: "Error: not found" }];
  for (const command of ["view", "create", "str_replace", "insert", "delete", "rename"]) {
    assert.deepEqual(
      tool.presentResult({ command, path: "/memories/missing.md" }, { content: errContent, isError: true }),
      {
        card: "generic",
        title: `Memory error (${command})`,
        content: errContent
      }
    );
  }
});

test("per-session activity isolates sessions, skips directory/MEMORY.md views, and ignores failed calls", async (t) => {
  const { store, tool, events } = await createFixture(t, { scope: "project" });
  await store.create("one.md", topicDoc("one", "first memory", "Body 1"));
  await store.create("two.md", topicDoc("two", "second memory", "Body 2"));

  const sessionA = { id: "session-a" };
  const sessionB = { id: "session-b" };
  const execA = makeExec(sessionA);
  const execB = makeExec(sessionB);

  // Directory view and MEMORY.md view on fresh sessionA produce no sessionSummary
  const dirA = await tool.execute({ command: "view", path: "/memories" }, execA);
  assert.equal("sessionSummary" in dirA, false);
  const idxA = await tool.execute({ command: "view", path: "/memories/MEMORY.md" }, execA);
  assert.equal("sessionSummary" in idxA, false);

  // Failed calls on sessionA do NOT increment counters or emit onActivity
  const countBeforeErrors = events.length;
  await assert.rejects(tool.execute({ command: "view", path: "/memories/nope.md" }, execA));
  await assert.rejects(
    tool.execute({ command: "create", path: "/memories/one.md", file_text: "dup" }, execA)
  );
  await assert.rejects(
    tool.execute({ command: "str_replace", path: "/memories/one.md", old_str: "MISSING", new_str: "x" }, execA)
  );
  await assert.rejects(
    tool.execute({ command: "insert", path: "/memories/one.md", insert_line: -1, insert_text: "x" }, execA)
  );
  await assert.rejects(tool.execute({ command: "delete", path: "/memories/nope.md" }, execA));
  await assert.rejects(
    tool.execute({ command: "rename", path: "/memories/nope.md", new_path: "/memories/x.md" }, execA)
  );
  assert.equal(events.length, countBeforeErrors);

  // Session A: create 1 + recall 2 -> "Saved 1, recalled 2 memories"
  const savedA = await tool.execute(
    { command: "create", path: "/memories/three.md", file_text: topicDoc("three", "third") },
    execA
  );
  assert.equal(savedA.sessionSummary, "Saved 1 memory");

  const recallA1 = await tool.execute({ command: "view", path: "/memories/one.md" }, execA);
  assert.equal(recallA1.sessionSummary, "Saved 1, recalled 1 memory");

  const recallA2 = await tool.execute({ command: "view", path: "/memories/two.md" }, execA);
  assert.equal(recallA2.sessionSummary, "Saved 1, recalled 2 memories");

  // Another MEMORY.md view in sessionA does NOT bump recalled to 3
  const idxA2 = await tool.execute({ command: "view", path: "/memories/MEMORY.md" }, execA);
  assert.equal(idxA2.sessionSummary, "Saved 1, recalled 2 memories");

  // Session B is completely isolated from Session A
  const recallB1 = await tool.execute({ command: "view", path: "/memories/one.md" }, execB);
  assert.equal(recallB1.sessionSummary, "Recalled 1 memory");

  const recallB2 = await tool.execute({ command: "view", path: "/memories/two.md" }, execB);
  assert.equal(recallB2.sessionSummary, "Recalled 2 memories");

  // Missing session object degrades safely without throwing
  const noSessionRes = await tool.execute(
    { command: "view", path: "/memories/one.md" },
    { agent: { session: null, inbox: {} }, signal: new AbortController().signal }
  );
  assert.equal(noSessionRes.sessionSummary, "Recalled 1 memory");
});

test("formatMemoryActivitySummary handles singular, plural, combined, and invalid counts", () => {
  assert.equal(formatMemoryActivitySummary({ recalled: 0, saved: 0, updated: 0, deleted: 0 }), "");
  assert.equal(formatMemoryActivitySummary({ recalled: 0, saved: 1, updated: 0, deleted: 0 }), "Saved 1 memory");
  assert.equal(formatMemoryActivitySummary({ recalled: 0, saved: 2, updated: 0, deleted: 0 }), "Saved 2 memories");
  assert.equal(formatMemoryActivitySummary({ recalled: 1, saved: 0, updated: 0, deleted: 0 }), "Recalled 1 memory");
  assert.equal(formatMemoryActivitySummary({ recalled: 2, saved: 0, updated: 0, deleted: 0 }), "Recalled 2 memories");
  assert.equal(formatMemoryActivitySummary({ recalled: 0, saved: 0, updated: 1, deleted: 0 }), "Updated 1 memory");
  assert.equal(formatMemoryActivitySummary({ recalled: 0, saved: 0, updated: 3, deleted: 0 }), "Updated 3 memories");
  assert.equal(formatMemoryActivitySummary({ recalled: 0, saved: 0, updated: 0, deleted: 1 }), "Deleted 1 memory");
  assert.equal(formatMemoryActivitySummary({ recalled: 0, saved: 0, updated: 0, deleted: 2 }), "Deleted 2 memories");
  assert.equal(
    formatMemoryActivitySummary({ recalled: 2, saved: 1, updated: 0, deleted: 0 }),
    "Saved 1, recalled 2 memories"
  );
  assert.equal(
    formatMemoryActivitySummary({ recalled: 1, saved: 2, updated: 0, deleted: 0 }),
    "Saved 2, recalled 1 memory"
  );
  assert.equal(
    formatMemoryActivitySummary({ recalled: 3, saved: 1, updated: 2, deleted: 1 }),
    "Saved 1, updated 2, deleted 1, recalled 3 memories"
  );
  assert.equal(
    formatMemoryActivitySummary({ recalled: -2, saved: Number.NaN, updated: 1.9, deleted: Number.POSITIVE_INFINITY }),
    "Updated 1 memory"
  );
});

test("boundContextSummary normalizes whitespace, bounds length, and preserves surrogate pairs", () => {
  assert.equal(CONTEXT_SUMMARY_MAX_CHARS, 120);
  assert.equal(boundContextSummary("Loaded 3 memories (MEMORY.md)"), "Loaded 3 memories (MEMORY.md)");
  assert.equal(boundContextSummary("  Loaded\n3\tmemories  "), "Loaded 3 memories");
  assert.equal(boundContextSummary(""), "");
  assert.equal(boundContextSummary("a".repeat(120)), "a".repeat(120));
  assert.equal(boundContextSummary("a".repeat(121)), `${"a".repeat(119)}…`);
  assert.equal(boundContextSummary("a".repeat(20), 10), "aaaaaaaaa…");
  assert.equal(boundContextSummary("abc", 0), "");
  assert.equal(boundContextSummary("abc", 1), "…");
  // "abc😀def": index 3 is high surrogate of 😀; limit 5 would slice at 4, so it steps back to 3.
  const boundedEmoji = boundContextSummary("abc😀def", 5);
  assert.equal(boundedEmoji, "abc…");
  assert.equal(boundedEmoji.includes("\uFFFD"), false);
});

test("onActivity receives structured events with scope and survives throwing observers", async (t) => {
  const recorded = [];
  const { tool } = await createFixture(t, {
    scope: "subagent:reviewer",
    onActivity: (event) => recorded.push(event)
  });
  const exec = makeExec();

  await tool.execute({ command: "view", path: "/memories" }, exec);
  await tool.execute(
    { command: "create", path: "/memories/note.md", file_text: topicDoc("note", "my note", "alpha") },
    exec
  );
  await tool.execute(
    { command: "rename", path: "/memories/note.md", new_path: "/memories/renamed.md" },
    exec
  );
  await tool.execute({ command: "view", path: "/memories/renamed.md" }, exec);
  await tool.execute({ command: "delete", path: "/memories/renamed.md" }, exec);

  assert.deepEqual(recorded, [
    {
      command: "view",
      path: "/memories",
      action: "listed",
      scope: "subagent:reviewer"
    },
    {
      command: "create",
      path: "/memories/note.md",
      action: "saved",
      sessionSummary: "Saved 1 memory",
      scope: "subagent:reviewer"
    },
    {
      command: "rename",
      path: "/memories/note.md",
      newPath: "/memories/renamed.md",
      action: "renamed",
      sessionSummary: "Saved 1, updated 1 memory",
      scope: "subagent:reviewer"
    },
    {
      command: "view",
      path: "/memories/renamed.md",
      action: "recalled",
      sessionSummary: "Saved 1, updated 1, recalled 1 memory",
      scope: "subagent:reviewer"
    },
    {
      command: "delete",
      path: "/memories/renamed.md",
      action: "deleted",
      sessionSummary: "Saved 1, updated 1, deleted 1, recalled 1 memory",
      scope: "subagent:reviewer"
    }
  ]);

  // Throwing observer must not fail the tool operation
  const throwingFixture = await createFixture(t, {
    onActivity: () => {
      throw new Error("observer failure");
    }
  });
  const ok = await throwingFixture.tool.execute(
    { command: "create", path: "/memories/safe.md", file_text: topicDoc("safe", "safe note") },
    makeExec()
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.path, "/memories/safe.md");
});
