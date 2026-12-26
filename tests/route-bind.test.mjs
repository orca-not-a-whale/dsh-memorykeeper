import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 这组用例专门盯「路由挂载时机」：
// 1) webServer 晚到 —— 要等，等到就挂，且五条各挂一次；
// 2) 宿主支持 inject —— 走依赖生命周期，不靠轮询；
// 3) 永远没有 webServer —— 工具照常可用，且有上限、dispose 后不再试。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "mk-bind-"));

let seq = 0;
async function loadApply() {
  seq += 1;
  const mod = await import(`../index.js?bind=${seq}-${Date.now()}`);
  return mod.apply;
}

function makeHost(extra = {}) {
  const registered = new Map();
  const disposers = [];
  const tools = [];
  const state = { ws: null };
  const ctx = {
    get(name) { return name === "webServer" ? state.ws : null; },
    effect(fn) {
      const d = fn();
      if (typeof d === "function") disposers.push(d);
      return () => {};
    },
    on() { return () => {}; },
    logger: { warn() {}, info() {}, error() {} },
    tools: { register(t) { tools.push(t); return () => {}; } },
    ...extra,
  };
  return { ctx, state, registered, disposers, tools };
}

function fakeWs(registered) {
  return {
    port: 4321,
    protocol: "http:",
    getOrigin() { return "http://127.0.0.1:4321"; },
    register(route) {
      registered.set(route.path, (registered.get(route.path) ?? 0) + 1);
      return () => { registered.delete(route.path); };
    },
  };
}

const PATHS = ["/memory-panel", "/memory-panel/", "/memory-panel/status", "/memory-panel/view", "/memory-panel/pref", "/memory-panel/confirm-token", "/memory-panel/summary", "/memory-panel/core"];

test("路由挂载：webServer 晚到也能挂上，七条各一次", async () => {
  const apply = await loadApply();
  const host = makeHost();
  apply(host.ctx, { dataDir: tmpDir() });

  assert.equal(host.registered.size, 0, "服务没来之前不该注册");

  host.state.ws = fakeWs(host.registered);
  await sleep(1200);

  for (const p of PATHS) assert.equal(host.registered.get(p), 1, p + " 应恰好注册一次");

  // 再触发一次挂载路径，验证幂等
  host.state.ws = fakeWs(host.registered);
  await sleep(50);
  for (const p of PATHS) assert.equal(host.registered.get(p), 1, p + " 重复挂载后仍应是一次");
});

test("路由挂载：宿主有 inject 时走依赖生命周期", async () => {
  const apply = await loadApply();
  let injected = false;
  const host = makeHost({
    inject(names, cb) {
      injected = true;
      assert.deepEqual(names, ["webServer"]);
      // 模拟宿主服务晚一点就绪
      setTimeout(() => {
        host.state.ws = fakeWs(host.registered);
        cb(host.ctx);
      }, 30);
      return { dispose() {} };
    },
  });
  apply(host.ctx, { dataDir: tmpDir() });

  await sleep(300);
  assert.equal(injected, true, "应走 inject 而不是纯轮询");
  for (const p of PATHS) assert.equal(host.registered.get(p), 1, p + " 应注册一次");
});

test("路由挂载：永远没有 webServer —— 工具可用、有上限、dispose 后停", async () => {
  const apply = await loadApply();
  const host = makeHost();
  apply(host.ctx, { dataDir: tmpDir() });

  const tool = host.tools.find((t) => t.name === "memory_keeper");
  assert.ok(tool, "没有 webServer 时工具也必须注册");

  const status = await tool.execute({ action: "status" }, {});
  assert.equal(status.ok, true, "没有 webServer 时 status 仍应可用");

  await sleep(800);
  assert.equal(host.registered.size, 0, "没有服务就不该有路由");

  // dispose 应把待触发的探测定时器清掉
  for (const d of host.disposers) { try { d(); } catch {} }
  await sleep(600);
  assert.equal(host.registered.size, 0, "dispose 后不应再尝试注册");
});

test("路由挂载：webServer 已就绪时加载，dispose 必须把路由全部撤掉（热重载不留残影）", async () => {
  const apply = await loadApply();
  const host = makeHost();
  host.state.ws = fakeWs(host.registered);
  apply(host.ctx, { dataDir: tmpDir() });

  for (const p of PATHS) assert.equal(host.registered.get(p), 1, p + " 应注册一次");
  for (const d of host.disposers) { try { d(); } catch {} }
  assert.equal(host.registered.size, 0, "dispose 后旧路由必须全部撤回，否则下一次加载会 duplicate route");
});
