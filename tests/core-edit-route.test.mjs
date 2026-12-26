// 债 3 第 5 步回归：核心记忆编辑入口 POST /memory-panel/core。
// 只开放 update；正文以请求体为准重算 hash；核销一次性凭证；
// 原始字段（tags、pinned、session_id、at）不被破坏；正文与 core_fts 同事务，失败回滚。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "mk-coreedit-"));

let seq = 0;
async function bootHost() {
  seq += 1;
  const mod = await import(`../index.js?coreedit=${seq}-${Date.now()}`);
  const dir = tmpDir();
  const routes = new Map();
  const tools = [];
  const ctx = {
    get(name) {
      if (name === "webServer") return { register(r) { routes.set(r.path, r.handler); return () => {}; } };
      if (name === "tokenMeter") return { contextPressure() { return { pressureTokens: 100, contextWindow: 1000 }; } };
      if (name === "systemPrompt") return { getSectionOrder() { return 3000; }, section() { return () => {}; } };
      return null;
    },
    effect(fn) { const d = fn(); return () => { if (typeof d === "function") d(); }; },
    on() { return () => {}; },
    logger: { warn() {}, info() {}, error() {} },
    tools: { register(t) { tools.push(t); return () => {}; } },
  };
  mod.apply(ctx, { dataDir: dir });
  const tool = tools.find((t) => t.name === "memory_keeper");
  return { routes, tool, dir, dbPath: path.join(dir, "memorykeeper.db") };
}

function fakeReq(method, body, headers = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { host: "127.0.0.1:51935", "sec-fetch-site": "same-origin", ...headers };
  process.nextTick(() => {
    if (body !== undefined && body !== null) req.emit("data", Buffer.from(String(body), "utf8"));
    req.emit("end");
  });
  return req;
}

function fakeRes() {
  const out = { code: 0, body: "" };
  out.writeHead = (code) => { out.code = code; };
  out.end = (s) => { out.body = String(s ?? ""); };
  return out;
}

async function post(routes, p, body) {
  const res = fakeRes();
  await routes.get(p)(fakeReq("POST", body), res);
  return { code: res.code, json: res.body ? JSON.parse(res.body) : null };
}

async function newCore(tool) {
  const r = await tool.execute({ action: "core-add", text: "原始核心正文", tags: "标签甲,标签乙" }, {});
  assert.equal(r.ok, true);
  return r.id;
}

async function issue(routes, payload) {
  const r = await post(routes, "/memory-panel/confirm-token", JSON.stringify(payload));
  assert.equal(r.code, 200);
  return r.json.token;
}

function row(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath);
  const r = db.prepare(sql).get(...params);
  db.close();
  return r;
}

function ftsCount(dbPath, term) {
  return row(dbPath, "SELECT count(*) AS n FROM core_fts WHERE core_fts MATCH ?", '"' + term + '"').n;
}

test("核心记忆编辑：正文更新、索引同步，tags 与 pin 状态不被破坏", async () => {
  const { routes, tool, dbPath } = await bootHost();
  const id = await newCore(tool);
  const before = row(dbPath, "SELECT at, session_id, tags, pinned FROM core WHERE id=?", id);

  const token = await issue(routes, { kind: "core", action: "update", id, payload: "替换后的正文" });
  const r = await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "替换后的正文", token }));
  assert.equal(r.code, 200);
  assert.equal(r.json.ok, true);

  const after = row(dbPath, "SELECT text, at, session_id, tags, pinned FROM core WHERE id=?", id);
  assert.equal(after.text, "替换后的正文");
  assert.equal(after.tags, before.tags, "tags 不能被破坏");
  assert.equal(after.pinned, before.pinned, "pin 状态不能被破坏");
  assert.equal(after.at, before.at, "创建时间不能被改写");
  assert.equal(after.session_id, before.session_id, "归属会话不能被改写");
  assert.equal(ftsCount(dbPath, "原始"), 0, "旧词应搜不到");
  assert.ok(ftsCount(dbPath, "替换") > 0, "新词应能搜到");
});

