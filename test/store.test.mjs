import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryError, MemoryStore } from "../lib/store.js";

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "dsh-auto-memory-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MemoryStore({
    root,
    maxFileBytes: options.maxFileBytes ?? 4096,
    maxIndexBytes: options.maxIndexBytes ?? 2048,
    maxIndexLines: options.maxIndexLines ?? 200,
    maxFiles: options.maxFiles ?? 10,
    lockStaleMs: options.lockStaleMs,
    lockTimeoutMs: options.lockTimeoutMs
  });
  return { root, store };
}

const FILE_SYMLINK_TYPE = process.platform === "win32" ? "file" : undefined;

let cachedFileSymlinkSupport;
async function canCreateFileSymlink() {
  if (cachedFileSymlinkSupport !== undefined) return cachedFileSymlinkSupport;
  if (process.platform !== "win32") {
    cachedFileSymlinkSupport = true;
    return true;
  }
  const probe = await mkdtemp(join(tmpdir(), "dsh-auto-memory-symlink-probe-"));
  try {
    const target = join(probe, "target.md");
    await writeFile(target, "ok");
    await symlink(target, join(probe, "link.md"), FILE_SYMLINK_TYPE);
    cachedFileSymlinkSupport = true;
  } catch (error) {
    if (error && error.code === "EPERM") {
      cachedFileSymlinkSupport = false;
    } else {
      throw error;
    }
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
  return cachedFileSymlinkSupport;
}

test("create, view, list and automatic index maintenance", async (t) => {
  const { store } = await fixture(t);
  assert.deepEqual(await store.view(""), { kind: "directory", entries: [] });

  const index = await store.create("MEMORY.md", "");
  assert.equal(index.path, "/memories/MEMORY.md");
  assert.ok(index.bytes > 0);
  assert.match(await readFile(join(store.root, "MEMORY.md"), "utf8"), /Project memory/);

  const created = await store.create("testing.md", "# Testing\n\nUse node --test.\n");
  assert.equal(created.path, "/memories/testing.md");
  assert.equal(created.indexed, true);

  const indexFile = await store.view("MEMORY.md");
  assert.match(indexFile.content, /- \[testing\]\(testing\.md\) — Testing/);

  const view = await store.view("testing.md");
  assert.equal(view.content, "# Testing\n\nUse node --test.\n");
  assert.equal(view.lines, 3);

  const listing = await store.list("");
  assert.deepEqual(
    listing.map((entry) => [entry.path, entry.kind]),
    [
      ["/memories/MEMORY.md", "file"],
      ["/memories/testing.md", "file"]
    ]
  );
});

test("str_replace requires exactly one match", async (t) => {
  const { store } = await fixture(t);
  await store.create("notes.md", "alpha beta gamma\n");
  const result = await store.strReplace("notes.md", "beta", "BETA");
  assert.equal(result.bytes, 17);
  await assert.rejects(
    store.strReplace("notes.md", "missing", "x"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_NO_MATCH"
  );
  await store.strReplace("notes.md", "BETA", "$& $$ $`");
  assert.equal(await readFile(join(store.root, "notes.md"), "utf8"), "alpha $& $$ $` gamma\n");
  await store.create("dup.md", "same same same\n");
  await assert.rejects(
    store.strReplace("dup.md", "same", "x"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_MULTIPLE_MATCHES" && /3 times/.test(error.message)
  );
});

test("insert uses zero-based lines, preserves CRLF, and handles empty files cleanly", async (t) => {
  const { root, store } = await fixture(t);
  await store.create("notes.md", "one\ntwo\n");
  const result = await store.insert("notes.md", 1, "middle");
  assert.equal(await readFile(join(root, "notes.md"), "utf8"), "one\nmiddle\ntwo\n");
  assert.equal(result.insertedAt, 1);
  await store.insert("notes.md", 0, "zero");
  assert.equal(await readFile(join(root, "notes.md"), "utf8"), "zero\none\nmiddle\ntwo\n");

  // Empty file insert at line 1 inserts at line 0 without a spurious leading blank line.
  await store.create("empty.md", "");
  const insertedEmpty = await store.insert("empty.md", 1, "first line");
  assert.equal(insertedEmpty.insertedAt, 0);
  assert.equal(await readFile(join(root, "empty.md"), "utf8"), "first line");

  // CRLF file preserves CRLF line endings when inserting LF text.
  await store.create("win.md", "one\r\ntwo\r\n");
  await store.insert("win.md", 1, "mid1\nmid2");
  assert.equal(await readFile(join(root, "win.md"), "utf8"), "one\r\nmid1\r\nmid2\r\ntwo\r\n");
});

test("rename and delete follow index links", async (t) => {
  const { store } = await fixture(t);
  await store.create("MEMORY.md", "");
  await store.create("notes.md", "# Notes\n\nbody\n");
  const renamed = await store.rename("notes.md", "archive/notes-old.md");
  assert.equal(renamed.indexed, true);
  const index = await store.view("MEMORY.md");
  assert.match(index.content, /\(archive\/notes-old\.md\)/);
  assert.doesNotMatch(index.content, /\(notes\.md\)/);

  const deleted = await store.delete("archive/notes-old.md");
  assert.equal(deleted.indexed, true);
  assert.doesNotMatch((await store.view("MEMORY.md")).content, /notes-old/);
});

test("case-only rename works cleanly and updates MEMORY.md", async (t) => {
  const { root, store } = await fixture(t);
  await store.create("Notes.md", "# Notes\n\nbody\n");
  const renamed = await store.rename("Notes.md", "notes.md");
  assert.equal(renamed.path, "/memories/notes.md");
  assert.equal(renamed.previousPath, "/memories/Notes.md");
  assert.equal(renamed.indexed, true);

  const entries = await readdir(root);
  assert.equal(entries.includes("notes.md"), true);
  assert.equal(entries.includes("Notes.md"), false);
  const index = (await store.view("MEMORY.md")).content;
  assert.match(index, /- \[notes\]\(notes\.md\) — Notes/);
  assert.doesNotMatch(index, /\(Notes\.md\)/);

  // Renaming onto an already existing distinct file still throws MEMORY_ALREADY_EXISTS.
  await store.create("other.md", "# Other\n");
  await assert.rejects(
    store.rename("notes.md", "other.md"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_ALREADY_EXISTS"
  );
});

test("path traversal, hidden paths, whitespace, UTF-8 byte length, Windows reserved names, and non-markdown files are refused", async (t) => {
  const { root, store } = await fixture(t);
  for (const path of [
    "/memories/../escape.md",
    "/memories/.secret.md",
    "/memories/a//b.md",
    "other/x.md",
    "/memories/ leading.md",
    "/memories/sub/ leading.md",
    "/memories/trailing /a.md",
    "/memories/trailing.md.",
    "/memories/bad[name].md",
    `/memories/${"汉".repeat(70)}.md` // 213 UTF-8 bytes > 200-byte segment limit
  ]) {
    assert.throws(
      () => MemoryStore.parseVirtualPath(path),
      (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH",
      `expected invalid path: ${path}`
    );
  }

  // Windows reserved device names rejected in any segment (with or without extensions).
  for (const reserved of [
    "/memories/CON.md",
    "/memories/con.md",
    "/memories/NUL.md",
    "/memories/aux.notes.md",
    "/memories/PRN/note.md",
    "/memories/COM1.md",
    "/memories/lpt9.md",
    "/memories/CON .md"
  ]) {
    assert.throws(
      () => MemoryStore.parseVirtualPath(reserved),
      (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH",
      `expected reserved Windows device name rejection: ${reserved}`
    );
  }
  await assert.rejects(
    store.create("CON.md", "x"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
  );
  await assert.rejects(
    store.view("CON"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
  );
  await assert.rejects(
    store.view("sub/NUL.md"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
  );

  // Non-.md files refused on create AND on view.
  await assert.rejects(
    store.create("notes.txt", "x"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
  );
  await writeFile(join(root, "plain.txt"), "not markdown");
  await assert.rejects(
    store.view("plain.txt"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
  );
  // Viewing a directory (no .md extension) still works.
  await mkdir(join(root, "subdir"));
  assert.deepEqual(await store.view("subdir"), { kind: "directory", entries: [] });
});

test("non-canonical MEMORY.md casing is rejected everywhere", async (t) => {
  const { store } = await fixture(t);
  await store.create("MEMORY.md", "");
  for (const variant of ["memory.md", "Memory.MD", "MEMORY.MD"]) {
    assert.throws(
      () => MemoryStore.parseVirtualPath(`/memories/${variant}`),
      (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
    );
    await assert.rejects(
      store.view(variant),
      (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
    );
    await assert.rejects(
      store.create(variant, "x"),
      (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
    );
    await assert.rejects(
      store.strReplace(variant, "Project", "Hack"),
      (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
    );
    await assert.rejects(
      store.insert(variant, 0, "x"),
      (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
    );
    await assert.rejects(
      store.delete(variant),
      (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
    );
    await assert.rejects(
      store.rename(variant, "stolen.md"),
      (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_PATH"
    );
  }
});

test("symlinks inside the memory directory are never followed", async (t) => {
  if (!(await canCreateFileSymlink())) {
    t.skip("file symlinks require elevated privileges or Developer Mode on Windows");
    return;
  }
  const { root, store } = await fixture(t);
  const outsideDir = await mkdtemp(join(tmpdir(), "dsh-auto-memory-outside-file-"));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const outside = join(outsideDir, "outside.md");
  await writeFile(outside, "outside");
  await symlink(outside, join(root, "link.md"), FILE_SYMLINK_TYPE);
  await assert.rejects(
    store.view("link.md"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_SYMLINK"
  );
});

test("size and file-count limits fail with actionable codes", async (t) => {
  const { store } = await fixture(t, { maxFileBytes: 1024, maxFiles: 3 });
  await assert.rejects(
    store.create("big.md", "x".repeat(2000)),
    (error) => error instanceof MemoryError && error.code === "MEMORY_TOO_LARGE"
  );
  await store.create("one.md", "1");
  await store.create("two.md", "2");
  await assert.rejects(
    store.create("three.md", "3"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_TOO_MANY_FILES"
  );
});

test("concurrent creates serialize in-process and across independent store instances via lockfile", async (t) => {
  const { root, store: storeA } = await fixture(t, { maxFiles: 20 });
  const storeB = new MemoryStore({
    root,
    maxFileBytes: 4096,
    maxIndexBytes: 4096,
    maxFiles: 20
  });
  await Promise.all([
    storeA.create("alpha.md", "# Alpha\n"),
    storeB.create("beta.md", "# Beta\n"),
    storeA.create("gamma.md", "# Gamma\n"),
    storeB.create("delta.md", "# Delta\n")
  ]);
  const index = await storeA.view("MEMORY.md");
  for (const name of ["alpha.md", "beta.md", "gamma.md", "delta.md"]) {
    assert.match(index.content, new RegExp(name.replace(".", "\\.")));
  }
  const lines = index.content.split("\n").filter((line) => line.startsWith("- ["));
  assert.equal(lines.length, 4);

  const entries = await readdir(root);
  assert.equal(entries.includes(".memory.lock"), false);
});

test("lockfile recovers stale locks and times out on active lock contention", async (t) => {
  const { root, store } = await fixture(t, { lockStaleMs: 50, lockTimeoutMs: 120 });
  const lockPath = join(root, ".memory.lock");

  // Stale lock (old mtime) is recovered automatically.
  await writeFile(lockPath, "stale");
  const old = new Date(Date.now() - 5_000);
  await utimes(lockPath, old, old);
  const created = await store.create("recovered.md", "# Recovered\n");
  assert.equal(created.path, "/memories/recovered.md");
  assert.equal((await readdir(root)).includes(".memory.lock"), false);

  // Fresh active lock causes MEMORY_LOCK_TIMEOUT when not released in time.
  const slowStore = new MemoryStore({
    root,
    maxFileBytes: 4096,
    maxIndexBytes: 2048,
    maxFiles: 10,
    lockStaleMs: 30_000,
    lockTimeoutMs: 60
  });
  await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: "external", createdAt: Date.now() }));
  t.after(() => rm(lockPath, { force: true }));
  await assert.rejects(
    slowStore.create("blocked.md", "# Blocked\n"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_LOCK_TIMEOUT"
  );
  await rm(lockPath, { force: true });
});

test("frontmatter names the index entry and missing fields are reported", async (t) => {
  const { store } = await fixture(t);
  const created = await store.create(
    "prefer-pnpm.md",
    '---\nname: prefer-pnpm\ndescription: "Use pnpm, never npm"\nmetadata:\n  type: feedback\n---\n\nUse pnpm.\n\n**Why:** lockfile.\n**How to apply:** installs.\n'
  );
  assert.deepEqual(created.frontmatterProblems, []);
  assert.match((await store.view("MEMORY.md")).content, /- \[prefer-pnpm\]\(prefer-pnpm\.md\) — Use pnpm, never npm\n/);

  const loose = await store.create("loose.md", "---\nname: Loose Note\nmetadata:\n  type: todo\n---\n\nbody\n");
  assert.deepEqual(loose.frontmatterProblems, [
    'name "Loose Note" is not kebab-case',
    "missing description",
    'metadata.type "todo" is not one of user, feedback, project, reference'
  ]);
  assert.deepEqual((await store.create("plain.md", "# Plain\n")).frontmatterProblems, [
    "no frontmatter (name, description, metadata.type)"
  ]);
  assert.match((await store.view("MEMORY.md")).content, /- \[loose\]\(loose\.md\) — body\n/);
});

test("index hook skips multi-line HTML comments and never splits UTF-16 surrogate pairs", async (t) => {
  const { store } = await fixture(t);
  await store.create("html.md", "<!--\nignored comment line\nstill comment\n-->\n# Actual Heading\n");
  assert.match((await store.view("MEMORY.md")).content, /- \[html\]\(html\.md\) — Actual Heading\n/);

  // 109 ASCII chars + emoji (2 UTF-16 code units) straddling the 110-unit boundary.
  const longWithEmoji = `${"a".repeat(109)}😀tail`;
  await store.create("emoji.md", `---\nname: emoji\ndescription: ${longWithEmoji}\nmetadata:\n  type: project\n---\n`);
  const index = (await store.view("MEMORY.md")).content;
  const line = index.split("\n").find((candidate) => candidate.includes("(emoji.md)"));
  assert.ok(line !== undefined);
  assert.equal(/[\uD800-\uDFFF]/u.test(line.replace(/😀/gu, "")), false);
  assert.equal(line.endsWith("a".repeat(109)), true);
});

test("edits refresh index lines that still match the old frontmatter", async (t) => {
  const { store } = await fixture(t);
  const memory = (name, description) =>
    `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: project\n---\n\nbody\n`;
  await store.create("synced.md", memory("synced", "old hook"));
  await store.create("custom.md", memory("custom", "old hook"));
  await store.strReplace("MEMORY.md", "[custom](custom.md) — old hook", "[custom](custom.md) — written by hand");

  const synced = await store.strReplace("synced.md", "description: old hook", "description: new hook");
  assert.equal(synced.indexed, true);
  const custom = await store.strReplace("custom.md", "name: custom\ndescription: old hook", "name: renamed\ndescription: new hook");
  assert.equal(custom.indexed, true);
  const unchanged = await store.insert("custom.md", 8, "more body");
  assert.equal(unchanged.indexed, undefined);

  const index = (await store.view("MEMORY.md")).content;
  assert.match(index, /- \[synced\]\(synced\.md\) — new hook\n/);
  assert.match(index, /- \[renamed\]\(custom\.md\) — written by hand\n/);
});

test("index lines are identified by their leading link only", async (t) => {
  const { root, store } = await fixture(t);
  await store.create("a.md", "---\nname: a\ndescription: See [b](b.md) for context\n---\n");
  assert.equal((await store.create("b.md", "---\nname: b\ndescription: bee\n---\n")).indexed, true);
  await store.rename("b.md", "c.md");
  await store.delete("c.md");
  assert.match((await store.view("MEMORY.md")).content, /- \[a\]\(a\.md\) — See \[b\]\(b\.md\) for context\n/);

  await store.create("crlf.md", "---\nname: crlf\ndescription: old\n---\n");
  const index = join(root, "MEMORY.md");
  await writeFile(index, (await readFile(index, "utf8")).replaceAll("\n", "\r\n"));
  assert.equal((await store.strReplace("crlf.md", "description: old", "description: new")).indexed, true);
  assert.match(await readFile(index, "utf8"), /- \[crlf\]\(crlf\.md\) — new\r\n/);
});

test("names must match file names and renames carry generated titles", async (t) => {
  const { store } = await fixture(t);
  const memory = (name) => `---\nname: ${name}\ndescription: d\nmetadata:\n  type: user\n---\n`;
  assert.match((await store.create("actual.md", memory("other"))).frontmatterProblems[0], /does not match the file name actual\.md/);
  assert.deepEqual((await store.create("odd.md", memory("a]b"))).frontmatterProblems, ['name "a]b" is not kebab-case']);
  await store.create("plain.md", "# Plain\n");
  await store.create("keep.md", memory("keep"));
  await store.rename("plain.md", "renamed.md");
  const moved = await store.rename("keep.md", "moved.md");
  assert.match(moved.frontmatterProblems[0], /name "keep" does not match the file name moved\.md/);
  const edited = await store.strReplace("moved.md", "type: user", "type: todo");
  assert.deepEqual(edited.frontmatterProblems, ['metadata.type "todo" is not one of user, feedback, project, reference']);
  assert.deepEqual((await store.insert("renamed.md", 1, "more")).frontmatterProblems, []);

  const index = (await store.view("MEMORY.md")).content;
  assert.match(index, /- \[odd\]\(odd\.md\) — d\n/);
  assert.match(index, /- \[renamed\]\(renamed\.md\) — Plain\n/);
  assert.match(index, /- \[keep\]\(moved\.md\) — d\n/);
});

test("paths with whitespace keep one maintainable index line", async (t) => {
  const { store } = await fixture(t);
  await store.create("my note.md", "# Note\n");
  assert.match((await store.view("MEMORY.md")).content, /- \[my note\]\(<my note\.md>\) — Note\n/);

  const edited = await store.strReplace("my note.md", "Note", "Note2");
  assert.equal(edited.indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[my note\]\(<my note\.md>\) — Note2\n/);

  const deleted = await store.delete("my note.md");
  assert.equal(deleted.indexed, true);
  assert.doesNotMatch((await store.view("MEMORY.md")).content, /my note\.md/);

  await store.create("my note.md", "# Again\n");
  const index = (await store.view("MEMORY.md")).content;
  assert.equal(index.split("\n").filter((line) => line.includes("my note.md")).length, 1);

  const renamed = await store.rename("my note.md", "my-note.md");
  assert.equal(renamed.indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[my-note\]\(my-note\.md\) — Again\n/);

  await store.create("my dir/foo.md", "# Foo\n");
  assert.match((await store.view("MEMORY.md")).content, /- \[foo\]\(<my dir\/foo\.md>\) — Foo\n/);
  assert.equal((await store.delete("my dir/foo.md")).indexed, true);

  await store.create(
    "my other note.md",
    "---\nname: my-other-note\ndescription: d\nmetadata:\n  type: user\n---\n"
  );
  assert.equal((await store.rename("my other note.md", "my-other-note.md")).indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[my-other-note\]\(my-other-note\.md\) — d\n/);
});

test("creating an entry in a CRLF index preserves every line ending even without trailing newline", async (t) => {
  const { root, store } = await fixture(t);
  await store.create("a.md", "# A\n");
  const index = join(root, "MEMORY.md");
  const crlfNoTrailing = (await readFile(index, "utf8")).replaceAll("\n", "\r\n").replace(/\r\n$/u, "");
  await writeFile(index, crlfNoTrailing);

  await store.create("b.md", "# B\n");
  const content = await readFile(index, "utf8");
  assert.match(content, /- \[a\]\(a\.md\) — A\r\n/);
  assert.match(content, /- \[b\]\(b\.md\) — B\r\n/);
  assert.equal(
    content.split("\n").filter((line) => line.length > 0 && !line.endsWith("\r")).length,
    0
  );
});

test("nested memory files warn that [[name]] only resolves at the root", async (t) => {
  const { store } = await fixture(t);
  const memory = (name) => `---\nname: ${name}\ndescription: d\nmetadata:\n  type: user\n---\n`;
  const nested = await store.create("sub/nested.md", memory("nested"));
  assert.match(nested.frontmatterProblems[0], /subdirectory/);
  const top = await store.create("top.md", memory("top"));
  assert.deepEqual(top.frontmatterProblems, []);

  const moved = await store.rename("top.md", "sub/top.md");
  assert.match(moved.frontmatterProblems[0], /subdirectory/);
  const back = await store.rename("sub/top.md", "top.md");
  assert.deepEqual(back.frontmatterProblems, []);
});

test("v0.3.0 invalid-name titles are normalized on edit and rename", async (t) => {
  const { root, store } = await fixture(t);
  await writeFile(join(root, "MEMORY.md"), "# Project memory\n\n- [Loose Note](loose.md) — new\n");
  await store.create("loose.md", "---\nname: Loose Note\ndescription: new\nmetadata:\n  type: user\n---\n");
  const edited = await store.strReplace("loose.md", "description: new", "description: newer");
  assert.equal(edited.indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[loose\]\(loose\.md\) — newer\n/);

  await writeFile(join(root, "MEMORY.md"), "# Project memory\n\n- [a]b](weird.md) — d\n");
  await store.create("weird.md", "---\nname: a]b\ndescription: d\nmetadata:\n  type: user\n---\n");
  const body = await store.strReplace("weird.md", "description: d", "description: d2");
  assert.equal(body.indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[weird\]\(weird\.md\) — d2\n/);

  await writeFile(join(root, "MEMORY.md"), "# Project memory\n\n- [Loose Note](loose2.md) — new\n");
  await store.create("loose2.md", "---\nname: Loose Note\ndescription: new\nmetadata:\n  type: user\n---\n");
  const moved = await store.rename("loose2.md", "moved.md");
  assert.equal(moved.indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[moved\]\(moved\.md\) — new\n/);

  await writeFile(join(root, "MEMORY.md"), "# Project memory\n\n- [Loose Note](loose3.md) — d\n");
  await store.create("loose3.md", "---\nname: Loose Note\ndescription: d\nmetadata:\n  type: user\n---\n");
  const renamed = await store.strReplace("loose3.md", "name: Loose Note", "name: loose3");
  assert.equal(renamed.indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[loose3\]\(loose3\.md\) — d\n/);

  await writeFile(join(root, "MEMORY.md"), "# Project memory\n\n- [x]y](xy.md) — d\n");
  await store.create("xy.md", "---\nname: x]y\ndescription: d\nmetadata:\n  type: user\n---\n");
  const x = await store.strReplace("xy.md", "description: d", "description: d2");
  assert.equal(x.indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[xy\]\(xy\.md\) — d2\n/);
});

test("changing one invalid frontmatter value does not report the same problem again", async (t) => {
  const { store } = await fixture(t);
  await store.create("foo.md", "---\nname: bar\ndescription: d\nmetadata:\n  type: user\n---\n");
  assert.deepEqual((await store.strReplace("foo.md", "name: bar", "name: baz")).frontmatterProblems, []);
  assert.deepEqual((await store.strReplace("foo.md", "type: user", "type: todo")).frontmatterProblems, [
    'metadata.type "todo" is not one of user, feedback, project, reference'
  ]);
  assert.deepEqual((await store.strReplace("foo.md", "type: todo", "type: other")).frontmatterProblems, []);
  assert.deepEqual((await store.rename("foo.md", "foo-2.md")).frontmatterProblems, []);
});

test("task lists, non-leading links, and title links are not treated as index lines", async (t) => {
  const { root, store } = await fixture(t);
  await writeFile(
    join(root, "MEMORY.md"),
    "# Project memory\n\n- [see [foo](foo.md)](bar.md) — hook\n- [ ] [task](task.md) — task\n- [foo] bar [baz](target.md)\n"
  );

  assert.equal((await store.create("foo.md", "# Foo\n")).indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[foo\]\(foo\.md\) — Foo\n/);
  assert.equal((await store.delete("foo.md")).indexed, true);
  assert.match(
    (await store.view("MEMORY.md")).content,
    /- \[see \[foo\]\(foo\.md\)\]\(bar\.md\) — hook\n/
  );

  assert.equal((await store.create("task.md", "# Task\n")).indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[task\]\(task\.md\) — Task\n/);
  assert.equal((await store.delete("task.md")).indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[ \] \[task\]\(task\.md\) — task\n/);

  assert.equal((await store.create("target.md", "# Target\n")).indexed, true);
  assert.equal((await store.delete("target.md")).indexed, true);
  assert.match((await store.view("MEMORY.md")).content, /- \[foo\] bar \[baz\]\(target\.md\)\n/);
});

test("atomic writes use mode 0600 and leave no temporary or lock files behind", async (t) => {
  const { root, store } = await fixture(t);
  await store.create("secret.md", "# Secret\n\nbody\n");
  await store.strReplace("secret.md", "body", "updated");
  if (process.platform !== "win32") {
    assert.equal((await stat(join(root, "secret.md"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(root, "MEMORY.md"))).mode & 0o777, 0o600);
  }
  const entries = await readdir(root);
  assert.deepEqual(
    entries.filter((name) => name.endsWith(".tmp") || name === ".memory.lock"),
    []
  );
});

test("symlink root, symlink ancestors, symlink MEMORY.md, and NUL binary content are refused", async (t) => {
  const { root, store } = await fixture(t);
  const externalDir = await mkdtemp(join(tmpdir(), "dsh-auto-memory-outside-"));
  const linkRootParent = await mkdtemp(join(tmpdir(), "dsh-auto-memory-root-symlink-"));
  t.after(async () => {
    await rm(externalDir, { recursive: true, force: true });
    await rm(linkRootParent, { recursive: true, force: true });
  });
  await writeFile(join(externalDir, "leak.md"), "secret");
  // Directory symlinks use junction on win32 so tests run without admin privileges.
  const dirLinkType = process.platform === "win32" ? "junction" : undefined;
  await symlink(externalDir, join(root, "linked"), dirLinkType);

  for (const op of [
    () => store.view("linked/leak.md"),
    () => store.create("linked/new.md", "x"),
    () => store.strReplace("linked/leak.md", "secret", "x"),
    () => store.insert("linked/leak.md", 0, "x"),
    () => store.delete("linked/leak.md"),
    () => store.rename("linked/leak.md", "escaped.md")
  ]) {
    await assert.rejects(op, (error) => error instanceof MemoryError && error.code === "MEMORY_SYMLINK");
  }
  assert.equal((await store.list("")).some((entry) => entry.path.includes("linked")), false);

  // Symlink as this.root itself must be rejected before mkdir/list/index.
  const symlinkedRoot = join(linkRootParent, "mem-root");
  await symlink(externalDir, symlinkedRoot, dirLinkType);
  const rootSymStore = new MemoryStore({
    root: symlinkedRoot,
    maxFileBytes: 4096,
    maxIndexBytes: 2048,
    maxFiles: 10
  });
  for (const op of [
    () => rootSymStore.list(""),
    () => rootSymStore.index(),
    () => rootSymStore.create("a.md", "x")
  ]) {
    await assert.rejects(op, (error) => error instanceof MemoryError && error.code === "MEMORY_SYMLINK");
  }

  await assert.rejects(
    store.create("bin.md", "bad\0text"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_ARGUMENT"
  );
  await writeFile(join(root, "preexisting-bin.md"), "has\0nul");
  await assert.rejects(
    store.view("preexisting-bin.md"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_NOT_A_FILE"
  );

  if (await canCreateFileSymlink()) {
    const symIndex = await fixture(t);
    await symlink(join(externalDir, "leak.md"), join(symIndex.root, "MEMORY.md"), FILE_SYMLINK_TYPE);
    await assert.rejects(
      symIndex.store.index(),
      (error) => error instanceof MemoryError && error.code === "MEMORY_SYMLINK"
    );
  }
});

test("list enforces total segment depth <= 4 from root and from subdirectories", async (t) => {
  const { root, store } = await fixture(t);
  await mkdir(join(root, "a", "b", "c", "d"), { recursive: true });
  await writeFile(join(root, "a", "b", "c", "ok.md"), "# Depth 4\n");
  await writeFile(join(root, "a", "b", "c", "d", "too-deep.md"), "# Depth 5\n");

  const fromRoot = await store.list("");
  assert.equal(fromRoot.some((entry) => entry.path === "/memories/a/b/c/ok.md"), true);
  assert.equal(fromRoot.some((entry) => entry.path.includes("too-deep.md")), false);

  const fromSubdir = await store.list("a/b");
  assert.equal(fromSubdir.some((entry) => entry.path === "/memories/a/b/c/ok.md"), true);
  assert.equal(fromSubdir.some((entry) => entry.path.includes("too-deep.md")), false);
});

test("lineCount treats a trailing newline as terminator, not an extra line", async (t) => {
  const { store } = await fixture(t, { maxIndexBytes: 100_000, maxIndexLines: 200 });
  const twoHundredLines = "line\n".repeat(200);
  const budget = store.indexBudget(twoHundredLines);
  assert.equal(budget.lines, 200);
  assert.equal(budget.overLimit, false);

  const twoHundredOne = "line\n".repeat(201);
  assert.equal(store.indexBudget(twoHundredOne).lines, 201);
  assert.equal(store.indexBudget(twoHundredOne).overLimit, true);
});

test("AbortSignal cancels read, write, and queued lock operations without mutating disk", async (t) => {
  const { root, store } = await fixture(t);
  await store.create("existing.md", "hello\n");

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(store.view("existing.md", aborted.signal), { name: "AbortError" });
  await assert.rejects(store.list("", aborted.signal), { name: "AbortError" });
  await assert.rejects(store.index(aborted.signal), { name: "AbortError" });
  await assert.rejects(store.create("never.md", "nope", aborted.signal), { name: "AbortError" });
  await assert.rejects(store.strReplace("existing.md", "hello", "bye", aborted.signal), { name: "AbortError" });
  await assert.rejects(store.insert("existing.md", 0, "top", aborted.signal), { name: "AbortError" });
  await assert.rejects(store.delete("existing.md", aborted.signal), { name: "AbortError" });
  await assert.rejects(store.rename("existing.md", "moved.md", aborted.signal), { name: "AbortError" });

  assert.equal((await readdir(root)).includes("never.md"), false);
  assert.equal(await readFile(join(root, "existing.md"), "utf8"), "hello\n");

  // Abort while waiting on a contended directory lockfile.
  const lockPath = join(root, ".memory.lock");
  await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: "held", createdAt: Date.now() }));
  t.after(() => rm(lockPath, { force: true }));
  const pendingController = new AbortController();
  const pendingWrite = store.create("aborted-waiter.md", "# Nope\n", pendingController.signal);
  setTimeout(() => pendingController.abort(), 25);
  await assert.rejects(pendingWrite, { name: "AbortError" });
  await rm(lockPath, { force: true });
  assert.equal((await readdir(root)).includes("aborted-waiter.md"), false);
});

test("insert clamps past EOF, MEMORY.md cannot be renamed, and CRLF survives delete and rename", async (t) => {
  const { root, store } = await fixture(t);
  await store.create("clamp.md", "a\nb\n");
  const clamped = await store.insert("clamp.md", 999, "tail");
  assert.equal(clamped.insertedAt, 3);
  assert.equal(await readFile(join(root, "clamp.md"), "utf8"), "a\nb\n\ntail");

  await assert.rejects(
    store.rename("MEMORY.md", "other.md"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_ARGUMENT"
  );
  await assert.rejects(
    store.rename("clamp.md", "MEMORY.md"),
    (error) => error instanceof MemoryError && error.code === "MEMORY_INVALID_ARGUMENT"
  );

  await store.create("drop.md", "# Drop\n");
  const indexPath = join(root, "MEMORY.md");
  await writeFile(indexPath, (await readFile(indexPath, "utf8")).replaceAll("\n", "\r\n"));

  await store.rename("clamp.md", "clamped.md");
  let content = await readFile(indexPath, "utf8");
  assert.match(content, /- \[clamped\]\(clamped\.md\)/);
  assert.equal(
    content.split("\n").filter((line) => line.length > 0 && !line.endsWith("\r")).length,
    0
  );

  await store.delete("drop.md");
  content = await readFile(indexPath, "utf8");
  assert.doesNotMatch(content, /drop\.md/);
  assert.equal(
    content.split("\n").filter((line) => line.length > 0 && !line.endsWith("\r")).length,
    0
  );
});
