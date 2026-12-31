import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { tmpDir, makeCtx, loadApply, call, quietServices } from "./helpers.mjs";

// schema 5 旧库：没有 workspace_id / role_id / scope_state 三列
function makeV5(dir) {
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
      text TEXT, shadowed_seqs TEXT, shadowed_token_count INTEGER, usage TEXT, created_at INTEGER,
      edited_text TEXT);
    CREATE VIRTUAL TABLE summaries_fts USING fts5(tokens, summary_id UNINDEXED, tokenize='unicode61');
    CREATE TABLE prefs(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL, session_id TEXT, workspace_id TEXT,
      text TEXT NOT NULL, source TEXT, origin TEXT, at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending_review',
      pinned INTEGER NOT NULL DEFAULT 0,
      uses INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER);
  `);
  db.prepare("INSERT INTO meta(k,v) VALUES('schemaVersion','5')").run();
  db.prepare("INSERT INTO summaries(session_id,seq,compaction_id,at,text,created_at) VALUES(?,?,?,?,?,?)")
    .run("sess-old", 3, "c-v5-1", 1700000000000, "v5 旧摘要正文", 1700000000000);
  db.prepare("INSERT INTO summaries_fts(tokens, summary_id) VALUES(?,?)").run("v5 旧摘要 正文", 1);
  db.prepare("INSERT INTO mem_fts(tokens,session_id,seq,ts,role,text) VALUES(?,?,?,?,?,?)")
    .run("旧 消息 索引", "sess-old", 1, 1700000000000, "user", "旧消息索引");
  db.close();
  return p;
}

async function boot(dir = tmpDir(), config = {}) {
  const apply = await loadApply();
  const { ctx, tools, handlers, services } = makeCtx(quietServices());
  apply(ctx, Object.assign({ dataDir: dir }, config));
  return { tools, dir, handlers, services };
}

// 直接调面板视图 handler，绕开真实 HTTP：sendView 只读，不校验 method。
function callView(services, kind) {
  const route = services.__routes.find((r) => r.path === "/memory-panel/view");
  assert.ok(route, "面板 /memory-panel/view 路由没注册上");
  let body = "";
  const req = { method: "GET", url: "/memory-panel/view?kind=" + encodeURIComponent(kind), headers: {} };
  const res = { writeHead() {}, end(s) { body = s; } };
  route.handler(req, res);
  return JSON.parse(body);
}

// 造一个临时 HOME，给每个会话写一份能被 readEntries 读到的 zstd 会话日志。
// 真实 ~/.dsh/sessions 一律不碰。
function makeSessionHome(sessions) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mk-home-"));
  for (const [sid, text] of Object.entries(sessions)) {
    const dir = path.join(home, ".dsh", "sessions", "proj-a", sid);
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({
      type: "user/message", seq: 1, time: Date.now(),
      data: { content: [{ type: "text", text }] },
    });
    fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(line + "\n", "utf8")));
  }
  return home;
}

test("schema 5 旧库打开后升到 6，历史行落默认范围", async () => {
  const dir = tmpDir();
  makeV5(dir);
  const { tools } = await boot(dir);
  const st = await call(tools, { action: "status" });
  assert.equal(st.schemaVersion, 6);
  assert.equal(st.scope.workspace_id, "");
  assert.equal(st.scope.role_id, "");
  assert.equal(st.scope.state, "scoped", "读取默认桶，state 为 scoped");

  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const summaryCols = db.prepare("PRAGMA table_info(summaries)").all().map((x) => x.name);
  for (const c of ["workspace_id", "role_id", "scope_state"]) assert.ok(summaryCols.includes(c), "summaries 应补 " + c);
  const memCols = db.prepare("PRAGMA table_info(mem_fts)").all().map((x) => x.name);
  for (const c of ["workspace_id", "role_id", "scope_state"]) assert.ok(memCols.includes(c), "mem_fts 应重建出 " + c);

  const s = db.prepare("SELECT workspace_id, role_id, scope_state, text FROM summaries WHERE compaction_id='c-v5-1'").get();
  assert.equal(s.workspace_id, "");
  assert.equal(s.role_id, "");
  assert.equal(s.scope_state, "scoped");
  assert.equal(s.text, "v5 旧摘要正文");

  const m = db.prepare("SELECT workspace_id, role_id, scope_state, text FROM mem_fts WHERE session_id='sess-old'").get();
  assert.equal(m.workspace_id, "");
  assert.equal(m.scope_state, "scoped");
  assert.equal(m.text, "旧消息索引");
  const ftsHit = db.prepare("SELECT count(*) AS n FROM mem_fts WHERE mem_fts MATCH ?").get('"索引"');
  assert.ok(ftsHit.n > 0, "重建后的 mem_fts 仍可检索历史内容");
  db.close();
});

test("core-add 带范围后，默认范围读不到；同范围能读到", async () => {
  const { tools } = await boot();
  const add = await call(tools, { action: "core-add", text: "工作区 A 的偏好", workspaceId: "ws-a", roleId: "role-1" });
  assert.equal(add.ok, true);

  const other = await call(tools, { action: "core-list", workspaceId: "ws-b", roleId: "role-1" });
  assert.equal(other.count, 0, "别的 workspace 不该看到");
  const otherRole = await call(tools, { action: "core-list", workspaceId: "ws-a", roleId: "role-2" });
  assert.equal(otherRole.count, 0, "同 workspace 别的 role 不该看到");
  const same = await call(tools, { action: "core-list", workspaceId: "ws-a", roleId: "role-1" });
  assert.equal(same.count, 1);
  assert.match(same.items[0].text, /工作区 A/);
});

test("会话在但缺范围时落 unscoped，不进默认读范围", async () => {
  const { tools, dir } = await boot();
  // 有会话对象、但没有 workspaceId / roleId：按「偶发缺范围」处理
  const add = await call(tools, { action: "core-add", text: "没有范围上下文的条目" }, { agent: { id: "s1", session: { id: "s1" } } });
  assert.equal(add.ok, true);
  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const row = db.prepare("SELECT workspace_id, role_id, scope_state FROM core WHERE id=?").get(add.id);
  assert.equal(row.scope_state, "unscoped");
  assert.equal(row.workspace_id, "");
  db.close();

  // 默认读范围（无会话上下文）读不到 unscoped 行
  const listed = await call(tools, { action: "core-list" });
  assert.equal(listed.count, 0);

  // 显式空串算非法参数，直接报错，不静默兜底
  const bad = await call(tools, { action: "core-add", text: "空串范围", workspaceId: "" });
  assert.equal(bad.ok, false);
  const badNum = await call(tools, { action: "core-list", workspaceId: 123 });
  assert.equal(badNum.ok, false);
});

test("search 不跨范围泄漏", async () => {
  const dir = tmpDir();
  const { tools } = await boot(dir);
  // 先调一次工具触发懒建表，再直连库插索引行
  await call(tools, { action: "status" });
  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const ins = db.prepare(`INSERT INTO mem_fts(tokens,session_id,seq,ts,role,text,workspace_id,role_id,scope_state)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  ins.run("工作 甲", "sess-a", 1, Date.now(), "user", "工作甲的条目", "ws-a", "role-1", "scoped");
  ins.run("工作 乙", "sess-b", 2, Date.now(), "user", "工作乙的条目", "ws-b", "role-1", "scoped");
  db.close();

  const resA = await call(tools, { action: "search", query: "工作区", workspaceId: "ws-a", roleId: "role-1" });
  assert.equal(resA.ok, true);
  assert.equal(resA.hits.length, 1);
  assert.match(resA.hits[0].text, /甲的条目/);

  const resB = await call(tools, { action: "search", query: "工作区", workspaceId: "ws-b", roleId: "role-1" });
  assert.equal(resB.ok, true);
  assert.equal(resB.hits.length, 1);
  assert.match(resB.hits[0].text, /乙的条目/);

  const resDef = await call(tools, { action: "search", query: "工作区" });
  assert.equal(resDef.hits.length, 0, "默认（无上下文）范围不该读到带范围的行");
});