test("核心记忆编辑：hash 不符回 409，凭证不被消费", async () => {
  const { routes, tool } = await bootHost();
  const id = await newCore(tool);
  const token = await issue(routes, { kind: "core", action: "update", id, payload: "甲丙戊" });
  const bad = await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "乙丁己", token }));
  assert.equal(bad.code, 409);
  const ok = await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "甲丙戊", token }));
  assert.equal(ok.code, 200, "校验失败不应消费凭证");
});

test("核心记忆编辑：kind 不匹配回 409（摘要凭证不能改核心）", async () => {
  const { routes, tool } = await bootHost();
  const id = await newCore(tool);
  const token = await issue(routes, { kind: "summary", action: "edit", id, payload: "正文" });
  const r = await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "正文", token }));
  assert.equal(r.code, 409);
});

test("核心记忆编辑：同一凭证重放回 409", async () => {
  const { routes, tool } = await bootHost();
  const id = await newCore(tool);
  const token = await issue(routes, { kind: "core", action: "update", id, payload: "庚辛壬" });
  assert.equal((await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "庚辛壬", token }))).code, 200);
  assert.equal((await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "庚辛壬", token }))).code, 409);
});

test("核心记忆编辑：过期凭证回 409", async () => {
  const { routes, tool } = await bootHost();
  const id = await newCore(tool);
  const token = await issue(routes, { kind: "core", action: "update", id, payload: "过期正文" });
  const realNow = Date.now;
  Date.now = () => realNow() + 6 * 60 * 1000;
  try {
    const r = await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "过期正文", token }));
    assert.equal(r.code, 409);
  } finally {
    Date.now = realNow;
  }
});

test("核心记忆编辑：非 update 动作、改 tags、缺凭证、空正文都回 400", async () => {
  const { routes, tool } = await bootHost();
  const id = await newCore(tool);
  const t = "ab".repeat(32);
  assert.equal((await post(routes, "/memory-panel/core", JSON.stringify({ action: "edit", id, text: "x", token: t }))).code, 400);
  assert.equal((await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "x", tags: "新标签", token: t }))).code, 400);
  assert.equal((await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "x" }))).code, 400);
  assert.equal((await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "   ", token: t }))).code, 400);
  assert.equal((await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id: 0, text: "x", token: t }))).code, 400);
});

test("核心记忆编辑：id 不存在回 404，且索引无残留、其他行不受牵连", async () => {
  const { routes, tool, dbPath } = await bootHost();
  const id = await newCore(tool);
  const missing = id + 1000;
  const token = await issue(routes, { kind: "core", action: "update", id: missing, payload: "不该写入" });
  const r = await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id: missing, text: "不该写入", token }));
  assert.equal(r.code, 404);
  assert.equal(r.json.ok, false);
  assert.equal(ftsCount(dbPath, "不该"), 0);
  assert.equal(row(dbPath, "SELECT text FROM core WHERE id=?", id).text, "原始核心正文", "其他行不能被牵连");
});

test("核心记忆编辑：写库失败回 500，正文与索引一起回滚", async () => {
  const { routes, tool, dbPath } = await bootHost();
  const id = await newCore(tool);
  const token = await issue(routes, { kind: "core", action: "update", id, payload: "癸子丑" });
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TRIGGER core_boom BEFORE UPDATE OF text ON core BEGIN SELECT RAISE(ABORT, 'core boom'); END;");
  db.close();

  const r = await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "癸子丑", token }));
  assert.equal(r.code, 500, "写入失败要明确回 500");

  assert.equal(row(dbPath, "SELECT text FROM core WHERE id=?", id).text, "原始核心正文");
  assert.ok(ftsCount(dbPath, "原始") > 0, "回滚后索引仍是原文");
  assert.equal(ftsCount(dbPath, "癸子"), 0, "编辑版不能残留索引");
});

test("核心记忆编辑：凭证先消费后执行，目标不存在时凭证同样作废", async () => {
  const { routes, tool } = await bootHost();
  const id = await newCore(tool);
  const missing = id + 1000;
  const token = await issue(routes, { kind: "core", action: "update", id: missing, payload: "x" });
  assert.equal((await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id: missing, text: "x", token }))).code, 404);
  assert.equal((await post(routes, "/memory-panel/core", JSON.stringify({ action: "update", id, text: "x", token }))).code, 409);
});