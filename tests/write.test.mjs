import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { tmpDir, makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

async function boot() {
  const apply = await loadApply();
  const dir = tmpDir();
  const { ctx, tools } = makeCtx(quietServices());
  apply(ctx, { dataDir: dir });
  return { tools, dir };
}

test("core-update：正文更新，core_fts 同步，旧词元消失", async () => {
  const { tools, dir } = await boot();
  const add = await call(tools, { action: "core-add", text: "旧说法：别加注释", workspaceId: "ws-t", roleId: "r-t" });
  const upd = await call(tools, { action: "core-update", id: add.id, text: "新说法：先给结论", workspaceId: "ws-t", roleId: "r-t" });
  assert.equal(upd.ok, true);

  const listed = await call(tools, { action: "core-list", workspaceId: "ws-t", roleId: "r-t" });
  assert.match(listed.items[0].text, /先给结论/);

  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const hitOld = db.prepare("SELECT count(*) AS n FROM core_fts WHERE core_fts MATCH ?").get('"注释"');
  const hitNew = db.prepare("SELECT count(*) AS n FROM core_fts WHERE core_fts MATCH ?").get('"结论"');
  db.close();
  assert.equal(hitOld.n, 0, "旧词元应被删掉");
  assert.ok(hitNew.n > 0, "新词元应进索引");
});

test("core-delete：行与 core_fts 一起删，不误伤其他行", async () => {
  const { tools, dir } = await boot();
  const a = await call(tools, { action: "core-add", text: "留着的那条" });
  const b = await call(tools, { action: "core-add", text: "要删的那条" });
  await call(tools, { action: "core-delete", id: b.id });

  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const rows = db.prepare("SELECT count(*) AS n FROM core").get();
  const fts = db.prepare("SELECT count(*) AS n FROM core_fts").get();
  db.close();
  assert.equal(rows.n, 1);
  assert.equal(fts.n, 1);
});

test("summary-edit：只写覆盖层，原始 text 一字不动", async () => {
  const { tools, dir } = await boot();
  const add = await call(tools, { action: "summary-add", text: "原始摘要正文", note: "c-edit-1", workspaceId: "ws-t", roleId: "r-t" });
  await call(tools, { action: "summary-edit", id: add.id, text: "人工修订后的摘要", workspaceId: "ws-t", roleId: "r-t" });

  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const row = db.prepare("SELECT text, edited_text FROM summaries WHERE id=?").get(add.id);
  db.close();
  assert.equal(row.text, "原始摘要正文", "原文必须保留");
  assert.equal(row.edited_text, "人工修订后的摘要");

  const listed = await call(tools, { action: "summary-list", workspaceId: "ws-t", roleId: "r-t" });
  assert.match(listed.items[0].text, /人工修订/, "展示走 COALESCE 覆盖层");
});

test("rollback：回滚到快照，写入的内容消失", async () => {
  const { tools } = await boot();
  await call(tools, { action: "core-add", text: "快照前的基线条目", workspaceId: "ws-t", roleId: "r-t" });
  const snap = await call(tools, { action: "snapshot", note: "基线" });
  assert.equal(snap.ok, true);

  await call(tools, { action: "core-add", text: "快照后新增的条目", workspaceId: "ws-t", roleId: "r-t" });
  const before = await call(tools, { action: "core-list", workspaceId: "ws-t", roleId: "r-t" });
  assert.equal(before.count, 2);

  const rb = await call(tools, { action: "rollback", id: snap.id });
  assert.equal(rb.ok, true);

  const after = await call(tools, { action: "core-list", workspaceId: "ws-t", roleId: "r-t" });
  assert.equal(after.count, 1, "回到快照点");
  assert.match(after.items[0].text, /基线/);
});
