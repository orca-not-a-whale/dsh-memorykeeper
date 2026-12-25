import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

// 造一个临时 HOME，里面放一份带压缩摘要的会话日志
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mk-home-"));
  const dir = path.join(home, ".dsh", "sessions", "proj-a", "session-a");
  fs.mkdirSync(dir, { recursive: true });

  const entries = [
    { type: "user/message", seq: 1, time: 1700000000000, data: { content: [{ type: "text", text: "先聊聊迁移" }] } },
    {
      type: "compaction/summary", seq: 100, time: 1700000100000,
      data: {
        compactionId: "c-backfill-1",
        summary: [{ type: "text", text: "## 迁移\n- 把 schema 升到 5" }],
        shadowedSeqs: [2, 3], shadowedTokenCount: 1234,
        usage: { input: 10, output: 5 },
      },
    },
    {
      type: "compaction/summary", seq: 200, time: 1700000200000,
      data: { summary: [{ type: "text", text: "## 无标识摘要\n- 老格式没有 compactionId" }] },
    },
    {
      type: "compaction/summary", seq: 300, time: 1700000300000,
      data: { compactionId: "c-backfill-empty", summary: [] },
    },
  ];
  const body = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(body, "utf8")));
  return home;
}

async function bootWithHome() {
  const home = makeHome();
  const prev = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  const apply = await loadApply();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk-data-"));
  const { ctx, tools } = makeCtx(quietServices());
  apply(ctx, { dataDir: dir });
  return {
    tools, dir, home,
    restore() { if (prev === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prev; },
  };
}

test("backfill：按 compaction_id 幂等回填旧摘要", async () => {
  const env = await bootWithHome();
  try {
    const first = await call(env.tools, { action: "backfill" });
    assert.equal(first.ok, true);
    assert.equal(first.scannedSessions, 1);
    assert.equal(first.foundSummaries, 3);
    assert.equal(first.inserted, 2, "两条有正文的应入库");
    assert.equal(first.skippedEmpty, 1, "空正文跳过");
    assert.equal(first.noCompactionId, 1, "无 compactionId 的那条按会话+序号去重");

    const second = await call(env.tools, { action: "backfill" });
    assert.equal(second.inserted, 0, "第二次不应重复写入");
    assert.equal(second.skippedExisting, 2);

    const listed = await call(env.tools, { action: "summary-list" });
    assert.equal(listed.count, 2);
    const texts = listed.items.map((x) => x.text).join("\n");
    assert.match(texts, /schema 升到 5/);
    assert.match(texts, /老格式没有 compactionId/);
  } finally {
    env.restore();
  }
});

test("backfill：dryRun 只报数不写库", async () => {
  const env = await bootWithHome();
  try {
    const dry = await call(env.tools, { action: "backfill", dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.inserted, 2);
    const listed = await call(env.tools, { action: "summary-list" });
    assert.equal(listed.count, 0, "dryRun 不应写库");
  } finally {
    env.restore();
  }
});

test("backfill：指定不存在的会话时如实报错", async () => {
  const env = await bootWithHome();
  try {
    const res = await call(env.tools, { action: "backfill", sessionId: "session-nope" });
    assert.equal(res.ok, false);
    assert.match(String(res.errors[0]), /找不到会话文件/);
  } finally {
    env.restore();
  }
});