// 债 3 第 4 步回归：摘要编辑入口 POST /memory-panel/summary。
// 只开放 edit；正文以请求体为准重算 hash；四项全过才消费凭证；
// 原始 summaries.text 不动，只写覆盖层，同一事务内重建 summaries_fts。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "mk-sumedit-"));

let seq = 0;
async function bootHost() {
  seq += 1;
  const mod = await import(`../index.js?sumedit=${seq}-${Date.now()}`);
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

async function newSummary(tool) {
  const r = await tool.execute({ action: "summary-add", text: "甲乙丙原文", note: "c-sumedit-" + Math.random().toString(36).slice(2) }, {});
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
  return row(dbPath, "SELECT count(*) AS n FROM summaries_fts WHERE summaries_fts MATCH ?", '"' + term + '"').n;
}

test("摘要编辑：正文不动，覆盖层写入，索引换成编辑版", async () => {
  const { routes, tool, dbPath } = await bootHost();
  const id = await newSummary(tool);
  const token = await issue(routes, { kind: "summary", action: "edit", id, payload: "丁戊己新版" });
  const r = await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "丁戊己新版", token }));
  assert.equal(r.code, 200);
  assert.equal(r.json.ok, true);

  const got = row(dbPath, "SELECT text, edited_text FROM summaries WHERE id=?", id);
  assert.equal(got.text, "甲乙丙原文", "原始正文不能被改写");
  assert.equal(got.edited_text, "丁戊己新版");
  assert.equal(ftsCount(dbPath, "甲乙"), 0, "编辑后旧词应搜不到");
  assert.ok(ftsCount(dbPath, "丁戊") > 0, "编辑后新词应能搜到");
});

test("摘要编辑：四项校验不通过回 409，且不消费凭证", async () => {
  const { routes, tool } = await bootHost();
  const id = await newSummary(tool);
  const token = await issue(routes, { kind: "summary", action: "edit", id, payload: "甲丙戊" });
  const bad = await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "乙丁己", token }));
  assert.equal(bad.code, 409, "正文与签发时不一致应拒");
  const ok = await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "甲丙戊", token }));
  assert.equal(ok.code, 200, "校验失败不应消费凭证");
});

test("摘要编辑：同一凭证重放回 409", async () => {
  const { routes, tool } = await bootHost();
  const id = await newSummary(tool);
  const token = await issue(routes, { kind: "summary", action: "edit", id, payload: "庚辛壬" });
  const first = await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "庚辛壬", token }));
  assert.equal(first.code, 200);
  const replay = await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "庚辛壬", token }));
  assert.equal(replay.code, 409);
});

test("摘要编辑：过期凭证回 409", async () => {
  const { routes, tool } = await bootHost();
  const id = await newSummary(tool);
  const token = await issue(routes, { kind: "summary", action: "edit", id, payload: "过期正文" });
  const realNow = Date.now;
  Date.now = () => realNow() + 6 * 60 * 1000;
  try {
    const r = await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "过期正文", token }));
    assert.equal(r.code, 409);
  } finally {
    Date.now = realNow;
  }
});

test("摘要编辑：非 edit 动作、缺凭证、空正文都回 400", async () => {
  const { routes, tool } = await bootHost();
  const id = await newSummary(tool);
  assert.equal((await post(routes, "/memory-panel/summary", JSON.stringify({ action: "delete", id, text: "x" }))).code, 400);
  assert.equal((await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "x" }))).code, 400);
  assert.equal((await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "   ", token: "ab".repeat(32) }))).code, 400);
  assert.equal((await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id: 0, text: "x", token: "ab".repeat(32) }))).code, 400);
});

test("摘要编辑：覆盖层写入失败时索引与业务数据一起回滚", async () => {
  const { routes, tool, dbPath } = await bootHost();
  const id = await newSummary(tool);
  const token = await issue(routes, { kind: "summary", action: "edit", id, payload: "癸子丑" });
  // fts5 虚表挂不了触发器，就在主表上拦住 edited_text 的 UPDATE，让覆盖层写入直接失败。
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TRIGGER sum_boom BEFORE UPDATE OF edited_text ON summaries BEGIN SELECT RAISE(ABORT, 'overlay boom'); END;");
  db.close();

  const r = await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "癸子丑", token }));
  assert.equal(r.code, 500, "写入失败要明确回 500，不能压成 400");

  const got = row(dbPath, "SELECT text, edited_text FROM summaries WHERE id=?", id);
  assert.equal(got.text, "甲乙丙原文");
  assert.equal(got.edited_text, null, "事务回滚后覆盖层必须为空");
  assert.ok(ftsCount(dbPath, "甲乙") > 0, "回滚后索引仍是原文");
  assert.equal(ftsCount(dbPath, "癸子"), 0, "编辑版不能残留索引");
});

test("摘要编辑：id 不存在回 404，凭证同时作废", async () => {
  const { routes, tool } = await bootHost();
  const id = await newSummary(tool);
  const missing = id + 1000;
  const token = await issue(routes, { kind: "summary", action: "edit", id: missing, payload: "不该写入" });
  const r = await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id: missing, text: "不该写入", token }));
  assert.equal(r.code, 404);
  assert.equal(r.json.ok, false);
  // 凭证是先消费后执行，所以即使目标不存在，这张凭证也已经作废
  const reuse = await post(routes, "/memory-panel/summary", JSON.stringify({ action: "edit", id, text: "不该写入", token }));
  assert.equal(reuse.code, 409);
});