test("bring 跨范围按不存在处理", async () => {
  const dir = tmpDir();
  const { tools } = await boot(dir);
  await call(tools, { action: "status" });
  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const info = db.prepare(`INSERT INTO mem_fts(tokens,session_id,seq,ts,role,text,workspace_id,role_id,scope_state)
    VALUES(?,?,?,?,?,?,?,?,?)`).run("跨 范围 记忆", "sess-x", 1, Date.now(), "user", "跨范围记忆", "ws-a", "role-1", "scoped");
  const id = Number(info.lastInsertRowid);
  db.close();

  const wrong = await call(tools, { action: "bring", id, workspaceId: "ws-b", roleId: "role-1" });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /没有这条记忆/);
  const right = await call(tools, { action: "bring", id, workspaceId: "ws-a", roleId: "role-1" });
  assert.equal(right.ok, true);
  assert.match(right.text, /跨范围记忆/);
});

test("memoir 条目头带 ws，memoir-read 按范围过滤", async () => {
  const { tools, dir } = await boot();
  const add = await call(tools, { action: "memoir-append", text: "工作区 A 的一段事", workspaceId: "ws-a" });
  assert.equal(add.ok, true);
  const raw = fs.readFileSync(path.join(dir, "memoir.md"), "utf8");
  assert.match(raw, /· ws=ws-a/);

  const def = await call(tools, { action: "memoir-read" });
  assert.equal(def.total, 0, "默认范围不该读到别的工作区条目");
  const a = await call(tools, { action: "memoir-read", workspaceId: "ws-a" });
  assert.equal(a.total, 1);
  assert.match(a.entries[0].text, /工作区 A/);
});

