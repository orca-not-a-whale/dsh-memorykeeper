import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

// 直接拿真实 index.js，用假 ctx 捕获 webServer.register 的路由
async function bootWithRoutes() {
  const mod = await import(`../index.js?route=${Date.now()}-${Math.random()}`);
  const routes = new Map();
  const tools = [];
  const sections = [];
  const services = {
    webServer: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
    tokenMeter: { contextPressure() { return { pressureTokens: 100, contextWindow: 1000 }; } },
    systemPrompt: { getSectionOrder() { return 3000; }, section(d) { sections.push(d); return () => {}; } },
  };
  const ctx = {
    get: (n) => services[n] ?? null,
    effect: (fn) => { const d = fn(); return () => { try { if (typeof d === "function") d(); } catch {} }; },
    on: () => () => {},
    logger: { warn() {}, info() {}, error() {} },
    tools: { register(t) { tools.push(t); return () => {}; } },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk-route-"));
  mod.apply(ctx, { dataDir: dir });
  return { routes, tools, dir, sections };
}

// 造一个够用的假 req：EventEmitter + method
function fakeReq(method, body, headers) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers || { host: "127.0.0.1:3000" };
  setImmediate(() => {
    if (body !== undefined) req.emit("data", Buffer.from(body, "utf8"));
    req.emit("end");
  });
  return req;
}

function fakeRes() {
  const res = {
    statusCode: 0,
    headers: null,
    body: "",
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    end(chunk) { if (chunk !== undefined) res.body += String(chunk); },
  };
  return res;
}

async function hit(route, method, body, headers) {
  const res = fakeRes();
  await route.handler(fakeReq(method, body, headers), res);
  let json = null;
  try { json = JSON.parse(res.body); } catch {}
  return { code: res.statusCode, json, raw: res.body };
}

// 除 list / add 外的八个动作都要一次性凭证：先签发，再拿同一份参数提交。
const FREE_ACTIONS = ["list", "add"];

async function issueToken(routes, payload) {
  const r = await hit(routes.get("/memory-panel/confirm-token"), "POST", JSON.stringify({
    kind: "pref",
    action: payload.action,
    id: payload.id,
    text: payload.text,
    scope: payload.scope,
    workspaceId: payload.workspaceId,
    pin: payload.pin,
    enabled: payload.enabled,
  }));
  assert.equal(r.code, 200, "签发凭证失败: " + JSON.stringify(r.json));
  return r.json.token;
}

async function pref(routes, payload) {
  if (FREE_ACTIONS.includes(payload.action)) {
    return hit(routes.get("/memory-panel/pref"), "POST", JSON.stringify(payload));
  }
  const token = await issueToken(routes, payload);
  return hit(routes.get("/memory-panel/pref"), "POST", JSON.stringify(Object.assign({}, payload, { token })));
}

test("面板写路由：非 POST 一律 405", async () => {
  const { routes } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");
  assert.ok(route, "路由没注册上");

  for (const m of ["GET", "PUT", "DELETE", "PATCH"]) {
    const r = await hit(route, m);
    assert.equal(r.code, 405, m + " 应被拒");
    assert.equal(r.json.ok, false);
    assert.match(r.json.error, /只接受 POST/);
  }
});

test("面板写路由：坏 JSON 返回 400，且不写库", async () => {
  const { routes, tools } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");

  const bad = await hit(route, "POST", "{这不是 json");
  assert.equal(bad.code, 400);
  assert.match(bad.json.error, /不是合法 JSON/);

  const list = await tools.find((t) => t.name === "memory_keeper").execute({ action: "pref-list" }, {});
  assert.equal(list.count, 0, "坏请求不该留下任何记录");
});

test("面板写路由：action 不在白名单直接拒", async () => {
  const { routes } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");
  const r = await hit(route, "POST", JSON.stringify({ action: "drop-table" }));
  assert.equal(r.code, 400);
  assert.match(r.json.error, /action 必须是/);
});

