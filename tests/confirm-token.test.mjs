// 债 3 回归：面板二次确认凭证。
// 签发入口只接受 POST；token 5 分钟有效、一次性、绑定 kind/action/id/payloadHash 四项；
// hash 由服务端按正文自己算；四项全过才删 token。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConfirmTokenStore, confirmPayloadHash } from "../index.js";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "mk-token-"));

let seq = 0;
async function bootHost() {
  seq += 1;
  const mod = await import(`../index.js?token=${seq}-${Date.now()}`);
  const routes = new Map();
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
    tools: { register() { return () => {}; } },
  };
  mod.apply(ctx, { dataDir: tmpDir() });
  return { routes };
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
  const out = { code: 0, body: "", headers: {} };
  out.writeHead = (code, headers) => { out.code = code; out.headers = headers || {}; };
  out.end = (s) => { out.body = String(s ?? ""); };
  return out;
}

async function post(routes, body, headers) {
  const res = fakeRes();
  await routes.get("/memory-panel/confirm-token")(fakeReq("POST", body, headers), res);
  return { code: res.code, json: res.body ? JSON.parse(res.body) : null };
}

test("签发入口：GET 回 405", async () => {
  const { routes } = await bootHost();
  const res = fakeRes();
  await routes.get("/memory-panel/confirm-token")(fakeReq("GET"), res);
  assert.equal(res.code, 405);
});

test("签发入口：跨站来源回 403", async () => {
  const { routes } = await bootHost();
  const r = await post(routes, JSON.stringify({ kind: "core", action: "delete", id: 1 }), { origin: "https://evil.example" });
  assert.equal(r.code, 403);
});

test("签发入口：坏 JSON 回 400", async () => {
  const { routes } = await bootHost();
  const r = await post(routes, "{not json");
  assert.equal(r.code, 400);
});

test("签发入口：超过 64 KB 回 413", async () => {
  const { routes } = await bootHost();
  const big = JSON.stringify({ kind: "summary", action: "edit", id: 1, payload: "x".repeat(70 * 1024) });
  const r = await post(routes, big);
  assert.equal(r.code, 413);
});

test("签发入口：kind 非法回 400", async () => {
  const { routes } = await bootHost();
  const r = await post(routes, JSON.stringify({ kind: "bogus", action: "delete", id: 1 }));
  assert.equal(r.code, 400);
});

test("签发入口：action 非法回 400", async () => {
  const { routes } = await bootHost();
  const r = await post(routes, JSON.stringify({ kind: "core", action: "view", id: 1 }));
  assert.equal(r.code, 400);
});

test("签发入口：id 非正整数回 400", async () => {
  const { routes } = await bootHost();
  const r = await post(routes, JSON.stringify({ kind: "core", action: "delete", id: 0 }));
  assert.equal(r.code, 400);
});

test("签发入口：编辑类缺 payload 回 400", async () => {
  const { routes } = await bootHost();
  const r = await post(routes, JSON.stringify({ kind: "core", action: "update", id: 3 }));
  assert.equal(r.code, 400);
});

test("签发入口：正常签发，token 32 字节、5 分钟有效", async () => {
  const { routes } = await bootHost();
  const before = Date.now();
  const r = await post(routes, JSON.stringify({ kind: "summary", action: "edit", id: 7, payload: "  新正文  " }));
  assert.equal(r.code, 200);
  assert.equal(r.json.ok, true);
  assert.match(r.json.token, /^[0-9a-f]{64}$/, "token 应是 32 字节的十六进制");
  const ttl = r.json.expiresAt - before;
  assert.ok(ttl > 290000 && ttl <= 305000, "有效期应在 5 分钟附近，实际 " + ttl);
});

test("凭证：四项全对才消费，且只能用一次", () => {
  const store = createConfirmTokenStore();
  const hash = confirmPayloadHash("正文");
  const { token } = store.issue({ kind: "core", action: "update", id: 5, payloadHash: hash });
  assert.equal(store.size(), 1);
  assert.deepEqual(store.consume(token, { kind: "core", action: "update", id: 5, payloadHash: hash }), { ok: true });
  assert.equal(store.size(), 0, "消费后应从表里删掉");
  assert.equal(store.consume(token, { kind: "core", action: "update", id: 5, payloadHash: hash }).code, 409);
});

test("凭证：四项任一不符回 409，且不消费", () => {
  const store = createConfirmTokenStore();
  const hash = confirmPayloadHash("正文");
  const { token } = store.issue({ kind: "core", action: "update", id: 5, payloadHash: hash });
  const wrong = [
    { kind: "summary", action: "update", id: 5, payloadHash: hash },
    { kind: "core", action: "delete", id: 5, payloadHash: hash },
    { kind: "core", action: "update", id: 6, payloadHash: hash },
    { kind: "core", action: "update", id: 5, payloadHash: confirmPayloadHash("别的正文") },
  ];
  for (const w of wrong) assert.equal(store.consume(token, w).code, 409, JSON.stringify(w));
  assert.equal(store.size(), 1, "校验失败不该删掉 token");
  assert.equal(store.consume(token, { kind: "core", action: "update", id: 5, payloadHash: hash }).ok, true);
});

test("凭证：过期回 409，空凭证回 400", () => {
  const store = createConfirmTokenStore(-1);
  const { token } = store.issue({ kind: "core", action: "delete", id: 1, payloadHash: confirmPayloadHash("") });
  assert.equal(store.consume(token, { kind: "core", action: "delete", id: 1, payloadHash: confirmPayloadHash("") }).code, 409);
  assert.equal(store.consume("", {}).code, 400);
});

test("正文 hash：先 trim 再按上限截断，前后空白不影响结果", () => {
  assert.equal(confirmPayloadHash("  abc  "), confirmPayloadHash("abc"));
  assert.notEqual(confirmPayloadHash("abc"), confirmPayloadHash("abd"));
  assert.equal(confirmPayloadHash("a".repeat(30000), 20000), confirmPayloadHash("a".repeat(20000), 20000));
});