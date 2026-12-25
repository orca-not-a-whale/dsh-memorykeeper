import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpDir, makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

// 造一份 schema v3 的旧库：summaries 没有 edited_text，meta.schemaVersion=3
function makeV3(dir) {
  const p = path.join(dir, "memorykeeper.db");
  const db = new DatabaseSync(p);
  db.exec(`
    CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE sessions(session_id TEXT PRIMARY KEY, last_seq INTEGER DEFAULT -1, indexed INTEGER DEFAULT 0, updated_at INTEGER);
    CREATE TABLE audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, op TEXT, detail TEXT);
    CREATE TABLE blocked(id INTEGER PRIMARY KEY, at INTEGER, note TEXT);
    CREATE TABLE snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at INTEGER, note TEXT);
    CREATE VIRTUAL TABLE mem_fts USING fts5(tokens, session_id UNINDEXED, seq UNINDEXED, ts UNINDEXED, role UNINDEXED, text UNINDEXED, tokenize='unicode61');
    CREATE TABLE core(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, session_id TEXT, text TEXT, tags TEXT, pinned INTEGER DEFAULT 1, updated_at INTEGER);
    CREATE VIRTUAL TABLE core_fts USING fts5(tokens, core_id UNINDEXED, tokenize='unicode61');
    CREATE TABLE summaries(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT, seq INTEGER, compaction_id TEXT UNIQUE, at INTEGER,
      text TEXT, shadowed_seqs TEXT, shadowed_token_count INTEGER, usage TEXT, created_at INTEGER);
    CREATE VIRTUAL TABLE summaries_fts USING fts5(tokens, summary_id UNINDEXED, tokenize='unicode61');
  `);
  db.prepare("INSERT INTO meta(k,v) VALUES('schemaVersion','3')").run();
  db.prepare("INSERT INTO summaries(session_id,seq,compaction_id,at,text,created_at) VALUES(?,?,?,?,?,?)")
    .run("sess-old", 7, "c-old-1", 1700000000000, "旧库里的压缩摘要正文", 1700000000000);
  db.prepare("INSERT INTO summaries_fts(tokens, summary_id) VALUES(?,?)")
    .run("旧库 压缩 摘要 正文", 1);
  db.close();
  return p;
}

test("v3 -> 最新：迁移前快照登记进 snapshots 表且文件存在", async () => {
  const dir = tmpDir();
  makeV3(dir);
  const apply = await loadApply();
  const { ctx, tools } = makeCtx(quietServices());
  apply(ctx, { dataDir: dir });

  // 第一次调用触发懒迁移
  const status = await call(tools, { action: "status" });
  assert.equal(status.schemaVersion, 5);

  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const cols = db.prepare("PRAGMA table_info(summaries)").all().map((x) => x.name);
  assert.ok(cols.includes("edited_text"), "迁移后应有 edited_text 列");

  const snap = db.prepare("SELECT name, note FROM snapshots WHERE note LIKE 'auto before schema v%'").all();
  assert.equal(snap.length, 1, "迁移快照必须登记进 snapshots 表");
  const snapFile = path.join(dir, "snapshots", snap[0].name);
  assert.ok(fs.existsSync(snapFile), "快照文件必须真实存在");

  // 原始摘要正文不动，旧词元仍可检索
  const row = db.prepare("SELECT text FROM summaries WHERE compaction_id='c-old-1'").get();
  assert.equal(row.text, "旧库里的压缩摘要正文");
  const hit = db.prepare("SELECT count(*) AS n FROM summaries_fts WHERE summaries_fts MATCH ?").get('"摘要"');
  assert.ok(hit.n > 0, "旧摘要仍能搜到");

  // 快照文件本身必须停在迁移前的 v3 结构
  const snapDb = new DatabaseSync(snapFile);
  const snapVer = snapDb.prepare("SELECT v FROM meta WHERE k='schemaVersion'").get().v;
  snapDb.close();
  assert.equal(snapVer, "3", "快照应停在迁移前版本");

  // 回滚后数据回到快照点；再次打开库会升回当前 schema，属预期
  db.close();
  const rb = await call(tools, { action: "rollback", id: snap[0].name });
  assert.equal(rb.ok, true);
  const db2 = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const cnt = db2.prepare("SELECT count(*) AS n FROM summaries").get().n;
  const stillOld = db2.prepare("SELECT text FROM summaries WHERE compaction_id='c-old-1'").get();
  db2.close();
  assert.equal(cnt, 1, "回滚后数据回到快照点");
  assert.equal(stillOld.text, "旧库里的压缩摘要正文");
});

test("v3 -> 最新：迁移后 check 不再报结构版本问题", async () => {
  const dir = tmpDir();
  makeV3(dir);
  const apply = await loadApply();
  const { ctx, tools } = makeCtx(quietServices());
  apply(ctx, { dataDir: dir });
  const res = await call(tools, { action: "check" });
  const versionProblem = (res.problems || []).some((p) => /库结构版本/.test(p));
  assert.equal(versionProblem, false, "迁移后不应再报版本不符");
});