test("面板写路由：带 id 的动作缺 id 或 id 非法都拒", async () => {
  const { routes } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");
  for (const payload of [{ action: "confirm" }, { action: "reject", id: 0 }, { action: "delete", id: -3 }, { action: "pin", id: "abc" }]) {
    const r = await hit(route, "POST", JSON.stringify(payload));
    assert.equal(r.code, 400, JSON.stringify(payload) + " 应被拒");
    assert.match(r.json.error, /正整数 id/);
  }
});

test("面板写路由：超长请求体被拒", async () => {
  const { routes } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");
  const huge = JSON.stringify({ action: "add", text: "x".repeat(70 * 1024) });
  const r = await hit(route, "POST", huge);
  assert.equal(r.code, 413);
  assert.match(r.json.error, /64 KB/);
});

test("面板写路由：完整闭环——候选→确认→列表变化→静音→开关", async () => {
  const { routes } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");

  const added = await pref(routes, { action: "add", text: "以后别加注释", scope: "global" });
  assert.equal(added.code, 200);
  assert.equal(added.json.status, "pending_review");
  const id = added.json.id;

  const afterAdd = await pref(routes, { action: "list" });
  assert.equal(afterAdd.json.count, 1);
  assert.equal(afterAdd.json.items[0].status, "pending_review");
  assert.equal(afterAdd.json.enabled, false, "默认应关闭");

  const confirmed = await pref(routes, { action: "confirm", id });
  assert.equal(confirmed.code, 200);
  assert.equal(confirmed.json.status, "active");

  const afterConfirm = await pref(routes, { action: "list" });
  assert.equal(afterConfirm.json.items[0].status, "active");

  const on = await pref(routes, { action: "on", enabled: true });
  assert.equal(on.json.enabled, true);

  const mute = await pref(routes, { action: "mute" });
  assert.equal(mute.json.muted, true);

  const listed = await pref(routes, { action: "list" });
  assert.equal(listed.json.muteOnce, true);

  const rejected = await pref(routes, { action: "reject", id });
  assert.equal(rejected.code, 200);
  const empty = await pref(routes, { action: "list" });
  assert.equal(empty.json.count, 0);
});

test("面板写路由：确认后注入文本真的会带出来（同版本多轮不撤回）", async () => {
  const { routes, sections } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");
  const sec = sections.find((s) => s.name === "memorykeeper:prefs");

  const added = await pref(routes, { action: "add", text: "以后别加注释", scope: "global" });
  assert.equal(sec.text({ agent: { id: "sess-panel" } }), "", "候选不该生效");

  const confirmed = await pref(routes, { action: "confirm", id: added.json.id });
  assert.equal(confirmed.code, 200);
  const turnedOn = await pref(routes, { action: "on", enabled: true });
  assert.equal(turnedOn.code, 200);

  const t1 = sec.text({ agent: { id: "sess-panel" } });
  const t2 = sec.text({ agent: { id: "sess-panel" } });
  assert.ok(t1.includes("别加注释"));
  assert.equal(t2, t1, "第二轮不能撤回");
});
test("面板写路由：跨站 Origin 被 403 拒", async () => {
  const { routes, tools } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");

  const cross = await hit(route, "POST", JSON.stringify({ action: "add", text: "跨站写的" }),
    { host: "127.0.0.1:3000", origin: "https://evil.example.com" });
  assert.equal(cross.code, 403);
  assert.match(cross.json.error, /跨站/);

  const list = await tools.find((t) => t.name === "memory_keeper").execute({ action: "pref-list" }, {});
  assert.equal(list.count, 0, "跨站请求不该落库");
});

test("面板写路由：Sec-Fetch-Site=cross-site 被拒", async () => {
  const { routes } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");
  const r = await hit(route, "POST", JSON.stringify({ action: "list" }),
    { host: "127.0.0.1:3000", "sec-fetch-site": "cross-site" });
  assert.equal(r.code, 403);
});

test("面板写路由：同源 Origin 放行", async () => {
  const { routes } = await bootWithRoutes();
  const route = routes.get("/memory-panel/pref");
  const r = await hit(route, "POST", JSON.stringify({ action: "list" }),
    { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" });
  assert.equal(r.code, 200);
  assert.equal(r.json.ok, true);
});