test("status 计数按范围", async () => {
  const { tools } = await boot();
  await call(tools, { action: "core-add", text: "A 条目", workspaceId: "ws-a", roleId: "r1" });
  await call(tools, { action: "core-add", text: "B 条目", workspaceId: "ws-b", roleId: "r1" });
  const a = await call(tools, { action: "status", workspaceId: "ws-a", roleId: "r1" });
  const b = await call(tools, { action: "status", workspaceId: "ws-b", roleId: "r1" });
  assert.equal(a.cores, 1);
  assert.equal(b.cores, 1);
  assert.equal(a.scope.workspace_id, "ws-a");
});

test("跨范围按 id 改删屏蔽一律按不存在处理", async () => {
  const { tools } = await boot();
  const add = await call(tools, { action: "core-add", text: "ws-a 的条目", workspaceId: "ws-a", roleId: "r1" });
  assert.equal(add.ok, true);

  const upd = await call(tools, { action: "core-update", id: add.id, text: "被别的范围改了", workspaceId: "ws-b", roleId: "r1" });
  assert.equal(upd.ok, false, "跨范围不该改成功");
  const del = await call(tools, { action: "core-delete", id: add.id, workspaceId: "ws-b", roleId: "r1" });
  assert.equal(del.ok, false, "跨范围不该删成功");
  const rmv = await call(tools, { action: "core-remove", id: add.id, workspaceId: "ws-b", roleId: "r1" });
  assert.equal(rmv.ok, false, "跨范围不该取消 pin 成功");

  const still = await call(tools, { action: "core-list", workspaceId: "ws-a", roleId: "r1" });
  assert.equal(still.count, 1, "原条目必须还在");
  assert.match(still.items[0].text, /ws-a 的条目/);

  // 同范围仍然可以改、可以删
  const okUpd = await call(tools, { action: "core-update", id: add.id, text: "同范围改成功", workspaceId: "ws-a", roleId: "r1" });
  assert.equal(okUpd.ok, true);
  const okDel = await call(tools, { action: "core-delete", id: add.id, workspaceId: "ws-a", roleId: "r1" });
  assert.equal(okDel.ok, true);
});

test("跨范围屏蔽按不存在处理", async () => {
  const dir = tmpDir();
  const { tools } = await boot(dir);
  await call(tools, { action: "status" });
  const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
  const info = db.prepare(`INSERT INTO mem_fts(tokens,session_id,seq,ts,role,text,workspace_id,role_id,scope_state)
    VALUES(?,?,?,?,?,?,?,?,?)`).run("屏蔽 目标 记忆", "sess-b", 1, Date.now(), "user", "屏蔽目标记忆", "ws-b", "r1", "scoped");
  const id = Number(info.lastInsertRowid);
  db.close();

  const wrong = await call(tools, { action: "block", id, workspaceId: "ws-a", roleId: "r1" });
  assert.equal(wrong.ok, false, "跨范围不该屏蔽成功");
  const right = await call(tools, { action: "block", id, workspaceId: "ws-b", roleId: "r1" });
  assert.equal(right.ok, true);
});

