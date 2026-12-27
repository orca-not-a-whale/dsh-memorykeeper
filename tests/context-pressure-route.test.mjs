import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

// 复现：DSH 重启后还没调用过 memory_keeper，只打开面板，水位卡不能是
// “no session / tokenMeter”。session/event 应自动缓存最近会话。

async function boot() {
  const mod = await import(`../index.js?pressure=${Date.now()}-${Math.random()}`);
  const routes = new Map();
  const handlers = new Map();
  const tools = [];
  const seen = [];
  const services = {
    webServer: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
    tokenMeter: {
      contextPressure(session) {
        seen.push(session);
        return { pressureTokens: 321, contextWindow: 1000 };
      },
    },
    systemPrompt: { getSectionOrder() { return 3300; }, section() { return () => {}; } },
  };
  const ctx = {
    get(name) { return services[name] ?? null; },
    effect(fn) { const d = fn(); return () => { try { if (typeof d === "function") d(); } catch {} }; },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    logger: { warn() {}, info() {}, error() {} },
    tools: { register(tool) { tools.push(tool); return () => {}; } },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk-pressure-"));
  mod.apply(ctx, { dataDir: dir });
  return { routes, handlers, tools, seen };
}

function fakeReq(method) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { host: "127.0.0.1:3000" };
  setImmediate(() => req.emit("end"));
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

async function getStatus(routes) {
  const route = routes.get("/memory-panel/status");
  assert.ok(route, "status 路由应已注册");
  const res = fakeRes();
  await route.handler(fakeReq("GET"), res);
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.body);
}

test("面板水位：热重载尚未调工具时，session/event 会自动补上最近会话", async () => {
  const { routes, handlers } = await boot();
  let s = await getStatus(routes);
  assert.equal(s.pressure.available, false);
  assert.equal(s.pressure.reason, "no session / tokenMeter");

  const onEvent = handlers.get("session/event");
  assert.equal(typeof onEvent, "function", "session/event 应已注册");
  const first = { id: "sess-pressure-1" };
  onEvent(first, { type: "turn/start", data: { turn: 1 } });

  s = await getStatus(routes);
  assert.equal(s.pressure.available, true, "应能读到水位");
  assert.equal(s.pressure.percent, 32.1);
  assert.equal(s.currentSession, "sess-pressure-1", "当前会话应来自事件参数");

  // 新事件来自另一个会话时，最近会话跟着换
  const second = { id: "sess-pressure-2" };
  onEvent(second, { type: "turn/start", data: { turn: 1 } });
  s = await getStatus(routes);
  assert.equal(s.currentSession, "sess-pressure-2");
});
