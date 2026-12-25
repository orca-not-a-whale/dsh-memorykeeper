import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpDir, makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

async function boot() {
  const apply = await loadApply();
  const dir = tmpDir();
  const { ctx, tools } = makeCtx(quietServices());
  apply(ctx, { dataDir: dir });
  return { tools, dir };
}

test("summary-delete：主表与索引一起删，其它摘要不受影响，审计留痕", async () => {
  const { tools, dir } = await boot();
  const a = await call(tools, { action: "summary-add", text: "第一条摘要，讲迁移改造", note: "c-del-1" });
  const b = await call(tools, { action: "summary-add", text: "第二条摘要，讲偏好记忆", note: "c-del-2" });

  const del = await call(tools, { action: "summary-delete", id: a.id });
  assert.equal(del.ok, true);

  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const rows = db.prepare("SELECT id FROM summaries ORDER BY id").all();
  assert.equal(rows.length, 1, "主表只应剩一条");
  assert.equal(rows[0].id, b.id);

  const fts = db.prepare("SELECT summary_id FROM summaries_fts").all().map((r) => r.summary_id);
  assert.deepEqual(fts, [b.id], "索引里不应再有被删的那条");

  const audit = db.prepare("SELECT count(*) AS n FROM audit WHERE op='summary-delete'").get();
  db.close();
  assert.equal(audit.n, 1, "删除动作要有审计记录");
});

test("summary-delete：不存在的 id 如实报错，不静默成功", async () => {
  const { tools } = await boot();
  const res = await call(tools, { action: "summary-delete", id: 99999 });
  assert.equal(res.ok, false);
  assert.match(String(res.error || ""), /没有这条摘要/);
});