test("wake 与回忆录视图不跨范围", async () => {
  const { tools } = await boot();
  await call(tools, { action: "core-add", text: "A 的核心", workspaceId: "ws-a" });
  await call(tools, { action: "memoir-append", text: "A 回忆录", workspaceId: "ws-a" });

  const wakeB = await call(tools, { action: "wake", workspaceId: "ws-b" });
  assert.equal(wakeB.coreMemories.length, 0, "wake 不该带出别的范围的核心记忆");
  assert.equal(wakeB.memoir.length, 0, "wake 不该带出别的范围的回忆录");

  const wakeA = await call(tools, { action: "wake", workspaceId: "ws-a" });
  assert.equal(wakeA.coreMemories.length, 1);
  assert.equal(wakeA.memoir.length, 1);

  const draftB = await call(tools, { action: "memoir-draft", workspaceId: "ws-b" });
  assert.equal(draftB.ok, false, "别的工作区没有料，起草应如实报错");
});

test("两个 session 的自动 sync 各写各的范围", async () => {
  const home = makeSessionHome({ "session-A": "A 会话的消息", "session-B": "B 会话的消息" });
  const prevHome = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  try {
    // 节流窗口压到 20ms，默认 30 秒会让定时器永远等不到
    const { dir, handlers } = await boot(tmpDir(), { autoSyncMs: 20 });
    const on = handlers.get("session/event");
    assert.ok(on, "session/event 监听器没挂上");

    on({ id: "session-A", workspaceId: "ws-a", roleId: "role-1" }, {
      type: "user/message", seq: 1, time: Date.now(), data: { content: [{ type: "text", text: "A 会话的消息" }] },
    });
    on({ id: "session-B", workspaceId: "ws-b", roleId: "role-1" }, {
      type: "user/message", seq: 1, time: Date.now(), data: { content: [{ type: "text", text: "B 会话的消息" }] },
    });
    await new Promise((r) => setTimeout(r, 300));

    const db = new DatabaseSync(path.join(dir, "memorykeeper.db"));
    const rows = db.prepare("SELECT session_id, workspace_id, role_id, scope_state FROM mem_fts ORDER BY session_id").all();
    db.close();
    const a = rows.find((r) => r.session_id === "session-A");
    const b = rows.find((r) => r.session_id === "session-B");
    assert.ok(a, "A 会话应该入库");
    assert.ok(b, "B 会话应该入库");
    assert.equal(a.workspace_id, "ws-a", "A 的行不能被后到的 B 覆盖成 ws-b");
    assert.equal(b.workspace_id, "ws-b");
    assert.equal(a.scope_state, "scoped");
  } finally {
    if (prevHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevHome;
  }
});

test("回忆录按角色级隔离：同 workspace 不同 role 互不可见", async () => {
  const { tools, dir } = await boot();
  const sessA = { agent: { id: "s-a", session: { workspaceId: "ws-a", roleId: "r1" } } };
  const sessB = { agent: { id: "s-b", session: { workspaceId: "ws-a", roleId: "r2" } } };
  const sessOtherWs = { agent: { id: "s-c", session: { workspaceId: "ws-b", roleId: "r1" } } };

  const add = await call(tools, { action: "memoir-append", text: "ws-a r1 的一段事" }, sessA);
  assert.equal(add.ok, true);
  const raw = fs.readFileSync(path.join(dir, "memoir.md"), "utf8");
  assert.match(raw, /· ws=ws-a/);
  assert.match(raw, /· role=r1/, "条目头必须同时写 role");

  const same = await call(tools, { action: "memoir-read" }, sessA);
  assert.equal(same.total, 1, "同范围能读到");
  const otherRole = await call(tools, { action: "memoir-read" }, sessB);
  assert.equal(otherRole.total, 0, "同 workspace 别的 role 不该读到");
  const otherWs = await call(tools, { action: "memoir-read" }, sessOtherWs);
  assert.equal(otherWs.total, 0, "别的 workspace 不该读到");

  const wakeOtherRole = await call(tools, { action: "wake" }, sessB);
  assert.equal(wakeOtherRole.memoir.length, 0, "wake 也要按 role 过滤");
});

test("回忆录草稿按范围分文件，A 的视图看不到 B 的草稿", async () => {
  const { tools, dir, services } = await boot();
  const sessA = { agent: { id: "s-a", session: { workspaceId: "ws-a", roleId: "r1" } } };
  const sessB = { agent: { id: "s-b", session: { workspaceId: "ws-b", roleId: "r1" } } };

  await call(tools, { action: "core-add", text: "A 的核心记忆" }, sessA);
  await call(tools, { action: "core-add", text: "B 的核心记忆" }, sessB);

  const draftA = await call(tools, { action: "memoir-draft" }, sessA);
  assert.equal(draftA.ok, true);
  const viewA1 = callView(services, "memoir");
  assert.match(JSON.stringify(viewA1.draft), /A 的核心记忆/);
  assert.doesNotMatch(JSON.stringify(viewA1.draft), /B 的核心记忆/);

  const draftB = await call(tools, { action: "memoir-draft" }, sessB);
  assert.equal(draftB.ok, true);
  assert.notEqual(draftA.file, draftB.file, "两个范围必须各写各的草稿文件");

  const viewB = callView(services, "memoir");
  assert.match(JSON.stringify(viewB.draft), /B 的核心记忆/);

  // 切回 A：草稿不能被 B 覆盖
  await call(tools, { action: "memoir-read" }, sessA);
  const viewA2 = callView(services, "memoir");
  assert.match(JSON.stringify(viewA2.draft), /A 的核心记忆/, "A 的草稿被 B 覆盖了");
  assert.doesNotMatch(JSON.stringify(viewA2.draft), /B 的核心记忆/);
});

test("status 的 recentHits 不跨范围", async () => {
  const { tools } = await boot();
  const sessA = { agent: { id: "s-a", session: { workspaceId: "ws-a", roleId: "r1" } } };
  const sessB = { agent: { id: "s-b", session: { workspaceId: "ws-b", roleId: "r1" } } };

  await call(tools, { action: "search", query: "甲范围的搜索词" }, sessA);
  const a = await call(tools, { action: "status" }, sessA);
  assert.equal(a.recentHits.length, 1, "自己范围应该看到刚搜的词");
  assert.match(a.recentHits[0].query, /甲范围/);

  const b = await call(tools, { action: "status" }, sessB);
  assert.equal(b.recentHits.length, 0, "别的范围的搜索词不该露出来");
});

test("status 的 today / trend / lastSync 不跨范围", async () => {
  // sync 要从 ~/.dsh/sessions/<project>/<session>/session.v4.jsonl.zstd 取原文，
  // 用临时 HOME 造一份，跑完删掉；真实会话目录不碰。
  const home = makeSessionHome({ "sess-a": "甲范围关键词的消息" });
  const prevProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  try {
    const { tools } = await boot();
    const sessA = { agent: { id: "s-a", session: { workspaceId: "ws-a", roleId: "r1" } } };
    const sessB = { agent: { id: "s-b", session: { workspaceId: "ws-b", roleId: "r1" } } };

    // A 范围产生一条 sync 审计与一条 search 审计
    await call(tools, { action: "sync", sessionId: "sess-a" }, sessA);
    await call(tools, { action: "search", query: "甲范围关键词" }, sessA);

    const a = await call(tools, { action: "status" }, sessA);
    const b = await call(tools, { action: "status" }, sessB);

    // today 计数只算自己范围
    assert.ok(a.today.todaySyncs >= 1, "A 范围应看到自己的 sync");
    assert.equal(b.today.todaySyncs, 0, "B 范围不该看到 A 的 sync");
    assert.ok(a.today.todayHits >= 1, "A 范围应看到自己的命中");
    assert.equal(b.today.todayHits, 0, "B 范围不该看到 A 的命中");

    // trend 只汇总自己范围
    const aSyncs = a.trend.reduce((s, d) => s + d.syncs, 0);
    const bSyncs = b.trend.reduce((s, d) => s + d.syncs, 0);
    const aHits = a.trend.reduce((s, d) => s + d.hits, 0);
    const bHits = b.trend.reduce((s, d) => s + d.hits, 0);
    assert.ok(aSyncs >= 1, "A 的 7 日趋势应含自己的 sync");
    assert.equal(bSyncs, 0, "B 的 7 日趋势不该含 A 的 sync");
    assert.ok(aHits >= 1, "A 的 7 日趋势应含自己的命中");
    assert.equal(bHits, 0, "B 的 7 日趋势不该含 A 的命中");

    // lastSync 只取自己范围最近一条
    assert.ok(a.lastSync, "A 范围应看到自己的 lastSync");
    assert.equal(b.lastSync, null, "B 范围不该看到 A 的 lastSync");
  } finally {
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
