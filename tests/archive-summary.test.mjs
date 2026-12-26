// 债 2 回归：doArchiveSummary 的摘要主表、summaries_fts、audit 三者同事务。
// 另外验证提前返回（重复 compactionId）不会留下未结束的事务。
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { tmpDir, makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

async function boot() {
  const apply = await loadApply();
  const dir = tmpDir("mk-archive-");
  const { ctx, tools, handlers } = makeCtx(quietServices());
  apply(ctx, { dataDir: dir });
  await call(tools, { action: "status" });
  return { tools, dir, ctx, handlers };
}

function exec(dir, sql) {
  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  db.exec(sql);
  db.close();
}

function one(dir, sql, ...params) {
  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const row = db.prepare(sql).get(...params);
  db.close();
  return row;
}

const breakAudit = (dir) => exec(dir, "CREATE TRIGGER audit_boom BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit boom'); END;");
// fts5 虚表不能挂触发器，直接删掉索引表，让摘要 FTS 写入必然失败。
const breakFts = (dir) => exec(dir, "DROP TABLE summaries_fts;");

test("summary-add：审计失败，摘要主表与 summaries_fts 都不落库", async () => {
  const { tools, dir } = await boot();
  breakAudit(dir);
  const res = await call(tools, { action: "summary-add", text: "这条摘要不该留下", note: "c-arch-1" });
  assert.equal(res.ok, false, "工具调用要回 ok:false");
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries").n, 0, "主表不能留孤行");
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries_fts").n, 0, "FTS 不能留孤索引");
});

test("summary-add：FTS 写入失败，摘要主表不留孤行", async () => {
  const { tools, dir } = await boot();
  breakFts(dir);
  const res = await call(tools, { action: "summary-add", text: "索引写不进去的摘要", note: "c-arch-2" });
  assert.equal(res.ok, false);
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries").n, 0, "FTS 失败必须把主表一起回滚");
});

test("summary-add：成功时主表、FTS、审计三边同时存在", async () => {
  const { tools, dir } = await boot();
  const res = await call(tools, { action: "summary-add", text: "正常落档的摘要", note: "c-arch-3" });
  assert.equal(res.ok, true);
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries WHERE compaction_id=?", "c-arch-3").n, 1);
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries_fts WHERE summary_id=?", res.id).n, 1);
  assert.ok(one(dir, "SELECT count(*) AS n FROM audit WHERE op='summary'").n > 0);
});

test("summary-add：重复 compactionId 跳过，且不留未结束事务", async () => {
  const { tools, dir } = await boot();
  const first = await call(tools, { action: "summary-add", text: "第一次", note: "c-arch-4" });
  assert.equal(first.ok, true);
  const again = await call(tools, { action: "summary-add", text: "第二次同标识", note: "c-arch-4" });
  assert.equal(again.ok, true);
  assert.equal(again.skipped, true, "重复标识应跳过");
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries WHERE compaction_id=?", "c-arch-4").n, 1);
  // 跳过之后再插一条不同标识，能成功就说明跳过分支把事务收干净了。
  const other = await call(tools, { action: "summary-add", text: "跳过之后的新摘要", note: "c-arch-5" });
  assert.equal(other.ok, true, "跳过分支必须先把事务收好再返回");
});

test("压缩摘要监听器：写库失败要回滚并留日志，不能静默吞", async () => {
  const { tools, dir, ctx, handlers } = await boot();
  const seen = [];
  ctx.logger.warn = (...args) => seen.push(args);
  breakAudit(dir);
  const onEvent = handlers.get("session/event");
  assert.equal(typeof onEvent, "function", "session/event 应已注册");
  onEvent({ id: "sess-a" }, {
    type: "compaction/summary",
    data: { summary: "监听器路径的摘要", compactionId: "c-listen-1", seq: 5 },
    time: Date.now(),
  });
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries").n, 0, "失败必须回滚");
  assert.ok(seen.length > 0, "失败必须留下日志");
  const detail = JSON.stringify(seen);
  assert.match(detail, /sess-a/, "日志要带 sessionId");
  assert.match(detail, /c-listen-1/, "日志要带 compactionId");
  assert.match(detail, /"seq":5/, "日志要带 seq");
});

test("压缩摘要监听器：正常路径能落档", async () => {
  const { dir, handlers } = await boot();
  handlers.get("session/event")({ id: "sess-b" }, {
    type: "compaction/summary",
    data: { summary: "正常监听器摘要", compactionId: "c-listen-2", seq: 9 },
    time: Date.now(),
  });
  assert.equal(one(dir, "SELECT count(*) AS n FROM summaries WHERE compaction_id=?", "c-listen-2").n, 1);
});