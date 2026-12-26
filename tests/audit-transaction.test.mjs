// 债 1 回归：写操作的审计必须与业务写入同事务，审计失败整笔回滚。
// 断言覆盖三边：业务表、FTS 索引、audit 表。
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { tmpDir, makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

async function boot() {
  const apply = await loadApply();
  const dir = tmpDir("mk-audit-");
  const { ctx, tools } = makeCtx(quietServices());
  apply(ctx, { dataDir: dir });
  // 建表在首次动作时才发生，先触发一次，避免后面装触发器时表还不存在。
  await call(tools, { action: "status" });
  return { tools, dir };
}

// 让 audit 表的一切插入必然失败，模拟审计写不进去。
function breakAudit(dir) {
  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  db.exec("CREATE TRIGGER audit_boom BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit boom'); END;");
  db.close();
}

function one(dir, sql, ...params) {
  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const row = db.prepare(sql).get(...params);
  db.close();
  return row;
}

test("core-add：审计失败，核心记忆与 core_fts 都不落库", async () => {
  const { tools, dir } = await boot();
  breakAudit(dir);
  const res = await call(tools, { action: "core-add", text: "这条不该留下" });
  assert.equal(res.ok, false, "审计失败必须回失败");
  assert.equal(one(dir, "SELECT count(*) AS n FROM core").n, 0, "业务行必须回滚");
  assert.equal(one(dir, "SELECT count(*) AS n FROM core_fts").n, 0, "FTS 行必须一起回滚");
});

test("core-update：审计失败，正文与 core_fts 都保持原值", async () => {
  const { tools, dir } = await boot();
  const add = await call(tools, { action: "core-add", text: "原来的正文" });
  assert.equal(add.ok, true);
  breakAudit(dir);
  const upd = await call(tools, { action: "core-update", id: add.id, text: "改后的正文" });
  assert.equal(upd.ok, false);
  assert.equal(one(dir, "SELECT text FROM core WHERE id=?", add.id).text, "原来的正文", "正文必须回滚");
  const oldHit = one(dir, "SELECT count(*) AS n FROM core_fts WHERE core_fts MATCH ?", '"原来"');
  const newHit = one(dir, "SELECT count(*) AS n FROM core_fts WHERE core_fts MATCH ?", '"改后"');
  assert.ok(oldHit.n > 0, "旧词元必须还在");
  assert.equal(newHit.n, 0, "新词元不能进索引");
});

test("core-delete：审计失败，行与 core_fts 都还在", async () => {
  const { tools, dir } = await boot();
  const add = await call(tools, { action: "core-add", text: "不该被删掉" });
  breakAudit(dir);
  const del = await call(tools, { action: "core-delete", id: add.id });
  assert.equal(del.ok, false);
  assert.equal(one(dir, "SELECT count(*) AS n FROM core WHERE id=?", add.id).n, 1, "行必须还在");
  assert.equal(one(dir, "SELECT count(*) AS n FROM core_fts WHERE core_id=?", add.id).n, 1, "FTS 行必须还在");
});

test("core-remove：审计失败，pinned 保持 1", async () => {
  const { tools, dir } = await boot();
  const add = await call(tools, { action: "core-add", text: "置顶那条" });
  breakAudit(dir);
  const rm = await call(tools, { action: "core-remove", id: add.id });
  assert.equal(rm.ok, false);
  assert.equal(one(dir, "SELECT pinned FROM core WHERE id=?", add.id).pinned, 1, "pinned 必须回滚成 1");
});

test("summary-edit：审计失败，覆盖层不写入，summaries_fts 保持原文", async () => {
  const { tools, dir } = await boot();
  const add = await call(tools, { action: "summary-add", text: "原始摘要正文", note: "c-audit-1" });
  assert.equal(add.ok, true);
  breakAudit(dir);
  const ed = await call(tools, { action: "summary-edit", id: add.id, text: "人工修订版本" });
  assert.equal(ed.ok, false);
  const row = one(dir, "SELECT text, edited_text FROM summaries WHERE id=?", add.id);
  assert.equal(row.text, "原始摘要正文");
  assert.equal(row.edited_text, null, "覆盖层必须回滚成空");
  const oldHit = one(dir, "SELECT count(*) AS n FROM summaries_fts WHERE summaries_fts MATCH ?", '"原始"');
  const newHit = one(dir, "SELECT count(*) AS n FROM summaries_fts WHERE summaries_fts MATCH ?", '"修订"');
  assert.ok(oldHit.n > 0, "原文词元必须还在");
  assert.equal(newHit.n, 0, "编辑版词元不能进索引");
});

test("summary-delete：审计失败，摘要行与 summaries_fts 都还在", async () => {
  const { tools, dir } = await boot();
  const add = await call(tools, { action: "summary-add", text: "不该被删的摘要", note: "c-audit-2" });
  breakAudit(dir);
  const del = await call(tools, { action: "summary-delete", id: add.id });
  assert.equal(del.ok, false);
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries WHERE id=?", add.id).n, 1, "摘要行必须还在");
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries_fts WHERE summary_id=?", add.id).n, 1, "摘要 FTS 行必须还在");
});

test("成功路径：core、core_fts、audit 三边同时存在", async () => {
  const { tools, dir } = await boot();
  const add = await call(tools, { action: "core-add", text: "正常写入的条目" });
  assert.equal(add.ok, true);
  assert.equal(one(dir, "SELECT count(*) AS n FROM core WHERE id=?", add.id).n, 1, "业务行存在");
  assert.equal(one(dir, "SELECT count(*) AS n FROM core_fts WHERE core_id=?", add.id).n, 1, "FTS 行存在");
  const log = one(dir, "SELECT count(*) AS n FROM audit WHERE op='core-add'");
  assert.ok(log.n > 0, "审计行存在");
});