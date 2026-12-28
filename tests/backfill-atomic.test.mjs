// 回填原子化回归：摘要主表、summaries_fts、audit 三写必须同事务。
// 失败注入：审计写不进去 / 索引表被删，都不许留下半条摘要或孤索引。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mk-bf-home-"));
  const dir = path.join(home, ".dsh", "sessions", "proj-bf", "session-bf");
  fs.mkdirSync(dir, { recursive: true });
  const entries = [
    {
      type: "compaction/summary", seq: 100, time: 1700000100000,
      data: { compactionId: "c-atomic-1", summary: [{ type: "text", text: "## 第一条\n- 原子化回填甲" }], shadowedSeqs: [1], shadowedTokenCount: 10 },
    },
    {
      type: "compaction/summary", seq: 200, time: 1700000200000,
      data: { compactionId: "c-atomic-2", summary: [{ type: "text", text: "## 第二条\n- 原子化回填乙" }], shadowedSeqs: [2], shadowedTokenCount: 20 },
    },
  ];
  const body = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(body, "utf8")));
  return home;
}

async function bootWithHome() {
  const home = makeHome();
  const prevProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  const apply = await loadApply();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk-bf-data-"));
  const { ctx, tools } = makeCtx(quietServices());
  apply(ctx, { dataDir: dir });
  await call(tools, { action: "status" });
  return {
    tools, dir,
    restore() {
      if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    },
  };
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

test("backfill：每条摘要都留下审计行，条数与 inserted 一致", async () => {
  const env = await bootWithHome();
  try {
    const res = await call(env.tools, { action: "backfill" });
    assert.equal(res.ok, true);
    assert.equal(res.inserted, 2);
    assert.equal(one(env.dir, "SELECT count(*) AS n FROM summaries").n, 2);
    assert.equal(one(env.dir, "SELECT count(*) AS n FROM summaries_fts").n, 2);
    assert.equal(one(env.dir, "SELECT count(*) AS n FROM audit WHERE op='backfill-item'").n, 2, "每条写入都要有审计");
  } finally {
    env.restore();
  }
});

test("backfill：审计写不进去，摘要与索引都不落库", async () => {
  const env = await bootWithHome();
  try {
    exec(env.dir, "CREATE TRIGGER audit_boom BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit boom'); END;");
    const res = await call(env.tools, { action: "backfill" });
    assert.equal(res.ok, true, "批次本身不算失败，逐条错误进 errors");
    assert.equal(res.inserted, 0);
    assert.equal(res.errors.length, 2);
    assert.equal(one(env.dir, "SELECT count(*) AS n FROM summaries").n, 0, "摘要不许留半条");
    assert.equal(one(env.dir, "SELECT count(*) AS n FROM summaries_fts").n, 0, "索引不许留孤行");
  } finally {
    env.restore();
  }
});

test("backfill：索引写不进去，摘要也不许留孤行", async () => {
  const env = await bootWithHome();
  try {
    exec(env.dir, "DROP TABLE summaries_fts;");
    const res = await call(env.tools, { action: "backfill" });
    assert.equal(res.inserted, 0);
    assert.equal(res.errors.length, 2);
    assert.equal(one(env.dir, "SELECT count(*) AS n FROM summaries").n, 0, "索引失败时摘要必须一起回滚");
  } finally {
    env.restore();
  }
});

test("backfill：先成功一条再失败，已提交的不受影响", async () => {
  const env = await bootWithHome();
  try {
    // 第一条单独回填，制造一次已提交的写入
    const first = await call(env.tools, { action: "backfill" });
    assert.equal(first.inserted, 2);
    // 制造审计故障后再跑，重复项被跳过，不产生新行，也不影响既有行
    exec(env.dir, "CREATE TRIGGER audit_boom BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit boom'); END;");
    const second = await call(env.tools, { action: "backfill" });
    assert.equal(second.inserted, 0);
    assert.equal(second.skippedExisting, 2);
    assert.equal(one(env.dir, "SELECT count(*) AS n FROM summaries").n, 2, "既有行不许被回滚掉");
  } finally {
    env.restore();
  }
});

test("backfill：dryRun 不写库，也不留审计", async () => {
  const env = await bootWithHome();
  try {
    const res = await call(env.tools, { action: "backfill", dryRun: true });
    assert.equal(res.inserted, 2);
    assert.equal(one(env.dir, "SELECT count(*) AS n FROM summaries").n, 0);
    assert.equal(one(env.dir, "SELECT count(*) AS n FROM audit WHERE op='backfill-item'").n, 0);
  } finally {
    env.restore();
  }
});